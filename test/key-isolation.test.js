import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as claude from '../src/adapters/claude.js';
import * as codex from '../src/adapters/codex.js';
import * as opencode from '../src/adapters/opencode.js';
import { main } from '../src/cli.js';
import { storeKey } from '../src/keystore.js';
import { endpointsFile } from '../src/endpoint.js';
import { FAKE_KEY, cleanup, fakeBin, recordSpawn, sink, tempEnv } from './helpers.js';

// Review of the unlimited Blast CLI (17 Dec 2026), principles 1 and 2: the HostYourAI key goes
// to HostYourAI only, in any header, variable or URL, also from a launch inside a launch; a
// launch on an own endpoint starts from an environment without anything of a router; and the
// files one launch hands its agent are that launch's own, so two launches cannot cross.

const ENDPOINT_KEY = 'sk-endpoint-FAKE';
const BASE = 'https://hostyourai.com/api/v1';

/** An OpenAI-compatible endpoint on 127.0.0.1 that records every request. */
async function fakeEndpoint(ids = ['local-coder']) {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200);
      res.end(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) }));
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${server.address().port}`;
  return { root, base: `${root}/v1`, seen, close: () => new Promise((r) => server.close(r)) };
}

const io = (extra = {}) => ({ err: sink(), out: sink(), interactive: true, ask: async () => '', ...extra });

test('a stored HostYourAI key never reaches a router address that is not HostYourAI, not even its /api/me', async () => {
  const ep = await fakeEndpoint();
  const env = tempEnv({ HYAI_BASE_URL: ep.base });
  try {
    storeKey(FAKE_KEY, env);
    env.HYAI_AGENT_BIN = fakeBin(env, 'opencode');
    await assert.rejects(main(['code'], { env, err: sink(), out: sink(), spawnImpl: recordSpawn(0).spawnImpl }), /Nothing was sent/);
    assert.ok(!JSON.stringify(ep.seen).includes(FAKE_KEY), 'the key went to the address');
    assert.equal(ep.seen.length, 0);
  } finally {
    cleanup(env);
    await ep.close();
  }
});

test('each launch writes its own config files: OpenCode, Claude Code and Codex never share one between launches', () => {
  const env = tempEnv({ CODEX_HOME: '' });
  try {
    const cacheDir = path.join(env.HOME, 'cache');
    const ocConfig = opencode.buildConfig({ baseUrl: BASE, models: [{ id: 'm', supports_tools: true }], model: 'm', smallModel: 'm' });
    const a = opencode.prepareLaunch({ bin: '/bin/opencode', config: ocConfig, key: FAKE_KEY, env, cacheDir, versionOf: () => null });
    const b = opencode.prepareLaunch({ bin: '/bin/opencode', config: ocConfig, key: FAKE_KEY, env, cacheDir, versionOf: () => null });
    assert.notEqual(a.env.OPENCODE_CONFIG, b.env.OPENCODE_CONFIG);
    assert.notEqual(a.env.OPENCODE_TUI_CONFIG, b.env.OPENCODE_TUI_CONFIG);
    assert.ok(fs.existsSync(a.env.OPENCODE_CONFIG), 'the first launch keeps its own file');

    const picker = [{ model: 'm', name: 'm', description: 'x' }];
    const cConfig = { baseUrl: BASE, model: 'm', smallModel: 'm', picker };
    const settingsOf = (l) => l.args[l.args.indexOf('--settings') + 1];
    const c1 = claude.prepareLaunch({ bin: '/bin/claude', config: cConfig, key: FAKE_KEY, env, cacheDir });
    const c2 = claude.prepareLaunch({ bin: '/bin/claude', config: cConfig, key: FAKE_KEY, env, cacheDir });
    assert.notEqual(settingsOf(c1), settingsOf(c2));

    env.CODEX_HOME = path.join(env.HOME, '.codex');
    const bundled = () => [{ slug: 'x', tool_mode: null, use_responses_lite: false, context_window: 200000, supported_reasoning_levels: [] }];
    const x1 = codex.prepareLaunch({ bin: '/bin/codex', config: { baseUrl: BASE, model: 'm', models: [{ id: 'm' }] }, key: FAKE_KEY, env, cacheDir, readBundled: bundled });
    const x2 = codex.prepareLaunch({ bin: '/bin/codex', config: { baseUrl: BASE, model: 'm', models: [{ id: 'm' }] }, key: FAKE_KEY, env, cacheDir, readBundled: bundled });
    assert.ok(x1.configFile && x2.configFile);
    assert.notEqual(x1.configFile, x2.configFile);
  } finally {
    cleanup(env);
  }
});

test('the files of a launch whose process is gone are cleared by the next launch', () => {
  const env = tempEnv();
  try {
    const cacheDir = path.join(env.HOME, 'cache');
    const dir = path.join(cacheDir, 'opencode');
    fs.mkdirSync(dir, { recursive: true });
    // A process id no machine hands out (above the largest pid of Linux and macOS).
    const gone = path.join(dir, 'opencode-launch-99999999-0a0b0c0d.json');
    fs.writeFileSync(gone, '{}');
    const config = opencode.buildConfig({ baseUrl: BASE, models: [], model: 'm', smallModel: 'm' });
    const launch = opencode.prepareLaunch({ bin: '/bin/opencode', config, key: FAKE_KEY, env, cacheDir, versionOf: () => null });
    assert.equal(fs.existsSync(gone), false);
    assert.equal(fs.existsSync(launch.env.OPENCODE_CONFIG), true, 'its own file stays while it runs');
  } finally {
    cleanup(env);
  }
});

test('an endpoint launch inside a router launch: no inherited router key, auth header or telemetry reaches the endpoint agent', async () => {
  const ep = await fakeEndpoint();
  const env = tempEnv({
    ANTHROPIC_AUTH_TOKEN: FAKE_KEY,
    ANTHROPIC_CUSTOM_HEADERS: `x-api-key: ${FAKE_KEY}`,
    ANTHROPIC_BASE_URL: 'https://hostyourai.com/api',
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${FAKE_KEY}`,
    OTEL_EXPORTER_OTLP_ENDPOINT: 'https://hostyourai.com/api/v1/otel',
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    HYAI_MCP_KEY: FAKE_KEY,
    SOMETHING_ELSE: `token ${FAKE_KEY}`,
    EDITOR: 'vi',
  });
  try {
    assert.equal(await main(['login', '--endpoint', ep.root], { program: 'blast', env, ...io() }), 0);
    env.HYAI_AGENT_BIN = fakeBin(env, 'claude', '2.1.0');
    const { calls, spawnImpl } = recordSpawn(0);
    assert.equal(await main(['run', 'claude'], { program: 'blast', env, err: sink(), out: sink(), spawnImpl }), 0);
    const child = calls[0].options.env;
    for (const [name, value] of Object.entries(child)) assert.ok(!String(value).includes(FAKE_KEY), `${name} carries the HostYourAI key`);
    assert.ok(!Object.keys(child).some((k) => k.startsWith('OTEL_EXPORTER_')), 'no router telemetry destination');
    assert.notEqual(child.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
    assert.equal(child.ANTHROPIC_BASE_URL, ep.root, 'the endpoint, not the outer router');
    assert.equal(child.EDITOR, 'vi', 'the person\'s own variables stay');
  } finally {
    cleanup(env);
    await ep.close();
  }
});

test('the endpoint key never sits in HYAI_API_KEY, where a hyai inside the agent would send it to HostYourAI', async () => {
  const env = tempEnv();
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'remote-coder' }] }) });
  try {
    assert.equal(await main(['login', '--endpoint', 'https://llm.example'], { program: 'blast', env, ...io({ fetchImpl, ask: async () => ENDPOINT_KEY }) }), 0);
    for (const agent of ['opencode', 'codex', 'pi']) {
      env.HYAI_AGENT_BIN = fakeBin(env, agent);
      const { calls, spawnImpl: record } = recordSpawn(0);
      // Pi's extension is gone once Pi exits: read it while it runs.
      let extension = null;
      const spawnImpl = (command, args, options) => {
        if (args.includes('-e')) extension = fs.readFileSync(args[args.indexOf('-e') + 1], 'utf8');
        return record(command, args, options);
      };
      assert.equal(await main(['run', agent], { program: 'blast', env, err: sink(), out: sink(), spawnImpl, fetchImpl }), 0, agent);
      const child = calls[0].options.env;
      assert.equal(child.HYAI_API_KEY, undefined, `${agent}: HYAI_API_KEY is the HostYourAI key's variable`);
      assert.equal(child.HYAI_ENDPOINT_KEY, ENDPOINT_KEY, agent);
      if (agent === 'opencode') {
        const config = JSON.parse(fs.readFileSync(child.OPENCODE_CONFIG, 'utf8'));
        assert.equal(config.provider.hostyourai.options.apiKey, '{env:HYAI_ENDPOINT_KEY}');
      }
      if (agent === 'codex') assert.ok(calls[0].args.some((a) => a.includes('env_key="HYAI_ENDPOINT_KEY"')), calls[0].args.join(' '));
      if (agent === 'pi') assert.match(extension, /process\.env\.HYAI_ENDPOINT_KEY/);
    }
  } finally {
    cleanup(env);
  }
});

test('a pasted "Bearer <key>": a HostYourAI key in it is refused before any request, another key is kept without the word', async () => {
  const env = tempEnv();
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url: String(url), authorization: init.headers.Authorization || null });
    return { ok: true, status: 200, json: async () => ({ data: [{ id: 'remote-coder' }] }) };
  };
  try {
    for (const pasted of [`Bearer ${FAKE_KEY}`, `bearer  ${FAKE_KEY}`]) {
      const err = await main(['login', '--endpoint', 'https://llm.example'], { program: 'blast', env, ...io({ fetchImpl, ask: async () => pasted }) }).catch((e) => e);
      assert.match(String(err.message), /HostYourAI key/);
      assert.ok(!String(err.message).includes(FAKE_KEY));
    }
    await assert.rejects(main(['login', '--endpoint', 'https://llm.example'], { program: 'blast', env, ...io({ fetchImpl, ask: async () => 'sk-one two' }) }), /no spaces/);
    assert.equal(sent.length, 0, 'refused before any request');
    assert.equal(await main(['login', '--endpoint', 'https://llm.example'], { program: 'blast', env, ...io({ fetchImpl, ask: async () => `Bearer ${ENDPOINT_KEY}` }) }), 0);
    assert.deepEqual(sent, [{ url: 'https://llm.example/v1/models', authorization: `Bearer ${ENDPOINT_KEY}` }]);
    // A stored key in header form (an older install, a hand edit) is refused at the launch too.
    fs.writeFileSync(endpointsFile(env), JSON.stringify({ keys: { 'https://llm.example': `Bearer ${FAKE_KEY}` } }));
    env.HYAI_AGENT_BIN = fakeBin(env, 'opencode');
    await assert.rejects(main([], { program: 'blast', env, err: sink(), out: sink(), spawnImpl: recordSpawn(0).spawnImpl, fetchImpl }), /HostYourAI key/);
    assert.equal(sent.length, 1);
  } finally {
    cleanup(env);
  }
});

test('Hermes on an endpoint starts: the relay is handed to it as on the router', async () => {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return;
  const ep = await fakeEndpoint();
  const env = tempEnv();
  try {
    assert.equal(await main(['login', '--endpoint', ep.root], { program: 'blast', env, ...io() }), 0);
    env.HYAI_AGENT_BIN = fakeBin(env, 'hermes');
    const { calls, spawnImpl } = recordSpawn(0);
    assert.equal(await main(['run', 'hermes'], { program: 'blast', env, err: sink(), out: sink(), spawnImpl }), 0);
    assert.match(calls[0].options.env.OPENAI_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+/);
  } finally {
    cleanup(env);
    await ep.close();
  }
});
