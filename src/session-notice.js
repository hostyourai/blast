// The session notice (20 Nov 2026). A team or company on a router of its own can have
// hyai show a short notice before the coding agent starts, such as where the session's data
// goes. The router gives it in GET /api/me for the key in use (`session_notice`: the company's
// text, the team's text, whether to wait for Enter). hyai prints it on stderr as a calm block;
// with `ack` and a terminal it waits for Enter, once per session; without a terminal it prints
// and goes on. The last answer is cached per router and key, so a short outage still shows it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cacheDir } from './paths.js';
import { askLine } from './prompt.js';

/** The notice of the key in use from a GET /api/me body: null for none. */
export function noticeFrom(body, key) {
  const keys = body && Array.isArray(body.keys) ? body.keys : [];
  const own = keys.length === 1 ? keys[0] : keys.find((k) => k && typeof k.prefix === 'string' && k.prefix && String(key).startsWith(k.prefix));
  const n = own && own.session_notice;
  if (!n || typeof n !== 'object') return null;
  const text = (v) => (typeof v === 'string' && v.trim() ? v : null);
  const out = { company: text(n.company), team: text(n.team), team_name: text(n.team_name), ack: n.ack === true, id: typeof n.id === 'string' ? n.id : null };
  return out.company || out.team ? out : null;
}

// Never a control character on the terminal, whatever a router sends.
const plain = (s) => String(s).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '');

function wrap(line, width) {
  const out = [];
  let rest = line;
  while (rest.length > width) {
    let cut = rest.lastIndexOf(' ', width);
    if (cut <= 0) cut = width;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^ /, '');
  }
  out.push(rest);
  return out;
}

/** The notice as a calm block of plain lines: the company's part above the team's. */
export function renderNotice(n, { width = 72 } = {}) {
  const inner = Math.max(30, width - 2);
  const parts = [];
  const body = (text) => plain(text).split('\n').flatMap((l) => wrap(l, inner));
  if (n.company && n.team) {
    parts.push('Notice from your company', ...body(n.company), '', `Notice from team ${plain(n.team_name || 'your team')}`, ...body(n.team));
  } else if (n.company) {
    parts.push('Notice from your company', ...body(n.company));
  } else {
    parts.push(`Notice from ${n.team_name ? `team ${plain(n.team_name)}` : 'your team'}`, ...body(n.team));
  }
  return ['', ...parts.map((l) => (l ? `| ${l}` : '|')), ''].join('\n') + '\n';
}

function cacheFile(baseUrl, key, env) {
  let origin = baseUrl;
  try { origin = new URL(baseUrl).origin; } catch { /* as given */ }
  const id = crypto.createHash('sha256').update(`${origin}\n${key}`).digest('hex').slice(0, 24);
  return path.join(cacheDir(env), `session-notice-${id}.json`);
}

/**
 * The notice to show: the router's answer when it gave one (and the cache updated to match),
 * else the cached one. `me` is the GET /api/me body, null when the router did not answer.
 */
export function currentNotice({ me, baseUrl, key, env = process.env }) {
  const file = cacheFile(baseUrl, key, env);
  if (me) {
    const n = noticeFrom(me, key);
    try {
      if (n) {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify({ notice: n, saved_ms: Date.now() }), { mode: 0o600 });
      } else fs.rmSync(file, { force: true });
    } catch { /* a cache that cannot be written only loses the fallback */ }
    return n;
  }
  try {
    return noticeFrom({ keys: [{ session_notice: JSON.parse(fs.readFileSync(file, 'utf8')).notice }] }, key);
  } catch {
    return null;
  }
}

/** Show the notice before `agent` starts; with ack on a terminal, wait for Enter. */
export async function showNotice(n, { agent, err = process.stderr, input = process.stdin }) {
  if (!n) return;
  const width = Math.min(80, err.columns || 80);
  err.write(renderNotice(n, { width }));
  if (!n.ack) return;
  if (input && input.isTTY && err.isTTY) {
    await askLine(`Press Enter to start ${agent}. `, { input, output: err });
  } else {
    err.write(`hyai code: no terminal to confirm on, so ${agent} starts without waiting for Enter.\n`);
  }
}
