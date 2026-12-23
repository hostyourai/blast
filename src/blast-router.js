import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { routerTarget } from './router-relay.js';
import { isLoopback } from './routers.js';
import { errorCode } from './seat-signals.js';

// The Blast router (0.36.1, 21 Dec 2026). The owner: "blast.route must carry all the traffic. So
// we must see everything of all users who have a seat." The platform names the router in
// GET /blast/me (`inference_endpoint`, App\Support\Blast::inferenceEndpoint()); this module is
// the one place that reads it, for every agent:
//
//   inferenceEndpoint  is the address the Blast router of the environment the person signed in
//                      on: one host per environment, and no other host of ours;
//   probeRouter        one free request through the router with the person's own key, before
//                      the agent starts: the router's /health says ok while it is closed or
//                      has no admin, so only a real answer counts;
//   chooseInference    the two together, once per launch (code.js, withBlastSession): the
//                      router, or the platform as before with one plain line. The person's own
//                      BLAST_INFERENCE_ENDPOINT names the router before the platform does (the
//                      rehearsal before production's flag goes on), under the same rule;
//   sendOnSeat         one model request of the session (seat-relay.js, lane-relay.js): through
//                      the router, and to the platform only when the router did not send it on.
//
// What goes through the router is what it serves with a platform key (hyai-route, caller_key.rs:
// POST chat/completions, responses, messages and messages/count_tokens). The model list, the
// telemetry, the seat lookup and the session's end stay on the platform: the router answers a
// platform key 401 on every other path. A launch without a seat (pay as you go) has no relay and
// is not sent through it.
//
// One request of an agent reaches the platform at most once (review of 21 Dec 2026). The router
// itself says of a request it lost: "sent or not, nobody knows". So a request goes to the
// platform after the router only when the router provably never sent it on: the connection could
// not be made, or the router refused it at its own door. Everything else goes back to the agent
// as the error it is, and the router rests so the rest of the session goes directly. The router
// is not a second gate: the platform authenticates, enforces the seat and counts, whichever way
// a request arrives.
//
// What says the router works is an answer to a model request, and nothing else (0.36.2, 22 Dec
// 2026, the review of the lane): a router can take model requests, give no answer, and still
// answer every count. So a count never clears a failure, a wait without an answer that lasted
// long is the router's failure whoever ended it, and after two of those with no model answer
// between them the session stays on the platform.
//
// And what the session is for is a streamed answer that arrives whole (0.36.3, 22 Dec 2026, the
// independent read of 0.36.2): a router can answer some requests and stay silent on others, or
// start every answer and break it off. So an answer that started and did not arrive (it broke
// off, or it stopped coming and the agent left it after a long wait) counts like a wait without
// an answer, and a 2xx says the router works only once it has ended. One answer that did not
// arrive is forgotten only when a stream arrived whole after it and a quarter of an hour has
// passed; a second one before that keeps the session on the platform.

// The Blast router of each environment a person signs in on. The key is sent there, so this is a
// list of whole hosts and not a rule about names: a customer's router and the site itself are
// hosts of ours too, and neither is the Blast router. On staging the CLI can also be signed in
// on the router's own host (its ingress sends /api/v1 to the platform).
const PRODUCTION_ROUTER = 'blast.route.hostyourai.com';
const STAGING_ROUTER = 'blast.route.staging.hostyourai.com';
const PRODUCTION = new Set(['hostyourai.com', 'www.hostyourai.com']);
const ROUTER_OF = new Map([
  ...[...PRODUCTION].map((site) => [site, PRODUCTION_ROUTER]),
  ['staging.hostyourai.com', STAGING_ROUTER],
  [STAGING_ROUTER, STAGING_ROUTER],
]);
// On this machine (the tests, a local platform): http, a port, /v1.
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:[0-9]{1,5})?\/v1\/?$/;
// The model requests the router serves with a platform key, under a relay's /v1.
const SERVED = /^\/v1\/(messages(?:\/count_tokens)?|chat\/completions|responses)(?:\?|$)/;
const COUNT = 'messages/count_tokens';
// The header the router puts on an answer it waited on the platform for (request_trace.rs). On
// a model request an answer with it came from the platform, and an answer without it was written
// before anything was sent on. A count never carries it, sent on or not.
const UPSTREAM_MS = 'x-hyai-route-upstream-ms';

/** How long the router is left alone after it failed a request, and the most that grows to. */
export const ROUTER_REST_MS = 60_000;
export const ROUTER_REST_MAX_MS = 15 * 60_000;
/**
 * After it said it is full, and after an agent gave up on it before an answer started; after a
 * hang-up it doubles for every next one in a row.
 */
export const ROUTER_FULL_MS = 10_000;
/**
 * How long the start of an answer (its headers) is waited for through the router. The platform
 * gives one source at most 300 s to start an answer, stream or not (InferenceForwardingService:
 * 120 s, 300 s for a reasoning model or a customer's own upstream), and the first byte of a
 * stream leaves the platform with the model's first token. So nothing the platform would still
 * answer is cut at 330 s; a router that took a request and went silent is.
 */
export const ROUTER_HEADERS_MS = 330_000;
/**
 * From when a wait for the start of an answer counts as the router's failure when the agent ends
 * it. Before it, a hang-up is a person who changed their mind. After a minute without a byte it
 * is not: the agents give a request a limit of their own (five minutes is common), which runs
 * out before ROUTER_HEADERS_MS, and a person who waited that long gave up on a silence.
 */
export const ROUTER_SILENT_MS = 60_000;
/** After this many answers that did not arrive, with none of them forgotten, the session stays on the platform. */
const SILENCES_MAX = 2;
/**
 * How long an answer that did not arrive counts, also when streams arrived whole after it: a
 * router that loses one answer in a few is left at the second, and a connection that broke once
 * this morning is not held against the router this afternoon.
 */
export const ROUTER_FORGET_MS = 15 * 60_000;
const PROBE_MS = 3000;
// A refusal of the router is a few hundred bytes, written at once.
const REFUSAL_MAX = 16 * 1024;
const REFUSAL_MS = 2000;

// The router's refusals at its own door, before a byte went to the platform (caller_key.rs,
// `closed`, `limited`, `too_large`). Only these, under their own status, send a request on to
// the platform. `check`: the router as a whole is not serving, the person hears it once, and it
// must answer a free count before it gets a request again. A full router and a body over its
// limit say nothing about the session. Its 429 for one key (rate_limit_exceeded) is not here:
// that is a limit an admin set, and the agent hears it.
const AT_THE_DOOR = {
  no_admin_yet: { status: 401, check: true },
  not_open_yet: { status: 503, check: true },
  server_overloaded: { status: 503, restMs: ROUTER_FULL_MS },
  request_too_large: { status: 413 },
};
// The router's own words for a platform it lost. The request may have arrived there, so the
// agent gets the answer; the router rests, because the platform can still be reached directly.
const LOST_THE_PLATFORM = { upstream_unreachable: 502, upstream_error: 504 };
// Its verdicts on this one request or this one key: the agent's to hear, and no reason to rest.
const ABOUT_THE_REQUEST = new Set([400, 408, 429]);
// A connection that could not be made: nothing was written, so nothing was sent on.
const NO_CONNECTION = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT']);

/**
 * The Blast router's address for a sign-in, from the platform's answer: { endpoint, refused }.
 * `endpoint` is written here, never the text as it came. `refused` says why an address that was
 * given is not used (never the address itself); both null when none was given. The key goes
 * where this says, so it is stricter than the platform's own rule: exactly the Blast router of
 * the environment the person signed in on, and an address on this machine only for a sign-in on
 * this machine.
 */
export function inferenceEndpoint(baseUrl, me) {
  const given = me && typeof me === 'object' && !Array.isArray(me) ? me.inference_endpoint : null;
  if (given === null || given === undefined || given === '') return { endpoint: null, refused: null };
  const no = (refused) => ({ endpoint: null, refused });
  if (typeof given !== 'string') return no('not an address');
  let site;
  try {
    site = new URL(baseUrl);
  } catch {
    return no('this sign-in has no address');
  }
  const local = LOCAL.exec(given);
  if (local && local[2] && Number(local[2].slice(1)) > 65535) return no('not an address');
  if (isLoopback(baseUrl)) return local ? { endpoint: `http://${local[1]}${local[2] || ''}/v1`, refused: null } : no('a sign-in on this machine stays on this machine');
  if (local) return no('an address on this machine');
  const host = site.protocol === 'https:' ? ROUTER_OF.get(site.hostname.toLowerCase()) : undefined;
  if (!host) return no('this sign-in has no Blast router');
  const endpoint = `https://${host}/v1`;
  // The whole text, compared as it came: no other host, port, path, query, user or spelling.
  return given === endpoint || given === `${endpoint}/` ? { endpoint, refused: null } : no('not the Blast router of this sign-in');
}

/** Whether the person's own BLAST_INFERENCE_ENDPOINT is read for this sign-in: production, and this machine. */
function readsOverride(baseUrl) {
  if (isLoopback(baseUrl)) return true;
  try {
    const site = new URL(baseUrl);
    return site.protocol === 'https:' && PRODUCTION.has(site.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function newTraceparent() {
  let trace;
  let span;
  do {
    trace = crypto.randomBytes(16).toString('hex');
    span = crypto.randomBytes(8).toString('hex');
  } while (/^0+$/.test(trace) || /^0+$/.test(span));
  return `00-${trace}-${span}-01`;
}

/** A router's error code as a word for a line in the terminal, or null. */
function word(code) {
  return typeof code === 'string' && /^[a-z0-9_]{1,40}$/.test(code) ? code : null;
}

/** The code of a network error (ECONNRESET, ENOTFOUND) as it is, or null: an error text can repeat a header. */
function netCode(err) {
  return err && typeof err.code === 'string' && word(err.code.toLowerCase()) ? err.code : null;
}

/**
 * One request through the router with the person's own key: a token count (Anthropic's
 * POST /v1/messages/count_tokens). A right answer shows three things: the router has an admin,
 * it is open, and it reaches the platform. It shows nothing about the key or the model: the
 * platform answers a count with an estimate for any key and any model name, before its seat and
 * model code runs. That is also why it costs nothing: no model runs, no run starts on the seat,
 * and the router keeps no row of it. { ok: true } only for a 200 that is a count; otherwise
 * { ok: false, reason }. Asked once: a launch does not wait on a router twice.
 */
export async function probeRouter(endpoint, key, { model, fetchImpl = globalThis.fetch, timeoutMs = PROBE_MS } = {}) {
  let res;
  let body = null;
  try {
    res = await fetchImpl(`${endpoint}/messages/count_tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', traceparent: newTraceparent() },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }] }),
      // A router that sends the key's request elsewhere is not the router.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = await res.json().catch(() => null);
  } catch (err) {
    return { ok: false, reason: err && err.name === 'TimeoutError' ? 'no answer in time' : netCode(err && err.cause) || 'no network' };
  }
  if (res.status !== 200) {
    const code = word(errorCode(body));
    return { ok: false, reason: code ? `HTTP ${res.status} ${code}` : `HTTP ${res.status}` };
  }
  if (!body || typeof body !== 'object' || !Number.isInteger(body.input_tokens) || body.input_tokens < 0) return { ok: false, reason: 'an answer that is no token count' };
  return { ok: true };
}

/** The first model the seats list: what the test request names. */
function firstModel(seats) {
  for (const seat of Array.isArray(seats) ? seats : []) {
    for (const model of Array.isArray(seat && seat.models) ? seat.models : []) if (typeof model === 'string' && model) return model;
  }
  return null;
}

/**
 * What a session's model requests go through: the router at `endpoint`, while it works.
 *
 * A router that failed a request rests: it is not asked at all for a minute, two after the next
 * failure in a row, then four, up to a quarter of an hour. After a rest it must answer the free
 * count of the launch (`check`) before it gets a request again, and no request waits for that
 * answer: the one that finds the rest over goes directly and starts the count. A count that
 * fails is a failure like any other, so the rest that follows is longer. `say` gets one line
 * the first time the router fails, once a session.
 *
 * Only an answer to a model request ends a row of failures (`worked`): the launch's count and
 * the agent's own counts say that the router is open and reaches the platform, not that it
 * answers what the session is for. Two answers that did not arrive (`silent`: a wait that ended
 * without one, an answer that broke off or stopped coming) and the lane is closed for the
 * session, unless the first is forgotten: a stream arrived whole after it (`delivered`) and it
 * is `ROUTER_FORGET_MS` or longer ago. A small answer between them changes nothing (it shows
 * what a count shows), and neither does a whole stream a few minutes after a loss.
 *
 * Failures are counted per event and not per request: a request that was already on its way
 * when a failure was counted was sent before anyone knew, and belongs to that failure. Five
 * requests in flight when the router dies are one failure. Early hang-ups are counted the same
 * way among themselves, and hide nothing: a request that waits a long silence out is a failure
 * also when another request of the same moment was hung up on early.
 */
function routerLane(endpoint, { say, now, check, headersMs, refusalMs, silentMs }) {
  let restUntil = 0;
  let mustCheck = false;
  let checking = null;
  let strikes = 0; // failures in a row
  let silences = 0; // the answers that did not arrive and are not forgotten
  let silentAt = -Infinity; // when the last of them was counted
  let wholeSince = false; // and whether a stream arrived whole after it
  let hangUps = 0; // early hang-ups in a row
  let failedAt = -Infinity; // when a failure was last counted
  let hungUpAt = -Infinity; // and an early hang-up
  let closed = false;
  let said = false;
  // Every failure and early hang-up, numbered: a count that was on its way while one came saw the
  // router from before it, so its 200 does not clear the count that failure asks for (0.38.0).
  let fails = 0;
  // Paths this router answered 404 or 405 on: how often in a row, and until when they stay on the platform.
  const off = new Map();
  const grown = (first, times) => Math.min(first * 2 ** Math.max(0, times - 1), ROUTER_REST_MAX_MS);
  const restFor = (ms) => {
    restUntil = Math.max(restUntil, now() + ms);
  };
  const tell = (why) => {
    if (said) return;
    said = true;
    say(`Blast: the Blast router is not taking requests (${why}), so this session goes on directly at HostYourAI.`);
  };
  const recheck = () => {
    if (checking) return;
    const asOf = fails;
    checking = Promise.resolve()
      .then(check)
      .then((ok) => ok === true, () => false)
      .then((ok) => {
        if (ok) {
          if (fails === asOf) mustCheck = false;
        } else {
          strikes += 1;
          failedAt = now();
          restFor(grown(ROUTER_REST_MS, strikes));
        }
        checking = null;
      });
  };
  return {
    endpoint,
    headersMs,
    refusalMs,
    silentMs,
    now,
    /** The router's address for this request, or null: not a request it serves, or it is resting. */
    target(method, url) {
      const served = method === 'POST' ? SERVED.exec(String(url)) : null;
      if (!served || closed || now() < restUntil) return null;
      const gone = off.get(served[1]);
      if (gone && now() < gone.until) return null;
      if (mustCheck) {
        recheck();
        return null;
      }
      return routerTarget(endpoint, url);
    },
    /** The count that is on its way after a rest, if any (the tests wait for it). */
    checked: () => checking || Promise.resolve(),
    /**
     * An answer on this path came through: the router has it, and a model answer says it works.
     * `delivered`: it was a stream and it came whole, which is what a session is for. Only that,
     * and time, lets an answer that did not arrive be forgotten (`failed`).
     */
    worked(path, { delivered = false } = {}) {
      off.delete(path);
      if (path === COUNT) return;
      strikes = 0;
      hangUps = 0;
      if (delivered) wholeSince = true;
    },
    /**
     * The router failed a request that was sent at `sentAt`: it rests, must pass the count
     * again, and the person hears it once. `silent`: the request was taken and its answer did
     * not arrive (none came, or it started and broke off or stopped). Requests that were on
     * their way when a failure was counted are one failure, and those that waited in the same
     * silence are one answer that did not arrive: each has its own moment (0.36.3), so a wait
     * is not lost because something else failed first.
     */
    failed(why, { sentAt = now(), silent = false } = {}) {
      fails += 1;
      if (sentAt > failedAt) {
        strikes += 1;
        failedAt = now();
      }
      // An answer that did not arrive is counted for itself, also when it belongs to a failure
      // that was counted first (a small request refused at once while the turn next to it waits
      // on). Requests sent before the last one was counted waited in the same silence: one.
      if (silent && sentAt > silentAt) {
        // The one before is forgotten: a stream arrived whole after it, and it is long ago.
        if (wholeSince && now() - silentAt >= ROUTER_FORGET_MS) silences = 0;
        silences += 1;
        silentAt = now();
        wholeSince = false;
      }
      restFor(grown(ROUTER_REST_MS, strikes));
      mustCheck = true;
      if (silences >= SILENCES_MAX) closed = true;
      tell(why);
    },
    /** The router is full: left alone for a few seconds. Nothing is wrong with it, so nothing is said or checked. */
    full() {
      restFor(ROUTER_FULL_MS);
    },
    /**
     * The agent gave up early, before an answer started: a short rest and the count, without a
     * word. It may be a person who changed their mind, so the router is not called broken; a
     * router that is hung up on again and again is left alone twice as long each time.
     */
    gaveUp(sentAt = now()) {
      fails += 1;
      if (sentAt > Math.max(failedAt, hungUpAt)) {
        hangUps += 1;
        hungUpAt = now();
      }
      restFor(grown(ROUTER_FULL_MS, hangUps));
      mustCheck = true;
    },
    /**
     * This router does not have this path: its requests stay on the platform for a minute, two
     * the next time in a row, up to a quarter of an hour. Not for the session: what answered
     * may have been the ingress while the router restarted.
     */
    without(path, why, sentAt = now()) {
      const was = off.get(path) || { times: 0, until: 0 };
      const times = was.times + (sentAt >= was.until ? 1 : 0);
      off.set(path, { times, until: Math.max(was.until, now() + grown(ROUTER_REST_MS, times)) });
      tell(`${why} on ${path}`);
    },
  };
}

/**
 * The one decision of a launch on a seat: the lane through the Blast router, or null for the
 * platform as before. Null without a word when the platform names no router; null with one line
 * (`say`) when it names one this version does not send to, or one that does not answer the test
 * request right. Never throws: the router is no reason for a launch to fail.
 *
 * `override` is the person's own BLAST_INFERENCE_ENDPOINT, as the launch read it from the
 * process environment (code.js; the CLI reads no file for it): an address used instead of the
 * platform's, under the same address rule and the same test request, and said when it is used.
 * It exists to run a real session through production's router before the platform's flag names
 * it, so it is read for a sign-in at hostyourai.com (and on this machine, for the tests) and
 * nowhere else. Empty is not set; any other text is taken as it is, like the platform's field.
 * A variable that is not read or names an address this version does not send to is left aside
 * with one line, and the platform's own answer decides: once the platform names the router, a
 * forgotten variable does not keep a session off it (0.36.2). No word in it does either: all
 * seat traffic goes through the router the platform names, and the way around a router that
 * fails is the lane's own (routerLane), not a person's switch.
 */
export async function chooseInference({ baseUrl, key, me, seats = [], fetchImpl = undefined, say = () => {}, now = Date.now, timeoutMs = undefined, override = undefined, headersMs = ROUTER_HEADERS_MS, refusalMs = REFUSAL_MS, silentMs = ROUTER_SILENT_MS }) {
  const named = inferenceEndpoint(baseUrl, me);
  const theirs = Boolean(named.endpoint || named.refused);
  const end = theirs ? 'so it is not used.' : 'so this session runs directly at HostYourAI, as before.';
  let own = typeof override === 'string' && override !== '';
  let mine = null;
  if (own && !readsOverride(baseUrl)) {
    say(`Blast: BLAST_INFERENCE_ENDPOINT is only read for a sign-in at hostyourai.com, ${end}`);
    own = false;
  } else if (own) {
    mine = inferenceEndpoint(baseUrl, { inference_endpoint: override });
    if (mine.refused) {
      say(`Blast: BLAST_INFERENCE_ENDPOINT names a Blast router this version does not send to (${mine.refused}), ${end}`);
      own = false;
    }
  }
  const { endpoint, refused } = own ? mine : named;
  if (refused) {
    say(`Blast: HostYourAI named a Blast router this version does not send to (${refused}), so this session runs directly at HostYourAI, as before.`);
    return null;
  }
  const model = endpoint ? firstModel(seats) : null;
  if (!endpoint || !model) return null;
  const probe = () => probeRouter(endpoint, key, { model, ...(fetchImpl ? { fetchImpl } : {}), ...(timeoutMs ? { timeoutMs } : {}) }).catch(() => ({ ok: false, reason: 'no answer' }));
  const first = await probe();
  if (!first.ok) {
    say(`Blast: the Blast router did not take a test request (${first.reason}), so this session runs directly at HostYourAI, as before.`);
    return null;
  }
  if (own) say('Blast: this session goes through the Blast router named in BLAST_INFERENCE_ENDPOINT.');
  return routerLane(endpoint, { say, now, check: () => probe().then((r) => r.ok), headersMs, refusalMs, silentMs });
}

/**
 * The start of an answer (at most `max` bytes, within `ms`): { body, complete }, { failed }
 * when it broke off, or { body, complete: false, slow: true } when it did not end in time; the
 * answer is then still open, and the caller passes the rest on or closes it.
 */
function readStart(got, max, ms) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    let timer = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      got.off('data', onData);
      got.off('end', onEnd);
      got.off('error', onFail);
      got.off('close', onClose);
      resolve(result);
    };
    function onData(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > max) {
        got.pause();
        finish({ body: Buffer.concat(chunks), complete: false });
      }
    }
    function onEnd() {
      finish({ body: Buffer.concat(chunks), complete: true });
    }
    function onFail() {
      finish({ failed: true });
    }
    function onClose() {
      if (!got.complete) onFail();
    }
    timer = setTimeout(() => {
      got.pause();
      finish({ body: Buffer.concat(chunks), complete: false, slow: true });
    }, ms);
    got.on('data', onData);
    got.on('end', onEnd);
    got.on('error', onFail);
    got.on('close', onClose);
  });
}

/** An answer whose start was read, as an answer again: the same status, headers and body. */
function again(got, read) {
  const out = new PassThrough();
  out.statusCode = got.statusCode;
  out.headers = got.headers;
  out.complete = true;
  out.write(read.body);
  if (read.complete) {
    out.end();
    return out;
  }
  got.on('error', (err) => out.destroy(err));
  out.on('close', () => {
    if (!got.complete) got.destroy();
  });
  got.pipe(out);
  return out;
}

function codeIn(read) {
  if (!read.complete) return null;
  try {
    return errorCode(JSON.parse(read.body.toString('utf8')));
  } catch {
    return null; // a page, not JSON
  }
}

/**
 * What an answer of the router means for the request it answers. One of:
 *   { direct }           the router never sent the request on: it goes to the platform;
 *   { pass }             the answer is the agent's, as it came; with `failed` the router also
 *                        rests (its answer says it is not working, or nobody knows what it is),
 *                        with `worked` it is known to work;
 *   { broken }           no answer the agent can be given: an error, and the router rests.
 * `count`: a token count, which never carries the router's wait on the platform, so its answers
 * cannot be told apart and only a refusal at the door is acted on.
 */
async function verdictOf(got, { count, refusalMs }) {
  const status = got.statusCode || 0;
  const waited = got.headers[UPSTREAM_MS] !== undefined;
  if (status >= 200 && status < 300) return { pass: got, worked: true };
  // A router never sends a request elsewhere: the agent is not handed an address to follow.
  if (status >= 300 && status < 400) {
    got.destroy();
    return { broken: `HTTP ${status}` };
  }
  // A path this router does not have: answered without the platform, by it or by what stands in front of it.
  if (!waited && (status === 404 || status === 405)) {
    got.resume();
    return { direct: { path: true, why: `HTTP ${status}` } };
  }
  const atTheDoor = !waited && [401, 413, 503].includes(status);
  const lost = status === 502 || status === 504;
  if (!atTheDoor && !lost) {
    if (waited) return { pass: got, worked: true };
    return count || ABOUT_THE_REQUEST.has(status) ? { pass: got } : { pass: got, failed: `HTTP ${status}` };
  }
  const read = await readStart(got, REFUSAL_MAX, refusalMs);
  // The platform's own answer, which takes its time: it is passed on as it comes.
  if (read.slow && waited) return { pass: again(got, read), worked: true };
  // The start of an answer and then nothing: not an answer, and not a reason to send again.
  if (read.failed || read.slow) {
    got.destroy();
    return { broken: `HTTP ${status}` };
  }
  const code = codeIn(read);
  if (atTheDoor) {
    const known = code ? AT_THE_DOOR[code] : null;
    if (known && known.status === status) return { direct: { why: code, ...known } };
    // The ingress without the router behind it, or a refusal this version does not know: the
    // router may have held the request when it went, so it is not sent again.
    return count ? { pass: again(got, read) } : { pass: again(got, read), failed: `HTTP ${status}` };
  }
  if (code && LOST_THE_PLATFORM[code] === status) return { pass: again(got, read), failed: code };
  if (waited) return { pass: again(got, read), worked: true };
  return count ? { pass: again(got, read) } : { pass: again(got, read), failed: `HTTP ${status}` };
}

/** True when the request never left this machine: every connection attempt failed before a byte was written. */
function neverSent(err) {
  const tries = err && Array.isArray(err.errors) && err.errors.length > 0 ? err.errors : [err];
  return tries.every((e) => Boolean(e) && NO_CONNECTION.has(e.code) && (e.syscall === 'connect' || e.syscall === 'getaddrinfo'));
}

/** An error for the agent in the relay's words: `code` is what the relay prints. */
function failure(why) {
  return Object.assign(new Error(`The Blast router gave no answer to pass on (${why}).`), { code: why });
}

/** Whether an answer is a stream of events: what an agent's own turn is answered with. */
function isStream(got) {
  return /^text\/event-stream\b/i.test(String((got.headers && got.headers['content-type']) || ''));
}

/**
 * A 2xx answer on its way to the agent, watched to its end: the same status, headers and bytes,
 * and `done(how)` once, with
 *   'whole'    it ended as the router sent it;
 *   'broke'    the router's side ended it early (the connection broke, the body was cut);
 *   'stopped'  the agent left it when nothing had come for `silentMs` or longer;
 *   'left'     the agent left it while it still came: a person who stopped a turn.
 * Nothing is held back or sent again: an answer that started is the agent's, however it ends.
 * `done` also gets `at`, the moment of the last sign of life (the headers, then each byte), and
 * `bytes`, how much came.
 *
 * Silence is the router's only while the relay is ready for more (0.38.0): an agent that does
 * not read holds the answer back itself, the router's bytes wait in its connection, and no time
 * of that counts towards `silentMs`.
 *
 * `hungUp()`: the agent's own signal. Its hang-up closes the request to the router as well
 * (sendOnSeat), so the router's side can end with an error before this side is closed; which is
 * seen first is not ours to order, and the signal says whose end it was.
 */
function watched(got, { silentMs, done, hungUp = () => false, now = Date.now }) {
  const out = new PassThrough();
  out.statusCode = got.statusCode;
  out.headers = got.headers;
  let over = false;
  let quiet = false;
  let at = now();
  let bytes = 0;
  const held = () => (typeof got.isPaused === 'function' && got.isPaused()) || out.writableNeedDrain;
  const lull = setTimeout(() => {
    if (held()) lull.refresh();
    else quiet = true;
  }, silentMs);
  if (typeof lull.unref === 'function') lull.unref();
  const finish = (how) => {
    if (over) return;
    over = true;
    clearTimeout(lull);
    done(how, { at, bytes });
  };
  const agentLeft = () => (quiet ? 'stopped' : 'left');
  got.on('data', (chunk) => {
    quiet = false;
    at = now();
    bytes += chunk.length;
    lull.refresh();
  });
  got.on('end', () => finish('whole'));
  got.on('error', (err) => {
    finish(hungUp() ? agentLeft() : 'broke');
    out.destroy(err);
  });
  // Closed without an end and without an error: cut all the same.
  got.on('close', () => {
    if (over) return;
    finish(hungUp() ? agentLeft() : 'broke');
    out.destroy(Object.assign(new Error('the answer broke off'), { code: 'ECONNRESET' }));
  });
  // The agent's side closed first (seat-relay.js, pipeTo): the request to the router closes too.
  out.on('close', () => {
    if (over) return;
    finish(agentLeft());
    got.destroy();
  });
  got.pipe(out);
  return out;
}

/**
 * One request of a seat session, sent once: through the router when the launch chose it
 * (`lane`, from chooseInference) and it serves this request, else to `platform` as before.
 * `send(target, opts)` sends it and resolves to the answer's start (status and headers).
 *
 * After the router the request goes to the platform only when the router never sent it on: no
 * connection could be made, or the router refused it at its own door (verdictOf). Anything else
 * is the agent's: the platform's answer through the router, the router's own verdict, or an
 * error when there is nothing to pass on (the connection broke, a redirect, no answer within
 * `lane.headersMs`). After a failure the router rests, so the agent's own retry goes directly.
 *
 * A wait for the start of an answer that ends without one is the router's failure when it lasted
 * `lane.silentMs` or longer, whoever ended it: the lane's own limit, or the agent's.
 *
 * A 2xx to a model request says the router works when it has ended, not when it starts
 * (0.36.3): it is passed on as it comes and watched. Whole: it works, and a whole stream is the
 * one answer after which an earlier one that did not arrive can be forgotten. Broken off, or
 * left by the agent after `lane.silentMs` without a byte: the router's failure, counted like a
 * wait without an answer. Left while it still came: a person who stopped a turn, and the router
 * works.
 *
 * Since 0.38.0 (the second independent read): a stream with nothing in it, or a 204, is no answer
 * that arrived; and an answer that broke after a failure was counted, with bytes after that
 * failure, broke on its own and is counted for itself (its moment is its last byte, not when it
 * was sent).
 */
export async function sendOnSeat(lane, url, platform, send, opts) {
  const target = lane ? lane.target(opts.method, url) : null;
  if (!target) return send(platform, opts);
  const path = SERVED.exec(String(url))[1];
  const sentAt = lane.now();
  const agent = opts.signal || null;
  const hungUp = () => Boolean(agent && agent.aborted);
  // The agent's hang-up still closes the request, before and after the answer started; the wait
  // for the start has a limit of its own.
  const cut = new AbortController();
  if (agent) {
    if (agent.aborted) cut.abort();
    else agent.addEventListener('abort', () => cut.abort(), { once: true });
  }
  let late = false;
  let long = false;
  const timer = setTimeout(() => {
    late = true;
    cut.abort();
  }, lane.headersMs);
  const silence = setTimeout(() => {
    long = true;
  }, lane.silentMs);
  let got;
  try {
    got = await send(target, { ...opts, signal: cut.signal });
  } catch (err) {
    if (late) {
      lane.failed('no answer in time', { sentAt, silent: true });
      throw failure('no answer in time');
    }
    // The agent gave up while the router was silent: its next request does not wait there
    // again. After a long wait that is no change of mind, it is a router that gave no answer.
    if (hungUp()) {
      if (long) lane.failed('no answer in time', { sentAt, silent: true });
      else lane.gaveUp(sentAt);
      throw err;
    }
    // A connection the router cut after a long wait carried the request and brought no answer:
    // the same as a wait the lane ended itself (0.38.0). One that never carried it is no wait.
    const never = neverSent(err);
    lane.failed(netCode(err) || 'no answer', { sentAt, silent: long && !never });
    if (never) return send(platform, opts);
    throw err;
  } finally {
    clearTimeout(timer);
    clearTimeout(silence);
  }
  const verdict = await verdictOf(got, { count: path === COUNT, refusalMs: lane.refusalMs });
  if (hungUp()) {
    if (verdict.pass) verdict.pass.destroy();
    throw Object.assign(new Error('the agent hung up'), { code: 'ABORT_ERR' });
  }
  if (verdict.broken) {
    lane.failed(verdict.broken, { sentAt });
    throw failure(verdict.broken);
  }
  if (verdict.pass) {
    if (verdict.failed) lane.failed(verdict.failed, { sentAt });
    else if (verdict.worked) {
      const status = verdict.pass.statusCode || 0;
      // A count, and the platform's own refusal or wait: small, whole at once, and no model answer.
      if (path === COUNT || status < 200 || status >= 300) lane.worked(path);
      else {
        const stream = isStream(verdict.pass);
        return watched(verdict.pass, {
          silentMs: lane.silentMs,
          hungUp,
          now: lane.now,
          done(how, { at, bytes }) {
            if (how === 'whole') lane.worked(path, { delivered: stream && bytes > 0 });
            else if (how === 'left') lane.worked(path);
            else lane.failed(how === 'broke' ? 'the answer broke off' : 'the answer stopped', { sentAt: Math.max(sentAt, at), silent: true });
          },
        });
      }
    }
    return verdict.pass;
  }
  const { direct } = verdict;
  if (direct.path) lane.without(path, direct.why, sentAt);
  else if (direct.check) lane.failed(direct.why, { sentAt });
  else if (direct.restMs) lane.full();
  return send(platform, opts);
}
