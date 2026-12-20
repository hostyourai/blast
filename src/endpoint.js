import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { UserError } from './errors.js';
import { configDir } from './paths.js';
import { ORGANISATION, checkLock, readFile, setSetting, unsetSetting } from './settings.js';
import { isLoopback, keyKind, normaliseEndpoint } from './routers.js';
import { parkInKeychain, parkedInKeychain, unparkFromKeychain } from './keystore.js';
import { NOT_CHAT_ID } from './preferences.js';
import { terminalText } from './format.js';
import { VERSION } from './version.js';

// Your own endpoint (17 Dec 2026): an OpenAI-compatible base URL of the
// person's own, a local Ollama for one. Sessions start there with the agent pointed at it, and
// nothing goes to HostYourAI: no seat, no telemetry, no model list of ours. Its credentials are
// its own (review of 17 Dec 2026): one key per origin, in the keychain on macOS or in
// endpoints.json (0600) next to the settings, none at all on this machine. The HostYourAI key
// never goes there, and a key of ours is refused as an endpoint key. HostYourAI stays the
// default: `hyai login` without --endpoint makes it the place sessions start again.

/** The address rules live with the other router addresses (routers.js); here too for callers of this module. */
export { normaliseEndpoint };

/** The Bearer value an agent gets when the endpoint takes no key: agents want one, the endpoint ignores it. */
export const NO_KEY = 'no-key';

/**
 * The variable that holds the endpoint's key in the agent's environment (review of 17 Dec 2026):
 * never HYAI_API_KEY, which a hyai started inside the agent would read as the HostYourAI key and
 * send to HostYourAI. Claude Code keeps its own ANTHROPIC_AUTH_TOKEN, which hyai never reads.
 */
export const ENDPOINT_KEY_ENV = 'HYAI_ENDPOINT_KEY';

// What of the shell never reaches an agent on an own endpoint (review of 17 Dec 2026): a launch
// there can run inside a router launch, whose agent holds the router key in ANTHROPIC_AUTH_TOKEN,
// HYAI_API_KEY or HYAI_MCP_KEY, the router's telemetry destination and key in OTEL_*, and headers
// in ANTHROPIC_CUSTOM_HEADERS. The agent variables of hyai and of the vendors go, and so does any
// variable whose value holds a key of ours, under whatever name. hyai's own switches stay.
const ROUTER_VARS = /^(HYAI_|ANTHROPIC_|OPENAI_|OTEL_|GEMINI_|GOOGLE_API_KEY$|CODEX_API_KEY$|OPENCODE_CONFIG|PI_CODING_AGENT_DIR$|CLAUDE_CODE_ENABLE_TELEMETRY$|CLAUDE_CODE_SUBAGENT_MODEL$)/;
const KEPT = new Set(['HYAI_KEYSTORE', 'HYAI_KEYCHAIN_PATH', 'HYAI_DEBUG']);
const OUR_KEY = /(^|[^A-Za-z0-9_-])(hyai-rt-|hyr-)[A-Za-z0-9]/;

/** The environment an agent on an own endpoint starts from: the shell without anything of a router, telemetry off. */
export function endpointEnv(env = process.env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if ((ROUTER_VARS.test(name) && !KEPT.has(name)) || OUR_KEY.test(String(value))) continue;
    out[name] = value;
  }
  // An agent that would switch telemetry on by itself from a variable keeps it off.
  out.OTEL_SDK_DISABLED = 'true';
  out.CLAUDE_CODE_ENABLE_TELEMETRY = '0';
  return out;
}

/**
 * The key as typed or stored: a whole "Bearer <key>" header value is the key after the word;
 * anything with a space left in it, or a key of ours, is refused without repeating it.
 */
export function endpointKeyFrom(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim().replace(/^bearer\s+/i, '');
  if (key === '') return null;
  if (/\s/.test(key)) throw new UserError('An endpoint key has no spaces: paste the key itself, not a header or a sentence.', 2);
  assertNotOurKey(key);
  return key;
}

/** The endpoint sessions start on, or null: set with login --endpoint. HYAI_BASE_URL and a router the organisation locked win over it. */
export function activeEndpoint(env = process.env) {
  if (env.HYAI_BASE_URL || env[ORGANISATION]?.locked.includes('base_url')) return null;
  const stored = readFile(env).endpoint;
  if (typeof stored !== 'string' || stored === '') return null;
  try {
    return normaliseEndpoint(stored);
  } catch {
    return null;
  }
}

/** Where the keys of endpoints live when there is no keychain. */
export function endpointsFile(env = process.env) {
  return path.join(configDir(env), 'endpoints.json');
}

const originOf = (url) => new URL(url).origin;
const parkedName = (origin) => `endpoint:${origin}`;

/** Whether endpoints.json holds what hyai writes there: { keys: { <origin>: "<key>" } }. */
function validKeys(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const { keys } = data;
  return Boolean(keys) && typeof keys === 'object' && !Array.isArray(keys) && Object.values(keys).every((v) => typeof v === 'string');
}

/**
 * The stored keys per origin. A file that is not there is no keys; one that cannot be read, or
 * holds something else, is never taken as none (review of 17 Dec 2026): the next write would then
 * lose every key in it. A read stops with one line; a write keeps the file aside first (keepAside).
 */
function readKeys(env) {
  const file = endpointsFile(env);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new UserError(`Cannot read ${file} (${err.code || 'unreadable'}); hyai leaves it as it is.`);
  }
  let data = null;
  try {
    data = JSON.parse(text);
  } catch { /* not JSON: said below */ }
  if (!validKeys(data)) {
    throw new UserError(`${file} cannot be read as endpoint keys; hyai leaves it as it is. Give the key again with hyai login --endpoint <url>: the file is then kept aside first, or fix it yourself.`);
  }
  return { ...data.keys };
}

/**
 * Before a write: an endpoints.json that cannot be read moves aside to endpoints.json.broken-<time>
 * (still 0600), and `say` tells where. A file that cannot be read at all stops the write.
 */
function keepAside(env, say) {
  const file = endpointsFile(env);
  try {
    readKeys(env);
    return;
  } catch (err) {
    if (!fs.existsSync(file) || /^Cannot read /.test(err.message)) throw err;
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const aside = `${file}.broken-${stamp}`;
  fs.renameSync(file, aside);
  if (say) say(`${path.basename(file)} could not be read: kept as ${path.basename(aside)} next to it, and a new one is written.\n`);
}

function writeKeys(keys, env) {
  const file = endpointsFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ keys }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The key stored for this endpoint's origin, or null. Never the HostYourAI key. */
export function endpointKey(url, env = process.env) {
  const origin = originOf(url);
  const parked = parkedInKeychain(parkedName(origin), env);
  if (parked) return parked;
  const key = readKeys(env)[origin];
  return typeof key === 'string' && key !== '' ? key : null;
}

/**
 * Stores (or, with no key, forgets) the key of this endpoint's origin. Returns where it went.
 * `say` hears when an unreadable endpoints.json was kept aside first.
 */
export function storeEndpointKey(url, key, env = process.env, say = null) {
  const origin = originOf(url);
  keepAside(env, say);
  const keys = readKeys(env);
  unparkFromKeychain(parkedName(origin), env);
  if (key && parkInKeychain(parkedName(origin), key, env)) {
    if (origin in keys) {
      delete keys[origin];
      writeKeys(keys, env);
    }
    return 'keychain';
  }
  if (key) keys[origin] = key;
  else if (origin in keys) delete keys[origin];
  else return null;
  writeKeys(keys, env);
  return key ? 'file' : null;
}

/**
 * hyai logout on an endpoint: its key goes from the keychain and the file, and sessions start at
 * the router sign-in again. Returns the endpoint that was left, or null when none was in use.
 */
export function forgetEndpoint(env = process.env, say = null) {
  const stored = readFile(env).endpoint;
  if (typeof stored !== 'string' || stored === '') return null;
  let base = null;
  try {
    base = normaliseEndpoint(stored);
  } catch { /* an address that is no address has no key to forget */ }
  if (base) storeEndpointKey(base, null, env, say);
  unsetSetting('endpoint', env);
  return base || 'an address that is not valid';
}

/** A key of ours (hyai-, hyr-) never goes to an endpoint that is not ours, also not inside a header value. */
export function assertNotOurKey(key) {
  if (keyKind(String(key).trim().replace(/^bearer\s+/i, '')) || OUR_KEY.test(String(key))) {
    throw new UserError('That is a HostYourAI key, and a HostYourAI key never goes to another endpoint. For a router of HostYourAI: hyai login -r <url>', 2);
  }
}

/**
 * The model ids of an endpoint: the standard GET {base}/models of the OpenAI API, a list under
 * `data` with an `id` each, nothing of ours. Embedding, speech and moderation models are left
 * out (preferences.js). The key goes along only when there is one.
 */
export async function endpointModels(base, key, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  let res;
  try {
    res = await fetchImpl(`${base}/models`, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': `hyai-code/${VERSION}`, ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new UserError(`Cannot reach your endpoint at ${base} (${(err && err.cause && err.cause.code) || (err && err.name === 'TimeoutError' ? 'no answer in time' : 'no network')}).`);
  }
  if (res.status === 401 || res.status === 403) throw new UserError(`Your endpoint at ${base} did not take the key (HTTP ${res.status}). Give it again: hyai login --endpoint ${base}`);
  if (!res.ok) throw new UserError(`Your endpoint at ${base} answered HTTP ${res.status} on GET /models.`);
  let body;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!body || !Array.isArray(body.data)) throw new UserError(`Your endpoint at ${base} did not list its models the OpenAI way (GET /models, a list under "data"). Is the path right? Most serve it at /v1.`);
  const ids = body.data
    .map((row) => (row && typeof row.id === 'string' ? terminalText(row.id).trim() : ''))
    .filter((id) => id !== '' && !NOT_CHAT_ID.test(id));
  if (ids.length === 0) throw new UserError(`Your endpoint at ${base} lists no chat model. Load one there first (for Ollama: ollama pull <model>).`);
  return [...new Set(ids)];
}

/**
 * hyai login --endpoint <url>: the key (none on this machine), a check that the endpoint lists a
 * model with it, then the key per origin and the address as the place sessions start.
 */
export async function loginEndpoint(given, { env = process.env, out, ask, fetchImpl }) {
  checkLock(env, 'base_url');
  const base = normaliseEndpoint(given);
  const origin = originOf(base);
  const local = isLoopback(base);
  const typed = await ask(local ? `Key for ${origin} (Enter for none): ` : `Key for ${origin} (input stays hidden): `);
  // "Bearer <key>" is the key after the word; a key of ours is refused before any request.
  const key = endpointKeyFrom(typed);
  if (!key && !local) throw new UserError(`Your endpoint at ${origin} needs a key: paste it at the prompt (only an endpoint on this machine goes without one).`);
  const ids = await endpointModels(base, key, fetchImpl ? { fetchImpl } : {});
  storeEndpointKey(base, key, env, (line) => out.write(line));
  const data = readFile(env);
  setSetting('endpoint', base, env);
  out.write(`Your endpoint at ${base} answers with ${ids.length} ${ids.length === 1 ? 'model' : 'models'} (first: ${ids[0]}). Sessions start there now: no seat and no telemetry, nothing goes to HostYourAI${key ? '; its key is kept for this endpoint only' : ''}.\n`);
  if (data.endpoint && data.endpoint !== base) out.write(`It replaces ${data.endpoint}.\n`);
  if (env.HYAI_BASE_URL) out.write('Note: HYAI_BASE_URL is set in this shell and wins over your endpoint.\n');
  out.write('Back to HostYourAI: hyai login\n');
  return 0;
}

/** After a sign-in at a router: sessions start there again, not on the endpoint. */
export function leaveEndpoint(env = process.env, out = null) {
  if (!readFile(env).endpoint) return;
  unsetSetting('endpoint', env);
  if (out) out.write('Your own endpoint is no longer used: sessions start here again (hyai login --endpoint <url> goes back).\n');
}
