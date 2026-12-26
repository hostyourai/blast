import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { main } from '../src/cli.js';
import { adapterNames } from '../src/adapters/index.js';
import { blastHelp } from '../src/commands/help.js';
import { claudeProfile } from '../src/launch-profile.js';
import { FAKE_KEY, cleanup, mockRouter, sink, tempEnv } from './helpers.js';

// 26 Dec 2026: what is typed after an agent's name is the agent's own, and reaches it
// unchanged and in order, in every agent `run` knows. One table for all of them, so an agent that
// is added later is on it or the test says so.

const SEAT_MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash';
const SEAT = { id: 8, tier: { id: 'dsflash', name: 'DeepSeek Flash' }, status: 'active', models: [SEAT_MODEL], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: { used_tokens: 1, limit_tokens: 100, exhausted: false } };

// Every shape a person types: a flag, a flag with its value, a value with spaces and quotes,
// --name=value, a prompt, a bare word, and after "--" a word that would be blast's own before it.
const TYPED = ['--flag', '--with', 'a value', '--key=value', '-p', 'a prompt with spaces, "quotes" and --private in it', 'word', '--', '--private'];

// The agents that take whatever is typed, on a Blast seat.
const AS_TYPED = ['opencode', 'codex', 'claude', 'pi', 't3', 'deepseek', 'conductor'];
// The agents that hold no seat yet: they start pay as you go, and take whatever is typed there.
const PAY_AS_YOU_GO_ONLY = ['agy'];
// omp on a seat lets through what blast knows of omp (omp-seat.test.js: its other
// flags can leave the seat); pay as you go it takes whatever is typed.
const KNOWN_ON_A_SEAT = ['omp'];
// Hermes tells a session from one of its own commands by reading the words (hermes.test.js): its
// own options arrive as typed, a word it cannot place answers in one line.
const READS_THE_WORDS = ['hermes'];
// The two desktop apps are started on a profile of blast's own, the typed words after it
// (chatgpt.test.js, claude-desktop.test.js: they need the app itself, which a test never opens).
const DESKTOP_APPS = ['chatgpt', 'claude-desktop'];

/** A launch of `argv` under blast with a seat, a stand-in for the agent's program and for the seat relay. */
async function launch(argv, agent) {
  const router = await mockRouter({ blast: { kind: 'payg', models: SEAT.models, seats: [SEAT] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    const dir = path.join(env.HOME, 'bin');
    fs.mkdirSync(dir, { recursive: true });
    env.HYAI_AGENT_BIN = path.join(dir, agent);
    fs.writeFileSync(env.HYAI_AGENT_BIN, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
    const calls = [];
    const spawnImpl = (command, args, options) => {
      calls.push({ command, args: args.map(String), env: options && options.env });
      const child = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => child.emit('exit', 0, null));
      return child;
    };
    const err = sink();
    const io = { program: 'blast', env, err, out: sink(), spawnImpl, seatRelayImpl: async () => ({ base: 'http://127.0.0.1:1/v1', token: 'relay-token', close: async () => {} }) };
    let status = null;
    let error = null;
    try {
      status = await main(argv, io);
    } catch (e) {
      error = e;
    }
    const last = calls[calls.length - 1] || null;
    // On a seat the start says so in one line; pay as you go says that instead (commands.test.js).
    return { status, error, said: err.text(), args: last ? last.args : null, onSeat: /^blast code: Blast: seat \(DeepSeek Flash\)/m.test(err.text()) };
  } finally {
    cleanup(env);
    await router.close();
  }
}

// Conductor is a Mac app: on another system `run` answers how to install it. The Mac and its
// process list are stood in for, as in deepseek-conductor.test.js, so its row runs on CI too. No
// installed app and no process of the person's is looked at.
function onAMac(t) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const real = childProcess.spawnSync;
  const mock = t.mock.method(childProcess, 'spawnSync', (command, ...rest) => (command === '/usr/bin/pgrep' ? { status: 1 } : real(command, ...rest)));
  syncBuiltinESMExports();
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

test('every agent of blast run is on the table of this test', () => {
  const table = [...AS_TYPED, ...PAY_AS_YOU_GO_ONLY, ...KNOWN_ON_A_SEAT, ...READS_THE_WORDS, ...DESKTOP_APPS];
  assert.deepEqual([...table].sort(), [...adapterNames()].sort());
});

for (const agent of AS_TYPED) {
  test(`blast run ${agent}: what is typed after the agent's name reaches it unchanged and in order, after blast's own words`, async (t) => {
    if (agent === 'conductor') onAMac(t);
    const { status, error, args } = await launch(['run', agent, ...TYPED], agent);
    assert.equal(error, null, error && error.message);
    assert.equal(status, 0);
    assert.deepEqual(args.slice(-TYPED.length), TYPED);
    // What blast gives the agent itself comes first, so where the agent takes the last word the person's wins.
    const own = args.slice(0, -TYPED.length);
    for (const word of TYPED) assert.ok(!own.includes(word), `${word} is not among blast's own words`);
  });
}

for (const agent of [...PAY_AS_YOU_GO_ONLY, ...KNOWN_ON_A_SEAT]) {
  test(`blast run --pay-as-you-go ${agent}: what is typed after the agent's name reaches it unchanged and in order`, async () => {
    const { status, error, args, onSeat } = await launch(['run', '--pay-as-you-go', agent, ...TYPED], agent);
    assert.equal(error, null, error && error.message);
    assert.equal(status, 0);
    assert.deepEqual(args.slice(-TYPED.length), TYPED);
    assert.ok(!args.includes('--pay-as-you-go'), 'blast\'s own word is not the agent\'s');
    assert.equal(onSeat, false);
  });
}

test('blast run hermes: Hermes\'s own options arrive as typed, after the session blast sets up', async () => {
  const typed = ['-q', 'a prompt with spaces', '--max-turns', '3', '--yolo', '--toolsets=web'];
  const { status, error, args } = await launch(['run', 'hermes', ...typed], 'hermes');
  assert.equal(error, null, error && error.message);
  assert.equal(status, 0);
  assert.deepEqual(args.slice(-typed.length), typed);
  assert.deepEqual(args.slice(0, 2), ['chat', '--cli']);
});

// blast's own words for one launch. Before the agent's name is where they belong; after it they
// keep working, because blast's own lines and the docs have named them there since 0.29.
const OWN_WORDS = ['--pay-as-you-go', '--team-router', '--seat-only', '--private'];

for (const word of OWN_WORDS) {
  test(`${word} before the agent's name is blast's own: the same launch as after it, and the agent never gets it`, async () => {
    const before = await launch(['run', word, 'claude', '-p', 'hi'], 'claude');
    const after = await launch(['run', 'claude', word, '-p', 'hi'], 'claude');
    assert.equal(before.error && before.error.message, after.error && after.error.message);
    assert.equal(before.status, after.status);
    assert.equal(before.onSeat, after.onSeat);
    assert.deepEqual(before.args && before.args.slice(-2), ['-p', 'hi']);
    assert.ok(!before.args.includes(word));
    assert.deepEqual(before.args.length, after.args.length);
  });
}

test('several of blast\'s own words before the agent\'s name, and a name that is no agent after them', async () => {
  const { status, args, onSeat } = await launch(['run', '--private', '--pay-as-you-go', 'claude', '-p', 'hi'], 'claude');
  assert.equal(status, 0);
  assert.equal(onSeat, false);
  assert.deepEqual(args.slice(-2), ['-p', 'hi']);
  const wrong = await launch(['run', '--pay-as-you-go', 'nope'], 'claude');
  assert.match(wrong.error.message, /^Unknown agent "nope"\. Usage: blast run <agent> /);
  // A word that is not blast's own is no agent's name either: it is not skipped.
  const flag = await launch(['run', '--permission-mode', 'claude'], 'claude');
  assert.match(flag.error.message, /^Unknown agent "--permission-mode"\. /);
});

test('after "--" a word of blast\'s own is the agent\'s: the launch stays on the seat', async () => {
  const { status, args, onSeat } = await launch(['run', 'claude', '-p', 'hi', '--', '--pay-as-you-go'], 'claude');
  assert.equal(status, 0);
  assert.deepEqual(args.slice(-4), ['-p', 'hi', '--', '--pay-as-you-go']);
  assert.equal(onSeat, true);
});

test('the model, named by blast and by the person: the person\'s comes last, and off the seat nothing starts', async () => {
  // Claude Code: blast names the model in the environment, the person on the command line.
  const claude = await launch(['run', 'claude', '--model', SEAT_MODEL, '-p', 'hi'], 'claude');
  assert.deepEqual(claude.args.slice(-4), ['--model', SEAT_MODEL, '-p', 'hi']);
  // Codex: blast's -c model= first, the person's -m after it.
  const codex = await launch(['run', 'codex', '-m', SEAT_MODEL, 'exec', 'hi'], 'codex');
  assert.deepEqual(codex.args.slice(-4), ['-m', SEAT_MODEL, 'exec', 'hi']);
  assert.ok(codex.args.indexOf(`model="${SEAT_MODEL}"`) < codex.args.length - 4);
  // Pi: blast leaves its own start model out when the person names one.
  const pi = await launch(['run', 'pi', '--model', SEAT_MODEL, '-p', 'hi'], 'pi');
  assert.equal(pi.args.filter((a) => a === '--model').length, 1);
  assert.deepEqual(pi.args.slice(-4), ['--model', SEAT_MODEL, '-p', 'hi']);
  // OpenCode: the person's model under blast's provider.
  const opencode = await launch(['run', 'opencode', 'run', '-m', `hostyourai/${SEAT_MODEL}`, 'hi'], 'opencode');
  assert.deepEqual(opencode.args.slice(0, 4), ['run', '-m', `hostyourai/${SEAT_MODEL}`, 'hi']);
  // A model the seat does not cover: one line, nothing started, never dropped in silence.
  const off = await launch(['run', 'claude', '--model', 'some/other-model', '-p', 'hi'], 'claude');
  assert.equal(off.args, null);
  assert.match(off.error.message, /^some\/other-model is not on your Blast seat \(deepseek-ai\/DeepSeek-V4\.1-Flash\), so nothing started/);
});

test('blast run --help and blast help say in one line that the agent\'s own options go after its name', async () => {
  const env = tempEnv();
  try {
    const out = sink();
    assert.equal(await main(['run', '--help'], { program: 'blast', env, out, err: sink() }), 0);
    const lines = out.text().split('\n');
    assert.match(lines[0], /^Usage: blast run <agent> \[args\.\.\.\]\. Available: opencode, codex, /);
    assert.equal(lines[1], 'Everything after the agent\'s name goes to the agent as typed: blast run claude --permission-mode plan');
    assert.equal(lines.length, 3);
  } finally {
    cleanup(env);
  }
  assert.match(blastHelp(), /^ {2}The agent's own options go after it: blast run claude --permission-mode plan$/m);
});

test('the line about Claude Code\'s permissions on a seat names how to give your own mode', () => {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'hyai-run-args-'));
  try {
    const env = { HOME: home, PATH: '' };
    const { notes, settings } = claudeProfile({ env, cwd: home, router: true, seat: true, platform: 'darwin' });
    assert.deepEqual(settings.permissions, { defaultMode: 'acceptEdits' });
    const note = notes.find((n) => n.startsWith('permissions:'));
    assert.match(note, /\(your own permission mode wins: hyai run claude --permission-mode <mode>, or defaultMode in your Claude Code settings; shift\+tab changes it\)\.$/);
    // The person's own mode on the command line: blast sets none, and says nothing about it.
    const typed = claudeProfile({ env, cwd: home, router: true, seat: true, platform: 'darwin', args: ['--permission-mode', 'plan'] });
    assert.equal(typed.settings.permissions, undefined);
    assert.equal(typed.settings.sandbox, undefined);
    assert.ok(!typed.notes.some((n) => n.startsWith('permissions:')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
