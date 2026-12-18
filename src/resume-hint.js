// The line hyai prints when an agent exits: how to come back to that session through hyai. The
// resume command Claude Code and Codex print themselves starts without the router. Which session
// is never a guess: Claude Code is given its id at launch; otherwise the agent's own picker is
// named.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where Claude Code keeps the sessions of a folder: every character that is not a letter or digit becomes a dash. */
export function claudeProjectDir(cwd, env = process.env) {
  const root = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
  return path.join(root, 'projects', String(cwd).replace(/[^a-zA-Z0-9]/g, '-'));
}

const NOT_A_SESSION = ['--version', '-v', '-V', '--help', '-h'];
const CLAUDE_PRINT = ['-p', '--print'];
// Claude Code refuses --session-id next to these ("also needs --fork-session").
const CLAUDE_COMES_BACK = ['--resume', '-r', '--continue', '-c', '--fork-session'];
// Codex subcommands that are no session to come back to.
const CODEX_NO_SESSION = ['exec', 'e', 'login', 'logout', 'mcp', 'completion', 'apply'];

/** The value of an option given as "--name value" or "--name=value", or null. */
function optionValue(args, names) {
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i]);
    for (const name of names) {
      if (a === name) return args[i + 1] != null ? String(args[i + 1]) : null;
      if (name.startsWith('--') && a.startsWith(`${name}=`)) return a.slice(name.length + 1);
    }
  }
  return null;
}

/**
 * The arguments to start the agent with, and the session id this launch will write under when
 * that is known up front. Claude Code is told its id (--session-id); only on a fresh interactive
 * start, where nothing the person typed can clash with it.
 */
export function launchSession(agent, args = [], newId = randomUUID) {
  if (agent !== 'claude') return { args, id: null };
  const own = optionValue(args, ['--session-id']);
  if (own) return { args, id: SESSION_ID.test(own) ? own : null };
  const fresh = !args.some((a) => [...NOT_A_SESSION, ...CLAUDE_PRINT, ...CLAUDE_COMES_BACK].includes(String(a)) || String(a).startsWith('--resume='))
    // a first word that is no option may be a subcommand (claude mcp list), which takes no session id
    && (args.length === 0 || String(args[0]).startsWith('-'));
  if (!fresh) return { args, id: null };
  const id = newId();
  return { args: ['--session-id', id, ...args], id };
}

/** True when Claude Code wrote a session under this id for this folder (as given, or as the system reports it). */
function claudeWrote(id, cwd, env) {
  const folders = [String(cwd)];
  try {
    folders.push(fs.realpathSync(cwd));
  } catch { /* the folder is gone */ }
  return folders.some((folder) => fs.existsSync(path.join(claudeProjectDir(folder, env), `${id}.jsonl`)));
}

const ROUTER = 'to come back to this session on the router, run:';

/**
 * The resume line for the launch that just ended, or null when there is nothing to come back
 * to. `sessionId` is the id from launchSession, when it gave one.
 */
export function resumeHint({ agent, adapter = null, args = [], env = process.env, cwd = process.cwd(), sessionId = null }) {
  if (args.some((a) => NOT_A_SESSION.includes(a))) return null;
  if (agent === 'claude') {
    // Print mode answers and exits: a script, not a session somebody comes back to.
    if (args.some((a) => CLAUDE_PRINT.includes(a))) return null;
    const why = 'a plain "claude --resume" starts without the router and cannot restore the session\'s model';
    let known = sessionId || optionValue(args, ['--session-id']);
    if (!known && !args.includes('--fork-session')) {
      const resumed = optionValue(args, ['--resume', '-r']);
      if (resumed && SESSION_ID.test(resumed)) known = resumed;
    }
    if (known) return claudeWrote(known, cwd, env) ? `${ROUTER} hyai run claude --resume ${known}   (${why})` : null;
    // --continue, the picker or a copy: Claude Code knows which session, hyai does not.
    return args.some((a) => CLAUDE_COMES_BACK.includes(a))
      ? `${ROUTER} hyai run claude --resume   (pick it from the list; ${why})`
      : null;
  }
  if (agent === 'codex') {
    if (CODEX_NO_SESSION.includes(String(args[0]))) return null;
    return `${ROUTER} hyai run codex resume   (pick it from the list; a plain "codex resume" starts without the router)`;
  }
  // Any other agent says its own line, when its adapter knows one (Hermes).
  return adapter && typeof adapter.resumeHint === 'function' ? adapter.resumeHint({ args }) : null;
}
