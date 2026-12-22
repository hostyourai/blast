import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { main } from '../src/cli.js';
import { run } from '../src/commands/code.js';
import { adapterNames, getAdapter } from '../src/adapters/index.js';
import { HELP, blastHelp } from '../src/commands/help.js';
import { BLAST_ORDER } from '../src/first-run.js';
import { FIX_HARNESSES } from '../src/link.js';
import { setSetting } from '../src/settings.js';
import { VERSION } from '../src/version.js';
import * as omp from '../src/adapters/omp.js';
import { FAKE_KEY, allFiles, cleanup, fixtureRows, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// omp (oh-my-pi, https://github.com/can1357/oh-my-pi, MIT): `hyai run omp` and
// `blast run omp` on a key (team router, pay as you go) and on an own endpoint, on the user's own omp
// setup with the router added for the session by one extension file. A Blast seat is a later slice: until then it is
// refused with one line.

const { PROVIDER_ID, buildConfig, extensionSource, prepareLaunch, sessionArgs, thinkingFor, findBinary, version } = omp;

const ROWS = [
  { id: 'zai-org/GLM-5.3', display_name: 'GLM 5.3', context_length: 1048576, max_output_tokens: null, modality: 'text->text', reasoning_effort_values: ['low', 'medium', 'high'] },
  { id: 'qwen/Qwen3.8-27B', context_length: 65536, max_output_tokens: 8192, supports_images: true },
];

/** A stand-in omp in a throwaway HOME that answers --version the way omp does. */
function ompBin(env, output = 'omp/19.8.9') {
  const dir = path.join(env.HOME, 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'omp');
  fs.writeFileSync(bin, `#!/bin/sh\necho "${output}"\nexit 0\n`, { mode: 0o755 });
  return bin;
}

/** A spawn that keeps the extension file as omp would have loaded it. */
function loadingSpawn() {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const at = args.indexOf('-e');
    calls.push({ command, args, options, file: at >= 0 ? args[at + 1] : null, source: at >= 0 ? fs.readFileSync(args[at + 1], 'utf8') : null });
    const child = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit('exit', 0, null));
    return child;
  };
  return { calls, spawnImpl };
}

/** What an extension file registers, loaded the way omp does, with the key in omp's environment. */
async function registered(file, source, keyEnv = 'HYAI_API_KEY', key = FAKE_KEY) {
  if (source) fs.writeFileSync(file, source);
  const calls = [];
  const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}${Math.random()}`);
  const before = process.env[keyEnv];
  process.env[keyEnv] = key;
  try {
    mod.default({ registerProvider: (name, config) => calls.push({ name, config }) });
  } finally {
    if (before === undefined) delete process.env[keyEnv];
    else process.env[keyEnv] = before;
  }
  return calls;
}

test('omp is an agent of hyai run and blast run, in both helps, and nowhere on the first-run paths', () => {
  assert.ok(adapterNames().includes('omp'));
  assert.equal(getAdapter('omp').id, 'omp');
  // One line with Pi's: the help page of hyai stays under 40 lines (commands.test.js, capacity.test.js).
  assert.match(HELP, /^ {2}hyai run pi {3,}the same in Pi \(and in omp: hyai run omp\)$/m);
  assert.match(blastHelp(), /^ {2}blast run omp {2,}the same in omp$/m);
  // Not in the order of bare blast's picker and first run (the six agents stay six), nor in fix / link.
  assert.ok(!BLAST_ORDER.includes('omp'));
  assert.ok(!FIX_HARNESSES.includes('omp'));
});

test('thinkingFor: only the efforts the router names, in omp\'s format; none for a row without efforts', () => {
  assert.deepEqual(thinkingFor(ROWS[0]), {
    mode: 'effort',
    efforts: ['low', 'medium', 'high'],
    effortMap: { low: 'low', medium: 'medium', high: 'high' },
  });
  assert.deepEqual(thinkingFor({ reasoning_effort_values: ['high', 'MAX', 'none', 'turbo'] }).efforts, ['high', 'max'], 'only levels omp has, lowest first');
  assert.equal(thinkingFor(ROWS[1]), null, 'bare models get nothing set');
  assert.equal(thinkingFor({ reasoning_effort_values: [] }), null);
  assert.equal(thinkingFor({ reasoning_effort_values: ['none'] }), null);
  assert.equal(thinkingFor(null), null);
});

test('buildConfig: one OpenAI-compatible provider, no key in it, limits and images from the router, omp\'s thinking block', () => {
  const autopilot = { id: 'hyai/auto', display_name: 'Autopilot', reasoning_effort_values: ['high'] };
  const { models, model } = buildConfig({ baseUrl: 'https://r.example/v1', models: ROWS, autopilot, model: 'zai-org/GLM-5.3' });
  const provider = models.providers[PROVIDER_ID];
  assert.equal(PROVIDER_ID, 'hostyourai');
  assert.deepEqual(Object.keys(models.providers), [PROVIDER_ID], 'only the router');
  assert.equal(provider.baseUrl, 'https://r.example/v1');
  assert.equal(provider.api, 'openai-completions');
  assert.equal(provider.apiKey, 'HYAI_API_KEY', 'a bare variable name: omp sends "$NAME" literally');
  assert.equal(model, 'zai-org/GLM-5.3');
  const [glm, qwen, auto] = provider.models;
  assert.equal(glm.name, 'GLM 5.3');
  assert.equal(glm.reasoning, true);
  assert.deepEqual(glm.thinking, { mode: 'effort', efforts: ['low', 'medium', 'high'], effortMap: { low: 'low', medium: 'medium', high: 'high' } });
  assert.equal(glm.thinkingLevelMap, undefined, 'omp has no thinkingLevelMap (that is Pi)');
  assert.equal(glm.contextWindow, 1048576);
  assert.equal(glm.maxTokens, 32768, 'no measured output limit: 32K');
  assert.deepEqual(glm.input, ['text']);
  assert.deepEqual(glm.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(qwen.reasoning, false);
  assert.equal(qwen.thinking, undefined, 'no efforts named: no thinking block');
  assert.equal(qwen.maxTokens, 8192);
  assert.deepEqual(qwen.input, ['text', 'image']);
  assert.equal(auto.id, 'hyai/auto');
  assert.equal(auto.reasoning, false);
  assert.equal(auto.thinking, undefined, 'Autopilot picks the model: no efforts of ours');
  assert.deepEqual(auto.input, ['text', 'image']);
  assert.ok(!JSON.stringify(models).includes(FAKE_KEY));
});

test('buildConfig on a team router: every model takes an image', () => {
  const { models } = buildConfig({ baseUrl: 'https://acme.route.hostyourai.com/v1', models: ROWS, kind: 'own', model: 'zai-org/GLM-5.3' });
  for (const m of models.providers[PROVIDER_ID].models) assert.deepEqual(m.input, ['text', 'image']);
});

test('sessionArgs: the router\'s main model as provider/id unless the user names one, opens a session or runs an omp command', () => {
  const ext = '/c/hyai-router.js';
  const model = 'zai-org/GLM-5.3';
  const start = ['-e', ext, '--model', `${PROVIDER_ID}/${model}`];
  assert.deepEqual(sessionArgs([], { extension: ext, model }), start);
  assert.deepEqual(sessionArgs(['-p', 'Reply with the word OK.'], { extension: ext, model }), [...start, '-p', 'Reply with the word OK.']);
  assert.deepEqual(sessionArgs(['--thinking', 'low'], { extension: ext, model }), [...start, '--thinking', 'low']);
  // The user's own model, or a session that carries its own, or no session at all: the start model is left alone.
  for (const own of [['--model', 'anthropic/x'], ['--model=x'], ['--models', 'a,b'], ['--provider', 'anthropic'], ['--preset', 'work'], ['-c'], ['--continue'], ['-r'], ['--resume'], ['--session', 'abc'], ['--session=abc'], ['--fork', 'abc'], ['--restore'], ['--session-id', 'abc'], ['--export', 's.jsonl'], ['--help'], ['-h'], ['--version'], ['-v']]) {
    assert.deepEqual(sessionArgs(own, { extension: ext, model }), ['-e', ext, ...own], own.join(' '));
  }
  // A word after `--` is a prompt, not a flag.
  assert.deepEqual(sessionArgs(['--', '--model is a flag'], { extension: ext, model }), [...start, '--', '--model is a flag']);
  // omp's own subcommands run exactly as typed (no extension, no model), whichever of them.
  for (const command of ['install', 'update', 'config', 'auth', 'models', 'plugin', 'login', 'commit', 'stats', 'ssh']) {
    assert.deepEqual(sessionArgs([command, 'x'], { extension: ext, model }), [command, 'x'], command);
  }
  // `launch` is omp's default command and `acp` is a session over stdio: both are ours. omp moves a
  // launch-shaped command in front of the flags before it and keeps those flags (resolveCliArgv).
  assert.deepEqual(sessionArgs(['launch', 'hello'], { extension: ext, model }), [...start, 'launch', 'hello']);
  assert.deepEqual(sessionArgs(['acp'], { extension: ext, model }), [...start, 'acp']);
  // A plugin verb omp answers with a hint instead of a session goes as typed, so omp still answers
  // it; a prompt that merely starts with one of those words is a session on the router.
  for (const reserved of [['list'], ['remove'], ['upgrade'], ['marketplace', 'add', 'x'], ['uninstall', 'foo@bar']]) {
    assert.deepEqual(sessionArgs(reserved, { extension: ext, model }), reserved, reserved.join(' '));
  }
  assert.deepEqual(sessionArgs(['list', 'all', 'my', 'files'], { extension: ext, model }), [...start, 'list', 'all', 'my', 'files']);
  // No model to start on: omp's own default.
  assert.deepEqual(sessionArgs([], { extension: ext, model: null }), ['-e', ext]);
  // An id that looks like a flag is never put after --model.
  assert.throws(() => sessionArgs([], { extension: ext, model: '--help' }), /starts with a dash/);
});

test('extensionSource: one registerProvider call with the router\'s models and the launch headers, the key read from the environment', async () => {
  const { models } = buildConfig({ baseUrl: 'https://r.example/v1', models: ROWS, model: 'zai-org/GLM-5.3' });
  const provider = models.providers[PROVIDER_ID];
  const source = extensionSource(provider, { 'x-hyai-launch': 'L-1' });
  assert.ok(!source.includes(FAKE_KEY));
  assert.ok(!source.includes('$HYAI_API_KEY'), 'omp would send "$NAME" as the key');
  const env = tempEnv();
  try {
    const [{ name, config }] = await registered(path.join(env.HOME, 'ext.js'), source);
    assert.equal(name, PROVIDER_ID);
    assert.equal(config.baseUrl, 'https://r.example/v1');
    assert.equal(config.api, 'openai-completions');
    assert.equal(config.apiKey, FAKE_KEY);
    assert.deepEqual(config.headers, { 'x-hyai-launch': 'L-1' });
    assert.deepEqual(config.models, provider.models);
    assert.equal(config.models[0].thinking.effortMap.high, 'high');
    const own = await registered(path.join(env.HOME, 'ext2.js'), extensionSource(provider, {}, 'HYAI_ENDPOINT_KEY'), 'HYAI_ENDPOINT_KEY', 'sk-endpoint-FAKE');
    assert.equal(own[0].config.apiKey, 'sk-endpoint-FAKE', 'an own endpoint\'s key variable');
    assert.equal(own[0].config.headers, undefined, 'no headers when there are none');
  } finally {
    cleanup(env);
  }
});

test('findBinary: HYAI_AGENT_BIN, then PATH, then the installer\'s folder and bun\'s', () => {
  const env = tempEnv();
  try {
    assert.equal(findBinary({ ...env }), null);
    const put = (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, process.platform === 'win32' ? 'omp.exe' : 'omp');
      fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      return file;
    };
    const bun = put(path.join(env.HOME, '.bun', 'bin'));
    assert.equal(findBinary({ ...env }), bun);
    const installer = put(path.join(env.HOME, '.local', 'bin'));
    assert.equal(findBinary({ ...env }), installer, 'the installer\'s folder before bun\'s');
    const onPath = put(path.join(env.HOME, 'on-path'));
    assert.equal(findBinary({ ...env, PATH: path.dirname(onPath) }), onPath);
    assert.equal(findBinary({ ...env, HYAI_AGENT_BIN: bun }), bun);
    assert.equal(findBinary({ ...env, HYAI_AGENT_BIN: '/nowhere/omp' }), null);
  } finally {
    cleanup(env);
  }
});

test('version: omp/<v> from --version, null when omp does not answer; testedVersion and installHint are set', () => {
  const env = tempEnv();
  try {
    assert.equal(version(ompBin(env, 'omp/19.8.9')), '19.8.9');
    assert.equal(version(ompBin(env, 'omp/19.8.9-rc.1')), '19.8.9-rc.1');
    assert.equal(version(ompBin(env, 'something odd')), null);
    assert.match(omp.testedVersion, /^\d+\.\d+\.\d+/);
    assert.match(omp.installHint, /curl -fsSL https:\/\/omp\.sh\/install/);
    assert.match(omp.installHint, /bun/);
    assert.match(omp.installHint, /brew install can1357\/tap\/omp/);
    assert.match(omp.installHint, /HYAI_AGENT_BIN/);
  } finally {
    cleanup(env);
  }
});

test('prepareLaunch: the User-Agent names omp and its version, the launch headers follow, the key only in the environment', async () => {
  const env = tempEnv();
  try {
    const bin = ompBin(env, 'omp/19.8.9');
    const config = buildConfig({ baseUrl: 'https://r.example/v1', models: ROWS, model: 'zai-org/GLM-5.3' });
    const cacheDir = path.join(env.HOME, 'cache');
    const telemetry = { on: true, launchId: 'L-9', organization: 'acme' };
    const launch = prepareLaunch({ bin, config, key: FAKE_KEY, env, cacheDir, telemetry });
    const [{ config: provider }] = await registered(launch.configFile);
    // The router's harness detector reads `omp/<v>` (hyai-route harness.rs).
    assert.deepEqual(provider.headers, { 'User-Agent': `omp/19.8.9 (hyai-code/${VERSION})`, 'x-hyai-launch': 'L-9', 'x-hyai-org': 'acme' });
    assert.equal(fs.statSync(launch.configFile).mode & 0o777, 0o600);
    assert.equal(launch.command, bin);
    assert.equal(launch.env.HYAI_API_KEY, FAKE_KEY);
    assert.deepEqual(launch.args.slice(0, 4), ['-e', launch.configFile, '--model', 'hostyourai/zai-org/GLM-5.3']);
    assert.ok(launch.notes.some((n) => /your own omp setup is loaded/.test(n)));
    assert.ok(launch.notes.some((n) => /router still logs every request/.test(n)), 'telemetry on: omp is not wired to the session telemetry, said once');
    const plain = prepareLaunch({ bin, config, key: FAKE_KEY, env, cacheDir });
    const [{ config: bare }] = await registered(plain.configFile);
    assert.deepEqual(bare.headers, { 'User-Agent': `omp/19.8.9 (hyai-code/${VERSION})` });
    // An omp that does not answer --version is still named omp.
    const silent = prepareLaunch({ bin: '/nowhere/omp', config, key: FAKE_KEY, env, cacheDir });
    const [{ config: unknown }] = await registered(silent.configFile);
    assert.equal(unknown.headers['User-Agent'], `omp/unknown (hyai-code/${VERSION})`);
    launch.cleanup();
    assert.equal(fs.existsSync(launch.configFile), false);
  } finally {
    cleanup(env);
  }
});

test('hyai run omp: omp on the user\'s own setup, the router added for the session only, nothing written into ~/.omp', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    const own = path.join(env.HOME, '.omp', 'agent');
    fs.mkdirSync(own, { recursive: true });
    const ownFiles = { 'config.yml': 'modelRoles:\n  default: anthropic/claude\n', 'models.yml': 'providers: {}\n' };
    for (const [name, text] of Object.entries(ownFiles)) fs.writeFileSync(path.join(own, name), text);
    const bin = ompBin(env);
    env.HYAI_AGENT_BIN = bin;
    const { calls, spawnImpl } = loadingSpawn();
    const err = sink();
    assert.equal(await run(['omp', '--thinking', 'low'], { env, err, spawnImpl }), 0);
    const call = calls[0];
    assert.equal(call.command, bin);
    assert.equal(call.args[0], '-e');
    assert.ok(call.file.startsWith(path.join(env.HOME, '.cache', 'hyai', 'omp')), 'the extension is in hyai\'s cache, not in ~/.omp');
    assert.equal(fs.existsSync(call.file), false, 'and removed when omp exits');
    const [{ name, config }] = await registered(path.join(env.HOME, 'loaded.js'), call.source);
    assert.equal(name, PROVIDER_ID);
    assert.equal(config.baseUrl, router.baseUrl);
    assert.equal(config.apiKey, FAKE_KEY);
    assert.ok(!call.source.includes(FAKE_KEY));
    assert.equal(config.headers['User-Agent'], `omp/19.8.9 (hyai-code/${VERSION})`);
    assert.ok(config.models.length > 0);
    const [, , flag, ref, ...rest] = call.args;
    assert.equal(flag, '--model');
    assert.ok(ref.startsWith(`${PROVIDER_ID}/`) && config.models.some((m) => `${PROVIDER_ID}/${m.id}` === ref), 'the router\'s main model');
    assert.deepEqual(rest, ['--thinking', 'low']);
    // Thinking levels only where the router names efforts.
    for (const m of config.models) assert.equal(Boolean(m.thinking), m.reasoning, m.id);
    assert.equal(call.options.env.HYAI_API_KEY, FAKE_KEY);
    for (const [file, text] of Object.entries(ownFiles)) assert.equal(fs.readFileSync(path.join(own, file), 'utf8'), text, `${file} is byte for byte the user's`);
    assert.deepEqual(fs.readdirSync(own).sort(), ['config.yml', 'models.yml'], 'nothing added to ~/.omp/agent');
    for (const f of allFiles(env.HOME)) assert.ok(!f.content.includes(FAKE_KEY), `no key in ${f.path}`);
    assert.match(err.text(), /omp on model/);
  } finally {
    await router.close();
    cleanup(env);
  }
});

test('hyai run omp: a missing omp says how to install it', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    await assert.rejects(run(['omp'], { env, err: sink(), spawnImpl: recordSpawn(0).spawnImpl }), /omp\.sh\/install/);
  } finally {
    await router.close();
    cleanup(env);
  }
});

test('hyai run omp on a team router: the same launch, with the router\'s own models', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: TEAM_KEY, me: TEAM_ME });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: TEAM_KEY });
  try {
    env.HYAI_AGENT_BIN = ompBin(env);
    const { calls, spawnImpl } = loadingSpawn();
    assert.equal(await run(['omp'], { env, err: sink(), spawnImpl }), 0);
    const [{ config }] = await registered(path.join(env.HOME, 'loaded.js'), calls[0].source, 'HYAI_API_KEY', TEAM_KEY);
    assert.equal(config.baseUrl, router.baseUrl);
    assert.equal(config.apiKey, TEAM_KEY);
    assert.ok(config.models.every((m) => m.input.includes('image')), 'a team router describes an image for a model that cannot see');
  } finally {
    await router.close();
    cleanup(env);
  }
});

const TEAM_KEY = 'hyr-REPLACE_ME_PLACEHOLDER';
/** GET /api/me of hyai-route for a team key. */
const TEAM_ME = {
  user: { id: 'usr_1', name: 'Ada Lovelace', role: 'member' },
  teams: [{ id: 'team_1', name: 'Frontend Engineering', role: 'owner', router: 'Frontend Engineering models', eu_only: true, members: 4 }],
  keys: [{ id: 'key_1', name: 'laptop', prefix: 'hyr-AbCdEf', access: { team: 'Frontend Engineering', router: null, seat: 'open', codex_seat: 'open' } }],
  month: '2026-11',
};

/** An OpenAI-compatible endpoint on 127.0.0.1 (a local Ollama): GET /v1/models, every request recorded. */
async function fakeEndpoint(ids = ['local-coder']) {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200);
      res.end(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model', owned_by: 'library' })) }));
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${server.address().port}`;
  return { root, base: `${root}/v1`, seen, close: () => new Promise((r) => server.close(r)) };
}

test('blast run omp on your own endpoint: its models, its key variable, no seat, no telemetry, no HostYourAI key anywhere', async () => {
  const ep = await fakeEndpoint();
  const env = tempEnv({ HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'on' });
  try {
    const io = { err: sink(), out: sink(), interactive: true, ask: async () => '' };
    assert.equal(await main(['login', '--endpoint', ep.root], { program: 'blast', env, ...io }), 0);
    env.HYAI_AGENT_BIN = ompBin(env);
    const { calls, spawnImpl } = loadingSpawn();
    const err = sink();
    assert.equal(await main(['run', 'omp'], { program: 'blast', env, err, out: sink(), spawnImpl }), 0);
    const call = calls[0];
    assert.deepEqual(call.args.slice(0, 1), ['-e']);
    assert.equal(call.args[2], '--model');
    assert.equal(call.args[3], 'hostyourai/local-coder');
    const [{ config }] = await registered(path.join(env.HOME, 'loaded.js'), call.source, 'HYAI_ENDPOINT_KEY', 'sk-none');
    assert.equal(config.baseUrl, ep.base);
    assert.deepEqual(config.models.map((m) => m.id), ['local-coder']);
    assert.ok(!Object.values(call.options.env).some((v) => String(v).includes(FAKE_KEY)), 'the HostYourAI key is in no variable of omp');
    assert.equal(call.options.env.HYAI_API_KEY, undefined);
    assert.ok(!call.source.includes(FAKE_KEY));
    assert.match(err.text(), /omp on model local-coder from your endpoint at http:\/\/127\.0\.0\.1:\d+\/v1: no seat and no telemetry/);
    for (const r of ep.seen) assert.ok(!JSON.stringify(r.headers).includes(FAKE_KEY));
  } finally {
    cleanup(env);
    await ep.close();
  }
});

test('the own-endpoint refusal line names omp next to the agents that run there', async () => {
  const ep = await fakeEndpoint();
  const env = tempEnv({ HYAI_API_KEY: FAKE_KEY });
  try {
    const io = { err: sink(), out: sink(), interactive: true, ask: async () => '' };
    assert.equal(await main(['login', '--endpoint', ep.root], { program: 'blast', env, ...io }), 0);
    env.HYAI_AGENT_BIN = ompBin(env);
    await assert.rejects(
      main(['run', 'agy'], { program: 'blast', env, err: sink(), out: sink(), spawnImpl: recordSpawn(0).spawnImpl }),
      /On it: claude, codex, opencode, pi, omp or hermes\./,
    );
  } finally {
    cleanup(env);
    await ep.close();
  }
});

// A Blast seat (slice 3 is the real thing): until then `blast run omp` stops with one line.
const SEAT = { id: 8, tier: { id: 'dsflash', name: 'DeepSeek Flash' }, status: 'active', models: [fixtureRows()[0].id], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: null };

async function seatLaunch(argv, { opted = false } = {}) {
  const router = await mockRouter({ blast: { kind: 'payg', seats: [SEAT] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = ompBin(env);
    setSetting('agent', 'omp', env);
    if (opted) setSetting('pay_as_you_go_fallback', 'on', env);
    const { calls, spawnImpl } = loadingSpawn();
    let status = null;
    let error = null;
    try {
      status = await main(argv, { program: 'blast', env, err: sink(), out: sink(), spawnImpl });
    } catch (e) {
      error = e;
    }
    return { status, error, calls };
  } finally {
    cleanup(env);
    await router.close();
  }
}

test('blast run omp on a Blast seat refuses with one line pointing at --pay-as-you-go, also with the stored opt-in; pay as you go on purpose starts', async () => {
  for (const opted of [false, true]) {
    const r = await seatLaunch(['run', 'omp'], { opted });
    assert.equal(r.calls.length, 0, 'nothing started');
    assert.match(r.error.message, /omp/);
    assert.match(r.error.message, /blast run omp --pay-as-you-go/);
    assert.ok(!r.error.message.includes('\n'), 'one line');
  }
  const payg = await seatLaunch(['run', 'omp', '--pay-as-you-go']);
  assert.equal(payg.status, 0);
  assert.equal(payg.calls.length, 1);
});
