import { statusBudget } from '../budget.js';
import fs from 'node:fs';
import { readSignIn } from '../session.js';
import { VERSION } from '../version.js';
import { UserError } from '../errors.js';
import { terminalText } from '../format.js';
import { activeEndpoint } from '../endpoint.js';

// Text from the router goes to a terminal: escape sequences and control characters are dropped,
// so a model id or a reason can never move the cursor or recolour the screen.
const clean = terminalText;

/** One request as a short phrase: the model, and who chose it. */
export function lastPhrase(r) {
  if (!r) return 'no requests yet';
  if (!r.model || r.status >= 400) return `no answer (${r.status})`;
  if (r.chosen_by === 'autopilot') return `Autopilot → ${clean(r.model)}`;
  const by = r.chosen_by === 'own_account' ? 'on your own account' : r.chosen_by === 'route' ? `route step ${r.step}` : 'asked by name';
  return `${clean(r.model)} · ${by}`;
}

/**
 * hyai last [--line] [--json] [n]: the model that answered this key's last
 * requests, and for Autopilot or a route why. --line prints one short line
 * (it is what the Claude Code status line shows).
 */
/**
 * The session the status line belongs to: Claude Code hands its status line command a JSON
 * object on stdin with `session_id`. Without it the line shows the key's last request, which
 * can come from another session on the same key (seen 12 Nov 2026).
 */
async function statusInput(stdin) {
  if (!stdin || stdin.isTTY) return null;
  try {
    let raw = '';
    stdin.setEncoding('utf8');
    for await (const chunk of stdin) { raw += chunk; if (raw.length > 65536) break; }
    const { session_id: id, model } = JSON.parse(raw || '{}');
    return { selected: typeof model?.id === 'string' ? model.id : null, session: typeof id === 'string' && /^[\w-]{1,80}$/.test(id) ? id : null };
  } catch { return null; }
}

export async function readSession(stdin = process.stdin) {
  return (await statusInput(stdin))?.session || null;
}

/**
 * The status line of a session on both lanes (lane-relay.js): which lane it is on now. Read from
 * the relay's file, so it costs no request: "your Claude, then the Blast fast lane", or "Blast
 * fast lane" with the time the Claude login is asked again.
 */
export function lanePhrase(state, now = Date.now()) {
  if (!state || typeof state !== 'object') return '';
  const model = clean(String(state.model || '').split('/').pop());
  const seat = model ? `Blast fast lane (${model})` : 'Blast fast lane';
  if (state.lane === 'seat' && Number(state.until) > now) {
    const at = new Date(Number(state.until)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    return `${seat} · your Claude limit resets at ${at}`;
  }
  return `your Claude · then ${seat}`;
}

export async function last(args, { env = process.env, out = process.stdout, fetchImpl = globalThis.fetch, stdin = process.stdin, now = Date.now } = {}) {
  const line = args.includes('--line'), asJson = args.includes('--json');
  const laneAt = args.indexOf('--lane');
  if (line && laneAt >= 0) {
    let state = null;
    try { state = JSON.parse(fs.readFileSync(String(args[laneAt + 1] || ''), 'utf8')); } catch { /* no file: an empty line */ }
    out.write(`${lanePhrase(state, now())}\n`);
    return 0;
  }
  // A session on your own endpoint (endpoint.js): the status line asks HostYourAI nothing.
  if (line && activeEndpoint(env)) { out.write('\n'); return 0; }
  const input = line ? await Promise.race([statusInput(stdin), new Promise((r) => setTimeout(() => r(null), 300))]) : null;
  if (line && env.HYAI_BUDGET_FILE) {
    const zone = typeof env.TZ === 'string' && env.TZ.trim() ? env.TZ.trim() : undefined;
    out.write(`${statusBudget(env.HYAI_BUDGET_FILE, input?.selected || env.ANTHROPIC_MODEL, now(), zone)}\n`);
    return 0;
  }
  const session = input?.session;
  const n = Math.min(50, Math.max(1, Number(args.find((a) => /^\d+$/.test(a))) || (line ? 1 : 10)));
  let rows = [];
  try {
    const { settings, key } = readSignIn(env);
    const res = await fetchImpl(`${settings.base_url}/route/last?limit=${n}${session ? `&session=${encodeURIComponent(session)}` : ''}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': `hyai-code/${VERSION}` },
      signal: AbortSignal.timeout(line ? 2000 : 8000),
    });
    if (!res.ok) throw new UserError(res.status === 404 ? 'This router does not report the last requests of a key yet.' : `The router answered ${res.status}.`, 1);
    rows = (await res.json()).requests || [];
  } catch (err) {
    // A status line never shows an error: it stays empty and the session goes on.
    if (line) { out.write('\n'); return 0; }
    throw err;
  }
  if (asJson) { out.write(`${JSON.stringify(rows, null, 2)}\n`); return 0; }
  if (line) { out.write(`${rows[0] ? lastPhrase(rows[0]) : ''}\n`); return 0; }
  if (rows.length === 0) { out.write('No requests with this key yet.\n'); return 0; }
  for (const r of rows) {
    const t = new Date(r.at_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    out.write(`${t}  asked ${clean(r.asked) || '?'}  ->  ${lastPhrase(r)}${r.plain || r.reason ? `\n       ${clean(r.plain || r.reason)}` : ''}\n`);
  }
  return 0;
}
