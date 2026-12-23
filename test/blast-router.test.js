import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { main } from '../src/cli.js';
import { ROUTER_FORGET_MS, ROUTER_FULL_MS, ROUTER_HEADERS_MS, ROUTER_REST_MAX_MS, ROUTER_REST_MS, ROUTER_SILENT_MS, chooseInference, inferenceEndpoint, probeRouter, sendOnSeat } from '../src/blast-router.js';
import { startSeatRelay } from '../src/seat-relay.js';
import { startLaneRelay } from '../src/lane-relay.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// Blast 0.36.1: a seat's model requests go through the Blast router (21 Dec 2026, the owner:
// "blast.route must carry all the traffic. So we must see everything of all users who have a
// seat."). The platform names the router in GET /blast/me (`inference_endpoint`); until this
// version the CLI never read it. One module decides for every agent (blast-router.js):
//   1. the address is the Blast router of the environment the person signed in on, and no other;
//   2. before the agent starts, one free request through the router must come back right (the
//      router's /health says ok while it is closed or has no admin);
//   3. during the session one request of the agent reaches the platform at most once: it goes to
//      the platform itself only when the router provably did not send it on. Anything else goes
//      back to the agent as the error it is, and the router rests so the session goes on directly.

const SEAT = 'deepseek-ai/DeepSeek-V4.1-Flash';
const TOKEN = 'relay-token-for-this-launch';
const SEAT_HEADERS = { 'x-blast-session': 'S-1', 'x-blast-machine': 'M-1' };
const me = async () => process.getuid();
const PROD = 'https://hostyourai.com/api/v1';
const STAGING = 'https://staging.hostyourai.com/api/v1';
const PROD_ROUTER = 'https://blast.route.hostyourai.com/v1';
const STAGING_ROUTER = 'https://blast.route.staging.hostyourai.com/v1';
const LOCAL = 'http://127.0.0.1:1/api/v1';
const LINE = (why) => `Blast: the Blast router is not taking requests (${why}), so this session goes on directly at HostYourAI.`;

// A test that fails before its own cleanup must not keep the run alive: what is still open at
// the end is closed here.
const open = new Set();
after(async () => {
  for (const close of [...open]) await close().catch(() => {});
});

/**
 * A server that records every request. `answer(seen, i)` may return { status, headers, body },
 * { hang } (the request is read and never answered), { reset } (read, then the connection is
 * cut; with { reset: promise } when that promise settles), { status, headers, stall } (the
 * headers go out, with `body` as a first piece when given, and the rest never comes),
 * { status, headers, body, cut: ms } (the same start, and the connection is cut `ms` later), or
 * { status, headers, body, drip: { every, times } } (`body` as a piece every `every` ms, `times`
 * times, then the end; with `cut: ms` as well the connection is cut `ms` after the start).
 * `wait` holds an answer back for that many ms.
 */
async function server(answer = () => null, prefix = '/api/v1') {
  const seen = [];
  const s = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const a = answer(seen, seen.length - 1) || { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' };
      if (a.hang) return;
      if (a.reset) {
        Promise.resolve(a.reset).then(() => req.socket.destroy());
        return;
      }
      const write = () => {
        if (res.destroyed) return;
        res.writeHead(a.status, a.headers || { 'content-type': 'application/json' });
        if (a.stall || (a.cut && !a.drip)) {
          res.flushHeaders();
          if (a.body) res.write(a.body);
          if (a.cut) setTimeout(() => req.socket.destroy(), a.cut);
          return;
        }
        if (a.drip) {
          let left = a.drip.times;
          const piece = setInterval(() => {
            if (res.destroyed) return clearInterval(piece);
            res.write(a.body);
            left -= 1;
            if (left > 0) return undefined;
            clearInterval(piece);
            return res.end();
          }, a.drip.every);
          res.on('close', () => clearInterval(piece));
          if (a.cut) setTimeout(() => req.socket.destroy(), a.cut);
          return;
        }
        res.end(typeof a.body === 'string' || Buffer.isBuffer(a.body) ? a.body : JSON.stringify(a.body || {}));
      };
      if (a.wait) setTimeout(write, a.wait);
      else write();
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${s.address().port}`;
  const close = () => new Promise((r) => {
    open.delete(close);
    if (!s.listening) return r();
    s.close(() => r());
    s.closeAllConnections();
    return undefined;
  });
  open.add(close);
  return { seen, root, base: `${root}${prefix}`, close };
}

/** The router's own refusal, in the shape it writes for the path (caller_key.rs, refusal). */
function refusal(status, code, message, url = '/v1/messages') {
  const body = url.startsWith('/v1/messages') ? { type: 'error', error: { type: code, message } } : { error: { code, message, type: code } };
  return { status, headers: { 'content-type': 'application/json' }, body };
}

/**
 * One request of an agent to a relay; `giveUpMs` hangs up when no answer started by then,
 * `leaveOnStart` hangs up the moment an answer starts, `leaveAfterMs` that long after it started.
 * An answer that breaks off resolves to { status, cut: true } with what came of it.
 */
function post(base, p, headers, payload, { method = 'POST', giveUpMs = 0, leaveOnStart = false, leaveAfterMs = 0 } = {}) {
  const url = new URL(`${base}${p}`);
  return new Promise((resolve, reject) => {
    const data = payload === undefined ? '' : typeof payload === 'string' ? payload : JSON.stringify(payload);
    const req = http.request(url, { method, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      if (leaveOnStart) {
        res.on('error', () => {});
        req.destroy();
        resolve({ status: res.statusCode, left: true });
        return;
      }
      let body = '';
      let leave = null;
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        clearTimeout(leave);
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
      res.on('error', () => {
        clearTimeout(leave);
        resolve({ status: res.statusCode, cut: true, body });
      });
      if (leaveAfterMs) {
        leave = setTimeout(() => {
          req.destroy();
          resolve({ status: res.statusCode, left: true, body });
        }, leaveAfterMs);
      }
    });
    if (giveUpMs) {
      const timer = setTimeout(() => {
        req.destroy();
        resolve({ gaveUp: true });
      }, giveUpMs);
      req.on('close', () => clearTimeout(timer));
    }
    req.on('error', (e) => (giveUpMs ? resolve({ gaveUp: true }) : reject(e)));
    req.end(data);
  });
}

/** The moment the relay has noticed a hang-up or an answer that did not arrive: the lane rests. Waited for, not guessed. */
async function noticed(s) {
  for (let i = 0; i < 400 && s.lane.target('POST', '/v1/messages'); i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(s.lane.target('POST', '/v1/messages'), null, 'the lane rests after a hang-up or an answer that did not arrive');
}

/**
 * After a rest: the request that finds it over goes directly and starts the free count. A request
 * that went to a router that gives no whole answer after all ends here in two seconds, with a red
 * test and not with one that never ends.
 */
async function rested(s, ms = ROUTER_REST_MS) {
  s.clock.at += ms + 1;
  const got = await s.ask('/messages', { giveUpMs: 2_000, leaveAfterMs: 2_000 });
  let via = 'not the platform\'s answer';
  if (!got.gaveUp && !got.left && !got.cut) {
    try {
      via = JSON.parse(got.body).via;
    } catch { /* not the platform's answer */ }
  }
  assert.equal(via, 'platform', 'the request after a rest goes directly');
  await s.lane.checked();
}

/** A stream as it comes through the router, and the requests that asked for one. */
const STREAM = { 'content-type': 'text/event-stream', 'x-hyai-route-upstream-ms': '7' };
const wantsStream = (row) => {
  try {
    return JSON.parse(row.body).stream === true;
  } catch {
    return false;
  }
};

/** An agent that gives up on its request after `ms`; resolves once the relay has noticed. */
async function givenUp(s, ms) {
  assert.deepEqual(await s.ask('/messages', { giveUpMs: ms }), { gaveUp: true });
  await noticed(s);
}

const auth = { authorization: `Bearer ${TOKEN}` };
const countOk = (seen, i) => (seen[i].url.startsWith('/v1/messages/count_tokens') ? { status: 200, body: { input_tokens: 3 } } : null);
/** The model requests a server saw: everything but the free count. */
const asked = (s) => s.seen.filter((r) => !r.url.includes('count_tokens'));
const counts = (s) => s.seen.filter((r) => r.url.includes('count_tokens'));

/** A lane on a router that answers the launch's test request, with a clock the test moves. */
async function laneOn(router, { says = [], clock = { at: 1_000_000 }, ...limits } = {}) {
  const lane = await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: { inference_endpoint: router.base }, seats: [{ models: [SEAT] }], say: (line) => says.push(line), now: () => clock.at, ...limits });
  assert.ok(lane, says.join(' | '));
  router.seen.length = 0;
  return { lane, says, clock };
}

/**
 * A seat session: a platform, a router whose model requests `route(url, n)` answers (null: an
 * ordinary answer through the router), and the seat relay of a launch that chose the router.
 */
async function session(route = () => null, limits = {}) {
  const platform = await server(() => ({ status: 200, body: { via: 'platform' } }));
  let n = 0;
  const router = await server((seen, i) => {
    const count = countOk(seen, i);
    if (count) return state.count ? state.count() : count;
    n += 1;
    return route(seen[i].url, n, seen[i]) || { status: 200, headers: { 'content-type': 'application/json', 'x-hyai-route-upstream-ms': '7' }, body: { via: 'router' } };
  }, '/v1');
  const state = { count: null };
  const { lane, says, clock } = await laneOn(router, limits);
  const relay = await startSeatRelay({ baseUrl: platform.base, key: FAKE_KEY, agentKey: TOKEN, seatModels: [SEAT], headers: SEAT_HEADERS, ownerOf: me, sleep: async () => {}, inference: lane });
  const ask = (p = '/messages', { stream = false, ...opts } = {}) => post(relay.base, p, auth, { model: SEAT, ...(stream ? { stream: true } : {}), messages: [{ role: 'user', content: 'hi' }] }, opts);
  const via = async (p) => JSON.parse((await ask(p)).body).via;
  const close = async () => {
    await relay.close();
    await platform.close();
    await router.close();
  };
  return { platform, router, relay, lane, says, clock, ask, via, state, close };
}

test('the address: the Blast router of the environment the person signed in on, exactly, and nothing else', () => {
  const ok = (base, given, want) => assert.deepEqual(inferenceEndpoint(base, { inference_endpoint: given }), { endpoint: want, refused: null }, `${base} with ${given}`);
  ok(PROD, PROD_ROUTER, PROD_ROUTER);
  ok('https://www.hostyourai.com/api/v1', `${PROD_ROUTER}/`, PROD_ROUTER);
  ok(STAGING, STAGING_ROUTER, STAGING_ROUTER);
  ok('https://blast.route.staging.hostyourai.com/api/v1', STAGING_ROUTER, STAGING_ROUTER);
  ok('http://127.0.0.1:8000/api/v1', 'http://127.0.0.1:9000/v1', 'http://127.0.0.1:9000/v1');
  ok('http://localhost:8000/api/v1', 'http://localhost:9000/v1/', 'http://localhost:9000/v1');

  const no = (base, given) => {
    const got = inferenceEndpoint(base, { inference_endpoint: given });
    assert.equal(got.endpoint, null, `${base} with ${JSON.stringify(given)}`);
    assert.equal(typeof got.refused, 'string', `${base} with ${JSON.stringify(given)} says why`);
    assert.ok(!got.refused.includes('hostyourai.com/v1') && !got.refused.includes('nobody'), 'what it says never repeats the address');
  };
  // An address with a name and a word in front of the host, put together here so that no file holds one.
  const withLogin = ['https://', 'nobody', ':', 'nothing', '@', 'blast.route.hostyourai.com/v1'].join('');
  for (const given of [
    // Other hosts of ours are not the Blast router: a customer's router, the site, anything at all.
    'https://acme.route.hostyourai.com/v1',
    'https://team.route.hostyourai.com/v1',
    'https://www.hostyourai.com/v1',
    'https://hostyourai.com/v1',
    'https://anything-at-all.hostyourai.com/v1',
    'https://x.blast.route.hostyourai.com/v1',
    STAGING_ROUTER, // staging's router for a production sign-in
    'http://blast.route.hostyourai.com/v1', // not https
    withLogin,
    'https://blast.route.hostyourai.com:8443/v1', // a port
    'https://blast.route.hostyourai.com/v1/chat', // another path
    'https://blast.route.hostyourai.com/v1?x=1', // a query
    'https://blast.route.hostyourai.com/v1#x', // a fragment
    'https://blast.route.hostyourai.com', // no /v1
    'https://blast.route.hostyourai.com.evil.example/v1', // not ours
    'https://evil.example/v1',
    'https://hostyourai.com.evil.example/v1',
    'http://127.0.0.1:9000/v1', // this machine, named by a server on the internet
    ` ${PROD_ROUTER}`,
    `${PROD_ROUTER}\n`,
    'HTTPS://BLAST.ROUTE.HOSTYOURAI.COM/v1',
    42, { url: PROD_ROUTER }, [PROD_ROUTER],
  ]) no(PROD, given);
  no(STAGING, PROD_ROUTER); // production's router for a staging sign-in
  no(STAGING, 'https://acme.route.staging.hostyourai.com/v1');
  no('http://127.0.0.1:8000/api/v1', PROD_ROUTER); // a local test never leaves the machine
  no('http://127.0.0.1:8000/api/v1', 'http://router.example:9000/v1'); // plain http is for this machine only
  no('http://127.0.0.1:8000/api/v1', 'http://127.0.0.1:99999/v1'); // no such port
  // A sign-in that has no Blast router: a preview, a router of the person's own, a host we do not serve.
  no('https://mr-12.preview.hostyourai.com/api/v1', PROD_ROUTER);
  no('https://team.route.hostyourai.com/v1', PROD_ROUTER);
  no('https://example.com/api/v1', PROD_ROUTER);

  // No field (every environment until its flag is on), or no answer at all: nothing, and nothing to say.
  for (const m of [null, undefined, {}, { inference_endpoint: null }, { inference_endpoint: '' }]) {
    assert.deepEqual(inferenceEndpoint(PROD, m), { endpoint: null, refused: null });
  }
});

test('the test request: one free count through the router with the person\'s own key, taken only on a 200 that is a count', async () => {
  const r = await server(countOk, '/v1');
  try {
    const got = await probeRouter(r.base, FAKE_KEY, { model: SEAT });
    assert.deepEqual(got, { ok: true });
    assert.equal(r.seen.length, 1, 'one request');
    const [seen] = r.seen;
    assert.equal(seen.method, 'POST');
    assert.equal(seen.url, '/v1/messages/count_tokens', 'the one path that costs nothing, starts no run and leaves no row');
    assert.equal(seen.headers.authorization, `Bearer ${FAKE_KEY}`, 'the same key the session runs on');
    assert.match(seen.headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/, 'every outbound call carries a trace');
    assert.equal(seen.headers['x-blast-session'], undefined, 'no session: a test request starts no run on the seat');
    assert.equal(seen.headers['anthropic-version'], '2023-06-01');
    const body = JSON.parse(seen.body);
    // It shows the router is open, has an admin and reaches the platform. The platform answers a
    // count for any key and any model name, so it says nothing about either.
    assert.equal(body.model, SEAT);
    assert.ok(Array.isArray(body.messages) && body.messages.length === 1);
  } finally {
    await r.close();
  }
});

test('the test request fails on everything that is not that 200: no admin, not open, no answer in time, a wrong body, no network', async () => {
  const cases = [
    ['no admin yet', () => refusal(401, 'no_admin_yet', 'This router has no admin yet.'), /^HTTP 401 no_admin_yet$/],
    ['not open yet', () => refusal(503, 'not_open_yet', 'This router is not open for requests yet.'), /^HTTP 503 not_open_yet$/],
    ['a page instead of a count', () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: '<html>ok</html>' }), /^an answer that is no token count$/],
    ['JSON that is no count', () => ({ status: 200, body: { ok: true } }), /^an answer that is no token count$/],
    ['a count that is no number', () => ({ status: 200, body: { input_tokens: 'many' } }), /^an answer that is no token count$/],
    ['a redirect', () => ({ status: 302, headers: { location: 'https://evil.example/v1' }, body: '' }), /^HTTP 302$/],
    ['an ingress without the router behind it', () => ({ status: 503, headers: { 'content-type': 'text/html' }, body: '<html>503 Service Temporarily Unavailable</html>' }), /^HTTP 503$/],
    ['no answer in time', () => ({ hang: true }), /^no answer in time$/],
  ];
  for (const [name, answer, reason] of cases) {
    const r = await server(answer, '/v1');
    try {
      // An answer gets seconds (a busy CI runner is slow to answer even locally); only the case
      // that never answers runs into the short wait it is about.
      const got = await probeRouter(r.base, FAKE_KEY, { model: SEAT, timeoutMs: name === 'no answer in time' ? 300 : 3000 });
      assert.equal(got.ok, false, name);
      assert.match(got.reason, reason, name);
      assert.equal(r.seen.length, 1, `${name}: asked once, never again`);
    } finally {
      await r.close();
    }
  }
  const gone = await server(() => null, '/v1');
  await gone.close();
  const down = await probeRouter(gone.base, FAKE_KEY, { model: SEAT, timeoutMs: 500 });
  assert.equal(down.ok, false);
  assert.match(down.reason, /^(ECONNREFUSED|no network)$/);
});

test('the choice of a launch: the router when its answer is right, the platform with one plain line when it is not, nothing at all without the field', async () => {
  const says = [];
  const good = await server(countOk, '/v1');
  const closed = await server(() => refusal(503, 'not_open_yet', 'This router is not open for requests yet.'), '/v1');
  try {
    const lane = await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: { inference_endpoint: good.base }, seats: [{ models: [SEAT] }], say: (l) => says.push(l) });
    assert.equal(lane.endpoint, good.base);
    assert.deepEqual(says, [], 'nothing to say when it works');

    assert.equal(await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: { inference_endpoint: closed.base }, seats: [{ models: [SEAT] }], say: (l) => says.push(l) }), null);
    assert.deepEqual(says, ['Blast: the Blast router did not take a test request (HTTP 503 not_open_yet), so this session runs directly at HostYourAI, as before.']);

    says.length = 0;
    assert.equal(await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: { inference_endpoint: 'https://evil.example/v1' }, seats: [{ models: [SEAT] }], say: (l) => says.push(l) }), null);
    assert.equal(says.length, 1);
    assert.match(says[0], /^Blast: HostYourAI named a Blast router this version does not send to \(.+\), so this session runs directly at HostYourAI, as before\.$/);
    assert.ok(!says[0].includes('evil.example'), 'an address that was refused is not printed');

    says.length = 0;
    assert.equal(await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: {}, seats: [{ models: [SEAT] }], say: (l) => says.push(l) }), null);
    assert.equal(await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: null, seats: [{ models: [SEAT] }], say: (l) => says.push(l) }), null);
    // A seat that lists no model has nothing to run: the session stays where it was.
    assert.equal(await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: { inference_endpoint: good.base }, seats: [], say: (l) => says.push(l) }), null);
    assert.deepEqual(says, []);
    assert.equal(good.seen.length, 1, 'only the launch with a seat and an address asked the router');
  } finally {
    await good.close();
    await closed.close();
  }
});

test('BLAST_INFERENCE_ENDPOINT names the router before the platform does: the same address rule, the same test request, said, and only at hostyourai.com', async () => {
  const says = [];
  const say = (l) => says.push(l);
  const seats = [{ models: [SEAT] }];
  const good = await server(countOk, '/v1');
  const closed = await server(() => refusal(503, 'not_open_yet', 'This router is not open for requests yet.'), '/v1');
  const sent = [];
  const count = async (url) => {
    sent.push(String(url));
    return new Response('{"input_tokens":3}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const never = async () => { throw new Error('nothing may be sent'); };
  try {
    // The platform names no router yet (its flag is off): the rehearsal before the flag goes on.
    const lane = await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: {}, seats, say, override: good.base });
    assert.equal(lane.endpoint, good.base);
    assert.deepEqual(says, ['Blast: this session goes through the Blast router named in BLAST_INFERENCE_ENDPOINT.'], 'never silently');
    assert.equal(good.seen.length, 1, 'the same test request');

    // At hostyourai.com the one address it can name is production's Blast router.
    says.length = 0;
    const prod = await chooseInference({ baseUrl: PROD, key: FAKE_KEY, me: {}, seats, say, override: PROD_ROUTER, fetchImpl: count });
    assert.equal(prod.endpoint, PROD_ROUTER);
    assert.deepEqual(sent, [`${PROD_ROUTER}/messages/count_tokens`], 'the key went to that address and nowhere else');
    assert.equal(says.length, 1);

    // Any other host, of ours or not, is refused before anything is sent to it. While the
    // platform names no router the session then runs as before.
    const others = ['https://acme.route.hostyourai.com/v1', 'https://www.hostyourai.com/v1', 'https://anything-at-all.hostyourai.com/v1', 'https://evil.example/v1', STAGING_ROUTER, ` ${PROD_ROUTER}`, `${PROD_ROUTER}\n`, '   '];
    for (const other of others) {
      says.length = 0;
      assert.equal(await chooseInference({ baseUrl: PROD, key: FAKE_KEY, me: {}, seats, say, override: other, fetchImpl: never }), null, JSON.stringify(other));
      assert.equal(says.length, 1, JSON.stringify(other));
      assert.match(says[0], /^Blast: BLAST_INFERENCE_ENDPOINT names a Blast router this version does not send to \([^)]+\), so this session runs directly at HostYourAI, as before\.$/);
      assert.ok(!says[0].includes('acme') && !says[0].includes('evil'), 'an address that was refused is not printed');
    }
    // Once the platform names the router, a variable that is refused no longer keeps the
    // session off it (0.36.2): the variable is left aside, said so, and the platform's own
    // answer decides. Nothing goes to the address that was refused.
    for (const other of others) {
      says.length = 0;
      sent.length = 0;
      const lane = await chooseInference({ baseUrl: PROD, key: FAKE_KEY, me: { inference_endpoint: PROD_ROUTER }, seats, say, override: other, fetchImpl: count });
      assert.equal(lane && lane.endpoint, PROD_ROUTER, JSON.stringify(other));
      assert.deepEqual(sent, [`${PROD_ROUTER}/messages/count_tokens`], JSON.stringify(other));
      assert.equal(says.length, 1, JSON.stringify(other));
      assert.match(says[0], /^Blast: BLAST_INFERENCE_ENDPOINT names a Blast router this version does not send to \([^)]+\), so it is not used\.$/);
      assert.ok(!says[0].includes('acme') && !says[0].includes('evil'), 'an address that was refused is not printed');
    }
    // A variable left aside and a field the platform names wrongly: both are said, nothing is sent.
    says.length = 0;
    assert.equal(await chooseInference({ baseUrl: PROD, key: FAKE_KEY, me: { inference_endpoint: 'https://acme.route.hostyourai.com/v1' }, seats, say, override: 'https://evil.example/v1', fetchImpl: never }), null);
    assert.equal(says.length, 2);
    assert.match(says[0], /^Blast: BLAST_INFERENCE_ENDPOINT names a Blast router this version does not send to \([^)]+\), so it is not used\.$/);
    assert.match(says[1], /^Blast: HostYourAI named a Blast router this version does not send to \([^)]+\), so this session runs directly at HostYourAI, as before\.$/);
    // A variable that is used still comes first: the rehearsal names the router itself.
    says.length = 0;
    sent.length = 0;
    const both = await chooseInference({ baseUrl: PROD, key: FAKE_KEY, me: { inference_endpoint: PROD_ROUTER }, seats, say, override: PROD_ROUTER, fetchImpl: count });
    assert.equal(both.endpoint, PROD_ROUTER);
    assert.deepEqual(says, ['Blast: this session goes through the Blast router named in BLAST_INFERENCE_ENDPOINT.']);

    // Not on staging: the router there stands in front of the platform already, and until the
    // opening MR runs there it does not send the install's id on.
    for (const base of [STAGING, 'https://blast.route.staging.hostyourai.com/api/v1']) {
      says.length = 0;
      assert.equal(await chooseInference({ baseUrl: base, key: FAKE_KEY, me: {}, seats, say, override: STAGING_ROUTER, fetchImpl: never }), null);
      assert.deepEqual(says, ['Blast: BLAST_INFERENCE_ENDPOINT is only read for a sign-in at hostyourai.com, so this session runs directly at HostYourAI, as before.']);
      // And there too the platform's own answer decides once it names the router.
      says.length = 0;
      sent.length = 0;
      const lane = await chooseInference({ baseUrl: base, key: FAKE_KEY, me: { inference_endpoint: STAGING_ROUTER }, seats, say, override: 'https://evil.example/v1', fetchImpl: count });
      assert.equal(lane && lane.endpoint, STAGING_ROUTER);
      assert.deepEqual(sent, [`${STAGING_ROUTER}/messages/count_tokens`]);
      assert.deepEqual(says, ['Blast: BLAST_INFERENCE_ENDPOINT is only read for a sign-in at hostyourai.com, so it is not used.']);
    }

    says.length = 0;
    assert.equal(await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: {}, seats, say, override: closed.base }), null);
    assert.deepEqual(says, ['Blast: the Blast router did not take a test request (HTTP 503 not_open_yet), so this session runs directly at HostYourAI, as before.']);

    // Empty, or not a text at all, is not set: the platform's own answer decides, as without it.
    for (const none of ['', undefined, null, 7, ['x'], { a: 1 }]) {
      says.length = 0;
      good.seen.length = 0;
      const plain = await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: { inference_endpoint: good.base }, seats, say, override: none });
      assert.equal(plain.endpoint, good.base);
      assert.deepEqual(says, [], 'the platform named it: nothing to say');
      assert.equal(await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: {}, seats, say, override: none }), null);
    }
  } finally {
    await good.close();
    await closed.close();
  }
});

test('no word in BLAST_INFERENCE_ENDPOINT keeps a session off the router the platform names: direct, off and the like are read as an address and left aside with one line', async () => {
  const says = [];
  const say = (l) => says.push(l);
  const seats = [{ models: [SEAT] }];
  const router = await server(countOk, '/v1');
  try {
    // All seat traffic goes through the router the platform names. A person has no switch for
    // it: the way around a router that fails is the lane's own.
    for (const word of ['direct', 'Direct', 'DIRECT', ' direct', 'directly', 'off', 'none', 'false', '0']) {
      says.length = 0;
      const lane = await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: { inference_endpoint: router.base }, seats, say, override: word });
      assert.equal(lane && lane.endpoint, router.base, JSON.stringify(word));
      assert.equal(says.length, 1, JSON.stringify(word));
      assert.match(says[0], /^Blast: BLAST_INFERENCE_ENDPOINT names a Blast router this version does not send to \([^)]+\), so it is not used\.$/, JSON.stringify(word));
    }
  } finally {
    await router.close();
  }
});

test('the seat relay: model requests go through the router with the key and the seat\'s headers; the model list and telemetry stay on the platform', async () => {
  const platform = await server();
  const router = await server((seen, i) => countOk(seen, i) || { status: 200, headers: { 'content-type': 'application/json', 'x-blast-cluster': 'cluster-01', 'x-hyai-route-upstream-ms': '12' }, body: '{"via":"router"}' }, '/v1');
  const { lane, says } = await laneOn(router);
  const relay = await startSeatRelay({ baseUrl: platform.base, key: FAKE_KEY, agentKey: TOKEN, seatModels: [SEAT], headers: { ...SEAT_HEADERS, 'x-hyai-launch': 'L-1' }, ownerOf: me, sleep: async () => {}, inference: lane });
  try {
    for (const p of ['/messages?beta=true', '/chat/completions', '/responses', '/messages/count_tokens']) {
      const got = await post(relay.base, p, { ...auth, 'anthropic-version': '2023-06-01', 'user-agent': 'claude-cli/2.1.278' }, { model: SEAT, messages: [] });
      assert.equal(got.status, 200, p);
    }
    assert.deepEqual(router.seen.map((s) => s.url), ['/v1/messages?beta=true', '/v1/chat/completions', '/v1/responses', '/v1/messages/count_tokens']);
    assert.equal(platform.seen.length, 0, 'no model request went around the router');
    for (const seen of router.seen) {
      assert.equal(seen.headers.authorization, `Bearer ${FAKE_KEY}`);
      assert.equal(seen.headers['x-blast-session'], 'S-1');
      // The install is named on the way to the router. Whether the platform hears it is the
      // router's own config: it sends on the headers that config lists, and no others.
      assert.equal(seen.headers['x-blast-machine'], 'M-1');
      assert.match(seen.headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      assert.equal(seen.headers['user-agent'], 'claude-cli/2.1.278');
    }
    // What the router refuses with a platform key stays where it was.
    assert.equal((await post(relay.base, '/models', auth, undefined, { method: 'GET' })).status, 200);
    assert.equal((await post(relay.base, '/traces', auth, { resourceSpans: [] })).status, 200);
    assert.deepEqual(platform.seen.map((s) => `${s.method} ${s.url}`), ['GET /api/v1/models', 'POST /api/v1/traces']);
    assert.equal(router.seen.length, 4);
    assert.deepEqual(says, []);
  } finally {
    await relay.close();
    await platform.close();
    await router.close();
  }
});

test('a request the router refused before it sent it on goes to the platform, once; the router rests and gets a request again only after it answered a free count', async () => {
  const cases = [
    ['no admin', (u) => refusal(401, 'no_admin_yet', 'This router has no admin yet.', u), 'no_admin_yet'],
    ['closed', (u) => refusal(503, 'not_open_yet', 'This router is not open for requests yet.', u), 'not_open_yet'],
  ];
  for (const [name, down, why] of cases) {
    let broken = false;
    const s = await session((url) => (broken ? down(url) : null));
    s.state.count = () => (broken ? down('/v1/messages/count_tokens') : { status: 200, body: { input_tokens: 3 } });
    try {
      assert.equal(await s.via(), 'router', name);
      broken = true;
      const first = await s.ask();
      assert.equal(first.status, 200, name);
      assert.equal(JSON.parse(first.body).via, 'platform', `${name}: the agent gets the platform's answer, not the router's refusal`);
      assert.equal(s.platform.seen.length, 1, `${name}: at the platform exactly once`);
      assert.equal(s.platform.seen[0].url, '/api/v1/messages');
      assert.equal(s.platform.seen[0].body, asked(s.router)[1].body, 'the same request, whole');
      assert.equal(s.platform.seen[0].headers['x-blast-session'], 'S-1');
      assert.equal(s.platform.seen[0].headers.authorization, `Bearer ${FAKE_KEY}`);
      assert.deepEqual(s.says, [LINE(why)], name);

      // Within the minute the router is not asked at all, also no count.
      s.clock.at += ROUTER_REST_MS - 1;
      assert.equal(await s.via(), 'platform');
      assert.equal(s.router.seen.length, 2, `${name}: resting`);
      // After it, a free count is what the router is asked first: a session request still goes directly.
      s.clock.at += 2;
      assert.equal(await s.via(), 'platform');
      await s.lane.checked();
      assert.equal(asked(s.router).length, 2, `${name}: no session request was tried on it`);
      assert.equal(counts(s.router).length, 1, `${name}: one count`);
      // The count was refused: two minutes this time. Then the router is back, answers the count, and takes requests again.
      assert.equal(await s.via(), 'platform');
      assert.equal(counts(s.router).length, 1);
      broken = false;
      s.clock.at += ROUTER_REST_MS + 1;
      assert.equal(await s.via(), 'platform');
      await s.lane.checked();
      assert.equal(counts(s.router).length, 1, `${name}: a count that failed is a failure, so the rest is longer`);
      s.clock.at += ROUTER_REST_MS;
      assert.equal(await s.via(), 'platform', 'the request that asks is not held for the answer');
      await s.lane.checked();
      assert.equal(await s.via(), 'router', `${name}: back`);
      assert.equal(s.says.length, 1, `${name}: said once a session`);
    } finally {
      await s.close();
    }
  }
});

test('a router that is gone (the connection is refused, so nothing was sent) is a request to the platform too, once', async () => {
  const platform = await server(() => ({ status: 200, body: { via: 'platform' } }));
  const router = await server(countOk, '/v1');
  const { lane, says } = await laneOn(router);
  await router.close();
  const relay = await startSeatRelay({ baseUrl: platform.base, key: FAKE_KEY, agentKey: TOKEN, seatModels: [SEAT], headers: SEAT_HEADERS, ownerOf: me, sleep: async () => {}, inference: lane });
  try {
    const got = await post(relay.base, '/chat/completions', auth, { model: SEAT, messages: [] });
    assert.equal(got.status, 200);
    assert.equal(JSON.parse(got.body).via, 'platform');
    assert.equal(platform.seen.length, 1, 'exactly once');
    assert.deepEqual(says, [LINE('ECONNREFUSED')]);
  } finally {
    await relay.close();
    await platform.close();
  }
});

test('a full router and a request too large for it: that request goes to the platform once, without a word', async () => {
  let state = 'ok';
  const s = await session((url) => {
    if (state === 'full') return { ...refusal(503, 'server_overloaded', 'The router is at capacity; retry in a moment', url), headers: { 'content-type': 'application/json', 'retry-after': '1' } };
    if (state === 'large') return refusal(413, 'request_too_large', 'This request is larger than 16 MiB, the most this router sends on.', url);
    return null;
  });
  try {
    state = 'large';
    assert.equal(await s.via('/chat/completions'), 'platform', 'a body the platform takes still arrives');
    assert.equal(s.platform.seen.length, 1);
    state = 'ok';
    assert.equal(await s.via('/chat/completions'), 'router', 'the next request goes through the router: only that one was too large');

    state = 'full';
    assert.equal(await s.via(), 'platform');
    assert.equal(s.platform.seen.length, 2);
    const before = s.router.seen.length;
    s.clock.at += ROUTER_FULL_MS - 1;
    assert.equal(await s.via(), 'platform');
    assert.equal(s.router.seen.length, before, 'a full router is left alone for a few seconds');
    s.clock.at += 2;
    state = 'ok';
    assert.equal(await s.via(), 'router', 'and asked again with the next request: full is no reason to doubt it');
    assert.deepEqual(s.says, [], 'nothing is wrong with the session, so nothing is said');
  } finally {
    await s.close();
  }
});

test('sent or not, nobody knows: the agent gets the error it is, the platform gets nothing, and the session goes on directly', async () => {
  const html = (status) => ({ status, headers: { 'content-type': 'text/html' }, body: `<html><h1>${status}</h1></html>` });
  const viaRouter = { 'content-type': 'application/json', 'x-hyai-route-upstream-ms': '40' };
  const cases = [
    // The router took the request and its pod died: no answer, the connection is cut.
    ['the connection is cut after the request was read', () => ({ reset: true }), { status: 502, relay: true }, 'ECONNRESET'],
    // The ingress, for a pod that died with the request in it.
    ['the ingress says bad gateway', () => html(502), { status: 502, same: true }, 'HTTP 502'],
    ['the ingress has no router behind it', () => html(503), { status: 503, same: true }, 'HTTP 503'],
    // The router's own words for a platform it lost: it may have sent the request on.
    ['the router could not reach the platform, it says', (u) => ({ ...refusal(502, 'upstream_unreachable', 'The platform could not be reached. The request was not sent again.', u), headers: viaRouter }), { status: 502, same: true }, 'upstream_unreachable'],
    ['the same without its wait', (u) => refusal(502, 'upstream_unreachable', 'The platform could not be reached. The request was not sent again.', u), { status: 502, same: true }, 'upstream_unreachable'],
    ['the platform did not answer the router in time', (u) => ({ ...refusal(504, 'upstream_error', 'The platform did not answer in time. The request was not sent again.', u), headers: viaRouter }), { status: 504, same: true }, 'upstream_error'],
    // Answers nobody knows.
    ['an error page of the router', () => html(500), { status: 500, same: true }, 'HTTP 500'],
    ['a refusal with a code this version does not know', (u) => refusal(503, 'brand_new_refusal', 'x', u), { status: 503, same: true }, 'HTTP 503'],
    ['a known code under another status', (u) => refusal(401, 'not_open_yet', 'x', u), { status: 401, same: true }, 'HTTP 401'],
    // A router never sends a request elsewhere: the agent does not get the address.
    ['a redirect', () => ({ status: 307, headers: { location: 'https://evil.example/v1/messages' }, body: '' }), { status: 502, relay: true }, 'HTTP 307'],
    // The start of a refusal and then nothing.
    ['a refusal whose body never comes', () => ({ status: 503, headers: { 'content-type': 'application/json' }, stall: true }), { status: 502, relay: true }, 'HTTP 503'],
    // The router takes the request and says nothing at all.
    ['no answer at all', () => ({ hang: true }), { status: 502, relay: true }, 'no answer in time'],
  ];
  for (const [name, down, want, why] of cases) {
    let broken = false;
    // Waits with room for a busy CI runner (the first answer through the router must arrive),
    // still well under the three seconds the agent may be kept waiting.
    const s = await session((url) => (broken ? down(url) : null), { headersMs: 1000, refusalMs: 600 });
    try {
      assert.equal(await s.via(), 'router', name);
      broken = true;
      const t0 = Date.now();
      const got = await s.ask();
      assert.ok(Date.now() - t0 < 3000, `${name}: the agent is not kept waiting`);
      assert.equal(got.status, want.status, name);
      const sentBack = down('/v1/messages');
      if (want.same) assert.equal(got.body, typeof sentBack.body === 'string' ? sentBack.body : JSON.stringify(sentBack.body), `${name}: the answer as it came`);
      if (want.relay) {
        assert.match(got.body, /blast could not reach your seat/, name);
        assert.equal(got.headers.location, undefined, name);
      }
      assert.equal(s.platform.seen.length, 0, `${name}: the request was not sent a second time`);
      assert.deepEqual(s.says, [LINE(why)], name);

      // The agent's own next try, and everything after it, goes directly: the router rests.
      assert.equal(await s.via(), 'platform', name);
      assert.equal(asked(s.router).length, 2, `${name}: the router is not asked again`);
      assert.equal(s.platform.seen.length, 1);
      // It comes back only after it answered a free count, and no request waits for that count.
      broken = false;
      s.clock.at += ROUTER_REST_MS + 1;
      assert.equal(await s.via(), 'platform', name);
      await s.lane.checked();
      assert.equal(counts(s.router).length, 1, name);
      assert.equal(await s.via(), 'router', `${name}: back`);
      assert.equal(s.says.length, 1);
    } finally {
      await s.close();
    }
  }
});

test('only a connection that was never made sends the request on: a connection that broke, or a timeout while reading, does not', async () => {
  const count = async () => new Response('{"input_tokens":3}', { status: 200, headers: { 'content-type': 'application/json' } });
  const net = (code, syscall) => Object.assign(new Error(`${syscall} ${code}`), { code, syscall });
  const several = (...errors) => Object.assign(new AggregateError(errors, 'every address failed'), { code: errors[0].code });
  const cases = [
    ['refused', net('ECONNREFUSED', 'connect'), true],
    ['no such host', net('ENOTFOUND', 'getaddrinfo'), true],
    ['the name server did not answer', net('EAI_AGAIN', 'getaddrinfo'), true],
    ['no way to the host', net('EHOSTUNREACH', 'connect'), true],
    ['no way to the network', net('ENETUNREACH', 'connect'), true],
    ['the connection was not made in time', net('ETIMEDOUT', 'connect'), true],
    ['two addresses, neither took the connection', several(net('ECONNREFUSED', 'connect'), net('ENETUNREACH', 'connect')), true],
    ['reset', net('ECONNRESET', 'read'), false],
    ['hung up without a code for the call', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), false],
    ['a write on a connection that closed', net('EPIPE', 'write'), false],
    ['a timeout while reading', net('ETIMEDOUT', 'read'), false],
    ['no way to the host, on a connection that was made', net('EHOSTUNREACH', 'read'), false],
    ['refused, said of a read', net('ECONNREFUSED', 'read'), false],
    ['two addresses, one took the connection and broke', several(net('ECONNREFUSED', 'connect'), net('ECONNRESET', 'read')), false],
    ['a certificate that does not fit', Object.assign(new Error('certificate'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), false],
    ['an error without a code', new Error('boom'), false],
  ];
  const platform = new URL('http://127.0.0.1:8/api/v1/messages');
  for (const [name, err, direct] of cases) {
    const says = [];
    const lane = await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: { inference_endpoint: 'http://127.0.0.1:9/v1' }, seats: [{ models: [SEAT] }], say: (l) => says.push(l), fetchImpl: count });
    const sent = [];
    const send = async (target) => {
      sent.push(target.port);
      if (target.port === '9') throw err;
      return { statusCode: 200, headers: {} };
    };
    const ask = () => sendOnSeat(lane, '/v1/messages', platform, send, { method: 'POST', headers: {}, body: Buffer.from('{}') });
    if (direct) {
      assert.equal((await ask()).statusCode, 200, name);
      assert.deepEqual(sent, ['9', '8'], `${name}: the router, then the platform`);
    } else {
      await assert.rejects(ask(), (e) => e === err, name);
      assert.deepEqual(sent, ['9'], `${name}: not sent a second time`);
    }
    assert.equal(says.length, 1, name);
    assert.match(says[0], /^Blast: the Blast router is not taking requests \((E[A-Z_]+|no answer)\), so this session goes on directly at HostYourAI\.$/, name);
    // Either way the router rests: what the agent sends next goes directly.
    sent.length = 0;
    assert.equal((await ask()).statusCode, 200, name);
    assert.deepEqual(sent, ['8'], name);
  }
});

test('an agent that hangs up before an answer started: the next request goes directly, and the router is back after a count', async () => {
  let hang = false;
  const s = await session(() => (hang ? { hang: true } : null));
  try {
    assert.equal(await s.via(), 'router');
    hang = true;
    assert.deepEqual(await s.ask('/messages', { giveUpMs: 120 }), { gaveUp: true });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await s.via(), 'platform', 'not into the same silence again');
    assert.equal(asked(s.router).length, 2);
    assert.equal(s.platform.seen.length, 1, 'the request the agent gave up on was never sent to the platform');
    assert.deepEqual(s.says, [], 'a person who changes their mind is nothing to report');
    // A short rest, then one count; while the router stays silent everything goes directly.
    hang = false;
    s.clock.at += ROUTER_FULL_MS + 1;
    assert.equal(await s.via(), 'platform');
    await s.lane.checked();
    assert.equal(await s.via(), 'router');
  } finally {
    await s.close();
  }
});

test('a router that keeps failing rests longer each time, and one that stays silent on the count gets no request', async () => {
  let broken = false;
  const s = await session(() => (broken ? { status: 500, headers: { 'content-type': 'text/html' }, body: 'x' } : null));
  try {
    broken = true;
    assert.equal((await s.ask()).status, 500);
    // The count works, model requests do not: back after a minute, then two, then four.
    for (const rest of [ROUTER_REST_MS, 2 * ROUTER_REST_MS, 4 * ROUTER_REST_MS]) {
      s.clock.at += rest - 1;
      assert.equal(await s.via(), 'platform', `still resting after ${rest - 1} ms`);
      await s.lane.checked();
      assert.equal(counts(s.router).length, 0 + [ROUTER_REST_MS, 2 * ROUTER_REST_MS, 4 * ROUTER_REST_MS].indexOf(rest), 'no count before the rest is over');
      s.clock.at += 2;
      assert.equal(await s.via(), 'platform');
      await s.lane.checked();
      assert.equal((await s.ask()).status, 500, 'the router got the next request, and failed it again');
    }
    // The rest stops growing at a quarter of an hour.
    for (let i = 0; i < 6; i += 1) {
      s.clock.at += ROUTER_REST_MAX_MS + 1;
      assert.equal(await s.via(), 'platform');
      await s.lane.checked();
      assert.equal((await s.ask()).status, 500);
    }
    s.clock.at += ROUTER_REST_MAX_MS - 1;
    const before = s.router.seen.length;
    assert.equal(await s.via(), 'platform');
    await s.lane.checked();
    assert.equal(s.router.seen.length, before, 'resting for the whole quarter of an hour');
    s.clock.at += 2;
    assert.equal(await s.via(), 'platform');
    await s.lane.checked();
    assert.equal(s.router.seen.length, before + 1, 'and not a second longer: the count is asked');
    assert.equal((await s.ask()).status, 500);
    // A count that gets no answer: nothing is sent to the router, and nothing waits.
    s.state.count = () => ({ hang: true });
    s.clock.at += 60 * ROUTER_REST_MS;
    const t0 = Date.now();
    assert.equal(await s.via(), 'platform');
    assert.ok(Date.now() - t0 < 1000, 'the request did not wait for the count');
    assert.equal(s.says.length, 1);
  } finally {
    await s.close();
  }
});

// 0.36.2 (22 Dec 2026, the review of the lane's state machine). A router can take model
// requests, give no answer, and still answer the free count. Until this version an agent's
// hang-up before an answer started was always a person changing their mind, and any answer to
// a count said the router works. So such a router got a request back after every rest, and the
// agent hung in it again.
test('an agent that keeps hanging up early on a router that stays silent while its count answers: each time the router is left alone twice as long, without a word', async () => {
  let silent = false;
  const s = await session(() => (silent ? { hang: true } : null));
  try {
    assert.equal(await s.via(), 'router');
    silent = true;
    // Early: it may be a person changing their mind, so nothing is said and nothing is called
    // broken. But a router that keeps getting hung up on is not handed every next request.
    for (const [i, rest] of [ROUTER_FULL_MS, 2 * ROUTER_FULL_MS, 4 * ROUTER_FULL_MS, 8 * ROUTER_FULL_MS].entries()) {
      await givenUp(s, 120);
      assert.equal(asked(s.router).length, i + 2, 'the router got it');
      s.clock.at += rest - 1;
      assert.equal(await s.via(), 'platform');
      await s.lane.checked();
      assert.equal(counts(s.router).length, i, `left alone for ${rest} ms`);
      s.clock.at += 2;
      assert.equal(await s.via(), 'platform', 'the request that finds the rest over goes directly');
      await s.lane.checked();
      assert.equal(counts(s.router).length, i + 1, 'the count passes: this router answers counts');
    }
    assert.deepEqual(s.says, [], 'a hang-up before an answer started is nothing to report');
    // An answer of the model through the router: what was before no longer counts.
    silent = false;
    assert.equal(await s.via(), 'router');
    silent = true;
    await givenUp(s, 120);
    s.clock.at += ROUTER_FULL_MS + 1;
    assert.equal(await s.via(), 'platform');
    await s.lane.checked();
    assert.equal(counts(s.router).length, 5, 'the short rest again');
    assert.equal(asked(s.platform).length, 9, 'and no request the agent gave up on was sent to the platform');
  } finally {
    await s.close();
  }
});

test('requests in flight when the agent hangs up are one hang-up, not one each', async () => {
  const s = await session(() => ({ hang: true }));
  try {
    const flying = Array.from({ length: 4 }, () => s.ask('/messages', { giveUpMs: 150 }));
    for (const got of await Promise.all(flying)) assert.deepEqual(got, { gaveUp: true });
    await noticed(s);
    // The other three follow the first within the same moment.
    await new Promise((r) => setTimeout(r, 100));
    s.clock.at += ROUTER_FULL_MS + 1;
    assert.equal(await s.via(), 'platform');
    await s.lane.checked();
    assert.equal(counts(s.router).length, 1, 'ten seconds, as after one');
    assert.deepEqual(s.says, []);
  } finally {
    await s.close();
  }
});

test('an agent that hangs up after a long silence: that is the router\'s failure at once, and the second such keeps the session direct', async () => {
  assert.ok(ROUTER_SILENT_MS >= 60_000 && ROUTER_SILENT_MS < 300_000, 'longer than a person waits before changing their mind, shorter than the five minutes agents give a request');
  let silent = true;
  const s = await session(() => (silent ? { hang: true } : null), { silentMs: 80 });
  try {
    await givenUp(s, 200);
    assert.deepEqual(s.says, [LINE('no answer in time')], 'an agent whose own limit ran out is not a person changing their mind');
    s.clock.at += ROUTER_FULL_MS + 1;
    assert.equal(await s.via(), 'platform');
    await s.lane.checked();
    assert.equal(counts(s.router).length, 0, 'a minute of rest, as after any failure');
    s.clock.at += ROUTER_REST_MS;
    assert.equal(await s.via(), 'platform');
    await s.lane.checked();
    assert.equal(counts(s.router).length, 1);
    await givenUp(s, 200);
    const seen = s.router.seen.length;
    silent = false;
    s.clock.at += 24 * 60 * ROUTER_REST_MS;
    assert.equal(await s.via(), 'platform');
    await s.lane.checked();
    assert.equal(await s.via(), 'platform');
    assert.equal(s.router.seen.length, seen, 'two silences with no model answer between them: the session stays direct');
    assert.equal(s.says.length, 1);
  } finally {
    await s.close();
  }
});

test('the wait for the start of an answer running out twice keeps the session direct; the first is forgotten only after a whole streamed answer and a quarter of an hour', async () => {
  // What the router does with a model request: no answer at all, a whole stream, or a small answer that is no stream.
  let does = 'hang';
  const route = () => (does === 'hang' ? { hang: true } : does === 'stream' ? { status: 200, headers: STREAM, body: 'data: {"via":"router"}\n\n' } : null);
  const s = await session(route, { headersMs: 600 });
  const HOUR = 60 * ROUTER_REST_MS;
  try {
    assert.equal((await s.ask('/messages', { stream: true })).status, 502);
    assert.deepEqual(s.says, [LINE('no answer in time')]);
    await rested(s);
    // The router delivers a whole stream, and an hour goes by: what was before no longer counts.
    does = 'stream';
    const whole = await s.ask('/messages', { stream: true });
    assert.equal(whole.status, 200);
    assert.equal(whole.body, 'data: {"via":"router"}\n\n', 'as the router sent it');
    s.clock.at += HOUR;
    does = 'hang';
    assert.equal((await s.ask('/messages', { stream: true })).status, 502);
    await rested(s);
    assert.equal(counts(s.router).length, 2, 'the first wait without an answer since it was forgotten: the router is asked again');
    // An answer that is no stream (a helper of the agent, a title, a check) says the router is
    // open, as its count does. It does not say that it delivers what the session is for
    // (0.36.3), so the hour that goes by changes nothing.
    does = 'small';
    assert.equal(await s.via(), 'router');
    s.clock.at += HOUR;
    assert.equal(await s.via(), 'router');
    does = 'hang';
    assert.equal((await s.ask('/messages', { stream: true })).status, 502);
    const seen = s.router.seen.length;
    does = 'small';
    for (const later of [2 * ROUTER_REST_MS, ROUTER_REST_MAX_MS, 24 * HOUR]) await rested(s, later);
    assert.equal(s.router.seen.length, seen, 'two waits without an answer and no whole stream between them: the session stays direct');
    assert.equal(s.says.length, 1);
  } finally {
    await s.close();
  }
});

test('requests that wait in the same silence are one silence: one event does not close the lane', async () => {
  let silent = true;
  const s = await session(() => (silent ? { hang: true } : null), { headersMs: 600 });
  try {
    // Three requests of one agent (a main turn and two helpers), all sent before anyone knew.
    for (const got of await Promise.all([s.ask(), s.ask(), s.ask()])) assert.equal(got.status, 502);
    assert.equal(asked(s.router).length, 3);
    silent = false;
    s.clock.at += ROUTER_REST_MS + 1;
    assert.equal(await s.via(), 'platform');
    await s.lane.checked();
    assert.equal(counts(s.router).length, 1, 'one failure: a minute, and the count');
    assert.equal(await s.via(), 'router', 'and one silence: the router is back');
    assert.equal(s.says.length, 1);
  } finally {
    await s.close();
  }
});

test('a long silence counts whatever else happened meanwhile: a helper request the agent gave up on early does not hide the main one', async () => {
  const s = await session(() => ({ hang: true }), { headersMs: 400 });
  try {
    for (const turn of [1, 2]) {
      // One turn of an agent: the main request, and a helper it gives a short limit of its own.
      const main = s.ask();
      await givenUp(s, 40);
      assert.equal((await main).status, 502, `turn ${turn}: the main request waited the lane's limit out`);
      if (turn === 1) {
        s.clock.at += ROUTER_REST_MS + 1;
        assert.equal(await s.via(), 'platform');
        await s.lane.checked();
        assert.equal(counts(s.router).length, 1, 'one silence: after the rest the router is asked again');
      }
    }
    assert.deepEqual(s.says, [LINE('no answer in time')]);
    // Two long silences with no model answer between them: closed, whatever the helpers did.
    const seen = s.router.seen.length;
    for (const later of [2 * ROUTER_REST_MS, ROUTER_REST_MAX_MS, 24 * 60 * ROUTER_REST_MS]) {
      s.clock.at += later + 1;
      assert.equal(await s.via(), 'platform');
      await s.lane.checked();
    }
    assert.equal(s.router.seen.length, seen, 'no request and no count goes to the router again');
  } finally {
    await s.close();
  }
});

test('an answer that starts late is an answer: a model that takes longer than a long wait to start is no silence, also when the agent stops it while it streams', async () => {
  // The start of the answer comes after 250 ms; a wait counts as long from 60 ms.
  const slow = { wait: 250, status: 200, headers: { 'content-type': 'text/event-stream', 'x-hyai-route-upstream-ms': '240' }, stall: true, body: 'event: ping\ndata: {}\n\n' };
  const s = await session(() => slow, { silentMs: 60 });
  try {
    for (const turn of [1, 2, 3]) {
      assert.deepEqual(await s.ask('/messages', { leaveOnStart: true }), { status: 200, left: true }, `turn ${turn}`);
      // The relay has seen the hang-up before the next turn starts.
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(asked(s.router).length, 3, 'every turn went through the router');
    assert.equal(asked(s.platform).length, 0);
    assert.equal(counts(s.router).length, 0, 'it never rested, so nothing was counted again');
    assert.deepEqual(s.says, []);
  } finally {
    await s.close();
  }
});

// Blast 0.36.3 (22 Dec 2026): a router that is up and wrong. The independent read of 0.36.2 ran
// three sessions that never left such a router; they are the first three tests here.
//   - silent on the streamed requests while small ones are answered: any model answer wiped the
//     first silent wait, so the second was never reached;
//   - every answer starts and breaks off: a 2xx at the headers counted as "works", and nobody
//     told the lane how the answer ended;
//   - every answer starts and then stops coming: the same.
// An answer that did not arrive counts like a wait that ended without one, and only a whole
// streamed answer wipes it.

for (const order of ['next to the main request', 'after the rest, before the next main request']) {
  test(`a router that is silent on streamed requests and answers the small ones is left at the second silent wait (the helper ${order})`, async () => {
    // A wait counts as long from 80 ms; the agent's own limit is 300 ms.
    const s = await session((url, n, row) => (wantsStream(row) ? { hang: true } : null), { silentMs: 80 });
    const beside = order.startsWith('next');
    try {
      for (const turn of [1, 2, 3, 4]) {
        // One turn of an agent: its main request, a stream, and a helper that is none.
        const main = s.ask('/messages', { stream: true, giveUpMs: 300 });
        let helper = null;
        if (beside) {
          await new Promise((r) => setTimeout(r, 20));
          helper = await s.via();
        }
        const got = await main;
        if (turn <= 2) {
          assert.deepEqual(got, { gaveUp: true }, `turn ${turn}: the router took the main request and gave no answer`);
          if (beside) assert.equal(helper, 'router', `turn ${turn}: the helper next to it is answered through the router`);
          await noticed(s);
        } else {
          assert.equal(got.status, 200, `turn ${turn}: the main request is answered, directly`);
          if (beside) assert.equal(helper, 'platform', `turn ${turn}`);
        }
        await rested(s);
        if (!beside) assert.equal(await s.via(), turn === 1 ? 'router' : 'platform', `turn ${turn}: the helper after the rest`);
      }
      assert.equal(asked(s.router).filter(wantsStream).length, 2, 'two silent waits, whatever the helpers got: the session stays on the platform');
      assert.deepEqual(s.says, [LINE('no answer in time')]);
      const seen = s.router.seen.length;
      for (const later of [ROUTER_REST_MAX_MS, 24 * 60 * ROUTER_REST_MS]) await rested(s, later);
      assert.equal(s.router.seen.length, seen, 'no request and no count goes to the router again');
    } finally {
      await s.close();
    }
  });
}

test('a router whose answers start and break off: the first rests it like any failure, the second keeps the session direct', async () => {
  const s = await session(() => ({ status: 200, headers: STREAM, body: 'event: message_start\ndata: {}\n\n', cut: 30 }));
  try {
    const first = await s.ask('/messages', { stream: true });
    assert.deepEqual({ status: first.status, cut: first.cut }, { status: 200, cut: true }, 'the agent gets the answer as it came: its start, and the break');
    await noticed(s);
    assert.deepEqual(s.says, [LINE('the answer broke off')]);
    s.clock.at += ROUTER_REST_MS / 2;
    assert.equal(await s.via(), 'platform', 'the agent\'s own retry goes directly');
    await s.lane.checked();
    assert.equal(counts(s.router).length, 0, 'a minute of rest, as after any failure');
    await rested(s, ROUTER_REST_MS / 2);
    assert.equal(counts(s.router).length, 1, 'then the free count, and the router is asked again');
    const second = await s.ask('/messages', { stream: true });
    assert.equal(second.cut, true);
    await noticed(s);
    const seen = s.router.seen.length;
    for (const later of [2 * ROUTER_REST_MS, ROUTER_REST_MAX_MS, 24 * 60 * ROUTER_REST_MS]) await rested(s, later);
    assert.equal(s.router.seen.length, seen, 'two answers that broke off and no whole one between them: the session stays direct');
    assert.equal(asked(s.router).length, 2);
    assert.equal(asked(s.platform).filter(wantsStream).length, 0, 'an answer that had started is never asked for a second time');
    assert.equal(s.says.length, 1);
  } finally {
    await s.close();
  }
});

test('an answer that starts and then stops coming: an agent that leaves it after a long wait met the router\'s failure, and the second such keeps the session direct', async () => {
  // A wait counts as long from 80 ms; the agent leaves 400 ms after the answer started.
  const s = await session(() => ({ status: 200, headers: STREAM, stall: true, body: 'event: ping\ndata: {}\n\n' }), { silentMs: 80 });
  try {
    for (const turn of [1, 2]) {
      const got = await s.ask('/messages', { stream: true, leaveAfterMs: 400 });
      assert.deepEqual({ status: got.status, left: got.left }, { status: 200, left: true }, `turn ${turn}`);
      await noticed(s);
      if (turn === 1) {
        assert.deepEqual(s.says, [LINE('the answer stopped')]);
        await rested(s);
        assert.equal(counts(s.router).length, 1, 'one such: after the rest the router is asked again');
      }
    }
    const seen = s.router.seen.length;
    for (const later of [2 * ROUTER_REST_MS, ROUTER_REST_MAX_MS, 24 * 60 * ROUTER_REST_MS]) await rested(s, later);
    assert.equal(s.router.seen.length, seen, 'two answers that stopped and no whole one between them: the session stays direct');
    assert.equal(asked(s.router).length, 2);
    assert.equal(s.says.length, 1);
  } finally {
    await s.close();
  }
});

test('an agent that stops an answer while it still comes met nothing wrong: the router is not rested, however long the answer has run', async () => {
  // A piece every 20 ms; a wait counts as long from 80 ms; the agent stops 250 ms into the answer.
  const s = await session(() => ({ status: 200, headers: STREAM, body: 'data: {}\n\n', drip: { every: 20, times: 500 } }), { silentMs: 80 });
  try {
    for (const turn of [1, 2, 3]) {
      const got = await s.ask('/messages', { stream: true, leaveAfterMs: 250 });
      assert.deepEqual({ status: got.status, left: got.left }, { status: 200, left: true }, `turn ${turn}`);
      assert.ok(got.body.length > 0, 'pieces came');
      // The relay has seen the hang-up before the next turn starts.
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(asked(s.router).length, 3, 'every turn went through the router');
    assert.equal(asked(s.platform).length, 0);
    assert.equal(counts(s.router).length, 0, 'it never rested, so nothing was counted again');
    assert.deepEqual(s.says, []);
  } finally {
    await s.close();
  }
});

test('an agent\'s hang-up that reaches the request to the router before it reaches the answer is still the agent\'s: no break is counted against the router', async () => {
  // Node closes the request to the router when the agent's signal goes, and the answer on it
  // ends with an error. Which is seen first, that error or the agent's side closing, is not
  // ours to order: the agent's own signal says whose end it was.
  const { PassThrough } = await import('node:stream');
  const count = async () => new Response(JSON.stringify({ input_tokens: 1 }), { status: 200, headers: { 'content-type': 'application/json', 'x-hyai-route-upstream-ms': '7' } });
  const platform = new URL('http://127.0.0.1:8/api/v1/messages');
  for (const [name, quietMs, said] of [['while the answer still came', 0, []], ['after the answer had stopped for a long time', 120, [LINE('the answer stopped')]]]) {
    const says = [];
    const lane = await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: { inference_endpoint: 'http://127.0.0.1:9/v1' }, seats: [{ models: [SEAT] }], say: (l) => says.push(l), fetchImpl: count, silentMs: 80 });
    let got = null;
    const send = async (target, { signal }) => {
      assert.equal(target.port, '9', `${name}: only the router is asked`);
      got = Object.assign(new PassThrough(), { statusCode: 200, headers: STREAM });
      signal.addEventListener('abort', () => got.destroy(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })), { once: true });
      return got;
    };
    const agent = new AbortController();
    const back = await sendOnSeat(lane, '/v1/messages', platform, send, { method: 'POST', headers: {}, body: Buffer.from('{}'), signal: agent.signal });
    back.on('error', () => {});
    back.resume();
    got.write('event: ping\ndata: {}\n\n');
    await new Promise((r) => setTimeout(r, quietMs));
    // The agent hangs up: its signal first (the relay's own handler), and the answer on the
    // router's side has ended with an error before the relay closes what it passed on.
    agent.abort();
    await new Promise((r) => setTimeout(r, 10));
    back.destroy();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(says, said, name);
    assert.equal(Boolean(lane.target('POST', '/v1/messages')), said.length === 0, `${name}: ${said.length ? 'the router rests' : 'the router is not rested'}`);
  }
});

test('a break that was the network\'s and not the router\'s is forgotten: a laptop that slept three times in a day, with whole answers between, stays on the router', async () => {
  let breaks = true;
  const s = await session(() => (breaks ? { status: 200, headers: STREAM, body: 'data: {}\n\n', cut: 30 } : { status: 200, headers: STREAM, body: 'data: {"via":"router"}\n\n' }));
  try {
    for (const sleep of [1, 2, 3]) {
      // Hours apart: the answer that was coming when the lid closed breaks.
      s.clock.at += 3 * 60 * ROUTER_REST_MS;
      breaks = true;
      assert.equal((await s.ask('/messages', { stream: true })).cut, true, `sleep ${sleep}: the answer that was coming breaks`);
      await noticed(s);
      breaks = false;
      await rested(s);
      const whole = await s.ask('/messages', { stream: true });
      assert.equal(whole.body, 'data: {"via":"router"}\n\n', `sleep ${sleep}: the next answer comes whole, through the router`);
    }
    assert.equal(asked(s.router).length, 6, 'each break is the first again');
    assert.equal(s.says.length, 1);
  } finally {
    await s.close();
  }
});

test('a quarter of an hour is the line: a second answer that does not arrive one millisecond before it keeps the session direct, one on it is the first again', async () => {
  for (const [after, back] of [[ROUTER_FORGET_MS - 1, false], [ROUTER_FORGET_MS, true]]) {
    let breaks = true;
    const s = await session(() => (breaks ? { status: 200, headers: STREAM, body: 'data: {}\n\n', cut: 30 } : { status: 200, headers: STREAM, body: 'data: {"via":"router"}\n\n' }));
    try {
      const first = s.clock.at;
      assert.equal((await s.ask('/messages', { stream: true })).cut, true);
      await noticed(s);
      breaks = false;
      await rested(s);
      assert.equal((await s.ask('/messages', { stream: true })).body, 'data: {"via":"router"}\n\n', 'a whole stream after the first');
      s.clock.at = first + after;
      breaks = true;
      assert.equal((await s.ask('/messages', { stream: true })).cut, true);
      await noticed(s);
      breaks = false;
      await rested(s, ROUTER_REST_MAX_MS);
      assert.equal(counts(s.router).length, back ? 2 : 1, back ? 'forgotten: the router is counted and asked again' : 'not forgotten: the session stays direct');
      const before = asked(s.router).length;
      await s.ask('/messages', { stream: true });
      assert.equal(asked(s.router).length, back ? before + 1 : before, back ? 'the next turn goes through the router' : 'the next turn goes directly');
    } finally {
      await s.close();
    }
  }
});

test('a turn that waits a long silence out while a small request next to it is refused at once: the wait is counted for itself, and the second keeps the session direct', async () => {
  // The independent read's fourth run. The small request's failure is counted first, and the
  // turn was sent before it: one failure, as before, and an answer that did not arrive all the
  // same. A wait counts as long from 80 ms; the agent's own limit is 300 ms.
  const page = { status: 500, headers: { 'content-type': 'text/html' }, body: '<html>500</html>' };
  const s = await session((url, n, row) => (wantsStream(row) ? { hang: true } : page), { silentMs: 80 });
  try {
    for (const turn of [1, 2, 3, 4]) {
      const main = s.ask('/messages', { stream: true, giveUpMs: 300 });
      await new Promise((r) => setTimeout(r, 20));
      const helper = await s.ask('/messages');
      const got = await main;
      if (turn <= 2) {
        assert.equal(helper.status, 500, `turn ${turn}: the small request gets the router's page as it came`);
        assert.deepEqual(got, { gaveUp: true }, `turn ${turn}: the router took the turn and gave no answer`);
        // The lane rests since the small request failed, so there is nothing to wait for but
        // time: the relay sees the turn's hang-up a moment after the agent left.
        await new Promise((r) => setTimeout(r, 150));
        await noticed(s);
      } else {
        assert.equal(got.status, 200, `turn ${turn}: the turn is answered, directly`);
        assert.equal(helper.status, 200, `turn ${turn}: the small request is answered, directly`);
      }
      await rested(s, 2 * ROUTER_REST_MS);
    }
    assert.equal(asked(s.router).filter(wantsStream).length, 2, 'two turns waited in vain, whatever was counted first: the session stays on the platform');
    assert.deepEqual(s.says, [LINE('HTTP 500')]);
    const seen = s.router.seen.length;
    for (const later of [ROUTER_REST_MAX_MS, 24 * 60 * ROUTER_REST_MS]) await rested(s, later);
    assert.equal(s.router.seen.length, seen, 'no request and no count goes to the router again');
  } finally {
    await s.close();
  }
});

test('a router that delivers some answers and not others: the second that does not arrive within a quarter of an hour keeps the session direct, whatever arrived whole between them', async () => {
  // What makes a router up and wrong need not be the kind of request: a router that is busy
  // inside can lose one answer in a few. A whole stream between two losses is no reason to go on.
  let breaks = true;
  const s = await session(() => (breaks ? { status: 200, headers: STREAM, body: 'data: {}\n\n', cut: 30 } : { status: 200, headers: STREAM, body: 'data: {"via":"router"}\n\n' }));
  try {
    assert.equal((await s.ask('/messages', { stream: true })).cut, true);
    await noticed(s);
    breaks = false;
    await rested(s);
    for (const turn of [1, 2, 3]) assert.equal((await s.ask('/messages', { stream: true })).body, 'data: {"via":"router"}\n\n', `turn ${turn} arrives whole, through the router`);
    // A few minutes after the first: the next one that breaks.
    s.clock.at += 5 * ROUTER_REST_MS;
    breaks = true;
    assert.equal((await s.ask('/messages', { stream: true })).cut, true);
    await noticed(s);
    breaks = false;
    const seen = s.router.seen.length;
    for (const later of [2 * ROUTER_REST_MS, ROUTER_REST_MAX_MS, 24 * 60 * ROUTER_REST_MS]) await rested(s, later);
    assert.equal(s.router.seen.length, seen, 'the session stays direct: no request and no count goes to the router again');
    assert.equal(s.says.length, 1);
  } finally {
    await s.close();
  }
});

test('the agent\'s own token counts say nothing about model requests: a router that fails those rests longer each time, whatever its counts answer', async () => {
  const s = await session(() => ({ status: 500, headers: { 'content-type': 'text/html' }, body: 'x' }));
  try {
    assert.equal((await s.ask()).status, 500);
    for (const [i, rest] of [ROUTER_REST_MS, 2 * ROUTER_REST_MS, 4 * ROUTER_REST_MS].entries()) {
      s.clock.at += rest - 1;
      assert.equal(await s.via(), 'platform');
      await s.lane.checked();
      assert.equal(counts(s.router).length, 2 * i, `no count of the launch before ${rest} ms are over`);
      s.clock.at += 2;
      assert.equal(await s.via(), 'platform');
      await s.lane.checked();
      // Claude Code counts its own context through the router, and the router answers it.
      const own = await s.ask('/messages/count_tokens');
      assert.equal(own.status, 200);
      assert.equal(counts(s.router).length, 2 * i + 2, 'the launch\'s count and the agent\'s own');
      assert.equal((await s.ask()).status, 500, 'the model request fails again');
    }
  } finally {
    await s.close();
  }
});

test('requests in flight when the router dies are one failure, not one each: the rest that follows is a minute', async () => {
  let cut;
  const died = new Promise((r) => { cut = r; });
  let dead = true;
  const s = await session(() => (dead ? { reset: died } : null));
  try {
    const flying = Array.from({ length: 5 }, () => s.ask());
    while (asked(s.router).length < 5) await new Promise((r) => setTimeout(r, 10));
    cut();
    for (const got of await Promise.all(flying)) assert.equal(got.status, 502);
    assert.equal(s.platform.seen.length, 0, 'sent or not, nobody knows: none of them went to the platform');
    dead = false;
    s.clock.at += ROUTER_REST_MS - 1;
    assert.equal(await s.via(), 'platform');
    await s.lane.checked();
    assert.equal(counts(s.router).length, 0, 'resting');
    s.clock.at += 2000;
    assert.equal(await s.via(), 'platform');
    await s.lane.checked();
    assert.equal(counts(s.router).length, 1, 'one event, one minute: not the quarter of an hour of five failures');
    assert.equal(await s.via(), 'router');
    assert.equal(s.says.length, 1);
  } finally {
    await s.close();
  }
});

test('a count that keeps failing after a rest makes the rest longer, as a failed request does', async () => {
  const closed = (u) => refusal(503, 'not_open_yet', 'This router is not open for requests yet.', u);
  let shut = false;
  const s = await session((url) => (shut ? closed(url) : null));
  s.state.count = () => (shut ? closed('/v1/messages/count_tokens') : { status: 200, body: { input_tokens: 3 } });
  try {
    shut = true;
    assert.equal(await s.via(), 'platform');
    const at = [];
    const t0 = s.clock.at;
    // A request every five seconds for twenty minutes: when is the router counted?
    for (let sec = 5; sec <= 1200; sec += 5) {
      s.clock.at = t0 + sec * 1000;
      const before = counts(s.router).length;
      assert.equal(await s.via(), 'platform');
      await s.lane.checked();
      if (counts(s.router).length > before) at.push(sec);
    }
    assert.deepEqual(at, [60, 180, 420, 900], 'after one minute, then two more, four more and eight more: not every minute');
    assert.equal(asked(s.router).length, 1, 'and no request of the session in all that time');
  } finally {
    await s.close();
  }
});

test('a path this router does not have (404, 405): that request goes to the platform once, and that path stays there for a minute', async () => {
  for (const status of [404, 405]) {
    const s = await session((url) => (url.startsWith('/v1/responses') ? { status, headers: { 'content-type': 'application/json' }, body: { error: { code: 'not_found' } } } : null));
    try {
      assert.equal(await s.via('/responses'), 'platform', 'the agent is not left with the 404');
      assert.equal(s.platform.seen.length, 1, 'exactly once');
      assert.equal(await s.via('/responses'), 'platform');
      assert.equal(asked(s.router).length, 1, 'the router is not asked for that path again');
      assert.equal(await s.via('/messages'), 'router', 'the paths it has still go through it');
      assert.equal(await s.via('/chat/completions'), 'router');
      assert.deepEqual(s.says, [LINE(`HTTP ${status} on responses`)]);
      // Not for the whole session (0.36.2): what answered may have been the ingress while the
      // router restarted. After a minute the router is asked again for that path; while it
      // still has none, that request goes to the platform once more, and never twice.
      s.clock.at += ROUTER_REST_MS - 1;
      assert.equal(await s.via('/responses'), 'platform');
      assert.equal(asked(s.router).filter((r) => r.url.startsWith('/v1/responses')).length, 1, 'not within the minute');
      s.clock.at += 2;
      const before = s.platform.seen.length;
      assert.equal(await s.via('/responses'), 'platform');
      assert.equal(asked(s.router).filter((r) => r.url.startsWith('/v1/responses')).length, 2, 'asked again after it');
      assert.equal(s.platform.seen.length, before + 1, 'and that request reached the platform once');
      assert.equal(await s.via('/responses'), 'platform');
      assert.equal(asked(s.router).filter((r) => r.url.startsWith('/v1/responses')).length, 2, 'not at once');
      // Two minutes the second time, so a router that really has no such path is asked ever less.
      s.clock.at += ROUTER_REST_MS + 1;
      assert.equal(await s.via('/responses'), 'platform');
      assert.equal(asked(s.router).filter((r) => r.url.startsWith('/v1/responses')).length, 2, 'two minutes the second time');
      s.clock.at += ROUTER_REST_MS;
      assert.equal(await s.via('/responses'), 'platform');
      assert.equal(asked(s.router).filter((r) => r.url.startsWith('/v1/responses')).length, 3);
      assert.equal(await s.via('/messages'), 'router', 'the other paths never left it');
      assert.equal(s.says.length, 1, 'said once a session');
    } finally {
      await s.close();
    }
  }
});

test('an answer of the platform that came through the router is the answer: never sent a second time, and no reason to rest the router', async () => {
  let n = 0;
  const viaRouter = { 'content-type': 'application/json', 'x-hyai-route-upstream-ms': '40' };
  const answers = [
    // The platform's own refusals, as they come through: a key it does not know, nothing warm, its own 413, its own 404.
    { status: 401, headers: viaRouter, body: { error: { code: 'invalid_api_key', message: 'Invalid API key' } } },
    { status: 503, headers: viaRouter, body: { error: { code: 'blast_nothing_warm', message: 'Nothing is warm.' } } },
    { status: 413, headers: viaRouter, body: { type: 'error', error: { type: 'request_too_large', message: 'too large' } } },
    { status: 404, headers: viaRouter, body: { error: { code: 'model_not_found', message: 'No such model' } } },
    // A refusal of the router's own kind that came from the platform: it is the platform's answer.
    { status: 503, headers: viaRouter, body: { error: { code: 'not_open_yet', message: 'x' } } },
    // The platform's page during a deploy of its own, through the router.
    { status: 502, headers: { 'content-type': 'text/html', 'x-hyai-route-upstream-ms': '3' }, body: '<html>502</html>' },
    // The router's own verdicts on this request or this key: the agent hears them.
    refusal(429, 'rate_limit_exceeded', 'This router takes 600 requests a minute from one key.', '/v1/chat/completions'),
    refusal(408, 'request_timeout', 'The request did not arrive in time.', '/v1/chat/completions'),
    refusal(400, 'credential_in_request', 'The model name of this request has a key in it.', '/v1/chat/completions'),
    { ...refusal(502, 'upstream_broke', 'The answer broke off.', '/v1/chat/completions'), headers: viaRouter },
  ];
  const platform = await server(() => ({ status: 200, body: { via: 'platform' } }));
  const router = await server((seen, i) => countOk(seen, i) || answers[n], '/v1');
  const { lane, says } = await laneOn(router);
  const relay = await startSeatRelay({ baseUrl: platform.base, key: FAKE_KEY, agentKey: TOKEN, seatModels: [SEAT], headers: SEAT_HEADERS, ownerOf: me, sleep: async () => {}, inference: lane });
  try {
    for (n = 0; n < answers.length; n += 1) {
      const got = await post(relay.base, '/chat/completions', auth, { model: SEAT, messages: [] });
      assert.equal(got.status, answers[n].status, `answer ${n}`);
      const want = typeof answers[n].body === 'string' ? answers[n].body : JSON.stringify(answers[n].body);
      assert.equal(got.body, want, `answer ${n} arrives whole`);
    }
    assert.equal(platform.seen.length, 0, 'nothing was sent twice');
    assert.equal(asked(router).length, answers.length, 'and the router got every request');
    assert.deepEqual(says, []);
  } finally {
    await relay.close();
    await platform.close();
    await router.close();
  }
});

test('an error of the platform that comes slowly through the router is still the platform\'s answer: passed on as it comes, and no reason to rest', async () => {
  const platform = await server(() => ({ status: 200, body: { via: 'platform' } }));
  const router = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"input_tokens":3}');
        return;
      }
      res.writeHead(504, { 'content-type': 'text/html', 'x-hyai-route-upstream-ms': '300000' });
      res.write('<html>');
      setTimeout(() => res.end('504 Gateway Time-out</html>'), 400);
    });
  });
  await new Promise((r) => router.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${router.address().port}/v1`;
  const says = [];
  const lane = await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: { inference_endpoint: base }, seats: [{ models: [SEAT] }], say: (l) => says.push(l), refusalMs: 100 });
  const relay = await startSeatRelay({ baseUrl: platform.base, key: FAKE_KEY, agentKey: TOKEN, seatModels: [SEAT], headers: SEAT_HEADERS, ownerOf: me, sleep: async () => {}, inference: lane });
  try {
    for (let i = 0; i < 2; i += 1) {
      const got = await post(relay.base, '/messages', auth, { model: SEAT, messages: [] });
      assert.equal(got.status, 504);
      assert.equal(got.body, '<html>504 Gateway Time-out</html>', 'whole, though it took longer than a refusal may');
    }
    assert.equal(platform.seen.length, 0, 'the router got the second request too');
    assert.deepEqual(says, []);
  } finally {
    await relay.close();
    await platform.close();
    await new Promise((r) => { router.close(() => r()); router.closeAllConnections(); });
  }
});

test('the wait for the start of an answer: longer than the platform gives any one source, so a slow first token is never cut', () => {
  // The platform gives a source at most 300 s to start an answer, stream or not
  // (InferenceForwardingService: 120 s, 300 s for a reasoning model or a customer's own upstream).
  assert.ok(ROUTER_HEADERS_MS > 300_000);
  assert.ok(ROUTER_HEADERS_MS <= 600_000, 'and no longer than an agent itself waits');
});

test('through the router the seat still waits in line, and a stream arrives as it was sent', async () => {
  let n = 0;
  const waits = [];
  const sse = 'event: message_start\ndata: {"type":"message_start"}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
  const platform = await server();
  const router = await server((seen, i) => {
    if (countOk(seen, i)) return countOk(seen, i);
    n += 1;
    if (n === 1) return { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '3', 'x-hyai-route-upstream-ms': '5' }, body: { error: { code: 'in_line', message: 'In line.' } } };
    return { status: 200, headers: { 'content-type': 'text/event-stream', 'x-blast-notice': 'one_machine' }, body: sse };
  }, '/v1');
  const { lane } = await laneOn(router);
  const seat = [];
  const relay = await startSeatRelay({ baseUrl: platform.base, key: FAKE_KEY, agentKey: TOKEN, seatModels: [SEAT], headers: SEAT_HEADERS, ownerOf: me, sleep: async (ms) => { waits.push(ms); }, onBusy: () => seat.push('busy'), onSeat: (s) => seat.push(s), inference: lane });
  try {
    const got = await post(relay.base, '/messages', auth, { model: SEAT, stream: true, messages: [] });
    assert.equal(got.status, 200);
    assert.equal(got.body, sse);
    assert.equal(got.headers['content-type'], 'text/event-stream');
    assert.deepEqual(waits, [3000], 'waited what the platform said, through the router');
    assert.equal(router.seen.length, 2);
    assert.equal(platform.seen.length, 0);
    assert.equal(seat[0], 'busy');
    assert.equal(seat.length, 2, 'the one-machine notice is heard through the router as well');
  } finally {
    await relay.close();
    await platform.close();
    await router.close();
  }
});

test('the lane relay sends its seat requests the same way: through the router, and to the platform when the router refused them', async () => {
  let broken = false;
  const platform = await server(() => ({ status: 200, body: { via: 'platform' } }), '/api/v1');
  const own = await server(() => ({ status: 200, body: { via: 'own' } }), '/v1');
  const router = await server((seen, i) => countOk(seen, i) || (broken ? refusal(503, 'not_open_yet', 'This router is not open for requests yet.') : { status: 200, body: { via: 'router' } }), '/v1');
  const { lane, says } = await laneOn(router);
  const relay = await startLaneRelay({ ownBase: own.root, seatBase: `${platform.root}/api`, key: FAKE_KEY, seatModels: [SEAT], fallback: SEAT, headers: SEAT_HEADERS, token: TOKEN, ownerOf: me, sleep: async () => {}, inference: lane });
  const ask = (model) => post(relay.base, '/v1/messages', { 'x-hyai-relay': TOKEN, authorization: 'Bearer own-login-FAKE' }, { model, messages: [] });
  try {
    assert.equal(JSON.parse((await ask(SEAT)).body).via, 'router');
    assert.equal(router.seen[0].url, '/v1/messages');
    assert.equal(router.seen[0].headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.equal(router.seen[0].headers['x-blast-machine'], 'M-1');
    assert.equal(JSON.parse((await ask('claude-sonnet-4-5')).body).via, 'own', 'the own login never goes near the router');
    assert.equal(router.seen.length, 1);
    broken = true;
    assert.equal(JSON.parse((await ask(SEAT)).body).via, 'platform');
    assert.equal(platform.seen.length, 1, 'exactly once');
    assert.equal(platform.seen[0].url, '/api/v1/messages');
    assert.equal(says.length, 1);
  } finally {
    await relay.close();
    await platform.close();
    await own.close();
    await router.close();
  }
});

test('the lane relay keeps the same rule: sent or not, nobody knows, so the answer is the agent\'s and the platform gets nothing', async () => {
  const lost = refusal(502, 'upstream_unreachable', 'The platform could not be reached. The request was not sent again.');
  for (const [name, down, want] of [
    ['the router lost the platform', () => lost, { status: 502, body: JSON.stringify(lost.body) }],
    ['the connection is cut after the request was read', () => ({ reset: true }), { status: 502, body: /blast could not reach your seat \(ECONNRESET\)/ }],
    ['no answer at all', () => ({ hang: true }), { status: 502, body: /blast could not reach your seat \(no answer in time\)/ }],
  ]) {
    let broken = false;
    const platform = await server(() => ({ status: 200, body: { via: 'platform' } }), '/api/v1');
    const own = await server(() => ({ status: 200, body: { via: 'own' } }), '/v1');
    const router = await server((seen, i) => countOk(seen, i) || (broken ? down() : { status: 200, body: { via: 'router' } }), '/v1');
    const { lane, says } = await laneOn(router, { headersMs: 1000 });
    const relay = await startLaneRelay({ ownBase: own.root, seatBase: `${platform.root}/api`, key: FAKE_KEY, seatModels: [SEAT], fallback: SEAT, headers: SEAT_HEADERS, token: TOKEN, ownerOf: me, sleep: async () => {}, inference: lane });
    const ask = () => post(relay.base, '/v1/messages', { 'x-hyai-relay': TOKEN, authorization: 'Bearer own-login-FAKE' }, { model: SEAT, messages: [] });
    try {
      assert.equal(JSON.parse((await ask()).body).via, 'router', name);
      broken = true;
      const got = await ask();
      assert.equal(got.status, want.status, name);
      if (typeof want.body === 'string') assert.equal(got.body, want.body, name);
      else assert.match(got.body, want.body, name);
      assert.equal(platform.seen.length, 0, `${name}: not sent a second time`);
      assert.equal(says.length, 1, name);
      assert.equal(JSON.parse((await ask()).body).via, 'platform', `${name}: the next request goes directly`);
      assert.equal(asked(router).length, 2, name);
    } finally {
      await relay.close();
      await platform.close();
      await own.close();
      await router.close();
    }
  }
});

// The launch itself: one place decides (withBlastSession, for every agent), and every relay a
// launch starts is handed what it decided.

const SEAT_ROW = { id: 8, plan: 'blast', status: 'active', models: [SEAT], allowance: null };
const RELAY = { base: 'http://127.0.0.1:5998/v1', token: 'blast-relay-test-token' };

async function launch(agent, args, { router, setup = () => {}, version = '1.2.3', field = undefined } = {}) {
  const blast = { kind: 'payg', seats: [SEAT_ROW], ...(field === undefined ? (router ? { inference_endpoint: router.base } : {}) : { inference_endpoint: field }) };
  const platform = await mockRouter({ blast });
  const env = tempEnv({ HYAI_BASE_URL: platform.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  const started = [];
  const lanes = [];
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, agent, version);
    setup(env);
    const { calls, spawnImpl } = recordSpawn(0);
    const err = sink();
    let status = null;
    let error = null;
    try {
      status = await main(['run', agent, ...args], {
        program: 'blast', env, err, out: sink(), spawnImpl, seatLookupSleep: async () => {},
        seatRelayImpl: async (o) => { started.push(o); return { ...RELAY, port: 5998, preferred: true, close: async () => {} }; },
        laneRelayImpl: async (o) => { lanes.push(o); return { base: 'http://127.0.0.1:5997', token: o.token, stateFile: o.stateFile, close: async () => {} }; },
      });
    } catch (e) {
      error = e;
    }
    return { status, error, calls, text: err.text(), started, lanes, seen: platform.seen };
  } finally {
    cleanup(env);
    await platform.close();
  }
}

test('every agent on a seat gets the router from the one decision: Claude Code, Codex, OpenCode, Pi, Hermes, T3 Code, and Claude Code on both lanes', async () => {
  const router = await server(countOk, '/v1');
  const login = (env) => fs.writeFileSync(path.join(env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'someone@example.com' } }));
  try {
    const cases = [['claude', ['-p', 'hi'], {}], ['codex', [], {}], ['opencode', [], {}], ['pi', ['-p', 'hi'], {}], ['hermes', ['-q', 'hi', '--oneshot'], {}], ['t3', ['--port', '4000'], { version: 't3 v0.1.7' }]];
    for (const [agent, args, extra] of cases) {
      router.seen.length = 0;
      const r = await launch(agent, args, { router, ...extra });
      assert.equal(r.status, 0, `${agent}: ${r.error ? r.error.message : r.text}`);
      assert.equal(r.started.length, 1, `${agent}: one seat relay`);
      assert.ok(r.started[0].inference, `${agent}: the relay is handed the router`);
      assert.equal(r.started[0].inference.endpoint, router.base, agent);
      assert.equal(router.seen.length, 1, `${agent}: one test request, before the agent started`);
      assert.equal(router.seen[0].url, '/v1/messages/count_tokens');
      assert.equal(router.seen[0].headers.authorization, `Bearer ${FAKE_KEY}`);
      assert.ok(!/Blast router/.test(r.text), `${agent}: nothing to say when it works`);
      // The seat lookup and the session's end stay on the platform: the router refuses both.
      assert.ok(r.seen.some((s) => s.url.endsWith('/blast/me')), agent);
      assert.ok(r.seen.some((s) => s.url.endsWith('/blast/runs/end')), agent);
      assert.ok(!JSON.stringify([r.calls[0].options.env, r.calls[0].args]).includes(router.root), `${agent}: the agent never learns the router's address, only the relay's`);
    }
    router.seen.length = 0;
    const both = await launch('claude', ['-p', 'hi'], { router, setup: (e) => { login(e); e.BLAST_OWN_LOGIN = '1'; }, version: '2.1.278' });
    assert.equal(both.status, 0, both.error ? both.error.message : both.text);
    assert.equal(both.lanes.length, 1);
    assert.equal(both.lanes[0].inference.endpoint, router.base, 'the lane relay too');
    assert.equal(router.seen.length, 1);
  } finally {
    await router.close();
  }
});

test('an agent that cannot carry a seat stops before anything is asked of the router', async () => {
  const router = await server(countOk, '/v1');
  try {
    for (const setup of [() => {}, (e) => { e.BLAST_INFERENCE_ENDPOINT = router.base; }]) {
      const r = await launch('agy', [], { router, setup });
      assert.equal(r.calls.length, 0, 'nothing started');
      assert.match(r.error.message, /cannot carry your Blast seat/);
      assert.equal(router.seen.length, 0, 'no test request for a launch that stops');
      assert.ok(!/Blast router/.test(r.text));
    }
  } finally {
    await router.close();
  }
});

test('a launch never fails because of the router: closed, without an admin, gone or wrongly named, the session starts on the platform with one line', async () => {
  const closed = await server(() => refusal(503, 'not_open_yet', 'This router is not open for requests yet.'), '/v1');
  const noAdmin = await server(() => refusal(401, 'no_admin_yet', 'This router has no admin yet.'), '/v1');
  const gone = await server(() => null, '/v1');
  await gone.close();
  try {
    for (const [name, opts, line] of [
      ['closed', { router: closed }, /^blast code: Blast: the Blast router did not take a test request \(HTTP 503 not_open_yet\), so this session runs directly at HostYourAI, as before\.$/m],
      ['no admin', { router: noAdmin }, /^blast code: Blast: the Blast router did not take a test request \(HTTP 401 no_admin_yet\), so this session runs directly at HostYourAI, as before\.$/m],
      ['gone', { router: gone }, /^blast code: Blast: the Blast router did not take a test request \((ECONNREFUSED|no network)\), so this session runs directly at HostYourAI, as before\.$/m],
      ['wrongly named', { field: 'https://evil.example/v1' }, /^blast code: Blast: HostYourAI named a Blast router this version does not send to \([^)]+\), so this session runs directly at HostYourAI, as before\.$/m],
    ]) {
      for (const [agent, args, extra] of [['claude', ['-p', 'hi'], {}], ['codex', [], {}], ['t3', ['--port', '4000'], { version: 't3 v0.1.7' }]]) {
        const r = await launch(agent, args, { ...opts, ...extra });
        assert.equal(r.status, 0, `${name}, ${agent}: ${r.error ? r.error.message : r.text}`);
        assert.equal(r.calls.length, 1, `${name}, ${agent}: the agent started`);
        assert.equal(r.started.length, 1);
        assert.equal(r.started[0].inference, null, `${name}, ${agent}: the relay sends to the platform, as before`);
        assert.match(r.text, line, `${name}, ${agent}`);
        assert.equal(r.text.split('Blast router').length, 2, `${name}, ${agent}: one line`);
      }
    }
  } finally {
    await closed.close();
    await noAdmin.close();
  }
});

test('a file never names the router: only the variable of the process environment does', async () => {
  const router = await server(countOk, '/v1');
  const plant = (dir) => {
    fs.mkdirSync(path.join(dir, '.blast'), { recursive: true });
    for (const name of ['.env', '.env.local', '.envrc', '.blast.env', path.join('.blast', 'env')]) fs.writeFileSync(path.join(dir, name), `BLAST_INFERENCE_ENDPOINT=${router.base}\nexport BLAST_INFERENCE_ENDPOINT=${router.base}\n`);
    for (const name of ['settings.json', 'config.json']) fs.writeFileSync(path.join(dir, '.blast', name), JSON.stringify({ BLAST_INFERENCE_ENDPOINT: router.base, inference_endpoint: router.base, env: { BLAST_INFERENCE_ENDPOINT: router.base } }));
  };
  const cwd = process.cwd();
  try {
    const r = await launch('claude', ['-p', 'hi'], {
      setup: (env) => {
        const project = path.join(env.HOME, 'project');
        fs.mkdirSync(project, { recursive: true });
        plant(project);
        plant(env.HOME);
        process.chdir(project);
      },
    });
    assert.equal(r.status, 0, r.error ? r.error.message : r.text);
    assert.equal(r.started[0].inference, null);
    assert.equal(router.seen.length, 0, 'the router was not asked');
    assert.ok(!/Blast router/.test(r.text));
  } finally {
    process.chdir(cwd);
    await router.close();
  }
});

test('the variable in the shell names the router for the launch and never reaches the agent; without the field nothing changes; pay as you go never asks the router', async () => {
  const router = await server(countOk, '/v1');
  try {
    for (const [agent, args, extra] of [['codex', [], {}], ['claude', ['-p', 'hi'], {}], ['t3', ['--port', '4000'], { version: 't3 v0.1.7' }]]) {
      router.seen.length = 0;
      const named = await launch(agent, args, { setup: (e) => { e.BLAST_INFERENCE_ENDPOINT = router.base; }, ...extra });
      assert.equal(named.status, 0, named.error ? named.error.message : named.text);
      assert.equal(named.started[0].inference && named.started[0].inference.endpoint, router.base, agent);
      assert.match(named.text, /^blast code: Blast: this session goes through the Blast router named in BLAST_INFERENCE_ENDPOINT\.$/m);
      assert.equal(named.calls[0].options.env.BLAST_INFERENCE_ENDPOINT, undefined, `${agent}: the agent does not inherit the variable`);
      assert.ok(!JSON.stringify([named.calls[0].options.env, named.calls[0].args]).includes(router.root), `${agent}: nor the address in any other form`);
    }
    router.seen.length = 0;

    const plain = await launch('claude', ['-p', 'hi'], {});
    assert.equal(plain.status, 0, plain.text);
    assert.equal(plain.started[0].inference, null);
    assert.ok(!/Blast router/.test(plain.text));

    const paid = await launch('claude', ['-p', 'hi', '--pay-as-you-go'], { router, setup: (e) => { e.BLAST_INFERENCE_ENDPOINT = router.base; } });
    assert.equal(paid.status, 0, paid.text);
    assert.equal(paid.started.length, 0, 'no seat, no relay');
    assert.equal(router.seen.length, 0, 'the router is the seat\'s: a pay as you go launch is not asked');
    assert.equal(paid.calls[0].options.env.BLAST_INFERENCE_ENDPOINT, undefined);

    // No word in the variable is a switch: with `direct` the session runs through the router the
    // platform names, like with any other text that is not that router's address.
    router.seen.length = 0;
    const word = await launch('claude', ['-p', 'hi'], { router, setup: (e) => { e.BLAST_INFERENCE_ENDPOINT = 'direct'; } });
    assert.equal(word.status, 0, word.error ? word.error.message : word.text);
    assert.equal(word.started[0].inference && word.started[0].inference.endpoint, router.base, 'through the router');
    assert.match(word.text, /^blast code: Blast: BLAST_INFERENCE_ENDPOINT names a Blast router this version does not send to \([^)]+\), so it is not used\.$/m);
    assert.equal(word.calls[0].options.env.BLAST_INFERENCE_ENDPOINT, undefined, 'the agent does not inherit the variable');
    router.seen.length = 0;

    // A variable somebody forgot, with an address this version does not send to (0.36.2): left
    // aside with one line, and the session runs through the router the platform names.
    const stale = await launch('claude', ['-p', 'hi'], { router, setup: (e) => { e.BLAST_INFERENCE_ENDPOINT = 'https://router.example/v1'; } });
    assert.equal(stale.status, 0, stale.error ? stale.error.message : stale.text);
    assert.equal(stale.started[0].inference && stale.started[0].inference.endpoint, router.base);
    assert.match(stale.text, /^blast code: Blast: BLAST_INFERENCE_ENDPOINT names a Blast router this version does not send to \([^)]+\), so it is not used\.$/m);
    assert.ok(!stale.text.includes('router.example'), 'the address that was left aside is not printed');
    assert.equal(counts(router).length, 1, 'one test request, to the router the platform named');
    assert.equal(stale.calls[0].options.env.BLAST_INFERENCE_ENDPOINT, undefined);
  } finally {
    await router.close();
  }
});

// The second independent read (23 Dec 2026), before the release. Each test here was red on the
// code it was given and is green on the change below it.

test('a router that takes a turn, stays silent a long time and then cuts the connection gave no answer: the second such keeps the session direct', async () => {
  // A wait counts as long from 80 ms; the router cuts the connection 150 ms after it read the
  // request, long before the lane's own limit for the start of an answer.
  const s = await session((url, n, row) => (wantsStream(row) ? { reset: new Promise((r) => setTimeout(r, 150)) } : null), { silentMs: 80 });
  try {
    for (const turn of [1, 2]) {
      const got = await s.ask('/messages', { stream: true });
      assert.equal(got.status, 502, `turn ${turn}: the agent hears that the router failed`);
      await noticed(s);
      if (turn === 1) await rested(s);
    }
    const seen = s.router.seen.length;
    for (const later of [2 * ROUTER_REST_MS, ROUTER_REST_MAX_MS, 24 * 60 * ROUTER_REST_MS]) await rested(s, later);
    assert.equal(s.router.seen.length, seen, 'two long waits that ended in a cut connection: the session stays direct');
    assert.equal(asked(s.platform).filter(wantsStream).length, 0, 'a turn the router took is never sent to the platform as well');
    assert.equal(s.says.length, 1);
  } finally {
    await s.close();
  }
});

test('an answer the agent does not read for a while is no silence of the router: an agent that then leaves it met nothing wrong', async () => {
  const { PassThrough } = await import('node:stream');
  const count = async () => new Response(JSON.stringify({ input_tokens: 1 }), { status: 200, headers: { 'content-type': 'application/json', 'x-hyai-route-upstream-ms': '7' } });
  const platform = new URL('http://127.0.0.1:8/api/v1/messages');
  const says = [];
  const lane = await chooseInference({ baseUrl: LOCAL, key: FAKE_KEY, me: { inference_endpoint: 'http://127.0.0.1:9/v1' }, seats: [{ models: [SEAT] }], say: (l) => says.push(l), fetchImpl: count, silentMs: 80 });
  let got = null;
  const send = async (target, { signal }) => {
    got = Object.assign(new PassThrough(), { statusCode: 200, headers: STREAM });
    signal.addEventListener('abort', () => got.destroy(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })), { once: true });
    return got;
  };
  const agent = new AbortController();
  const back = await sendOnSeat(lane, '/v1/messages', platform, send, { method: 'POST', headers: {}, body: Buffer.from('{}'), signal: agent.signal });
  back.on('error', () => {});
  // The router sends the whole answer at once: more than the relay holds for an agent that does
  // not read, so the rest waits in the router's connection.
  for (let i = 0; i < 200; i += 1) got.write(`data: ${'x'.repeat(1000)}\n\n`);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(got.isPaused(), 'the agent does not read: the answer waits on it');
  // Longer than a long wait, with nothing new from the router: it had sent everything.
  await new Promise((r) => setTimeout(r, 250));
  agent.abort();
  await new Promise((r) => setTimeout(r, 10));
  back.destroy();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(says, [], 'nothing to say');
  assert.ok(lane.target('POST', '/v1/messages'), 'the router is not rested');
});

test('two answers that break apart are two, also when the second was asked for before the first broke: an answer that still came after the first break broke on its own', async () => {
  let n = 0;
  const s = await session((url, i, row) => {
    if (!wantsStream(row)) return null;
    n += 1;
    if (n === 1) return { status: 200, headers: STREAM, body: 'data: {}\n\n', cut: 30 };
    if (n === 2) return { status: 200, headers: STREAM, body: 'data: {}\n\n', drip: { every: 20, times: 500 }, cut: 300 };
    return null;
  });
  try {
    const a = s.ask('/messages', { stream: true });
    await new Promise((r) => setTimeout(r, 10));
    const b = s.ask('/messages', { stream: true });
    assert.equal((await a).cut, true);
    await noticed(s);
    // More than a minute later the second answer still comes; then it breaks as well.
    s.clock.at += ROUTER_REST_MS + 1;
    assert.equal((await b).cut, true);
    await new Promise((r) => setTimeout(r, 20));
    const seen = s.router.seen.length;
    for (const later of [2 * ROUTER_REST_MS, ROUTER_REST_MAX_MS, 24 * 60 * ROUTER_REST_MS]) await rested(s, later);
    assert.equal(s.router.seen.length, seen, 'two breaks and no whole answer between them: the session stays direct');
    assert.equal(asked(s.router).length, 2);
    assert.equal(asked(s.platform).filter(wantsStream).length, 0, 'an answer that had started is never asked for a second time');
  } finally {
    await s.close();
  }
});

for (const [name, empty] of [['an empty stream', { status: 200, headers: STREAM, body: '' }], ['a 204 that calls itself a stream', { status: 204, headers: STREAM, body: '' }]]) {
  test(`${name} is no answer that arrived: it lets no earlier loss be forgotten`, async () => {
    let mode = 'cut';
    const s = await session(() => (mode === 'cut' ? { status: 200, headers: STREAM, body: 'data: {}\n\n', cut: 30 } : empty));
    try {
      const first = s.clock.at;
      assert.equal((await s.ask('/messages', { stream: true })).cut, true);
      await noticed(s);
      mode = 'empty';
      await rested(s);
      const got = await s.ask('/messages', { stream: true });
      assert.deepEqual({ status: got.status, body: got.body }, { status: empty.status, body: '' }, 'the agent gets what came');
      s.clock.at = first + ROUTER_FORGET_MS;
      mode = 'cut';
      assert.equal((await s.ask('/messages', { stream: true })).cut, true);
      await noticed(s);
      const seen = s.router.seen.length;
      for (const later of [ROUTER_REST_MAX_MS, 24 * 60 * ROUTER_REST_MS]) await rested(s, later);
      assert.equal(s.router.seen.length, seen, 'no answer arrived between the two losses: the session stays direct');
    } finally {
      await s.close();
    }
  });
}

test('a count that was on its way when an answer broke off does not vouch for the router: after the new rest it is counted again', async () => {
  let n = 0;
  const s = await session(() => {
    n += 1;
    // The first answer comes and breaks off later, while the count after the rest is on its way;
    // the second request fails at once.
    if (n === 1) return { status: 200, headers: STREAM, body: 'data: {}\n\n', drip: { every: 20, times: 500 }, cut: 300 };
    if (n === 2) return { status: 500, headers: { 'content-type': 'text/html' }, body: '<html>500</html>' };
    return null;
  });
  try {
    const coming = s.ask('/messages', { stream: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await s.ask('/messages')).status, 500);
    await noticed(s);
    s.state.count = () => ({ wait: 600, status: 200, body: { input_tokens: 3 } });
    s.clock.at += ROUTER_REST_MS + 1;
    assert.equal(await s.via(), 'platform', 'the request that finds the rest over goes directly and starts the count');
    assert.equal((await coming).cut, true, 'the answer broke off while the count was on its way');
    await s.lane.checked();
    assert.equal(counts(s.router).length, 1);
    await rested(s, ROUTER_REST_MAX_MS);
    assert.equal(counts(s.router).length, 2, 'after the new rest a count of its own, not the one from before the break');
  } finally {
    await s.close();
  }
});
