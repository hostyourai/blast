import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../src/cli.js';
import { chooseFixer, inspectLaunch, promptArgs, taskPrompt, verifyArgs, FIXERS } from '../src/fix.js';
import { keyFile, storeKey } from '../src/keystore.js';
import { readFile, setSetting } from '../src/settings.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// blast fix <agent> (19 Dec 2026): the Fix my setup button on the Blast page opens it. It checks
// that agent for the seat (installed, its version, the sign-in, the seat, blast's own settings,
// the config blast hands it, one request on the seat), repairs what blast itself owns, and then
// opens a coding agent on the seat with a task that holds what it found.

const FLASH = 'deepseek-ai/DeepSeek-V4.1-Flash';
const SEAT = { id: 8, plan: 'blast', status: 'active', models: [FLASH], allowance: null };
const SEATED = { kind: 'payg', seats: [SEAT] };
const ANSWER = { id: 'x', object: 'chat.completion', model: FLASH, choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] };
const RELAY = { base: 'http://127.0.0.1:5998/v1', token: 'blast-relay-test-token' };

function fakeSeatRelay() {
  const started = [];
  return { started, impl: async (o) => { started.push(o); return { ...RELAY, port: 5998, close: async () => {} }; } };
}

/**
 * `blast fix <args>` on a machine with these agents installed (a stand-in each, on PATH), against a
 * router with a seat. Resolves to what it printed, what it started and what the router saw.
 */
async function fixOn(args, { agents = ['opencode'], blast = SEATED, chat = { status: 200, body: ANSWER }, interactive = true, answer = 'y', setup = () => {}, env: extra = {}, key = 'env' } = {}) {
  const router = await mockRouter({ blast, chat });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_TELEMETRY: 'off', ...extra });
  if (key === 'env' && !extra.HYAI_API_KEY) env.HYAI_API_KEY = FAKE_KEY;
  env.PATH = path.join(env.HOME, 'bin');
  const relay = fakeSeatRelay();
  try {
    for (const a of agents) fakeBin(env, a, '9.9.9');
    if (key === 'file') storeKey(FAKE_KEY, env);
    setup(env);
    const { calls, spawnImpl } = recordSpawn(0);
    const out = sink();
    const err = sink();
    const asked = [];
    let status = null;
    let error = null;
    try {
      status = await main(['fix', ...args], {
        program: 'blast', env, out, err, spawnImpl, seatRelayImpl: relay.impl, seatLookupSleep: async () => {}, interactive,
        ask: async (q) => { asked.push(q); return answer; }, signInImpl: async () => { throw new Error('no browser in a test'); },
      });
    } catch (e) {
      error = e;
    }
    return { status, error, calls, out: out.text(), err: err.text(), asked, seen: router.seen, relay, env, settings: readFile(env) };
  } finally {
    cleanup(env);
    await router.close();
  }
}

const prompt = (call) => {
  const i = call.args.indexOf('--prompt');
  return i >= 0 ? call.args[i + 1] : call.args[call.args.length - 1];
};

test('everything passes: each check says so, and the agent itself opens on the seat with the task', async () => {
  const r = await fixOn(['opencode']);
  assert.equal(r.error, null, r.error && r.error.message);
  assert.match(r.out, /^pass {2}OpenCode 9\.9\.9 at .*\/bin\/opencode$/m);
  assert.match(r.out, /^pass {2}Signed in at HostYourAI/m);
  assert.match(r.out, new RegExp(`^pass  Blast seat: ${FLASH}$`, 'm'));
  assert.match(r.out, /^pass {2}The config blast hands OpenCode names the router, the seat's model and its context window, and holds no key$/m);
  assert.match(r.out, /^pass {2}Your seat answered a test request in \d+ ms$/m);
  assert.doesNotMatch(r.out, /^FAIL/m);
  // The agent that fixes is OpenCode itself, through the normal seat launch.
  assert.equal(r.calls.length, 1);
  assert.match(r.calls[0].command, /\/bin\/opencode$/);
  assert.ok(r.calls[0].args.includes('--prompt'));
  assert.match(prompt(r.calls[0]), /OpenCode/);
  assert.match(r.out, /Opening OpenCode to finish the setup with you/);
  assert.equal(r.relay.started.length, 1, 'the agent runs on the seat relay, like every seat launch');
});

test('the test request goes on the seat, names the launcher, carries a trace, and the seat goes back after it', async () => {
  const r = await fixOn(['opencode']);
  const req = r.seen.find((s) => s.method === 'POST' && s.url.endsWith('/chat/completions'));
  assert.ok(req, 'one test request');
  assert.ok(req.session, 'the session header puts it on the seat');
  assert.ok(req.machine);
  assert.match(req.headers['user-agent'], /^hyai-code\/\d+\.\d+\.\d+ \(blast fix\)$/);
  assert.match(req.headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  const body = JSON.parse(req.body);
  assert.equal(body.model, FLASH);
  assert.ok(body.max_tokens <= 16);
  assert.ok(r.seen.some((s) => s.url.endsWith('/blast/runs/end') && s.session === req.session), 'the test session is given back');
});

test('the key is never printed and never in the task', async () => {
  const r = await fixOn(['opencode']);
  for (const text of [r.out, r.err, prompt(r.calls[0])]) assert.doesNotMatch(text, new RegExp(FAKE_KEY));
});

test('an agent that is not installed: FAIL with how to install it, and Claude Code opens to help', async () => {
  const r = await fixOn(['codex'], { agents: ['claude'] });
  assert.match(r.out, /^FAIL {2}Codex CLI is not installed$/m);
  assert.match(r.out, /npm install -g/);
  assert.equal(r.calls.length, 1);
  assert.match(r.calls[0].command, /\/bin\/claude$/);
  const task = prompt(r.calls[0]);
  assert.match(task, /FAIL {2}Codex CLI is not installed/);
  assert.match(r.out, /Opening Claude Code to finish setting up Codex CLI with you/);
});

test('T3 Code and Hermes take no starting task: another agent opens for them, Claude Code first', async () => {
  const t3 = await fixOn(['t3'], { agents: ['t3', 'opencode', 'claude'] });
  assert.match(t3.calls[0].command, /\/bin\/claude$/);
  assert.match(t3.out, /^skip {2}T3 Code writes its settings when it starts/m);
  const hermes = await fixOn(['hermes'], { agents: ['hermes', 'opencode'] });
  assert.match(hermes.calls[0].command, /\/bin\/opencode$/);
});

test('--with picks the agent that helps', async () => {
  const r = await fixOn(['opencode', '--with', 'claude'], { agents: ['opencode', 'claude'] });
  assert.match(r.calls[0].command, /\/bin\/claude$/);
  const bad = await fixOn(['opencode', '--with', 't3'], { agents: ['opencode', 't3'] });
  assert.match(bad.error.message, /--with takes claude, codex, opencode or pi/);
});

test('a key file others can read is made yours alone', async () => {
  const r = await fixOn(['opencode'], { key: 'file', setup: (env) => fs.chmodSync(keyFile(env), 0o644) });
  assert.match(r.out, /^fixed Your key file .* could be read by other users on this machine; now only you can \(chmod 600\)$/m);
});

test('a saved model that is not on the seat is removed, and the rest of the settings stay', async () => {
  const r = await fixOn(['opencode'], { setup: (env) => { setSetting('model', 'Qwen/Qwen3.8-27B', env); setSetting('tool_budget', 'on', env); } });
  assert.match(r.out, /^fixed Your saved model Qwen\/Qwen3\.8-27B is not on your seat, so blast removed it/m);
  assert.equal(r.settings.model, undefined);
  assert.equal(r.settings.tool_budget, 'on');
});

test('a key the router refuses, without a terminal: FAIL with the way to sign in again, no agent', async () => {
  const r = await fixOn(['opencode'], { interactive: false, env: { HYAI_API_KEY: 'hyai-rt-REFUSED' } });
  assert.match(r.out, /^FAIL {2}HYAI_API_KEY in this shell holds a key HostYourAI does not accept/m);
  assert.equal(r.calls.length, 0);
  assert.equal(r.status, 1);
});

test('no seat: FAIL with the server\'s own line, and the seat checks are skipped', async () => {
  const r = await fixOn(['opencode'], { blast: { kind: 'payg', seats: [], get_seat: { text: 'Get a Blast seat', url: 'https://hostyourai.com/app/blast' } }, interactive: false });
  assert.match(r.out, /^FAIL {2}Get a Blast seat: https:\/\/hostyourai\.com\/app\/blast$/m);
  assert.doesNotMatch(r.out, /test request/);
  assert.equal(r.seen.filter((s) => s.url.endsWith('/chat/completions')).length, 0, 'nothing paid per token');
});

test('a test request the seat does not answer: FAIL with the status and the router\'s words', async () => {
  const r = await fixOn(['opencode'], { chat: { status: 502, body: { error: { message: 'The seat box is restarting' } } }, interactive: false });
  assert.match(r.out, /^FAIL {2}Your seat did not answer a test request \(HTTP 502: The seat box is restarting\)$/m);
});

test('from the page it asks first, and a no changes nothing and opens nothing', async () => {
  const r = await fixOn(['opencode', '--from-page'], { answer: 'n', key: 'file', setup: (env) => fs.chmodSync(keyFile(env), 0o644) });
  assert.equal(r.asked.length, 1);
  assert.match(r.asked[0], /The Blast page asks to check OpenCode on this computer and open an agent to finish the setup\. Go on\? \[Y\/n\]/);
  assert.equal(r.calls.length, 0);
  assert.equal(r.seen.length, 0, 'nothing was asked of the router');
  assert.doesNotMatch(r.out, /^fixed/m);
  assert.equal(r.status, 0);
});

test('without a terminal it only checks, and says how to let an agent finish', async () => {
  const r = await fixOn(['opencode'], { interactive: false });
  assert.equal(r.calls.length, 0);
  assert.match(r.out, /Run blast fix opencode in a terminal to let an agent finish the setup with you\./);
  assert.equal(r.status, 0);
});

test('an unknown agent says which six it fixes', async () => {
  const r = await fixOn(['agy'], { interactive: false });
  assert.match(r.error.message, /blast fix takes claude, codex, opencode, pi, hermes or t3/);
  const none = await fixOn([], { interactive: false });
  assert.match(none.error.message, /Which agent\? blast fix claude, codex, opencode, pi, hermes or t3/);
});

test('the agent that helps: the broken one itself when it can start and take a task, else the first that works', () => {
  const ok = () => true;
  assert.equal(chooseFixer({ target: 'codex', usable: ok }), 'codex');
  assert.equal(chooseFixer({ target: 't3', usable: ok }), 'claude');
  assert.equal(chooseFixer({ target: 'hermes', usable: (id) => id !== 'claude' }), 'codex');
  assert.equal(chooseFixer({ target: 'codex', usable: (id) => id === 'pi' }), 'pi');
  assert.equal(chooseFixer({ target: 'codex', usable: () => false }), null);
  assert.equal(chooseFixer({ target: 'codex', usable: ok, wanted: 'opencode' }), 'opencode');
  assert.deepEqual(FIXERS, ['claude', 'codex', 'opencode', 'pi']);
});

test('each agent gets the task the way it takes a first message, and verifies the way the daily check runs it', () => {
  assert.deepEqual(promptArgs('claude', 'T'), ['T']);
  assert.deepEqual(promptArgs('codex', 'T'), ['T']);
  assert.deepEqual(promptArgs('opencode', 'T'), ['--prompt', 'T']);
  assert.deepEqual(promptArgs('pi', 'T'), ['T']);
  assert.deepEqual(verifyArgs('claude'), ['-p', 'Reply with the word OK.']);
  assert.deepEqual(verifyArgs('codex'), ['exec', '--skip-git-repo-check', 'Reply with the word OK.']);
  assert.deepEqual(verifyArgs('opencode'), ['run', 'Reply with the word OK.']);
  assert.deepEqual(verifyArgs('pi'), ['-p', 'Reply with the word OK.']);
  assert.deepEqual(verifyArgs('hermes'), ['-q', 'Reply with the word OK.', '--oneshot']);
  assert.equal(verifyArgs('t3'), null);
});

test('the task says why it was opened, typed or from the page, without claiming the other', () => {
  const typed = taskPrompt({ harness: 'codex', results: [], program: 'blast', cwd: '/work' });
  assert.match(typed, /^Help me get Codex CLI working with my Blast seat: it does not quite work with blast\. I ran blast fix codex\./);
  assert.doesNotMatch(typed, /from the Blast page/);
  const page = taskPrompt({ harness: 'codex', results: [], program: 'blast', fromPage: true });
  assert.match(page, /I opened this from Fix my setup on the Blast page\./);
});

test('the task names what was found, where the agent keeps its settings, how to verify, and the rules', () => {
  const text = taskPrompt({
    harness: 'codex',
    results: [{ kind: 'pass', text: 'Codex CLI 0.154.0 at /usr/local/bin/codex' }, { kind: 'fail', text: 'Your seat did not answer a test request (HTTP 502)' }],
    program: 'blast',
    cwd: '/Users/x/project',
  });
  assert.match(text, /Codex CLI/);
  assert.match(text, /^FAIL {2}Your seat did not answer a test request \(HTTP 502\)$/m);
  assert.match(text, /~\/\.codex\/config\.toml/);
  assert.match(text, /blast run codex exec --skip-git-repo-check "Reply with the word OK\."/);
  assert.match(text, /Never print, copy or move an API key/);
  assert.match(text, /backup/);
  assert.match(text, /\/Users\/x\/project/);
  assert.match(text, /language the person writes in/);
  assert.doesNotMatch(text, /[–—]/, 'no en or em dash');
  const allGood = taskPrompt({ harness: 'pi', results: [{ kind: 'pass', text: 'Pi 1.1.0' }], program: 'hyai' });
  assert.match(allGood, /Every check passed/);
  assert.match(allGood, /hyai run pi -p "Reply with the word OK\."/);
});

test('inspectLaunch reads what a launch hands the agent: address, model, window, and where the key is', () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'fix-inspect-'));
  try {
    const file = path.join(dir, 'c.json');
    fs.writeFileSync(file, JSON.stringify({ baseURL: 'http://127.0.0.1:9/v1', model: FLASH, limit: { context: 131072 } }));
    const good = inspectLaunch({ command: 'x', args: [], env: { OPENCODE_CONFIG: file, HYAI_API_KEY: 'TOKEN' }, configFile: file }, { base: 'http://127.0.0.1:9/v1', token: 'TOKEN', model: FLASH, window: 131072 });
    assert.deepEqual(good, { router: true, model: true, window: true, keyInFile: false, keyInArgs: false });
    fs.writeFileSync(file, JSON.stringify({ apiKey: 'TOKEN' }));
    const leaky = inspectLaunch({ command: 'x', args: ['--api-key', 'TOKEN'], env: {}, configFile: file }, { base: 'http://127.0.0.1:9/v1', token: 'TOKEN', model: FLASH, window: 131072 });
    assert.equal(leaky.keyInFile, true);
    assert.equal(leaky.keyInArgs, true);
    assert.equal(leaky.router, false);
    assert.equal(leaky.window, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
