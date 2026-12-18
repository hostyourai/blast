import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { code, run } from '../src/commands/code.js';
import { lookupSeats, startOnSeat } from '../src/blast.js';
import { parse } from '../src/cli.js';
import { setSetting } from '../src/settings.js';
import { FAKE_KEY, cleanup, fakeBin, fixtureRows, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// A seat holder never pays per token by accident (review of 17 Dec 2026): a seat
// lookup that fails is not "no seat". The launch says so and stops; without a confirmed answer
// pay as you go only with --pay-as-you-go (18 Dec 2026: the stored opt-in pay_as_you_go_fallback
// was given for "no seat", not for "no answer", so it no longer counts here).

const BASE = 'https://hostyourai.com/api/v1';
const FLASH = 'deepseek-ai/DeepSeek-V4.1-Flash';
const SEAT = { id: 8, plan: 'blast', status: 'active', models: [FLASH], allowance: null };
const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('the seat lookup: an answer is seats or none, a failure is a failure, retried once', async () => {
  const quick = { sleep: async () => {} };
  assert.deepEqual((await lookupSeats(BASE, FAKE_KEY, { ...quick, fetchImpl: async () => json({ kind: 'payg', seats: [SEAT] }) })).seats.map((s) => s.id), [8]);
  // Blast is not on there (404, 405), or the key is not taken (401: the model list then says why):
  // no seat. A 403 is no answer about the key (review of 17 Dec 2026, pay-consent.test.js).
  for (const status of [404, 405, 401]) {
    const got = await lookupSeats(BASE, FAKE_KEY, { ...quick, fetchImpl: async () => json({}, status) });
    assert.deepEqual([got.ok, got.seats], [true, []], String(status));
  }
  assert.equal((await lookupSeats(BASE, FAKE_KEY, { ...quick, fetchImpl: async () => json({}, 403) })).ok, false);
  // A 5xx, a timeout, no network or an answer that is no JSON: not answered.
  let asked = 0;
  const down = await lookupSeats(BASE, FAKE_KEY, { ...quick, fetchImpl: async () => { asked += 1; return json({}, 502); } });
  assert.deepEqual([down.ok, down.reason, asked], [false, 'HTTP 502', 2], 'asked twice, then it failed');
  const offline = await lookupSeats(BASE, FAKE_KEY, { ...quick, fetchImpl: async () => { throw Object.assign(new Error('x'), { cause: { code: 'ECONNRESET' } }); } });
  assert.deepEqual([offline.ok, offline.reason], [false, 'ECONNRESET']);
  const garbled = await lookupSeats(BASE, FAKE_KEY, { ...quick, fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } }) });
  assert.equal(garbled.ok, false);
  // The second try answers: the seats count.
  let n = 0;
  const later = await lookupSeats(BASE, FAKE_KEY, { ...quick, fetchImpl: async () => { n += 1; return n === 1 ? json({}, 503) : json({ kind: 'payg', seats: [SEAT] }); } });
  assert.deepEqual([later.ok, later.seats.length], [true, 1]);
  // A router of your own has no seats: nothing is asked.
  let team = 0;
  assert.deepEqual(await lookupSeats('https://acme.route.hostyourai.com/v1', 'hyr-x', { fetchImpl: async () => { team += 1; } }), { ok: true, me: null, seats: [] });
  assert.equal(team, 0);
});

test('a seat whose model is not on the list: the launch stops, also when pay as you go is the stored choice', () => {
  const plan = { main: { id: 'Qwen/Qwen3.8-27B', reason: 'best available' }, small: { id: 'Qwen/Qwen3.8-27B' }, models: [{ id: 'Qwen/Qwen3.8-27B' }] };
  const seats = [{ ...SEAT, models: ['acme/not-listed'] }];
  for (const settings of [{}, { pay_as_you_go_fallback: 'on' }]) {
    const stopped = startOnSeat(plan, seats, settings);
    assert.equal(stopped.plan, plan);
    assert.equal(stopped.note, null);
    assert.match(stopped.stop, /^Your Blast seat's model \(acme\/not-listed\) is not on this key's model list right now, so nothing started: on a seat every request runs on the seat's model\.$/);
  }
});

async function launch(routerOpts, { args = [], setup = () => {}, command = code } = {}) {
  const router = await mockRouter(routerOpts);
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  env.HYAI_AGENT_BIN = fakeBin(env, command === run ? args[0] : 'opencode');
  setup(env);
  const { calls, spawnImpl } = recordSpawn(0);
  const err = sink();
  try {
    const status = await command(args, { env, err, spawnImpl, seatLookupSleep: async () => {} });
    return { status, calls, err: err.text(), seen: router.seen, env };
  } catch (e) {
    return { error: e, calls, err: err.text(), seen: router.seen, env };
  } finally {
    await router.close();
    cleanup(env);
  }
}

test('a seat lookup that fails stops the launch before anything starts, and says how to go on pay as you go', async () => {
  const got = await launch({ blastStatus: 502 });
  assert.ok(got.error, 'the launch stopped');
  assert.match(got.error.message, /^Could not look up your Blast seat at HostYourAI \(HTTP 502\)\. Nothing started, so nothing ran pay as you go by accident\. Try again in a moment, or start pay as you go on purpose: hyai --pay-as-you-go$/);
  assert.equal(got.calls.length, 0, 'no agent');
  assert.ok(!got.seen.some((r) => r.url.endsWith('/models')), 'not even the model list');
  // Named agent: the command names it.
  const named = await launch({ blastStatus: 500 }, { command: run, args: ['opencode'] });
  assert.match(named.error.message, /start pay as you go on purpose: hyai run opencode --pay-as-you-go$/);
});

test('--pay-as-you-go is the one way a launch goes on without a confirmed seat answer; the stored opt-in is not', async () => {
  const flagged = await launch({ blastStatus: 502 }, { args: ['--pay-as-you-go'] });
  assert.equal(flagged.status, 0);
  assert.ok(!flagged.seen.some((r) => r.url.endsWith('/blast/me')), 'the seat is not even asked for');
  // The stored opt-in was given for "no seat", not for "no answer" (18 Dec 2026).
  const opted = await launch({ blastStatus: 502 }, { setup: (env) => setSetting('pay_as_you_go_fallback', 'on', env) });
  assert.match(opted.error.message, /^Could not look up your Blast seat at HostYourAI \(HTTP 502\)\. Nothing started.+hyai --pay-as-you-go$/);
  assert.equal(opted.calls.length, 0, 'no agent');
  // `hyai --pay-as-you-go` alone is a launch, like `hyai -c`.
  assert.deepEqual(parse(['--pay-as-you-go']), { command: 'code', args: ['--pay-as-you-go'] });
});

test('a seat whose model is not listed stops the launch too, also with the opt-in', async () => {
  // The router lists the seat's model, but it cannot call tools: no agent model, so not on the list.
  const rows = [...fixtureRows().filter((r) => !r.id.startsWith('acme/')), { id: 'acme/gone-model', available: true, supports_tools: false }];
  const blast = { kind: 'payg', seats: [{ ...SEAT, models: ['acme/gone-model'] }] };
  const stopped = await launch({ rows, blast });
  assert.match(stopped.error.message, /^Your Blast seat's model \(acme\/gone-model\) is not on this key's model list right now, so nothing started: .+ Try again in a moment, or start pay as you go on purpose: hyai --pay-as-you-go$/);
  assert.equal(stopped.calls.length, 0);
  const opted = await launch({ rows, blast }, { setup: (env) => setSetting('pay_as_you_go_fallback', 'on', env) });
  assert.match(opted.error.message, /^Your Blast seat's model \(acme\/gone-model\) is not on this key's model list right now, so nothing started/);
  assert.equal(opted.calls.length, 0);
});

test('T3: a failed seat lookup stops it too, and the app never gets pay as you go providers for a seat holder unasked', async () => {
  const failed = await launch({ blastStatus: 503 }, { command: run, args: ['t3', '--port', '4000'] });
  assert.match(failed.error.message, /Could not look up your Blast seat at HostYourAI \(HTTP 503\).+hyai run t3 --pay-as-you-go$/);
  assert.equal(failed.calls.length, 0);

  // The app on this Mac, a seat, no opt-in: no providers in the app; the session runs on the seat
  // as an environment the app shows.
  const WARM = 'deepseek-ai/DeepSeek-V4.1-Flash';
  const router = await mockRouter({ blast: { kind: 'payg', seats: [{ ...SEAT, models: [WARM] }] } });
  const app = path.join(tempEnv().HOME, 'T3 Code.app');
  fs.mkdirSync(app, { recursive: true });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_T3_APP: app, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 't3', 't3 v0.1.7');
    const { calls, spawnImpl } = recordSpawn(0);
    const err = sink();
    let paired = 0;
    const status = await run(['t3'], { env, err, spawnImpl, desktopImpl: async () => { paired += 1; return true; }, appRunImpl: async () => ({ status: 0, stdout: '' }) });
    assert.equal(status, 0);
    assert.equal(calls.length, 1, 'the T3 server of this session runs here');
    assert.ok(calls[0].options.env.OPENCODE_CONFIG && fs.readFileSync(calls[0].options.env.OPENCODE_CONFIG, 'utf8').includes('x-blast-session'), 'on the seat');
    assert.ok(!fs.existsSync(path.join(env.HOME, '.t3', 'userdata', 'settings.json')), 'the app got no providers');
    assert.match(err.text(), /^hyai code: Blast: T3 Code's app keeps the providers hyai adds after this session, where they would be paid per token, so this session runs on your seat as an environment in the app instead\. Providers in the app, pay as you go: hyai run t3 --pay-as-you-go$/m);
  } finally {
    await router.close();
    cleanup(env);
    fs.rmSync(path.dirname(app), { recursive: true, force: true });
  }
});
