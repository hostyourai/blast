import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as claude from '../src/adapters/claude.js';
import * as codex from '../src/adapters/codex.js';
import * as opencode from '../src/adapters/opencode.js';
import { code } from '../src/commands/code.js';
import { MACHINE_ENV, MACHINE_HEADER, SESSION_HEADER, endSession } from '../src/blast.js';
import { machineId, machineFile } from '../src/machine.js';
import { correlationHeaders, correlationMap, seatHeaders, telemetryConfig } from '../src/telemetry.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// One seat, one sign-in (17 Dec 2026): every request on a seat carries a random id of this
// install next to the session's name, so the router can tell a second machine. It is the seat's
// binding, not telemetry: it goes with telemetry off too, and never without a session.

const BASE = 'https://hostyourai.com/api/v1';
const ID = /^[0-9a-f]{32}$/;

function cfg({ telemetry = 'off', session = 'launch-1', machine = 'a'.repeat(32) } = {}) {
  return { ...telemetryConfig({ settings: { telemetry }, env: {}, baseUrl: BASE, launchId: 'launch-1' }), session, machine };
}

test('the install id: random, made once, kept in the config folder readable only by you', () => {
  const env = tempEnv();
  try {
    const first = machineId(env);
    assert.match(first, ID);
    assert.equal(machineId(env), first, 'the same id on every launch');
    const file = machineFile(env);
    assert.equal(path.dirname(file), path.join(env.HOME, '.config', 'hyai'));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    // Another install has another id.
    const other = tempEnv();
    try {
      assert.notEqual(machineId(other), first);
    } finally {
      cleanup(other);
    }
    // A file somebody broke is made again; a folder that cannot be written gives no id, never an error.
    fs.writeFileSync(file, 'nonsense');
    assert.match(machineId(env), ID);
    // The config folder cannot be made: its parent is a file. That holds for root too and on every
    // system (a path under /proc made mkdir loop forever as root on Linux, so the suite hung in CI).
    const blocked = path.join(env.HOME, 'not-a-folder');
    fs.writeFileSync(blocked, '');
    assert.equal(machineId({ HOME: env.HOME, XDG_CONFIG_HOME: blocked }), null);
  } finally {
    cleanup(env);
  }
});

test('the machine header rides next to the session header, with telemetry off, and never without a session', () => {
  assert.deepEqual(seatHeaders(cfg()), [[SESSION_HEADER, 'launch-1'], [MACHINE_HEADER, 'a'.repeat(32)]]);
  assert.equal(correlationHeaders(cfg()), `x-blast-session: launch-1\nx-blast-machine: ${'a'.repeat(32)}`, 'telemetry off: the seat binding still goes');
  assert.match(correlationHeaders(cfg({ telemetry: 'on' })), /^x-blast-session: launch-1\nx-blast-machine: a{32}\nx-hyai-launch: launch-1$/);
  assert.deepEqual(seatHeaders(cfg({ session: null })), []);
  assert.equal(correlationHeaders(cfg({ session: null })), null, 'no session: no machine either');
  assert.deepEqual(correlationMap(cfg({ machine: 'x\ny' }))[MACHINE_HEADER], 'x y', 'a newline cannot forge a header');
});

test('every harness sends it: Claude Code and the relays by the header lines, Codex as a provider header, OpenCode by reference', () => {
  const telemetry = cfg();
  const c = claude.prepareLaunch({ bin: '/bin/claude', config: { baseUrl: BASE, model: 'm', smallModel: 's', picker: [] }, key: FAKE_KEY, env: { ANTHROPIC_CUSTOM_HEADERS: 'x-blast-machine: outer' }, telemetry });
  assert.equal(c.env.ANTHROPIC_CUSTOM_HEADERS, `x-blast-session: launch-1\nx-blast-machine: ${'a'.repeat(32)}`, 'an outer session\'s machine line is not this one\'s');
  const k = codex.prepareLaunch({ bin: '/bin/codex', config: { baseUrl: BASE, model: 'm', models: [] }, key: FAKE_KEY, env: {}, telemetry, readBundled: () => null });
  assert.ok(k.args.includes(`model_providers.hostyourai.http_headers.x-blast-machine="${'a'.repeat(32)}"`), k.args.join(' '));
  const o = opencode.buildConfig({ baseUrl: BASE, models: [], model: 'm', smallModel: 'm', telemetry });
  assert.deepEqual(o.provider.hostyourai.options.headers, { [SESSION_HEADER]: '{env:HYAI_BLAST_SESSION}', [MACHINE_HEADER]: `{env:${MACHINE_ENV}}` });
  assert.equal(opencode.sessionEnv(telemetry)[MACHINE_ENV], 'a'.repeat(32));
});

test('a launch on a seat names this install on its requests and when it gives the seat back', async () => {
  const seat = { id: 8, plan: 'blast', status: 'active', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], allowance: null };
  const router = await mockRouter({ blast: { kind: 'payg', seats: [seat] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env);
    const { calls, spawnImpl } = recordSpawn(0);
    assert.equal(await code([], { env, err: sink(), spawnImpl }), 0);
    const id = machineId(env);
    assert.equal(calls[0].options.env[MACHINE_ENV], id);
    const end = router.seen.find((r) => r.method === 'POST');
    assert.equal(end.machine, id);
    // The seat lookup names the install too, without a session (review of 17 Dec 2026):
    // the router then picks the seat this machine already holds.
    const read = router.seen.find((r) => r.url.endsWith('/blast/me'));
    assert.equal(read.machine, id);
    assert.equal(read.session, undefined, 'the read names no session');
  } finally {
    cleanup(env);
    await router.close();
  }
  // Without a seat the agent's requests carry no id; the id itself is made before the seat lookup
  // at HostYourAI, which names it (seat-signals.test.js).
  const plain = await mockRouter();
  const env2 = tempEnv({ HYAI_BASE_URL: plain.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env2.HYAI_AGENT_BIN = fakeBin(env2);
    const { calls, spawnImpl } = recordSpawn(0);
    assert.equal(await code([], { env: env2, err: sink(), spawnImpl }), 0);
    assert.equal(calls[0].options.env[MACHINE_ENV], undefined);
    assert.ok(plain.seen.filter((r) => r.url.endsWith('/blast/me')).every((r) => r.session === undefined));
  } finally {
    cleanup(env2);
    await plain.close();
  }
  // endSession sends it only with the session.
  const sent = [];
  await endSession(BASE, FAKE_KEY, 'launch-1', { machine: 'b'.repeat(32), fetchImpl: async (url, init) => { sent.push(init.headers); return { ok: true }; } });
  assert.equal(sent[0][MACHINE_HEADER], 'b'.repeat(32));
});

// Review of 17 Dec 2026: an id file that is readable by others (restored from a backup, copied by
// hand) is made the user's own again before it is used.
test('an existing install id file is made readable only by you, its folder too', () => {
  const env = tempEnv();
  try {
    const file = machineFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
    fs.chmodSync(path.dirname(file), 0o755);
    fs.writeFileSync(file, JSON.stringify({ id: 'a'.repeat(32) }), { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    assert.equal(machineId(env), 'a'.repeat(32));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    // A link in its place is not followed for an id.
    const elsewhere = path.join(env.HOME, 'elsewhere.json');
    fs.writeFileSync(elsewhere, JSON.stringify({ id: 'b'.repeat(32) }));
    fs.rmSync(file);
    fs.symlinkSync(elsewhere, file);
    assert.equal(machineId(env), null);
    assert.equal(fs.statSync(elsewhere).mode & 0o777, 0o644, 'and nothing changed through it');
  } finally {
    cleanup(env);
  }
});
