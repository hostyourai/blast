import os from 'node:os';
import { UserError } from './errors.js';
import { getAdapter } from './adapters/index.js';
import { browserLogin } from './device-login.js';
import { resolveKey } from './keystore.js';
import { DEFAULT_AGENT, DEFAULT_BASE_URL, explicitAgent, loadSettings } from './settings.js';
import { storeBrowserSignIn } from './commands/login.js';
import { terminalText } from './format.js';

// Bare `blast` (17 Dec 2026): one word from nothing to a
// session. Without a key the browser signs in first (device-login.js), and the launch goes on.
// The agent is the one the person chose, else the first installed in BLAST_ORDER; with none,
// one line says how to get one. An account with no seat and no credit gets the server's own
// line (get_seat): what a seat costs is the server's to say, never computed here.
// hyai keeps its behaviour: none of this runs under that name.

/**
 * The order bare blast looks for an installed agent in. agy is not in it: it cannot carry a
 * Blast seat yet (adapters/agy.js), so it starts only when named, and on a seat only on purpose.
 */
export const BLAST_ORDER = ['claude', 'codex', 'opencode', 'pi', 'hermes', 't3'];

/** The line when no agent is installed: hyai's own installer brings OpenCode, no npm needed. */
export const NO_AGENT = 'No coding agent found on this machine. Install one, for example OpenCode: curl -fsSL https://hostyourai.com/cli/install.sh | sh, then run blast again.';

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
  // Where blast login signs in: HostYourAI, unless HYAI_BASE_URL names another router.
  const baseUrl = env.HYAI_BASE_URL ? loadSettings(env).base_url : DEFAULT_BASE_URL;
  const got = await browserLogin(baseUrl, { out: err, fetchImpl, openUrl, sleep, hostname, program: 'blast' });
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
