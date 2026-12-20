import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { SEAT_LIMITS, forwardOnSeat, modelProblem, retryAfterMs, startSeatRelay, traceContext } from '../src/seat-relay.js';
import { SEAT_CONFLICT, SEAT_ONE_MACHINE, seatSignals } from '../src/seat-signals.js';
import { BUSY_LINE, busyNotice } from '../src/busy.js';
import { FAKE_KEY } from './helpers.js';

// Blast 0.33.0 made safe for the production flag (18 Dec 2026). The daily harness certification
// ran the real Claude Code and Codex through blast and found that on a seat nothing stood between
// the agent and the router: requests for another model went out, Claude Code sent no traceparent,
// Codex gave up on the first in_line 429, and Claude Code retried a 409 until its own timeout.
// On a seat every model request now goes through this relay on 127.0.0.1: it holds the key and
// the seat's headers, sends only the seat's models, adds a traceparent, waits in line itself and
// turns a 409 that does not resolve into one stop.

const SEAT = 'deepseek-ai/DeepSeek-V4.1-Flash';
const OTHER = 'Qwen/Qwen3.8-27B';
const TOKEN = 'relay-token-for-this-launch';
const SEAT_HEADERS = { 'x-blast-session': 'S-1', 'x-blast-machine': 'M-1' };
const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;
const me = async () => process.getuid();

/** A router that records every request; `answer(seen, i)` may return { status, headers, body }. */
async function router(answer = () => null) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const a = answer(seen, seen.length - 1) || { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' };
      res.writeHead(a.status, a.headers || { 'content-type': 'application/json' });
      res.end(typeof a.body === 'string' || Buffer.isBuffer(a.body) ? a.body : JSON.stringify(a.body || {}));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { seen, base: `http://127.0.0.1:${server.address().port}/api/v1`, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}

/** A request to the relay: resolves to { status, headers, body }. */
function post(base, path, headers, payload, method = 'POST') {
  const url = new URL(`${base}${path}`);
  return new Promise((resolve, reject) => {
    const data = payload === undefined ? '' : typeof payload === 'string' ? payload : JSON.stringify(payload);
    const req = http.request(url, { method, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function relayFor(r, extra = {}) {
  return startSeatRelay({ baseUrl: r.base, key: FAKE_KEY, agentKey: TOKEN, seatModels: [SEAT], headers: SEAT_HEADERS, ownerOf: me, sleep: async () => {}, ...extra });
}

test('only this launch\'s agent gets in: the relay token, a process of this user, never a web page', async () => {
  const r = await router();
  const relay = await relayFor(r, { ownerOf: async () => process.getuid() + 1 });
  const mine = await relayFor(r);
  try {
    assert.match(relay.base, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.equal((await post(mine.base, '/messages', { authorization: 'Bearer wrong' }, { model: SEAT })).status, 401);
    assert.equal((await post(mine.base, '/messages', {}, { model: SEAT })).status, 401);
    assert.equal((await post(mine.base, '/messages', { authorization: `Bearer ${TOKEN}`, origin: 'https://evil.example' }, { model: SEAT })).status, 403);
    assert.equal((await post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT })).status, 403, 'another user');
    assert.equal(r.seen.length, 0, 'nothing reached the router');
    // A browser says where a request comes from (Sec-Fetch-Site); every web page is refused.
    assert.equal((await post(mine.base, '/messages', { authorization: `Bearer ${TOKEN}`, 'sec-fetch-site': 'cross-site' }, { model: SEAT })).status, 403);
    // Every way an agent sends its key: Bearer (Claude Code's token, Codex, OpenCode, Pi), x-api-key, x-hyai-key.
    for (const h of [{ authorization: `Bearer ${TOKEN}` }, { 'x-api-key': TOKEN }, { 'x-hyai-key': TOKEN }]) {
      assert.equal((await post(mine.base, '/messages', h, { model: SEAT })).status, 200, JSON.stringify(Object.keys(h)));
    }
    // An agent on Node's own fetch (Pi, a stand-in Claude Code) sends Sec-Fetch-Mode: cors and no
    // Sec-Fetch-Site: an agent, not a web page (the offline dry run of 18 Dec 2026 caught this).
    const viaFetch = await fetch(`${mine.base}/messages`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: SEAT }) });
    assert.equal(viaFetch.status, 200, await viaFetch.text());
  } finally {
    await relay.close();
    await mine.close();
    await r.close();
  }
});

test('a seat request reaches the router with the router key and the seat\'s headers; the agent\'s own credential and seat headers never do', async () => {
  const r = await router();
  const relay = await relayFor(r, { headers: { ...SEAT_HEADERS, 'x-hyai-launch': 'L-1' } });
  try {
    const got = await post(relay.base, '/messages?beta=true', {
      authorization: `Bearer ${TOKEN}`,
      'x-api-key': 'sk-ant-own-login-FAKE',
      'x-blast-session': 'forged',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'interleaved-thinking-2025-05-14',
      'user-agent': 'claude-cli/2.1.278',
      'x-claude-code-session-id': 'abc',
    }, { model: SEAT, messages: [] });
    assert.equal(got.status, 200);
    const [seen] = r.seen;
    assert.equal(seen.url, '/api/v1/messages?beta=true');
    assert.equal(seen.headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.equal(seen.headers['x-api-key'], undefined, 'the own login never reaches us');
    assert.equal(seen.headers['x-blast-session'], 'S-1');
    assert.equal(seen.headers['x-blast-machine'], 'M-1');
    assert.equal(seen.headers['x-hyai-launch'], 'L-1');
    // What the agent says about the request goes on: the router tells the agent and the API version by these.
    assert.equal(seen.headers['anthropic-version'], '2023-06-01');
    assert.equal(seen.headers['anthropic-beta'], 'interleaved-thinking-2025-05-14');
    assert.equal(seen.headers['user-agent'], 'claude-cli/2.1.278');
    assert.equal(seen.headers['x-claude-code-session-id'], 'abc');
    assert.equal(JSON.parse(seen.body).model, SEAT);
  } finally {
    await relay.close();
    await r.close();
  }
});

test('on a seat every request goes to the seat\'s model: another model, or a model request without one, never leaves this machine', async () => {
  assert.equal(modelProblem('POST', '/v1/messages', Buffer.from(JSON.stringify({ model: SEAT })), [SEAT]), null);
  assert.equal(modelProblem('POST', '/v1/chat/completions', Buffer.from(JSON.stringify({ model: SEAT.toUpperCase() })), [SEAT]), null, 'ids compare without case');
  assert.equal(modelProblem('GET', '/v1/models', Buffer.alloc(0), [SEAT]), null);
  assert.equal(modelProblem('POST', '/v1/traces', Buffer.from([0x0a, 0x01]), [SEAT]), null, 'telemetry is no model request');
  assert.match(modelProblem('POST', '/v1/responses', Buffer.from(JSON.stringify({ model: OTHER })), [SEAT], 'Pay as you go on purpose: blast run codex --pay-as-you-go'), /Qwen\/Qwen3\.8-27B is not on your Blast seat.*DeepSeek-V4\.1-Flash.*--pay-as-you-go/);
  assert.match(modelProblem('POST', '/v1/messages', Buffer.from('{}'), [SEAT]), /names no model/);
  assert.match(modelProblem('POST', '/v1/chat/completions', Buffer.from('not json'), [SEAT]), /names no model/);

  const r = await router();
  const relay = await relayFor(r, { hint: 'Pay as you go on purpose: blast run opencode --pay-as-you-go' });
  try {
    // Pi's personal providers, OpenCode's project config, T3's arguments: wherever the other model came from.
    for (const [path, body] of [['/messages', { model: 'claude-opus-5-5' }], ['/chat/completions', { model: OTHER }], ['/responses', { model: 'gpt-5.5' }], ['/messages', { messages: [] }]]) {
      const got = await post(relay.base, path, { authorization: `Bearer ${TOKEN}` }, body);
      assert.equal(got.status, 400, path);
      const parsed = JSON.parse(got.body);
      assert.equal(parsed.type, 'error', 'the Anthropic error shape');
      assert.equal(parsed.error.code, 'blast_seat_model', 'and the OpenAI one');
      assert.ok(!got.body.includes(FAKE_KEY));
    }
    assert.equal(r.seen.length, 0, 'nothing reached the router');
    assert.equal((await post(relay.base, '/models', { authorization: `Bearer ${TOKEN}` }, undefined, 'GET')).status, 200);
    assert.equal(r.seen.length, 1);
  } finally {
    await relay.close();
    await r.close();
  }
});

test('trace context: a traceparent the agent sent goes on as it came; without one the relay starts a trace per request', async () => {
  const given = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  assert.deepEqual(traceContext({ traceparent: given, tracestate: 'hyai=1' }), { traceparent: given, tracestate: 'hyai=1' });
  for (const bad of [undefined, '', 'nonsense', '00-00000000000000000000000000000000-00f067aa0ba902b7-01', 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01']) {
    const made = traceContext({ traceparent: bad, tracestate: 'orphan=1' });
    assert.match(made.traceparent, TRACEPARENT, String(bad));
    assert.equal(made.tracestate, undefined, 'a tracestate without its traceparent is dropped');
  }

  const r = await router();
  const relay = await relayFor(r);
  try {
    await post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT });
    await post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT });
    await post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}`, traceparent: given }, { model: SEAT });
    const [a, b, c] = r.seen.map((s) => s.headers.traceparent);
    assert.match(a, TRACEPARENT);
    assert.match(b, TRACEPARENT);
    assert.notEqual(a.split('-')[1], b.split('-')[1], 'one trace per request');
    assert.equal(c, given);
  } finally {
    await relay.close();
    await r.close();
  }
});

test('Retry-After in seconds or as a date, capped; a missing or broken one waits the default', () => {
  const now = () => Date.parse('2026-12-18T12:00:00Z');
  assert.equal(retryAfterMs('3', { fallbackMs: 5000, capMs: 60_000, now }), 3000);
  assert.equal(retryAfterMs('600', { fallbackMs: 5000, capMs: 60_000, now }), 60_000);
  assert.equal(retryAfterMs('Fri, 18 Dec 2026 12:00:10 GMT', { fallbackMs: 5000, capMs: 60_000, now }), 10_000);
  assert.equal(retryAfterMs(undefined, { fallbackMs: 5000, capMs: 60_000, now }), 5000);
  assert.equal(retryAfterMs('soon', { fallbackMs: 5000, capMs: 60_000, now }), 5000);
  assert.equal(retryAfterMs('0', { fallbackMs: 5000, capMs: 60_000, now }), 0);
});

test('an in_line 429: the relay waits what Retry-After says and asks again itself; the agent gets the answer, the person one busy line', async () => {
  const inLine = { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '1' }, body: { error: { type: 'invalid_request_error', code: 'in_line', message: 'busy', retry_after_seconds: 1 } } };
  const r = await router((seen, i) => (i < 2 ? inLine : null));
  const said = [];
  const waits = [];
  const relay = await relayFor(r, { onBusy: busyNotice((l) => said.push(l)), sleep: async (ms) => { waits.push(ms); } });
  try {
    const got = await post(relay.base, '/responses', { authorization: `Bearer ${TOKEN}` }, { model: SEAT, input: 'hi' });
    assert.equal(got.status, 200, 'Codex never sees the 429 it would not retry');
    assert.deepEqual(JSON.parse(got.body), { ok: true });
    assert.equal(r.seen.length, 3);
    assert.deepEqual(waits, [1000, 1000], 'what the router asked');
    assert.deepEqual(said, [BUSY_LINE], 'once a minute');
    assert.equal(r.seen[0].body, r.seen[2].body, 'the same request again');
    assert.equal(r.seen[0].headers['x-blast-session'], r.seen[2].headers['x-blast-session']);
  } finally {
    await relay.close();
    await r.close();
  }
});

test('waiting in line has an end: past it the 429 goes to the agent as it came; another 429 is not waited on', async () => {
  const inLine = { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '30' }, body: { error: { code: 'in_line', message: 'busy' } } };
  let clock = 0;
  const r = await router(() => inLine);
  const relay = await relayFor(r, { now: () => clock, sleep: async (ms) => { clock += ms; }, limits: { lineMs: 60_000 } });
  try {
    const got = await post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT });
    assert.equal(got.status, 429);
    assert.equal(got.headers['retry-after'], '30');
    assert.match(got.body, /in_line/);
    assert.equal(r.seen.length, 3, 'twice 30 s fits in a minute, a third wait does not');
  } finally {
    await relay.close();
    await r.close();
  }
  const other = await router(() => ({ status: 429, headers: { 'content-type': 'application/json', 'retry-after': '3' }, body: { error: { code: 'rate_limited', message: 'x' } } }));
  const plain = await relayFor(other);
  try {
    assert.equal((await post(plain.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT })).status, 429);
    assert.equal(other.seen.length, 1, 'the agent retries an ordinary 429 itself');
  } finally {
    await plain.close();
    await other.close();
  }
});

test('a 409 that does not resolve is one stop with the router\'s message, and nothing more reaches the router after it', async () => {
  const message = 'This seat already runs an agent, and a seat runs one at a time. End that run, or wait: without activity the seat comes free at 2026-12-18T13:00:00Z.';
  const conflict = { status: 409, headers: { 'content-type': 'application/json' }, body: { error: { type: 'invalid_request_error', code: 'agent_already_running', message } } };
  const r = await router(() => conflict);
  const told = [];
  const relay = await relayFor(r, { onSeat: (s) => told.push(s), limits: { conflictTries: 2 } });
  try {
    const got = await post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT });
    assert.equal(got.status, 409);
    assert.equal(JSON.parse(got.body).error.message, message);
    assert.equal(r.seen.length, 3, 'asked twice more, then stopped');
    assert.deepEqual(told, [{ kind: SEAT_CONFLICT, code: 'agent_already_running', message }]);
    // Claude Code retries a 409 itself: those retries stay here.
    for (let i = 0; i < 3; i += 1) assert.equal((await post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT })).status, 409);
    assert.equal(r.seen.length, 3);
    assert.equal(told.length, 1);
  } finally {
    await relay.close();
    await r.close();
  }
  // One that resolves: the session goes on as if nothing happened.
  const once = await router((seen, i) => (i === 0 ? conflict : null));
  const told2 = [];
  const relay2 = await relayFor(once, { onSeat: (s) => told2.push(s) });
  try {
    assert.equal((await post(relay2.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT })).status, 200);
    assert.deepEqual(told2, []);
  } finally {
    await relay2.close();
    await once.close();
  }
});

test('a seat on another machine (409 seat_one_machine) stops at once, without asking again', async () => {
  const r = await router(() => ({ status: 409, headers: { 'content-type': 'application/json' }, body: { error: { code: SEAT_ONE_MACHINE, message: 'another machine' } } }));
  const told = [];
  const relay = await relayFor(r, { onSeat: (s) => told.push(s.kind) });
  try {
    assert.equal((await post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT })).status, 409);
    assert.equal(r.seen.length, 1);
    assert.deepEqual(told, [SEAT_ONE_MACHINE]);
  } finally {
    await relay.close();
    await r.close();
  }
});

test('the launch\'s signals: a 409 that did not resolve stops the agent once and leaves the router\'s message as the last line', () => {
  const lines = [];
  const signals = seatSignals((l) => lines.push(l));
  const stops = [];
  signals.bind((s) => stops.push(s));
  signals.onSeat({ kind: SEAT_CONFLICT, message: 'This seat already runs an agent.\u001b[31m' });
  signals.onSeat({ kind: SEAT_CONFLICT, message: 'again' });
  assert.deepEqual(stops, ['SIGTERM']);
  assert.equal(signals.stopLine(), 'This seat already runs an agent.', 'no escape sequence reaches the terminal');
  const plain = seatSignals(() => {});
  plain.onSeat({ kind: SEAT_CONFLICT, message: null });
  assert.match(plain.stopLine(), /stopped/);
});

test('forwardOnSeat answers the agent once, also when the agent hung up while waiting in line', async () => {
  const sent = [];
  let gone = false;
  const answers = [{ statusCode: 429, headers: { 'retry-after': '1' }, body: JSON.stringify({ error: { code: 'in_line' } }) }];
  const fake = (a) => Object.assign(Readable.from([Buffer.from(a.body)]), { statusCode: a.statusCode, headers: a.headers, complete: true });
  const res = { headersSent: false, writeHead: () => sent.push('head'), end: () => sent.push('end'), write: () => {}, on: () => {}, destroy: () => {} };
  await forwardOnSeat({ send: async () => fake(answers[0]), res, sleep: async () => { gone = true; }, gone: () => gone });
  assert.deepEqual(sent, [], 'nobody to answer');
});

// An agent that is interrupted hangs up mid answer: the relay hangs up on the router too, so the
// router stops generating and the seat is free for the next turn (the offline dry run of 18 Dec
// 2026: cancellation_and_seat_release). Also for an answer that was read first (a 429 that is no
// in_line), and when the agent left before the router answered.
test('an agent that hangs up mid answer: the relay closes its request to the router too', async () => {
  for (const status of [200, 429]) {
    let upstreamClosed = null;
    const server = http.createServer((req, res) => {
      req.resume();
      upstreamClosed = new Promise((resolve) => res.on('close', () => resolve(!res.writableEnded)));
      res.writeHead(status, { 'content-type': 'text/event-stream' });
      // More than the relay reads of an answer it looks into, then nothing: the stream stays open.
      res.write(`data: ${'x'.repeat(status === 200 ? 10 : 70 * 1024)}\n\n`);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const relay = await startSeatRelay({ baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, key: FAKE_KEY, agentKey: TOKEN, seatModels: [SEAT], ownerOf: me, sleep: async () => {} });
    try {
      await new Promise((resolve, reject) => {
        const req = http.request(new URL(`${relay.base}/messages`), { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' } }, (res) => {
          res.once('data', () => { req.destroy(); resolve(); });
        });
        req.on('error', () => {});
        req.end(JSON.stringify({ model: SEAT, stream: true }));
        setTimeout(() => reject(new Error('no first chunk')), 5000).unref();
      });
      const cut = await Promise.race([upstreamClosed, new Promise((r) => setTimeout(() => r('still open'), 2000))]);
      assert.equal(cut, true, `${status}: the router's request was closed before its answer ended`);
    } finally {
      await relay.close();
      await new Promise((r) => { server.close(() => r()); server.closeAllConnections(); });
    }
  }
});

// The second read of 18 Dec 2026. What the relay sends on with the router key is a short list:
// the model APIs a seat serves, the model list and telemetry. Legacy completions, embeddings,
// audio and every other path of the router would be paid per token, or are no business of a
// coding session: they are answered here.
test('a seat session sends on only the seat\'s model APIs, the model list and telemetry; every other path stays here', async () => {
  const r = await router();
  const relay = await relayFor(r);
  try {
    const auth = { authorization: `Bearer ${TOKEN}` };
    for (const [method, path, body] of [
      ['POST', '/completions', { model: SEAT }], ['POST', '/embeddings', { model: SEAT }], ['POST', '/audio/transcriptions', 'multipart'],
      ['GET', '/keys', undefined], ['DELETE', '/models/x', undefined], ['POST', '/responses/compact-x/y', { model: SEAT }], ['PUT', '/messages', { model: SEAT }],
    ]) {
      const got = await post(relay.base, path, auth, body, method);
      assert.equal(got.status, 404, `${method} ${path}`);
      assert.equal(JSON.parse(got.body).error.code, 'blast_seat_path');
    }
    assert.equal(r.seen.length, 0, 'none of them reached the router');
    for (const [method, path, body] of [
      ['POST', '/messages?beta=true', { model: SEAT }], ['POST', '/messages/count_tokens', { model: SEAT }], ['POST', '/chat/completions', { model: SEAT }], ['POST', '/responses', { model: SEAT }],
      ['GET', '/models', undefined], ['GET', `/models/${SEAT}`, undefined], ['POST', '/traces', 'otlp'], ['POST', '/metrics', 'otlp'], ['POST', '/logs', 'otlp'],
    ]) assert.equal((await post(relay.base, path, auth, body, method)).status, 200, `${method} ${path}`);
    assert.equal(r.seen.length, 9);
  } finally {
    await relay.close();
    await r.close();
  }
});

// An answer the relay reads for its code (a 429, a 409) is read as it came: the router is asked
// for no compression, so a gzipped in_line cannot slip past the wait (second read, 18 Dec 2026).
test('the router is asked for an answer without compression, so a busy answer is always read', async () => {
  let n = 0;
  const r = await router((seen) => {
    n += 1;
    if (n > 1) return null;
    const body = JSON.stringify({ error: { code: 'in_line', message: 'busy' } });
    // A router that compresses when asked to.
    const gz = /gzip/.test(String(seen[0].headers['accept-encoding'] || ''));
    return { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '1', ...(gz ? { 'content-encoding': 'gzip' } : {}) }, body: gz ? zlib.gzipSync(body) : body };
  });
  const waits = [];
  const relay = await relayFor(r, { sleep: async (ms) => { waits.push(ms); } });
  try {
    const got = await post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}`, 'accept-encoding': 'gzip, br' }, { model: SEAT });
    assert.equal(got.status, 200);
    assert.equal(r.seen[0].headers['accept-encoding'], undefined);
    assert.deepEqual(waits, [1000]);
  } finally {
    await relay.close();
    await r.close();
  }
});

test('a 409 too long to read is still a conflict: asked again, then one stop', async () => {
  const r = await router(() => ({ status: 409, headers: { 'content-type': 'application/json' }, body: `{"error":{"code":"agent_already_running","message":"${'x'.repeat(70 * 1024)}"}}` }));
  const told = [];
  const relay = await relayFor(r, { onSeat: (s) => told.push(s.kind), limits: { conflictTries: 2 } });
  try {
    assert.equal((await post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT })).status, 409);
    assert.equal(r.seen.length, 3);
    assert.deepEqual(told, [SEAT_CONFLICT]);
    const later = await post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT });
    assert.equal(later.status, 409);
    assert.equal(JSON.parse(later.body).error.type, 'invalid_request_error', 'a whole answer of the relay\'s own');
    assert.equal(r.seen.length, 3);
  } finally {
    await relay.close();
    await r.close();
  }
});

// An agent that hangs up before the router answered, or while the relay reads a busy answer that
// stalls, closes the router's request too: nothing stays open for nobody (second read, 18 Dec 2026).
test('an agent that hangs up before the answer, or during a stalled busy answer, closes the request to the router', async () => {
  for (const mode of ['no headers', 'stalled 429']) {
    let closedUp = null;
    const server = http.createServer((req, res) => {
      req.resume();
      closedUp = new Promise((resolve) => res.on('close', () => resolve(!res.writableEnded)));
      if (mode === 'stalled 429') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
        res.write('{"error":{"code":"in_');
      }
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const relay = await startSeatRelay({ baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, key: FAKE_KEY, agentKey: TOKEN, seatModels: [SEAT], ownerOf: me, sleep: async () => {} });
    try {
      const req = http.request(new URL(`${relay.base}/messages`), { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' } });
      req.on('error', () => {});
      req.end(JSON.stringify({ model: SEAT }));
      for (let i = 0; i < 50 && !closedUp; i += 1) await new Promise((ok) => setTimeout(ok, 20));
      req.destroy();
      const cut = await Promise.race([closedUp, new Promise((ok) => setTimeout(() => ok('still open'), 2000))]);
      assert.equal(cut, true, mode);
    } finally {
      await relay.close();
      await new Promise((ok) => { server.close(() => ok()); server.closeAllConnections(); });
    }
  }
});

// A busy answer whose headers arrive and whose body then stalls was read without end: the ten
// minute line limit is only looked at after a whole answer, so the agent waited until the
// connection died (hardening, 19 Dec 2026, second reader). The read has a limit of its own.
test('a busy answer that stalls halfway is given up after the read limit: the agent gets a 502 and the router request closes', async () => {
  let closedUp = null;
  const server = http.createServer((req, res) => {
    req.resume();
    closedUp = new Promise((resolve) => res.on('close', () => resolve(!res.writableEnded)));
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
    res.write('{"error":{"code":"in_');
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const relay = await startSeatRelay({ baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, key: FAKE_KEY, agentKey: TOKEN, seatModels: [SEAT], ownerOf: me, sleep: async () => {}, limits: { readMs: 150 } });
  try {
    const got = await Promise.race([
      post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT }),
      new Promise((ok) => setTimeout(() => ok({ status: 'still waiting' }), 3000)),
    ]);
    assert.equal(got.status, 502);
    assert.match(JSON.parse(got.body).error.message, /could not reach your seat/);
    assert.equal(await Promise.race([closedUp, new Promise((ok) => setTimeout(() => ok('still open'), 2000))]), true, 'the router request is closed');
  } finally {
    await relay.close();
    await new Promise((ok) => { server.close(() => ok()); server.closeAllConnections(); });
  }
});

// Second reading, 19 Dec 2026: a busy answer longer than what the relay reads for its code
// (64 KiB) is passed on as it comes; one that stalls after that point kept the agent waiting too.
test('a busy answer longer than 64 KiB that stalls after it is cut off at the read limit as well', async () => {
  let closedUp = null;
  const server = http.createServer((req, res) => {
    req.resume();
    closedUp = new Promise((resolve) => res.on('close', () => resolve(!res.writableEnded)));
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
    res.write('{"error":{"code":"in_line","pad":"' + 'x'.repeat(70 * 1024));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const relay = await startSeatRelay({ baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, key: FAKE_KEY, agentKey: TOKEN, seatModels: [SEAT], ownerOf: me, sleep: async () => {}, limits: { readMs: 150 } });
  try {
    const ended = await Promise.race([
      new Promise((resolve) => {
        const req = http.request(new URL(`${relay.base}/messages`), { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' } }, (res) => {
          res.on('data', () => {});
          res.on('end', () => resolve('ended'));
          res.on('error', () => resolve('cut'));
          res.on('aborted', () => resolve('cut'));
          res.on('close', () => resolve('cut'));
        });
        req.on('error', () => resolve('cut'));
        req.end(JSON.stringify({ model: SEAT }));
      }),
      new Promise((ok) => setTimeout(() => ok('still waiting'), 3000)),
    ]);
    assert.notEqual(ended, 'still waiting', 'the agent is not left waiting');
    assert.equal(await Promise.race([closedUp, new Promise((ok) => setTimeout(() => ok('still open'), 2000))]), true, 'the router request is closed');
  } finally {
    await relay.close();
    await new Promise((ok) => { server.close(() => ok()); server.closeAllConnections(); });
  }
});

test('the read limit of a busy answer is a seat limit with a default', () => {
  assert.equal(typeof SEAT_LIMITS.readMs, 'number');
  assert.ok(SEAT_LIMITS.readMs >= 10_000 && SEAT_LIMITS.readMs <= SEAT_LIMITS.lineMs);
});

// A request waiting in line while another request stops the session (a 409 that did not
// resolve) never reaches the router again: it gets the stop too (second read, 18 Dec 2026).
test('a request waiting in line when the session stops is answered with the stop, not sent again', async () => {
  const conflict = { status: 409, headers: { 'content-type': 'application/json' }, body: { error: { code: 'agent_already_running', message: 'runs elsewhere' } } };
  let release;
  const gate = new Promise((ok) => { release = ok; });
  const r = await router((seen, i) => (JSON.parse(seen[i].body).n === 1 ? { status: 429, headers: { 'retry-after': '1' }, body: { error: { code: 'in_line' } } } : conflict));
  const relay = await relayFor(r, { sleep: () => gate, limits: { conflictTries: 0, lineMs: 2000 } });
  try {
    const waiting = post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT, n: 1 });
    for (let i = 0; i < 50 && r.seen.length < 1; i += 1) await new Promise((ok) => setTimeout(ok, 10));
    assert.equal((await post(relay.base, '/messages', { authorization: `Bearer ${TOKEN}` }, { model: SEAT, n: 2 })).status, 409);
    const before = r.seen.length;
    release();
    const got = await waiting;
    assert.equal(got.status, 409);
    assert.equal(JSON.parse(got.body).error.message, 'runs elsewhere');
    assert.equal(r.seen.length, before, 'not sent again after the stop');
  } finally {
    await relay.close();
    await r.close();
  }
});
