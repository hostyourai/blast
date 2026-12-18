import os from 'node:os';
import { spawn } from 'node:child_process';
import { VERSION } from './version.js';
import { UserError } from './errors.js';
import { deviceApiUrl, deviceUrl } from './routers.js';
import { cleanRouterText } from './format.js';

// `hyai login` in the browser: the device authorization grant of the router (RFC 8628 shape).
// The person approves in the router's own UI with their normal sign-in,
// and this side polls until the key arrives. Nothing here prints or stores the key.

/** Opens a page in the default browser, without a shell. False when it cannot here. */
export function openBrowser(url, { platform = process.platform, env = process.env } = {}) {
  const cmd = platform === 'darwin' ? 'open' : platform === 'linux' && (env.DISPLAY || env.WAYLAND_DISPLAY) ? 'xdg-open' : null;
  if (!cmd) return false;
  try {
    const child = spawn(cmd, [url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const post = (fetchImpl, url, body) => fetchImpl(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': `hyai-code/${VERSION}` },
  body: JSON.stringify(body),
  // A redirect could carry the device code to another host: the router answers itself or not at all.
  redirect: 'error',
  signal: AbortSignal.timeout(15000),
});

/**
 * Signs in through the browser. Returns { key, team, user, keyName }, or null when the router
 * has no browser sign-in (an older router, or hostyourai.com today): the caller then asks for a
 * key instead.
 */
export async function browserLogin(baseUrl, {
  out,
  fetchImpl = globalThis.fetch,
  openUrl = openBrowser,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  hostname = os.hostname(),
  now = Date.now,
} = {}) {
  const api = deviceApiUrl(baseUrl);
  let res;
  try {
    res = await post(fetchImpl, `${api}/code`, { client_name: `hyai on ${hostname}` });
  } catch (err) {
    throw new UserError(`Cannot reach the router at ${baseUrl} (${(err && err.cause && err.cause.code) || (err && err.message) || 'network error'}).`);
  }
  const grant = await res.json().catch(() => ({}));
  if (res.status === 429 || res.status >= 500) {
    throw new UserError(`The router could not start a browser sign-in (${(grant.error && grant.error.message) || res.status}). Try again, or paste a key: hyai login --key`);
  }
  // Anything else without a code (a 404, a web page) is a router without browser sign-in.
  if (!res.ok || typeof grant.device_code !== 'string' || !/^[A-Z0-9-]{4,16}$/i.test(String(grant.user_code))) return null;

  const url = deviceUrl(baseUrl, grant.user_code);
  const opened = openUrl(url);
  out.write(`${opened ? 'Your browser opens' : 'Open this page in a browser'}: ${url}\n`);
  out.write(`Check that it shows the code ${grant.user_code}, sign in if asked, choose the team and approve.\n`);
  out.write('Waiting for the approval (Ctrl-C stops)...\n');

  let wait = (Number(grant.interval) || 5) * 1000;
  const deadline = now() + (Number(grant.expires_in) || 600) * 1000;
  const expired = new UserError('The sign-in code expired before it was approved. Run hyai login again.');
  for (;;) {
    await sleep(wait);
    if (now() > deadline) throw expired;
    let r;
    try {
      r = await post(fetchImpl, `${api}/token`, { device_code: grant.device_code });
    } catch {
      wait = Math.max(wait, Math.min(wait * 2, 60000)); // the network dropped: back off, never below what slow_down asked
      continue;
    }
    const body = await r.json().catch(() => ({}));
    if (r.ok && typeof body.key === 'string') {
      const text = cleanRouterText({ team: body.team || null, user: body.user || null, keyName: body.key_name || null });
      return { key: body.key, ...text };
    }
    const code = body.error && body.error.code;
    if (code === 'authorization_pending') continue;
    if (code === 'slow_down') { wait += 5000; continue; }
    if (r.status >= 500 || r.status === 429) { wait = Math.max(wait, Math.min(wait * 2, 60000)); continue; }
    if (code === 'access_denied') throw new UserError('The sign-in was denied in the browser. Nothing was stored.');
    if (code === 'expired_token') throw expired;
    throw new UserError(`The sign-in did not work: ${(body.error && body.error.message) || r.status}. Nothing was stored.`);
  }
}
