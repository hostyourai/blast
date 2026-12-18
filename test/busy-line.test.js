import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { BUSY_LINE, busyNotice, isInLine } from '../src/busy.js';
import { seatNotes, describeSeats } from '../src/blast.js';
import { startLaneRelay } from '../src/lane-relay.js';
import { startRouterRelay } from '../src/router-relay.js';
import * as hermes from '../src/adapters/hermes.js';
import { code, run } from '../src/commands/code.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// Blast is unlimited (17 Dec 2026): no slow lane, no pause. When a box is busy the
// heaviest seats wait in line: the router answers 429 with the code in_line, and the person reads
// one sentence, "Busy right now, you are in line.", at the start and from a relay, at most once a
// minute. The slow-lane texts of the weekly allowance are gone.

const IN_LINE = { type: 'error', error: { type: 'rate_limit_error', code: 'in_line', message: BUSY_LINE } };
const OTHER = { type: 'error', error: { type: 'rate_limit_error', code: 'seat_parallel_limit', message: 'one at a time' } };
const SEAT = { id: 8, plan: 'blast', status: 'active', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], allowance: null };

test('in_line is a 429 whose error code says so, in either error shape; nothing else is', () => {
  assert.equal(BUSY_LINE, 'Busy right now, you are in line.');
  assert.equal(isInLine(429, IN_LINE), true);
  assert.equal(isInLine(429, { error: { code: 'in_line', message: BUSY_LINE } }), true, 'the OpenAI shape');
  assert.equal(isInLine(429, OTHER), false);
  assert.equal(isInLine(503, IN_LINE), false);
  assert.equal(isInLine(429, null), false);
});

test('the busy line is said at most once a minute', () => {
  let t = 0;
  const said = [];
  const busy = busyNotice((line) => said.push(line), { now: () => t });
  busy();
  t = 30_000;
  busy();
  t = 59_999;
  busy();
  t = 60_000;
  busy();
  assert.deepEqual(said, [BUSY_LINE, BUSY_LINE]);
});

test('the slow lane texts are gone from the start of a session and from whoami', () => {
  const used = { id: 8, tier: { id: 'dsflash', name: 'DeepSeek Flash' }, models: ['m'], allowance: { used_tokens: 100, limit_tokens: 100, exhausted: true, resets_at: '2026-12-21T14:00:00Z' } };
  assert.doesNotMatch(seatNotes([used], { timeZone: 'UTC' })[0], /slow lane|pause/);
  assert.doesNotMatch(describeSeats([used]).join('\n'), /slow lane/);
});

async function launchWith(blast) {
  const router = await mockRouter({ blast });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env);
    const err = sink();
    assert.equal(await code([], { env, err, spawnImpl: recordSpawn(0).spawnImpl }), 0);
    return err.text();
  } finally {
    cleanup(env);
    await router.close();
  }
}

test('at the start: one line when the router says this seat is in line, nothing when it is not', async () => {
  assert.match(await launchWith({ kind: 'payg', seats: [SEAT], in_line: true }), /^hyai code: Busy right now, you are in line\.$/m);
  assert.doesNotMatch(await launchWith({ kind: 'payg', seats: [SEAT], in_line: false }), /Busy right now/);
});

/** A seat that answers every request with `status` and `body`. */
/** Answers `status` with `body` (the first `times` requests; after that 200). */
async function upstream(status, body, { times = Infinity } = {}) {
  let n = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    n += 1;
    if (n > times) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '3' });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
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

test('the lane relay: an in_line 429 from the seat is waited on and asked again by the relay, with the line once a minute; another 429 goes back as it was', async () => {
  // Claude Code would retry a 429 itself, but blind to Retry-After and in its own words; since
  // 18 Dec 2026 the relays wait in line themselves (seat-relay.js), like for Codex.
  const inLineOnce = await upstream(429, IN_LINE, { times: 1 });
  const said = [];
  const waits = [];
  const relay = await startLaneRelay({ seatBase: inLineOnce.url, key: FAKE_KEY, seatModels: ['m'], fallback: 'm', token: 't', ownerOf: async () => process.getuid(), onBusy: busyNotice((l) => said.push(l)), sleep: async (ms) => { waits.push(ms); } });
  try {
    const got = await post(relay.base, '/v1/messages', { 'x-hyai-relay': 't' }, { model: 'm', messages: [] });
    assert.equal(got.status, 200, 'Claude Code gets the answer, not the 429');
    assert.deepEqual(waits, [3000], 'what the router asked');
    assert.equal(said.length, 1);
  } finally {
    await relay.close();
    await inLineOnce.close();
  }
  const other = await upstream(429, OTHER);
  const quiet = [];
  const plain = await startLaneRelay({ seatBase: other.url, key: FAKE_KEY, seatModels: ['m'], fallback: 'm', token: 't', ownerOf: async () => process.getuid(), onBusy: busyNotice((l) => quiet.push(l)), sleep: async () => { throw new Error('no wait for another 429'); } });
  try {
    const got = await post(plain.base, '/v1/messages', { 'x-hyai-relay': 't' }, { model: 'm', messages: [] });
    assert.equal(got.status, 429);
    assert.equal(got.headers['retry-after'], '3', 'Claude Code waits what the router asks');
    assert.deepEqual(JSON.parse(got.body), OTHER);
    assert.equal(quiet.length, 0);
  } finally {
    await plain.close();
    await other.close();
  }
});

test('the router relay (Hermes) says it too; Hermes hands the relay the line', async () => {
  const router = await upstream(429, { error: { code: 'in_line', message: BUSY_LINE } });
  const said = [];
  const relay = await startRouterRelay({ baseUrl: `${router.url}/api/v1`, key: FAKE_KEY, agentKey: 'agent', ownerOf: async () => process.getuid(), onBusy: () => said.push(BUSY_LINE) });
  try {
    const got = await post(relay.base, '/chat/completions', { authorization: 'Bearer agent' }, { model: 'm' });
    assert.equal(got.status, 429);
    assert.match(got.body, /in_line/);
    assert.deepEqual(said, [BUSY_LINE]);
  } finally {
    await relay.close();
    await router.close();
  }
  let given = null;
  const onBusy = () => {};
  await hermes.startSession({ bin: '/nowhere/hermes', config: { baseUrl: 'https://hostyourai.com/api/v1', model: 'm' }, key: FAKE_KEY, args: [], env: {}, telemetry: null, onBusy, relayImpl: async (o) => { given = o; return { base: 'x' }; } });
  assert.equal(given.onBusy, onBusy);
});

// Review of the unlimited Blast CLI (17 Dec 2026): a 429 is read for in_line, but the agent gets
// it whole, however large; a 429 that breaks off mid-body ends the agent's request instead of
// leaving it open; and the busy line of the start and of the relay are one line a minute.

/** An upstream that answers 429 with `body`, or, with `breakOff`, sends part of it and drops the connection. */
async function upstreamRaw(body, { breakOff = false } = {}) {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3', 'content-length': String(Buffer.byteLength(body)) });
    if (breakOff) {
      res.write(body.slice(0, 1000));
      setTimeout(() => res.socket.destroy(), 20);
    } else res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

/** A POST that settles within `ms`, or says it hung. */
function postWithin(ms, ...args) {
  return Promise.race([post(...args).then((r) => ({ ...r, hung: false }), (e) => ({ error: e, hung: false })), new Promise((r) => setTimeout(() => r({ hung: true }), ms))]);
}

test('a 429 larger than what is read for in_line reaches the agent whole, through both relays', async () => {
  const body = JSON.stringify({ error: { code: 'other', message: 'x'.repeat(70000) } });
  const seat = await upstreamRaw(body);
  const lane = await startLaneRelay({ seatBase: seat.url, key: FAKE_KEY, seatModels: ['m'], fallback: 'm', token: 't', ownerOf: async () => process.getuid(), onBusy: () => {} });
  const relay = await startRouterRelay({ baseUrl: `${seat.url}/api/v1`, key: FAKE_KEY, agentKey: 'agent', ownerOf: async () => process.getuid(), onBusy: () => {} });
  try {
    const viaLane = await post(lane.base, '/v1/messages', { 'x-hyai-relay': 't' }, { model: 'm', messages: [] });
    assert.equal(viaLane.status, 429);
    assert.equal(viaLane.body.length, body.length);
    assert.equal(viaLane.body, body);
    const viaRouter = await post(relay.base, '/chat/completions', { authorization: 'Bearer agent' }, { model: 'm' });
    assert.equal(viaRouter.status, 429);
    assert.equal(viaRouter.body, body);
  } finally {
    await lane.close();
    await relay.close();
    await seat.close();
  }
});

test('a 429 that breaks off mid-body ends the agent\'s request instead of leaving it open', async () => {
  const body = JSON.stringify({ error: { code: 'in_line', message: 'y'.repeat(5000) } });
  const seat = await upstreamRaw(body, { breakOff: true });
  const lane = await startLaneRelay({ seatBase: seat.url, key: FAKE_KEY, seatModels: ['m'], fallback: 'm', token: 't', ownerOf: async () => process.getuid(), onBusy: () => {} });
  const relay = await startRouterRelay({ baseUrl: `${seat.url}/api/v1`, key: FAKE_KEY, agentKey: 'agent', ownerOf: async () => process.getuid(), onBusy: () => {} });
  try {
    const viaLane = await postWithin(3000, lane.base, '/v1/messages', { 'x-hyai-relay': 't' }, { model: 'm', messages: [] });
    assert.equal(viaLane.hung, false, 'the lane relay left the request open');
    const viaRouter = await postWithin(3000, relay.base, '/chat/completions', { authorization: 'Bearer agent' }, { model: 'm' });
    assert.equal(viaRouter.hung, false, 'the router relay left the request open');
  } finally {
    await lane.close();
    await relay.close();
    await seat.close();
  }
});

test('the busy line of the start and the first busy answer of the relay are one line', async () => {
  const router = await mockRouter({ blast: { kind: 'payg', seats: [SEAT], in_line: true } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 'claude', '2.1.0');
    fs.writeFileSync(path.join(env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'someone@example.com' } }));
    const laneRelayImpl = async (opts) => {
      opts.onBusy();
      return { base: 'http://127.0.0.1:5999', token: opts.token, stateFile: opts.stateFile, close: async () => {} };
    };
    const seatRelayImpl = async (opts) => {
      opts.onBusy();
      return { base: 'http://127.0.0.1:5998/v1', token: 'relay', close: async () => {} };
    };
    // The seat relay (every seat session), and the lane relay (the own login on opt-in).
    for (const own of ['0', '1']) {
      env.BLAST_OWN_LOGIN = own;
      const err = sink();
      assert.equal(await run(['claude'], { env, err, spawnImpl: recordSpawn(0).spawnImpl, laneRelayImpl, seatRelayImpl }), 0);
      assert.equal(err.text().split(BUSY_LINE).length - 1, 1, err.text());
    }
  } finally {
    cleanup(env);
    await router.close();
  }
});
