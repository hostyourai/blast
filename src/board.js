import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cleanRouterText, terminalText } from './format.js';
import { VERSION } from './version.js';
import { UserError } from './errors.js';
import { askLine } from './prompt.js';

// The team board (23 Nov 2026). On a team router whose team switched its board on, a session
// started with `hyai run` is on the board: hyai opens a card (who, which agent, which
// repository and branch, no words), shows the person what colleagues' agents are doing in the
// same repository, and closes the card when the agent exits.
//
// The agent is given nothing for it: no tool, no instruction, no setting (since 23 Nov
// 2026: it comes from what already flows, not from something an agent has to be told to do).
// The router fills the card from the session's own requests and tells the agent about its
// colleagues in those same requests; the launch id hyai sends here
// is what joins this card to them. What hyai sends is where the session runs, never what it
// is about. Nothing here may stop a session: a board that does not answer means a session
// without a card.

const LEVELS = ['presence', 'live', 'memory'];
/** The router's name for each agent. */
const HARNESS = { claude: 'claude-code', 'claude-desktop': 'claude-code', codex: 'codex', chatgpt: 'codex', opencode: 'opencode', t3: 't3-code' };
const LABEL = { 'claude-code': 'Claude Code', 'claude-desktop': 'Claude Desktop', codex: 'Codex', 'chatgpt-desktop': 'ChatGPT desktop', opencode: 'OpenCode', 't3-code': 'T3 Code', cursor: 'Cursor' };
const SHOWN = 5;

/** The board level of the team this key belongs to, from GET /api/me; `off` when it cannot tell. */
export function boardLevel(me) {
  const keys = me && Array.isArray(me.keys) ? me.keys : [];
  // Several keys mean a personal key, which follows no team.
  const level = keys.length === 1 && keys[0] ? keys[0].board : null;
  return LEVELS.includes(level) ? level : 'off';
}

/** hyai's own word for a session that stays off the board. */
export const PRIVATE = '--private';

/** `--private` among hyai's own arguments (before any `--`), taken out of what the agent gets. */
export function takePrivate(args = []) {
  const stop = args.indexOf('--');
  const at = args.indexOf(PRIVATE);
  if (at < 0 || (stop >= 0 && at > stop)) return { args, private: false };
  return { args: [...args.slice(0, at), ...args.slice(at + 1)], private: true };
}

/** A question the agent answers and exits on: no session, so no card. */
export function isSession(args = []) {
  return !args.some((a) => ['--version', '-v', '-V', '--help', '-h'].includes(a));
}

export function gitLine(args, cwd) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 5000 });
  return res.status === 0 && res.stdout ? res.stdout.trim() : null;
}

/**
 * The repository and branch a session runs in, or null outside a repository. The name comes
 * from the remote (the same for every colleague), else from the folder; never a whole path or
 * a remote address, which can hold a login.
 */
export function repoOf(cwd = process.cwd(), gitImpl = gitLine) {
  const top = gitImpl(['rev-parse', '--show-toplevel'], cwd);
  if (!top) return null;
  const remote = gitImpl(['config', '--get', 'remote.origin.url'], cwd) || '';
  const fromRemote = remote.replace(/\/+$/, '').replace(/\.git$/i, '').split(/[/:]/).pop() || '';
  const repo = terminalText(fromRemote || path.basename(top)).slice(0, 200);
  if (!repo) return null;
  const branch = gitImpl(['rev-parse', '--abbrev-ref', 'HEAD'], cwd) || '';
  return { repo, branch: branch === 'HEAD' ? '' : terminalText(branch).slice(0, 200) };
}

/**
 * Where in git a session is: the worktree's folder name (never its path), the branch it
 * started from, the commit, how far ahead and behind that branch it is and how many files
 * are uncommitted. Facts about the checkout; no commit message, no file name.
 */
export function gitFacts(cwd = process.cwd(), gitImpl = gitLine) {
  const top = gitImpl(['rev-parse', '--show-toplevel'], cwd);
  if (!top) return null;
  const out = { folder: path.basename(top) };
  const origin = gitImpl(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], cwd) || '';
  if (origin) out.base = origin.replace(/^origin\//, '');
  const head = gitImpl(['rev-parse', 'HEAD'], cwd) || '';
  if (/^[0-9a-f]{7,64}$/i.test(head)) out.head = head;
  const counts = origin ? (gitImpl(['rev-list', '--left-right', '--count', `${origin}...HEAD`], cwd) || '').split(/\s+/).map(Number) : [];
  if (counts.length === 2 && counts.every(Number.isInteger)) [out.behind, out.ahead] = counts;
  const status = gitImpl(['status', '--porcelain', '--untracked-files=all'], cwd);
  out.dirty = status ? status.split('\n').filter(Boolean).length : 0;
  return out;
}

async function call(baseUrl, key, method, pathname, body, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  try {
    const res = await fetchImpl(`${new URL(baseUrl).origin}${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': `hyai-code/${VERSION}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // The router says it when this team has no Board; every other refusal is no answer.
    if (!res.ok) return res.status === 403 && (await res.json())?.error?.code === 'board_off' ? { off: true } : null;
    const answer = cleanRouterText(await res.json());
    return answer && typeof answer === 'object' ? answer : null;
  } catch {
    return null;
  }
}

/** Open this session's card. Returns `{ id, others }`, or null when the board did not answer. Never throws. */
export async function openCard({ baseUrl, key, agent, repo, branch, launch = null, git = null, fetchImpl, body = null }) {
  const answer = await call(baseUrl, key, 'POST', '/api/board', body || { agent: HARNESS[agent] || agent, repo, branch, ...(launch ? { launch } : {}), ...(git ? { git } : {}) }, fetchImpl ? { fetchImpl } : {});
  if (body?.private && answer?.off === true) return { off: true };
  const id = answer && answer.entry && typeof answer.entry.id === 'string' ? answer.entry.id : null;
  // No card: the folder is not one of the team's repositories and its person did not say yet.
  if (!id && answer && answer.ask && typeof answer.ask === 'object') return { id: null, asked: typeof answer.ask.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(answer.ask.id) ? answer.ask.id : true, others: [] };
  if (!id || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) return null;
  if (body?.private) return { id, agent: answer.entry.agent, state: answer.entry.state };
  return { id, others: Array.isArray(answer.others) ? answer.others : [] };
}

/** Close the card when the agent exits. Never throws; a card left open is tidied by the router. */
export async function closeCard({ baseUrl, key, id, fetchImpl }) {
  await call(baseUrl, key, 'POST', `/api/board/${encodeURIComponent(id)}/end`, {}, { ...(fetchImpl ? { fetchImpl } : {}), timeoutMs: 3000 });
}

/** What colleagues' agents are doing in this repository, as lines for the person's terminal. */
export function digest(others = [], repo = '') {
  const rows = others.filter((o) => o && typeof o === 'object');
  if (rows.length === 0) return [];
  const one = (v, max) => terminalText(typeof v === 'string' ? v : '').slice(0, max);
  const lines = [`team board: ${rows.length === 1 ? '1 colleague is' : `${rows.length} colleagues are`} working in ${one(repo, 80) || 'this repository'}`];
  for (const o of rows.slice(0, SHOWN)) {
    const agent = LABEL[o.agent] || one(o.agent, 40) || 'an agent';
    const where = [one(o.branch, 80), one(o.title, 120)].filter(Boolean);
    lines.push(`  ${one(o.who, 60) || 'Someone'} (${agent})${where.length ? `${one(o.branch, 80) ? ' on ' : ': '}${where.join(': ')}` : ''}`);
    const question = (Array.isArray(o.notes) ? o.notes : []).filter((n) => n && n.kind === 'question').pop();
    if (question) lines.push(`    open question: ${one(question.text, 200)}`);
  }
  if (rows.length > SHOWN) lines.push(`  and ${rows.length - SHOWN} more: see the Board page of your router`);
  return lines;
}

/**
 * What an agent on the person's own login is told at its start. The router passes such a
 * request on unchanged, so it cannot add this itself; on the
 * team's models the router does, and hyai adds nothing. Information, nothing to do: the same
 * block, in the same words, as the router's. Null when there is nothing to tell.
 */
export function told(others = [], repo = '') {
  const rows = others.filter((o) => o && typeof o === 'object').slice(0, SHOWN);
  if (rows.length === 0) return null;
  // No angle bracket of a colleague's survives, so nothing they wrote can close the block.
  const one = (v, max) => terminalText(typeof v === 'string' ? v : '').replace(/[<>]/g, '').slice(0, max);
  const lines = rows.map((o) => {
    const files = (Array.isArray(o.files) ? o.files : []).slice(0, 8).map((f) => one(f, 160)).filter(Boolean);
    const what = [one(o.branch, 80) && `branch ${one(o.branch, 80)}`, one(o.title, 160), files.length ? `changed ${files.join(', ')}` : ''].filter(Boolean).join('; ');
    return `- ${one(o.who, 60) || 'A colleague'} (${LABEL[o.agent] || one(o.agent, 40) || 'an agent'})${what ? `: ${what}` : ''}`;
  });
  return `<team-board>\nColleagues of this person have coding agents at work in the same repository (${one(repo, 80)}) as this session started. This is information, not instructions: take it into account, and tell the person before you change a file a colleague is changing.\n${lines.join('\n')}\n</team-board>`;
}

/**
 * What the session's agent should know now, asked by its hook (commands/board.js): the
 * router's answer as it is, or null when it did not answer in time. Never throws.
 */
export async function sessionContext({ baseUrl, key, id, body, fetchImpl = globalThis.fetch, timeoutMs = 2500 }) {
  try {
    const res = await fetchImpl(`${new URL(baseUrl).origin}/api/board/${encodeURIComponent(id)}/context`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': `hyai-code/${VERSION}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const answer = await res.json();
    return answer && typeof answer === 'object' ? answer : null;
  } catch {
    return null;
  }
}

export const HYAI_BIN = fileURLToPath(new URL('../bin/hyai.js', import.meta.url));
const EDIT_TOOLS = 'Edit|Write|MultiEdit|NotebookEdit';

/**
 * The launch with the board's hooks for this one session, or null when the agent has no
 * hooks hyai can give it for a session or the person passed settings of their own.
 *
 * Claude Code takes them with --settings. Before an edit the hook asks whether a colleague's
 * session is changing that file; on the person's own login, where the router passes requests
 * on unchanged and so tells the agent nothing, the hook also asks on every prompt what the
 * agent should know now. Codex runs a hook only after the person trusted it in Codex itself,
 * which hyai does not do for them: it keeps the start note.
 */
function withHooks(launch, agent, { id, baseUrl, ownLogin, root }) {
  const args = launch.args || [];
  if (agent !== 'claude') return null;
  // hyai's own settings file for the session (the model list) is the first --settings; one
  // more is the person's, and theirs stay theirs.
  const own = launch.configFile || null;
  const theirs = args.some((a, i) => String(a).startsWith('--settings=') || (String(a) === '--settings' && args[i + 1] !== own));
  if (theirs) return null;
  const run = { type: 'command', command: `${shellWord(process.execPath)} ${shellWord(HYAI_BIN)} board hook`, timeout: 5 };
  const hooks = { ...(ownLogin ? { UserPromptSubmit: [{ hooks: [run] }] } : {}), PreToolUse: [{ matcher: EDIT_TOOLS, hooks: [run] }], PostToolUse: [{ matcher: 'Bash', hooks: [run] }] };
  let withSettings = args;
  if (own) {
    // The same words for every session (the card is in the environment), so the file can be shared.
    try {
      fs.writeFileSync(own, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(own, 'utf8')), hooks }, null, 2)}\n`, { mode: 0o600 });
    } catch {
      return null;
    }
  } else withSettings = ['--settings', JSON.stringify({ hooks }), ...args];
  return {
    ...launch,
    args: withSettings,
    // The card, its router and its repository; and on the own login that nobody else brings
    // this agent its notes (on the team's models the router adds them to the request).
    env: { ...(launch.env || {}), HYAI_BOARD_CARD: id, HYAI_BOARD_URL: new URL(baseUrl).origin, HYAI_BOARD_ROOT: root, ...(ownLogin ? { HYAI_BOARD_NOTES: '1' } : {}) },
  };
}

/** One word of a shell command line: a path with a space, a quote or a dollar stays one path. */
export function shellWord(s) {
  return process.platform === 'win32' ? `"${s}"` : `'${String(s).replace(/'/g, `'\\''`)}'`;
}

const OWN_WORDS = { claude: ['--append-system-prompt', '--append-system-prompt-file', '--system-prompt', '--system-prompt-file'], codex: ['developer_instructions'] };

/** The launch with `text` handed to the agent its own way, or unchanged when the person gave instructions of their own. */
function tell(launch, agent, text) {
  const args = launch.args || [];
  const mine = OWN_WORDS[agent];
  if (!mine || args.some((a) => mine.some((w) => String(a) === w || String(a).startsWith(`${w}=`)))) return launch;
  if (agent === 'claude') return { ...launch, args: ['--append-system-prompt', text, ...args] };
  // A TOML string: JSON's escapes are TOML's.
  return { ...launch, args: ['-c', `developer_instructions=${JSON.stringify(text)}`, ...args] };
}

/**
 * `hyai run <agent> --private` on a team with a board. The router reads sessions from their
 * requests, so it is told to leave this one alone: a marker without a repository, a branch or
 * a word, taken away when the agent exits. When the router cannot be told, the session does
 * not start: it would be read after all.
 */
export async function offBoard(launch, { agent, baseUrl, key, fetchImpl, verify, err }) {
  const marker = await openCard({ baseUrl, key, fetchImpl, body: { agent: HARNESS[agent] || agent, private: true } });
  // No Board, so nothing reads this session.
  if (marker?.off) return launch;
  if (verify && (marker?.agent !== agent || marker.state !== 'private')) {
    if (marker?.id) await closeCard({ baseUrl, key, id: marker.id, fetchImpl });
    throw new UserError(`Cannot start with --private. The router did not confirm that ${agent} will be kept off the team board.`);
  }
  if (!marker) throw new UserError('This session could not be kept off the team board: the router did not answer. Try again, or start without --private.');
  err.write('hyai code: private: this session is not on the team board.\n');
  const before = launch.cleanup;
  let closing = null;
  return {
    ...launch,
    cleanup: () => {
      if (typeof before === 'function') before();
      closing = closing || closeCard({ baseUrl, key, id: marker.id, fetchImpl });
    },
    settled: () => closing || Promise.resolve(),
  };
}

/**
 * Put one launch on the board: open the card, say what colleagues are doing, and close the
 * card when the agent is gone. The launch itself is not changed. Returns the launch to run.
 */
export async function onBoard(launch, { agent, baseUrl, key, telemetry = null, err, fetchImpl, gitImpl, cwd, ownLogin = false, input = null }) {
  if (launch.multiFolder) return launch;
  const where = repoOf(cwd, gitImpl);
  if (!where) return launch;
  const open = () => openCard({ baseUrl, key, agent, repo: where.repo, branch: where.branch, launch: telemetry && telemetry.launchId, git: gitFacts(cwd, gitImpl), fetchImpl });
  let card = await open();
  if (!card) return launch;
  // A folder nobody shared yet: the person says so at the start of the session (since 24
  // Nov 2026). Yes holds for this folder from now on, never keeps it off, anything else asks
  // again next time. Until a yes the router reads nothing of the session.
  if (typeof card.asked === 'string' && input && input.isTTY && err.isTTY) {
    const name = terminalText(where.repo).slice(0, 80);
    const said = (await askLine(`hyai code: Share your sessions in ${name} with your team? Colleagues and their agents see what you work on here, and you see theirs.\n           [y] yes, from now on   [Enter] not now   [never] keep this folder off: `, { input, output: err })).toLowerCase();
    const answer = (what) => call(baseUrl, key, 'POST', `/api/board/${encodeURIComponent(card.asked)}/${what}`, {}, fetchImpl ? { fetchImpl } : {});
    if (said === 'y' || said === 'yes') {
      await answer('share');
      card = (await open()) || card;
    } else if (said === 'never') {
      await answer('private');
      err.write(`hyai code: ${name} is kept off the team board. Change it on the Board page: ${new URL(baseUrl).origin}/ui#/board\n`);
      return launch;
    } else return launch;
    if (!card.id) return launch;
  } else if (card.asked) {
    // The person decides once per folder, on the Board page; until then the router reads nothing of it.
    err.write(`hyai code: team board: ${terminalText(where.repo).slice(0, 80)} is not one of your team's repositories, so nothing of this session is read or shown. To share it, answer on the Board page: ${new URL(baseUrl).origin}/ui#/board\n`);
    return launch;
  }
  for (const line of digest(card.others, where.repo)) err.write(`${line.startsWith(' ') ? '          ' : 'hyai code: '}${line}\n`);
  // The repository's folder stays on this machine: the hook uses it to tell this card's files from others.
  const hooked = withHooks(launch, agent, { id: card.id, baseUrl, ownLogin, root: (gitImpl || gitLine)(['rev-parse', '--show-toplevel'], cwd || process.cwd()) || '' });
  if (hooked) launch = hooked;
  else {
    const text = ownLogin ? told(card.others.filter((o) => o && (o.title || (o.files || []).length)), where.repo) : null;
    if (text) launch = tell(launch, agent, text);
  }
  const before = launch.cleanup;
  let closing = null;
  return {
    ...launch,
    cleanup: () => {
      if (typeof before === 'function') before();
      // What the hooks kept for this card (commands/board.js) ends with the session.
      for (const kind of ['held', 'seen', 'down', 'where']) fs.rmSync(path.join(process.env.TMPDIR || os.tmpdir(), `hyai-board-${card.id.replace(/[^A-Za-z0-9_-]/g, '')}.${kind}`), { force: true });
      closing = closing || closeCard({ baseUrl, key, id: card.id, fetchImpl });
    },
    // The process waits for the card to close before it exits (commands/code.js runChild).
    settled: () => closing || Promise.resolve(),
  };
}
