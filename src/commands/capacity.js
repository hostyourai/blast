import { loadSettings } from '../settings.js';
import { assertKeyFits, requireKey } from '../session.js';
import { OWN, routerKind } from '../routers.js';
import { VERSION } from '../version.js';
import { UserError } from '../errors.js';
import { cleanRouterText, terminalText } from '../format.js';

// `hyai capacity`: the measured load and speed of your own GPU box. It prints what the router
// answers on GET /api/usage/capacity/now; nothing is worked out here and no model is called.

/** What the command exits with, by the router's verdict. */
export const EXIT = { room: 0, busy: 10, full: 11, unknown: 12, none: 13 };

/** The router reads an engine at most every 5 seconds: asking more often brings the same answer. */
const INTERVAL_MS = 5000;
/** --wait rides out this many failed polls in a row (a router rollout, a network blip). */
const MAX_TRANSIENT = 3;

/** How long one poll may take: 15 s, or the time --wait has left, but never under 1 s. */
export const pollTimeoutMs = (leftMs) => Math.max(1000, Math.min(15000, leftMs));

/** A failed poll that may pass by itself: worth another try while waiting. */
function transient(message) {
  const e = new UserError(message);
  e.transient = true;
  return e;
}

export function parseArgs(args) {
  const o = { json: false, wait: false, timeoutS: 600, model: null, machine: null };
  for (let i = 0; i < args.length; i += 1) {
    const eq = args[i].startsWith('--') ? args[i].indexOf('=') : -1;
    const flag = eq > 0 ? args[i].slice(0, eq) : args[i];
    const inline = eq > 0 ? args[i].slice(eq + 1) : null;
    const value = () => {
      const v = inline !== null ? inline : args[i += 1];
      if (v === undefined || v === '') throw new UserError(`${flag} needs a value.`, 2);
      return v;
    };
    if (flag === '--json') o.json = true;
    else if (flag === '--wait') o.wait = true;
    else if (flag === '--timeout') {
      o.timeoutS = Number(value());
      if (!Number.isFinite(o.timeoutS) || o.timeoutS <= 0) throw new UserError('--timeout needs a number of seconds above zero, such as --timeout 300.', 2);
    } else if (flag === '--model') o.model = value();
    else if (flag === '--machine') o.machine = value();
    else throw new UserError(`Unknown option "${args[i]}" for hyai capacity. Options: --json, --wait, --timeout <seconds>, --model <id>, --machine <id>.`, 2);
  }
  return o;
}

const clean = terminalText;
const words = (reason) => clean(reason || 'no reason given').replace(/_/g, ' ');

const num = (v) => typeof v === 'number' && Number.isFinite(v);
const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const NOT_MEASURED = 'not measured yet';
const row = (label, value) => `${label.padEnd(10)} ${value}`;
const speed = (s, about = '') => (s && num(s.ttft_p50_ms) && num(s.tokens_per_s_p50)
  ? `first token ${about}${secs(s.ttft_p50_ms)}, ${about}${Math.round(s.tokens_per_s_p50)} tokens/s${about ? '' : ' per request'}`
  : NOT_MEASURED);
const boxName = (b) => `${clean(b.machine)}${Array.isArray(b.models) && b.models.length ? ` (${b.models.map(clean).join(', ')})` : ''}`;
const read = (b) => b.live && b.live.state === 'read';

/** One box as measured figures, one per line. Where the router has no figure: not measured yet. */
function boxLines(b) {
  const m = b.measured || {};
  const live = b.live;
  const now = read(b)
    ? `${live.running} running, ${live.waiting} waiting${num(live.cache_use) ? `, KV cache ${Math.round(live.cache_use * 100)}%` : ''}`
    : `not read (${words(live && live.reason)})`;
  return [
    row('box', boxName(b)),
    row('now', now),
    row('last min', speed(m.now)),
    row('quiet box', speed(m.quiet)),
    row('ceiling', num(m.ceiling) ? `${m.ceiling} at once (${m.days} days)` : NOT_MEASURED),
    row('new now', speed(b.expected, 'about ')),
  ];
}

const NO_BOX = {
  no_own_box: 'no own GPU box serves this key',
  no_match: 'no own GPU box matches this model or machine; check the id',
};

/** The router's answer as plain figures; the verdict stays in --json and the exit code. */
export function describeCapacity(answer) {
  const boxes = Array.isArray(answer.boxes) ? answer.boxes : [];
  if (boxes.length === 0) return row('box', NO_BOX[answer.reason_code] || words(answer.reason_code || answer.reason));
  return boxes.map((b) => boxLines(b).join('\n')).join('\n\n');
}

/** Requests running and waiting over the boxes that were read, for the --wait line. */
function load(answer) {
  const r = answer.boxes.filter(read);
  if (r.length === 0) return 'the engine was not read';
  return `${r.reduce((n, b) => n + b.live.running, 0)} running, ${r.reduce((n, b) => n + b.live.waiting, 0)} waiting`;
}

async function ask(settings, key, o, fetchImpl, timeoutMs) {
  const q = new URLSearchParams();
  if (o.model) q.set('model', o.model);
  if (o.machine) q.set('machine', o.machine);
  const qs = q.toString();
  // The API lives next to /v1 at the router's root, also behind a path prefix.
  const root = settings.base_url.replace(/\/+$/, '').replace(/\/v1$/i, '');
  let res;
  try {
    res = await fetchImpl(`${root}/api/usage/capacity/now${qs ? `?${qs}` : ''}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': `hyai-code/${VERSION}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw transient(`The router at ${settings.base_url} did not answer. Check it with: hyai doctor`);
  }
  if (res.status === 401) throw new UserError('The router did not accept this key. Check it with: hyai doctor');
  if (res.status === 404) throw new UserError('This router does not report capacity yet: it needs a newer version of the router.');
  let body = null;
  try {
    body = cleanRouterText(await res.json());
  } catch {
    body = null;
  }
  if (!res.ok || !body || typeof body !== 'object') {
    const trace = body && body.error && typeof body.error.trace_id === 'string' ? ` Reference: ${body.error.trace_id}` : '';
    const message = `The router answered ${res.status} to the capacity question.${trace}`;
    throw [502, 503, 504].includes(res.status) ? transient(message) : new UserError(message);
  }
  return body;
}

export const USAGE = `hyai capacity: measured load and speed of your own GPU box

  hyai capacity                 the figures: now, last minute, quiet box, ceiling, new now
  hyai capacity --json          the router's answer as JSON, with its verdict
  hyai capacity --wait          ask again every 5 s until the verdict is room
      --timeout <seconds>       how long --wait waits at most (default 600)
  hyai capacity --model <id>    only the boxes that serve this model
  hyai capacity --machine <id>  only this box

ceiling: the most requests at once at which first token and speed held over the last
  7 days. new now: the median measured at the load a new request would make.
A line without a measured figure says "not measured yet"; nothing is estimated.

Exit code (the verdict field of --json)
   0  room: nothing waiting, under the ceiling and the KV cache limit
  10  busy: KV cache 90% or more, at the ceiling, or the last minute past twice the quiet box
  11  full: requests wait in the engine's queue
  12  unknown: the engine could not be read, or no box matches --model or --machine
  13  none: no own GPU box serves this key
   1  an error: no key, a refused key, no answer from the router
   2  a wrong option
With --wait: 0 as soon as the verdict is room; after the timeout, the code of the last verdict.
`;

export async function capacity(args = [], { env = process.env, out = process.stdout, err = process.stderr, fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  if (args.includes('--help') || args.includes('-h')) {
    out.write(USAGE);
    return 0;
  }
  const o = parseArgs(args);
  const settings = loadSettings(env);
  const { key } = requireKey(env);
  assertKeyFits(key, settings, env);
  if (routerKind(settings.base_url) !== OWN) {
    // With --json stdout carries JSON only, so the sentence goes to stderr.
    (o.json ? err : out).write(`hyai capacity reports on the GPU box behind a router of your own. This login is on the HostYourAI router (${settings.base_url}), which shares its capacity between customers.\n`);
    return 1;
  }
  const deadline = now() + o.timeoutS * 1000;
  let answer;
  let said = null;
  let failed = 0;
  for (;;) {
    try {
      answer = await ask(settings, key, o, fetchImpl, pollTimeoutMs(deadline - now()));
      failed = 0;
    } catch (e) {
      // While waiting, a poll that failed in passing is asked again; a refusal, a fourth
      // failure in a row and the timeout end the wait.
      failed += 1;
      if (!o.wait || !e.transient || failed > MAX_TRANSIENT || deadline - now() <= 0) throw e;
      err.write(`${e.message} Still waiting, asking again in 5 s (${failed} of ${MAX_TRANSIENT}).\n`);
      await sleep(Math.min(INTERVAL_MS, Math.max(0, deadline - now())));
      if (deadline - now() <= 0) throw e;
      continue;
    }
    // Nothing to wait for: room, no own box, or a filter that matches no box.
    const noBox = !Array.isArray(answer.boxes) || answer.boxes.length === 0;
    if (!o.wait || answer.verdict === 'room' || noBox) break;
    if (said !== answer.verdict) {
      err.write(`Waiting: ${load(answer)}. Asking again every 5 s.\n`);
      said = answer.verdict;
    }
    await sleep(Math.min(INTERVAL_MS, Math.max(0, deadline - now())));
    if (deadline - now() <= 0) {
      err.write(`Stopped waiting after ${o.timeoutS} s.\n`);
      break;
    }
  }
  out.write(o.json ? `${JSON.stringify(answer, null, 2)}\n` : `${describeCapacity(answer)}\n`);
  return Object.hasOwn(EXIT, answer.verdict) ? EXIT[answer.verdict] : EXIT.unknown;
}
