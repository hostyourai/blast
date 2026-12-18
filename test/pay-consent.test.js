import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../src/cli.js';
import { lookupSeats, modelsNamed, startOnSeat } from '../src/blast.js';
import { mergeSettings } from '../src/adapters/t3.js';
import { pickAgent } from '../src/first-run.js';
import { setSetting } from '../src/settings.js';
import { FAKE_KEY, cleanup, fakeBin, fixtureRows, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// Review of the unlimited Blast CLI (17 Dec 2026), principle 3: spending pay-as-you-go credits
// needs consent on every path. Without it the launch stops with one line that says how to opt in:
// on an answer of /blast/me that is no seat answer, on no seat under blast, on a seat without a
// model, on a saved model or --model outside the seat, on Pi inside T3 and on agy, which cannot
// carry the seat. Since 18 Dec 2026 the stored opt-in (pay_as_you_go_fallback) counts only where
// there is no seat to run on (no seat under blast, an agent that cannot carry it); a failed
// lookup and anything on a seat need --pay-as-you-go for this one launch.

const BASE = 'https://hostyourai.com/api/v1';
const FLASH = 'deepseek-ai/DeepSeek-V4.1-Flash';
const QWEN = 'Qwen/Qwen3.8-27B';
const SEAT = { id: 8, tier: { id: 'dsflash', name: 'DeepSeek Flash' }, status: 'active', models: [FLASH], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: null };
const quick = { sleep: async () => {}, timeoutMs: 1000 };
const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const OPT_IN = /--pay-as-you-go/;

/** A launch of `argv` under `program` against a router with this /blast/me; resolves to { status, error, calls, text }. */
async function launch(blast, argv = [], { program = 'blast', agent = 'opencode', setup = () => {}, rows } = {}) {
  const router = await mockRouter({ blast, ...(rows ? { rows } : {}) });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, agent);
    setSetting('agent', agent, env);
    setup(env);
    const { calls, spawnImpl } = recordSpawn(0);
    const err = sink();
    let status = null;
    let error = null;
    try {
      status = await main(argv, { program, env, err, out: sink(), spawnImpl });
    } catch (e) {
      error = e;
    }
    return { status, error, calls, text: err.text() };
  } finally {
    cleanup(env);
    await router.close();
  }
}

test('/blast/me: a 200 that is no seat answer (null, an error, seats that are no list, another kind) is a failed lookup, asked again', async () => {
  for (const body of [null, { error: { message: 'mock' } }, { kind: 'payg', seats: 'x' }, { kind: 'payg', seats: [3] }, { kind: 'weird' }, [], { kind: 'seat', models: 'x' }]) {
    let asked = 0;
    const got = await lookupSeats(BASE, FAKE_KEY, { ...quick, fetchImpl: async () => { asked += 1; return json(body); } });
    assert.equal(got.ok, false, JSON.stringify(body));
    assert.equal(asked, 2, 'asked once more');
  }
  assert.equal((await lookupSeats(BASE, FAKE_KEY, { ...quick, fetchImpl: async () => json({ kind: 'payg' }) })).ok, true, 'payg without seats is an answer');
});

test('/blast/me: 403 is a failed lookup; 404 and 405 say Blast is not there, which only hyai takes as no seat', async () => {
  assert.equal((await lookupSeats(BASE, FAKE_KEY, { ...quick, fetchImpl: async () => json({}, 403) })).ok, false);
  for (const status of [404, 405]) {
    const got = await lookupSeats(BASE, FAKE_KEY, { ...quick, fetchImpl: async () => json({}, status) });
    assert.deepEqual([got.ok, got.seats, got.absent], [true, [], true], String(status));
  }
  // blast with Blast not on the router (features.blast off: every Blast path is a 404): nothing starts.
  const blast = await launch(null);
  assert.equal(blast.calls.length, 0);
  assert.match(blast.error.message, OPT_IN);
  // hyai there: its ordinary pay-as-you-go session, as before.
  assert.equal((await launch(null, [], { program: 'hyai' })).status, 0);
});

test('bare blast on an account with credits and no seat stops and says how to opt in; with either opt-in it starts', async () => {
  const noSeat = { kind: 'payg', seats: [] };
  const stopped = await launch(noSeat);
  assert.equal(stopped.calls.length, 0);
  assert.match(stopped.error.message, /no Blast seat/i);
  assert.match(stopped.error.message, OPT_IN);
  assert.ok(!stopped.error.message.includes('\n'), 'one line');
  assert.equal((await launch(noSeat, ['--pay-as-you-go'])).status, 0);
  assert.equal((await launch(noSeat, [], { setup: (env) => setSetting('pay_as_you_go_fallback', 'on', env) })).status, 0);
  assert.equal((await launch(noSeat, [], { program: 'hyai' })).status, 0, 'hyai is unchanged');
  // T3 under blast: the same stop.
  const t3 = await launch(noSeat, ['run', 't3'], { agent: 't3' });
  assert.equal(t3.calls.length, 0);
  assert.match(t3.error.message, OPT_IN);
});

test('a seat that names no model is no seat to start on: the launch stops, also with the stored opt-in', async () => {
  const empty = { kind: 'payg', seats: [{ ...SEAT, models: [] }] };
  for (const program of ['blast', 'hyai']) {
    const r = await launch(empty, [], { program });
    assert.equal(r.calls.length, 0, program);
    assert.match(r.error.message, /names no model/);
    assert.match(r.error.message, OPT_IN);
  }
  const opted = await launch(empty, [], { setup: (env) => setSetting('pay_as_you_go_fallback', 'on', env) });
  assert.equal(opted.calls.length, 0, 'the stored opt-in is for no seat, not for a seat that cannot run');
  assert.match(opted.error.message, /names no model/);
  assert.equal((await launch(empty, ['--pay-as-you-go'])).status, 0, 'on purpose for this launch');
  const plan = { models: [{ id: QWEN }], main: { id: QWEN }, small: { id: QWEN }, router: null };
  assert.ok(startOnSeat(plan, [{ models: [] }], {}).stop);
  assert.ok(startOnSeat(plan, [{ models: [] }], { pay_as_you_go_fallback: 'on' }).stop);
});

test('a saved model or small model outside the seat does not start, with or without the stored opt-in; a machine of their own neither', async () => {
  // On a seat every request runs on the seat's model (18 Dec 2026).
  const seat = { kind: 'payg', seats: [SEAT] };
  for (const name of ['model', 'small_model']) {
    for (const opted of [false, true]) {
      const r = await launch(seat, [], { setup: (env) => { setSetting(name, QWEN, env); if (opted) setSetting('pay_as_you_go_fallback', 'on', env); } });
      assert.equal(r.calls.length, 0, `${name}${opted ? ' with the opt-in' : ''}`);
      assert.match(r.error.message, new RegExp(`${name === 'model' ? 'saved model' : 'saved small model'} \\(${QWEN.replace('/', '\\/')}\\) is not on your Blast seat`));
      assert.match(r.error.message, OPT_IN);
    }
  }
  // A machine of their own saved as their model: no part of a seat session.
  const own = await launch(seat, [], { setup: (env) => setSetting('model', 'acme/custom-coder-7b', env) });
  assert.equal(own.calls.length, 0);
  assert.match(own.error.message, /saved model \(acme\/custom-coder-7b\) is not on your Blast seat/);
  assert.equal((await launch(seat, ['--pay-as-you-go'], { setup: (env) => setSetting('model', 'acme/custom-coder-7b', env) })).status, 0, 'pay as you go on purpose');
  // The plan itself: the seat's model, or a stop.
  const rows = fixtureRows();
  const plan = { models: rows.filter((r) => r.id !== 'hyai/auto'), main: { id: QWEN }, small: { id: QWEN }, router: null };
  assert.match(startOnSeat(plan, [SEAT], { model: QWEN }).stop, /saved model/);
  assert.match(startOnSeat({ ...plan, main: { id: FLASH } }, [SEAT], { small_model: QWEN }).stop, /saved small model/);
});

test('--model and its kin name the models a session asks for; outside the seat they stop the launch', async () => {
  assert.deepEqual(modelsNamed('claude', ['-p', 'hello', '--model', QWEN], {}), [QWEN]);
  assert.deepEqual(modelsNamed('claude', ['--fallback-model=x/y'], {}), ['x/y']);
  assert.deepEqual(modelsNamed('claude', ['-c'], { CLAUDE_CODE_SUBAGENT_MODEL: QWEN }), [QWEN], 'a subagent model from the shell');
  assert.deepEqual(modelsNamed('codex', ['-c', `model="${QWEN}"`, '-m', FLASH], {}), [QWEN, FLASH]);
  assert.deepEqual(modelsNamed('opencode', ['-m', `hostyourai/${QWEN}`], {}), [QWEN]);
  assert.deepEqual(modelsNamed('opencode', ['-m', 'anthropic/claude-x'], {}), [], 'another provider of their own');
  assert.deepEqual(modelsNamed('pi', ['--provider', 'openai', '--model', 'gpt-x'], {}), [], 'another provider of their own');
  assert.deepEqual(modelsNamed('claude', ['--', '--model', 'x'], {}), [], 'after -- it is the prompt');

  const seat = { kind: 'payg', seats: [SEAT] };
  const paid = await launch(seat, ['run', 'claude', '-p', 'hello', '--model', QWEN], { agent: 'claude' });
  assert.equal(paid.calls.length, 0);
  assert.match(paid.error.message, new RegExp(`${QWEN.replace('/', '\\/')} is not on your Blast seat`));
  assert.match(paid.error.message, OPT_IN);
  const codexPaid = await launch(seat, ['run', 'codex', '-c', `model="${QWEN}"`], { agent: 'codex' });
  assert.equal(codexPaid.calls.length, 0);
  assert.equal((await launch(seat, ['run', 'claude', '-p', 'hello', '--model', FLASH], { agent: 'claude' })).status, 0, 'the seat\'s model');
  assert.equal((await launch(seat, ['run', 'claude', '-p', 'hello', '--model', 'sonnet'], { agent: 'claude' })).status, 0, 'an alias for the session\'s own models');
  assert.equal((await launch(seat, ['run', 'claude', '-p', 'hello', '--model', QWEN, '--pay-as-you-go'], { agent: 'claude' })).status, 0);
});

test('T3 Code on a seat without the opt-in: Pi inside it gets no router key, and a saved Pi default moves to the seat', async () => {
  const merged = mergeSettings({ defaultModelSelection: { instanceId: 'pi', model: `hostyourai/${QWEN}` }, textGenerationModelSelection: { instanceId: 'pi', model: QWEN } }, {
    modes: { claude: 'router', codex: 'router' }, models: [{ id: FLASH }], main: FLASH, small: FLASH, prepaid: [FLASH], pi: false,
  });
  assert.deepEqual(merged.defaultModelSelection, { instanceId: 'claudeAgent', model: FLASH });
  assert.deepEqual(merged.textGenerationModelSelection, { instanceId: 'claudeAgent', model: FLASH });

  const router = await mockRouter({ blast: { kind: 'payg', seats: [SEAT] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 't3');
    const agents = path.join(env.HOME, 'agents');
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    env.PATH = agents;
    const calls = [];
    const spawnImpl = (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => child.emit('exit', 0, null));
      return child;
    };
    const err = sink();
    assert.equal(await main(['run', 't3', '--port', '4000'], { program: 'hyai', env, err, out: sink(), spawnImpl }), 0);
    // An empty agent directory of this session (second read of 18 Dec 2026): no key, no provider of the person's own.
    assert.match(String(calls[0].options.env.PI_CODING_AGENT_DIR), /pi-off-/, 'Pi gets no agent directory with a key');
    assert.match(err.text(), /Pi inside T3 is off in this session/);
    assert.match(err.text(), /hyai run t3 --pay-as-you-go/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('agy cannot carry a Blast seat: bare blast never picks it, and a launch with a seat stops, with or without the stored opt-in', async () => {
  const env = tempEnv();
  try {
    const agents = path.join(env.HOME, 'agents');
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, 'agy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    env.PATH = agents;
    assert.equal(pickAgent(env), null);
  } finally {
    cleanup(env);
  }
  const seat = { kind: 'payg', seats: [SEAT] };
  const r = await launch(seat, ['run', 'agy'], { agent: 'agy' });
  assert.equal(r.calls.length, 0);
  assert.match(r.error.message, /cannot carry your Blast seat/);
  assert.match(r.error.message, /blast run agy --pay-as-you-go/);
  // The stored opt-in is for no seat (second read of 18 Dec 2026): this person has one.
  const opted = await launch(seat, ['run', 'agy'], { agent: 'agy', setup: (env) => setSetting('pay_as_you_go_fallback', 'on', env) });
  assert.equal(opted.calls.length, 0);
  assert.match(opted.error.message, /cannot carry your Blast seat/);
  assert.equal((await launch(seat, ['run', 'agy', '--pay-as-you-go'], { agent: 'agy' })).status, 0);
});
