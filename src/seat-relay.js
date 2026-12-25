import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { sendOnSeat } from './blast-router.js';
import { ownerProblem, peerUid, routerTarget } from './router-relay.js';
import { IN_LINE, noticeFrom, seatLimitOf } from './busy.js';
import { SEAT_CONFLICT, SEAT_ENDED, SEAT_ONE_MACHINE, errorCode, errorMessage, signalOf } from './seat-signals.js';

// The seat relay (18 Dec 2026). On a Blast seat every model request of the agent goes through
// this relay on 127.0.0.1 before it reaches the router; the daily harness certification of
// 18 Dec 2026 found what went wrong without it. The relay:
//   - holds the router key and the seat's headers (x-blast-session, x-blast-machine): the agent
//     gets a token that is worth nothing off this machine, and what it sends as a credential or as
//     the seat's headers never goes on;
//   - sends only the seat's models: a request for any other model, from wherever it came (a
//     project config, a saved setting, an argument), is answered here and never leaves;
//   - adds a W3C traceparent when the agent sent none, and passes the agent's own on;
//   - waits in line itself: a 429 `in_line` is asked again after Retry-After, with the busy line,
//     because Codex does not retry it at all;
//   - turns a 409 that does not resolve into one stop with the router's message, because Claude
//     Code retries a 409 until its own timeout. After a stop nothing more reaches the router;
//   - sends the model requests through the Blast router when the launch chose it (0.36.1,
//     blast-router.js), and to the platform itself only when the router never sent one on.
// The lane relay (lane-relay.js) sends its seat requests through forwardOnSeat as well.

// Never passed on: per connection, a credential, a browser's, or what the relay sets itself.
// Accept-Encoding too: the relay reads a busy or conflict answer for its code, so it asks the
// router for the answer as it is (second read of 18 Dec 2026: a gzipped in_line was not waited on).
const NEVER = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'upgrade', 'content-length', 'accept-encoding',
  'authorization', 'x-api-key', 'x-hyai-key', 'x-hyai-relay', 'cookie', 'origin', 'referer',
  'x-blast-session', 'x-blast-machine', 'x-hyai-launch', 'x-hyai-org', 'traceparent', 'tracestate',
]);
const NOT_RETURNED = new Set(['connection', 'keep-alive', 'transfer-encoding', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'set-cookie']);
// A model request of the APIs a seat serves, under the relay's /v1.
const INFERENCE = /^\/v1\/(?:messages(?:\/count_tokens)?|chat\/completions|responses)(?:\?|$)/;
// What a seat session sends on with the router key (second read of 18 Dec 2026): the model APIs a
// seat serves (the router takes Messages and Responses as chat completions), the model list and
// telemetry. Legacy completions, embeddings, audio and every other path of the router would be
// paid per token, or are no business of a coding session: they are answered here.
const SEAT_ROUTES = [
  [['POST'], INFERENCE],
  [['GET', 'HEAD'], /^\/v1\/models(?:\/[A-Za-z0-9._~-]+){0,2}(?:\?|$)/],
  [['POST'], /^\/v1\/(?:traces|logs|metrics)(?:\?|$)/],
];

/** Whether a seat session sends this request on at all. */
export function seatRoute(method, url) {
  return SEAT_ROUTES.some(([methods, path]) => methods.includes(method) && path.test(String(url)));
}
const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const MAX_BODY = 64 * 1024 * 1024;
const MAX_READ = 64 * 1024;

/**
 * How long the relay waits. In line: what Retry-After says (3 s from the router), at most a minute
 * a time, and ten minutes in all (Claude Code's own request timeout), then the 429 goes to the
 * agent. A 409 is asked again three times, 2 s apart unless Retry-After says otherwise.
 */
// readMs: how long the body of a busy, conflict or payment answer may take. The line limit is
// only looked at after a whole answer, so a body that stalls halfway waited without end
// (hardening, 19 Dec 2026).
export const SEAT_LIMITS = { lineMs: 600_000, lineWaitMs: 3000, lineWaitCapMs: 60_000, conflictTries: 3, conflictWaitMs: 2000, conflictWaitCapMs: 10_000, readMs: 30_000 };

const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();
const zeros = (s) => /^0+$/.test(s);

/**
 * The trace context for one request: the agent's own when it is a valid W3C traceparent (with its
 * tracestate), else a new trace. A tracestate without a valid traceparent is dropped.
 */
export function traceContext(incoming = {}, random = crypto.randomBytes) {
  const given = typeof incoming.traceparent === 'string' ? incoming.traceparent.trim().toLowerCase() : '';
  const m = TRACEPARENT.exec(given);
  if (m && m[1] !== 'ff' && !zeros(m[2]) && !zeros(m[3])) {
    const state = typeof incoming.tracestate === 'string' && incoming.tracestate.trim() ? { tracestate: incoming.tracestate } : {};
    return { traceparent: given, ...state };
  }
  let trace;
  let span;
  do {
    trace = random(16).toString('hex');
    span = random(8).toString('hex');
  } while (zeros(trace) || zeros(span));
  return { traceparent: `00-${trace}-${span}-01` };
}

/** Retry-After in ms: seconds or an HTTP date, never more than `capMs`; missing or unreadable is `fallbackMs`. */
export function retryAfterMs(value, { fallbackMs, capMs, now = Date.now } = {}) {
  const text = String(Array.isArray(value) ? value[0] : value ?? '').trim();
  let ms = null;
  if (/^\d+$/.test(text)) ms = Number(text) * 1000;
  else if (text) {
    const at = Date.parse(text);
    if (Number.isFinite(at)) ms = Math.max(0, at - now());
  }
  return Math.min(ms === null ? fallbackMs : ms, capMs);
}

/**
 * Why a request may not go to the seat, or null when it may. A POST that names a model must name
 * one of the seat's; a model request (INFERENCE) that names none is refused too, so the router
 * never picks one for it. `hint` ends the line (how to start pay as you go on purpose).
 */
export function modelProblem(method, url, body, seatModels = [], hint = null) {
  if (method !== 'POST') return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body));
  } catch {
    parsed = undefined;
  }
  const named = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.model === 'string' ? parsed.model : null;
  const list = seatModels.length > 0 ? seatModels.join(', ') : 'no model right now';
  const tail = hint ? ` ${hint}` : '';
  if (named === null) return INFERENCE.test(url) ? `This request names no model, so blast did not send it: a Blast seat session runs ${list} only.${tail}` : null;
  if (seatModels.some((m) => same(m, named))) return null;
  return `${named} is not on your Blast seat, so blast did not send it: this session runs ${list} only.${tail}`;
}

function answer(res, status, message, code = 'hyai_relay') {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  // Both error shapes at once: Anthropic reads type and error.type, OpenAI error.code.
  res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', code, message } }));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('too large'), { code: 'TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * An answer of the router read for what it says (at most 64 KiB): { body, complete }. Past the
 * limit `body` is what was read and the rest of `got` is still to come. Rejects when it breaks off,
 * and when it is not whole within `ms` (then the request to the router is closed too).
 */
function readAnswer(got, max = MAX_READ, ms = 0) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const timer = ms > 0 ? setTimeout(() => {
      onError(Object.assign(new Error('the answer stalled'), { code: 'ETIMEDOUT' }));
      got.destroy();
    }, ms) : null;
    const finish = (then) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      got.off('data', onData);
      got.off('end', onEnd);
      got.off('error', onError);
      got.off('aborted', onBroken);
      got.off('close', onClose);
      then();
    };
    function onData(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > max) finish(() => { got.pause(); resolve({ body: Buffer.concat(chunks), complete: false }); });
    }
    function onEnd() {
      finish(() => resolve({ body: Buffer.concat(chunks), complete: true }));
    }
    function onError(err) {
      finish(() => reject(err || new Error('the answer broke off')));
    }
    function onBroken() {
      onError(new Error('the answer broke off'));
    }
    function onClose() {
      if (!got.complete) onBroken();
    }
    got.on('data', onData);
    got.on('end', onEnd);
    got.on('error', onError);
    got.on('aborted', onBroken);
    got.on('close', onClose);
  });
}

function backHeaders(got) {
  const back = {};
  for (const [name, value] of Object.entries(got.headers || {})) if (!NOT_RETURNED.has(name)) back[name] = value;
  return back;
}

/**
 * Sends an answer read by readAnswer on: whole with its length, or what was read and then the rest.
 * The rest of a long one has `ms` to arrive as well (second reading, 19 Dec 2026): a body that
 * stalls past what was read is cut off, both ways, instead of keeping the agent waiting.
 */
function sendRead(read, got, res, ms = 0) {
  if (res.headersSent || res.destroyed) return;
  const headers = backHeaders(got);
  if (read.complete) {
    const { 'content-length': _length, ...rest } = headers;
    res.writeHead(got.statusCode, { ...rest, 'content-length': String(read.body.length) });
    res.end(read.body);
    return;
  }
  res.writeHead(got.statusCode, headers);
  res.write(read.body);
  if (ms > 0) {
    const timer = setTimeout(() => { got.destroy(); res.destroy(); }, ms);
    const done = () => clearTimeout(timer);
    got.once('end', done);
    res.once('close', done);
  }
  pipeTo(got, res);
}

/**
 * The rest of the router's answer to the agent. An agent that hangs up first (interrupted,
 * stopped) closes the request to the router too, so the router stops generating for nobody.
 */
export function pipeTo(got, res) {
  got.on('error', () => res.destroy());
  res.on('close', () => {
    if (!res.writableFinished) got.destroy();
  });
  got.pipe(res);
}

function parse(body) {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

const sleepFor = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One request to the seat, asked again as long as the router says to wait. `send()` sends it once
 * and resolves to the router's answer; `gone()` says the agent hung up (then nothing is answered).
 * Resolves to { stop: { status, body } } when the seat stopped the session (seat-signals.js), so a
 * relay can answer every later request itself, else to null. An answer that breaks off rejects.
 */
export async function forwardOnSeat({ send, res, onBusy = null, onSeat = null, sleep = sleepFor, now = Date.now, gone = () => false, limits = {}, signal = null, halted = () => null }) {
  const lim = { ...SEAT_LIMITS, ...limits };
  const started = now();
  let conflicts = 0;
  // A wait ends early when the agent hangs up (`signal`): nothing is asked for nobody.
  const pause = async (ms) => {
    if (!signal) return sleep(ms);
    if (signal.aborted) return undefined;
    let ok;
    const hungUp = new Promise((resolve) => { ok = resolve; });
    signal.addEventListener('abort', ok, { once: true });
    try {
      return await Promise.race([sleep(ms), hungUp]);
    } finally {
      signal.removeEventListener('abort', ok);
    }
  };
  // After a wait the session may have stopped meanwhile (another request's 409): then this one
  // gets the stop too and is never sent again.
  const stoppedMeanwhile = () => {
    const stop = halted();
    if (!stop) return false;
    if (!gone() && !res.headersSent) {
      res.writeHead(stop.status, { 'content-type': 'application/json', 'content-length': String(stop.body.length) });
      res.end(stop.body);
    }
    return true;
  };
  for (;;) {
    const got = await send();
    const status = got.statusCode || 502;
    if (status !== 429 && status !== 409 && status !== 402) {
      noticeFrom(got, onSeat);
      if (res.headersSent || res.destroyed) {
        got.destroy();
        return null;
      }
      res.writeHead(status, backHeaders(got));
      pipeTo(got, res);
      return null;
    }
    const cut = () => got.destroy();
    if (signal) signal.addEventListener('abort', cut, { once: true });
    let read;
    try {
      read = await readAnswer(got, MAX_READ, lim.readMs);
    } finally {
      if (signal) signal.removeEventListener('abort', cut);
    }
    const parsed = read.complete ? parse(read.body) : null;
    const code = errorCode(parsed);
    if (status === 429 && read.complete && code === IN_LINE) {
      // The seat's number when the wait is for the seat's own limit, else null: the busy line (busy.js).
      if (typeof onBusy === 'function') onBusy(seatLimitOf(parsed));
      const wait = retryAfterMs(got.headers['retry-after'], { fallbackMs: lim.lineWaitMs, capMs: lim.lineWaitCapMs, now });
      if (!gone() && now() - started + wait <= lim.lineMs) {
        await pause(wait);
        if (gone() || stoppedMeanwhile()) return null;
        continue;
      }
    }
    let stop = null;
    // A 409 too long to read is a conflict as well: what it says is lost, the stop is not.
    if (status === 409 && code !== SEAT_ONE_MACHINE) {
      if (conflicts < lim.conflictTries && !gone()) {
        conflicts += 1;
        if (!read.complete) got.destroy();
        await pause(retryAfterMs(got.headers['retry-after'], { fallbackMs: lim.conflictWaitMs, capMs: lim.conflictWaitCapMs, now }));
        if (gone() || stoppedMeanwhile()) return null;
        continue;
      }
      stop = { kind: SEAT_CONFLICT, code, message: read.complete ? errorMessage(parsed) : null };
    } else if (read.complete) {
      stop = signalOf(status, parsed);
    }
    if (stop && typeof onSeat === 'function') onSeat(stop);
    if (gone()) {
      got.destroy();
    } else sendRead(read, got, res, lim.readMs);
    if (!stop || ![SEAT_CONFLICT, SEAT_ONE_MACHINE, SEAT_ENDED].includes(stop.kind)) return null;
    // What the relay answers every later request with: the router's whole answer, or its own.
    const body = read.complete ? read.body : Buffer.from(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', code: code || 'seat_conflict', message: 'Your Blast seat kept refusing this session (it is busy with another run), so blast stopped it.' } }));
    return { stop: { status, body } };
  }
}

function send(target, { method, headers, body, signal = null }) {
  const lib = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    // `signal`: the agent hung up, so the request to the router is closed too.
    const up = lib.request(target, { method, headers: { ...headers, 'content-length': String(body.length) }, ...(signal ? { signal } : {}) }, resolve);
    up.on('error', reject);
    up.end(body);
  });
}

/** The credentials an agent can send the relay its token in. */
function tokensIn(headers) {
  const bearer = /^Bearer\s+(.+)$/i.exec(String(headers.authorization || ''));
  return [bearer && bearer[1].trim(), headers['x-api-key'], headers['x-hyai-key'], headers['x-hyai-relay']].filter((t) => typeof t === 'string' && t);
}

function lower(headers = {}) {
  return Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k.toLowerCase(), String(v)]));
}

/** A new token for one launch's agent: worth nothing anywhere but this relay. */
export function newRelayToken() {
  return `blast-relay-${crypto.randomBytes(24).toString('base64url')}`;
}

/**
 * Starts the seat relay; returns { base, port, preferred, token, close }. The agent's base URL is
 * `base` (with /v1), its key `token`.
 *   baseUrl     the router's base URL (with /api/v1)
 *   key         the router key: sent to the router only
 *   agentKey    what the agent sends as its key (newRelayToken unless given)
 *   tokens      more values taken as the agent's key (Claude Code's voice token)
 *   port        the port to ask for (0: any); when it is taken another one, `preferred: false`
 *   headers     the seat's headers, set on every request (correlationMap)
 *   seatModels  the only models that go to the router
 *   hint        the end of the refusal line: how to start pay as you go on purpose
 *   onBusy      the line for a request that waits (busy.js), called with the seat's number when
 *               the wait is for the seat's own limit; onSeat the seat's signals (seat-signals.js)
 *   inference   the launch's lane through the Blast router (blast-router.js, chooseInference),
 *               or null: every request to `baseUrl`, as before
 */
export async function startSeatRelay({ baseUrl, key, agentKey = newRelayToken(), tokens = [], port = 0, headers = {}, seatModels = [], hint = null, ownerOf = peerUid, onBusy = null, onSeat = null, sleep = sleepFor, now = Date.now, limits = {}, random = crypto.randomBytes, inference = null }) {
  const uid = process.getuid();
  const owners = new WeakMap();
  const accepted = [agentKey, ...tokens].filter((t) => typeof t === 'string' && t);
  const ours = lower(headers);
  let stopped = null;
  const server = http.createServer(async (req, res) => {
    const here = server.address().port;
    if (req.headers.host !== `127.0.0.1:${here}` && req.headers.host !== `localhost:${here}`) {
      req.resume();
      answer(res, 421, 'This address belongs to a blast session.');
      return;
    }
    // A browser names where a request comes from (Origin, Sec-Fetch-Site). Node's own fetch sends
    // Sec-Fetch-Mode as well, so that one alone is an agent (Pi), not a web page.
    if (req.method === 'OPTIONS' || req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
      req.resume();
      answer(res, 403, 'This address belongs to a blast session and takes no requests from a web page.');
      return;
    }
    if (!tokensIn(req.headers).some((t) => accepted.includes(t))) {
      req.resume();
      answer(res, 401, 'This address belongs to a blast session.');
      return;
    }
    if (!owners.has(req.socket)) owners.set(req.socket, ownerOf(req.socket));
    const refused = ownerProblem(await owners.get(req.socket), uid, 'blast');
    if (refused) {
      req.resume();
      answer(res, 403, refused);
      return;
    }
    const target = routerTarget(baseUrl, req.url);
    if (!target) {
      req.resume();
      answer(res, 404, 'Not a path of the router.');
      return;
    }
    if (!seatRoute(req.method, req.url)) {
      req.resume();
      answer(res, 404, `A Blast seat session sends only model requests, the model list and telemetry, so ${req.method} ${String(req.url).split('?')[0]} was not sent.`, 'blast_seat_path');
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch {
      answer(res, 413, 'The request is too large for this relay.');
      return;
    }
    // The seat stopped this session: the agent is being stopped, and its retries stay here.
    if (stopped) {
      res.writeHead(stopped.status, { 'content-type': 'application/json', 'content-length': String(stopped.body.length) });
      res.end(stopped.body);
      return;
    }
    const problem = modelProblem(req.method, req.url, body, seatModels, hint);
    if (problem) {
      answer(res, 400, problem, 'blast_seat_model');
      return;
    }
    const out = {};
    for (const [name, value] of Object.entries(req.headers)) if (!NEVER.has(name) && !name.startsWith('sec-')) out[name] = value;
    Object.assign(out, ours, traceContext(req.headers, random), { authorization: `Bearer ${key}` });
    let closed = false;
    const hangUp = new AbortController();
    res.on('close', () => {
      closed = true;
      if (!res.writableFinished) hangUp.abort();
    });
    try {
      const result = await forwardOnSeat({ send: () => sendOnSeat(inference, req.url, target, send, { method: req.method, headers: out, body, signal: hangUp.signal }), res, onBusy, onSeat, sleep, now, limits, gone: () => closed && !res.writableEnded, signal: hangUp.signal, halted: () => stopped });
      if (result && result.stop && !stopped) stopped = result.stop;
    } catch (e) {
      if (closed) return;
      // The reason only as a code (ECONNREFUSED, ENOTFOUND): an error text can repeat a header.
      answer(res, 502, `blast could not reach your seat (${e.code || 'no answer'}).`);
    }
  });

  let preferred = true;
  const listen = (p) => new Promise((resolve, reject) => {
    const onError = (e) => reject(e);
    server.once('error', onError);
    server.listen(p, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  try {
    await listen(port || 0);
  } catch (e) {
    if (!port || e.code !== 'EADDRINUSE') throw e;
    preferred = false;
    await listen(0);
  }
  const bound = server.address().port;
  return {
    base: `http://127.0.0.1:${bound}/v1`,
    port: bound,
    preferred,
    token: agentKey,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
