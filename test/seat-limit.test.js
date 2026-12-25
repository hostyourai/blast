import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { BUSY_LINE, atOnce, busyNotice, isInLine, seatLimitLine, seatLimitOf } from '../src/busy.js';
import { describeSeats, seatNotes, seatsOf } from '../src/blast.js';
import { startLaneRelay } from '../src/lane-relay.js';
import { startRouterRelay } from '../src/router-relay.js';
import { startSeatRelay } from '../src/seat-relay.js';
import { code } from '../src/commands/code.js';
import { doctor } from '../src/commands/doctor.js';
import { whoami } from '../src/commands/whoami.js';
import { storeKey } from '../src/keystore.js';
import { setSetting } from '../src/settings.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// A seat runs a fixed number of requests at once (25 Dec 2026). One more gets a 429 with the code
// in_line, as for a busy box, so every released blast keeps waiting and asking again; the reason
// seat_limit and the number requests_at_once say why. The person reads the number in plain words: from a
// relay while a request waits, and with the seat at the start of a session, in doctor and in
// whoami. The number always comes from the router; the tests use 6 and 3 so that no number of the
// CLI's own can pass for it.

const MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash';
const SEAT = { id: 8, tier: { id: 'blast', name: 'Blast' }, status: 'active', models: [MODEL], allowance: null };
const ROUTER_TEXT = 'Words of the router that the CLI does not print.';
const limitAnswer = (n) => ({ error: { message: ROUTER_TEXT, type: 'invalid_request_error', code: 'in_line', reason: 'seat_limit', requests_at_once: n, retry_after_seconds: 3 } });
const BUSY_ANSWER = { error: { message: 'busy', type: 'invalid_request_error', code: 'in_line', retry_after_seconds: 3 } };
const LIMIT_6 = 'Your seat runs 6 requests at once. The next one starts when one of them is done.';
const mine = async () => process.getuid();

test('the seat limit answer is an in_line answer: a released blast waits on it as on a busy box', () => {
  assert.equal(isInLine(429, limitAnswer(6)), true);
});

test('the number is read from a seat_limit answer only, and only a whole number of 1 or more counts', () => {
  assert.equal(seatLimitOf(limitAnswer(6)), 6);
  assert.equal(seatLimitOf(limitAnswer(3)), 3);
  assert.equal(seatLimitOf(BUSY_ANSWER), null, 'the busy case has no reason');
  assert.equal(seatLimitOf({ error: { code: 'in_line', requests_at_once: 6 } }), null, 'a number without the reason is not the seat limit');
  assert.equal(seatLimitOf({ error: { code: 'in_line', reason: 'other', requests_at_once: 6 } }), null);
  for (const bad of [undefined, null, 0, -2, 2.5, '6', true, [6], Number.NaN, Infinity]) {
    assert.equal(seatLimitOf(limitAnswer(bad)), null, `requests_at_once ${String(bad)}`);
    assert.equal(atOnce(bad), null, `requests_at_once ${String(bad)}`);
  }
  assert.equal(seatLimitOf(null), null);
  assert.equal(seatLimitOf('in_line'), null);
});

test('the field is requests_at_once: agents_at_once (the sessions of a tier) and any other name are never read for it', () => {
  assert.equal(seatLimitOf({ error: { code: 'in_line', reason: 'seat_limit', agents_at_once: 6 } }), null);
  assert.equal(seatLimitOf({ error: { code: 'in_line', reason: 'seat_limit', at_once: 6 } }), null);
  const seat = { ...SEAT, agents_at_once: 1 };
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [seat], agents_at_once: 1 }), [seat]);
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [seat], at_once: 6 }), [seat]);
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [seat], agents_at_once: 1, requests_at_once: 6 }), [{ ...seat, requests_at_once: 6 }]);
  assert.doesNotMatch(seatNotes([seat])[0], /at once/);
  assert.doesNotMatch(seatNotes([{ ...seat, at_once: 6 }])[0], /at once/);
  assert.deepEqual(describeSeats([seat]), [`seat    = Blast | ${MODEL} | active`]);
  assert.deepEqual(describeSeats([{ ...seat, at_once: 6 }]), [`seat    = Blast | ${MODEL} | active`]);
});

test('the sentence is built in the CLI from the number', () => {
  assert.equal(seatLimitLine(6), LIMIT_6);
  assert.equal(seatLimitLine(3), 'Your seat runs 3 requests at once. The next one starts when one of them is done.');
  assert.equal(seatLimitLine(1), 'Your seat runs 1 request at once. The next one starts when it is done.');
});

test('the notice says the seat limit when it is given a number, the busy line without one, and still one line a minute', () => {
  let t = 0;
  const said = [];
  const busy = busyNotice((line) => said.push(line), { now: () => t });
  assert.equal(busy(6), true);
  t = 30_000;
  assert.equal(busy(), false, 'within the minute nothing more, whichever line it would be');
  assert.equal(busy(6), false);
  t = 60_000;
  assert.equal(busy(), true);
  t = 120_000;
  assert.equal(busy(null), true);
  t = 180_000;
  assert.equal(busy(0), true, 'no usable number is the busy line');
  assert.deepEqual(said, [LIMIT_6, BUSY_LINE, BUSY_LINE, BUSY_LINE]);
});

/** A router that answers the first `times` requests with a 429 of `body` and Retry-After 3, then 200. */
async function upstream(body, { times = Infinity } = {}) {
  let n = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      n += 1;
      if (n > times) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' });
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

test('the seat relay: a seat_limit 429 is waited on and asked again as before, and the person reads the seat\'s number', async () => {
  const router = await upstream(limitAnswer(6), { times: 2 });
  const said = [];
  const waits = [];
  const relay = await startSeatRelay({ baseUrl: `${router.url}/api/v1`, key: FAKE_KEY, agentKey: 'agent', seatModels: [MODEL], ownerOf: mine, onBusy: busyNotice((l) => said.push(l)), sleep: async (ms) => { waits.push(ms); } });
  try {
    const got = await post(relay.base, '/responses', { authorization: 'Bearer agent' }, { model: MODEL, input: 'hi' });
    assert.equal(got.status, 200, 'the agent gets the answer, not the 429');
    assert.equal(router.count(), 3, 'asked again until its turn came');
    assert.deepEqual(waits, [3000, 3000], 'what the router asked, as for a busy box');
    assert.deepEqual(said, [LIMIT_6], 'once a minute');
    assert.ok(!said.join('\n').includes(ROUTER_TEXT), 'the sentence is the CLI\'s own');
  } finally {
    await relay.close();
    await router.close();
  }
});

test('the seat relay: the busy case and a seat_limit answer without a usable number are the busy line', async () => {
  for (const body of [BUSY_ANSWER, limitAnswer(null), limitAnswer('6'), { error: { code: 'in_line', reason: 'seat_limit' } }]) {
    const router = await upstream(body, { times: 1 });
    const said = [];
    const waits = [];
    const relay = await startSeatRelay({ baseUrl: `${router.url}/api/v1`, key: FAKE_KEY, agentKey: 'agent', seatModels: [MODEL], ownerOf: mine, onBusy: busyNotice((l) => said.push(l)), sleep: async (ms) => { waits.push(ms); } });
    try {
      const got = await post(relay.base, '/responses', { authorization: 'Bearer agent' }, { model: MODEL, input: 'hi' });
      assert.equal(got.status, 200);
      assert.deepEqual(waits, [3000]);
      assert.deepEqual(said, [BUSY_LINE], JSON.stringify(body));
    } finally {
      await relay.close();
      await router.close();
    }
  }
});

test('the lane relay (Claude Code) says the seat\'s number too, with the same wait', async () => {
  const router = await upstream({ type: 'error', ...limitAnswer(3) }, { times: 1 });
  const said = [];
  const waits = [];
  const relay = await startLaneRelay({ seatBase: router.url, key: FAKE_KEY, seatModels: ['m'], fallback: 'm', token: 't', ownerOf: mine, onBusy: busyNotice((l) => said.push(l)), sleep: async (ms) => { waits.push(ms); } });
  try {
    const got = await post(relay.base, '/v1/messages', { 'x-hyai-relay': 't' }, { model: 'm', messages: [] });
    assert.equal(got.status, 200);
    assert.deepEqual(waits, [3000]);
    assert.deepEqual(said, ['Your seat runs 3 requests at once. The next one starts when one of them is done.']);
  } finally {
    await relay.close();
    await router.close();
  }
});

test('the router relay (Hermes) passes the 429 on as it came and says the seat\'s number', async () => {
  const router = await upstream(limitAnswer(6));
  const said = [];
  const relay = await startRouterRelay({ baseUrl: `${router.url}/api/v1`, key: FAKE_KEY, agentKey: 'agent', ownerOf: mine, onBusy: busyNotice((l) => said.push(l)) });
  try {
    const got = await post(relay.base, '/chat/completions', { authorization: 'Bearer agent' }, { model: 'm' });
    assert.equal(got.status, 429);
    assert.equal(got.headers['retry-after'], '3');
    assert.deepEqual(JSON.parse(got.body), limitAnswer(6), 'the agent gets the router\'s answer whole');
    assert.deepEqual(said, [LIMIT_6]);
  } finally {
    await relay.close();
    await router.close();
  }
});

test('the seats of a key carry the number the router gave for the key; a number of the seat\'s own wins', () => {
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [SEAT], requests_at_once: 6 }), [{ ...SEAT, requests_at_once: 6 }]);
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [{ ...SEAT, requests_at_once: 3 }], requests_at_once: 6 }), [{ ...SEAT, requests_at_once: 3 }]);
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [SEAT] }), [SEAT], 'an older platform: the seats as they came');
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [SEAT], requests_at_once: null }), [SEAT], 'no limit');
  assert.deepEqual(seatsOf({ kind: 'payg', seats: [SEAT], requests_at_once: 0 }), [SEAT]);
  assert.equal(seatsOf({ kind: 'seat', tier: 'Blast', models: [MODEL], requests_at_once: 6 })[0].requests_at_once, 6, 'a seat key');
  assert.ok(!('requests_at_once' in seatsOf({ kind: 'seat', tier: 'Blast', models: [MODEL] })[0]));
});

test('the seat\'s line says the number when the router gives one, and nothing about it without', () => {
  const [line] = seatNotes([{ ...SEAT, requests_at_once: 6 }]);
  assert.equal(line, `Blast: seat (Blast): ${MODEL} runs on a seat in this session, prepaid. Up to 6 requests at once. Any other model is pay as you go from your credits.`);
  assert.match(seatNotes([{ ...SEAT, requests_at_once: 1 }])[0], /prepaid\. Up to 1 request at once\. Any other/);
  assert.match(seatNotes([{ ...SEAT, requests_at_once: 6 }], { inSession: false })[0], /in a coding session, prepaid\. Up to 6 requests at once\./);
  assert.match(seatNotes([{ ...SEAT, requests_at_once: 6 }, { ...SEAT, id: 9, requests_at_once: 6 }])[0], /^Blast: 2 seats \(Blast\): .* prepaid\. Up to 6 requests at once\. /);
  for (const seats of [[SEAT], [{ ...SEAT, requests_at_once: null }], [{ ...SEAT, requests_at_once: 0 }], [{ ...SEAT, requests_at_once: 6 }, { ...SEAT, id: 9, requests_at_once: 3 }], [{ ...SEAT, requests_at_once: 6 }, { ...SEAT, id: 9 }]]) {
    assert.doesNotMatch(seatNotes(seats)[0], /at once/, JSON.stringify(seats));
  }
  assert.deepEqual(describeSeats([{ ...SEAT, requests_at_once: 6 }]), [`seat    = Blast | ${MODEL} | active | up to 6 requests at once`]);
  assert.deepEqual(describeSeats([{ ...SEAT, requests_at_once: 1 }]), [`seat    = Blast | ${MODEL} | active | up to 1 request at once`]);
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

test('GET /blast/me with requests_at_once: the start of a session, doctor and whoami show the number with the seat', async () => {
  const got = await shown({ kind: 'payg', models: SEAT.models, seats: [SEAT], requests_at_once: 6 });
  assert.match(got.started, /^hyai code: Blast: seat \(Blast\): .* runs on a seat in this session, prepaid\. Up to 6 requests at once\. This session lists that model only\. /m);
  assert.match(got.checked, /^pass {2}Blast: seat \(Blast\): .* runs on a seat in a coding session, prepaid\. Up to 6 requests at once\. /m);
  assert.match(got.who, /^seat {4}= Blast \| .* \| active \| up to 6 requests at once$/m);
});

test('GET /blast/me without requests_at_once, or with null (no limit, an older platform): every place is as it was', async () => {
  for (const blast of [{ kind: 'payg', models: SEAT.models, seats: [SEAT] }, { kind: 'payg', models: SEAT.models, seats: [SEAT], requests_at_once: null }]) {
    const got = await shown(blast);
    assert.match(got.started, /^hyai code: Blast: seat \(Blast\): .* runs on a seat in this session, prepaid\. This session lists that model only\. /m);
    assert.match(got.checked, /^pass {2}Blast: seat \(Blast\): .* runs on a seat in a coding session, prepaid\. Any other model is pay as you go from your credits\.$/m);
    assert.match(got.who, /^seat {4}= Blast \| .* \| active$/m);
    assert.doesNotMatch(`${got.started}${got.checked}${got.who}`, /at once/);
  }
});
