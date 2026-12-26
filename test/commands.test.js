import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { main, parse } from '../src/cli.js';
import { code, run, sameSignIn } from '../src/commands/code.js';
import { models } from '../src/commands/models.js';
import { doctor } from '../src/commands/doctor.js';
import { setup } from '../src/commands/setup.js';
import { login, logout } from '../src/commands/login.js';
import { config } from '../src/commands/config.js';
import { mcp } from '../src/commands/mcp.js';
import { resolveKey, storeKey } from '../src/keystore.js';
import { setSetting } from '../src/settings.js';
import { FAKE_KEY, allFiles, cleanup, fixtureRows, mockRouter, sink, tempEnv } from './helpers.js';

function fakeAgent(env) {
  const binDir = path.join(env.HOME, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const bin = path.join(binDir, 'opencode');
  fs.writeFileSync(bin, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
  return bin;
}

// A team router (hyai-route) and a key for it, for the launches that depend on the route.
const TEAM_ROUTER = 'https://acme.route.hostyourai.com/v1';
const ROUTE_KEY = 'hyr-test-not-a-real-key-0000000000';

/** A team router's GET /api/me for a team key: that one key, with what it gives each agent. */
function meWith(access) {
  return { user: { id: 'u1', name: 'teammate', role: 'member' }, teams: [{ id: 't1', name: 'Engineering' }], keys: [{ id: 'k1', name: 'laptop', access: { router: 'Engineering', seat_work: null, codex_seat: 'no_step', codex_seat_work: null, ...access } }] };
}

/** A spawn stand-in that records the call and exits with the given status. */
function fakeSpawn(status = 0) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit('exit', status, null));
    return child;
  };
  return { calls, spawnImpl };
}

test('parse keeps everything after "code" exactly as typed', () => {
  assert.deepEqual(parse(['code', '--continue', '-m', 'a/b', '--help', 'run', 'fix it']), {
    command: 'code',
    args: ['--continue', '-m', 'a/b', '--help', 'run', 'fix it'],
  });
  assert.deepEqual(parse([]), { command: 'code', args: [] });
  // The continue word is handed on apart: each agent says it in its own words (Codex: resume --last).
  assert.deepEqual(parse(['-c']), { command: 'code', args: [], continueLast: '-c' });
  assert.deepEqual(parse(['run', 'codex', 'exec', 'fix it']), { command: 'run', args: ['codex', 'exec', 'fix it'] });
  assert.equal(parse(['--help']).command, 'help');
  assert.equal(parse(['--version']).command, 'version');
});

test('hyai --version prints the package version, an unknown command exits 2', async () => {
  const out = sink();
  assert.equal(await main(['--version'], { out }), 0);
  assert.match(out.text(), /^\d+\.\d+\.\d+\n$/);
  await assert.rejects(main(['frobnicate']), (e) => e.exitCode === 2);
});

test('hyai code: builds the config, passes arguments through, key only in the child environment', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    const bin = fakeAgent(env);
    env.HYAI_AGENT_BIN = bin;
    const { calls, spawnImpl } = fakeSpawn(7);
    const err = sink();

    const status = await code(['run', '--agent', 'plan', 'explain this repo'], { env, err, spawnImpl });

    assert.equal(status, 7, 'the exit status of the agent is handed on');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, bin);
    assert.deepEqual(calls[0].args, ['run', '--agent', 'plan', 'explain this repo']);
    assert.equal(calls[0].options.stdio, 'inherit');
    assert.equal(calls[0].options.env.HYAI_API_KEY, FAKE_KEY);

    const configFile = calls[0].options.env.OPENCODE_CONFIG;
    assert.ok(configFile.startsWith(path.join(env.HOME, '.cache', 'hyai')), 'config lives in the per-user cache');
    const written = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    // The fixture key has its own dedicated instance, which comes before the shared list.
    assert.equal(written.model, 'hostyourai/acme/custom-coder-7b');
    assert.equal(written.small_model, 'hostyourai/mistral-small-3.2-24b-instruct-2506');
    assert.equal(written.provider.hostyourai.options.baseURL, router.baseUrl);

    for (const file of allFiles(env.HOME)) assert.ok(!file.content.includes(FAKE_KEY), `${file.path} contains the key`);
    assert.ok(!err.text().includes(FAKE_KEY));
    assert.match(err.text(), /model acme\/custom-coder-7b \(running on your own dedicated instance\)/);

    // Only reads, and no session is named: this key has no Blast seat.
    assert.deepEqual(router.seen.map((r) => `${r.method} ${r.url}`).sort(), ['GET /api/v1/blast/me', 'GET /api/v1/models'], 'the model list and the seats of the key, nothing else');
    assert.ok(!router.seen.some((r) => r.session), 'no session without a seat');
    assert.equal(written.provider.hostyourai.options.headers, undefined);
    assert.equal(calls[0].options.env.HYAI_BLAST_SESSION, undefined);
    assert.ok(!/Blast/.test(err.text()));
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai code: a saved model that went cold is replaced, and the line says why', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    setSetting('model', 'zai-org/GLM-5.3', env);
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    await code([], { env, err, spawnImpl });
    const written = JSON.parse(fs.readFileSync(calls[0].options.env.OPENCODE_CONFIG, 'utf8'));
    assert.equal(written.model, 'hostyourai/acme/custom-coder-7b');
    assert.ok(!('zai-org/GLM-5.3' in written.provider.hostyourai.models));
    assert.match(err.text(), /your setting zai-org\/GLM-5\.3 is not usable right now/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai code: nothing usable stops before the agent starts', async () => {
  const router = await mockRouter({ rows: fixtureRows().map((r) => ({ ...r, available: r.id === 'hyai/auto' })) });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { calls, spawnImpl } = fakeSpawn();
    await assert.rejects(code([], { env, err: sink(), spawnImpl }), /No model is usable right now/);
    assert.equal(calls.length, 0);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai code: a missing agent gives the install command and does not install anything', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    const { calls, spawnImpl } = fakeSpawn();
    // The command carries --allow-scripts since 29 Nov 2026: on npm 12 the plain one leaves an OpenCode that does not start.
    await assert.rejects(code([], { env, err: sink(), spawnImpl }), (e) => /npm install -g --allow-scripts=opencode-ai opencode-ai@/.test(e.message) && e.exitCode === 127);
    assert.equal(calls.length, 0);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai code: no key gives a plain instruction', async () => {
  const env = tempEnv();
  try {
    await assert.rejects(code([], { env, err: sink() }), /hyai login/);
  } finally {
    cleanup(env);
  }
});

test('hyai models: lists usable models with the router\'s prices as given', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    const out = sink();
    assert.equal(await models([], { env, out }), 0);
    const text = out.text();
    assert.match(text, /DeepSeek V4\.1 Flash\s+deepseek-ai\/DeepSeek-V4\.1-Flash\s+EUR 0\.31 in, EUR 1\.25 out per million tokens/);
    assert.match(text, /Mistral Small 3\.2 24B\s+\S+\s+EUR 0\.1675 in, EUR 0\.40 out/);
    assert.match(text, /Custom Coder 7B\s+\S+\s+your own instance/);
    assert.ok(!/GLM 5\.3|Kimi K3|Whisper|Embedding|FP8/.test(text), 'cold, dedicated only, audio, embedding and variant rows are not listed');
    assert.match(text, /hyai\/auto/);
    assert.ok(!text.includes(FAKE_KEY));
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai login: checks the key, stores it, never prints it; a rejected key is not stored', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    const out = sink();
    assert.equal(await login([], { env, out, ask: async () => FAKE_KEY }), 0);
    assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' });
    assert.ok(!out.text().includes(FAKE_KEY));

    await logout([], { env, out: sink() });
    assert.equal(resolveKey(env), null);

    await assert.rejects(login([], { env, out: sink(), ask: async () => 'hyai-rt-WRONG_PLACEHOLDER' }), /did not accept this key/);
    assert.equal(resolveKey(env), null);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai setup: with a stored key it checks the setup and shows what to type next', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(FAKE_KEY, env);
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const out = sink();
    assert.equal(await setup([], { env, out }), 0);
    assert.match(out.text(), /is stored already/);
    assert.match(out.text(), /hyai run claude/);
    assert.ok(!out.text().includes(FAKE_KEY));
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai doctor: all pass with a working setup', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(FAKE_KEY, env);
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const out = sink();
    assert.equal(await doctor([], { env, out }), 0);
    assert.ok(!/FAIL/.test(out.text()), out.text());
    assert.match(out.text(), /pass {2}OpenCode 1\.2\.3/);
    assert.ok(!out.text().includes(FAKE_KEY));
  } finally {
    cleanup(env);
    await router.close();
  }
});

// A machine set up by the one-line installer alone, with no OpenCode on PATH.
test('hyai doctor: hyai\'s own OpenCode from the installer passes, with its path', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(FAKE_KEY, env);
    const own = path.join(env.HOME, '.hyai', 'opencode', 'opencode');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '#!/bin/sh\necho 1.18.31\n', { mode: 0o755 });
    const out = sink();
    assert.equal(await doctor([], { env, out }), 0, out.text());
    assert.ok(out.text().includes(`pass  OpenCode 1.18.31 at ${own}`), out.text());
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai doctor: a key in an auth file others can read is a FAIL with the fix', async () => {
  // hyai writes the file 0600, but a copied file, a restore or an MDM script may not.
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(FAKE_KEY, env);
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const file = path.join(env.HOME, '.config', 'hyai', 'auth.json');
    fs.chmodSync(file, 0o644);
    const out = sink();
    assert.equal(await doctor([], { env, out }), 1);
    assert.match(out.text(), /FAIL {2}Your router key is in .*auth\.json, which other users on this machine can read \(mode 644\)/);
    assert.match(out.text(), /chmod 600 /);
    assert.ok(!out.text().includes(FAKE_KEY));
    fs.chmodSync(file, 0o600);
    const again = sink();
    assert.equal(await doctor([], { env, out: again }), 0, again.text());
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai doctor: exits non-zero on an old Node, a rejected key and a missing agent', async () => {
  const router = await mockRouter({ acceptKey: 'hyai-rt-ANOTHER_PLACEHOLDER' });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    const out = sink();
    assert.equal(await doctor([], { env, out, nodeVersion: '18.19.0' }), 1);
    assert.match(out.text(), /FAIL {2}Node 18\.19\.0/);
    assert.match(out.text(), /FAIL {2}Router key was not accepted/);
    assert.match(out.text(), /FAIL {2}OpenCode is not installed/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai doctor: an unreachable router is a failure, not a crash', async () => {
  const env = tempEnv({ HYAI_BASE_URL: 'http://127.0.0.1:9/api/v1', HYAI_API_KEY: FAKE_KEY });
  try {
    const out = sink();
    assert.equal(await doctor([], { env, out }), 1);
    assert.match(out.text(), /FAIL {2}Cannot reach the HostYourAI router/);
  } finally {
    cleanup(env);
  }
});

test('hyai config get, set, unset', async () => {
  const env = tempEnv();
  try {
    const out = sink();
    await config(['set', 'model', 'Qwen/Qwen3.8-27B'], { env, out });
    await config(['get', 'model'], { env, out });
    await config(['unset', 'model'], { env, out });
    await config(['get'], { env, out });
    assert.match(out.text(), /model = Qwen\/Qwen3\.8-27B/);
    assert.match(out.text(), /model = \(not set\)/);
    assert.match(out.text(), /agent = opencode/);
    await assert.rejects(config(['set', 'agent', 'unknown-agent'], { env, out }), /Unknown agent/);
    await assert.rejects(config(['set', 'api_key', FAKE_KEY], { env, out }), /Unknown setting/);
  } finally {
    cleanup(env);
  }
});

test('hyai config explains every setting; get <key> stays one bare value', async () => {
  const env = tempEnv();
  try {
    const out = sink();
    await config([], { env, out });
    assert.match(out.text(), /base_url = https:\/\/hostyourai\.com\/api\/v1\n {4}The router address \(endpoint\)/);
    for (const key of ['model', 'small_model', 'base_url', 'agent']) assert.match(out.text(), new RegExp(`^${key} = `, 'm'));
    assert.match(out.text(), /hyai config set <key> <value>/);

    const one = sink();
    await config(['get', 'base_url'], { env, out: one });
    assert.equal(one.text(), 'https://hostyourai.com/api/v1\n');

    const help = sink();
    await config(['--help'], { env, out: help });
    assert.match(help.text(), /hyai config set base_url https:\/\/acme\.route\.hostyourai\.com/);

    await assert.rejects(config(['set'], { env, out }), /Which setting\?[\s\S]*base_url\n {4}The router address/);
    await assert.rejects(config(['list'], { env, out }), (e) => /Unknown config action "list"/.test(e.message) && e.exitCode === 2);

    const set = sink();
    await config(['set', 'base_url', 'https://acme.route.hostyourai.com'], { env, out: set });
    assert.match(set.text(), /hyai doctor/);
  } finally {
    cleanup(env);
  }
});

// 12 Nov 2026: the team decides, nobody is asked and there is no flag. A route with an
// Own subscription step, or a team without a route whose switch is on, starts on the own login.
/** A Claude Code sign-in as Claude Code leaves it: oauthAccount in ~/.claude.json. */
function signInClaude(env) {
  fs.writeFileSync(path.join(env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'someone@example.com' } }));
}

/** A team router's /api/me for a team that allows own subscriptions (a model list, no route). */
const OPEN_ME = async () => ({ ok: true, status: 200, json: async () => ({ keys: [{ access: { router: null, seat: 'open', codex_seat: 'open' } }] }) });

test('hyai run claude on a team that allows the own subscription: your own Anthropic login stays, the router key only names you', async () => {
  const env = tempEnv({ HYAI_API_KEY: ROUTE_KEY, HYAI_BASE_URL: TEAM_ROUTER, ANTHROPIC_API_KEY: 'sk-ant-api03-own', ANTHROPIC_CUSTOM_HEADERS: 'x-trace: 1' });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { calls, spawnImpl } = fakeSpawn();
    const errS = sink();
    assert.equal(await run(['claude', '-p', 'hi'], { env, err: errS, spawnImpl, fetchImpl: OPEN_ME }), 0);
    const launch = calls[0];
    assert.deepEqual(launch.args, ['-p', 'hi'], 'no settings file is passed');
    const e = launch.options.env;
    assert.equal(e.ANTHROPIC_BASE_URL, 'https://acme.route.hostyourai.com', 'the router address without /v1');
    // Telemetry is on for every launch (2 Nov 2026), the own-login one too, so
    // the launch id joins the agent's spans to the requests here as well.
    assert.match(e.ANTHROPIC_CUSTOM_HEADERS, new RegExp(`^x-trace: 1\\nx-hyai-key: ${ROUTE_KEY}\\nx-hyai-launch: [0-9a-f-]{36}$`), 'the key travels only as a header, merged with the user\'s own, with the launch id');
    assert.equal(e.CLAUDE_CODE_GATEWAY_HINT_HEADERS, '1', 'the kind of work travels as hints');
    assert.equal(e.ANTHROPIC_API_KEY, 'sk-ant-api03-own', 'the user\'s own credential stays');
    assert.equal(e.ANTHROPIC_AUTH_TOKEN, undefined, 'the router key is never the credential');
    assert.equal(e.ANTHROPIC_MODEL, undefined, 'the user\'s own model settings stay untouched');
    assert.equal(e.CLAUDE_CODE_ENABLE_TELEMETRY, '1', 'every launch reports');
    assert.equal(e.OTEL_EXPORTER_OTLP_ENDPOINT, 'https://acme.route.hostyourai.com', 'to its own router, not a second endpoint');
    assert.equal(e.OTEL_EXPORTER_OTLP_HEADERS, `Authorization=Bearer ${ROUTE_KEY}`, 'with the same key, so it needs no second credential');
    assert.equal(e.OTEL_LOG_USER_PROMPTS, undefined, 'reporting on never turns content collection on with it');
    assert.match(errS.text(), /Claude Code on your own Claude account \(subscription or API key\), through the router at/);
    assert.ok(!/bills|per kind of work/.test(errS.text()), 'plain words');
    assert.match(errS.text(), /no prompts or file content/);
  } finally {
    cleanup(env);
  }
});

test('hyai help is one short page; hyai help settings adds the settings', async () => {
  const out = sink();
  await main(['help'], { out });
  assert.match(out.text(), /hyai setup/);
  assert.match(out.text(), /hyai update/);
  assert.ok(out.text().split('\n').length < 40, 'the help fits one screen');
  assert.ok(!/base_url\n/.test(out.text()));
  const all = sink();
  await main(['help', 'settings'], { out: all });
  assert.match(all.text(), /base_url\n {4}The router address \(endpoint\)/);
  assert.match(all.text(), /HYAI_BASE_URL=https:\/\/acme\.route\.hostyourai\.com hyai/);
});

test('on the own login a router key is dropped from a credential variable', async () => {
  const env = tempEnv({ HYAI_API_KEY: ROUTE_KEY, HYAI_BASE_URL: TEAM_ROUTER, ANTHROPIC_AUTH_TOKEN: 'hyr-oops' });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    signInClaude(env);
    const { calls, spawnImpl } = fakeSpawn();
    const errS = sink();
    assert.equal(await run(['claude'], { env, err: errS, spawnImpl, fetchImpl: OPEN_ME }), 0);
    assert.equal(calls[0].options.env.ANTHROPIC_AUTH_TOKEN, undefined, 'a router key never travels as the credential');
    assert.match(errS.text(), /held a router key/);
  } finally {
    cleanup(env);
  }
});

test('hyai run codex on a team that allows the own subscription: your own OpenAI login stays, Codex talks to the team router as its own backend', async () => {
  const ROUTE_KEY = 'hyr-test-not-a-real-key-0000000000';
  const env = tempEnv({ HYAI_API_KEY: ROUTE_KEY, HYAI_BASE_URL: 'https://acme.route.hostyourai.com/v1', OPENAI_API_KEY: 'hyr-oops' });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    fs.mkdirSync(path.join(env.HOME, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(env.HOME, '.codex', 'auth.json'), '{}');
    const { calls, spawnImpl } = fakeSpawn();
    const errS = sink();
    assert.equal(await run(['codex', 'exec', 'hi'], { env, err: errS, spawnImpl, fetchImpl: OPEN_ME }), 0);
    const { args, options } = calls[0];
    assert.deepEqual(args.slice(-2), ['exec', 'hi'], 'the arguments go to Codex as they are');
    const overrides = args.filter((a, i) => args[i - 1] === '-c');
    assert.ok(overrides.includes('model_providers.hyai-seat.name="OpenAI"'), 'named OpenAI, so Codex treats it as its own backend');
    assert.ok(overrides.includes('model_providers.hyai-seat.base_url="https://acme.route.hostyourai.com/v1/codex/backend-api/codex"'), 'under /v1, which the ingress passes, ending in /backend-api/codex');
    assert.ok(overrides.includes('model_providers.hyai-seat.requires_openai_auth=true'), 'the ChatGPT login travels');
    assert.ok(overrides.includes('model_providers.hyai-seat.env_http_headers.x-hyai-key="HYAI_API_KEY"'), 'the key only as a header, read from the environment');
    assert.ok(overrides.includes('model_provider="hyai-seat"'));
    assert.ok(!overrides.some((o) => o.startsWith('model=')), 'the user\'s own model stays');
    assert.ok(!overrides.some((o) => o.includes('env_key')), 'the router key is never the credential');
    assert.equal(options.env.HYAI_API_KEY, ROUTE_KEY);
    assert.equal(options.env.OPENAI_API_KEY, undefined, 'a router key in OpenAI\'s variable is left out');
    assert.match(errS.text(), /Codex CLI on your own ChatGPT account \(sign-in or API key\), through the router at/);
    assert.ok(!/bills/.test(errS.text()));
    // Codex reports too, through its [otel] section, with the key in the environment only.
    assert.ok(overrides.includes('otel.exporter.otlp-http.endpoint="https://acme.route.hostyourai.com/v1/logs"'), 'events to the router');
    assert.ok(overrides.includes('otel.trace_exporter.otlp-http.endpoint="https://acme.route.hostyourai.com/v1/traces"'), 'traces too');
    assert.ok(overrides.includes('otel.log_user_prompt=false'), 'no prompts');
    assert.ok(!args.some((a) => a.includes(ROUTE_KEY)), 'the key is never an argument');
    assert.equal(options.env.OTEL_EXPORTER_OTLP_HEADERS, `Authorization=Bearer ${ROUTE_KEY}`);
    assert.match(errS.text(), /telemetry to https:\/\/acme\.route\.hostyourai\.com: usage and traces only/);
  } finally {
    cleanup(env);
  }
});

test('hyai code: a plain launch reports to the router by default, and telemetry off makes it quiet', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await code([], { env, err, spawnImpl }), 0);
    const e = calls[0].options.env;
    const written = JSON.parse(fs.readFileSync(e.OPENCODE_CONFIG, 'utf8'));
    assert.deepEqual(written.experimental, { openTelemetry: true }, 'OpenCode\'s own switch, in the config we write');
    assert.equal(e.OTEL_EXPORTER_OTLP_ENDPOINT, router.baseUrl.replace(/\/api\/v1$/, '/api'), 'to the router it talks to');
    assert.equal(e.OTEL_EXPORTER_OTLP_HEADERS, `Authorization=Bearer ${FAKE_KEY}`);
    assert.equal(e.OTEL_EXPORTER_OTLP_PROTOCOL, 'http/protobuf');
    assert.match(e.OTEL_RESOURCE_ATTRIBUTES, /service\.name=opencode/);
    assert.match(e.OTEL_RESOURCE_ATTRIBUTES, /hyai\.launch\.id=[0-9a-f-]{36}/);
    assert.ok(!e.OTEL_RESOURCE_ATTRIBUTES.includes('seat'));
    assert.match(err.text(), /telemetry to .*: usage and traces only, no prompts or file content\. Off: hyai config set telemetry off/);
    for (const file of allFiles(env.HOME)) assert.ok(!file.content.includes(FAKE_KEY), `${file.path} contains the key`);

    // Off, with the old name even: nothing is configured and nothing is said.
    setSetting('seat', 'off', env);
    const quiet = fakeSpawn();
    const err2 = sink();
    assert.equal(await code([], { env, err: err2, spawnImpl: quiet.spawnImpl }), 0);
    const e2 = quiet.calls[0].options.env;
    assert.equal(e2.OTEL_EXPORTER_OTLP_ENDPOINT, undefined);
    assert.equal(JSON.parse(fs.readFileSync(e2.OPENCODE_CONFIG, 'utf8')).experimental, undefined);
    assert.ok(!/telemetry to/.test(err2.text()));
    assert.equal(JSON.parse(fs.readFileSync(path.join(env.HOME, '.config', 'hyai', 'config.json'), 'utf8')).telemetry, 'off', 'stored under the new name');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('a route with an Own subscription step starts on the own login, without a question', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: ROUTE_KEY, me: meWith({ seat: 'route' }) });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: ROUTE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    signInClaude(env);
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['claude', '--continue'], { env, err, spawnImpl }), 0);
    const e = calls[0].options.env;
    assert.equal(calls[0].args.at(-1), '--continue');
    assert.equal(e.ANTHROPIC_AUTH_TOKEN, undefined, 'the own login is the credential');
    assert.match(e.ANTHROPIC_CUSTOM_HEADERS, new RegExp(`x-hyai-key: ${ROUTE_KEY}`));
    assert.match(err.text(), /Engineering route has an Own subscription step for Claude Code.*hands over to the next step/);
    assert.ok(!/--seat/.test(err.text()), 'no flag anywhere');
    // The team's rows go into /model next to Claude's own (13 Nov 2026), so the list is read too,
    // and a launch token is asked for (14 Nov 2026; this mock router is older and has none, so
    // the key goes, see launch-token.test.js).
    assert.deepEqual(router.seen.map((r) => `${r.method} ${r.url}`), ['GET /api/me', 'GET /v1/models', 'POST /v1/route/launch']);
    const at = calls[0].args.indexOf('--settings');
    if (at >= 0) {
      const picker = JSON.parse(fs.readFileSync(calls[0].args[at + 1], 'utf8')).modelPicker;
      assert.equal(picker.replaceBuiltInOptions, false, "Claude's own models stay in /model");
      assert.ok(picker.options.length > 0);
    }
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('a model list team with the own subscription switch on starts on the own login; off, on the list', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: ROUTE_KEY, me: meWith({ seat: 'open', models_kind: 'list' }) });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: ROUTE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    signInClaude(env);
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['claude'], { env, err, spawnImpl }), 0);
    assert.equal(calls[0].options.env.ANTHROPIC_AUTH_TOKEN, undefined, 'the own login');
    assert.match(err.text(), /Claude Code starts on your own Claude account, which your team allows here; that account pays for it\./);
  } finally {
    cleanup(env);
    await router.close();
  }
  const off = await mockRouter({ prefix: '/v1', acceptKey: ROUTE_KEY, me: meWith({ seat: 'off', models_kind: 'list' }) });
  const env2 = tempEnv({ HYAI_BASE_URL: off.baseUrl, HYAI_API_KEY: ROUTE_KEY });
  try {
    env2.HYAI_AGENT_BIN = fakeAgent(env2);
    signInClaude(env2);
    const { calls, spawnImpl } = fakeSpawn();
    assert.equal(await run(['claude'], { env: env2, err: sink(), spawnImpl }), 0);
    assert.equal(calls[0].options.env.ANTHROPIC_AUTH_TOKEN, ROUTE_KEY, 'switch off: the list');
  } finally {
    cleanup(env2);
    await off.close();
  }
});

test('a route with the step but no sign-in on this machine starts on the team\'s models and says how to sign in', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: ROUTE_KEY, me: meWith({ seat: 'route' }) });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: ROUTE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['claude'], { env, err, spawnImpl }), 0);
    assert.equal(calls[0].options.env.ANTHROPIC_AUTH_TOKEN, ROUTE_KEY);
    assert.match(err.text(), /not signed in on this machine.*claude, then \/login/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai run claude on a team route without the Claude step starts on the router\'s models', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: ROUTE_KEY, me: meWith({ seat: 'no_step' }) });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: ROUTE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['claude'], { env, err, spawnImpl }), 0);
    const e = calls[0].options.env;
    assert.equal(e.ANTHROPIC_AUTH_TOKEN, ROUTE_KEY, 'the router key is the credential');
    assert.ok(e.ANTHROPIC_MODEL, 'a router model is chosen');
    assert.match(err.text(), /Engineering route has no Own subscription step for Claude Code/);
    assert.deepEqual(router.seen.map((r) => `${r.method} ${r.url}`), ['GET /api/me', 'GET /v1/models']);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('a router that cannot say (older, or no /api/me) starts on its models and says so', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: ROUTE_KEY });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: ROUTE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['claude'], { env, err, spawnImpl }), 0);
    assert.equal(calls[0].options.env.ANTHROPIC_AUTH_TOKEN, ROUTE_KEY);
    assert.match(err.text(), /could not read the route/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai mcp prints the Claude Code command and the mcpServers block for your own router, key as a placeholder', async () => {
  const env = tempEnv({ HYAI_BASE_URL: TEAM_ROUTER, HYAI_API_KEY: ROUTE_KEY });
  try {
    const out = sink();
    assert.equal(await main(['mcp'], { env, out }), 0);
    const text = out.text();
    assert.ok(text.includes('claude mcp add --transport http control https://acme.route.hostyourai.com/api/mcp --header "Authorization: Bearer <your-router-key>"'), text);
    assert.ok(text.includes('"mcpServers"'));
    assert.ok(!text.includes(ROUTE_KEY), 'the key is not printed unless asked');

    // --json is the block alone, ready for a config file.
    const json = sink();
    assert.equal(await mcp(['--json'], { env, out: json }), 0);
    assert.deepEqual(JSON.parse(json.text()), {
      mcpServers: { control: { type: 'http', url: 'https://acme.route.hostyourai.com/api/mcp', headers: { Authorization: 'Bearer <your-router-key>' } } },
    });

    // --key prints the real key in, and still writes nothing to disk.
    const withKey = sink();
    assert.equal(await mcp(['--key', '--json'], { env, out: withKey }), 0);
    assert.equal(JSON.parse(withKey.text()).mcpServers.control.headers.Authorization, `Bearer ${ROUTE_KEY}`);
    assert.ok(allFiles(env.HOME).every((f) => !f.content.includes(ROUTE_KEY)));

    await assert.rejects(mcp(['--frob'], { env, out: sink() }), (e) => e.exitCode === 2);
  } finally {
    cleanup(env);
  }
});

test('hyai mcp on hostyourai.com says Control belongs to a router of your own', async () => {
  const env = tempEnv({ HYAI_API_KEY: FAKE_KEY });
  try {
    await assert.rejects(mcp([], { env, out: sink() }), /router of your own/);
    // A key of the other kind is never printed into a config for this router.
    const own = tempEnv({ HYAI_BASE_URL: TEAM_ROUTER, HYAI_API_KEY: FAKE_KEY });
    try {
      await assert.rejects(mcp(['--key'], { env: own, out: sink() }), /Nothing was sent/);
    } finally {
      cleanup(own);
    }
  } finally {
    cleanup(env);
  }
});

// One key for everything (14 Dec 2026): the key of an account with a Blast seat runs a
// coding session on that seat. The launch is the session, in every harness.
const BLAST_SEAT = { id: 8, tier: { id: 'dsflash', name: 'DeepSeek Flash' }, status: 'active', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: { used_tokens: 62_400_000, limit_tokens: 100_000_000, exhausted: false } };

test('hyai code with a Blast seat: the launch names its session on every request, says what runs on the seat and gives it back at the end', async () => {
  const router = await mockRouter({ blast: { kind: 'payg', models: BLAST_SEAT.models, seats: [BLAST_SEAT] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { calls, spawnImpl } = fakeSpawn(0);
    const before = [];
    const err = sink();

    const status = await code([], { env, err, spawnImpl: (...a) => { before.push(...router.seen.map((r) => `${r.method} ${r.url}`)); return spawnImpl(...a); } });

    assert.equal(status, 0);
    const session = calls[0].options.env.HYAI_BLAST_SESSION;
    assert.match(session, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const written = JSON.parse(fs.readFileSync(calls[0].options.env.OPENCODE_CONFIG, 'utf8'));
    // With the session this install's id (machine.js), both by reference.
    assert.deepEqual(written.provider.hostyourai.options.headers, { 'x-blast-session': '{env:HYAI_BLAST_SESSION}', 'x-blast-machine': '{env:HYAI_BLAST_MACHINE}' });
    assert.match(calls[0].options.env.HYAI_BLAST_MACHINE, /^[0-9a-f]{32}$/);
    assert.match(err.text(), /hyai code: Blast: seat \(DeepSeek Flash\): deepseek-ai\/DeepSeek-V4\.1-Flash runs on a seat in this session, prepaid/);
    assert.ok(!before.includes('POST /api/v1/blast/runs/end'), 'the seat is held while the agent runs');
    const end = router.seen.find((r) => r.method === 'POST');
    assert.deepEqual([end.url, end.session], ['/api/v1/blast/runs/end', session], 'given back by this launch\'s name');
    for (const file of allFiles(env.HOME)) assert.ok(!file.content.includes(FAKE_KEY), `${file.path} contains the key`);
  } finally {
    cleanup(env);
    await router.close();
  }
});

// What a session on a seat lists (15 Dec 2026): the seat's model only, because that is
// what the subscription covers; on shared, everything. --pay-as-you-go is a launch on shared.
test('hyai code with a Blast seat: the agent lists the seat\'s model only, and --pay-as-you-go lists every model without the seat', async () => {
  const rows = fixtureRows().filter((r) => !r.id.startsWith('acme/'));
  const blast = { kind: 'payg', models: BLAST_SEAT.models, seats: [BLAST_SEAT] };
  const router = await mockRouter({ rows, blast });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { calls, spawnImpl } = fakeSpawn(0);
    const err = sink();
    assert.equal(await code([], { env, err, spawnImpl }), 0);
    const written = JSON.parse(fs.readFileSync(calls[0].options.env.OPENCODE_CONFIG, 'utf8'));
    assert.deepEqual(Object.keys(written.provider.hostyourai.models), ['deepseek-ai/DeepSeek-V4.1-Flash']);
    assert.match(err.text(), /^hyai code: OpenCode on model deepseek-ai\/DeepSeek-V4\.1-Flash \(your Blast seat, prepaid\); 1 usable model from the HostYourAI router\.$/m);
    assert.match(err.text(), /^hyai code: Blast: seat \(DeepSeek Flash\): .+ prepaid \(.+\)\. This session lists that model only\. Every model, pay as you go from your credits: hyai run opencode --pay-as-you-go$/m);
    assert.ok(!/Any other model is pay as you go/.test(err.text()));

    // The same key on shared: the whole list, no session, no seat, and the word never reaches the agent.
    const shared = await mockRouter({ rows, blast });
    try {
      const again = fakeSpawn(0);
      const said = sink();
      assert.equal(await code(['--pay-as-you-go', 'run', 'hi'], { env: { ...env, HYAI_BASE_URL: shared.baseUrl }, err: said, spawnImpl: again.spawnImpl }), 0);
      assert.deepEqual(again.calls[0].args, ['run', 'hi']);
      const all = JSON.parse(fs.readFileSync(again.calls[0].options.env.OPENCODE_CONFIG, 'utf8'));
      assert.deepEqual(Object.keys(all.provider.hostyourai.models), ['deepseek-ai/DeepSeek-V4.1-Flash', 'Qwen/Qwen3.8-27B', 'mistral-small-3.2-24b-instruct-2506', 'hyai/auto']);
      assert.equal(all.provider.hostyourai.options.headers, undefined);
      assert.equal(again.calls[0].options.env.HYAI_BLAST_SESSION, undefined);
      assert.deepEqual(shared.seen.map((r) => `${r.method} ${r.url}`), ['GET /api/v1/models'], 'the seats are not asked for and nothing is given back');
      assert.match(said.text(), /^hyai code: OpenCode on model .+ \(best available from the preference list\); 3 usable models from the HostYourAI router\.$/m);
      assert.match(said.text(), /^hyai code: pay as you go: nothing in this session runs on a Blast seat; every model is paid per token from your credits\.$/m);
    } finally {
      await shared.close();
    }
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai code with a Blast seat and no model set: the session starts on the seat\'s model, main and small', async () => {
  const rows = fixtureRows().filter((r) => !r.id.startsWith('acme/'));
  const router = await mockRouter({ rows, blast: { kind: 'payg', models: BLAST_SEAT.models, seats: [BLAST_SEAT] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { calls, spawnImpl } = fakeSpawn(0);
    const err = sink();
    assert.equal(await code([], { env, err, spawnImpl }), 0);
    const written = JSON.parse(fs.readFileSync(calls[0].options.env.OPENCODE_CONFIG, 'utf8'));
    assert.equal(written.model, 'hostyourai/deepseek-ai/DeepSeek-V4.1-Flash');
    assert.equal(written.small_model, 'hostyourai/deepseek-ai/DeepSeek-V4.1-Flash');
    assert.match(err.text(), /^hyai code: OpenCode on model deepseek-ai\/DeepSeek-V4\.1-Flash \(your Blast seat, prepaid\); /m);

    // Without a seat the same key starts where it always did.
    const plain = await mockRouter({ rows });
    try {
      const again = fakeSpawn(0);
      const said = sink();
      await code([], { env: { ...env, HYAI_BASE_URL: plain.baseUrl }, err: said, spawnImpl: again.spawnImpl });
      assert.match(said.text(), /best available from the preference list/);
      assert.equal(JSON.parse(fs.readFileSync(again.calls[0].options.env.OPENCODE_CONFIG, 'utf8')).small_model, 'hostyourai/mistral-small-3.2-24b-instruct-2506');
    } finally {
      await plain.close();
    }
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai code with a Blast seat whose model the shared list does not offer: the session starts on the seat, where it could not start at all', async () => {
  // As seen on a test platform: nothing on the list is usable per token, and the seat's model is not on it.
  const rows = fixtureRows().filter((r) => r.available !== true);
  const seat = { ...BLAST_SEAT, models: ['deepseek-ai/DeepSeek-V4.1-Flash-1214'] };
  const env = tempEnv({ HYAI_API_KEY: FAKE_KEY });
  const none = await mockRouter({ rows });
  const router = await mockRouter({ rows, blast: { kind: 'payg', models: seat.models, seats: [seat] } });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    await assert.rejects(code([], { env: { ...env, HYAI_BASE_URL: none.baseUrl }, err: sink(), spawnImpl: fakeSpawn(0).spawnImpl }), /No model is usable right now/);

    const { calls, spawnImpl } = fakeSpawn(0);
    const err = sink();
    assert.equal(await code([], { env: { ...env, HYAI_BASE_URL: router.baseUrl }, err, spawnImpl }), 0);
    const written = JSON.parse(fs.readFileSync(calls[0].options.env.OPENCODE_CONFIG, 'utf8'));
    assert.equal(written.model, 'hostyourai/deepseek-ai/DeepSeek-V4.1-Flash-1214');
    assert.deepEqual(Object.keys(written.provider.hostyourai.models), ['deepseek-ai/DeepSeek-V4.1-Flash-1214']);
    assert.match(err.text(), /^hyai code: OpenCode on model deepseek-ai\/DeepSeek-V4\.1-Flash-1214 \(your Blast seat, prepaid\); 1 usable models? from the HostYourAI router\.$/m);
  } finally {
    cleanup(env);
    await none.close();
    await router.close();
  }
});

test('hyai code with a Blast seat: the seat is given back when the agent fails to start too', async () => {
  const router = await mockRouter({ blast: { kind: 'payg', models: BLAST_SEAT.models, seats: [BLAST_SEAT] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => child.emit('error', new Error('ENOENT')));
      return child;
    };
    await assert.rejects(code([], { env, err: sink(), spawnImpl }));
    assert.equal(router.seen.filter((r) => r.method === 'POST' && r.url === '/api/v1/blast/runs/end').length, 1);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('blast run and hyai run are one program: the same launch, named as it was typed', async () => {
  const router = await mockRouter({ blast: { kind: 'payg', models: BLAST_SEAT.models, seats: [BLAST_SEAT] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { calls, spawnImpl } = fakeSpawn(0);
    const err = sink();

    const status = await main(['run', 'opencode'], { program: 'blast', env, err, spawnImpl });

    assert.equal(status, 0);
    assert.equal(calls.length, 1);
    assert.match(err.text(), /^blast code: OpenCode on model /m);
    assert.match(err.text(), /blast code: Blast: seat \(DeepSeek Flash\)/);
    assert.ok(!/\bhyai (code|run|login)\b/.test(err.text()), err.text());
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('doctor, models and config tell the same story as a launch for a key with a Blast seat', async () => {
  // As seen on a test platform: nothing on the list is usable per token, and the seat's model is not on it.
  const rows = fixtureRows().filter((r) => r.available !== true);
  const seat = { ...BLAST_SEAT, models: ['deepseek-ai/DeepSeek-V4.1-Flash-1214'] };
  const router = await mockRouter({ rows, blast: { kind: 'payg', models: seat.models, seats: [seat] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(FAKE_KEY, env);
    env.HYAI_AGENT_BIN = fakeAgent(env);

    const checked = sink();
    assert.equal(await doctor([], { env, out: checked }), 0, checked.text());
    assert.ok(!/FAIL/.test(checked.text()), checked.text());
    assert.match(checked.text(), /pass {2}1 usable models?, hyai code would start on deepseek-ai\/DeepSeek-V4\.1-Flash-1214 \(your Blast seat, prepaid\)/);
    assert.match(checked.text(), /pass {2}Blast: seat \(DeepSeek Flash\): deepseek-ai\/DeepSeek-V4\.1-Flash-1214 runs on a seat in a coding session, prepaid/);

    const listed = sink();
    assert.equal(await models([], { env, out: listed }), 0);
    assert.match(listed.text(), /^On your Blast seat, prepaid in a coding session \(hyai run <agent>\): deepseek-ai\/DeepSeek-V4\.1-Flash-1214$/m);
    const json = sink();
    await models(['--json'], { env, out: json });
    assert.deepEqual(JSON.parse(json.text()), [], 'the list for scripts stays the per token list');

    // A model setting that is not usable: config says where a session really starts.
    setSetting('model', 'zai-org/GLM-5.3', env);
    const shown = sink();
    await config([], { env, out: shown });
    assert.match(shown.text(), /Not used now: it is not usable right now\. hyai starts on deepseek-ai\/DeepSeek-V4\.1-Flash-1214\./);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('doctor and models say nothing about Blast for a key without a seat', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(FAKE_KEY, env);
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const checked = sink();
    assert.equal(await doctor([], { env, out: checked }), 0);
    const listed = sink();
    await models([], { env, out: listed });
    assert.ok(!/Blast/.test(checked.text() + listed.text()));
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('a launch reads its sign-in once: a switch while it reads its seats is no part of this launch', async () => {
  // Another terminal switches the profile while the launch reads its seats (hyai login --use).
  // The launch runs whole on the sign-in it started with: its seats, its plan, its key.
  const seatOnly = 'moonshotai/Kimi-K3'; // dedicated only in the fixture: asked per token it could start a machine
  const rows = fixtureRows().filter((r) => r.owned !== true);
  const first = await mockRouter({ rows, blast: { kind: 'payg', models: [seatOnly], seats: [{ ...BLAST_SEAT, models: [seatOnly] }] } });
  const other = `${FAKE_KEY}-other`;
  const second = await mockRouter({ acceptKey: other });
  const env = tempEnv({ HYAI_BASE_URL: first.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { calls, spawnImpl } = fakeSpawn(0);
    const fetchImpl = async (url, init) => {
      const res = await fetch(url, init);
      if (String(url).endsWith('/blast/me')) Object.assign(env, { HYAI_BASE_URL: second.baseUrl, HYAI_API_KEY: other });
      return res;
    };
    const err = sink();
    // On a seat the agent talks to the seat relay (seat-relay.js), which holds the key.
    const relays = [];
    const seatRelayImpl = async (opts) => {
      relays.push(opts);
      return { base: 'http://127.0.0.1:5998/v1', token: 'blast-relay-test', close: async () => {} };
    };
    assert.equal(await code([], { env, err, spawnImpl, fetchImpl, seatRelayImpl }), 0);
    assert.equal(calls.length, 1);
    assert.match(err.text(), /on model moonshotai\/Kimi-K3 \(your Blast seat, prepaid\)/);
    assert.equal(second.seen.length, 0, 'the second sign-in is no part of this launch');
    assert.deepEqual([relays.length, relays[0].key, relays[0].baseUrl], [1, FAKE_KEY, first.baseUrl], 'the relay holds the key the launch read, for the router that key is for');
    assert.equal(calls[0].options.env.HYAI_API_KEY, 'blast-relay-test', 'the agent gets the relay\'s token');
    const written = JSON.parse(fs.readFileSync(calls[0].options.env.OPENCODE_CONFIG, 'utf8'));
    assert.equal(written.provider.hostyourai.options.baseURL, 'http://127.0.0.1:5998/v1', 'and the relay as its router');
    assert.ok(first.seen.every((r) => r.authorization === `Bearer ${FAKE_KEY}`), 'every request of the launch carries the key it started with');
    const ended = first.seen.filter((r) => r.method === 'POST');
    assert.deepEqual(ended.map((r) => r.url.replace(/^.*\/blast\//, '')), ['runs/end'], 'the seat is given back where it was held');
  } finally {
    cleanup(env);
    await first.close();
    await second.close();
  }
});

test('hyai code: the telemetry switch is read with the sign-in of the launch, not earlier', async () => {
  // The switch goes off in another terminal while this launch looks for a newer hyai: before the
  // launch reads its sign-in. It is respected, as it was before a launch read seats.
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { calls, spawnImpl } = fakeSpawn(0);
    let switched = false;
    const fetchImpl = async (url, init) => {
      if (!String(url).startsWith(router.baseUrl)) {
        setSetting('telemetry', 'off', env);
        switched = true;
        return new Response('{}', { status: 404 });
      }
      return fetch(url, init);
    };
    const err = Object.assign(sink(), { isTTY: true });
    assert.equal(await code([], { env, err, spawnImpl, fetchImpl }), 0);
    assert.ok(switched, 'the look for a newer hyai came first');
    assert.ok(!/telemetry to/.test(err.text()), err.text());
    assert.equal(calls[0].options.env.OTEL_EXPORTER_OTLP_ENDPOINT, undefined);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('a plan is for the launch\'s sign-in only when the key and the router are both the same', () => {
  const plan = { key: FAKE_KEY, settings: { base_url: 'https://hostyourai.com/api/v1' } };
  assert.equal(sameSignIn(plan, FAKE_KEY, { base_url: 'https://hostyourai.com/api/v1' }), true);
  assert.equal(sameSignIn(plan, `${FAKE_KEY}-other`, { base_url: 'https://hostyourai.com/api/v1' }), false, 'another key on the same router');
  assert.equal(sameSignIn(plan, FAKE_KEY, { base_url: 'https://acme.route.hostyourai.com/v1' }), false, 'the same key on another router');
});

// Both lanes (16 Dec 2026): with a seat on HostYourAI and a Claude login of its own,
// Claude Code starts on that login with the lane relay as its address and the seat in /model.
// Only on the person's opt-in, BLAST_OWN_LOGIN=1, since 18 Dec 2026.
test('blast run claude with a seat and an own Claude login: the own login and the seat in one session, through the relay, the seat given back at the end', async () => {
  const router = await mockRouter({ blast: { kind: 'payg', models: BLAST_SEAT.models, seats: [BLAST_SEAT] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    signInClaude(env);
    const { calls, spawnImpl } = fakeSpawn(0);
    const started = [];
    let closed = false;
    const laneRelayImpl = async (opts) => {
      started.push(opts);
      return { base: 'http://127.0.0.1:5999', token: opts.token, stateFile: opts.stateFile, close: async () => { closed = true; } };
    };
    const err = sink();
    assert.equal(await run(['claude'], { env: { ...env, BLAST_OWN_LOGIN: '1' }, err, spawnImpl, laneRelayImpl }), 0);

    assert.equal(started.length, 1);
    assert.equal(started[0].key, FAKE_KEY, 'the relay holds the key');
    assert.ok(started[0].seatModels.includes('deepseek-ai/DeepSeek-V4.1-Flash'), 'what the seat session lists');
    assert.ok(started[0].seatModels.every((m) => !/^claude/.test(m)), 'no Claude model goes to the seat');
    assert.equal(started[0].fallback, 'deepseek-ai/DeepSeek-V4.1-Flash');
    assert.match(started[0].headers['x-blast-session'], /^[0-9a-f-]{36}$/);
    const launched = calls[0].options.env;
    assert.equal(launched.ANTHROPIC_BASE_URL, 'http://127.0.0.1:5999');
    assert.equal(launched.ANTHROPIC_AUTH_TOKEN, undefined, 'Claude Code runs on its own login');
    assert.match(launched.ANTHROPIC_CUSTOM_HEADERS, /^x-hyai-relay: \S+$/);
    assert.ok(!JSON.stringify([launched, calls[0].args]).includes(FAKE_KEY), 'the key is nowhere in Claude Code\'s launch');
    assert.match(err.text(), /on your own Claude account, with your Blast seat next to it/);
    assert.ok(closed, 'the relay closes when Claude Code exits');
    const end = router.seen.find((r) => r.method === 'POST');
    assert.deepEqual([end.url, end.session], ['/api/v1/blast/runs/end', started[0].headers['x-blast-session']]);

    // Without the opt-in (unset or 0): the seat only, through the seat relay, the login left out.
    for (const own of [undefined, '0']) {
      const only = fakeSpawn(0);
      started.length = 0;
      const seatRelays = [];
      const seatRelayImpl = async (opts) => {
        seatRelays.push(opts);
        return { base: 'http://127.0.0.1:5998/v1', token: 'blast-relay-test', close: async () => {} };
      };
      const quiet = sink();
      assert.equal(await run(['claude'], { env: { ...env, ...(own ? { BLAST_OWN_LOGIN: own } : {}) }, err: quiet, spawnImpl: only.spawnImpl, laneRelayImpl, seatRelayImpl }), 0);
      assert.equal(started.length, 0, String(own));
      assert.equal(seatRelays.length, 1);
      assert.equal(only.calls[0].options.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:5998');
      assert.equal(only.calls[0].options.env.ANTHROPIC_AUTH_TOKEN, 'blast-relay-test');
      assert.match(quiet.text(), /your own Claude login stays out of a seat session; BLAST_OWN_LOGIN=1 adds it\./);
    }
  } finally {
    cleanup(env);
    await router.close();
  }
});

// 25 Dec 2026, the harness walk: what a first-time user gets back from a mistyped `run`.
test('run --help says what run takes; --help is not an agent\'s name', async () => {
  const env = tempEnv();
  try {
    for (const flag of ['--help', '-h']) {
      const out = sink();
      assert.equal(await run([flag], { env, out, err: sink(), spawnImpl: () => assert.fail('nothing starts') }), 0);
      // The usage, then the one line that says where the agent's own options go (26 Dec 2026).
      assert.match(out.text(), /^Usage: hyai run <agent> \[args\.\.\.\]\. Available: opencode, codex, .*claude.*\.\nEverything after the agent's name goes to the agent as typed: hyai run claude --permission-mode plan\n$/);
      assert.doesNotMatch(out.text(), /Unknown agent/);
    }
  } finally {
    cleanup(env);
  }
});

test('a name typed after run that is no agent gets the usage, not advice about the agent setting', async () => {
  const env = tempEnv();
  try {
    await assert.rejects(run(['nope'], { env, err: sink(), spawnImpl: () => assert.fail('nothing starts') }), (e) => {
      assert.match(e.message, /^Unknown agent "nope"\. Usage: hyai run <agent> \[args\.\.\.\]\. Available: opencode, codex, /);
      assert.doesNotMatch(e.message, /config set agent/, 'the setting is not what was typed wrong');
      assert.equal(e.exitCode, 2);
      return true;
    });
    // A name with terminal control characters is shown without them.
    await assert.rejects(run(['no\u001b[31mpe'], { env, err: sink() }), (e) => !e.message.includes('\u001b'));
  } finally {
    cleanup(env);
  }
});

test('blast doctor on a machine without any agent says what bare blast says, not one agent\'s own install step', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    const out = sink();
    assert.equal(await doctor([], { env, out, program: 'blast' }), 1);
    assert.match(out.text(), /FAIL {2}No coding agent found on this machine\. Install one, for example OpenCode: curl -fsSL https:\/\/hostyourai\.com\/cli\/install\.sh \| sh, then run blast again\./);
    assert.doesNotMatch(out.text(), /Claude Code is not installed/, 'nobody asked for Claude Code, and its step needs npm');
  } finally {
    cleanup(env);
    await router.close();
  }
});
