import { UserError } from './errors.js';
import { VERSION } from './version.js';
import { OWN, keyPageUrl, routerKind } from './routers.js';
import { cleanRouterText } from './format.js';
import { routerTools } from './mcp-servers.js';

const TIMEOUT_MS = 15000;

/**
 * GET {baseUrl}/models with the router key. Returns the rows of `data`.
 * This only reads the catalogue. It never sends a chat request, so it can
 * never make the platform start a machine.
 */
export async function fetchModels(baseUrl, key, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  let res;
  try {
    res = await fetchImpl(`${baseUrl}/models`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
        'User-Agent': `hyai-code/${VERSION}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const why = err && err.name === 'TimeoutError' ? 'no answer in time' : (err && err.cause && err.cause.code) || (err && err.message) || 'network error';
    const name = routerKind(baseUrl) === OWN ? 'your router' : 'the HostYourAI router';
    throw new RouterError('unreachable', `Cannot reach ${name} at ${baseUrl} (${why}).`);
  }

  if (res.status === 401 || res.status === 403) {
    const check = routerKind(baseUrl) === OWN
      ? `Check it on your router's My account page (${keyPageUrl(baseUrl)})`
      : `Check it on ${keyPageUrl(baseUrl)}`;
    throw new RouterError('unauthorized', `The router did not accept this key. ${check} and run "hyai login" again.`);
  }
  if (res.status === 429) {
    throw new RouterError('rate_limited', 'The router is rate limiting this key right now. Try again in a minute.');
  }
  if (!res.ok) {
    throw new RouterError('http', `The router answered ${res.status} on GET /models.`);
  }

  let body;
  try {
    body = await res.json();
  } catch {
    throw new RouterError('shape', 'The router answered GET /models with something that is not JSON. Check base_url.');
  }
  if (!body || !Array.isArray(body.data)) {
    throw new RouterError('shape', 'The router answered GET /models without a data list. Check base_url.');
  }
  // Router text is printed to the terminal: no escape sequences (format.js).
  return cleanRouterText(body.data);
}

/**
 * What a team router says this key gives each coding agent: the `access` of the key on
 * GET /api/me (the same facts its Connect page shows). A key of a team is a team
 * credential there, so the answer holds that one key. Returns null when the router cannot say
 * (unreachable, refused, an older router, a key without a team): the caller then starts on the
 * router's models, as before. Never throws and never sends a model request.
 */
export async function fetchAccess(baseUrl, key, opts = {}) {
  return accessFrom(await fetchMe(baseUrl, key, opts));
}

/**
 * GET /api/me of a team router as it answered, or null when it did not (unreachable, refused, older).
 * A session gets the team's MCP servers and notice from this one read, so a router that is just
 * restarting is asked once more; `onTrouble` hears when that did not help either. A refused key,
 * an older router and one that already took the whole timeout are not asked again. Never throws.
 */
export async function fetchMe(baseUrl, key, { onTrouble = null, retryMs = 500, ...opts } = {}) {
  let read = await readMe(baseUrl, key, opts);
  if (read.trouble === 'brief') {
    await new Promise((done) => { setTimeout(done, retryMs); });
    read = await readMe(baseUrl, key, opts);
  }
  if (read.trouble) onTrouble?.();
  return read.body ?? null;
}

async function readMe(baseUrl, key, { fetchImpl = globalThis.fetch, timeoutMs = 5000, session = null } = {}) {
  try {
    const res = await fetchImpl(`${new URL(baseUrl).origin}/api/me`, {
      method: 'GET',
      headers: { ...(session ? { 'x-claude-code-session-id': session } : {}), Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': `hyai-code/${VERSION}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { trouble: res.status >= 500 ? 'brief' : null };
    const raw = await res.json();
    const body = cleanRouterText(raw);
    // Cleaning terminal controls must never turn a different tool into an approved name.
    if (Array.isArray(raw?.mcp?.router_tools)) body.mcp.router_tools = routerTools(raw.mcp);
    return { body: body && typeof body === 'object' ? body : null };
  } catch (e) {
    return { trouble: e?.name === 'TimeoutError' ? 'timeout' : 'brief' };
  }
}

/** The key's `access` from a GET /api/me body (see fetchAccess). */
export function accessFrom(body) {
  const keys = body && Array.isArray(body.keys) ? body.keys : [];
  // A team key gets only itself back; several keys mean a personal key, which follows no
  // team route (the router says "open" for such a key itself).
  if (keys.length > 1) return { router: null, seat: 'open', codex_seat: 'open', gemini_seat: 'open' };
  return keys.length === 1 && keys[0] && typeof keys[0].access === 'object' ? keys[0].access : null;
}

const LAUNCH_TOKEN = /^hyt-[A-Za-z0-9._~+/=-]+$/;

/** The voice path when it resolves to the router's own origin, else null. */
function voicePathOnRouter(baseUrl, value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  try {
    const origin = new URL(baseUrl).origin;
    return new URL(value, origin).origin === origin ? value : null;
  } catch {
    return null;
  }
}

export class RouterError extends UserError {
  constructor(kind, message) {
    super(message);
    this.name = 'RouterError';
    this.kind = kind;
  }
}

/**
 * A launch token for the own-login launch of Claude Code (POST {baseUrl}/route/launch on
 * a team router): what goes in x-hyai-key instead of the router key, because Claude Code also sends
 * that header to Anthropic on its own startup call. The launch id and organisation are sealed into
 * it. Returns { token } on success, { missing: true } when the router is older and has no such
 * endpoint, or null when it could not be made (the caller then says so). Never throws.
 */
export async function fetchLaunchToken(baseUrl, key, { launch = null, org = null, fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  try {
    const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}/route/launch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': `hyai-code/${VERSION}` },
      body: JSON.stringify({ ...(launch ? { launch } : {}), ...(org ? { org } : {}) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404 || res.status === 405) return { missing: true };
    if (!res.ok) return null;
    const body = await res.json();
    // The token travels in a header line (x-hyai-key, ANTHROPIC_CUSTOM_HEADERS): one word, no line breaks.
    if (!body || typeof body.token !== 'string' || !LAUNCH_TOKEN.test(body.token)) return null;
    // `voice`: the router's dictation path (since 14 Nov 2026), absent on older routers. The voice
    // bridge sends the launch token there, so it has to stay on this router: "//host/..." also
    // starts with a slash and resolves to another host.
    return { token: body.token, voice: voicePathOnRouter(baseUrl, body.voice) };
  } catch {
    return null;
  }
}
