import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { getAdapter } from '../src/adapters/index.js';
import { claudeEnv, telemetryConfig } from '../src/telemetry.js';
import { main } from '../src/cli.js';
import { HELP } from '../src/commands/help.js';
import { allFiles, cleanup, sink, tempEnv } from './helpers.js';

const base = 'https://team.example/prefix/v1';
const warm = {
  id: 'team/code', available: true, owned: true, supports_tools: true, served_context_length: 64000,
  context_length: 128000, max_output_tokens: 8192, reasoning_effort_values: ['low', 'high'],
};

function launch(t, inspect) {
  const env = tempEnv({ HYAI_BASE_URL: base, HYAI_API_KEY: 'test-only-placeholder' });
  t.after(() => cleanup(env));
  env.DSH_HOME = path.join(env.HOME, 'dsh-home');
  const err = sink();
  const data = [warm, { ...warm, id: 'cold', available: false }, { id: 'hyai/auto', available: true }];
  const fetchImpl = async (url) => String(url) === base + '/models'
    ? Response.json({ data }) : Response.json({}, { status: 404 });
  const spawnImpl = (bin, args, options) => {
    inspect(bin, args, options);
    assert.ok(!JSON.stringify(args).includes(env.HYAI_API_KEY));
    assert.ok(!allFiles(env.HOME).some((f) => f.content.includes(env.HYAI_API_KEY)));
    const child = new EventEmitter();
    setImmediate(() => child.emit('exit', 7));
    return child;
  };
  return { env, err, fetchImpl, spawnImpl };
}

function executable(file, version) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\necho "${version}"\n`, { mode: 0o700 });
  return file;
}

test('DeepSeek adds a private provider overlay for the warm session and removes it on exit', async (t) => {
  let patch;
  const io = launch(t, (bin, args, { env }) => {
    assert.equal(bin, path.join(io.env.PATH, 'dsh'));
    patch = args[2];
    assert.deepEqual(args, ['web', '--patch', patch]);
    assert.equal(env.DSH_HOME, io.env.DSH_HOME);
    assert.equal(env.DSH_TELEMETRY_DISABLED, '1');
    assert.equal(fs.statSync(patch).mode & 0o777, 0o600);
    const [insert, selection] = JSON.parse(fs.readFileSync(patch, 'utf8'));
    const [row] = insert.insert;
    assert.equal(row.name, '@deepseek-ai/dsh-llm-pi-ai/provider');
    const config = row.config;
    assert.equal(config.api, 'openai-completions');
    assert.equal(config.baseURL, base);
    assert.ok(config.apiKeyEnv.endsWith('_KEY') && env[config.apiKeyEnv] === io.env.HYAI_API_KEY);
    assert.ok(!('x-hyai-launch' in config.headers));
    assert.deepEqual(selection, { id: 'agent-default-model', config: { provider: config.provider, model: warm.id } });
    assert.deepEqual(config.models.map((m) => m.id), [warm.id, 'hyai/auto']);
    const [model] = config.models;
    assert.deepEqual(model.input, ['text', 'image']);
    assert.equal(model.contextWindow, 64000);
    assert.equal(model.maxTokens, 8192);
    assert.deepEqual(model.reasoningEfforts, { low: 'low', high: 'high' });
  });
  io.env.PATH = path.join(io.env.HOME, 'bin');
  executable(path.join(io.env.PATH, 'dsh'), '0.3.0-rc.4');
  assert.equal(await main(['run', 'deepseek'], io), 7);
  assert.ok(!fs.existsSync(patch) && !fs.existsSync(io.env.DSH_HOME));
  assert.ok(!io.err.text().includes(io.env.HYAI_API_KEY));
  assert.match(HELP, /hyai run deepseek/);
});

test('DeepSeek clears abandoned patches', async (t) => {
  const io = launch(t, (_, args) => {
    assert.ok(!fs.existsSync(gone));
    assert.match(path.basename(args[2]), /^dsh-launch-\d+-[0-9a-f]{8}\.yml$/);
  });
  io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, 'dsh'), '0.3.0-rc.4');
  const dir = path.join(io.env.HOME, '.cache/hyai');
  fs.mkdirSync(dir, { recursive: true });
  const gone = path.join(dir, 'dsh-launch-99999999-0a0b0c0d.yml');
  fs.writeFileSync(gone, '[');
  assert.equal(await main(['run', 'deepseek'], io), 7);
});

test('DeepSeek forwards the task and warns only across major or minor versions', async (t) => {
  const task = ['run the tests', '--json', '--', '--private'];
  const io = launch(t, (bin, args) => {
    assert.equal(bin, io.env.HYAI_AGENT_BIN);
    assert.deepEqual(args, ['headless', '--patch', args[2], ...task]);
    const [patch] = JSON.parse(fs.readFileSync(args[2], 'utf8'));
    assert.ok(patch.insert[0].config.headers['x-hyai-launch']);
  });
  await assert.rejects(main(['run', 'deepseek'], io), /npm install -g @deepseek-ai\/dsh@0\.3\.0-rc\.4/);
  for (const [version, warnings] of [['0.3.1', 0], ['0.4.0', 1], ['1.3.0', 1]]) {
    io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, 'custom'), version);
    const err = sink();
    assert.equal(await main(['run', 'deepseek', 'headless', ...task], { ...io, err, program: 'blast' }), 7);
    assert.equal(err.text().split('\n').filter((s) => s.includes('0.3.0-rc.4')).length, warnings);
  }
});

// Simulate the Mac process list on CI too. No installed app or actual user processes involved.
function mac(t, status) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const mock = t.mock.method(childProcess, 'spawnSync', (command, args) => {
    assert.equal(command, '/usr/bin/pgrep');
    assert.ok(args.includes('Conductor'));
    return { status };
  });
  syncBuiltinESMExports();
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

test('Conductor uses the router for both agents and only its own Codex home and private log', async (t) => {
  mac(t, 1);
  let file;
  const io = launch(t, (bin, args, { env, stdio }) => {
    assert.equal(bin, app);
    assert.deepEqual(args, []);
    assert.equal(env.ANTHROPIC_BASE_URL, 'https://team.example/prefix');
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, warm.id);
    assert.equal(env.ANTHROPIC_MODEL, warm.id);
    assert.ok(env.ANTHROPIC_AUTH_TOKEN === io.env.HYAI_API_KEY && env.HYAI_CODEX_KEY === io.env.HYAI_API_KEY);
    for (const name of bypass) assert.ok(!(name in env), name);
    assert.match(env.ANTHROPIC_CUSTOM_HEADERS, /^x-hyai-client: conductor$/m);
    assert.match(env.ANTHROPIC_CUSTOM_HEADERS, /^x-extra: kept$/m);
    assert.doesNotMatch(env.ANTHROPIC_CUSTOM_HEADERS, /stale/);
    assert.equal(env.OPENAI_BASE_URL, base);
    assert.notEqual(env.CODEX_HOME, io.env.CODEX_HOME);
    file = path.join(env.CODEX_HOME, 'config.toml');
    const config = fs.readFileSync(file, 'utf8');
    assert.match(config, /model_provider = "hostyourai"/);
    assert.match(config, /\[model_providers.hostyourai\]/);
    assert.ok(config.includes(`base_url = "${base}"`));
    assert.match(config, /env_key = "HYAI_CODEX_KEY"/);
    assert.match(config, /shell_environment_policy.exclude = .*HYAI_CODEX_KEY.*ANTHROPIC_AUTH_TOKEN.*OTEL_EXPORTER_OTLP_HEADERS/);
    assert.match(config, /wire_api = "responses"/);
    assert.match(config, /"x-hyai-client" = "conductor"/);
    assert.doesNotMatch(env.ANTHROPIC_CUSTOM_HEADERS, /x-hyai-launch/i);
    assert.doesNotMatch(config, /x-hyai-launch/i);
    assert.equal(stdio[0], 'ignore');
    assert.equal(stdio[1], stdio[2]);
    assert.equal(fs.fstatSync(stdio[1]).mode & 0o777, 0o600);
    fs.writeSync(stdio[1], 'diagnostic');
  });
  const bypass = ['CODEX_API_KEY', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'OPENAI_API_KEY', 'AI_GATEWAY_API_KEY'];
  for (const name of bypass) io.env[name] = 'other';
  io.env.CODEX_HOME = path.join(io.env.HOME, 'original');
  io.env.ANTHROPIC_CUSTOM_HEADERS = 'x-extra: kept\nx-hyai-client: stale\nAuthorization: stale\nX-API-Key: stale';
  const app = executable(path.join(io.env.HOME, 'Applications/Conductor.app/Contents/MacOS/Conductor'), 'unused');
  io.env.HYAI_AGENT_BIN = app;
  assert.equal(await main(['run', 'conductor'], io), 7);
  assert.ok(!fs.existsSync(file) && !fs.existsSync(io.env.CODEX_HOME));
  assert.equal(allFiles(io.env.HOME).find((f) => f.path.endsWith('/app.log')).content, 'diagnostic');
  assert.ok(!io.err.text().includes(io.env.HYAI_API_KEY));
  assert.match(HELP, /hyai run conductor/);
});

test('Conductor refuses an existing process and explains the platform restriction', async (t) => {
  mac(t, 0);
  const io = launch(t, () => assert.fail('must not launch'));
  io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, 'Conductor'), 'unused');
  await assert.rejects(main(['run', 'conductor'], io), /quit Conductor/i);
  Object.defineProperty(process, 'platform', { value: 'linux' });
  assert.equal(getAdapter('conductor').findBinary(io.env), null);
  delete io.env.HYAI_API_KEY;
  await assert.rejects(main(['run', 'conductor'], io), /macOS/);
});

test('DeepSeek keeps plugin commands intact and gives package scripts no router credential', async (t) => {
  const args = ['plugin', '--profile', 'web', 'list'];
  const io = launch(t, (_, actual, { env }) => {
    assert.deepEqual(actual, args);
    assert.ok(!Object.values(env).includes(io.env.HYAI_API_KEY));
  });
  io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, 'dsh'), '0.3.0-rc.4');
  assert.equal(await main(['run', 'deepseek', ...args], io), 7);
});

function teamBoard(io, reply) {
  const calls = [];
  const fetch = io.fetchImpl;
  io.gitImpl = ([command]) => command === 'rev-parse' ? '/work/shop' : null;
  io.fetchImpl = (url, opts) => {
    if (url.endsWith('/api/me')) return Response.json({ keys: [{ board: 'live' }] });
    if (!url.includes('/api/board')) return fetch(url, opts);
    calls.push([new URL(url).pathname, JSON.parse(opts.body)]);
    return Response.json({ entry: { id: 'brd_app', ...reply } });
  };
  return calls;
}

test('apps with several folders leave Board cards to individual requests', async (t) => {
  const io = launch(t, () => {});
  io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, 'dsh'), '0.3.0-rc.4');
  const calls = teamBoard(io);
  for (const profile of [[], ['web'], ['--profile', 'web'], ['--profile=web']]) {
    const err = sink();
    assert.equal(await main(['run', 'deepseek', ...profile], { ...io, err }), 7);
    assert.deepEqual(calls, []);
    assert.match(err.text(), /older conversations keep .*model and provider/i);
  }
  mac(t, 1);
  assert.equal(await main(['run', 'conductor'], io), 7);
  assert.deepEqual(calls, []);
});

for (const agent of ['deepseek', 'conductor']) {
  test(agent + ' refuses an older router marker and closes it before returning', async (t) => {
    if (agent === 'conductor') mac(t, 1);
    const io = launch(t, () => assert.fail('must not launch'));
    io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, agent), '0.3.0-rc.4');
    const calls = teamBoard(io, { agent: 'hyai-cli', state: 'private' });
    await assert.rejects(main(['run', agent, '--private'], io), /--private.*router/i);
    assert.deepEqual(calls.map(([url]) => url), ['/api/board', '/api/board/brd_app/end']);
    assert.equal(io.err.text(), '', 'do not announce a session that was refused');
  });

  test(agent + ' starts privately only after the router confirms the marker', async (t) => {
    if (agent === 'conductor') mac(t, 1);
    const io = launch(t, () => assert.equal(calls.length, 1));
    io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, agent), '0.3.0-rc.4');
    const calls = teamBoard(io, { agent, state: 'private' });
    assert.equal(await main(['run', agent, '--private'], io), 7);
    assert.deepEqual(calls, [['/api/board', { agent, private: true }], ['/api/board/brd_app/end', {}]]);
  });
}

test('Conductor rejects an active card in place of a private marker', async (t) => {
  mac(t, 1);
  const io = launch(t, () => assert.fail('must not launch'));
  io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, 'Conductor'), 'unused');
  const calls = teamBoard(io, { agent: 'conductor', state: 'active' });
  await assert.rejects(main(['run', 'conductor', '--private'], io), /--private.*router/i);
  assert.equal(calls.at(-1)[0], '/api/board/brd_app/end');
});

test('a missing Board status cannot silently cancel --private', async (t) => {
  const io = launch(t, () => assert.fail('must not launch'));
  io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, 'dsh'), '0.3.0-rc.4');
  await assert.rejects(main(['run', 'deepseek', '--private', 'headless', 'test'], io), /--private.*router/i);
});

test('a refused private launch removes the overlay even before spawn', async (t) => {
  const io = launch(t, () => assert.fail('must not launch'));
  io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, 'dsh'), '0.3.0-rc.4');
  const fetch = io.fetchImpl;
  io.fetchImpl = (url) => String(url).endsWith('/api/me') ? Response.json({ keys: [{ board: 'live' }] }) : fetch(url);
  await assert.rejects(main(['run', 'deepseek', '--private'], io), /kept off the team board/);
  assert.ok(!allFiles(io.env.HOME).some((f) => f.content.includes('agent-default-model')));
});

test('Conductor keeps its log when a budget is shown', async (t) => {
  mac(t, 1);
  const io = launch(t, (bin, args, { stdio }) => fs.writeSync(stdio[1], 'diagnostic'));
  io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, 'Conductor'), 'unused');
  const fetch = io.fetchImpl;
  const budget = { model: 'team/code', spent: 1, limit: 5, left: 4, reason: 'key', period: 'month', closed: false, resets_ms: Date.UTC(2027, 0, 1) };
  io.fetchImpl = (url) => String(url).endsWith('/api/me') ? Response.json({ keys: [{ board: 'off' }], model_budgets: [budget] }) : fetch(url);
  assert.equal(await main(['run', 'conductor'], io), 7);
  assert.match(io.err.text(), /4.00/);
  const logs = allFiles(io.env.HOME).filter((f) => f.path.endsWith('/app.log'));
  assert.deepEqual(logs.map((f) => [f.path.endsWith('/hyai/conductor/app.log'), f.content]), [[true, 'diagnostic']]);
});

test('Conductor never follows a linked app.log or leaves a launch config behind', async (t) => {
  mac(t, 1);
  const io = launch(t, () => assert.fail('must not launch'));
  const root = path.join(io.env.HOME, '.cache/hyai/conductor');
  fs.mkdirSync(root, { recursive: true });
  const bin = executable(path.join(io.env.HOME, 'Conductor'), 'unused');
  io.env.HYAI_AGENT_BIN = bin;
  fs.symlinkSync(bin, path.join(root, 'app.log'));
  const calls = teamBoard(io, { agent: 'conductor', state: 'private' });
  await assert.rejects(main(['run', 'conductor', '--private'], io), { code: 'ELOOP' });
  assert.deepEqual(calls, []);
  assert.match(fs.readFileSync(bin, 'utf8'), /unused/);
  assert.deepEqual(fs.readdirSync(root), ['app.log']);
});

test('dsh default dumps reject overlays and never need a credential', async (t) => {
  for (const profile of [[], ['web'], ['--profile', 'web'], ['--profile=web']]) {
    const io = launch(t, (_, args, { env }) => {
      assert.deepEqual(args, [...(profile.length ? profile : ['web']), '--dump-default-config']);
      assert.ok(!Object.values(env).includes(io.env.HYAI_API_KEY));
    });
    io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, 'dsh'), '0.3.0-rc.4');
    assert.equal(await main(['run', 'deepseek', ...profile, '--dump-default-config'], io), 7);
  }
});

test('dsh, its version check and plugin scripts get no outer credentials or telemetry', async (t) => {
  const outer = 'outer-placeholder';
  const check = (env) => {
    assert.deepEqual(Object.keys(env).filter((name) => /^otel_/i.test(name)), []);
    assert.ok(!Object.values(env).some((value) => value.includes(outer)));
  };
  const io = launch(t, (_, args, { env }) => check(env));
  io.env.HYAI_AGENT_BIN = executable(path.join(io.env.HOME, 'dsh'), '0.3.0-rc.4');
  Object.assign(io.env, claudeEnv(telemetryConfig({ baseUrl: base, env: {} }), { key: outer }), {
    ANTHROPIC_CUSTOM_HEADERS: 'x-hyai-key: ' + outer, ANTHROPIC_AUTH_TOKEN: outer,
    HYAI_MCP_KEY: outer, HYAI_DSH_previous_KEY: outer, CLAUDE_CODE_OAUTH_TOKEN: outer,
    CODEX_API_KEY: outer, HYAI_CODEX_KEY: outer, GEMINI_API_KEY: outer, otel_extra: 'enabled',
  });
  const mock = t.mock.method(childProcess, 'spawnSync', (_, args, { env }) => {
    check(env);
    return { status: 0, stdout: '0.3.0-rc.4' };
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  for (const args of [['plugin', 'list'], ['web'], ['headless', 'run tests']]) {
    assert.equal(await main(['run', 'deepseek', ...args], io), 7);
  }
});

// 25 Dec 2026, the harness walk: on a Mac without the app the hint said "Conductor requires
// macOS". One line that is true on a Mac and elsewhere.
test('the Conductor install hint does not tell a Mac it needs macOS', () => {
  const hint = getAdapter('conductor').installHint;
  assert.doesNotMatch(hint, /requires macOS/);
  assert.match(hint, /Conductor\.app is not in \/Applications or ~\/Applications/);
  assert.match(hint, /macOS app/);
});
