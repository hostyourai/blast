import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { run } from '../src/commands/code.js';
import { adapterNames } from '../src/adapters/index.js';
import { HELP } from '../src/commands/help.js';
import { APP_INSTANCES, KNOWN_BUILT_IN, appLinkFrom, chatGptConnectionFile, envEntries, mergeAppProviders, customModels, findDesktopApp, hiddenPlan, joinArgs, mergeSettings, openInDesktopApp, opensInApp, quoteArg, version } from '../src/adapters/t3.js';
import { FAKE_KEY, allFiles, cleanup, fixtureRows, mockRouter, sink, tempEnv } from './helpers.js';
import { setSetting } from '../src/settings.js';

// T3 Code (14 Nov 2026): `hyai run t3` starts T3 with Claude Code, Codex and OpenCode underneath
// set up for the router, each the way `hyai run <agent>` sets it up.

const TEAM_ROUTER = 'https://acme.route.hostyourai.com/v1';
const ROUTE_KEY = 'hyr-test-not-a-real-key-0000000000';

function fakeT3(env) {
  const dir = path.join(env.HOME, 'bin');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 't3');
  fs.writeFileSync(bin, '#!/bin/sh\necho "t3 v0.1.7"\n', { mode: 0o755 });
  return bin;
}

function fakeSpawn() {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit('exit', 0, null));
    return child;
  };
  return { calls, spawnImpl };
}

/** T3's own launch-argument tokenizer (packages/shared/src/cliArgs.ts, t3code 0.1.9), to read back what hyai writes. */
function tokenize(input) {
  const tokens = [];
  let current = '';
  let quote;
  let quoted = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quote) {
      if (c === quote) { quote = undefined; quoted = true; } else if (c === '\\' && quote === '"' && ['"', '\\', '$', '`'].includes(input[i + 1])) { current += input[++i]; } else current += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; quoted = true; } else if (/\s/.test(c)) { if (current || quoted) { tokens.push(current); current = ''; quoted = false; } } else if (c === '\\' && /[\s'"]/.test(input[i + 1] || '')) { current += input[++i]; } else current += c;
  }
  if (current || quoted) tokens.push(current);
  return tokens;
}

/** A fetch for a team router: /api/me with this access, /v1/models with the fixture rows. */
const LAUNCH_TOKEN = 'hyt-launch-token-for-tests';

function teamFetch(access, rows = fixtureRows()) {
  return async (url) => {
    if (String(url).endsWith('/api/me')) return { ok: true, status: 200, json: async () => ({ keys: [{ access }] }) };
    if (String(url).endsWith('/models')) return { ok: true, status: 200, json: async () => ({ data: rows }) };
    if (String(url).endsWith('/route/launch')) return { ok: true, status: 200, json: async () => ({ token: LAUNCH_TOKEN }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

function signInClaude(env) {
  fs.writeFileSync(path.join(env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'someone@example.com' } }));
}

function signInCodex(env) {
  fs.mkdirSync(path.join(env.HOME, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(env.HOME, '.codex', 'auth.json'), '{}');
}

const settingsOf = (env) => JSON.parse(fs.readFileSync(path.join(env.HOME, '.local', 'share', 'hyai', 't3', 'userdata', 'settings.json'), 'utf8'));

test('t3 is an agent hyai can start, and the help names it', () => {
  assert.ok(adapterNames().includes('t3'));
  assert.match(HELP, /hyai run t3 {3,}T3 Code/);
  assert.equal(version(path.join('/nonexistent', 't3')), null);
});

test('launch arguments are read back by T3 exactly as hyai meant them, quotes and all', () => {
  const args = ['-c', 'model_providers.hostyourai.name="HostYourAI"', '-c', "base_instructions=\"it's\"", '-c', 'a b'];
  assert.deepEqual(tokenize(joinArgs(args)), args);
  assert.equal(quoteArg("x'y"), "'x'\\''y'");
});

test('hyai run t3 on HostYourAI: Claude Code, Codex and OpenCode on the router models, key only in the environment', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, ANTHROPIC_API_KEY: 'sk-ant-own' });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['t3', '--port', '4000'], { env, err, spawnImpl }), 0);
    const { command, args, options } = calls[0];
    assert.equal(command, env.HYAI_AGENT_BIN);
    assert.deepEqual(args, ['--port', '4000'], 'the arguments go to t3 as they are');
    const e = options.env;
    // Claude Code: exactly as hyai run claude sets it up.
    assert.equal(e.ANTHROPIC_BASE_URL, router.baseUrl.replace(/\/v1$/, ''));
    assert.equal(e.ANTHROPIC_AUTH_TOKEN, FAKE_KEY);
    assert.equal(e.ANTHROPIC_API_KEY, undefined, 'a shell Anthropic key would win over the router key');
    // Subagents and the Default row ask for sonnet and opus; those name team rows too.
    assert.equal(e.ANTHROPIC_DEFAULT_SONNET_MODEL, e.ANTHROPIC_MODEL);
    assert.equal(e.ANTHROPIC_DEFAULT_OPUS_MODEL, e.ANTHROPIC_MODEL);
    assert.equal(e.CLAUDE_CODE_SUBAGENT_MODEL, e.ANTHROPIC_MODEL);
    // Each thread picks its own model: no window and no 1M switch of one model for all of them.
    assert.equal(e.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
    assert.equal(e.CLAUDE_CODE_DISABLE_1M_CONTEXT, undefined);
    // Codex: the -c overrides of hyai run codex, as T3's launch arguments.
    const codexArgs = tokenize(e.T3CODE_CODEX_LAUNCH_ARGS);
    assert.ok(codexArgs.includes(`model_providers.hostyourai.base_url="${router.baseUrl}"`), codexArgs.join(' '));
    assert.ok(codexArgs.includes('model_providers.hostyourai.env_key="HYAI_API_KEY"'));
    assert.ok(codexArgs.includes('model_provider="hostyourai"'));
    assert.ok(codexArgs.includes('features.apps=false'), 'no ChatGPT apps on the team models');
    assert.equal(e.HYAI_API_KEY, FAKE_KEY);
    // OpenCode: the hyai config, through OPENCODE_CONFIG.
    const oc = JSON.parse(fs.readFileSync(e.OPENCODE_CONFIG, 'utf8'));
    assert.equal(oc.provider.hostyourai.options.baseURL, router.baseUrl);
    // T3 itself on a data directory of hyai's own, never the user's ~/.t3.
    assert.equal(e.T3CODE_HOME, path.join(env.HOME, '.local', 'share', 'hyai', 't3'));
    const s = settingsOf(env);
    const slugs = s.providerInstances.claudeAgent.config.customModels.map((m) => m.slug);
    assert.ok(slugs.includes('deepseek-ai/DeepSeek-V4.1-Flash'));
    assert.equal(slugs[slugs.length - 1], 'hyai/auto', 'Autopilot last');
    assert.deepEqual(s.providerInstances.codex.config.customModels, s.providerInstances.claudeAgent.config.customModels);
    assert.equal(s.defaultModelSelection.instanceId, 'claudeAgent');
    assert.ok(slugs.includes(s.defaultModelSelection.model));
    assert.ok(slugs.includes(s.textGenerationModelSelection.model), 'titles and commit messages on a router model, not gpt-6-luna');
    for (const f of allFiles(env.HOME)) assert.ok(!f.content.includes(FAKE_KEY), `no key in ${f.path}`);
    assert.ok(!args.some((a) => a.includes(FAKE_KEY)) && !e.T3CODE_CODEX_LAUNCH_ARGS.includes(FAKE_KEY), 'the key is never an argument');
    assert.match(err.text(), /T3 Code through the router at .*Claude Code on the team's models/);
  } finally {
    await router.close();
    cleanup(env);
  }
});

test('hyai run t3 on a team that allows own subscriptions: Claude and Codex keep the own login, the key only names you', async () => {
  const env = tempEnv({ HYAI_API_KEY: ROUTE_KEY, HYAI_BASE_URL: TEAM_ROUTER });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    signInClaude(env);
    signInCodex(env);
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['t3'], { env, err, spawnImpl, fetchImpl: teamFetch({ router: null, seat: 'open', codex_seat: 'open' }) }), 0);
    const e = calls[0].options.env;
    assert.equal(e.ANTHROPIC_BASE_URL, 'https://acme.route.hostyourai.com');
    assert.match(e.ANTHROPIC_CUSTOM_HEADERS, new RegExp(`x-hyai-key: ${LAUNCH_TOKEN}`), 'a launch token, not the router key: Claude Code also sends it to Anthropic');
    assert.ok(!e.ANTHROPIC_CUSTOM_HEADERS.includes(ROUTE_KEY));
    assert.equal(e.ANTHROPIC_AUTH_TOKEN, undefined, 'the router key is never the credential');
    assert.equal(e.CLAUDE_CODE_GATEWAY_HINT_HEADERS, '1');
    const codexArgs = tokenize(e.T3CODE_CODEX_LAUNCH_ARGS);
    assert.ok(codexArgs.includes('model_providers.hyai-seat.base_url="https://acme.route.hostyourai.com/v1/codex/backend-api/codex"'));
    assert.ok(codexArgs.includes('model_providers.hyai-seat.requires_openai_auth=true'));
    assert.ok(codexArgs.includes('model_providers.hyai-seat.env_http_headers.x-hyai-key="HYAI_API_KEY"'));
    assert.ok(!codexArgs.some((a) => a.startsWith('model=')), 'T3 names the model itself');
    assert.ok(!codexArgs.some((a) => a.startsWith('features.apps')), 'the own login keeps its apps');
    assert.equal(e.ANTHROPIC_DEFAULT_SONNET_MODEL, undefined, 'sonnet stays Claude on the own login');
    const s = settingsOf(env);
    assert.equal(s.defaultModelSelection, undefined, 'the own models stay the default');
    assert.equal(s.textGenerationModelSelection, undefined, 'T3 keeps its own text model on the own login');
    assert.ok(s.providerInstances.claudeAgent.config.customModels.length > 0, 'the team rows next to the own models');
    assert.match(err.text(), /Claude Code on your own Claude account, Codex CLI on your own ChatGPT account/);
  } finally {
    cleanup(env);
  }
});

test('each agent inside T3 follows its own step: Claude on the own login, Codex on the team models', async () => {
  const env = tempEnv({ HYAI_API_KEY: ROUTE_KEY, HYAI_BASE_URL: TEAM_ROUTER });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    signInClaude(env);
    signInCodex(env);
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    const fetchImpl = teamFetch({ router: null, seat: 'open', codex_seat: 'off' });
    assert.equal(await run(['t3'], { env, err, spawnImpl, fetchImpl }), 0);
    const e = calls[0].options.env;
    assert.match(e.ANTHROPIC_CUSTOM_HEADERS, /x-hyai-key/);
    const codexArgs = tokenize(e.T3CODE_CODEX_LAUNCH_ARGS);
    assert.ok(codexArgs.includes('model_provider="hostyourai"'), 'Codex on the team models');
    const s = settingsOf(env);
    assert.equal(s.defaultModelSelection.instanceId, 'codex', 'the default goes to the agent that runs on the router');
    assert.equal(s.textGenerationModelSelection.instanceId, 'codex');
    assert.match(err.text(), /Codex runs on your team's models.*\n.*Claude Code on your own Claude account, Codex CLI on the team's models/);
  } finally {
    cleanup(env);
  }
});

test('the user\'s own T3 settings and Codex launch arguments stay; a data directory they name is never written', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, T3CODE_CODEX_LAUNCH_ARGS: "-c 'features.image_generation=true'" });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    const userdata = path.join(env.HOME, '.local', 'share', 'hyai', 't3', 'userdata');
    fs.mkdirSync(userdata, { recursive: true });
    fs.writeFileSync(path.join(userdata, 'settings.json'), JSON.stringify({ idleCompaction: 'off', providerInstances: { codex: { driver: 'codex', displayName: 'Work', config: { launchArgs: '--enable foo', homePath: '~/.codex' } } } }));
    const { calls, spawnImpl } = fakeSpawn();
    await run(['t3'], { env, err: sink(), spawnImpl });
    const s = settingsOf(env);
    assert.equal(s.idleCompaction, 'off');
    assert.equal(s.providerInstances.codex.displayName, 'Work');
    assert.equal(s.providerInstances.codex.config.homePath, '~/.codex');
    const codexArgs = tokenize(calls[0].options.env.T3CODE_CODEX_LAUNCH_ARGS);
    assert.deepEqual(codexArgs.slice(-4), ['--enable', 'foo', '-c', 'features.image_generation=true'], 'theirs after ours, so they win');

    const mine = path.join(env.HOME, 'my-t3');
    const second = fakeSpawn();
    const err = sink();
    await run(['t3'], { env: { ...env, T3CODE_HOME: mine }, err, spawnImpl: second.spawnImpl });
    assert.ok(!fs.existsSync(mine), 'nothing written there');
    assert.equal(second.calls[0].options.env.T3CODE_HOME, mine);
    assert.match(err.text(), /hyai leaves its settings alone/);
  } finally {
    await router.close();
    cleanup(env);
  }
});

test('mergeSettings: a stale default moves to a router model, a fitting one stays', () => {
  const models = [{ id: 'a/one', display_name: 'One' }, { id: 'b/two' }];
  const autopilot = { id: 'hyai/auto' };
  assert.deepEqual(customModels(models, autopilot).map((m) => m.slug), ['a/one', 'b/two', 'hyai/auto']);
  const router = { claude: 'router', codex: 'router' };
  const kept = mergeSettings({ defaultModelSelection: { instanceId: 'claudeAgent', model: 'b/two' } }, { modes: router, models, autopilot, main: 'a/one', small: 'b/two' });
  assert.equal(kept.defaultModelSelection.model, 'b/two');
  const moved = mergeSettings({ defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5' } }, { modes: router, models, autopilot, main: 'a/one', small: 'b/two' });
  assert.deepEqual(moved.defaultModelSelection, { instanceId: 'claudeAgent', model: 'a/one' });
  assert.deepEqual(moved.textGenerationModelSelection, { instanceId: 'claudeAgent', model: 'b/two' });
  const other = mergeSettings({ defaultModelSelection: { instanceId: 'cursor', model: 'x' } }, { modes: router, models, main: 'a/one' });
  assert.equal(other.defaultModelSelection.instanceId, 'cursor', 'another agent of the user is left alone');
});

/** A stand-in agent binary on PATH. */
function fakeAgent(env, name) {
  const dir = path.join(env.HOME, 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  env.PATH = [dir, env.PATH].filter(Boolean).join(path.delimiter);
}

test('on the router T3 offers only the team models: its built-in vendor models are hidden, OpenCode is on', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    fakeAgent(env, 'opencode');
    // A model T3 learned later (its saved manifest) is hidden too.
    const userdata = path.join(env.HOME, '.local', 'share', 'hyai', 't3', 'userdata');
    fs.mkdirSync(userdata, { recursive: true });
    fs.writeFileSync(path.join(userdata, 'model-manifest.json'), JSON.stringify({ manifest: { providers: { claudeAgent: { models: [{ slug: 'claude-next-6' }] } } } }));
    const err = sink();
    assert.equal(await run(['t3'], { env, err, spawnImpl: fakeSpawn().spawnImpl }), 0);
    const s = settingsOf(env);
    const hidden = s.providerModelPreferences.claudeAgent.hiddenModels;
    for (const slug of [...KNOWN_BUILT_IN.claudeAgent, 'claude-next-6']) assert.ok(hidden.includes(slug), slug);
    for (const slug of KNOWN_BUILT_IN.codex) assert.ok(s.providerModelPreferences.codex.hiddenModels.includes(slug), slug);
    const team = s.providerInstances.claudeAgent.config.customModels.map((m) => m.slug);
    assert.ok(!team.some((m) => hidden.includes(m)), 'a team model is never hidden');
    assert.deepEqual(s.providerInstances.opencode, { driver: 'opencode', enabled: true });
    assert.match(err.text(), /its own vendor models are hidden there/);
  } finally {
    await router.close();
    cleanup(env);
  }
});

// The installer's OpenCode lives in ~/.hyai/opencode, not on PATH. T3 starts OpenCode by
// name, so its folder goes on T3's PATH for this launch; otherwise T3 would list an OpenCode that
// cannot start.
test('hyai\'s own OpenCode (not on PATH) is on in T3 and its folder is on T3\'s PATH', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, PATH: '/usr/bin:/bin' });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    const own = path.join(env.HOME, '.hyai', 'opencode');
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'opencode'), '#!/bin/sh\necho 1.18.31\n', { mode: 0o755 });
    const { calls, spawnImpl } = fakeSpawn();
    assert.equal(await run(['t3'], { env, err: sink(), spawnImpl }), 0);
    assert.deepEqual(settingsOf(env).providerInstances.opencode, { driver: 'opencode', enabled: true });
    assert.equal(calls[0].options.env.PATH, `${own}${path.delimiter}/usr/bin:/bin`);

    // An OpenCode on PATH: T3's PATH is the user's own, untouched.
    fakeAgent(env, 'opencode');
    const again = fakeSpawn();
    await run(['t3'], { env, err: sink(), spawnImpl: again.spawnImpl });
    assert.equal(again.calls[0].options.env.PATH, env.PATH);
  } finally {
    await router.close();
    cleanup(env);
  }
});

test('on the own login the vendor models show again; what the user hid and turned off stays', async () => {
  const env = tempEnv({ HYAI_API_KEY: ROUTE_KEY, HYAI_BASE_URL: TEAM_ROUTER });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    fakeAgent(env, 'opencode');
    const userdata = path.join(env.HOME, '.local', 'share', 'hyai', 't3', 'userdata');
    fs.mkdirSync(userdata, { recursive: true });
    fs.writeFileSync(path.join(userdata, 'settings.json'), JSON.stringify({ providerInstances: { opencode: { driver: 'opencode', enabled: false } }, providerModelPreferences: { claudeAgent: { hiddenModels: ['claude-haiku-4-5'], modelOrder: ['x'] } } }));
    // First on the router (nobody signed in): hidden. Then both signed in on a team that allows it.
    await run(['t3'], { env, err: sink(), spawnImpl: fakeSpawn().spawnImpl, fetchImpl: teamFetch({ router: null, seat: 'open', codex_seat: 'open' }) });
    assert.ok(settingsOf(env).providerModelPreferences.claudeAgent.hiddenModels.includes('claude-opus-5-5'));
    signInClaude(env);
    signInCodex(env);
    await run(['t3'], { env, err: sink(), spawnImpl: fakeSpawn().spawnImpl, fetchImpl: teamFetch({ router: null, seat: 'open', codex_seat: 'open' }) });
    const s = settingsOf(env);
    assert.deepEqual(s.providerModelPreferences.claudeAgent, { hiddenModels: ['claude-haiku-4-5'], modelOrder: ['x'] }, 'only what hyai hid comes back');
    assert.deepEqual(s.providerModelPreferences.codex.hiddenModels, []);
    assert.equal(s.providerInstances.opencode.enabled, false, 'the user turned OpenCode off in T3');
  } finally {
    cleanup(env);
  }
});

test('T3\'s own ChatGPT connection counts as a Codex login', async () => {
  const env = tempEnv({ HYAI_API_KEY: ROUTE_KEY, HYAI_BASE_URL: TEAM_ROUTER });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    // t3code ProviderCredentialStore: provider-auth-<sha256 of "13:codex-chatgpt" + "codex">.bin
    const file = chatGptConnectionFile(path.join(env.HOME, '.local', 'share', 'hyai', 't3'));
    assert.equal(path.basename(file), 'provider-auth-1ae133fe3c42cd53ea78c5b72c17fdb6d15d8592a0da0e9c358abfc11ebf5da7.bin');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'opaque');
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['t3'], { env, err, spawnImpl, fetchImpl: teamFetch({ router: null, seat: 'open', codex_seat: 'open' }) }), 0);
    const codexArgs = tokenize(calls[0].options.env.T3CODE_CODEX_LAUNCH_ARGS);
    assert.ok(codexArgs.includes('model_provider="hyai-seat"'), 'Codex on the own login through the router');
    assert.match(err.text(), /Codex CLI on your own ChatGPT account/);
  } finally {
    cleanup(env);
  }
});

test('hiddenPlan: hides on the router only, never a team model, and takes back only its own', () => {
  const builtIn = { claudeAgent: ['c1', 'c2', 'a/one'], codex: ['g1'] };
  const rows = [{ slug: 'a/one' }];
  const first = hiddenPlan({ claudeAgent: { hiddenModels: ['mine'] } }, { modes: { claude: 'router', codex: 'seat' }, rows, builtIn });
  assert.deepEqual(first.ours, { claudeAgent: ['c1', 'c2'], codex: [] });
  assert.deepEqual(first.lists, { claudeAgent: ['mine', 'c1', 'c2'] });
  const back = hiddenPlan({ claudeAgent: { hiddenModels: first.lists.claudeAgent } }, { modes: { claude: 'seat', codex: 'seat' }, rows, builtIn, hiddenBefore: first.ours });
  assert.deepEqual(back.lists, { claudeAgent: ['mine'] });
});

// The T3 Code desktop app (16 Nov 2026): a plain `hyai run t3` on a Mac opens hyai's T3 server in
// the app through a `t3 pair` link, instead of a browser tab.

test('findDesktopApp: HYAI_T3_APP first, else a T3 Code app in /Applications on macOS only', () => {
  const listDir = (d) => (d === '/Applications' ? ['Safari.app', 'T3 Code (Beta).app'] : []);
  assert.equal(findDesktopApp({ HOME: '/h' }, { platform: 'darwin', listDir }), '/Applications/T3 Code (Beta).app');
  const both = (d) => (d === '/Applications' ? ['T3 Code (Beta).app', 'T3 Code.app'] : []);
  assert.equal(findDesktopApp({ HOME: '/h' }, { platform: 'darwin', listDir: both }), '/Applications/T3 Code.app', 'the stable app wins');
  assert.equal(findDesktopApp({ HOME: '/h' }, { platform: 'linux', listDir }), null);
  assert.equal(findDesktopApp({ HOME: '/h', HYAI_T3_APP: 'browser' }, { platform: 'darwin', listDir }), null);
  assert.equal(findDesktopApp({ HOME: '/h', HYAI_T3_APP: '/x/T3.app' }, { platform: 'linux', exists: () => true }), '/x/T3.app');
  assert.equal(findDesktopApp({ HOME: '/h', HYAI_T3_APP: '/x/T3.app' }, { exists: () => false }), null);
  assert.equal(opensInApp([], '/Applications/T3 Code.app'), true);
  assert.equal(opensInApp(['serve'], '/Applications/T3 Code.app'), false, 'arguments go to t3 as before');
  assert.equal(opensInApp([], null), false);
});

test('appLinkFrom reads the app link of t3 pair', () => {
  const out = 'Pairing with Mac (http://127.0.0.1:3773).\n\nPairing URL: http://localhost:3773/pair#token=ABC\nApp link: t3code://pair?pairingUrl=http%3A%2F%2Flocalhost%3A3773%2Fpair%23token%3DABC\nToken: ABC\n';
  assert.equal(appLinkFrom(out), 't3code://pair?pairingUrl=http%3A%2F%2Flocalhost%3A3773%2Fpair%23token%3DABC');
  assert.equal(appLinkFrom('Error: no server'), null);
});

test('openInDesktopApp retries t3 pair until the server answers, then opens the link in that app, without the key', async () => {
  const calls = [];
  let n = 0;
  const runImpl = async (command, args, env) => {
    calls.push({ command, args, env });
    if (command === 'open') return { status: 0, stdout: '' };
    n += 1;
    return n < 3 ? { status: 1, stdout: '' } : { status: 0, stdout: 'App link: t3code://pair?pairingUrl=x\n' };
  };
  const ok = await openInDesktopApp({ bin: '/bin/t3', home: '/h/t3', app: '/Applications/T3 Code.app', env: { HYAI_API_KEY: FAKE_KEY, ANTHROPIC_AUTH_TOKEN: FAKE_KEY, PATH: '/bin' }, runImpl, delayMs: 1 });
  assert.equal(ok, true);
  assert.deepEqual(calls[0].args, ['pair', '--base-dir', '/h/t3', '--label', 'hyai run t3']);
  assert.deepEqual(calls[calls.length - 1], { command: 'open', args: ['-a', '/Applications/T3 Code.app', 't3code://pair?pairingUrl=x'], env: { PATH: '/bin' } });
  for (const c of calls) assert.ok(!JSON.stringify(c.env).includes(FAKE_KEY), 'pairing needs no key');
  // A server that already exited is never paired.
  const none = [];
  assert.equal(await openInDesktopApp({ bin: 't3', home: '/h', app: 'A', alive: () => false, runImpl: async (...a) => { none.push(a); return { status: 0, stdout: '' }; } }), false);
  assert.equal(none.length, 0);
});

test('hyai run t3 with the desktop app: the server starts without a browser tab and the app gets it', async () => {
  const router = await mockRouter();
  const app = path.join(tempEnv().HOME, 'T3 Code.app');
  fs.mkdirSync(app, { recursive: true });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_T3_APP: app });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    const handed = [];
    const desktopImpl = async (opts) => { handed.push(opts); return true; };
    assert.equal(await run(['t3'], { env, err, spawnImpl, desktopImpl }), 0);
    assert.deepEqual(calls[0].args, ['--no-browser']);
    assert.equal(handed.length, 1);
    assert.equal(handed[0].app, app);
    assert.equal(handed[0].home, path.join(env.HOME, '.local', 'share', 'hyai', 't3'));
    assert.equal(handed[0].bin, env.HYAI_AGENT_BIN);
    await new Promise((r) => setImmediate(r));
    assert.match(err.text(), /handed to T3 Code: confirm "Add the backend" there/);

    // Arguments: t3 decides, no app.
    const second = fakeSpawn();
    await run(['t3', 'serve'], { env, err: sink(), spawnImpl: second.spawnImpl, desktopImpl });
    assert.deepEqual(second.calls[0].args, ['serve']);
    assert.equal(handed.length, 1);
  } finally {
    await router.close();
    cleanup(env);
    fs.rmSync(path.dirname(app), { recursive: true, force: true });
  }
});

// HostYourAI as a provider in the user's own T3 Code app, after a yes on the terminal (16 Nov 2026).

/** A terminal that answers one line. */
function ttyInput(answer) {
  const input = new EventEmitter();
  input.isTTY = true;
  input.pause = () => {};
  input.resume = () => {};
  input.setEncoding = () => {};
  // Answer once somebody listens (askLine starts after the router calls).
  input.on('newListener', (event) => {
    if (event === 'data') setImmediate(() => input.emit('data', `${answer}\n`));
  });
  return input;
}

test('envEntries: what a launch sets or changes, a left-out agent variable as empty, keys sensitive', () => {
  const base = { PATH: '/bin', ANTHROPIC_API_KEY: 'sk-ant-own', HOME: '/h' };
  const launch = { PATH: '/bin', HOME: '/h', ANTHROPIC_BASE_URL: 'https://r', ANTHROPIC_AUTH_TOKEN: 'k', OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer k' };
  assert.deepEqual(envEntries(launch, base), [
    { name: 'ANTHROPIC_API_KEY', value: '', sensitive: false },
    { name: 'ANTHROPIC_AUTH_TOKEN', value: 'k', sensitive: true },
    { name: 'ANTHROPIC_BASE_URL', value: 'https://r', sensitive: false },
    { name: 'OTEL_EXPORTER_OTLP_HEADERS', value: 'authorization=Bearer k', sensitive: true },
  ]);
});

test('mergeAppProviders: two HostYourAI instances, the user\'s own instances and settings untouched', () => {
  const current = {
    idleCompaction: 'onReturn',
    providerInstances: { claudeAgent: { driver: 'claudeAgent', config: { binaryPath: '/u/claude' } } },
    providerModelPreferences: { claudeAgent: { hiddenModels: ['x'], modelOrder: [] } },
  };
  const rows = [{ slug: 'hyai/auto', name: 'Autopilot' }];
  const out = mergeAppProviders(current, {
    claudeEnv: [{ name: 'ANTHROPIC_BASE_URL', value: 'https://r', sensitive: false }],
    codexEnv: [{ name: 'HYAI_API_KEY', value: 'k', sensitive: true }],
    codexArgs: "'-c' 'model_provider=\"hostyourai\"'",
    rows,
    builtIn: { claudeAgent: ['claude-opus-5-5'], codex: ['gpt-6-astra'] },
  });
  assert.equal(out.idleCompaction, 'onReturn');
  assert.deepEqual(out.providerInstances.claudeAgent, current.providerInstances.claudeAgent);
  assert.deepEqual(out.providerModelPreferences.claudeAgent, current.providerModelPreferences.claudeAgent);
  const c = out.providerInstances[APP_INSTANCES.claude];
  assert.equal(c.driver, 'claudeAgent');
  assert.equal(c.displayName, 'HostYourAI');
  assert.equal(c.config.binaryPath, '/u/claude', 'the user\'s own Claude binary');
  assert.deepEqual(c.config.customModels, rows);
  const x = out.providerInstances[APP_INSTANCES.codex];
  assert.equal(x.driver, 'codex');
  assert.equal(x.config.launchArgs, "'-c' 'model_provider=\"hostyourai\"'");
  assert.deepEqual(out.providerModelPreferences[APP_INSTANCES.claude].hiddenModels, ['claude-opus-5-5']);
  assert.deepEqual(out.providerModelPreferences[APP_INSTANCES.codex].hiddenModels, ['gpt-6-astra']);
});

// Review of 17 Dec 2026: the environment of hyai's instance in the app is merged by name, not
// replaced. A launch profile value the person set there stays (CLAUDE_CODE_ATTRIBUTION_HEADER=1),
// an entry of their own stays, hyai's own names follow the launch, and a stale one of hyai's goes.
test('mergeAppProviders: the instance environment is merged by name, the person\'s values and entries kept', () => {
  const current = {
    providerInstances: {
      [APP_INSTANCES.claude]: {
        driver: 'claudeAgent',
        environment: [
          { name: 'ANTHROPIC_BASE_URL', value: 'https://old', sensitive: false },
          { name: 'ANTHROPIC_MODEL', value: 'stale', sensitive: false },
          { name: 'CLAUDE_CODE_ATTRIBUTION_HEADER', value: '1', sensitive: false },
          { name: 'MY_PROXY', value: 'http://proxy.example', sensitive: false },
        ],
      },
    },
  };
  const out = mergeAppProviders(current, {
    claudeEnv: [
      { name: 'ANTHROPIC_BASE_URL', value: 'https://r', sensitive: false },
      { name: 'CLAUDE_CODE_ATTRIBUTION_HEADER', value: '0', sensitive: false },
      { name: 'CLAUDE_CODE_GATEWAY_HINT_HEADERS', value: '1', sensitive: false },
    ],
  });
  assert.deepEqual(out.providerInstances[APP_INSTANCES.claude].environment, [
    { name: 'ANTHROPIC_BASE_URL', value: 'https://r', sensitive: false },
    { name: 'CLAUDE_CODE_ATTRIBUTION_HEADER', value: '1', sensitive: false },
    { name: 'CLAUDE_CODE_GATEWAY_HINT_HEADERS', value: '1', sensitive: false },
    { name: 'MY_PROXY', value: 'http://proxy.example', sensitive: false },
  ]);
});

test('hyai run t3 with the app: asks, adds HostYourAI to the app\'s own settings, opens the app, starts no server', async () => {
  const router = await mockRouter();
  const app = path.join(tempEnv().HOME, 'T3 Code.app');
  fs.mkdirSync(app, { recursive: true });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_T3_APP: app, ANTHROPIC_API_KEY: 'sk-ant-own' });
  const file = path.join(env.HOME, '.t3', 'userdata', 'settings.json');
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ wordWrap: true }));
    const { calls, spawnImpl } = fakeSpawn();
    const opened = [];
    const appRunImpl = async (command, args) => { opened.push([command, ...args]); return { status: 0, stdout: '' }; };
    const err = sink();
    assert.equal(await run(['t3'], { env, err, spawnImpl, input: ttyInput(''), appRunImpl }), 0);
    assert.equal(calls.length, 0, 'no T3 server of hyai\'s own');
    assert.deepEqual(opened, [['open', '-a', app]]);
    assert.match(err.text(), /your router key is then stored in .*settings\.json/);
    assert.match(err.text(), /Add HostYourAI to T3 Code\? \[Y\/n\]/);
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(s.wordWrap, true, 'the user\'s settings stay');
    const c = s.providerInstances.hostyourai;
    const byName = Object.fromEntries(c.environment.map((e) => [e.name, e]));
    assert.equal(byName.ANTHROPIC_BASE_URL.value, router.baseUrl.replace(/\/v1$/, ''));
    assert.deepEqual(byName.ANTHROPIC_AUTH_TOKEN, { name: 'ANTHROPIC_AUTH_TOKEN', value: FAKE_KEY, sensitive: true });
    assert.equal(byName.ANTHROPIC_API_KEY.value, '', 'a shell Anthropic key would win over the router key');
    assert.ok(c.config.customModels.some((m) => m.slug === 'hyai/auto'));
    const x = s.providerInstances['hostyourai-codex'];
    assert.ok(tokenize(x.config.launchArgs).includes('model_provider="hostyourai"'));
    assert.ok(!x.config.launchArgs.includes(FAKE_KEY), 'the key is never an argument');
    assert.deepEqual(x.environment.find((e) => e.name === 'HYAI_API_KEY'), { name: 'HYAI_API_KEY', value: FAKE_KEY, sensitive: true });

    // Next time: no question, the models are refreshed.
    const err2 = sink();
    assert.equal(await run(['t3'], { env, err: err2, spawnImpl, input: ttyInput('n'), appRunImpl }), 0);
    assert.doesNotMatch(err2.text(), /\[Y\/n\]/);
  } finally {
    await router.close();
    cleanup(env);
    fs.rmSync(path.dirname(app), { recursive: true, force: true });
  }
});

test('hyai run t3 with the app: a no, or no terminal to ask, writes nothing and pairs instead', async () => {
  const router = await mockRouter();
  const app = path.join(tempEnv().HOME, 'T3 Code.app');
  fs.mkdirSync(app, { recursive: true });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_T3_APP: app });
  const file = path.join(env.HOME, '.t3', 'userdata', 'settings.json');
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    const desktopImpl = async () => true;
    const first = fakeSpawn();
    const err = sink();
    assert.equal(await run(['t3'], { env, err, spawnImpl: first.spawnImpl, input: ttyInput('n'), desktopImpl }), 0);
    assert.deepEqual(first.calls[0].args, ['--no-browser']);
    assert.ok(!fs.existsSync(file));
    assert.match(err.text(), /not added/);
    const second = fakeSpawn();
    const notTty = new EventEmitter();
    await run(['t3'], { env, err: sink(), spawnImpl: second.spawnImpl, input: notTty, desktopImpl });
    assert.deepEqual(second.calls[0].args, ['--no-browser']);
    assert.ok(!fs.existsSync(file));
  } finally {
    await router.close();
    cleanup(env);
    fs.rmSync(path.dirname(app), { recursive: true, force: true });
  }
});

// One key for everything (14 Dec 2026): T3 Code is a launch like any other, so the agents it
// starts carry the launch's Blast session when the key's account has a seat.
test('hyai run t3 with a Blast seat: Claude Code, Codex and OpenCode inside T3 all name the session, and the seat goes back at the end', async () => {
  const seat = { id: 8, tier: { id: 'dsflash', name: 'DeepSeek Flash' }, status: 'active', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: null };
  const router = await mockRouter({ blast: { kind: 'payg', models: seat.models, seats: [seat] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['t3', '--port', '4000'], { env, err, spawnImpl }), 0);
    const e = calls[0].options.env;
    const session = e.HYAI_BLAST_SESSION;
    assert.match(session, /^[0-9a-f-]{36}$/);
    const machine = e.HYAI_BLAST_MACHINE;
    assert.match(machine, /^[0-9a-f]{32}$/, 'this install\'s id goes with the session (machine.js)');
    assert.equal(e.ANTHROPIC_CUSTOM_HEADERS, `x-blast-session: ${session}\nx-blast-machine: ${machine}`);
    assert.ok(tokenize(e.T3CODE_CODEX_LAUNCH_ARGS).includes(`model_providers.hostyourai.http_headers.x-blast-session="${session}"`), e.T3CODE_CODEX_LAUNCH_ARGS);
    assert.ok(tokenize(e.T3CODE_CODEX_LAUNCH_ARGS).includes(`model_providers.hostyourai.http_headers.x-blast-machine="${machine}"`), e.T3CODE_CODEX_LAUNCH_ARGS);
    const oc = JSON.parse(fs.readFileSync(e.OPENCODE_CONFIG, 'utf8'));
    assert.deepEqual(oc.provider.hostyourai.options.headers, { 'x-blast-session': '{env:HYAI_BLAST_SESSION}', 'x-blast-machine': '{env:HYAI_BLAST_MACHINE}' });
    assert.match(err.text(), /hyai code: Blast: seat \(DeepSeek Flash\): deepseek-ai\/DeepSeek-V4\.1-Flash runs on a seat in this session, prepaid/);
    const end = router.seen.find((r) => r.method === 'POST' && r.url === '/api/v1/blast/runs/end');
    assert.equal(end && end.session, session);
  } finally {
    cleanup(env);
    await router.close();
  }
});

// A seat's model is only safe to offer where the request names its session (14 Dec 2026): Pi
// inside T3 and the T3 Code app read settings files that outlive the launch.
const SEAT_ONLY = 'moonshotai/Kimi-K3'; // in the fixture: dedicated only, never usable per token
const seatOn = (model) => ({ id: 8, tier: { id: 'kimi', name: 'Kimi' }, status: 'active', models: [model], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: null });

// Pi inside T3 cannot carry the seat (its settings outlive the launch), so on a seat it is off,
// with or without the stored opt-in (18 Dec 2026: on a seat every request runs on the seat's
// model; the opt-in only counts where there is no seat). Without it Pi gets no router key at all
// (pay-consent.test.js); --pay-as-you-go runs the whole T3 session pay as you go.
test('hyai run t3 with a Blast seat and the stored opt-in: Pi inside T3 is off, so no model and no key reach it, and one line says so', async () => {
  // No machine of their own on the list: the session starts on the seat.
  const rows = fixtureRows().filter((r) => r.owned !== true);
  const router = await mockRouter({ rows, blast: { kind: 'payg', models: [SEAT_ONLY], seats: [seatOn(SEAT_ONLY)] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    setSetting('pay_as_you_go_fallback', 'on', env);
    env.HYAI_AGENT_BIN = fakeT3(env);
    fakeAgent(env, 'pi');
    // A default from before the seat, on a model that is paid per token.
    const stored = path.join(env.HOME, '.local', 'share', 'hyai', 't3', 'userdata', 'settings.json');
    fs.mkdirSync(path.dirname(stored), { recursive: true });
    fs.writeFileSync(stored, JSON.stringify({ defaultModelSelection: { instanceId: 'claudeAgent', model: 'deepseek-ai/DeepSeek-V4.1-Flash' } }));
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['t3', '--port', '4000'], { env, err, spawnImpl }), 0);
    assert.deepEqual(settingsOf(env).defaultModelSelection, { instanceId: 'claudeAgent', model: SEAT_ONLY }, 'T3 starts on the seat, like every agent');
    const e = calls[0].options.env;
    // An empty agent directory of this session (second read of 18 Dec 2026): no key, no provider of the person's own.
    assert.match(String(e.PI_CODING_AGENT_DIR), /pi-off-/, 'Pi gets no agent directory with a key');
    assert.ok(!JSON.stringify(e).includes(FAKE_KEY), 'the router key is the seat relay\'s alone');
    // The three that do name the session offer the seat's model.
    assert.ok(fs.readFileSync(e.OPENCODE_CONFIG, 'utf8').includes(SEAT_ONLY));
    assert.match(err.text(), /hyai code: Pi inside T3 is off in this session: it cannot carry your Blast seat/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

// What a session on a seat lists (15 Dec 2026): the seat's model only, in the agents that run on
// the seat. Pi inside T3 is off on a seat (18 Dec 2026).
test('hyai run t3 with a Blast seat and the stored opt-in: Claude Code, Codex and OpenCode list the seat\'s model only, Pi is off', async () => {
  const rows = fixtureRows().filter((r) => r.owned !== true);
  const WARM = 'deepseek-ai/DeepSeek-V4.1-Flash';
  const router = await mockRouter({ rows, blast: { kind: 'payg', models: [WARM], seats: [seatOn(WARM)] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    setSetting('pay_as_you_go_fallback', 'on', env);
    env.HYAI_AGENT_BIN = fakeT3(env);
    fakeAgent(env, 'pi');
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['t3', '--port', '4000'], { env, err, spawnImpl }), 0);
    const e = calls[0].options.env;
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(e.OPENCODE_CONFIG, 'utf8')).provider.hostyourai.models), [WARM]);
    for (const instance of ['claudeAgent', 'codex']) {
      assert.deepEqual(settingsOf(env).providerInstances[instance].config.customModels.map((m) => m.slug), [WARM], instance);
    }
    // An empty agent directory of this session (second read of 18 Dec 2026): no key, no provider of the person's own.
    assert.match(String(e.PI_CODING_AGENT_DIR), /pi-off-/, 'Pi gets no agent directory with a key');
    assert.match(err.text(), /This session lists that model only\. Every model, pay as you go from your credits: hyai run t3 --pay-as-you-go$/m);
  } finally {
    cleanup(env);
    await router.close();
  }
});

// The stored opt-in (pay_as_you_go_fallback) is for no seat, not for a seat holder's app (second
// read of 18 Dec 2026): with it the app gets no providers paid per token either, and the session
// runs on the seat as an environment the app shows (seat-lookup.test.js has it without the opt-in).
test('hyai run t3 with the app, a Blast seat and the stored opt-in: the app gets no providers paid per token, the session runs on the seat', async () => {
  const router = await mockRouter({ blast: { kind: 'payg', models: [SEAT_ONLY], seats: [seatOn(SEAT_ONLY)] } });
  const app = path.join(tempEnv().HOME, 'T3 Code.app');
  fs.mkdirSync(app, { recursive: true });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_T3_APP: app, HYAI_TELEMETRY: 'off' });
  const file = path.join(env.HOME, '.t3', 'userdata', 'settings.json');
  try {
    setSetting('pay_as_you_go_fallback', 'on', env);
    env.HYAI_AGENT_BIN = fakeT3(env);
    fakeAgent(env, 'pi');
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['t3'], { env, err, spawnImpl, input: ttyInput(''), desktopImpl: async () => true, appRunImpl: async () => ({ status: 0, stdout: '' }) }), 0);
    assert.equal(calls.length, 1, 'the T3 server of this session runs here, on the seat');
    assert.ok(!fs.existsSync(file), 'the app got no providers');
    assert.ok(!JSON.stringify(calls[0].options.env).includes(FAKE_KEY), 'the router key stays with the seat relay');
    assert.match(err.text(), /so this session runs on your seat as an environment in the app instead\. Providers in the app, pay as you go: hyai run t3 --pay-as-you-go$/m);
  } finally {
    await router.close();
    cleanup(env);
    fs.rmSync(path.dirname(app), { recursive: true, force: true });
  }
});

test('hyai run t3 with the app and a Blast seat: a switch during launch leaves the app on the original sign-in', async () => {
  const first = await mockRouter({ blast: { kind: 'payg', models: [SEAT_ONLY], seats: [seatOn(SEAT_ONLY)] } });
  const other = `${FAKE_KEY}-other`;
  const second = await mockRouter({ acceptKey: other });
  const app = path.join(tempEnv().HOME, 'T3 Code.app');
  fs.mkdirSync(app, { recursive: true });
  const env = tempEnv({ HYAI_BASE_URL: first.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_T3_APP: app, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    const { calls, spawnImpl } = fakeSpawn();
    const fetchImpl = async (url, init) => {
      const res = await fetch(url, init);
      if (String(url).endsWith('/blast/me')) Object.assign(env, { HYAI_BASE_URL: second.baseUrl, HYAI_API_KEY: other });
      return res;
    };
    let opened = 0;
    const appRunImpl = async () => { opened += 1; return { status: 0, stdout: '' }; };
    assert.equal(await run(['t3'], { env, err: sink(), spawnImpl, fetchImpl, input: ttyInput(''), desktopImpl: async () => true, appRunImpl }), 0);
    assert.equal(env.HYAI_BASE_URL, second.baseUrl, 'the switch happened');
    assert.equal(calls.length, 1, 'the T3 server of this session runs here, on the seat');
    assert.equal(opened, 0, 'the app got no providers');
    assert.ok(!fs.existsSync(path.join(env.HOME, '.t3', 'userdata', 'settings.json')));
    assert.ok(!JSON.stringify(calls[0].options.env).includes(FAKE_KEY), 'neither key reaches the agents: the seat relay has the first');
    assert.ok(first.seen.every((r) => r.authorization === `Bearer ${FAKE_KEY}`));
    assert.equal(second.seen.length, 0);
  } finally {
    await first.close();
    await second.close();
    cleanup(env);
    fs.rmSync(path.dirname(app), { recursive: true, force: true });
  }
});

test('T3 with a Blast seat: a default model hyai wrote before the seat moves to the seat\'s model, a pick on the own login stays', () => {
  const rows = fixtureRows().filter((r) => r.available === true && r.supports_tools === true).slice(0, 3);
  const [first, second] = rows.map((r) => r.id);
  const modes = { claude: 'router', codex: 'router' };
  const before = { defaultModelSelection: { instanceId: 'claudeAgent', model: second }, textGenerationModelSelection: { instanceId: 'claudeAgent', model: second } };
  // Without a seat a default that is on the list stays, as it was.
  const kept = mergeSettings(before, { modes, models: rows, main: first, small: first });
  assert.equal(kept.defaultModelSelection.model, second);
  // With the session starting on the seat (main and small are the seat's model) T3 starts there too.
  const moved = mergeSettings(before, { modes, models: rows, main: first, small: first, prepaid: [first] });
  assert.equal(moved.defaultModelSelection.model, first);
  assert.equal(moved.textGenerationModelSelection.model, first);
  // The person set another model in hyai (main is theirs, not the seat's): nothing moves.
  const theirs = mergeSettings(before, { modes, models: rows, main: second, small: second, prepaid: [first] });
  assert.equal(theirs.defaultModelSelection.model, second);
  // OpenCode inside T3 names the session too, so a default there moves as well. Pi's stays only
  // when Pi runs in this launch (the stored opt-in: pay as you go, review of 17 Dec 2026);
  // without it Pi is off and its default moves to the seat like the others.
  const onOpenCode = mergeSettings({ defaultModelSelection: { instanceId: 'opencode', model: second } }, { modes, models: rows, main: first, small: first, prepaid: [first] });
  assert.deepEqual(onOpenCode.defaultModelSelection, { instanceId: 'claudeAgent', model: first });
  const onPi = { defaultModelSelection: { instanceId: 'pi', model: second } };
  assert.deepEqual(mergeSettings(onPi, { modes, models: rows, main: first, small: first, prepaid: [first], pi: true }).defaultModelSelection, onPi.defaultModelSelection);
  assert.deepEqual(mergeSettings(onPi, { modes, models: rows, main: first, small: first, prepaid: [first] }).defaultModelSelection, { instanceId: 'claudeAgent', model: first });
  // A default on the own login of an agent is not the router's to move.
  const own = { defaultModelSelection: { instanceId: 'codex', model: 'gpt-6-luna' } };
  assert.deepEqual(mergeSettings(own, { modes: { claude: 'router', codex: 'seat' }, models: rows, main: first, small: first, prepaid: [first] }).defaultModelSelection, own.defaultModelSelection);
});

test('hyai run t3 without a seat: Pi inside T3 starts where the session starts, Autopilot included', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    fakeAgent(env, 'pi');
    setSetting('model', 'hyai/auto', env);
    const { calls, spawnImpl } = fakeSpawn();
    assert.equal(await run(['t3', '--port', '4000'], { env, err: sink(), spawnImpl }), 0);
    const settings = JSON.parse(fs.readFileSync(path.join(calls[0].options.env.PI_CODING_AGENT_DIR, 'settings.json'), 'utf8'));
    assert.equal(settings.defaultModel, 'hyai/auto');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai run t3 with a Blast seat: the seats and the agent keep the original sign-in across a switch', async () => {
  const first = await mockRouter({ blast: { kind: 'payg', models: [SEAT_ONLY], seats: [seatOn(SEAT_ONLY)] } });
  const other = `${FAKE_KEY}-other`;
  const second = await mockRouter({ acceptKey: other, blast: { kind: 'payg', models: [], seats: [] } });
  const env = tempEnv({ HYAI_BASE_URL: first.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeT3(env);
    const fetchImpl = (url, init) => {
      if (String(url).endsWith('/blast/me')) Object.assign(env, { HYAI_BASE_URL: second.baseUrl, HYAI_API_KEY: other });
      return fetch(url, init);
    };
    const { calls, spawnImpl } = fakeSpawn();
    assert.equal(await run(['t3', '--port', '4000'], { env, err: sink(), spawnImpl, fetchImpl }), 0);
    assert.equal(env.HYAI_BASE_URL, second.baseUrl, 'the switch happened');
    assert.equal(calls.length, 1);
    assert.ok(!JSON.stringify(calls[0].options.env).includes(FAKE_KEY), 'neither key reaches T3: the seat relay has the first');
    assert.ok(!JSON.stringify(calls[0].options.env).includes(second.baseUrl));
    assert.ok(first.seen.some((r) => r.url.endsWith('/blast/me')));
    assert.ok(first.seen.some((r) => r.url.endsWith('/blast/runs/end')));
    assert.ok(first.seen.every((r) => r.authorization === `Bearer ${FAKE_KEY}`));
    assert.equal(second.seen.length, 0);
  } finally {
    cleanup(env);
    await first.close();
    await second.close();
  }
});
