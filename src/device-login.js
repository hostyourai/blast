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
  team,
  fetchImpl = globalThis.fetch,
  openUrl = openBrowser,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  hostname = os.hostname(),
  now = Date.now,
  program = 'hyai',
} = {}) {
  const api = deviceApiUrl(baseUrl);
  let res;
  try {
    // The key is named after the program that asked for it: "blast on <host>" under blast.
    res = await post(fetchImpl, `${api}/code`, { client_name: `${program === 'blast' ? 'blast' : 'hyai'} on ${hostname || os.hostname()}`, team });
  } catch (err) {
    throw new UserError(`Cannot reach the router at ${baseUrl} (${(err && err.cause && err.cause.code) || (err && err.message) || 'network error'}).`);
  }
  const body = await res.json().catch(() => null);
  const grant = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (res.status === 429 || res.status >= 500) {
    throw new UserError(`The router could not start a browser sign-in (${(grant.error && grant.error.message) || res.status}). Try again, or paste a key: hyai login --key`);
  }
  // Anything else without a device code (a 404, a web page) is a router without browser sign-in.
  if (!res.ok || typeof grant.device_code !== 'string' || grant.device_code === '') return null;
  // A device answer is read strictly (review of 17 Dec 2026): a code to show, a lifetime and an
  // interval that are positive numbers, or no browser opens. A missing lifetime is RFC 8628's
  // default of ours (600 s); a lifetime of 0 is no lifetime.
  const positive = (value, fallback) => (value === undefined || value === null ? fallback : typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : NaN);
  const lifetime = positive(grant.expires_in, 600);
  const interval = positive(grant.interval, 5);
  if (typeof grant.user_code !== 'string' || !/^[A-Z0-9-]{4,16}$/i.test(grant.user_code) || Number.isNaN(lifetime) || Number.isNaN(interval)) {
    throw new UserError('The router\'s sign-in answer was not complete (no code to show, or no valid lifetime), so no browser opened. Try again, or paste a key: hyai login --key');
  }

  const url = deviceUrl(baseUrl, grant.user_code);
  const opened = openUrl(url);
  out.write(`${opened ? 'Your browser opens' : 'Open this page in a browser'}: ${url}\n`);
  // HostYourAI's page asks for no team; a router of a company's own does (hardening, 19 Dec 2026).
  out.write(`Check that it shows the code ${grant.user_code}, sign in if asked and approve${team ? '' : ' (choose the team first if the page asks for one)'}.\n`);
  out.write('Waiting for the approval (Ctrl-C stops)...\n');

  let wait = interval * 1000;
  const deadline = now() + lifetime * 1000;
  const expired = new UserError('The sign-in code expired before it was approved. Run hyai login again.');
  for (;;) {
    // Never a wait past the deadline, and no poll at it: the code is gone by then.
    const left = deadline - now();
    if (left <= 0) throw expired;
    await sleep(Math.min(wait, left));
    if (now() >= deadline) throw expired;
    let r;
    try {
      r = await post(fetchImpl, `${api}/token`, { device_code: grant.device_code });
    } catch {
      wait = Math.max(wait, Math.min(wait * 2, 60000)); // the network dropped: back off, never below what slow_down asked
      continue;
    }
    const body = await r.json().catch(() => ({}));
    if (r.ok && typeof body.key === 'string') {
      const text = cleanRouterText({ team: body.team || null, team_id: body.team_id || null, user: body.user || null, keyName: body.key_name || null });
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
