import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { homeDir } from '../paths.js';
import { UserError, redactArgs } from '../errors.js';
import { correlationMap } from '../telemetry.js';
import { startRouterRelay } from '../router-relay.js';
import { VERSION } from '../version.js';
import { probeEnv } from '../probe-env.js';

// Adapter for Hermes Agent (https://github.com/NousResearch/hermes-agent, MIT, Nous Research),
// read at commit 7bdd2f4 (version 2026.9.24); the day note has the sources.
//   - `hermes chat --cli --provider custom --base-url <url> --api-key <key> --model <id>` runs one
//     session on an OpenAI-compatible endpoint; the user's ~/.hermes config still applies
//   - every session runs in a background gateway that takes the key only from --api-key (no
//     secret reaches it from the environment) and records the command line in its spawn ledger
//   - a resumed session must get the same --base-url and --api-key it was started with
// So `hyai run hermes` gives Hermes a relay on 127.0.0.1 (router-relay.js) with a fixed name as its
// key; the relay adds the router key for this user's processes only.

export const id = 'hermes';
export const displayName = 'Hermes Agent';
export const KEY_ENV = 'HYAI_API_KEY';

/** The version hyai code was last tested against, on a local stand-in for the router. */
export const testedVersion = '2026.9.24';

/** What Hermes sends the relay as its key: the same every time, so a session can be resumed. */
export const AGENT_KEY = 'hyai-run-hermes';

export const installHint = [
  'Hermes Agent is not installed. Install it with:',
  '  curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash',
  'or the desktop package from https://hermes-agent.nousresearch.com (it brings the hermes command).',
  'Then run the command again. To use a binary in another place, set HYAI_AGENT_BIN to its path.',
].join('\n');

const BIN_NAME = process.platform === 'win32' ? 'hermes.exe' : 'hermes';

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Path of the hermes binary, or null. HYAI_AGENT_BIN wins, then PATH, then where the installer links it. */
export function findBinary(env = process.env) {
  if (env.HYAI_AGENT_BIN) return isExecutable(env.HYAI_AGENT_BIN) ? env.HYAI_AGENT_BIN : null;
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(homeDir(env), '.local', 'bin'), path.join(homeDir(env), '.hermes', 'bin'));
  for (const dir of dirs) {
    const candidate = path.join(dir, BIN_NAME);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** The calendar version in `hermes --version` ("Hermes Agent vgit.7bdd2f4 (2026.9.24)"), else x.y.z. */
export function parseVersion(text) {
  const first = String(text || '').split('\n').find((line) => line.trim()) || '';
  const m = first.match(/\((\d+\.\d+\.\d+)\)/) || first.match(/(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

/** Version string of the binary, or null when it does not answer (hyai doctor). */
export function version(bin) {
  const res = spawnSync(bin, ['--version'], { env: probeEnv(), encoding: 'utf8', timeout: 20000 });
  if (res.status !== 0) return null;
  return parseVersion(`${res.stdout || ''}\n${res.stderr || ''}`);
}

/** Hermes takes the router's model id as it is. */
export function modelRef(modelId) {
  return modelId;
}

/** Hermes needs no model list from hyai: the address and the start model are all it is given. */
export function buildConfig({ baseUrl, model }) {
  return { baseUrl, model: model || null };
}

/** The relay's port for one router and user: stable, because Hermes resumes a session only on its own address. */
export function relayPort(baseUrl, uid) {
  return 20000 + (crypto.createHash('sha256').update(`${uid}\n${baseUrl}`).digest().readUInt32BE(0) % 40000);
}

// Options of `hermes` and `hermes chat` that take a value (hermes_cli/_parser.py at 7bdd2f4).
const WITH_VALUE = new Set(['-p', '--profile', '-r', '--resume', '--in', '-m', '--model', '--provider', '-s', '--skills', '-t', '--toolsets',
  '--reasoning', '-q', '--query', '--query-file', '--image', '--base-url', '--api-key', '--format', '--max-turns', '--run-budget', '--source',
  '--usage-file', '--cpu-profile', '-z']);
const QUERY = ['-q', '--query', '--query-file'];
const NO_SESSION = ['--help', '-h', '--version', '-V'];
const OWN_ROUTE = ['--provider', '--base-url', '--api-key'];
const PROFILE = ['-p', '--profile'];
const KEEPS_MODEL = ['-m', '--model', '-c', '--continue', '-r', '--resume'];
const TUI = ['--tui', '--native', '--tui-native'];

/**
 * The arguments read once: each option with its value, and the first bare word. `-c` takes a
 * session name when one follows; `--oneshot` takes the prompt before any -q (it is -z then).
 */
function parse(args) {
  const items = [];
  let word = null;
  let query = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    const next = args[i + 1];
    if (!a.startsWith('-')) {
      if (word === null) word = a;
      items.push({ word: a, args: [a] });
      continue;
    }
    const name = a.split('=')[0];
    if (QUERY.includes(name)) query = true;
    const bare = !a.includes('=') && next !== undefined;
    const takes = bare && (WITH_VALUE.has(a)
      || ((a === '-c' || a === '--continue') && !next.startsWith('-') && next !== 'chat')
      || (a === '--oneshot' && !query && !next.startsWith('-')));
    items.push({ name: a === '--oneshot' && takes ? '-z' : name, args: takes ? [a, next] : [a] });
    if (takes) i += 1;
  }
  const has = (names) => items.some((it) => names.includes(it.name));
  return { items, word, has };
}

/** The explicit session model, ignoring option values that look like flags. */
export function modelArg(args = []) {
  const item = parse(args).items.findLast(({ name }) => name === '--model' || name === '-m');
  return item ? item.args[1] || item.args[0].split('=')[1] : null;
}

/** True when the arguments start a chat session on the router. */
export function isSession(args = []) {
  const p = parse(args);
  return (p.word === null || p.word === 'chat') && !p.has(NO_SESSION) && !p.has(OWN_ROUTE);
}

/**
 * Hermes's arguments for a session on the router: `chat` on the classic interface (its TUI takes
 * no endpoint), the relay as this session's endpoint, the router's main model unless the user
 * names one or resumes a session. A profile is chosen before the command.
 */
export function sessionArgs(args, { relay, model }) {
  const p = parse(args);
  if (!isSession(args)) {
    // A key given to Hermes (--api-key) is named, never repeated (review of 17 Dec 2026).
    throw new UserError(`hyai run hermes starts a Hermes session on the router; for anything else, run \`hermes ${redactArgs(args).join(' ')}\` directly.`, 2);
  }
  if (p.has(TUI)) throw new UserError('Hermes\'s TUI takes no endpoint for one session, so hyai run hermes uses the classic interface. Leave --tui out.');
  const z = p.items.find((it) => it.name === '-z');
  if (z) throw new UserError(`hermes -z takes no endpoint for one run. Use: hyai run hermes -q ${JSON.stringify(z.args[1] || '<prompt>')} --oneshot`);
  const profile = [];
  const rest = [];
  for (const it of p.items) {
    if (it.word === 'chat') continue;
    (PROFILE.includes(it.name) ? profile : rest).push(...it.args);
  }
  const start = model && !p.has(KEEPS_MODEL) ? ['--model', model] : [];
  return [...profile, 'chat', '--cli', '--provider', 'custom', '--base-url', relay.base, '--api-key', AGENT_KEY, ...start, ...rest];
}

/**
 * The line hyai prints when Hermes exits. Hermes prints its own `hermes --resume <id>`, which
 * starts without the router (seen 29 Nov 2026); its ids are made by its gateway during the
 * session, so the line names the session that was resumed, else Hermes's latest in this folder.
 */
export function resumeHint({ args = [] } = {}) {
  if (!isSession(args)) return null;
  const p = parse(args);
  const profile = p.items.filter((it) => PROFILE.includes(it.name)).flatMap((it) => it.args);
  const resumed = p.items.find((it) => it.name === '-r' || it.name === '--resume');
  const id = resumed && (resumed.args[1] || resumed.args[0].split('=')[1]);
  const why = `${id ? '' : 'Hermes\'s latest session in this folder; '}a plain "hermes --resume" starts without the router`;
  return `to come back to this session on the router, run: hyai run hermes ${[...profile, '--resume', id || 'latest'].join(' ')}   (${why})`;
}

/**
 * Starts the relay for a session; the caller closes it when Hermes exits. Hermes's own requests
 * name only the OpenAI SDK, so the relay names Hermes for the router.
 */
export async function startSession({ config, key, args = [], telemetry = null, relayImpl = startRouterRelay, onBusy = null, onSeat = null }) {
  sessionArgs(args, { relay: { base: '' }, model: null });
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    throw new UserError('hyai run hermes runs on macOS and Linux: there the relay can tell that a request comes from your own processes.');
  }
  return relayImpl({
    baseUrl: config.baseUrl,
    key,
    agentKey: AGENT_KEY,
    port: relayPort(config.baseUrl, process.getuid()),
    headers: { 'User-Agent': `hermes-agent/unknown (hyai-code/${VERSION})`, ...correlationMap(telemetry) },
    // On a Blast seat: the busy line when the router says this seat waits in line (busy.js).
    ...(onBusy ? { onBusy } : {}),
    // And what the router says of the seat: another machine, a seat that ended (seat-signals.js).
    ...(onSeat ? { onSeat } : {}),
  });
}

/** How to start Hermes. Nothing is written anywhere: the session's route is on the command line. */
export function prepareLaunch({ bin, config, args = [], env = process.env, relay }) {
  // Hermes never needs the router key (the relay has it). OPENAI_BASE_URL lets a Hermes that was
  // never set up start ("isn't configured yet" otherwise); its gateway does not read it.
  const { [KEY_ENV]: _key, ...rest } = env;
  const notes = ['your own Hermes config is loaded and not changed; the router is this session\'s endpoint, through a relay on 127.0.0.1 while Hermes runs.'];
  if (relay.preferred === false) notes.push('another hyai run hermes session holds this router\'s usual relay port, so this session cannot resume an earlier one or be resumed later; close the other session first.');
  return { command: bin, args: sessionArgs(args, { relay, model: config.model }), env: { ...rest, OPENAI_BASE_URL: relay.base }, configFile: null, notes };
}
