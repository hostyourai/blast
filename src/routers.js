import { DEFAULT_BASE_URL, normaliseBaseUrl } from './settings.js';
import { UserError } from './errors.js';

// Two kinds of router speak the same OpenAI-compatible API:
//   hostyourai  the HostYourAI router, https://hostyourai.com/api/v1, keys hyai-rt-...
//   own         a router of your own (a team router), https://<host>/v1, keys hyr-...
// Pure functions: no network, no files.

export const HOSTYOURAI = 'hostyourai';
export const OWN = 'own';
// A third kind (17 Dec 2026), not a router of ours: an OpenAI-compatible endpoint of the person's
// own, a local Ollama for one (endpoint.js). No seats, no telemetry, its own key or none.
export const ENDPOINT = 'endpoint';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** True for an address on this machine (localhost, 127.0.0.1, [::1]). */
export function isLoopback(value) {
  try {
    return LOOPBACK.has(new URL(value).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * The base URL of an endpoint of your own: https, or http on this machine; an address without a
 * path gets /v1 (Ollama, vLLM and most others serve the OpenAI API there); no user or password in
 * it (it would be printed and stored as plain text). Throws a UserError that says what to fix.
 */
export function normaliseEndpoint(value) {
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    // Never the input itself (review of 17 Dec 2026): it can hold a password or a key.
    throw new UserError('That is not an address. For example: blast login --endpoint http://localhost:11434', 2);
  }
  if (url.username || url.password) throw new UserError('An endpoint address holds no user or password: give the key at the prompt instead.', 2);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.href))) {
    throw new UserError('An endpoint address starts with https:// (http:// only on this machine: localhost, 127.0.0.1).', 2);
  }
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path === '' ? '/v1' : path}`;
}

const HOSTYOURAI_KEY_PAGE = 'https://hostyourai.com/app/api-keys';
const HOSTYOURAI_HOSTS = new Set(['hostyourai.com', 'www.hostyourai.com', 'staging.hostyourai.com']);

/** True for a host HostYourAI itself serves (the list above). */
export function isHostYourAiHost(hostname) {
  return HOSTYOURAI_HOSTS.has(String(hostname || '').toLowerCase());
}

/** "own" for a hyr- key, "hostyourai" for a hyai- key, null when the prefix says nothing. */
export function keyKind(key) {
  const k = String(key || '').trim();
  if (k.startsWith('hyr-')) return OWN;
  if (k.startsWith('hyai-')) return HOSTYOURAI;
  return null;
}

/**
 * The kind of router behind a base URL. hostyourai.com is always HostYourAI.
 * Elsewhere the path decides: the HostYourAI platform serves its API under
 * /api/v1 (also on a local copy), a team router under /v1.
 */
export function routerKind(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if (HOSTYOURAI_HOSTS.has(url.hostname.toLowerCase())) return HOSTYOURAI;
  return /\/api\/v1\/?$/i.test(url.pathname) ? HOSTYOURAI : OWN;
}

export function describeKind(kind) {
  if (kind === ENDPOINT) return 'your endpoint';
  return kind === OWN ? 'your own router' : 'HostYourAI';
}

/**
 * The page where a person finds or makes a key for this router: the API keys
 * page on HostYourAI, the My account page in the UI of a router of your own.
 * Both live next to the API base (/api/v1 and /v1).
 */
export function keyPageUrl(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    return HOSTYOURAI_KEY_PAGE;
  }
  if (routerKind(baseUrl) === OWN) {
    const prefix = url.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '');
    return `${url.origin}${prefix}/ui#/account`;
  }
  const prefix = url.pathname.replace(/\/+$/, '').replace(/\/api\/v1$/i, '');
  return `${url.origin}${url.pathname === prefix ? '' : prefix}/app/api-keys`;
}

/** Where the router serves next to its API base: the part before /v1 (own) or /api/v1 (HostYourAI). */
export function routerRoot(baseUrl) {
  const url = new URL(baseUrl);
  const strip = routerKind(baseUrl) === OWN ? /\/v1$/i : /\/api\/v1$/i;
  return `${url.origin}${url.pathname.replace(/\/+$/, '').replace(strip, '')}`;
}

/** The device sign-in API of `hyai login` in the browser. */
export function deviceApiUrl(baseUrl) {
  return `${routerRoot(baseUrl)}/api/device`;
}

/**
 * The approval page for a sign-in code, built from the router address the person chose: never
 * from an address the router's answer names, so a code cannot send the browser elsewhere.
 */
export function deviceUrl(baseUrl, userCode) {
  const page = routerKind(baseUrl) === OWN ? '/ui#/device' : '/app/device';
  return `${routerRoot(baseUrl)}${page}?code=${encodeURIComponent(userCode)}`;
}

/**
 * Turns what a person types after --router into the API base URL.
 *   https://acme.route.hostyourai.com          -> https://acme.route.hostyourai.com/v1
 *   https://acme.route.hostyourai.com/ui       -> https://acme.route.hostyourai.com/v1
 *   http://127.0.0.1:4000/v1/                  -> http://127.0.0.1:4000/v1
 *   https://hostyourai.com (any path)          -> https://hostyourai.com/api/v1
 * A missing scheme means https. The https rule of base_url still applies.
 */
export function normaliseRouterUrl(input) {
  let text = String(input || '').trim();
  if (text === '') throw new UserError('Give the router address: hyai login --router https://<your-router>');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    // Never the input itself (review of 17 Dec 2026): it can hold a password or a key.
    throw new UserError('That is not a router address. For example: hyai login --router https://<your-router>');
  }
  if (url.username || url.password) throw new UserError('A router address holds no user or password: the key goes at the prompt.');
  url.search = '';
  url.hash = '';

  const host = url.hostname.toLowerCase();
  if (host === 'hostyourai.com' || host === 'www.hostyourai.com') return normaliseBaseUrl(DEFAULT_BASE_URL);
  if (HOSTYOURAI_HOSTS.has(host)) return normaliseBaseUrl(`${url.origin}/api/v1`);

  let path = url.pathname.replace(/\/+$/, '');
  if (/\/api\/v1$/i.test(path) || /\/v1$/i.test(path)) {
    // Already the API base.
  } else {
    // The router UI or its root: the API lives next to it under /v1.
    path = path.replace(/\/ui(\/.*)?$/i, '');
    path = `${path}/v1`;
  }
  url.pathname = path;
  return normaliseBaseUrl(url.href);
}

/**
 * Whether a key and a router address belong together. Returns null when they
 * do (or when the key prefix says nothing), else { problem, fix }.
 */
export function mismatch(key, baseUrl, { fromEnv = false } = {}) {
  const kk = keyKind(key);
  const rk = routerKind(baseUrl);
  if (!kk || !rk || kk === rk) return null;
  if (kk === OWN) {
    return {
      problem: `This is a key for your own router (hyr-), but the router address is HostYourAI (${baseUrl})`,
      fix: fromEnv
        ? 'HYAI_BASE_URL in your shell wins: point it at https://<your-router>/v1, or unset it and run hyai login --router https://<your-router>'
        : 'Run: hyai login --router https://<your-router>',
    };
  }
  return {
    problem: `This is a HostYourAI key (hyai-rt-), but the router address is your own router (${baseUrl})`,
    fix: fromEnv
      ? `HYAI_BASE_URL in your shell wins: unset it, or point it at ${DEFAULT_BASE_URL}`
      : 'Run: hyai login --router https://hostyourai.com',
  };
}

/** The My account page of an own router, or the placeholder when the address is HostYourAI. */
function ownKeyPage(baseUrl) {
  return routerKind(baseUrl) === OWN ? keyPageUrl(baseUrl) : 'https://<your-router>/ui#/account';
}

/** One line for a 401 at login: says the key does not fit and points at the other router type. */
export function rejectedKeyMessage(key, baseUrl) {
  const where = `${describeKind(routerKind(baseUrl))} at ${baseUrl}`;
  const kk = keyKind(key);
  if (kk === OWN) {
    return `The router (${where}) did not accept this key. A key starting with hyr- belongs to your own router: `
      + `check the address with hyai login --router https://<your-router>, and the key on ${ownKeyPage(baseUrl)}.`;
  }
  if (kk === HOSTYOURAI) {
    const other = routerKind(baseUrl) === OWN
      ? ' A key starting with hyai-rt- belongs to HostYourAI: run hyai login --router https://hostyourai.com.'
      : '';
    return `The router (${where}) did not accept this key. Check it on ${routerKind(baseUrl) === OWN ? HOSTYOURAI_KEY_PAGE : keyPageUrl(baseUrl)}.${other}`;
  }
  return `The router (${where}) did not accept this key. Check the key and the address (hyai login --router <url>).`;
}
