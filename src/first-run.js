import os from 'node:os';
import { spawn } from 'node:child_process';
import { UserError } from './errors.js';
import { getAdapter } from './adapters/index.js';
import { browserLogin } from './device-login.js';
import { resolveKey } from './keystore.js';
import { DEFAULT_AGENT, explicitAgent, loadSettings } from './settings.js';
import { loginTarget, storeBrowserSignIn } from './commands/login.js';
import { terminalText } from './format.js';
import { VERSION } from './version.js';
import { isLoopback } from './routers.js';

// Bare `blast` (17 Dec 2026): one word from nothing to a
// session. Without a key the browser signs in first (device-login.js), and the launch goes on.
// The agent is the one the person chose, else the first installed in BLAST_ORDER; with none,
// blast offers to install OpenCode at a terminal (offerAgent, 22 Dec 2026) and one line says how
// to get one everywhere else. An account with no seat and no credit gets the server's own
// line (get_seat): what a seat costs is the server's to say, never computed here.
// hyai keeps its behaviour: none of this runs under that name.

/**
 * The order bare blast looks for an installed agent in. Pi first (24 Dec 2026): an open
 * harness that runs the seat's model as it is, where Claude Code puts its own billing label and a
 * permission check that needs a Claude model on top. agy is not in it: it cannot carry a Blast seat
 * yet (adapters/agy.js), so it starts only when named, and on a seat only on purpose.
 */
export const BLAST_ORDER = ['pi', 'claude', 'codex', 'opencode', 'hermes', 't3'];

/** The line when no agent is installed: hyai's own installer brings OpenCode, no npm needed. */
export const NO_AGENT = 'No coding agent found on this machine. Install one, for example OpenCode: curl -fsSL https://hostyourai.com/cli/install.sh | sh, then run blast again.';

/** After a setup that brought no agent: its own lines said why, so not the same setup again. */
export const NO_AGENT_AFTER_SETUP = 'OpenCode was not installed: the lines above say why. Install a coding agent yourself, then run blast again.';

/** What the offer says before it asks: what comes, from where, and where it goes. */
export const AGENT_OFFER = 'No coding agent found on this machine. blast can install OpenCode now: its official release, checked against its SHA-256, in ~/.hyai. Nothing runs as root.';

// Where hyai's installer is published. HYAI_INSTALL_BASE names a mirror, as it does for the
// installer itself (public/cli/install.sh).
const INSTALL_BASE = 'https://hostyourai.com/cli';

/**
 * The agent setup that exists, run for the person: hyai's installer (public/cli/install.sh) with
 * HYAI_ONLY_AGENT=1, which brings OpenCode into ~/.hyai (the release and its SHA-256 are pinned
 * in that script, in one place) and leaves hyai, Node and the PATH alone. The script is fetched
 * whole and run by sh; what it prints goes to the terminal. Resolves to its exit status, and to
 * a failure, with one line, when there was no installer to run: no answer, an error, an answer
 * that points elsewhere (never followed: another place's script is not ours to run), or an
 * installer from before it knew HYAI_ONLY_AGENT, which would install hyai as well. Only a whole
 * answer (200) is run, and only from an https address or this machine (0.38.0): a mirror is the
 * person's own choice, but what blast runs by itself does not come over plain http.
 */
export async function runAgentSetup({ env = process.env, write = (text) => process.stderr.write(text), fetchImpl = globalThis.fetch, spawnImpl = spawn } = {}) {
  const url = `${String(env.HYAI_INSTALL_BASE || INSTALL_BASE).replace(/\/+$/, '')}/install.sh`;
  if (!/^https:\/\//i.test(url) && !(/^http:\/\//i.test(url) && isLoopback(url))) {
    write(`The installer at ${url} is not on an https address, so nothing was run.\n`);
    return 1;
  }
  let text = '';
  try {
    const res = await fetchImpl(url, { headers: { 'User-Agent': `hyai-code/${VERSION}` }, redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (res.status === 200) text = await res.text();
  } catch {
    // no answer: nothing to run
  }
  if (!text.startsWith('#!/bin/sh\n')) {
    write(`Could not download the installer from ${url}.\n`);
    return 1;
  }
  if (!text.includes('HYAI_ONLY_AGENT')) {
    write(`The installer at ${url} cannot install an agent alone yet, so nothing was run.\n`);
    return 1;
  }
  return new Promise((resolve) => {
    const child = spawnImpl('sh', ['-s'], { env: { ...env, HYAI_ONLY_AGENT: '1' }, stdio: ['pipe', 2, 2] });
    child.on('error', () => resolve(127));
    child.on('exit', (code) => resolve(typeof code === 'number' ? code : 1));
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  });
}

/**
 * No agent on this machine, under bare blast. At a terminal: the offer, and on a yes (Enter, y,
 * yes) the setup; the agent it brought is the answer and the start goes on. Anything else typed
 * is a no. A no, a pipe or a script: the line that says how to get one, as before. Nothing is
 * installed without a yes. Not on Windows: the setup is a shell script.
 */
export async function offerAgent({ env = process.env, interactive, write, ask, setup = runAgentSetup, platform = process.platform }) {
  if (!interactive || platform === 'win32') throw new UserError(NO_AGENT, 127);
  write(`${AGENT_OFFER}\n`);
  // The end of the input (Ctrl-D on an empty line) is no Enter: it is a no.
  const given = await ask('Install OpenCode? Enter for yes, n for no: ', { whenClosed: null });
  if (given === null) throw new UserError(NO_AGENT, 127);
  const answer = String(given).trim().toLowerCase();
  if (!['', 'y', 'yes'].includes(answer)) throw new UserError(NO_AGENT, 127);
  const code = await setup({ env, write });
  const agent = code === 0 ? pickAgent(env) : null;
  if (!agent) throw new UserError(NO_AGENT_AFTER_SETUP, 127);
  return agent;
}

/**
 * The agent for bare blast: the person's own choice (config set agent), else the first installed
 * one in BLAST_ORDER, else null. HYAI_AGENT_BIN points at a binary for the agent in the settings
 * (it names no agent), so with it the settings decide, as under hyai.
 */
export function pickAgent(env = process.env) {
  const chosen = explicitAgent(env);
  if (chosen) return chosen;
  if (env.HYAI_AGENT_BIN) return loadSettings(env).agent || DEFAULT_AGENT;
  for (const id of BLAST_ORDER) {
    try {
      if (getAdapter(id).findBinary(env)) return id;
    } catch {
      // an agent this build does not have
    }
  }
  return null;
}

/**
 * No key yet: the browser sign-in, then the key is stored and the launch goes on. A pipe or a
 * script gets one line instead; a router without browser sign-in says to paste a key.
 * Returns true when it signed in, false when there was a key already.
 */
export async function signInFirst({ env = process.env, err, interactive, fetchImpl, openUrl, sleep, hostname = os.hostname() }) {
  if (resolveKey(env)) return false;
  if (!interactive) throw new UserError('Not signed in yet. Run: hyai login (or set HYAI_API_KEY).');
  // Where blast login signs in: HostYourAI, unless HYAI_BASE_URL or the organisation names another router.
  const { baseUrl, team } = loginTarget(env, null, 'blast');
  const got = await browserLogin(baseUrl, { out: err, team, fetchImpl, openUrl, sleep, hostname, program: 'blast' });
  if (!got) throw new UserError(`The router at ${baseUrl} has no browser sign-in. Paste a key: hyai login --key`);
  await storeBrowserSignIn(got, baseUrl, { env, out: err, fetchImpl });
  return true;
}

/**
 * The server's line for an account with no seat and no credit (GET /blast/me `get_seat`, sent only
 * then): "<text>: <url>", the link only when it is https. Null when the server sent none.
 */
export function getSeatLine(me) {
  const offer = me && typeof me === 'object' ? me.get_seat : null;
  if (!offer || typeof offer !== 'object' || typeof offer.text !== 'string') return null;
  const text = terminalText(offer.text.replace(/[\r\n\t]+/g, ' ')).trim();
  if (!text) return null;
  const url = typeof offer.url === 'string' && /^https:\/\/[^\s]+$/.test(offer.url) ? offer.url : null;
  return url ? `${text}: ${url}` : text;
}
