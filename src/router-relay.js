import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { execFile } from 'node:child_process';
import { busyAnswer, noticeFrom, sendBusyAnswer } from './busy.js';

// A relay to the router on 127.0.0.1, for an agent whose model requests are made by another
// process than the one hyai starts (Hermes's gateway). The router key stays in hyai and is added
// only for a connection from a process of this same user; what the agent sends as its key is
// no credential, so `ps` and the agent's own files may show it.
//   - only 127.0.0.1, only a connection whose other end is this user's (peerUid)
//   - only a request addressed to this relay (Host), never one from a web page (Origin, Sec-Fetch)
//   - only the router's own API under /v1, in plain path segments (ROUTER_PATH)

// What the agent says about the request goes on; what it says about itself is replaced by ours.
const PASSED = ['content-type', 'content-length', 'accept', 'accept-encoding', 'traceparent', 'tracestate'];
// Passthrough agents keep their own OAuth Authorization and Google client headers.
const PASSTHROUGH_PASSED = [
  ...PASSED, 'authorization', 'user-agent', 'x-goog-api-client', 'x-goog-user-project', 'x-goog-request-params', 'x-client-data',
];
// Per connection, or the router's business with a browser: not the agent's.
const NOT_RETURNED = new Set(['connection', 'keep-alive', 'transfer-encoding', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'set-cookie']);
// Segments of letters, digits, `_~-` and inner dots: no `.` or `..`, no empty or encoded segment.
const ROUTER_PATH = /^\/v1((?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+)(\?[^#\s]*)?$/;
// Cloud Code RPC paths like /v1internal:loadCodeAssist allow ':' inside segments, still no '.'/'..' or encoded segments.
const PASSTHROUGH_PATH = /^((?:\/[A-Za-z0-9_~-][A-Za-z0-9._~:-]*)+)(\?[^#\s]*)?$/;

function answer(res, status, message) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message, type: 'hyai_relay' } }));
}

/** The router address for a request path under the relay's /v1, or null for anything else. */
export function routerTarget(baseUrl, requestUrl) {
  const m = ROUTER_PATH.exec(String(requestUrl));
  if (!m) return null;
  const target = new URL(baseUrl);
  target.pathname = `${target.pathname.replace(/\/+$/, '')}${m[1]}`;
  target.search = m[2] || '';
  target.username = '';
  target.password = '';
  target.hash = '';
  return target;
}

/** Target URL under baseUrl for a passthrough request path, or null for anything unsafe. */
export function passthroughTarget(baseUrl, requestUrl) {
  const m = PASSTHROUGH_PATH.exec(String(requestUrl));
  if (!m) return null;
  const target = new URL(baseUrl);
  target.pathname = `${target.pathname.replace(/\/+$/, '')}${m[1]}`;
  target.search = m[2] || '';
  target.username = '';
  target.password = '';
  target.hash = '';
  return target;
}

/** The uid in /proc/net/tcp of the socket from 127.0.0.1:`from` to 127.0.0.1:`to`, or null. */
export function uidFromProcNet(text, from, to) {
  const port = (field) => parseInt(String(field).split(':')[1], 16);
  for (const line of String(text).split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length > 7 && port(cols[1]) === from && port(cols[2]) === to) return Number(cols[7]);
  }
  return null;
}

/** The uid in `lsof -Fun` output of the socket from 127.0.0.1:`from` to 127.0.0.1:`to`, or null. */
export function uidFromLsof(text, from, to) {
  let uid = null;
  for (const line of String(text).split('\n')) {
    if (line.startsWith('p')) uid = null; // the next process: never the owner of the one before it
    else if (line.startsWith('u')) uid = Number(line.slice(1));
    else if (line === `n127.0.0.1:${from}->127.0.0.1:${to}`) return uid;
  }
  return null;
}

/**
 * The uid lsof gives for the socket from 127.0.0.1:`from` to 127.0.0.1:`to`, or null. Its exit code
 * says nothing about that: lsof exits 1 when it met any error, also when it did list the
 * connection. -b keeps it off calls that wait on a mounted drive: lsof gives a network drive that
 * does not answer 15 seconds, longer than the timeout here. -w leaves out its warnings about that.
 */
export function uidViaLsof(from, to, bin = '/usr/sbin/lsof') {
  return new Promise((resolve) => {
    execFile(bin, ['-b', '-w', '-nP', `-iTCP@127.0.0.1:${from}`, '-sTCP:ESTABLISHED', '-Fun'], { timeout: 5000 }, (e, out) => resolve(uidFromLsof(out, from, to)));
  });
}

/**
 * The uid at the other end of a loopback connection, or null when it cannot be told (the request
 * is then refused). Linux has it in /proc/net/tcp; on macOS lsof shows a caller that is not root
 * only its own processes, so another user's end is never found.
 */
export function peerUid(socket) {
  const from = socket.remotePort;
  const to = socket.localPort;
  if (process.platform === 'linux') {
    return fs.promises.readFile('/proc/net/tcp', 'utf8').then((text) => uidFromProcNet(text, from, to), () => null);
  }
  if (process.platform === 'darwin') return uidViaLsof(from, to);
  return Promise.resolve(null);
}

/** Why a relay of `name` (hyai, blast) that runs as `uid` refuses a connection of `owner`, or null. */
export function ownerProblem(owner, uid, name) {
  if (owner === uid) return null;
  if (owner === null) return `${name} could not check that this connection comes from your own user, so it refused it. Restart the agent to try again.`;
  return `This address belongs to a ${name} session of another user.`;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (e) => reject(e);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
}

function checkLocalRequest(req, res, here) {
  if (req.headers.host !== `127.0.0.1:${here}` && req.headers.host !== `localhost:${here}`) {
    req.resume();
    answer(res, 421, 'This address belongs to a hyai session.');
    return false;
  }
  if (req.method === 'OPTIONS' || req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
    req.resume();
    answer(res, 403, 'This address belongs to a hyai session and takes no requests from a web page.');
    return false;
  }
  return true;
}

function pipeUpstream(req, res, target, headers, onBusy = null, onSeat = null) {
  const lib = target.protocol === 'https:' ? https : http;
  const up = lib.request(target, { method: req.method, headers }, async (got) => {
    const back = {};
    for (const [name, value] of Object.entries(got.headers)) if (!NOT_RETURNED.has(name)) back[name] = value;
    // A 429 is read for in_line (busy.js) and sent on as it came; anything else is streamed. One
    // that breaks off ends the agent's request with a 502, so the agent asks again (review of 17 Dec 2026).
    let read;
    try {
      read = await busyAnswer(got, onBusy, { onSeat });
    } catch {
      answer(res, 502, 'hyai: the router\'s answer broke off.');
      return;
    }
    if (read !== null) {
      sendBusyAnswer(read, got, res, back);
      return;
    }
    noticeFrom(got, onSeat);
    res.writeHead(got.statusCode || 502, back);
    got.pipe(res);
    got.on('error', () => res.destroy());
  });
  // The reason only as a code (ECONNREFUSED, ENOTFOUND): an error text can repeat a header.
  up.on('error', (e) => answer(res, 502, `hyai could not reach the router (${e.code || 'no answer'}).`));
  res.on('close', () => {
    if (!res.writableEnded) up.destroy();
  });
  req.pipe(up);
}

/**
 * Starts the relay and returns { base, port, preferred, close }.
 *   baseUrl   the router's base URL (with its /v1 or /api/v1)
 *   key       the router key; it is sent to the router only
 *   agentKey  what the agent sends as its key: no secret, it keeps a page's requests out
 *   port      the port to ask for (0: any free one); when it is taken another one, `preferred: false`
 *   headers   added to every request to the router (the launch id)
 *   ownerOf   finds the uid at the other end of a connection (tests)
 *   onBusy    called when the router answers 429 in_line (busy.js), with the seat's number when the
 *             wait is for the seat's own limit; it says its line once a minute
 *   onSeat    told what the router says of the seat: the one-machine notice, a 409
 *             seat_one_machine, a 402 seat_ended (seat-signals.js)
 */
export async function startRouterRelay({ baseUrl, key, agentKey, port = 0, headers = {}, ownerOf = peerUid, onBusy = null, onSeat = null }) {
  const uid = process.getuid();
  const owners = new WeakMap();
  const server = http.createServer(async (req, res) => {
    if (!checkLocalRequest(req, res, server.address().port)) return;
    if (req.headers.authorization !== `Bearer ${agentKey}`) {
      req.resume();
      answer(res, 401, 'This address belongs to a hyai session.');
      return;
    }
    if (!owners.has(req.socket)) owners.set(req.socket, ownerOf(req.socket));
    const refused = ownerProblem(await owners.get(req.socket), uid, 'hyai');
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
    const out = {};
    for (const name of PASSED) if (req.headers[name] !== undefined) out[name] = req.headers[name];
    pipeUpstream(req, res, target, { ...out, ...headers, authorization: `Bearer ${key}` }, onBusy, onSeat);
  });

  let preferred = true;
  try {
    await listen(server, port || 0);
  } catch (e) {
    if (!port || e.code !== 'EADDRINUSE') throw e;
    preferred = false;
    await listen(server, 0);
  }
  const bound = server.address().port;
  return {
    base: `http://127.0.0.1:${bound}/v1`,
    port: bound,
    preferred,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

/**
 * Starts a loopback passthrough relay for an agent using its own OAuth token (e.g. agy via
 * CLOUD_CODE_URL). Preserves the caller's Authorization header, attaches x-hyai-key, and streams
 * responses from `<baseUrl><req.url>`. Returns { base, port, close }.
 */
export async function startPassthroughRelay({ baseUrl, key, headers = {}, ownerOf = peerUid }) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const owners = new WeakMap();
  const server = http.createServer(async (req, res) => {
    if (!checkLocalRequest(req, res, server.address().port)) return;
    if (uid !== null) {
      if (!owners.has(req.socket)) owners.set(req.socket, ownerOf(req.socket));
      const refused = ownerProblem(await owners.get(req.socket), uid, 'hyai');
      if (refused) {
        req.resume();
        answer(res, 403, refused);
        return;
      }
    }
    const target = passthroughTarget(baseUrl, req.url);
    if (!target) {
      req.resume();
      answer(res, 404, 'Not a path of the router.');
      return;
    }
    const out = {};
    for (const name of PASSTHROUGH_PASSED) if (req.headers[name] !== undefined) out[name] = req.headers[name];
    pipeUpstream(req, res, target, { ...out, ...headers, 'x-hyai-key': key });
  });

  await listen(server, 0);
  const bound = server.address().port;
  return {
    base: `http://127.0.0.1:${bound}`,
    port: bound,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
