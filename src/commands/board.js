import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { readSignIn } from '../session.js';
import { UserError } from '../errors.js';
import { gitFacts, gitLine, sessionContext } from '../board.js';
import { terminalText } from '../format.js';

// `hyai board hook`: what a coding agent's own hook runs during a session that `hyai run` put
// on the team board (board.js `withHooks`). Not a command for people.
//
// The harness gives the hook's input on stdin. On a prompt the router is asked what the agent
// should know now (colleagues at work in this repository, what they finished here, notes from
// people); before an edit, whether a colleague's session is changing that file. The answer is
// printed in the harness's own hook format, and only then is the router told it was handed
// over. What the person typed and what the agent writes into a file are never sent: the
// router gets the kind of moment and, for an edit, the file's path inside the repository the
// session's card is for.
//
// Nothing here may stop or slow a session: anything that goes wrong prints nothing and exits 0.

const EDITS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

function readInput(io) {
  try {
    return JSON.parse(typeof io.stdin === 'string' ? io.stdin : fs.readFileSync(0, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The file an edit tool is about to change, from the root of the repository the session's
 * card is for; null for a file anywhere else (another repository the agent went to, the
 * person's home): that is not this card's business.
 */
function repoPath(input, root) {
  const given = input.tool_input && (input.tool_input.file_path || input.tool_input.notebook_path);
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  if (typeof given !== 'string' || !given || !root) return null;
  const rel = path.relative(root, path.resolve(cwd, given)).split(path.sep).join('/');
  return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? null : rel;
}

// What the hook keeps between its calls, per card, in the person's temp folder: small lists of
// paths, nothing else.
const noteOf = (env, id, kind) => path.join(env.TMPDIR || os.tmpdir(), `hyai-board-${id.replace(/[^A-Za-z0-9_-]/g, '')}.${kind}`);
function readList(file) {
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(list) ? list.filter((p) => typeof p === 'string') : null;
  } catch {
    return null;
  }
}
function writeList(file, list) {
  try {
    fs.writeFileSync(file, JSON.stringify(list.slice(-LIST_MAX)), { mode: 0o600 });
  } catch {
    // not kept: the router's own memory still holds
  }
}
const LIST_MAX = 2000;
const CHANGED_MAX = 20;

/** The files git says differ from the last commit in `root`, from the root; null when it cannot say. */
function changedFiles(root) {
  const res = spawnSync('git', ['-C', root, 'status', '--porcelain', '-z', '--untracked-files=all'], { encoding: 'utf8', timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
  if (res.status !== 0 || typeof res.stdout !== 'string') return null;
  const out = [];
  const parts = res.stdout.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    out.push(entry.slice(3));
    // A rename or copy is followed by the name it had.
    if (entry[0] === 'R' || entry[0] === 'C') i += 1;
  }
  return out;
}

/** The branch and the git facts of the checkout in `root`, or null when git cannot say. */
function whereNow(root) {
  const git = gitFacts(root);
  if (!git) return null;
  const branch = gitLine(['rev-parse', '--abbrev-ref', 'HEAD'], root) || '';
  return { ...(branch && branch !== 'HEAD' ? { branch } : {}), git };
}

// A router that did not answer is left alone for a minute, so a session's next prompts and
// edits do not each wait for it.
const QUIET_MS = 60_000;
const stampOf = (env, id) => noteOf(env, id, 'down');
function quiet(env, id) {
  try {
    return Date.now() - fs.statSync(stampOf(env, id)).mtimeMs < QUIET_MS;
  } catch {
    return false;
  }
}
function setQuiet(env, id) {
  try {
    fs.writeFileSync(stampOf(env, id), '');
  } catch {
    // no stamp: the next call asks again
  }
}

async function hook(io) {
  const env = io.env || process.env;
  const out = io.out || process.stdout;
  const id = (env.HYAI_BOARD_CARD || '').trim();
  const baseUrl = (env.HYAI_BOARD_URL || '').trim();
  const input = readInput(io);
  if (!id || !baseUrl || !input || typeof input !== 'object') return 0;
  const event = input.hook_event_name;
  const root = (env.HYAI_BOARD_ROOT || '').trim();
  const notes = env.HYAI_BOARD_NOTES ? { notes: true } : {};
  const heldFile = noteOf(env, id, 'held');
  let body = null;
  if (event === 'UserPromptSubmit') body = { event: 'prompt' };
  else if (event === 'PreToolUse' && EDITS.includes(input.tool_name)) {
    const file = repoPath(input, root);
    // A hold the agent was shown is remembered here too: the router that answers the retry
    // may not have heard yet that the first answer was handed over.
    if (file) body = { event: 'edit', path: file, ...((readList(heldFile) || []).includes(file) ? { asked: true } : {}), ...notes };
  } else if (event === 'PostToolUse' && input.tool_name === 'Bash' && root && !quiet(env, id)) {
    // A shell command can change files no edit tool saw (sed, a formatter, a generator). The
    // command itself is never read: git says which files differ now, and the new ones are named.
    const now = (io.changedImpl || changedFiles)(root);
    if (!now) return 0;
    const seenFile = noteOf(env, id, 'seen');
    const before = readList(seenFile);
    const fresh = before ? now.filter((p) => !before.includes(p)) : [];
    // The first look is the baseline: what was changed before the session is not the session's.
    if (!before || fresh.length) writeList(seenFile, [...(before || []), ...(before ? fresh : now)]);
    // A commit or a checkout moves the session: the card follows. The first look is where it
    // started, which the card has from its start.
    const whereFile = noteOf(env, id, 'where');
    const where = (io.whereImpl || whereNow)(root);
    const whereWas = readList(whereFile);
    const moved = where && JSON.stringify(where) !== (whereWas || [])[0];
    if (moved) writeList(whereFile, [JSON.stringify(where)]);
    if (fresh.length || (moved && whereWas)) body = { event: 'changed', paths: fresh.slice(0, CHANGED_MAX), ...(moved ? where : {}), ...notes };
  }
  if (!body || quiet(env, id)) return 0;
  let found = null;
  try {
    // The card belongs to the original team router, even after a profile switch.
    found = readSignIn(env, { base_url: `${new URL(baseUrl).origin}/v1` });
  } catch {
    return 0;
  }
  // An edit waits a second at most, a prompt two and a half.
  const ask = (b, timeoutMs) => sessionContext({ baseUrl, key: found.key, id, body: b, fetchImpl: io.fetchImpl, timeoutMs });
  const answer = await ask(body, body.event === 'prompt' ? 2500 : 1000);
  if (!answer) {
    setQuiet(env, id);
    return 0;
  }
  const text = typeof answer.context === 'string' && answer.context ? answer.context : null;
  // It is printed in the person's terminal too.
  const decide = typeof answer.ask === 'string' && answer.ask ? terminalText(answer.ask) : null;
  if (!text && !decide) return 0;
  const specific = { hookEventName: event };
  if (decide) {
    // Held once, with the reason for the agent: it tells the person in its own words and they
    // decide in the conversation. The harness's own permission question would ask the person
    // without saying why (Claude Code 2.1, measured 23 Nov 2026). The router asks once per
    // file, so the same edit made again goes through.
    specific.permissionDecision = 'deny';
    specific.permissionDecisionReason = `${decide} This edit was held once so they can decide. If they want it, make the same edit again and it goes through.`;
  }
  if (text) specific.additionalContext = text;
  if (decide) writeList(heldFile, [...(readList(heldFile) || []), body.path]);
  // `systemMessage` is the harness's line to the person: they see why they are asked.
  out.write(`${JSON.stringify({ ...(decide ? { systemMessage: `Team board: ${decide}` } : {}), hookSpecificOutput: specific })}\n`);
  // Handed over: only now does the router count it.
  if (answer.mark && typeof answer.mark === 'object') await ask({ event: 'ack', mark: answer.mark }, 1000);
  return 0;
}

export async function board(args = [], io = {}) {
  if (args[0] === 'hook') {
    try {
      return await hook(io);
    } catch {
      return 0;
    }
  }
  throw new UserError('hyai board is used by the coding agent during a session on the team board. See the Board page of your router.', 2);
}
