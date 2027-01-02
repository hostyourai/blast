import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { run } from '../src/commands/code.js';
import { adapterNames } from '../src/adapters/index.js';
import { HELP } from '../src/commands/help.js';
import { pathToFileURL } from 'node:url';
import { VERSION } from '../src/version.js';
import { PROVIDER_ID, agentDir, buildConfig, extensionSource, mergePiSettings, prepareLaunch, sessionArgs, thinkingLevelMap } from '../src/adapters/pi.js';
import { UserError } from '../src/errors.js';
import { APP_INSTANCES, mergeAppProviders, mergeSettings } from '../src/adapters/t3.js';
import { FAKE_KEY, allFiles, cleanup, fixtureRows, mockRouter, sink, tempEnv } from './helpers.js';

// Pi. `hyai run pi` (29 Nov 2026) starts Pi on the engineer's own agent directory
// (settings, extensions, MCP servers, sessions) and adds the router as a provider for the session
// with an extension file of hyai's own (`pi -e`); nothing is written into ~/.pi/agent. Pi inside
// T3 Code (16 Nov 2026) still runs on an agent directory of hyai's own per router
// (PI_CODING_AGENT_DIR), because T3 starts Pi itself and takes no arguments for it.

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

function fakeBin(env, name, output = '') {
  const dir = path.join(env.HOME, 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!/bin/sh\n${output ? `echo "${output}"\n` : ''}exit 0\n`, { mode: 0o755 });
  env.PATH = [dir, env.PATH].filter(Boolean).join(path.delimiter);
  return bin;
}

const ROWS = [
  { id: 'zai-org/GLM-5.3', display_name: 'GLM 5.3', context_length: 1048576, max_output_tokens: null, modality: 'text->text', reasoning_effort_values: ['low', 'medium', 'high'] },
  { id: 'qwen/Qwen3.8-27B', context_length: 65536, max_output_tokens: 8192, supports_images: true },
];

test('pi is an agent of hyai run, and in the help', () => {
  assert.ok(adapterNames().includes('pi'));
  assert.match(HELP, /hyai run pi {3,}the same in Pi/);
});

test('Autopilot in Pi takes the window the router states, not the 131,072 default', () => {
  const autopilot = { id: 'hyai/auto', available: true, context_length: 262144 };
  const { models } = buildConfig({ baseUrl: 'https://r.example/v1', models: ROWS, autopilot, model: 'hyai/auto' });
  const auto = models.providers[PROVIDER_ID].models.find((m) => m.id === 'hyai/auto');
  assert.equal(auto.contextWindow, 262144);
  assert.equal(auto.maxTokens, 32768);
});

test('buildConfig: one OpenAI-compatible provider, the key as a reference, limits and images from the router', () => {
  const autopilot = { id: 'hyai/auto', display_name: 'Autopilot', reasoning_effort_values: ['high'] };
  const { models, model } = buildConfig({ baseUrl: 'https://r.example/v1', models: ROWS, autopilot, model: 'zai-org/GLM-5.3' });
  const provider = models.providers[PROVIDER_ID];
  assert.equal(provider.baseUrl, 'https://r.example/v1');
  assert.equal(provider.api, 'openai-completions');
  assert.equal(provider.apiKey, '$HYAI_API_KEY');
  assert.deepEqual(Object.keys(models.providers), [PROVIDER_ID], 'only the router');
  assert.equal(model, 'zai-org/GLM-5.3');
  const [glm, qwen, auto] = provider.models;
  assert.equal(glm.name, 'GLM 5.3');
  assert.equal(glm.contextWindow, 1048576);
  assert.equal(glm.maxTokens, 32768, 'no measured output limit: 32K');
  assert.deepEqual(glm.input, ['text']);
  assert.equal(glm.reasoning, true);
  assert.deepEqual(glm.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(qwen.maxTokens, 8192);
  assert.deepEqual(qwen.input, ['text', 'image']);
  assert.equal(qwen.reasoning, false, 'no efforts named: Pi sends none');
  assert.equal(qwen.thinkingLevelMap, undefined);
  assert.equal(auto.id, 'hyai/auto');
  assert.equal(auto.reasoning, false);
  assert.deepEqual(auto.input, ['text', 'image'], 'Autopilot routes an image to a model that sees');
  assert.ok(!JSON.stringify(models).includes(FAKE_KEY));
});

test('buildConfig on a team router: every model takes an image', () => {
  const { models } = buildConfig({ baseUrl: 'https://acme.route.hostyourai.com/v1', models: ROWS, kind: 'own', model: 'zai-org/GLM-5.3' });
  for (const m of models.providers[PROVIDER_ID].models) assert.deepEqual(m.input, ['text', 'image']);
});

// On a Blast seat `--thinking off` still thought for 1,100 to 2,000 tokens a turn. Pi
// sends no effort at off, and the box thinks when no level is named. The box does take `none`.
test('thinkingLevelMap: off switches thinking off on a source that takes none, and only there', () => {
  const box = { reasoning_effort_values: ['none', 'low', 'high', 'xhigh', 'max'] };
  assert.deepEqual(thinkingLevelMap(box), { off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: 'xhigh', max: 'max' });
  assert.deepEqual(thinkingLevelMap({ reasoning_effort_values: ['None', 'LOW'] }), { off: 'none', minimal: null, low: 'low', medium: null, high: null, xhigh: null, max: null });
  // A source that is not known to take `none` gets nothing of ours at off, as before.
  assert.equal('off' in thinkingLevelMap(ROWS[0]), false);
  const { models } = buildConfig({ baseUrl: 'https://blast.route.hostyourai.com/v1', models: [{ id: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', ...box }], model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214' });
  assert.equal(models.providers[PROVIDER_ID].models[0].thinkingLevelMap.off, 'none', 'the level reaches Pi in the model entry');
});

test('thinkingLevelMap: only the efforts the source takes, the rest unsupported', () => {
  assert.deepEqual(thinkingLevelMap(ROWS[0]), { minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null });
  assert.equal(thinkingLevelMap(ROWS[1]), null);
  assert.equal(thinkingLevelMap({ reasoning_effort_values: [] }), null);
  assert.equal(thinkingLevelMap({ reasoning_effort_values: ['none'] }), null);
});

test('mergePiSettings: the router\'s main model unless the user picked another router model; the rest stays', () => {
  assert.deepEqual(mergePiSettings({}, { model: 'a', modelIds: ['a', 'b'] }), { defaultProvider: PROVIDER_ID, defaultModel: 'a', enableInstallTelemetry: false });
  const own = { defaultProvider: PROVIDER_ID, defaultModel: 'b', theme: 'dark', enableInstallTelemetry: true };
  assert.deepEqual(mergePiSettings(own, { model: 'a', modelIds: ['a', 'b'] }), own);
  assert.equal(mergePiSettings({ defaultProvider: PROVIDER_ID, defaultModel: 'gone' }, { model: 'a', modelIds: ['a'] }).defaultModel, 'a');
  assert.equal(mergePiSettings({ defaultProvider: 'anthropic', defaultModel: 'b' }, { model: 'a', modelIds: ['a', 'b'] }).defaultProvider, PROVIDER_ID);
  // No start model to give (Pi inside T3 with a seat, when nothing is usable per token): a default
  // of ours that is no longer on the list goes; one that is, and one on another provider, stay.
  assert.deepEqual(mergePiSettings({ defaultProvider: PROVIDER_ID, defaultModel: 'gone', theme: 'dark' }, { model: null, modelIds: ['a'] }), { theme: 'dark', enableInstallTelemetry: false });
  assert.deepEqual(mergePiSettings({ defaultProvider: PROVIDER_ID, defaultModel: 'gone' }, { model: null, modelIds: [] }), { enableInstallTelemetry: false });
  assert.equal(mergePiSettings({ defaultProvider: PROVIDER_ID, defaultModel: 'a' }, { model: null, modelIds: ['a'] }).defaultModel, 'a');
  assert.equal(mergePiSettings({ defaultProvider: 'anthropic', defaultModel: 'gone' }, { model: null, modelIds: ['a'] }).defaultModel, 'gone');
});

test('agentDir: one directory per router, under hyai\'s data directory', () => {
  const env = { HOME: '/h' };
  assert.equal(agentDir('https://team.route.hostyourai.com/v1', env), '/h/.local/share/hyai/pi/team.route.hostyourai.com_v1');
  assert.notEqual(agentDir('https://hostyourai.com/api/v1', env), agentDir('https://acme.route.hostyourai.com/v1', env));
});

/** What the session extension registers, by loading the written file the way Pi does, with the key in Pi's environment. */
async function registered(file, key = FAKE_KEY) {
  const calls = [];
  const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}${Math.random()}`);
  const before = process.env.HYAI_API_KEY;
  process.env.HYAI_API_KEY = key;
  try {
    mod.default({ registerProvider: (name, config) => calls.push({ name, config }) });
  } finally {
    if (before === undefined) delete process.env.HYAI_API_KEY;
    else process.env.HYAI_API_KEY = before;
  }
  return calls;
}

/** A spawn that keeps the extension file as Pi would have loaded it. */
function loadingSpawn() {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options, source: fs.readFileSync(args[1], 'utf8') });
    const child = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit('exit', 0, null));
    return child;
  };
  return { calls, spawnImpl };
}

async function registeredSource(dir, source) {
  const file = path.join(dir, `loaded-${Math.random().toString(16).slice(2)}.js`);
  fs.writeFileSync(file, source);
  return registered(file);
}

test('hyai run pi: Pi on the user\'s own agent directory, the router added for the session only', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    // The engineer's own Pi setup: settings with an extension package, their own providers, MCP servers.
    const own = path.join(env.HOME, '.pi', 'agent');
    fs.mkdirSync(path.join(own, 'extensions'), { recursive: true });
    const ownFiles = {
      'settings.json': '{\n  "defaultProvider": "anthropic",\n  "packages": ["npm:@acme/pi-tools"],   \n  "theme": "dark"\n}\n',
      'models.json': '{ "providers": { "hyai": { "baseUrl": "https://acme.route.hostyourai.com/v1", "api": "openai-completions", "apiKey": "!hyai-key" } } }',
      'mcp.json': '{"mcpServers":{"jira":{"command":"jira-mcp"}}}',
      'extensions/mine.ts': 'export default function () {}\n',
    };
    for (const [name, text] of Object.entries(ownFiles)) fs.writeFileSync(path.join(own, name), text);
    const bin = fakeBin(env, 'pi', 'pi 1.7.0');
    const { calls, spawnImpl } = loadingSpawn();
    const err = sink();
    assert.equal(await run(['pi', '--thinking', 'low'], { env, err, spawnImpl }), 0);
    const call = calls[0];
    assert.equal(call.command, bin);
    const [flag, file, ...rest] = call.args;
    assert.equal(flag, '-e');
    assert.ok(file.startsWith(path.join(env.HOME, '.cache', 'hyai', 'pi')), 'the extension is in hyai\'s cache, not in ~/.pi');
    assert.equal(fs.existsSync(file), false, 'and removed when Pi exits');
    const [{ name, config }] = await registeredSource(env.HOME, call.source);
    assert.equal(name, PROVIDER_ID);
    assert.equal(config.baseUrl, router.baseUrl);
    // Pi 0.73 sends "$HYAI_API_KEY" as it is, Pi 1.7 takes a bare name as a literal: the
    // extension reads the key from Pi's environment itself, which works on both.
    assert.equal(config.apiKey, FAKE_KEY);
    assert.ok(!call.source.includes(FAKE_KEY) && !call.source.includes('$HYAI_API_KEY'));
    assert.equal(config.api, 'openai-completions');
    // Pi 0.73 names only the OpenAI SDK; the router's harness detector reads `pi/` (hyai-route harness.rs).
    assert.equal(config.headers['User-Agent'], `pi/unknown (hyai-code/${VERSION})`);
    assert.ok(config.models.length > 0);
    assert.deepEqual(rest, ['--provider', PROVIDER_ID, '--model', config.models.find((m) => rest[3] === m.id).id, '--thinking', 'low']);
    assert.ok(!fs.existsSync(path.join(env.HOME, '.cache', 'hyai', 'pi')) || allFiles(path.join(env.HOME, '.cache', 'hyai', 'pi')).length === 0, 'nothing of the launch left in the cache');
    // Their own Pi: no agent directory of ours, no switches of ours, the key only in the environment.
    assert.equal(call.options.env.PI_CODING_AGENT_DIR, undefined);
    assert.equal(call.options.env.PI_OFFLINE, undefined);
    assert.equal(call.options.env.PI_SKIP_VERSION_CHECK, undefined);
    assert.equal(call.options.env.HYAI_API_KEY, FAKE_KEY);
    for (const [name, text] of Object.entries(ownFiles)) assert.equal(fs.readFileSync(path.join(own, name), 'utf8'), text, `${name} is byte for byte the user's`);
    assert.deepEqual(fs.readdirSync(own).sort(), ['extensions', 'mcp.json', 'models.json', 'settings.json'], 'nothing added to ~/.pi/agent');
    assert.ok(!fs.existsSync(agentDir(router.baseUrl, env)), 'no agent directory of hyai\'s own for hyai run pi');
    for (const f of allFiles(env.HOME)) assert.ok(!f.content.includes(FAKE_KEY), `no key in ${f.path}`);
    assert.match(err.text(), /Pi on model/);
    assert.match(err.text(), /your own Pi setup/);
  } finally {
    await router.close();
    cleanup(env);
  }
});

test('hyai run pi keeps an agent directory the user chose (PI_CODING_AGENT_DIR)', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, PI_CODING_AGENT_DIR: '/somewhere/else', PI_OFFLINE: '1' });
  try {
    fakeBin(env, 'pi', 'pi 1.7.0');
    const { calls, spawnImpl } = fakeSpawn();
    assert.equal(await run(['pi'], { env, err: sink(), spawnImpl }), 0);
    assert.equal(calls[0].options.env.PI_CODING_AGENT_DIR, '/somewhere/else');
    assert.equal(calls[0].options.env.PI_OFFLINE, '1');
  } finally {
    await router.close();
    cleanup(env);
  }
});

test('sessionArgs: the router\'s model unless the user names one, resumes a session or runs a Pi command', () => {
  const ext = '/c/hyai-router.js';
  const start = ['-e', ext, '--provider', PROVIDER_ID, '--model', 'hyai/auto'];
  assert.deepEqual(sessionArgs([], { extension: ext, model: 'hyai/auto' }), start);
  assert.deepEqual(sessionArgs(['-p', 'fix the test'], { extension: ext, model: 'hyai/auto' }), [...start, '-p', 'fix the test']);
  // The user's own choice of model, or a session that carries its own: only the provider is added.
  for (const own of [['--model', 'sonnet:high'], ['--model=sonnet'], ['--models', 'a,b'], ['--provider', 'anthropic'], ['-c'], ['--continue'], ['-r'], ['--resume'], ['--session', 'abc'], ['--fork', 'abc'], ['--list-models'], ['--export', 's.jsonl'], ['--help'], ['-h'], ['--version'], ['-v']]) {
    assert.deepEqual(sessionArgs(own, { extension: ext, model: 'hyai/auto' }), ['-e', ext, ...own], own.join(' '));
  }
  // A word after `--` is a prompt, not a flag.
  assert.deepEqual(sessionArgs(['--', '--model is a flag'], { extension: ext, model: 'hyai/auto' }), [...start, '--', '--model is a flag']);
  // Pi's own commands (packages, sign-in, MCP servers) run exactly as typed.
  for (const command of ['install', 'remove', 'uninstall', 'update', 'list', 'config', 'auth', 'mcp']) {
    assert.deepEqual(sessionArgs([command, 'x'], { extension: ext, model: 'hyai/auto' }), [command, 'x']);
  }
  // No model to start on: Pi's own default.
  assert.deepEqual(sessionArgs([], { extension: ext, model: null }), ['-e', ext]);
});

test('extensionSource: one registerProvider call with the router\'s models, the launch on every request, no key', async () => {
  const { models } = buildConfig({ baseUrl: 'https://r.example/v1', models: ROWS, model: 'zai-org/GLM-5.3' });
  const provider = models.providers[PROVIDER_ID];
  const source = extensionSource(provider, { 'x-hyai-launch': 'L-1' });
  assert.ok(!source.includes(FAKE_KEY));
  const env = tempEnv();
  try {
    const file = path.join(env.HOME, 'ext.js');
    fs.writeFileSync(file, source);
    const [{ name, config }] = await registered(file);
    assert.equal(name, PROVIDER_ID);
    assert.deepEqual(config.headers, { 'x-hyai-launch': 'L-1' });
    assert.equal(config.apiKey, FAKE_KEY);
    assert.deepEqual(config.models, provider.models);
    assert.equal(config.models[0].thinkingLevelMap.high, 'high', 'the effort the router takes is what Pi sends');
  } finally {
    cleanup(env);
  }
});

test('prepareLaunch: every request names Pi; telemetry on adds the launch id', async () => {
  const env = tempEnv();
  try {
    const config = buildConfig({ baseUrl: 'https://r.example/v1', models: ROWS, model: 'zai-org/GLM-5.3' });
    const cacheDir = path.join(env.HOME, 'cache');
    const telemetry = { on: true, launchId: 'L-9', organization: 'acme' };
    const launch = prepareLaunch({ bin: '/bin/pi', config, key: FAKE_KEY, env, cacheDir, telemetry });
    const [{ config: provider }] = await registered(launch.configFile);
    assert.deepEqual(provider.headers, { 'User-Agent': `pi/unknown (hyai-code/${VERSION})`, 'x-hyai-launch': 'L-9', 'x-hyai-org': 'acme' });
    assert.equal(fs.statSync(launch.configFile).mode & 0o777, 0o600);
    const plain = prepareLaunch({ bin: '/bin/pi', config, key: FAKE_KEY, env, cacheDir });
    const [{ config: bare }] = await registered(plain.configFile);
    assert.deepEqual(bare.headers, { 'User-Agent': `pi/unknown (hyai-code/${VERSION})` }, 'every Pi version is named pi, with or without telemetry');
  } finally {
    cleanup(env);
  }
});

test('prepareLaunch: resuming says where the sessions of the earlier hyai directory are', () => {
  const env = tempEnv();
  try {
    const config = buildConfig({ baseUrl: 'https://r.example/v1', models: ROWS, model: 'zai-org/GLM-5.3' });
    const cacheDir = path.join(env.HOME, 'cache');
    const old = path.join(agentDir('https://r.example/v1', env), 'sessions');
    const before = prepareLaunch({ bin: '/bin/pi', config, key: FAKE_KEY, args: ['-c'], env, cacheDir });
    assert.ok(!before.notes.some((n) => /session-dir/.test(n)));
    fs.mkdirSync(old, { recursive: true });
    const after = prepareLaunch({ bin: '/bin/pi', config, key: FAKE_KEY, args: ['-c'], env, cacheDir });
    assert.ok(after.notes.some((n) => n.includes(`--session-dir ${old}`)));
    const fresh = prepareLaunch({ bin: '/bin/pi', config, key: FAKE_KEY, args: [], env, cacheDir });
    assert.ok(!fresh.notes.some((n) => /session-dir/.test(n)), 'only when resuming');
  } finally {
    cleanup(env);
  }
});

test('mergeSettings: T3\'s Pi instance is turned on unless the user decided', () => {
  const modes = { claude: 'router', codex: 'router' };
  assert.deepEqual(mergeSettings({}, { modes, pi: true }).providerInstances.pi, { driver: 'pi', enabled: true });
  const off = { providerInstances: { pi: { driver: 'pi', enabled: false } } };
  assert.equal(mergeSettings(off, { modes, pi: true }).providerInstances.pi.enabled, false);
  assert.equal(mergeSettings({}, { modes }).providerInstances.pi, undefined);
});

test('mergeAppProviders: a HostYourAI (Pi) instance when Pi is installed, on, with the user\'s Pi binary', () => {
  const current = { providerInstances: { pi: { driver: 'pi', config: { binaryPath: '/u/pi' } } } };
  const piEnv = [{ name: 'HYAI_API_KEY', value: 'k', sensitive: true }, { name: 'PI_CODING_AGENT_DIR', value: '/d', sensitive: false }];
  const out = mergeAppProviders(current, { piEnv });
  const p = out.providerInstances[APP_INSTANCES.pi];
  assert.equal(p.driver, 'pi');
  assert.equal(p.displayName, 'HostYourAI (Pi)');
  assert.equal(p.enabled, true);
  assert.deepEqual(p.environment, piEnv);
  assert.equal(p.config.binaryPath, '/u/pi');
  assert.deepEqual(out.providerInstances.pi, current.providerInstances.pi);
  // Switched off by the user in T3: stays off on the next refresh.
  const again = mergeAppProviders({ providerInstances: { [APP_INSTANCES.pi]: { ...p, enabled: false } } }, { piEnv });
  assert.equal(again.providerInstances[APP_INSTANCES.pi].enabled, false);
  // No Pi on the machine: no instance.
  assert.equal(mergeAppProviders({}, {}).providerInstances[APP_INSTANCES.pi], undefined);
});

test('hyai run t3 starts T3\'s Pi on the router: the agent directory in the server\'s environment, Pi turned on', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 't3', 't3 v0.1.9');
    fakeBin(env, 'pi', 'pi 1.1.0');
    const { calls, spawnImpl } = fakeSpawn();
    assert.equal(await run(['t3'], { env, err: sink(), spawnImpl }), 0);
    const serverEnv = calls[0].options.env;
    assert.equal(serverEnv.PI_CODING_AGENT_DIR, agentDir(router.baseUrl, env));
    assert.equal(serverEnv.PI_OFFLINE, '1');
    assert.ok(fs.existsSync(path.join(serverEnv.PI_CODING_AGENT_DIR, 'models.json')));
    const settings = JSON.parse(fs.readFileSync(path.join(env.HOME, '.local', 'share', 'hyai', 't3', 'userdata', 'settings.json'), 'utf8'));
    assert.deepEqual(settings.providerInstances.pi, { driver: 'pi', enabled: true });
  } finally {
    await router.close();
    cleanup(env);
  }
});

test('hyai run t3 with the app and Pi installed: three HostYourAI providers, Pi on its agent directory', async () => {
  const router = await mockRouter();
  const app = path.join(tempEnv().HOME, 'T3 Code.app');
  fs.mkdirSync(app, { recursive: true });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_T3_APP: app });
  const file = path.join(env.HOME, '.t3', 'userdata', 'settings.json');
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 't3', 't3 v0.1.9');
    fakeBin(env, 'pi', 'pi 1.1.0');
    const input = new EventEmitter();
    input.isTTY = true;
    input.setEncoding = () => {};
    input.resume = () => {};
    input.pause = () => {};
    input.on('newListener', (event) => { if (event === 'data') setImmediate(() => input.emit('data', '\n')); });
    const appRunImpl = async () => ({ status: 0, stdout: '' });
    const err = sink();
    assert.equal(await run(['t3'], { env, err, spawnImpl: fakeSpawn().spawnImpl, input, appRunImpl }), 0);
    assert.match(err.text(), /next to your own Claude and Codex \(and Pi\)/);
    assert.match(err.text(), /HostYourAI, HostYourAI \(Codex\) and HostYourAI \(Pi\) are in T3 Code/);
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    const p = s.providerInstances[APP_INSTANCES.pi];
    assert.equal(p.driver, 'pi');
    assert.equal(p.enabled, true);
    const byName = Object.fromEntries(p.environment.map((e) => [e.name, e]));
    assert.deepEqual(byName.HYAI_API_KEY, { name: 'HYAI_API_KEY', value: FAKE_KEY, sensitive: true });
    assert.equal(byName.PI_CODING_AGENT_DIR.value, agentDir(router.baseUrl, env));
    assert.ok(fs.existsSync(path.join(byName.PI_CODING_AGENT_DIR.value, 'models.json')));
  } finally {
    await router.close();
    cleanup(env);
    fs.rmSync(path.dirname(app), { recursive: true, force: true });
  }
});

// The window. An engineer saw Autopilot as a 131k model while the
// model behind it serves 262k: 131,072 is this adapter's fallback, used because the router's
// row for hyai/auto carried no context_length (newer routers state it there).
test('the window the router states on a row is Pi\'s contextWindow; the default only without one', () => {
  const rows = [
    { id: 'zai-org/GLM-5.3', context_length: 262144 },
    { id: 'served/smaller', context_length: 262144, served_context_length: 200000 },
    { id: 'no/window' },
  ];
  const withWindow = { id: 'hyai/auto', available: true, context_length: 262144 };
  const entries = (autopilot) => Object.fromEntries(buildConfig({ baseUrl: 'https://r.example/v1', models: rows, autopilot, model: 'hyai/auto' }).models.providers[PROVIDER_ID].models.map((m) => [m.id, m]));
  const stated = entries(withWindow);
  assert.equal(stated['zai-org/GLM-5.3'].contextWindow, 262144);
  assert.equal(stated['served/smaller'].contextWindow, 200000, 'what a warm machine really serves wins');
  assert.equal(stated['hyai/auto'].contextWindow, 262144, 'Autopilot takes the window on its own row');
  assert.equal(stated['hyai/auto'].maxTokens, 32768);
  // No window on the row (an older router, for hyai/auto): the fallback, never zero.
  assert.equal(stated['no/window'].contextWindow, 131072);
  assert.equal(entries({ id: 'hyai/auto', available: true })['hyai/auto'].contextWindow, 131072);
});

test('hyai run pi: Autopilot\'s window from the router\'s /v1/models row is what Pi is told', async () => {
  const rows = fixtureRows().filter((r) => r.id !== 'hyai/auto');
  rows.push({ ...(fixtureRows().find((r) => r.id === 'hyai/auto') || { id: 'hyai/auto', object: 'model', available: true }), context_length: 262144 });
  const router = await mockRouter({ rows });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    fakeBin(env, 'pi', 'pi 1.7.0');
    const { calls, spawnImpl } = loadingSpawn();
    assert.equal(await run(['pi'], { env, err: sink(), spawnImpl }), 0);
    const [{ config }] = await registeredSource(env.HOME, calls[0].source);
    assert.equal(config.models.find((m) => m.id === 'hyai/auto').contextWindow, 262144);
  } finally {
    await router.close();
    cleanup(env);
  }
});

// Review of MR !1881.
// Codex 12: every launch has its own extension file, removed when its Pi exits.
test('two launches at once each get their own extension, with their own models and launch id', async () => {
  const env = tempEnv();
  try {
    const cache = path.join(env.HOME, 'cache');
    const a = prepareLaunch({ bin: '/bin/pi', config: buildConfig({ baseUrl: 'https://r.example/v1', models: [ROWS[0]], model: 'zai-org/GLM-5.3' }), key: FAKE_KEY, env, cacheDir: cache, telemetry: { on: true, launchId: 'L-a' } });
    const b = prepareLaunch({ bin: '/bin/pi', config: buildConfig({ baseUrl: 'https://r.example/v1', models: [ROWS[1]], model: 'qwen/Qwen3.8-27B' }), key: FAKE_KEY, env, cacheDir: cache, telemetry: { on: true, launchId: 'L-b' } });
    assert.notEqual(a.configFile, b.configFile);
    const [{ config: first }] = await registered(a.configFile);
    const [{ config: second }] = await registered(b.configFile);
    assert.deepEqual([first.models.map((m) => m.id), first.headers['x-hyai-launch']], [['zai-org/GLM-5.3'], 'L-a']);
    assert.deepEqual([second.models.map((m) => m.id), second.headers['x-hyai-launch']], [['qwen/Qwen3.8-27B'], 'L-b']);
    for (const launch of [a, b]) {
      assert.equal(fs.statSync(launch.configFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(launch.configFile)).mode & 0o777, 0o700);
    }
    a.cleanup();
    assert.equal(fs.existsSync(a.configFile), false);
    assert.equal(fs.existsSync(b.configFile), true, 'the other launch keeps its own');
    b.cleanup();
    // The directory being a link to somewhere else: refused.
    const elsewhere = path.join(env.HOME, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const cache2 = path.join(env.HOME, 'cache2');
    fs.mkdirSync(cache2, { recursive: true });
    fs.symlinkSync(elsewhere, path.join(cache2, 'pi'));
    assert.throws(() => prepareLaunch({ bin: '/bin/pi', config: buildConfig({ baseUrl: 'https://r.example/v1', models: ROWS, model: 'zai-org/GLM-5.3' }), key: FAKE_KEY, env, cacheDir: cache2 }), UserError);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  } finally {
    cleanup(env);
  }
});

test('R7: a model id that starts with a dash never becomes a flag of Pi', () => {
  // Pi 1.7.0 has no --model=<id> form (dist/cli/args.js: an unknown flag), so such an id is refused.
  assert.throws(() => sessionArgs([], { extension: '/c/e.js', model: '--session-dir=/tmp/x' }), (e) => e instanceof UserError && /starts with a dash/.test(e.message));
  assert.throws(() => sessionArgs(['-p', 'hi'], { extension: '/c/e.js', model: '-e' }), UserError);
  // Not ours to pass when the user names the model, continues a session or runs a Pi command.
  assert.deepEqual(sessionArgs(['-c'], { extension: '/c/e.js', model: '-e' }), ['-e', '/c/e.js', '-c']);
  assert.deepEqual(sessionArgs(['list'], { extension: '/c/e.js', model: '-e' }), ['list']);
});

// On a seat (second read of 18 Dec 2026): `pi --continue` restores the model of the earlier
// session, which can be another provider; a pick in /model can be one too. The extension keeps
// Pi on the seat: a start or a pick off the seat moves back to the seat's model, and a request
// that would still go elsewhere is stopped before it is sent.
test('extensionSource on a seat: Pi starts on, moves back to and only sends on the seat\'s model', async () => {
  const SEAT_ID = 'zai-org/GLM-5.3';
  const { models } = buildConfig({ baseUrl: 'https://r.example/v1', models: ROWS.filter((r) => r.id === SEAT_ID), model: SEAT_ID });
  const source = extensionSource(models.providers[PROVIDER_ID], {}, 'HYAI_API_KEY', { models: [SEAT_ID], start: SEAT_ID });
  const env = tempEnv();
  try {
    const file = path.join(env.HOME, 'seat-ext.js');
    fs.writeFileSync(file, source);
    const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`);
    const handlers = {};
    const set = [];
    const fakePi = {
      registerProvider: () => {},
      on: (name, fn) => { handlers[name] = fn; },
      setModel: async (m) => { set.push(m); return true; },
    };
    mod.default(fakePi);
    const seatModel = { provider: PROVIDER_ID, id: SEAT_ID };
    const other = { provider: 'openai', id: 'gpt-5.5' };
    const told = [];
    let aborted = 0;
    const ctx = (model) => ({ model, modelRegistry: { find: (p, id) => (p === PROVIDER_ID && id === SEAT_ID ? seatModel : undefined) }, ui: { notify: (m) => told.push(m) }, abort: () => { aborted += 1; } });

    await handlers.session_start({ type: 'session_start', reason: 'resume' }, ctx(other));
    assert.deepEqual(set, [seatModel], 'a restored model of another provider moves to the seat');
    await handlers.session_start({ type: 'session_start', reason: 'startup' }, ctx(seatModel));
    assert.equal(set.length, 1, 'on the seat nothing moves');
    await handlers.model_select({ type: 'model_select', model: other, source: 'set' }, ctx(other));
    assert.equal(set.length, 2);
    await handlers.model_select({ type: 'model_select', model: { provider: PROVIDER_ID, id: 'zai-org/GLM-5.3'.toUpperCase() }, source: 'set' }, ctx(seatModel));
    assert.equal(set.length, 2, 'ids compare without case');
    assert.ok(told.every((t) => /Blast seat/.test(t)) && told.length === 2, told.join(' | '));

    await handlers.before_provider_request({ type: 'before_provider_request', payload: {} }, ctx(seatModel));
    assert.equal(aborted, 0);
    await assert.rejects(Promise.resolve().then(() => handlers.before_provider_request({ type: 'before_provider_request', payload: {} }, ctx(other))), /not your Blast seat/);
    assert.equal(aborted, 1, 'the request off the seat is stopped');
  } finally {
    cleanup(env);
  }
  // Without a seat the extension only adds the provider.
  assert.ok(!extensionSource(models.providers[PROVIDER_ID], {}).includes('before_provider_request'));
});
