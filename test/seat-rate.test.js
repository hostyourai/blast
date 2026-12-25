import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { BUSY_LINE, busyNotice } from '../src/busy.js';
import { describeSeats, seatNotes, seatsOf } from '../src/blast.js';
import { SEAT_RATE, limitNumber, perMinuteText, seatRateLine, seatRateNote, seatRateOf, seatSignals, signalOf } from '../src/seat-signals.js';
import { startLaneRelay } from '../src/lane-relay.js';
import { startRouterRelay } from '../src/router-relay.js';
import { startSeatRelay } from '../src/seat-relay.js';
import { code } from '../src/commands/code.js';
import { doctor } from '../src/commands/doctor.js';
import { whoami } from '../src/commands/whoami.js';
import { storeKey } from '../src/keystore.js';
import { setSetting } from '../src/settings.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// A seat has one limit (25 Dec 2026): requests a minute. GET /blast/me carries the number as
// requests_per_minute, and a request in a full minute gets the router's ordinary 429 for a full
// minute (OpenAI shape, code rate_limit_exceeded) with a Retry-After, and for a seat key the reason
// seat_rate and the number. The reason is what says it is the seat's: a key that is no seat key
// gets the same code without it, and nothing extra is said. That 429 is not a wait in line: the
// relays pass it on as it came and the agent waits and asks again by itself. The person reads the number in
// plain words: with the seat at the start of a session, in doctor and in whoami, and once per run
// when a request met a full minute. The number is always the router's; the tests use 450 and 90,
// so no number of the CLI's own can pass for it.

const MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash';
const SEAT = { id: 8, tier: { id: 'blast', name: 'Blast' }, status: 'active', models: [MODEL], allowance: null };
const ROUTER_TEXT = 'Words of the router that the CLI does not print.';
const rateAnswer = (n) => ({ error: { message: ROUTER_TEXT, type: 'rate_limit_error', param: null, code: 'rate_limit_exceeded', reason: 'seat_rate', requests_per_minute: n, retry_after_seconds: 17 } });
// The same 429 for a key that is no seat key: no reason, no number.
const OTHER_KEY = { error: { message: 'Rate limit exceeded.', type: 'rate_limit_error', param: null, code: 'rate_limit_exceeded' } };
const RATE_450 = 'Your seat sends 450 requests a minute. The next one goes on when the minute has room.';
const mine = async () => process.getuid();
const noWait = async () => { throw new Error('a full minute is the agent\'s to wait for, not the relay\'s'); };

test('the number is read from a 429 with the reason seat_rate only, and only a whole number of 1 or more counts', () => {
  assert.equal(seatRateOf(429, rateAnswer(450)), 450);
  assert.equal(seatRateOf(429, rateAnswer(90)), 90);
  assert.equal(seatRateOf(503, rateAnswer(450)), null, 'another status');
  assert.equal(seatRateOf(429, OTHER_KEY), null, 'a key that is no seat key: the same code without the reason');
  assert.equal(seatRateOf(429, { error: { ...OTHER_KEY.error, requests_per_minute: 450 } }), null, 'a number without the reason is not the seat\'s');
  assert.equal(seatRateOf(429, { error: { code: 'rate_limit_exceeded', reason: 'other', requests_per_minute: 450 } }), null);
  assert.equal(seatRateOf(429, { error: { code: 'in_line', reason: 'seat_rate', requests_per_minute: 450 } }), null, 'a wait in line is not a full minute');
  assert.equal(seatRateOf(429, { error: { code: 'rate_limit_exceeded', reason: 'seat_rate', requests_at_once: 8 } }), null, 'the other number is never read for it');
  assert.equal(seatRateOf(429, { error: { type: 'rate_limit_error', reason: 'seat_rate', requests_per_minute: 450 } }), 450, 'the reason says it, whatever the code is called');
  for (const bad of [undefined, null, 0, -2, 2.5, '450', true, [450], Number.NaN, Infinity]) {
    assert.equal(seatRateOf(429, rateAnswer(bad)), null, `requests_per_minute ${String(bad)}`);
    assert.equal(limitNumber(bad), null, `requests_per_minute ${String(bad)}`);
  }
  assert.equal(seatRateOf(429, null), null);
  assert.equal(seatRateOf(429, 'rate_limit_exceeded'), null);
});

test('the sentences are built in the CLI from the number', () => {
  assert.equal(seatRateLine(450), RATE_450);
  assert.equal(seatRateLine(1), 'Your seat sends 1 request a minute. The next one goes on when the minute has room.');
  assert.equal(seatRateNote(450), 'Your seat sends up to 450 requests a minute.');
  assert.equal(seatRateNote(1), 'Your seat sends up to 1 request a minute.');
  assert.equal(perMinuteText(450), 'Up to 450 requests a minute');
});

test('a full minute is a signal of the seat that is said once per run and never stops the session', () => {
  assert.deepEqual(signalOf(429, rateAnswer(450)), { kind: SEAT_RATE, perMinute: 450 });
  assert.equal(signalOf(429, rateAnswer(null)), null, 'without a number there is nothing to say');
  assert.equal(signalOf(429, { error: { code: 'in_line', message: 'busy' } }), null);
  const said = [];
  let stopped = 0;
  const signals = seatSignals((l) => said.push(l));
  signals.bind(() => { stopped += 1; });
  signals.onSeat(signalOf(429, rateAnswer(450)));
  signals.onSeat(signalOf(429, rateAnswer(450)));
  signals.onSeat({ kind: SEAT_RATE, perMinute: 90 });
  signals.onSeat({ kind: SEAT_RATE, perMinute: '450' });
  assert.deepEqual(said, [RATE_450], 'once per run');
  assert.equal(stopped, 0);
  assert.equal(signals.stopLine(), null);
  const quiet = [];
  seatSignals((l) => quiet.push(l)).onSeat({ kind: SEAT_RATE, perMinute: 0 });
  assert.deepEqual(quiet, []);
});

/** A router that answers every request with a 429 of `body` and Retry-After 17, and counts them. */
async function upstream(body) {
  let n = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      n += 1;
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '17' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, count: () => n, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

function post(base, path, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(`${base}${path}`);
    const req = http.request(u, { method: 'POST', headers: { host: u.host, 'content-type': 'application/json', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

/** The 429 reached the agent as the router sent it, twice, and the relay asked the router once per request. */
function passedOn(first, second, router, body) {
  for (const got of [first, second]) {
    assert.equal(got.status, 429, 'the agent gets the 429 and waits by itself');
    assert.equal(got.headers['retry-after'], '17', 'with the router\'s Retry-After');
    assert.deepEqual(JSON.parse(got.body), body, 'and the router\'s answer whole');
  }
  assert.equal(router.count(), 2, 'one request to the router per request of the agent: no wait loop of the relay\'s own');
}

test('the seat relay passes a full minute on as it came and the person reads the seat\'s number once', async () => {
  const router = await upstream(rateAnswer(450));
  const said = [];
  const say = (l) => said.push(l);
  const relay = await startSeatRelay({ baseUrl: `${router.url}/api/v1`, key: FAKE_KEY, agentKey: 'agent', seatModels: [MODEL], ownerOf: mine, onBusy: busyNotice(say), onSeat: seatSignals(say).onSeat, sleep: noWait });
  try {
    const first = await post(relay.base, '/responses', { authorization: 'Bearer agent' }, { model: MODEL, input: 'hi' });
    const second = await post(relay.base, '/responses', { authorization: 'Bearer agent' }, { model: MODEL, input: 'hi' });
    passedOn(first, second, router, rateAnswer(450));
    assert.deepEqual(said, [RATE_450], 'once per run, and not the busy line');
    assert.ok(!said.join('\n').includes(ROUTER_TEXT), 'the sentence is the CLI\'s own');
  } finally {
    await relay.close();
    await router.close();
  }
});

test('the lane relay (Claude Code) does the same', async () => {
  const body = { type: 'error', ...rateAnswer(90) };
  const router = await upstream(body);
  const said = [];
  const say = (l) => said.push(l);
  const relay = await startLaneRelay({ seatBase: router.url, key: FAKE_KEY, seatModels: ['m'], fallback: 'm', token: 't', ownerOf: mine, onBusy: busyNotice(say), onSeat: seatSignals(say).onSeat, sleep: noWait });
  try {
    const first = await post(relay.base, '/v1/messages', { 'x-hyai-relay': 't' }, { model: 'm', messages: [] });
    const second = await post(relay.base, '/v1/messages', { 'x-hyai-relay': 't' }, { model: 'm', messages: [] });
    passedOn(first, second, router, body);
    assert.deepEqual(said, ['Your seat sends 90 requests a minute. The next one goes on when the minute has room.']);
  } finally {
    await relay.close();
    await router.close();
  }
});

test('the router relay (Hermes) does the same', async () => {
  const router = await upstream(rateAnswer(450));
  const said = [];
  const say = (l) => said.push(l);
  const relay = await startRouterRelay({ baseUrl: `${router.url}/api/v1`, key: FAKE_KEY, agentKey: 'agent', ownerOf: mine, onBusy: busyNotice(say), onSeat: seatSignals(say).onSeat });
  try {
    const first = await post(relay.base, '/chat/completions', { authorization: 'Bearer agent' }, { model: 'm' });
    const second = await post(relay.base, '/chat/completions', { authorization: 'Bearer agent' }, { model: 'm' });
    passedOn(first, second, router, rateAnswer(450));
    assert.deepEqual(said, [RATE_450]);
  } finally {
    await relay.close();
    await router.close();
  }
});

test('the router relay reads a full minute also when nothing listens for the busy line', async () => {
  const router = await upstream(rateAnswer(450));
  const said = [];
  const relay = await startRouterRelay({ baseUrl: `${router.url}/api/v1`, key: FAKE_KEY, agentKey: 'agent', ownerOf: mine, onSeat: seatSignals((l) => said.push(l)).onSeat });
  try {
    const got = await post(relay.base, '/chat/completions', { authorization: 'Bearer agent' }, { model: 'm' });
    assert.equal(got.status, 429);
    assert.equal(got.headers['retry-after'], '17');
    assert.deepEqual(JSON.parse(got.body), rateAnswer(450));
    assert.deepEqual(said, [RATE_450]);
  } finally {
    await relay.close();
    await router.close();
  }
});

test('another 429, or a full minute without a usable number, passes on as before and nothing is said', async () => {
  const others = [
    rateAnswer(null),
    rateAnswer('450'),
    OTHER_KEY,
    { error: { type: 'rate_limit_error', code: 'seat_parallel_limit', message: 'one at a time' } },
  ];
  for (const body of others) {
    const router = await upstream(body);
    const said = [];
    const say = (l) => said.push(l);
    const relay = await startSeatRelay({ baseUrl: `${router.url}/api/v1`, key: FAKE_KEY, agentKey: 'agent', seatModels: [MODEL], ownerOf: mine, onBusy: busyNotice(say), onSeat: seatSignals(say).onSeat, sleep: noWait });
    try {
      const got = await post(relay.base, '/responses', { authorization: 'Bearer agent' }, { model: MODEL, input: 'hi' });
      assert.equal(got.status, 429);
      assert.equal(got.headers['retry-after'], '17');
      assert.deepEqual(JSON.parse(got.body), body);
      assert.deepEqual(said, [], JSON.stringify(body));
    } finally {
      await relay.close();
      await router.close();
    }
  }
});

test('a wait in line is as it was next to the seat\'s signals: waited on by the relay, the busy line', async () => {
  let n = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      n += 1;
      if (n > 1) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' });
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'in_line', message: 'busy' } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const said = [];
  const waits = [];
  const say = (l) => said.push(l);
  const relay = await startSeatRelay({ baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, key: FAKE_KEY, agentKey: 'agent', seatModels: [MODEL], ownerOf: mine, onBusy: busyNotice(say), onSeat: seatSignals(say).onSeat, sleep: async (ms) => { waits.push(ms); } });
  try {
    const got = await post(relay.base, '/responses', { authorization: 'Bearer agent' }, { model: MODEL, input: 'hi' });
    assert.equal(got.status, 200);
    assert.deepEqual(waits, [3000]);
    assert.deepEqual(said, [BUSY_LINE]);
  } finally {
    await relay.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('the seats of a key carry requests_per_minute: the seat\'s own number, else the key\'s; requests_at_once goes along as before', () => {
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [{ ...SEAT, requests_per_minute: 450 }] }), [{ ...SEAT, requests_per_minute: 450 }], 'on the seat entry, as the router sends it');
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [SEAT], requests_per_minute: 450 }), [{ ...SEAT, requests_per_minute: 450 }], 'for the key');
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [{ ...SEAT, requests_per_minute: 90 }], requests_per_minute: 450 }), [{ ...SEAT, requests_per_minute: 90 }], 'the seat\'s own wins');
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [{ ...SEAT, requests_per_minute: 450, requests_at_once: null }], requests_at_once: null }), [{ ...SEAT, requests_per_minute: 450, requests_at_once: null }], 'the platform of 25 Dec: a number a minute, at once null');
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [SEAT], requests_per_minute: 450, requests_at_once: 8 }), [{ ...SEAT, requests_at_once: 8, requests_per_minute: 450 }], 'both');
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [SEAT] }), [SEAT], 'an older platform: the seats as they came');
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [SEAT], requests_per_minute: null }), [SEAT]);
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [SEAT], requests_per_minute: 0 }), [SEAT]);
  assert.equal(seatsOf({ kind: 'seat', tier: 'Blast', models: [MODEL], requests_per_minute: 450 })[0].requests_per_minute, 450, 'a seat key');
  assert.ok(!('requests_per_minute' in seatsOf({ kind: 'seat', tier: 'Blast', models: [MODEL] })[0]));
});

test('the start of a session gets one short line with the number, and nothing about it without', () => {
  const first = `Blast: seat (Blast): ${MODEL} runs on a seat in this session, prepaid. Any other model is pay as you go from your credits.`;
  assert.deepEqual(seatNotes([{ ...SEAT, requests_per_minute: 450 }]), [first, 'Your seat sends up to 450 requests a minute.']);
  assert.deepEqual(seatNotes([{ ...SEAT, requests_per_minute: 1 }]), [first, 'Your seat sends up to 1 request a minute.']);
  assert.deepEqual(seatNotes([{ ...SEAT, requests_per_minute: 450 }, { ...SEAT, id: 9, requests_per_minute: 450 }]).slice(1), ['Your seat sends up to 450 requests a minute.']);
  assert.deepEqual(seatNotes([{ ...SEAT, requests_per_minute: 450 }], { inSession: false }).slice(1), ['Your seat sends up to 450 requests a minute.'], 'doctor');
  for (const seats of [[SEAT], [{ ...SEAT, requests_per_minute: null }], [{ ...SEAT, requests_per_minute: 0 }], [{ ...SEAT, requests_per_minute: 450 }, { ...SEAT, id: 9, requests_per_minute: 90 }], [{ ...SEAT, requests_per_minute: 450 }, { ...SEAT, id: 9 }]]) {
    assert.deepEqual(seatNotes(seats).length, 1, JSON.stringify(seats));
    assert.doesNotMatch(seatNotes(seats).join('\n'), /a minute/);
  }
  assert.deepEqual(seatNotes([]), []);
  const both = seatNotes([{ ...SEAT, requests_per_minute: 450, requests_at_once: 8 }]);
  assert.match(both[0], /prepaid\. Up to 8 requests at once\. Any other/, 'a seat with both numbers says both');
  assert.equal(both[1], 'Your seat sends up to 450 requests a minute.');
});

test('whoami\'s seat row says the number a minute, both numbers for a seat that has both, nothing without', () => {
  assert.deepEqual(describeSeats([{ ...SEAT, requests_per_minute: 450 }]), [`seat    = Blast | ${MODEL} | active | up to 450 requests a minute`]);
  assert.deepEqual(describeSeats([{ ...SEAT, requests_per_minute: 1 }]), [`seat    = Blast | ${MODEL} | active | up to 1 request a minute`]);
  assert.deepEqual(describeSeats([{ ...SEAT, requests_per_minute: 450, requests_at_once: null }]), [`seat    = Blast | ${MODEL} | active | up to 450 requests a minute`]);
  assert.deepEqual(describeSeats([{ ...SEAT, requests_per_minute: 450, requests_at_once: 8 }]), [`seat    = Blast | ${MODEL} | active | up to 450 requests a minute | up to 8 requests at once`]);
  assert.deepEqual(describeSeats([{ ...SEAT, requests_per_minute: null }]), [`seat    = Blast | ${MODEL} | active`]);
  assert.deepEqual(describeSeats([SEAT]), [`seat    = Blast | ${MODEL} | active`]);
});

/** A launch, doctor and whoami against a router whose GET /blast/me is `blast`; the text of each. */
async function shown(blast) {
  const router = await mockRouter({ blast });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_TELEMETRY: 'off' });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(FAKE_KEY, env);
    env.HYAI_AGENT_BIN = fakeBin(env);
    const started = sink();
    assert.equal(await code([], { env, err: started, spawnImpl: recordSpawn(0).spawnImpl }), 0, started.text());
    const checked = sink();
    assert.equal(await doctor([], { env, out: checked }), 0, checked.text());
    const who = sink();
    assert.equal(await whoami([], { env, out: who }), 0, who.text());
    return { started: started.text(), checked: checked.text(), who: who.text() };
  } finally {
    cleanup(env);
    await router.close();
  }
}

test('GET /blast/me with requests_per_minute on the seat: the start of a session, doctor and whoami show it', async () => {
  const got = await shown({ kind: 'payg', models: SEAT.models, seats: [{ ...SEAT, requests_per_minute: 450, requests_at_once: null }], requests_at_once: null });
  assert.match(got.started, /^hyai code: Your seat sends up to 450 requests a minute\.$/m);
  assert.match(got.checked, /^pass {2}Your seat sends up to 450 requests a minute\.$/m);
  assert.match(got.who, /^seat {4}= Blast \| .* \| active \| up to 450 requests a minute$/m);
  assert.doesNotMatch(`${got.started}${got.checked}${got.who}`, /at once/, 'at once is null now, so those lines stay silent');
});

test('GET /blast/me without requests_per_minute, or with null (an older platform): every place is as it was', async () => {
  for (const blast of [{ kind: 'payg', models: SEAT.models, seats: [SEAT] }, { kind: 'payg', models: SEAT.models, seats: [{ ...SEAT, requests_per_minute: null }], requests_per_minute: null }]) {
    const got = await shown(blast);
    assert.match(got.started, /^hyai code: Blast: seat \(Blast\): .* runs on a seat in this session, prepaid\. This session lists that model only\. /m);
    assert.match(got.who, /^seat {4}= Blast \| .* \| active$/m);
    assert.doesNotMatch(`${got.started}${got.checked}${got.who}`, /a minute/);
  }
});
