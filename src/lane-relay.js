import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { sendOnSeat } from './blast-router.js';
import { ownerProblem, peerUid } from './router-relay.js';
import { HOSTYOURAI } from './routers.js';
import { forwardOnSeat, pipeTo, traceContext } from './seat-relay.js';

// Your own Claude and your Blast seat in one Claude Code session (16 Dec 2026): both in /model,
// and the seat's fast lane when the Claude login's limit is reached. Only on opt-in since
// 18 Dec 2026 (BLAST_OWN_LOGIN=1, see ownLane): a seat session otherwise sends every request to
// our router, through the seat relay (seat-relay.js).
//
// Claude Code runs on the person's own Claude login (subscription or Anthropic key) with this
// relay on 127.0.0.1 as its address:
//   - a request for one of the seat's models goes to HostYourAI with the seat key and the
//     session's name (x-blast-session), and without the Claude login;
//   - every other request goes to Anthropic exactly as Claude Code sent it, without the router key;
//   - when Anthropic answers that the subscription's limit is reached (429 with
//     anthropic-ratelimit-unified-status: rejected), the same request goes on on the seat's model,
//     and so does every Claude request after it until the limit resets: then the fast lane;
//   - a request to the seat goes the way the seat relay sends it (forwardOnSeat): with a
//     traceparent, waited in line on an in_line 429, and stopped on a 409 that does not resolve.
// hostyourai.com never receives a vendor login (launch-mode.js); the login stays on this machine.
// The relay takes only connections of this user (peerUid) that carry the session's relay header,
// never a request from a web page.

export const ANTHROPIC = 'https://api.anthropic.com';
export const RELAY_HEADER = 'x-hyai-relay';

// Per connection: never passed on either way.
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'host', 'content-length', RELAY_HEADER]);
// What a request to the seat keeps of what Claude Code sent: what it says about the request.
const TO_SEAT = ['content-type', 'accept', 'anthropic-version', 'anthropic-beta', 'user-agent'];
const NOT_RETURNED = new Set(['connection', 'keep-alive', 'transfer-encoding', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'set-cookie']);
// A path of the API: one leading slash, plain characters; `//`, `.` and `..` are refused apart.
const API_PATH = /^\/[A-Za-z0-9_~.\/-]*(?:\?[^#\s]*)?$/;
const MAX_BODY = 64 * 1024 * 1024;
const NO_RESET_MS = 3600_000;

const same = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

/** 'seat' when the request names one of the seat's models, else 'own'. */
export function laneFor(model, seatModels = []) {
  return seatModels.some((id) => same(id, model)) ? 'seat' : 'own';
}

/**
 * Whether Anthropic's answer says the subscription's limit is reached, and until when (ms).
 * An ordinary 429 (too many requests at once) is not: Claude Code waits and retries that itself.
 */
export function limitReached(status, headers = {}, now = Date.now()) {
  if (status !== 429 || String(headers['anthropic-ratelimit-unified-status'] || '').toLowerCase() !== 'rejected') return { reached: false, until: null };
  const reset = Number(headers['anthropic-ratelimit-unified-reset']);
  return { reached: true, until: Number.isFinite(reset) && reset * 1000 > now ? reset * 1000 : now + NO_RESET_MS };
}

/**
 * Whether a launch runs on both lanes: Claude Code, on HostYourAI, with a seat session, not pay
 * as you go, a Claude login hyai can see on this machine, and the person's opt-in,
 * BLAST_OWN_LOGIN=1 (18 Dec 2026). A login on the machine alone is no opt-in: a seat session
 * sends every request to our router. A team router has its own Own subscription step for this
 * (launch-mode.js).
 */
export function ownLane({ agent, kind, session, payAsYouGo, signedIn, env = {} }) {
  return agent === 'claude' && kind === HOSTYOURAI && Boolean(session) && !payAsYouGo && signedIn === true && env.BLAST_OWN_LOGIN === '1';
}

function answer(res, status, message) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'hyai_relay', message } }));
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

/** The model a Messages request names, or null for anything else. */
function modelOf(method, url, body) {
  if (method !== 'POST' || !/^\/v1\/messages(\/count_tokens)?(\?|$)/.test(url)) return null;
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    return parsed && typeof parsed.model === 'string' ? parsed.model : null;
  } catch {
    return null;
  }
}

/** The body with another model, or the body as it was when it is no JSON object. */
function withModel(body, model) {
  try {
    const parsed = JSON.parse(body.toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return body;
    return Buffer.from(JSON.stringify({ ...parsed, model }));
  } catch {
    return body;
  }
}

function send(target, { method, headers, body, signal = null }) {
  const lib = target.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    // `signal`: Claude Code hung up, so the request upstream is closed too.
    const up = lib.request(target, { method, headers: { ...headers, 'content-length': String(body.length) }, ...(signal ? { signal } : {}) }, resolve);
    up.on('error', reject);
    up.end(body);
  });
}

function pipeBack(got, res) {
  const back = {};
  for (const [name, value] of Object.entries(got.headers)) if (!NOT_RETURNED.has(name)) back[name] = value;
  res.writeHead(got.statusCode || 502, back);
  pipeTo(got, res);
}

function writeState(file, state) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  } catch { /* the status line then says nothing; the session goes on */ }
}

/**
 * Starts the relay; returns { base, port, token, stateFile, state(), close() }.
 *   ownBase     where the own login goes (Anthropic, or the person's own ANTHROPIC_BASE_URL)
 *   seatBase    the router's Anthropic address without /v1 (https://hostyourai.com/api)
 *   key         the seat's router key: sent to the router only
 *   seatModels  the models that run on the seat
 *   fallback    the seat's model a Claude request goes on on when the limit is reached
 *   headers     added to every request to the router (the session's name)
 *   token       the value of the relay header Claude Code sends (ANTHROPIC_CUSTOM_HEADERS)
 *   stateFile   where the lane is written for the status line
 *   onBusy      called when the seat answers 429 in_line (busy.js), with the seat's number when the
 *               wait is for the seat's own limit; it says its line once a minute
 *   onSeat      told what the router says of the seat (seat-signals.js); only for seat answers
 *   inference   the launch's lane through the Blast router (blast-router.js), or null: the seat's
 *               requests go to `seatBase`, as before. The own login never goes near it.
 */
export async function startLaneRelay({ ownBase = ANTHROPIC, seatBase, key, seatModels = [], fallback, headers = {}, token, stateFile = null, ownerOf = peerUid, now = () => Date.now(), onBusy = null, onSeat: tellSeat = null, sleep = undefined, limits = {}, inference = null }) {
  const uid = process.getuid();
  const owners = new WeakMap();
  // The seat stopped this session (seat-signals.js): its later seat requests are answered here.
  let stopped = null;
  let state = { lane: 'own', until: null, model: fallback };
  writeState(stateFile, state);
  const own = new URL(ownBase);
  const seat = new URL(seatBase);

  const target = (base, url) => {
    const t = new URL(base.href);
    const [p, q] = url.split('?');
    t.pathname = `${base.pathname.replace(/\/+$/, '')}${p}`;
    t.search = q !== undefined ? `?${q}` : '';
    return t;
  };
  // One request to the seat: sent, and asked again, the way the seat relay does (forwardOnSeat).
  const viaSeat = async (req, body, res) => {
    if (stopped) {
      res.writeHead(stopped.status, { 'content-type': 'application/json', 'content-length': String(stopped.body.length) });
      res.end(stopped.body);
      return;
    }
    const out = {};
    for (const name of TO_SEAT) if (req.headers[name] !== undefined) out[name] = req.headers[name];
    // Claude Code's gateway hints (main work, subagent, compaction) say nothing about who it is.
    for (const [name, value] of Object.entries(req.headers)) if (name.startsWith('x-claude-code-')) out[name] = value;
    // The agent's trace goes on; without one the request starts its own (AGENTS.md: every call to our services carries one).
    const sent = { ...out, ...traceContext(req.headers), ...headers, authorization: `Bearer ${key}` };
    let closed = false;
    const hangUp = new AbortController();
    res.on('close', () => {
      closed = true;
      if (!res.writableFinished) hangUp.abort();
    });
    const result = await forwardOnSeat({ send: () => sendOnSeat(inference, req.url, target(seat, req.url), send, { method: req.method, headers: sent, body, signal: hangUp.signal }), res, onBusy, onSeat: tellSeat, ...(sleep ? { sleep } : {}), now, limits, gone: () => closed && !res.writableEnded, signal: hangUp.signal, halted: () => stopped });
    if (result && result.stop && !stopped) stopped = result.stop;
  };
  const toOwn = (req, body, res) => {
    const out = {};
    for (const [name, value] of Object.entries(req.headers)) if (!HOP.has(name) && name !== 'traceparent' && name !== 'tracestate') out[name] = value;
    const hangUp = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) hangUp.abort();
    });
    // A trace on every outbound call (AGENTS.md), the own lane too: Claude Code's, or a new one.
    return send(target(own, req.url), { method: req.method, headers: { ...out, ...traceContext(req.headers), host: own.host }, body, signal: hangUp.signal });
  };

  const server = http.createServer(async (req, res) => {
    const here = server.address().port;
    if (req.headers.host !== `127.0.0.1:${here}` && req.headers.host !== `localhost:${here}`) {
      req.resume();
      answer(res, 421, 'This address belongs to a blast session.');
      return;
    }
    if (req.method === 'OPTIONS' || req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
      req.resume();
      answer(res, 403, 'This address belongs to a blast session and takes no requests from a web page.');
      return;
    }
    if (req.headers[RELAY_HEADER] !== token) {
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
    const bare = req.url.split('?')[0];
    if (!API_PATH.test(req.url) || bare.includes('//') || bare.split('/').some((s) => s === '..' || s === '.')) {
      req.resume();
      answer(res, 404, 'Not a path of the API.');
      return;
    }
    let body;
    try {
      body = await readBody(req);
    } catch {
      answer(res, 413, 'The request is too large for this relay.');
      return;
    }
    const model = modelOf(req.method, req.url, body);
    const onSeat = model !== null && laneFor(model, seatModels) === 'seat';
    const limited = state.lane === 'seat' && state.until !== null && state.until > now();
    if (state.lane === 'seat' && !limited) {
      state = { lane: 'own', until: null, model: fallback };
      writeState(stateFile, state);
    }
    try {
      if (onSeat) {
        await viaSeat(req, body, res);
        return;
      }
      if (model !== null && limited) {
        await viaSeat(req, withModel(body, fallback), res);
        return;
      }
      const got = await toOwn(req, body, res);
      const limit = model !== null ? limitReached(got.statusCode, got.headers, now()) : { reached: false };
      if (!limit.reached) {
        pipeBack(got, res);
        return;
      }
      // The subscription's limit: the answer is dropped and the request goes on on the seat.
      got.resume();
      state = { lane: 'seat', until: limit.until, model: fallback };
      writeState(stateFile, state);
      await viaSeat(req, withModel(body, fallback), res);
    } catch (e) {
      // The reason only as a code (ECONNREFUSED, ENOTFOUND): an error text can repeat a header.
      answer(res, 502, `blast could not reach ${onSeat ? 'your seat' : 'Anthropic'} (${e.code || 'no answer'}).`);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const port = server.address().port;
  return {
    base: `http://127.0.0.1:${port}`,
    port,
    token,
    stateFile,
    state: () => ({ ...state }),
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
