import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { modelsNamed, namedOffSeat, providerEscapes } from '../src/blast.js';
import { FLASH, QWEN, SEAT, seated } from './omp-seat-helpers.js';

// What is typed after `blast run omp` on a Blast seat: read the way omp reads it, and stopped when
// it leaves the seat or when blast does not know it.

const ESCAPES = [
  ['--smol', 'openai/gpt-x'], ['--slow', 'openai/gpt-x'], ['--plan', 'openai/gpt-x'], ['--prewalk-into', 'openai/gpt-x'],
  ['--plan-yolo-into', 'openai/gpt-x'], ['--api-key', 'sk-test'], ['--config', '/tmp/x.yml'], ['--profile', 'work'],
  ['--extension', '/tmp/e.js'], ['-e', '/tmp/e.js'], ['--hook', '/tmp/h.js'], ['--preset', 'mine'], ['--trusted-extension', '/tmp/e.js'], ['--plugin-dir', '/tmp/p'],
  ['--provider', 'openai'],
];

test('providerEscapes: every way off the seat omp has is listed, as it was typed; the seat\'s own provider and what follows -- are not', () => {
  for (const [flag, value] of ESCAPES) {
    assert.deepEqual(providerEscapes('omp', [flag, value]), [`${flag} ${value}`], flag);
    if (flag.startsWith('--')) assert.deepEqual(providerEscapes('omp', [`${flag}=${value}`]), [`${flag}=${value}`], `${flag}=`);
    assert.deepEqual(providerEscapes('omp', ['--', flag, value]), [], `${flag} after --`);
  }
  assert.deepEqual(providerEscapes('omp', ['-efile.js']), ['-efile.js'], 'the attached short form');
  assert.deepEqual(providerEscapes('omp', ['--provider', 'hostyourai', '-c', '--resume', '--model', `hostyourai/${FLASH}`, '-p', 'hi']), []);
  // omp takes `--` as the value of a flag that wants one; only a bare one ends the flags.
  assert.deepEqual(providerEscapes('omp', ['--append-system-prompt', '--', '--smol', 'openai/x']), ['--smol openai/x']);
  assert.deepEqual(modelsNamed('omp', ['--append-system-prompt', '--', '--model', 'openai/x']), ['openai/x']);
  // The value of another flag is not a flag.
  assert.deepEqual(modelsNamed('omp', ['--append-system-prompt', '--model', 'openai/x']), []);
  assert.deepEqual(providerEscapes('omp', ['--append-system-prompt', '--smol', 'hi']), []);
  // An off-seat model named with a provider, or a --models list with one.
  assert.deepEqual(providerEscapes('omp', ['--model', 'openai/gpt-x']), []);
});

test('modelsNamed / namedOffSeat for omp: hostyourai/<id>, a bare id, a thinking suffix and a --models list; another provider\'s id is off the seat', () => {
  assert.deepEqual(modelsNamed('omp', ['--model', `hostyourai/${FLASH}`]), [FLASH]);
  assert.deepEqual(modelsNamed('omp', ['--model', `hostyourai/${FLASH}:high`]), [FLASH], 'a thinking suffix is not part of the id');
  assert.deepEqual(modelsNamed('omp', [`--model=${QWEN}`]), [QWEN]);
  assert.deepEqual(modelsNamed('omp', ['--models', `hostyourai/${FLASH},hostyourai/${QWEN}`]), [FLASH, QWEN]);
  assert.deepEqual(modelsNamed('omp', ['--model', 'openai/gpt-x']), ['openai/gpt-x'], 'it is named, so the launch compares it with the seat');
  const seats = [SEAT];
  assert.deepEqual(namedOffSeat('omp', ['--model', `hostyourai/${FLASH}`], {}, { seats }), []);
  assert.deepEqual(namedOffSeat('omp', ['--model', 'openai/gpt-x'], {}, { seats }), ['openai/gpt-x']);
  assert.deepEqual(namedOffSeat('omp', ['--models', `hostyourai/${FLASH},hostyourai/${QWEN}`], {}, { seats }), [QWEN]);
  assert.deepEqual(modelsNamed('omp', ['--provider', 'openai', '--model', 'gpt-x']), [], 'another provider\'s model never reaches the router');
});

test('seat launch: an escape flag or an off-seat model stops the launch before omp starts, naming it', async () => {
  for (const [flag, value] of ESCAPES) {
    const r = await seated(['-p', 'hi', flag, value]);
    assert.equal(r.calls.length, 0, flag);
    assert.match(r.error.message, new RegExp(`${flag.replace(/-/g, '\\-')}.*omp to another provider, not your Blast seat, so nothing started`), flag);
  }
  const off = await seated(['--model', 'openai/gpt-x']);
  assert.equal(off.calls.length, 0);
  assert.match(off.error.message, /openai\/gpt-x is not on your Blast seat/);
  const own = await seated(['--model', `hostyourai/${FLASH}`, '-p', 'hi']);
  assert.equal(own.status, 0, own.error && own.error.message);
  // The user's model is theirs; blast adds none of its own.
  assert.equal(own.calls[0].args.filter((a) => a === '--model').length, 1);
});

test('seat launch: omp\'s own commands are refused (they would run outside the seat); flags that start no session are not commands', async () => {
  for (const args of [['commit'], ['auth', 'login'], ['search', 'x'], ['web-search', 'x'], ['models']]) {
    const r = await seated(args);
    assert.equal(r.calls.length, 0, args.join(' '));
    assert.match(r.error.message, new RegExp(`omp ${args[0]} is one of omp's own commands.*nothing started`), args.join(' '));
    assert.ok(!r.error.message.includes('\n'));
  }
  // omp moves a command from behind its flags to the front and drops ours with them.
  for (const args of [['--yolo', 'commit'], ['--no-title', 'web-search', 'x'], ['--thinking', 'high', 'commit'], ['--thinking=high', '--resume', 'abc', 'commit'], ['-p', '--cwd', '/tmp', 'q', 'x']]) {
    const r = await seated(args);
    assert.equal(r.calls.length, 0, args.join(' '));
    assert.match(r.error.message, /is one of omp's own commands.*nothing started/, args.join(' '));
  }
  // A command this blast does not know is still a prompt: `launch` stands before everything typed.
  for (const args of [['--yolo', 'a-command-of-next-year'], ['fix it', 'commit'], ['--append-system-prompt', 'commit', '-p', 'hi']]) {
    const r = await seated(args);
    assert.equal(r.status, 0, r.error && r.error.message);
    assert.equal(r.calls[0].args[0], 'launch');
    assert.deepEqual(r.calls[0].args.slice(-args.length), args);
  }
  const acp = await seated(['--yolo', 'acp']);
  assert.equal(acp.calls[0].args[0], 'acp');
  assert.deepEqual(acp.calls[0].args.slice(-1), ['--yolo']);
  for (const flag of ['--version', '-v', '--help', '-h']) {
    const v = await seated([flag]);
    assert.equal(v.status, 0, v.error && v.error.message);
    assert.deepEqual(v.calls[0].args, [flag], 'answered by omp, no session');
  }
  // Behind other words too, and never as a session that lacks the overlay (`acp --version`).
  for (const args of [['--yolo', '--version'], ['acp', '--version'], ['-p', 'hi', '--version']]) {
    const behind = await seated(args);
    assert.deepEqual(behind.calls[0].args, ['--version'], args.join(' '));
  }
});

test('seat launch: a flag blast does not know, --no-tools, and a session file of a profile are refused in one line of their own', async () => {
  for (const args of [['--a-flag-of-next-year', 'x'], ['-p', 'hi', '--a-flag-of-next-year=x'], ['-xfile'], ['--license']]) {
    const r = await seated(args);
    assert.equal(r.calls.length, 0, args.join(' '));
    assert.match(r.error.message, /blast does not know what .* does in omp.*nothing started/, args.join(' '));
  }
  const bare = await seated(['--no-tools', '-p', 'hi']);
  assert.equal(bare.calls.length, 0);
  assert.match(bare.error.message, /--no-tools .*blast's own extension/);
  for (const flag of ['--resume', '-r', '--session', '--restore']) {
    const r = await seated([flag, 'PROFILE'], { home: true });
    assert.equal(r.calls.length, 0, flag);
    assert.match(r.error.message, /belongs to an omp profile.*nothing started/, flag);
  }
  const eq = await seated(['--resume=PROFILE'], { home: true });
  assert.equal(eq.calls.length, 0);
  // A relative path is read from the folder omp starts in.
  const near = await seated(['--resume', 'work/agent/sessions/a.jsonl'], { cwd: (env) => { const dir = path.join(env.HOME, '.omp', 'profiles'); fs.mkdirSync(dir, { recursive: true }); return dir; } });
  assert.equal(near.calls.length, 0);
});
