import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../src/cli.js';
import { configFile } from '../src/paths.js';
import { ORGANISATION, explicitAgent, loadSettings, readFile, setSetting } from '../src/settings.js';
import { askAgent } from '../src/blast-questions.js';
import { FAKE_KEY, cleanup, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// What blast starts (21 Dec 2026, the owner: "ask at the first sign-in which agent and which model
// you prefer"). One place, blast use: where (seat, router, endpoint), which agent, which model,
// written to the settings that were there already (agent, model). One moment: the first sign-in
// on this machine, by blast login, blast setup or a bare blast without a key, asks those questions
// once. Only what has more than one answer is asked, Enter keeps what is there, and one line says
// what blast starts. Never asked: without a terminal, in CI, when blast run <agent> names one, for
// a value the organisation set, and never under the name hyai.

const SEAT = { id: 8, tier: { id: 'dsflash', name: 'DeepSeek Flash' }, status: 'active', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: null };
const WITH_SEAT = { kind: 'payg', seats: [SEAT] };
const NO_SEAT = { kind: 'payg', seats: [] };
const TEAM_KEY = 'hyr-test-not-a-real-key-0000000000';

/** Agent programs on PATH (not HYAI_AGENT_BIN: that names a binary, not which agent). */
function onPath(env, ...names) {
  const dir = path.join(env.HOME, 'path-bin');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of names) fs.writeFileSync(path.join(dir, name), '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
  env.PATH = dir;
}

const tty = () => Object.assign(sink(), { isTTY: true, columns: 200 });

/** The answers a person types, in order; a question too many fails the test. */
function answers(...given) {
  const asked = [];
  const choose = async (question) => {
    asked.push(question);
    if (given.length === 0) throw new Error(`asked once too often: ${question}`);
    return given.shift();
  };
  return { asked, choose };
}

const browser = { openUrl: () => true, sleep: async () => {}, hostname: 'test-host' };
const marker = (env) => readFile(env).blast_use_intro;

test('blast login on a new machine asks once: the installed agents only, and the seat decides the model', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude', 'codex', 'pi');
    const out = tty();
    const { asked, choose } = answers('3');
    assert.equal(await main(['login', '--router', router.baseUrl], { program: 'blast', env, out, err: sink(), interactive: true, choose, ...browser }), 0);
    assert.equal(asked.length, 1, 'one question: the agent');
    const text = out.text();
    assert.match(text, /^Which agent should blast start\?$/m);
    assert.match(text, /^\* 1\. Pi$/m, 'Pi first, the default on Enter (24 Dec 2026)');
    assert.match(text, /^ {2}2\. Claude Code$/m);
    assert.match(text, /^ {2}3\. Codex CLI$/m);
    assert.ok(!/OpenCode|Hermes|T3 Code/.test(text), 'agents that are not installed are not offered');
    assert.equal(explicitAgent(env), 'codex', 'kept in the agent setting');
    assert.match(text, /^Your Blast seat runs DeepSeek Flash\.$/m, 'no model question on a seat');
    assert.match(text, /^blast starts Codex CLI on your Blast seat at HostYourAI \(DeepSeek Flash\)\. Change: blast use$/m);
    assert.equal(marker(env), 'asked');

    // Never twice: a later sign-in asks nothing.
    const again = answers();
    assert.equal(await main(['login', '--router', router.baseUrl], { program: 'blast', env, out: tty(), err: sink(), interactive: true, choose: again.choose, ...browser }), 0);
    assert.equal(again.asked.length, 0);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('Enter keeps the default: nothing is written, blast starts the first installed agent', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude', 'codex');
    const out = tty();
    const { asked, choose } = answers('');
    assert.equal(await main(['login', '--router', router.baseUrl], { program: 'blast', env, out, err: sink(), interactive: true, choose, ...browser }), 0);
    assert.equal(asked.length, 1);
    assert.equal(explicitAgent(env), null, 'Enter stores nothing');
    assert.match(out.text(), /^blast starts Claude Code on your Blast seat at HostYourAI \(DeepSeek Flash\)\. Change: blast use$/m);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('one agent installed: no question, one line that names it', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'opencode');
    const out = tty();
    const { asked, choose } = answers();
    assert.equal(await main(['login', '--router', router.baseUrl], { program: 'blast', env, out, err: sink(), interactive: true, choose, ...browser }), 0);
    assert.equal(asked.length, 0, 'one seat, one agent: nothing to ask');
    assert.match(out.text(), /^blast starts OpenCode, the agent on this machine\.$/m);
    assert.match(out.text(), /^blast starts OpenCode on your Blast seat at HostYourAI \(DeepSeek Flash\)\. Change: blast use$/m);
    assert.equal(marker(env), 'asked', 'the moment ran, with nothing to ask');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('pay as you go asks the model: best available first and on Enter, then the usable models, then Autopilot', async () => {
  const router = await mockRouter({ device: true, blast: NO_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude');
    // Without a seat blast starts on pay as you go only with the stored opt-in.
    setSetting('pay_as_you_go_fallback', 'on', env);
    const out = tty();
    // Only Claude Code here, so the agent question comes first (OpenCode is offered next to it): Enter keeps Claude Code.
    const { asked, choose } = answers('', '2');
    assert.equal(await main(['login', '--router', router.baseUrl], { program: 'blast', env, out, err: sink(), interactive: true, choose, ...browser }), 0);
    assert.equal(asked.length, 2, 'the agent, then the model');
    const text = out.text();
    assert.match(text, /^Which model should blast start on\?$/m);
    assert.match(text, /^\* 1\. Best available \(blast picks\)$/m);
    // In the preference order, warm and usable only: GLM 5.3 is cold in the fixture.
    assert.match(text, /^ {2}2\. deepseek-ai\/DeepSeek-V4\.1-Flash$/m);
    assert.ok(!/GLM-5\.3/.test(text), 'a cold model is never offered');
    assert.ok(!/embedding|whisper|loes-large/.test(text), 'not a chat model for an agent');
    assert.match(text, /^ {2}\d\. Autopilot \(hyai\/auto\): the router picks per request$/m);
    // The rows of the model question only: the agent question above it has rows of its own.
    const offered = text.slice(text.indexOf('Which model should blast start on?')).split('\n').filter((l) => /^[* ] \d\. /.test(l));
    assert.ok(offered.length <= 7, 'best available, at most five models, Autopilot');
    assert.equal(loadSettings(env).model, 'deepseek-ai/DeepSeek-V4.1-Flash', 'kept in the model setting');
    assert.match(text, /^blast starts Claude Code on pay as you go at HostYourAI \(deepseek-ai\/DeepSeek-V4\.1-Flash\)\. Change: blast use$/m);
    // No request for a model was ever sent: the list is the only read.
    assert.ok(!router.seen.some((r) => r.url.endsWith('/chat/completions')), 'nothing is probed');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('Enter at the model question keeps the model setting unset: best available', async () => {
  const router = await mockRouter({ device: true, blast: NO_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude');
    setSetting('pay_as_you_go_fallback', 'on', env);
    const out = tty();
    // Enter twice: the agent (Claude Code stays), then the model.
    const { choose } = answers('', '');
    assert.equal(await main(['login', '--router', router.baseUrl], { program: 'blast', env, out, err: sink(), interactive: true, choose, ...browser }), 0);
    assert.equal(loadSettings(env).model, null);
    assert.match(out.text(), /^blast starts Claude Code on pay as you go at HostYourAI \(best available\)\. Change: blast use$/m);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('no seat and no opt-in: no model to ask yet, and the line says how blast will start', async () => {
  const router = await mockRouter({ device: true, blast: NO_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude');
    const out = tty();
    const { asked, choose } = answers('');
    assert.equal(await main(['login', '--router', router.baseUrl], { program: 'blast', env, out, err: sink(), interactive: true, choose, ...browser }), 0);
    assert.equal(asked.length, 1, 'the agent only (Enter keeps Claude Code): there is no model to ask yet');
    assert.match(out.text(), /^blast starts Claude Code on a Blast seat once you have one, or on pay as you go when you choose it\. Change: blast use$/m);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('a team router asks the model too; a pasted key signs in just as well', async () => {
  const team = await mockRouter({ prefix: '/v1', acceptKey: TEAM_KEY });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude', 'codex');
    const out = tty();
    const { asked, choose } = answers('', '1');
    assert.equal(await main(['login', '--router', team.baseUrl, '--key'], { program: 'blast', env, out, err: sink(), interactive: true, ask: async () => TEAM_KEY, choose }), 0);
    assert.equal(asked.length, 2, 'the agent, then the model');
    assert.match(out.text(), /^blast starts Claude Code on your team's router at 127\.0\.0\.1:\d+ \(best available\)\. Change: blast use$/m);
  } finally {
    cleanup(env);
    await team.close();
  }
});

test('bare blast without a key on a new machine: the browser, the questions once, then the agent chosen starts', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude', 'codex');
    const err = tty();
    const { calls, spawnImpl } = recordSpawn(0);
    const { asked, choose } = answers('2');
    assert.equal(await main([], { program: 'blast', env, err, out: tty(), input: { isTTY: true }, interactive: true, spawnImpl, choose, linkImpl: () => {}, seatLookupSleep: async () => {}, ...browser }), 0);
    assert.equal(asked.length, 1);
    assert.match(calls[0].command, /\/codex$/, 'the agent chosen starts');
    assert.match(err.text(), /blast starts Codex CLI/);
    assert.equal(marker(env), 'asked');

    const next = answers();
    const second = recordSpawn(0);
    const err2 = tty();
    assert.equal(await main([], { program: 'blast', env, err: err2, out: tty(), input: { isTTY: true }, interactive: true, spawnImpl: second.spawnImpl, choose: next.choose, linkImpl: () => {}, seatLookupSleep: async () => {} }), 0);
    assert.equal(next.asked.length, 0, 'asked once');
    assert.match(second.calls[0].command, /\/codex$/);
    assert.ok(!/New: blast use/.test(err2.text()), 'no news after the questions');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('blast run <agent> at the first sign-in: no question, and nothing is stored', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude', 'codex');
    const { calls, spawnImpl } = recordSpawn(0);
    const { asked, choose } = answers();
    assert.equal(await main(['run', 'codex'], { program: 'blast', env, err: tty(), out: tty(), input: { isTTY: true }, interactive: true, spawnImpl, choose, linkImpl: () => {}, seatLookupSleep: async () => {}, ...browser }), 0);
    assert.equal(asked.length, 0);
    assert.match(calls[0].command, /\/codex$/);
    assert.equal(explicitAgent(env), null, 'the run wins for this run and stores nothing');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('without a terminal or in CI nothing is asked and nothing is marked', async () => {
  const router = await mockRouter({ blast: NO_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude', 'codex');
    const { asked, choose } = answers();
    // A pasted key in a script.
    assert.equal(await main(['login', '--router', router.baseUrl, '--key'], { program: 'blast', env, out: sink(), err: sink(), interactive: false, ask: async () => FAKE_KEY, choose }), 0);
    assert.equal(asked.length, 0);
    assert.equal(marker(env), undefined);
  } finally {
    cleanup(env);
    await router.close();
  }
  const ci = await mockRouter({ blast: NO_SEAT });
  const env2 = tempEnv({ HYAI_TELEMETRY: 'off', CI: 'true' });
  try {
    onPath(env2, 'claude', 'codex');
    const { asked, choose } = answers();
    assert.equal(await main(['login', '--router', ci.baseUrl, '--key'], { program: 'blast', env: env2, out: tty(), err: sink(), interactive: true, ask: async () => FAKE_KEY, choose }), 0);
    assert.equal(asked.length, 0, 'CI is never a person');
  } finally {
    cleanup(env2);
    await ci.close();
  }
});

test('an agent the organisation set is shown as theirs and not asked', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  Object.defineProperty(env, ORGANISATION, { value: { values: { agent: 'codex' }, locked: [] } });
  try {
    onPath(env, 'claude', 'codex');
    const out = tty();
    const { asked, choose } = answers();
    assert.equal(await main(['login', '--router', router.baseUrl], { program: 'blast', env, out, err: sink(), interactive: true, choose, ...browser }), 0);
    assert.equal(asked.length, 0);
    assert.match(out.text(), /^Agent: Codex CLI, set by your organisation\.$/m);
    assert.match(out.text(), /^blast starts Codex CLI on your Blast seat/m);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('blast setup: on a new machine the sign-in asks; on a signed-in machine setup asks itself; Next names blast use', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude', 'codex');
    const out = tty();
    const first = answers('2');
    await main(['setup', '--router', router.baseUrl], { program: 'blast', env, out, err: sink(), interactive: true, choose: first.choose, readManaged: () => null, ...browser });
    assert.equal(first.asked.length, 1, 'asked once, at the sign-in');
    assert.equal(explicitAgent(env), 'codex');
    assert.match(out.text(), /^ {2}blast use {2,}/m, 'Next names blast use');

    const out2 = tty();
    const again = answers('1');
    await main(['setup'], { program: 'blast', env, out: out2, err: sink(), interactive: true, choose: again.choose, readManaged: () => null });
    assert.equal(again.asked.length, 1, 'signed in already: setup asks itself, a seat and pay as you go are no choice to ask');
    assert.equal(explicitAgent(env), 'claude');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('people signed in before 0.36.0: no question on their next blast, one line once', async () => {
  const router = await mockRouter({ blast: WITH_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude', 'codex');
    // Signed in by an older blast: a stored sign-in, no marker.
    assert.equal(await main(['login', '--router', router.baseUrl, '--key'], { program: 'hyai', env, out: sink(), err: sink(), interactive: false, ask: async () => FAKE_KEY }), 0);
    const run = async () => {
      const err = tty();
      const { asked, choose } = answers();
      const { calls, spawnImpl } = recordSpawn(0);
      await main([], { program: 'blast', env, err, out: tty(), input: { isTTY: true }, interactive: true, spawnImpl, choose, linkImpl: () => {}, seatLookupSleep: async () => {} });
      return { text: err.text(), asked, calls };
    };
    const first = await run();
    assert.equal(first.asked.length, 0, 'no question');
    assert.equal(first.text.split('\n').filter((l) => /New: blast use chooses the seat, agent and model blast starts\./.test(l)).length, 1);
    assert.match(first.calls[0].command, /\/claude$/, 'and it starts as before');
    const second = await run();
    assert.ok(!/New: blast use/.test(second.text), 'once');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('the first line of a blast start names the agent it starts', async () => {
  const router = await mockRouter({ blast: WITH_SEAT });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude', 'codex');
    const bare = sink();
    assert.equal(await main([], { program: 'blast', env, err: bare, out: sink(), spawnImpl: recordSpawn(0).spawnImpl }), 0);
    assert.match(bare.text(), /^blast code: Claude Code on your Blast seat \(DeepSeek Flash\) at HostYourAI · change with blast use$/m);
    setSetting('agent', 'codex', env);
    const chosen = sink();
    const { calls, spawnImpl } = recordSpawn(0);
    assert.equal(await main([], { program: 'blast', env, err: chosen, out: sink(), spawnImpl }), 0);
    assert.match(calls[0].command, /\/codex$/, 'the agent setting decides bare blast');
    assert.match(chosen.text(), /^blast code: Codex CLI on your Blast seat \(DeepSeek Flash\) at HostYourAI · change with blast use$/m);
    const continued = recordSpawn(0);
    assert.equal(await main(['-c'], { program: 'blast', env, err: sink(), out: sink(), spawnImpl: continued.spawnImpl }), 0);
    assert.match(continued.calls[0].command, /\/codex$/, 'and blast -c');
    const named = recordSpawn(0);
    assert.equal(await main(['run', 'claude'], { program: 'blast', env, err: sink(), out: sink(), spawnImpl: named.spawnImpl }), 0);
    assert.match(named.calls[0].command, /\/claude$/, 'blast run <agent> wins over the setting');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('blast config shows the agent blast starts, refuses an unknown one with the list, and unset goes back to the first installed', async () => {
  const env = tempEnv();
  try {
    onPath(env, 'claude', 'codex');
    const shown = sink();
    await main(['config', 'get', 'agent'], { program: 'blast', env, out: shown, err: sink() });
    assert.equal(shown.text(), 'claude\n', 'what bare blast starts, not hyai\'s default');
    const refused = await main(['config', 'set', 'agent', 'vim'], { program: 'blast', env, out: sink(), err: sink() }).catch((e) => e);
    assert.match(refused.message, /^Unknown agent "vim"\. Agents: pi, claude, codex, opencode, hermes, t3, /);
    assert.ok(!fs.existsSync(configFile(env)) || readFile(env).agent === undefined, 'nothing stored');
    const set = sink();
    await main(['config', 'set', 'agent', 'codex'], { program: 'blast', env, out: set, err: sink() });
    assert.match(set.text(), /^agent = codex$/m);
    const unset = sink();
    await main(['config', 'unset', 'agent'], { program: 'blast', env, out: unset, err: sink() });
    assert.equal(unset.text(), 'agent is back to its default: blast starts the first installed agent, here Claude Code.\n');
    // hyai keeps its own default.
    const hyai = sink();
    await main(['config', 'get', 'agent'], { program: 'hyai', env, out: hyai, err: sink() });
    assert.equal(hyai.text(), 'opencode\n');
  } finally {
    cleanup(env);
  }
});

test('blast use on a terminal walks the questions and ends with the line of what starts', async () => {
  const router = await mockRouter({ blast: WITH_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude', 'codex');
    assert.equal(await main(['login', '--router', router.baseUrl, '--key'], { program: 'hyai', env, out: sink(), err: sink(), interactive: false, ask: async () => FAKE_KEY }), 0);
    const out = tty();
    const { asked, ask } = (() => { const a = answers('2', '2', '1'); return { asked: a.asked, ask: a.choose }; })();
    assert.equal(await main(['use'], { program: 'blast', env, out, err: sink(), interactive: true, ask }), 0);
    // In blast use pay as you go is a second way next to the seat: where, then the agent, then the model.
    assert.equal(asked.length, 3);
    assert.match(out.text(), /^\* 1\. Your Blast seat \(DeepSeek Flash\) at HostYourAI$/m);
    assert.match(out.text(), /^ {2}2\. Pay as you go at HostYourAI, from your credits$/m);
    assert.equal(explicitAgent(env), 'codex');
    assert.match(out.text(), /^blast starts Codex CLI on pay as you go at HostYourAI \(best available\)\. Change: blast use$/m);
    assert.equal(marker(env), 'asked', 'no news line after this');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('under the name hyai nothing is asked and nothing is said', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude', 'codex', 'opencode');
    const { asked, choose } = answers();
    assert.equal(await main(['login', '--router', router.baseUrl], { program: 'hyai', env, out: tty(), err: sink(), interactive: true, choose, ...browser }), 0);
    assert.equal(asked.length, 0);
    assert.equal(marker(env), undefined);
    const err = tty();
    const { calls, spawnImpl } = recordSpawn(0);
    await main([], { program: 'hyai', env, err, out: tty(), input: { isTTY: true }, interactive: true, spawnImpl, choose });
    assert.ok(!/New: blast use/.test(err.text()));
    assert.match(calls[0].command, /\/opencode$/, 'hyai keeps OpenCode');
  } finally {
    cleanup(env);
    await router.close();
  }
});

// An open agent offered where there is none (31 Dec 2026). On the owner's own new
// machine blast found only Claude Code, started it, and offered nothing else: "then I should get
// Pi or OpenCode, right?". Claude Code and Codex are built for their vendor's models; when they
// are all a machine has, the agent question gets one more row: OpenCode, which blast installs
// with the installer it already uses on a machine without any agent. Enter keeps the agent that
// is there, and nothing is installed without that row being chosen.

/** The installer as it leaves a machine: OpenCode in ~/.hyai, where blast finds it. Records each run. */
function installer({ exit = 0, brings = exit === 0 } = {}) {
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

const OPENCODE_ROW = /^ {2}(\d)\. OpenCode, an open agent for any model: blast installs it now$/m;

test('only Claude Code on a new machine: the agent question offers OpenCode too, and Enter keeps Claude Code', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude');
    const out = tty();
    const { asked, choose } = answers('');
    const { runs, agentSetup } = installer();
    assert.equal(await main(['login', '--router', router.baseUrl], { program: 'blast', env, out, err: sink(), interactive: true, choose, agentSetup, ...browser }), 0);
    assert.equal(asked.length, 1, 'one question: the agent, now that there is a second answer');
    const text = out.text();
    assert.match(text, /^Which agent should blast start\?$/m);
    assert.match(text, /^\* 1\. Claude Code$/m, 'the agent that is there stays the one on Enter');
    assert.equal(OPENCODE_ROW.exec(text)?.[1], '2');
    assert.equal(runs.length, 0, 'Enter installs nothing');
    assert.equal(explicitAgent(env), null, 'Enter stores nothing');
    assert.match(text, /^blast starts Claude Code on your Blast seat at HostYourAI \(DeepSeek Flash\)\. Change: blast use$/m);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('choosing the OpenCode row installs it, and blast starts OpenCode from then on', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude', 'codex');
    const out = tty();
    const { asked, choose } = answers('3');
    const { runs, agentSetup } = installer();
    assert.equal(await main(['login', '--router', router.baseUrl], { program: 'blast', env, out, err: sink(), interactive: true, choose, agentSetup, ...browser }), 0);
    assert.equal(asked.length, 1);
    const text = out.text();
    assert.match(text, /^\* 1\. Claude Code$/m);
    assert.match(text, /^ {2}2\. Codex CLI$/m);
    assert.equal(OPENCODE_ROW.exec(text)?.[1], '3', 'after the agents that are installed');
    assert.match(text, /^Installing OpenCode: its official release, checked against its SHA-256, in ~\/\.hyai\. Nothing runs as root\.$/m, 'what comes, from where and where it goes, before it runs');
    assert.deepEqual(runs, [env.HOME], 'the installer ran once');
    assert.equal(explicitAgent(env), 'opencode', 'kept in the agent setting: Claude Code comes first in the order otherwise');
    assert.match(text, /^blast starts OpenCode on your Blast seat at HostYourAI \(DeepSeek Flash\)\. Change: blast use$/m);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('an install that fails says so in one line, and blast goes on with the agent that is there', async () => {
  const router = await mockRouter({ device: true, blast: WITH_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude');
    const out = tty();
    const { choose } = answers('2');
    const { runs, agentSetup } = installer({ exit: 1 });
    assert.equal(await main(['login', '--router', router.baseUrl], { program: 'blast', env, out, err: sink(), interactive: true, choose, agentSetup, ...browser }), 0, 'the sign-in itself went well');
    assert.equal(runs.length, 1);
    const text = out.text();
    assert.match(text, /^OpenCode was not installed: the lines above say why\. blast starts Claude Code\.$/m);
    assert.equal(explicitAgent(env), null, 'nothing stored for an agent that is not there');
    assert.match(text, /^blast starts Claude Code on your Blast seat at HostYourAI \(DeepSeek Flash\)\. Change: blast use$/m);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('blast use on a terminal offers the same row', async () => {
  const router = await mockRouter({ blast: WITH_SEAT });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'codex');
    assert.equal(await main(['login', '--router', router.baseUrl, '--key'], { program: 'hyai', env, out: sink(), err: sink(), interactive: false, ask: async () => FAKE_KEY }), 0);
    const out = tty();
    // Where (the seat, or pay as you go next to it), then the agent.
    const a = answers('', '2');
    const { runs, agentSetup } = installer();
    assert.equal(await main(['use'], { program: 'blast', env, out, err: sink(), interactive: true, ask: a.choose, agentSetup }), 0);
    assert.match(out.text(), /^\* 1\. Codex CLI$/m);
    assert.equal(OPENCODE_ROW.exec(out.text())?.[1], '2');
    assert.equal(runs.length, 1);
    assert.equal(explicitAgent(env), 'opencode');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('the OpenCode row is not offered where it does not belong', async () => {
  const lines = [];
  const quiet = { write: (text) => lines.push(text), ask: async () => '' };
  const never = async () => { throw new Error('the installer must not run'); };
  // An open agent is there already: Pi, OpenCode or Hermes.
  for (const open of ['pi', 'opencode', 'hermes']) {
    const env = tempEnv({ HYAI_TELEMETRY: 'off' });
    try {
      onPath(env, 'claude', open);
      lines.length = 0;
      await askAgent({ env, ...quiet, setup: never, platform: 'darwin' });
      assert.ok(!/blast installs it now/.test(lines.join('')), `not next to ${open}`);
    } finally {
      cleanup(env);
    }
  }
  // Windows: the installer is a shell script, so there is nothing to offer and nothing to ask.
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    onPath(env, 'claude');
    lines.length = 0;
    const asking = answers();
    assert.equal(await askAgent({ env, write: quiet.write, ask: asking.choose, setup: never, platform: 'win32' }), 'claude');
    assert.equal(asking.asked.length, 0);
    assert.match(lines.join(''), /^blast starts Claude Code, the agent on this machine\.$/m);
  } finally {
    cleanup(env);
  }
});
