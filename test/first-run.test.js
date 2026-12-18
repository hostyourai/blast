import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../src/cli.js';
import { pickAgent } from '../src/first-run.js';
import { resolveKey } from '../src/keystore.js';
import { explicitAgent, setSetting } from '../src/settings.js';
import { FAKE_KEY, cleanup, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// Bare blast starts on a Blast seat: without one it stops unless pay as you go is wanted
// (pay-consent.test.js). The launches here are of a key with a seat.
const SEAT = { id: 8, tier: { id: 'dsflash', name: 'DeepSeek Flash' }, status: 'active', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: null };
const WITH_SEAT = { kind: 'payg', seats: [SEAT] };

// Bare `blast` (17 Dec 2026): one word, from nothing to a session. No key: the
// browser sign-in first, then the launch. The agent is the one the person chose, else the first
// installed of claude, codex, opencode, pi, hermes, t3, agy. No agent: one line on how to get one.
// No seat and no credit: one line from the server (get_seat), nothing computed here.

/** An agent program on PATH (not HYAI_AGENT_BIN: that names a binary, not which agent). */
function onPath(env, ...names) {
  const dir = path.join(env.HOME, 'path-bin');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of names) fs.writeFileSync(path.join(dir, name), '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
  env.PATH = dir;
  return dir;
}

function browser() {
  const opened = [];
  return { opened, io: { interactive: true, openUrl: (url) => { opened.push(url); return true; }, sleep: async () => {}, hostname: 'test-host' } };
}

test('bare blast without a key: the browser signs in, the key is stored, and the session starts', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'opencode');
    const { calls, spawnImpl } = recordSpawn(0);
    const err = sink();
    const { opened, io } = browser();
    assert.equal(await main([], { program: 'blast', env, err, out: sink(), spawnImpl, ...io }), 0);
    assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' });
    assert.deepEqual(opened, [`${router.root}/app/device?code=BCDF-GHJK`]);
    const ask = JSON.parse(router.seen.find((r) => r.url === '/api/device/code').body);
    assert.equal(ask.client_name, 'blast on test-host', 'the key is named after the program that asked');
    assert.match(err.text(), /Signed in as Test User/);
    assert.ok(!err.text().includes(FAKE_KEY), 'the key is never printed');
    assert.equal(calls.length, 1, 'and the session started');
    assert.equal(calls[0].options.env.OPENCODE_CONFIG !== undefined, true);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('without a terminal, or under hyai, nothing opens a browser: one line on how to sign in', async () => {
  const router = await mockRouter({ device: true });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'opencode');
    await assert.rejects(main([], { program: 'blast', env, err: sink(), out: sink(), interactive: false, spawnImpl: recordSpawn(0).spawnImpl }), /^UserError: Not signed in yet\. Run: blast login \(or set HYAI_API_KEY\)\.$/m);
    // hyai keeps its own words and never signs in on its own.
    await assert.rejects(main([], { program: 'hyai', env, err: sink(), out: sink(), ...browser().io, spawnImpl: recordSpawn(0).spawnImpl }), /No router key found\. Run "hyai login"/);
    assert.equal(router.seen.length, 0, 'not one request');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('a router without browser sign-in: blast says to paste a key', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'opencode');
    await assert.rejects(main([], { program: 'blast', env, err: sink(), out: sink(), ...browser().io, spawnImpl: recordSpawn(0).spawnImpl }), /no browser sign-in.+blast login --key/);
    assert.equal(resolveKey(env), null);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('the agent: the one you chose, else the first installed in the Blast order; the default is no choice', () => {
  const env = tempEnv();
  try {
    assert.equal(explicitAgent(env), null, 'opencode is the default, not a choice');
    assert.equal(pickAgent(env), null, 'nothing installed');
    onPath(env, 'pi', 'opencode');
    assert.equal(pickAgent(env), 'opencode', 'opencode comes before pi');
    onPath(env, 'pi', 'opencode', 'codex');
    assert.equal(pickAgent(env), 'codex');
    onPath(env, 'pi', 'opencode', 'codex', 'claude');
    assert.equal(pickAgent(env), 'claude');
    setSetting('agent', 'pi', env);
    assert.equal(explicitAgent(env), 'pi');
    assert.equal(pickAgent(env), 'pi', 'a choice wins, installed or not');
    // HYAI_AGENT_BIN points at a binary for the agent in the settings: no picking around it.
    const pointed = tempEnv({ HYAI_AGENT_BIN: '/somewhere/opencode' });
    try {
      onPath(pointed, 'claude');
      assert.equal(pickAgent(pointed), 'opencode');
    } finally {
      cleanup(pointed);
    }
  } finally {
    cleanup(env);
  }
});

test('bare blast picks the installed agent; with none, one line on how to install one', async () => {
  const router = await mockRouter({ blast: WITH_SEAT });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'pi');
    const { calls, spawnImpl } = recordSpawn(0);
    assert.equal(await main([], { program: 'blast', env, err: sink(), out: sink(), spawnImpl }), 0);
    assert.match(calls[0].command, /\/pi$/, 'pi is the only one installed');
    env.PATH = '';
    const failed = await main([], { program: 'blast', env, err: sink(), out: sink(), spawnImpl }).catch((e) => e);
    assert.equal(failed.exitCode ?? failed.code, 127);
    assert.equal(failed.message, 'No coding agent found on this machine. Install one, for example OpenCode: curl -fsSL https://hostyourai.com/cli/install.sh | sh, then run blast again.');
    assert.ok(!failed.message.includes('\n'), 'one line');
    // hyai is unchanged: its default agent and that agent's own install text.
    const hyai = await main([], { program: 'hyai', env, err: sink(), out: sink(), spawnImpl }).catch((e) => e);
    assert.match(hyai.message, /^OpenCode is not installed/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('no seat and no credit: one line from the server, and nothing starts', async () => {
  const getSeat = { url: 'https://hostyourai.com/blast', text: 'Get a Blast seat to start' };
  const router = await mockRouter({ blast: { kind: 'payg', seats: [], get_seat: getSeat } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'opencode');
    const { calls, spawnImpl } = recordSpawn(0);
    await assert.rejects(main([], { program: 'blast', env, err: sink(), out: sink(), spawnImpl }), (e) => e.message === 'Get a Blast seat to start: https://hostyourai.com/blast');
    assert.equal(calls.length, 0);
    // A link that is not https is left out; the text stays.
    await router.close();
    const other = await mockRouter({ blast: { kind: 'payg', seats: [], get_seat: { url: 'javascript:alert(1)', text: 'Get a Blast seat' } } });
    try {
      env.HYAI_BASE_URL = other.baseUrl;
      await assert.rejects(main([], { program: 'blast', env, err: sink(), out: sink(), spawnImpl }), (e) => e.message === 'Get a Blast seat');
      // --pay-as-you-go is on purpose: the seat is not asked for, the session starts.
      assert.equal(await main(['--pay-as-you-go'], { program: 'blast', env, err: sink(), out: sink(), spawnImpl }), 0);
      // hyai: unchanged, the session starts on the shared router.
      assert.equal(await main([], { program: 'hyai', env, err: sink(), out: sink(), spawnImpl }), 0);
    } finally {
      await other.close();
    }
  } finally {
    cleanup(env);
  }
});

// Review of 17 Dec 2026: "blast | cat" is a pipe too. The browser opens only when the person
// sits at all three: the keyboard, the screen of the output, the screen of the lines.
test('bare blast with its output in a pipe opens no browser and says how to sign in', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'opencode');
    const opened = [];
    const tty = () => Object.assign(sink(), { isTTY: true, columns: 80 });
    const io = { input: { isTTY: true }, err: tty(), out: sink(), openUrl: (u) => { opened.push(u); return true; }, sleep: async () => {}, hostname: 'test-host', spawnImpl: recordSpawn(0).spawnImpl };
    await assert.rejects(main([], { program: 'blast', env, ...io }), /Not signed in yet/);
    assert.deepEqual(opened, []);
  } finally {
    cleanup(env);
    await router.close();
  }
});

// Review of 17 Dec 2026: "blast -c" continues the last session in the agent it starts. Codex has
// no -c for that (its -c is --config): it gets "resume --last". What a person types after the
// agent's name stays theirs.
test('blast -c continues in the agent\'s own words: resume --last for Codex, -c for the others', async () => {
  const router = await mockRouter({ blast: WITH_SEAT });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    const last = async (argv, ...agents) => {
      onPath(env, ...agents);
      const { calls, spawnImpl } = recordSpawn(0);
      assert.equal(await main(argv, { program: 'blast', env, err: sink(), out: sink(), spawnImpl }), 0);
      return calls.at(-1).args;
    };
    const codex = await last(['-c'], 'codex');
    assert.deepEqual(codex.slice(-2), ['resume', '--last'], codex.join(' '));
    assert.notEqual(codex.at(-1), '-c');
    const withPrompt = await last(['--continue', 'fix the test'], 'codex');
    assert.deepEqual(withPrompt.slice(-3), ['resume', '--last', 'fix the test']);
    fs.rmSync(path.join(env.PATH, 'codex'));
    assert.equal((await last(['-c'], 'opencode')).at(-1), '-c');
    const typed = await last(['run', 'codex', '-c', 'model_reasoning_effort="high"'], 'codex');
    assert.deepEqual(typed.slice(-2), ['-c', 'model_reasoning_effort="high"'], 'typed after the agent: as typed');
    assert.ok(!typed.includes('resume'));
  } finally {
    cleanup(env);
    await router.close();
  }
});
