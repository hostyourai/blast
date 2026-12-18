import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { main } from '../src/cli.js';
import { lookupSeats } from '../src/blast.js';
import { machineFile, machineId } from '../src/machine.js';
import { startLaneRelay } from '../src/lane-relay.js';
import { startRouterRelay } from '../src/router-relay.js';
import { ONE_MACHINE_NOTICE, seatSignals } from '../src/seat-signals.js';
import { setSetting } from '../src/settings.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// One seat, one machine, and a seat that ends (review of 17 Dec 2026):
//   1. GET /blast/me names this install (x-blast-machine), so the router picks the seat this
//      machine already holds; the id is made before the lookup.
//   2. `x-blast-notice: one_machine` (on /blast/me as `notice`, on an answer as a header): one calm
//      line, once per launch. A 409 seat_one_machine: one line on how to move the seat, the session
//      ends, never pay as you go.
//   3. A 402 seat_ended mid-session: the router's message once, the session ends, never credits.

const SEAT = { id: 8, plan: 'blast', status: 'active', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], allowance: null };
const ENDED = 'This Blast seat has ended. Renew it in the HostYourAI app under Blast.';
const ONE_MACHINE = 'This Blast seat is already at work on another machine.';

test('the seat lookup names this install, made before the lookup, the same id on the session', async () => {
  const router = await mockRouter({ blast: { kind: 'payg', seats: [SEAT] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 'opencode');
    assert.equal(fs.existsSync(machineFile(env)), false, 'no id yet');
    assert.equal(await main([], { program: 'blast', env, out: sink(), err: sink(), spawnImpl: recordSpawn(0).spawnImpl }), 0);
    const id = machineId(env);
    const lookup = router.seen.find((r) => r.url.endsWith('/blast/me'));
    assert.equal(lookup.machine, id, 'the lookup names the install');
    assert.equal(lookup.session, undefined, 'without a session yet');
    assert.equal(router.seen.find((r) => r.url.endsWith('/blast/runs/end')).machine, id);
    // The lookup on its own sends it when given, also without a session.
    const seen = [];
    await lookupSeats('https://hostyourai.com/api/v1', FAKE_KEY, { machine: 'b'.repeat(32), fetchImpl: async (url, init) => { seen.push(init.headers); return { ok: true, status: 200, json: async () => ({ kind: 'payg', seats: [] }) }; } });
    assert.equal(seen[0]['x-blast-machine'], 'b'.repeat(32));
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('a seat in use on another machine: one calm line at the start, once, and the session starts', async () => {
  const router = await mockRouter({ blast: { kind: 'payg', seats: [SEAT], notice: 'one_machine' } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 'opencode');
    const err = sink();
    assert.equal(await main([], { program: 'blast', env, out: sink(), err, spawnImpl: recordSpawn(0).spawnImpl }), 0);
    assert.equal(ONE_MACHINE_NOTICE, 'This seat is in use on another machine. One seat runs on one machine; the other machine stops in a day.');
    assert.equal(err.text().split(ONE_MACHINE_NOTICE).length - 1, 1, err.text());
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('the signals of one launch: the notice once, a refusal or an ended seat stops the session once, with one line after it', () => {
  const said = [];
  const stops = [];
  const s = seatSignals((line) => said.push(line), { appUrl: 'https://hostyourai.com/blast' });
  s.bind((signal) => stops.push(signal));
  s.onSeat({ kind: 'notice' });
  s.onSeat({ kind: 'notice' });
  assert.deepEqual(said, [ONE_MACHINE_NOTICE]);
  assert.equal(s.stopLine(), null);
  s.onSeat({ kind: 'seat_ended', message: `${ENDED}\u001b[31m\nsecond line` });
  s.onSeat({ kind: 'seat_ended', message: ENDED });
  s.onSeat({ kind: 'seat_one_machine', message: ONE_MACHINE });
  assert.deepEqual(stops, ['SIGTERM'], 'the agent is stopped once');
  assert.equal(s.stopLine(), `${ENDED} second line`, 'the router\'s message, on one line, without escapes; the first reason stays');
  const other = seatSignals(() => {}, { appUrl: 'https://hostyourai.com/blast' });
  other.onSeat({ kind: 'seat_one_machine', message: ONE_MACHINE });
  assert.match(other.stopLine(), /^Your Blast seat runs on another machine, so this session stopped here\. To move it: stop the session on the other machine, then run hyai code here again; or add a seat at https:\/\/hostyourai\.com\/blast\.$/);
  assert.doesNotMatch(`${s.stopLine()} ${other.stopLine()}`, /pay as you go|credits/);
});

/** An upstream router that answers every request with `status`, `body` and `headers`. */
async function upstream(status, body, headers = {}) {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

function post(base, p, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(`${base}${p}`);
    const req = http.request(u, { method: 'POST', headers: { host: u.host, 'content-type': 'application/json', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('both relays pass the notice header, a 409 seat_one_machine and a 402 seat_ended on as they came, and tell the launch', async () => {
  for (const [status, body, headers, expected] of [
    [200, { ok: true }, { 'x-blast-notice': 'one_machine' }, { kind: 'notice' }],
    [409, { error: { code: 'seat_one_machine', message: ONE_MACHINE } }, {}, { kind: 'seat_one_machine', message: ONE_MACHINE }],
    [402, { error: { code: 'seat_ended', message: ENDED } }, {}, { kind: 'seat_ended', message: ENDED }],
    [402, { error: { code: 'insufficient_credit', message: 'no' } }, {}, null],
  ]) {
    const seat = await upstream(status, body, headers);
    const got = [];
    const onSeat = (signal) => got.push(signal);
    const lane = await startLaneRelay({ seatBase: seat.url, key: FAKE_KEY, seatModels: ['m'], fallback: 'm', token: 't', ownerOf: async () => process.getuid(), onBusy: () => {}, onSeat });
    const relay = await startRouterRelay({ baseUrl: `${seat.url}/api/v1`, key: FAKE_KEY, agentKey: 'agent', ownerOf: async () => process.getuid(), onBusy: () => {}, onSeat });
    try {
      for (const answer of [await post(lane.base, '/v1/messages', { 'x-hyai-relay': 't' }, { model: 'm', messages: [] }), await post(relay.base, '/chat/completions', { authorization: 'Bearer agent' }, { model: 'm' })]) {
        assert.equal(answer.status, status);
        assert.deepEqual(JSON.parse(answer.body), body, 'the agent gets it as it came');
        if (headers['x-blast-notice']) assert.equal(answer.headers['x-blast-notice'], 'one_machine');
      }
      assert.deepEqual(got, expected ? [expected, expected] : [], JSON.stringify(body));
    } finally {
      await lane.close();
      await relay.close();
      await seat.close();
    }
  }
});

/** A spawn whose agent runs until it is stopped, and tells `whenRunning` it started. */
function runningSpawn(whenRunning) {
  const kills = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.kill = (signal) => {
      kills.push(signal);
      setImmediate(() => child.emit('exit', null, signal));
    };
    setImmediate(() => whenRunning(child));
    return child;
  };
  return { kills, spawnImpl };
}

test('a seat that ends mid-session through a relay: the agent stops, the router\'s message once, nothing on credits', async () => {
  const router = await mockRouter({ blast: { kind: 'payg', seats: [SEAT] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 'claude', '2.1.0');
    fs.writeFileSync(path.join(env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'someone@example.com' } }));
    // Through the seat relay (seat-relay.js, every seat session since 18 Dec 2026) and through the
    // lane relay (the own login next to the seat, BLAST_OWN_LOGIN=1).
    for (const lane of [false, true]) {
      env.BLAST_OWN_LOGIN = lane ? '1' : '0';
      for (const [signal, line] of [
        [{ kind: 'seat_ended', message: ENDED }, ENDED],
        [{ kind: 'seat_one_machine', message: ONE_MACHINE }, 'Your Blast seat runs on another machine, so this session stopped here. To move it: stop the session on the other machine, then run blast here again; or add a seat at '],
        [{ kind: 'seat_conflict', message: 'This seat already runs an agent, and a seat runs one at a time.' }, 'This seat already runs an agent, and a seat runs one at a time.'],
      ]) {
        let relayOpts = null;
        const laneRelayImpl = async (opts) => {
          relayOpts = opts;
          return { base: 'http://127.0.0.1:5999', token: opts.token, stateFile: opts.stateFile, close: async () => {} };
        };
        const seatRelayImpl = async (opts) => {
          relayOpts = opts;
          return { base: 'http://127.0.0.1:5998/v1', token: 'relay', close: async () => {} };
        };
        const { kills, spawnImpl } = runningSpawn(() => { relayOpts.onSeat(signal); relayOpts.onSeat(signal); });
        const err = sink();
        const status = await main(['run', 'claude'], { program: 'blast', env, out: sink(), err, spawnImpl, laneRelayImpl, seatRelayImpl });
        assert.equal(status, 1, 'the session ended, not by the person');
        assert.deepEqual(kills, ['SIGTERM']);
        assert.equal(err.text().split(line).length - 1, 1, err.text());
        assert.doesNotMatch(err.text().slice(err.text().indexOf(line)), /pay as you go|credits/);
      }
    }
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('a lookup answered 409 seat_one_machine or 402 seat_ended stops the launch with one line, also with the pay as you go opt-in', async () => {
  for (const [blastStatus, code, expected] of [[409, 'seat_one_machine', /^Your Blast seat runs on another machine, so nothing started here\. To move it: stop the session on the other machine, then run blast here again; or add a seat at http:\/\/127\.0\.0\.1:\d+\/blast\.$/], [402, 'seat_ended', new RegExp(`^${ENDED.replace(/\./g, '\\.')}$`)]]) {
    const router = await mockRouter({ blastStatus, blastBody: { error: { code, message: code === 'seat_ended' ? ENDED : ONE_MACHINE } } });
    const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
    try {
      env.HYAI_AGENT_BIN = fakeBin(env, 'opencode');
      setSetting('pay_as_you_go_fallback', 'on', env);
      const { calls, spawnImpl } = recordSpawn(0);
      const err = await main([], { program: 'blast', env, out: sink(), err: sink(), spawnImpl }).catch((e) => e);
      assert.ok(err instanceof Error, code);
      assert.match(err.message, expected);
      assert.equal(calls.length, 0, 'nothing started');
      assert.equal(router.seen.filter((r) => r.url.endsWith('/blast/me')).length, 1, 'asked once: an answer, not a failure');
    } finally {
      cleanup(env);
      await router.close();
    }
  }
});

// An agent that ignores the stop (second read of 18 Dec 2026): after a short grace it is ended,
// so blast never waits on it while the relay answers every retry with the stop.
test('the seat\'s stop ends an agent that ignores SIGTERM after a grace period', async (t) => {
  const { runChild } = await import('../src/commands/code.js');
  // The grace timer is unref'd so it never keeps blast alive; the fake children hold no handle,
  // so without this the event loop drains before the grace runs out and the test is cancelled.
  const hold = setInterval(() => {}, 1000);
  t.after(() => clearInterval(hold));
  const kills = [];
  let stop = null;
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.kill = (signal) => {
      kills.push(signal);
      if (signal === 'SIGKILL') setImmediate(() => child.emit('exit', null, signal));
    };
    setImmediate(() => stop('SIGTERM'));
    return child;
  };
  const status = await runChild(spawnImpl, { command: 'agent', args: [], env: {} }, (fn) => { stop = fn; }, { graceMs: 20 });
  assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);
  assert.equal(status, 1);
  // One that stops on SIGTERM gets nothing more.
  const kills2 = [];
  let stop2 = null;
  const polite = () => {
    const child = new EventEmitter();
    child.kill = (signal) => { kills2.push(signal); setImmediate(() => child.emit('exit', null, signal)); };
    setImmediate(() => stop2('SIGTERM'));
    return child;
  };
  await runChild(polite, { command: 'agent', args: [], env: {} }, (fn) => { stop2 = fn; }, { graceMs: 20 });
  await new Promise((ok) => setTimeout(ok, 60));
  assert.deepEqual(kills2, ['SIGTERM']);
});
