import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { main } from '../src/cli.js';
import { offerAgent, pickAgent, runAgentSetup } from '../src/first-run.js';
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
    onPath(env, 'opencode');
    assert.equal(pickAgent(env), 'opencode');
    onPath(env, 'opencode', 'codex');
    assert.equal(pickAgent(env), 'codex');
    onPath(env, 'opencode', 'codex', 'claude');
    assert.equal(pickAgent(env), 'claude');
    // 24 Dec 2026: bare blast opens Pi first, an open harness that runs any model as it
    // is, with no vendor check or billing label on top of a seat.
    onPath(env, 'pi', 'opencode', 'codex', 'claude');
    assert.equal(pickAgent(env), 'pi', 'Pi comes first');
    setSetting('agent', 'claude', env);
    assert.equal(explicitAgent(env), 'claude');
    assert.equal(pickAgent(env), 'claude', 'a choice wins');
    setSetting('agent', 'hermes', env);
    assert.equal(pickAgent(env), 'hermes', 'a choice wins, installed or not');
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
    // No terminal here: nothing is asked and nothing is installed (the offer is for a person).
    const never = async () => { throw new Error('nothing may be asked or installed without a terminal'); };
    const failed = await main([], { program: 'blast', env, err: sink(), out: sink(), spawnImpl, agentSetup: never, choose: never }).catch((e) => e);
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

// A machine without a coding agent (22 Dec 2026): bare blast used to end there, before the
// sign-in, with a command to run by hand. At a terminal it now offers that setup itself: OpenCode,
// through hyai's installer, and the start goes on. Nothing is installed without a yes.

const NO_AGENT_LINE = 'No coding agent found on this machine. Install one, for example OpenCode: curl -fsSL https://hostyourai.com/cli/install.sh | sh, then run blast again.';

/**
 * The setup as the installer leaves it: OpenCode in ~/.hyai, where blast finds it. Records each
 * run. `exit` is its exit status, `brings` whether an OpenCode is there afterwards.
 */
function setupThat({ exit = 0, brings = exit === 0 } = {}) {
  const runs = [];
  const agentSetup = async ({ env }) => {
    runs.push(env.HOME);
    const dir = path.join(env.HOME, '.hyai', 'opencode');
    fs.rmSync(dir, { recursive: true, force: true });
    if (brings) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'opencode'), '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
    }
    return exit;
  };
  return { runs, agentSetup };
}

/** Answers to what blast asks, in order; every question is kept. */
function answers(...given) {
  const asked = [];
  return { asked, choose: async (question) => { asked.push(question); return given.length ? given.shift() : ''; } };
}

test('a first run on a machine without a coding agent: blast offers to install OpenCode, and on a yes signs in and starts the session', async () => {
  for (const yes of ['', 'y', 'Yes']) {
    const router = await mockRouter({ device: true, blast: WITH_SEAT });
    const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_TELEMETRY: 'off' });
    try {
      env.PATH = path.join(env.HOME, 'nothing-here');
      assert.equal(pickAgent(env), null, 'a machine without an agent');
      const { calls, spawnImpl } = recordSpawn(0);
      const err = sink();
      const { opened, io } = browser();
      const { runs, agentSetup } = setupThat();
      const { asked, choose } = answers(yes);
      assert.equal(await main([], { program: 'blast', env, err, out: sink(), spawnImpl, agentSetup, choose, ...io }), 0, JSON.stringify(yes));
      // The offer says what comes and from where, before anything is fetched.
      assert.match(err.text(), /^No coding agent found on this machine\. blast can install OpenCode now: its official release, checked against its SHA-256, in ~\/\.hyai\. Nothing runs as root\.$/m);
      assert.equal(asked[0], 'Install OpenCode? Enter for yes, n for no: ');
      assert.deepEqual(runs, [env.HOME], 'the setup ran once, for this person');
      // And the start goes on: the browser sign-in, then the session in the agent that was installed.
      assert.equal(opened.length, 1, 'the browser sign-in');
      assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' });
      assert.equal(calls.length, 1, 'the session started');
      assert.equal(calls[0].command, path.join(env.HOME, '.hyai', 'opencode', 'opencode'));
      assert.ok(!err.text().includes('curl -fsSL'), 'no command to run by hand');
    } finally {
      cleanup(env);
      await router.close();
    }
  }
});

test('a no to the offer, a setup that fails, or nobody at the terminal: nothing starts, and the line says what to do', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_TELEMETRY: 'off' });
  try {
    env.PATH = path.join(env.HOME, 'nothing-here');
    const { calls, spawnImpl } = recordSpawn(0);
    // No: nothing is installed, and the way to do it by hand is the line from before.
    for (const no of ['n', 'no', 'N', 'later', 'q']) {
      const { runs, agentSetup } = setupThat();
      const said = await main([], { program: 'blast', env, err: sink(), out: sink(), spawnImpl, agentSetup, ...answers(no), ...browser().io }).catch((e) => e);
      assert.equal(said.message, NO_AGENT_LINE, no);
      assert.equal(said.exitCode ?? said.code, 127, no);
      assert.deepEqual(runs, [], `${no}: nothing was installed`);
    }
    // A setup that did not bring an agent: its own lines said why; this one does not send the
    // person to the same setup again. Also a setup that says it failed and left an OpenCode
    // behind (one that does not start), and one that says it went well and brought none.
    for (const how of [{ exit: 1 }, { exit: 1, brings: true }, { exit: 0, brings: false }]) {
      const failing = setupThat(how);
      const failed = await main([], { program: 'blast', env, err: sink(), out: sink(), spawnImpl, agentSetup: failing.agentSetup, ...answers(''), ...browser().io }).catch((e) => e);
      assert.equal(failed.message, 'OpenCode was not installed: the lines above say why. Install a coding agent yourself, then run blast again.', JSON.stringify(how));
      assert.equal(failed.exitCode ?? failed.code, 127);
      assert.deepEqual(failing.runs, [env.HOME]);
      fs.rmSync(path.join(env.HOME, '.hyai', 'opencode'), { recursive: true, force: true });
    }
    // Nobody to ask (a pipe, a script): no question, no install, the line as before.
    const piped = setupThat();
    const asking = answers('');
    const quiet = await main([], { program: 'blast', env, err: sink(), out: sink(), spawnImpl, agentSetup: piped.agentSetup, choose: asking.choose, interactive: false }).catch((e) => e);
    assert.equal(quiet.message, NO_AGENT_LINE);
    assert.deepEqual([piped.runs, asking.asked], [[], []]);
    // On Windows there is no sh to run the setup with: the line, and no question.
    const windows = setupThat();
    const there = answers('');
    await assert.rejects(offerAgent({ env, interactive: true, platform: 'win32', write: () => {}, ask: there.choose, setup: windows.agentSetup }), (e) => e.message === NO_AGENT_LINE && e.exitCode === 127);
    assert.deepEqual([windows.runs, there.asked], [[], []]);
    // In none of these was anybody signed in or anything started.
    assert.equal(calls.length, 0);
    assert.equal(router.seen.length, 0, 'not one request');
    assert.equal(resolveKey(env), null);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('a terminal that ends at the question (Ctrl-D on an empty line) is a no: nothing is installed', async () => {
  // The second independent read (23 Dec 2026): the end of the input read as an empty answer, and
  // an empty answer is Enter, so a Ctrl-D installed. Through the real question, as code.js asks it.
  const { Readable } = await import('node:stream');
  const { askLine } = await import('../src/prompt.js');
  const typed = (...pieces) => (question, opts) => askLine(question, { ...opts, input: Readable.from(pieces.map((p) => Buffer.from(p)), { objectMode: false }), output: sink() });
  const env = tempEnv({ PATH: '/nothing-here' });
  try {
    const ended = setupThat();
    await assert.rejects(offerAgent({ env, interactive: true, platform: 'darwin', write: () => {}, ask: typed(), setup: ended.agentSetup }), (e) => e.message === NO_AGENT_LINE && e.exitCode === 127);
    assert.deepEqual(ended.runs, [], 'nothing was installed');
    // Enter is still yes, and a y that the input ends after is still a y.
    for (const yes of [['\n'], ['y']]) {
      const enter = setupThat();
      assert.equal(await offerAgent({ env, interactive: true, platform: 'darwin', write: () => {}, ask: typed(...yes), setup: enter.agentSetup }), 'opencode', JSON.stringify(yes));
      assert.deepEqual(enter.runs, [env.HOME], JSON.stringify(yes));
      fs.rmSync(path.join(env.HOME, '.hyai', 'opencode'), { recursive: true, force: true });
    }
  } finally {
    cleanup(env);
  }
});

test('a machine that has an agent, or a launch that names one, is never offered a setup', async () => {
  const router = await mockRouter({ blast: WITH_SEAT });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'pi');
    const { calls, spawnImpl } = recordSpawn(0);
    const { runs, agentSetup } = setupThat();
    const { asked, choose } = answers();
    assert.equal(await main([], { program: 'blast', env, err: sink(), out: sink(), spawnImpl, agentSetup, choose, ...browser().io }), 0);
    assert.match(calls[0].command, /\/pi$/);
    // blast run claude without Claude Code: that agent's own install text, as before.
    const named = await main(['run', 'claude'], { program: 'blast', env, err: sink(), out: sink(), spawnImpl, agentSetup, choose, ...browser().io }).catch((e) => e);
    assert.match(named.message, /^Claude Code is not installed/);
    // hyai keeps its own words on a machine without its agent.
    env.PATH = path.join(env.HOME, 'nothing-here');
    const hyai = await main([], { program: 'hyai', env, err: sink(), out: sink(), spawnImpl, agentSetup, choose, ...browser().io }).catch((e) => e);
    assert.match(hyai.message, /^OpenCode is not installed/);
    assert.deepEqual(runs, []);
    assert.ok(!asked.some((question) => /Install OpenCode/.test(question)), asked.join(' | '));
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('the setup blast runs is hyai\'s installer, whole, with only the agent asked for, and its exit status is the answer', async () => {
  const served = { text: '#!/bin/sh\nprintf \'%s\' "$HYAI_ONLY_AGENT" >"$HOME/asked"\nexit "${SETUP_EXIT:-0}"\n', status: 200 };
  const seen = [];
  const agents = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    agents.push(req.headers['user-agent']);
    res.writeHead(served.status, served.location ? { location: served.location } : {});
    res.end(served.text);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // Another place that would hand over a script of its own, for an answer that points there.
  const elsewhere = http.createServer((req, res) => {
    seen.push(`elsewhere ${req.url}`);
    res.writeHead(200);
    res.end(served.script);
  });
  await new Promise((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
  served.script = served.text;
  const env = tempEnv({ HYAI_INSTALL_BASE: `http://127.0.0.1:${server.address().port}/cli/`, PATH: '/usr/bin:/bin' });
  try {
    const said = [];
    // Only the stand-in is ever asked: a test never reaches the real installer.
    const fetchImpl = (url, options) => {
      if (!String(url).startsWith('http://127.0.0.1:')) throw new Error(`not the stand-in: ${url}`);
      return fetch(url, options);
    };
    const run = (given = env) => runAgentSetup({ env: given, write: (text) => said.push(text), fetchImpl });
    assert.equal(await run(), 0);
    assert.deepEqual(seen, ['/cli/install.sh'], 'the installer, from where hyai is published');
    assert.match(agents[0], /^hyai-code\/\d+\.\d+\.\d+$/, 'it says which program asks, like every request of this program');
    assert.equal(fs.readFileSync(path.join(env.HOME, 'asked'), 'utf8'), '1', 'only the agent');
    assert.equal(await run({ ...env, SETUP_EXIT: '3' }), 3, 'a setup that fails is a failure');
    assert.deepEqual(said, [], 'the installer speaks for itself');
    // Not the installer (a page, a download cut off before its first line), an answer that is
    // an error whatever it carries, or no answer at all: nothing is run.
    fs.rmSync(path.join(env.HOME, 'asked'));
    for (const broken of [{ text: '<html>busy</html>', status: 200 }, { text: '', status: 200 }, { text: served.text, status: 503 }]) {
      Object.assign(served, broken);
      said.length = 0;
      assert.notEqual(await run(), 0, JSON.stringify(broken));
      assert.deepEqual(said, [`Could not download the installer from ${env.HYAI_INSTALL_BASE}install.sh.\n`], JSON.stringify(broken));
    }
    assert.notEqual(await run({ ...env, HYAI_INSTALL_BASE: 'http://127.0.0.1:9/cli' }), 0, 'nobody answers');
    // An answer that points elsewhere is not followed: another place's script is never run.
    seen.length = 0;
    said.length = 0;
    Object.assign(served, { text: '', status: 302, location: `http://127.0.0.1:${elsewhere.address().port}/cli/install.sh` });
    assert.notEqual(await run(), 0, 'a redirect');
    assert.deepEqual(seen, ['/cli/install.sh'], 'the other place is not asked');
    assert.deepEqual(said, [`Could not download the installer from ${env.HYAI_INSTALL_BASE}install.sh.\n`]);
    // An installer from before it could install the agent alone would install hyai as well (a
    // second blast on the machine): it is not run either, and the line says so.
    said.length = 0;
    Object.assign(served, { text: '#!/bin/sh\ntouch "$HOME/asked"\n', status: 200, location: null });
    assert.notEqual(await run(), 0, 'an installer without the mode');
    assert.deepEqual(said, [`The installer at ${env.HYAI_INSTALL_BASE}install.sh cannot install an agent alone yet, so nothing was run.\n`]);
    // Only a whole answer (200) is run: a part of one (206) is not the installer.
    said.length = 0;
    Object.assign(served, { text: served.script, status: 206 });
    assert.notEqual(await run(), 0, 'a part of an answer');
    assert.deepEqual(said, [`Could not download the installer from ${env.HYAI_INSTALL_BASE}install.sh.\n`]);
    // A mirror is the person's own choice, but what blast runs by itself comes over https, or
    // from this machine: a plain http address elsewhere is not even asked.
    said.length = 0;
    seen.length = 0;
    let asked = 0;
    const counting = (url, options) => {
      asked += 1;
      return fetchImpl(url, options);
    };
    assert.notEqual(await runAgentSetup({ env: { ...env, HYAI_INSTALL_BASE: 'http://mirror.example/cli' }, write: (text) => said.push(text), fetchImpl: counting }), 0, 'plain http elsewhere');
    assert.equal(asked, 0, 'nothing was fetched');
    assert.deepEqual(said, ['The installer at http://mirror.example/cli/install.sh is not on an https address, so nothing was run.\n']);
    assert.ok(!fs.existsSync(path.join(env.HOME, 'asked')), 'nothing ran');
  } finally {
    cleanup(env);
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => elsewhere.close(resolve));
  }
});

// A sign-in from the terminal that fails or runs out: the way back names the command that was
// started. Someone who installed blast has no hyai on their PATH (the Blast installer brings blast
// only), so "blast login", also for pasting a key. cli.js renames it; this keeps it so.
test('a terminal sign-in that cannot start, comes back incomplete or runs out names the command that was started', async () => {
  const grant = { device_code: 'hyd-PLACEHOLDER', user_code: 'BCDF-GHJK', expires_in: 1, interval: 1 };
  const answer = (status, body) => ({ ok: status === 200, status, json: async () => body });
  const failures = [
    [async () => answer(500, { error: { message: 'busy' } }), (name) => `The router could not start a browser sign-in (busy). Try again, or paste a key: ${name} login --key`],
    [async () => answer(200, { device_code: 'hyd-PLACEHOLDER', expires_in: 600 }), (name) => `The router's sign-in answer was not complete (no code to show, or no valid lifetime), so no browser opened. Try again, or paste a key: ${name} login --key`],
    [async (url) => (String(url).endsWith('/code') ? answer(200, grant) : answer(400, { error: { code: 'expired_token' } })), (name) => `The sign-in code expired before it was approved. Run ${name} login again.`],
  ];
  for (const [program, argv] of [['blast', []], ['blast', ['login']], ['blast', ['setup']], ['hyai', ['login']]]) {
    for (const [fetchImpl, line] of failures) {
      const env = tempEnv({ HYAI_TELEMETRY: 'off' });
      try {
        onPath(env, 'opencode');
        const said = await main(argv, { program, env, err: sink(), out: sink(), fetchImpl, spawnImpl: recordSpawn(0).spawnImpl, ...browser().io }).catch((e) => e);
        assert.equal(said.message, line(program), `${program} ${argv.join(' ')}`);
        assert.equal(resolveKey(env), null);
      } finally {
        cleanup(env);
      }
    }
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
