import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { adapterNames, getAdapter } from '../src/adapters/index.js';
import { HELP } from '../src/commands/help.js';
import { run } from '../src/commands/code.js';
import {
  KEY_ENV,
  agyBase,
  buildConfig,
  displayName,
  findBinary,
  geminiBase,
  id,
  installHint,
  isGeminiModel,
  prepareLaunch,
  prepareSeatLaunch,
  sessionArgs,
  startSession,
  version,
  wantsRouterMode,
} from '../src/adapters/agy.js';
import { FAKE_KEY, allFiles, cleanup, fixtureRows, mockRouter, sink, tempEnv } from './helpers.js';
import { passthroughTarget } from '../src/router-relay.js';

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

function fakeBin(env, name, body = 'exit 0') {
  const dir = path.join(env.HOME, 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  env.PATH = [dir, env.PATH].filter(Boolean).join(path.delimiter);
  return bin;
}

const ROWS = [
  { id: 'zai-org/GLM-5.3', display_name: 'GLM 5.3', context_length: 1048576 },
  { id: 'qwen/Qwen3.8-27B', context_length: 65536 },
];

test('agy is registered in adapters and listed in help', () => {
  assert.equal(id, 'agy');
  assert.equal(displayName, 'Antigravity CLI');
  assert.equal(KEY_ENV, 'GEMINI_API_KEY');
  assert.match(installHint, /agy/);
  assert.match(installHint, /HYAI_AGENT_BIN/);
  assert.ok(adapterNames().includes('agy'));
  assert.equal(getAdapter('agy').id, 'agy');
  assert.match(HELP, /hyai run agy {3,}the same in Antigravity CLI/);
});

test('findBinary: HYAI_AGENT_BIN wins, then PATH, else null', () => {
  const env = tempEnv();
  try {
    assert.equal(findBinary(env), null);
    const binName = process.platform === 'win32' ? 'agy.cmd' : 'agy';
    const onPath = fakeBin(env, binName, 'echo "1.5.30"');
    assert.equal(findBinary(env), onPath);

    const customDir = path.join(env.HOME, 'custom');
    fs.mkdirSync(customDir, { recursive: true });
    const customBin = path.join(customDir, 'my-agy');
    fs.writeFileSync(customBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    assert.equal(findBinary({ ...env, HYAI_AGENT_BIN: customBin }), customBin);
    assert.equal(findBinary({ ...env, HYAI_AGENT_BIN: '/nowhere/agy' }), null);
  } finally {
    cleanup(env);
  }
});

test('version: runs bin --version and parses cleanly, null on failure', () => {
  const env = tempEnv();
  try {
    const plain = fakeBin(env, 'agy-plain', 'echo "1.5.30"');
    assert.equal(version(plain), '1.5.30');

    const prefixed = fakeBin(env, 'agy-prefixed', 'echo "agy version 1.5.30-beta.1"');
    assert.equal(version(prefixed), '1.5.30-beta.1');

    const failing = fakeBin(env, 'agy-fail', 'exit 1');
    assert.equal(version(failing), null);

    const empty = fakeBin(env, 'agy-empty', 'exit 0');
    assert.equal(version(empty), null);
  } finally {
    cleanup(env);
  }
});

test('geminiBase and buildConfig normalize baseUrl to /v1/gemini and pick default model', () => {
  assert.equal(geminiBase('https://team.route.hostyourai.com/v1'), 'https://team.route.hostyourai.com/v1/gemini');
  assert.equal(geminiBase('https://team.route.hostyourai.com/v1/'), 'https://team.route.hostyourai.com/v1/gemini');
  assert.equal(geminiBase('https://team.route.hostyourai.com'), 'https://team.route.hostyourai.com/v1/gemini');
  assert.equal(geminiBase('https://team.route.hostyourai.com/'), 'https://team.route.hostyourai.com/v1/gemini');
  assert.equal(geminiBase('https://hostyourai.com/api/v1'), 'https://hostyourai.com/api/v1/gemini');
  assert.equal(geminiBase('https://hostyourai.com/api/v1/'), 'https://hostyourai.com/api/v1/gemini');
  assert.equal(geminiBase('https://team.route.hostyourai.com/v1/gemini'), 'https://team.route.hostyourai.com/v1/gemini');
  assert.equal(geminiBase('https://team.route.hostyourai.com/v1/gemini/'), 'https://team.route.hostyourai.com/v1/gemini');

  const explicit = buildConfig({
    baseUrl: 'https://team.route.hostyourai.com/v1',
    models: ROWS,
    autopilot: { id: 'hyai/auto' },
    model: 'zai-org/GLM-5.3',
    smallModel: 'qwen/Qwen3.8-27B',
  });
  assert.deepEqual(explicit, {
    baseUrl: 'https://team.route.hostyourai.com/v1/gemini',
    model: 'zai-org/GLM-5.3',
    smallModel: 'qwen/Qwen3.8-27B',
  });

  const fallbackModel = buildConfig({ baseUrl: 'https://team.route.hostyourai.com/v1/', models: ROWS });
  assert.equal(fallbackModel.model, 'zai-org/GLM-5.3');
  assert.equal(fallbackModel.smallModel, 'zai-org/GLM-5.3');

  const fallbackAutopilot = buildConfig({ baseUrl: 'https://team.route.hostyourai.com', models: [], autopilot: { id: 'hyai/auto' } });
  assert.equal(fallbackAutopilot.model, 'hyai/auto');
});

test('sessionArgs: prepends --settings and --model unless user overrides, asks for help/version, or runs a subcommand', () => {
  const settings = ['--settings', '{"modelProvider":"gemini"}'];
  assert.deepEqual(sessionArgs([], { model: 'zai-org/GLM-5.3' }), [...settings, '--model', 'zai-org/GLM-5.3']);
  assert.deepEqual(sessionArgs(['-p', 'hello'], { model: 'zai-org/GLM-5.3' }), [...settings, '--model', 'zai-org/GLM-5.3', '-p', 'hello']);
  assert.deepEqual(sessionArgs(['--', '--model'], { model: 'zai-org/GLM-5.3' }), [...settings, '--model', 'zai-org/GLM-5.3', '--', '--model']);

  for (const own of [
    ['--model', 'other'],
    ['--model=other'],
    ['-c'],
    ['--continue'],
    ['-r', 'abc'],
    ['--resume', 'abc'],
    ['--conversation', 'abc'],
  ]) {
    assert.deepEqual(sessionArgs(own, { model: 'zai-org/GLM-5.3' }), [...settings, ...own], own.join(' '));
  }

  for (const ownSettings of [
    ['--settings', '{"modelProvider":"gemini","theme":"dark"}'],
    ['--settings={"modelProvider":"gemini"}'],
  ]) {
    assert.deepEqual(sessionArgs(ownSettings, { model: 'zai-org/GLM-5.3' }), ['--model', 'zai-org/GLM-5.3', ...ownSettings], ownSettings.join(' '));
  }

  for (const noSession of [['--help'], ['-h'], ['--version'], ['-v']]) {
    assert.deepEqual(sessionArgs(noSession, { model: 'zai-org/GLM-5.3' }), noSession, noSession.join(' '));
  }

  for (const sub of ['models', 'mcp', 'login', 'logout', 'conversations', 'help', 'update', 'usage']) {
    assert.deepEqual(sessionArgs([sub, 'list'], { model: 'zai-org/GLM-5.3' }), [sub, 'list'], sub);
  }

  assert.deepEqual(sessionArgs(['-p', 'hi'], { model: null }), [...settings, '-p', 'hi']);
});

test('prepareLaunch: sets GOOGLE_GEMINI_BASE_URL, GEMINI_API_KEY and session-only --settings without touching settings.json', () => {
  const env = tempEnv({ EXTRA: 'kept' });
  try {
    const config = buildConfig({ baseUrl: 'https://team.route.hostyourai.com/v1', models: ROWS, model: 'zai-org/GLM-5.3' });
    const settingsFile = path.join(env.HOME, '.gemini', 'antigravity-cli', 'settings.json');

    const launched = prepareLaunch({ bin: '/bin/agy', config, key: FAKE_KEY, args: ['-p', 'hi'], env, cacheDir: path.join(env.HOME, 'cache') });
    assert.equal(launched.command, '/bin/agy');
    assert.deepEqual(launched.args, ['--settings', '{"modelProvider":"gemini"}', '--model', 'zai-org/GLM-5.3', '-p', 'hi']);
    assert.equal(launched.env.GOOGLE_GEMINI_BASE_URL, 'https://team.route.hostyourai.com/v1/gemini');
    assert.equal(launched.env.GEMINI_API_KEY, FAKE_KEY);
    assert.equal(launched.env.EXTRA, 'kept');
    assert.equal(launched.configFile, null);
    assert.deepEqual(launched.notes, []);
    assert.equal(fs.existsSync(settingsFile), false, 'never creates settings.json');

    // Existing settings.json stays untouched.
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const otherContent = '{\n  "modelProvider": "antigravity",\n  "theme": "dark"\n}\n';
    fs.writeFileSync(settingsFile, otherContent);
    const other = prepareLaunch({ bin: '/bin/agy', config, key: FAKE_KEY, args: [], env, cacheDir: path.join(env.HOME, 'cache') });
    assert.deepEqual(other.notes, []);
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), otherContent, 'never mutates settings.json');
  } finally {
    cleanup(env);
  }
});

test('hyai run agy: launches agy with router /v1/gemini base URL, session-only settings, key only in env', async () => {
  const routerKey = 'hyr-test-REPLACE_ME';
  const router = await mockRouter({ prefix: '/v1', acceptKey: routerKey });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: routerKey });
  try {
    const binName = process.platform === 'win32' ? 'agy.cmd' : 'agy';
    const bin = fakeBin(env, binName, 'echo "1.5.30"');
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['agy', '-p', 'ping'], { env, err, spawnImpl }), 0);
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.command, bin);
    assert.equal(call.options.env.GOOGLE_GEMINI_BASE_URL, `${router.root}/v1/gemini`);
    assert.equal(call.options.env.GEMINI_API_KEY, routerKey);
    assert.deepEqual(call.args.slice(0, 2), ['--settings', '{"modelProvider":"gemini"}']);
    assert.equal(call.args[2], '--model');
    assert.deepEqual(call.args.slice(4), ['-p', 'ping']);
    assert.match(err.text(), /Antigravity CLI on model/);
    for (const f of allFiles(env.HOME)) assert.ok(!f.content.includes(routerKey), `no key in ${f.path}`);
  } finally {
    await router.close();
    cleanup(env);
  }
});

/** Mock router that handles /api/me, /v1/models, and /v1/agy/* passthrough requests. */
async function mockAgyRouter({ acceptKey, me = null, rows = fixtureRows() } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.method === 'GET' && req.url === '/api/me' && me) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(me));
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: rows }));
        return;
      }
      if (req.url.startsWith('/v1/agy/')) {
        if (req.headers['x-hyai-key'] !== acceptKey) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'missing x-hyai-key' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-router-seen': 'ok' });
        res.write('data: {"cloudaicompanionProject":"proj-1"}\n\n');
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    root: `http://127.0.0.1:${port}`,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    seen,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('agyBase normalizes router base URLs to /v1/agy', () => {
  assert.equal(agyBase('https://team.route.hostyourai.com/v1'), 'https://team.route.hostyourai.com/v1/agy');
  assert.equal(agyBase('https://team.route.hostyourai.com/v1/'), 'https://team.route.hostyourai.com/v1/agy');
  assert.equal(agyBase('https://team.route.hostyourai.com'), 'https://team.route.hostyourai.com/v1/agy');
  assert.equal(agyBase('https://team.route.hostyourai.com/v1/gemini'), 'https://team.route.hostyourai.com/v1/agy');
  assert.equal(agyBase('https://team.route.hostyourai.com/v1/agy'), 'https://team.route.hostyourai.com/v1/agy');
  assert.equal(agyBase('https://hostyourai.com/api/v1'), 'https://hostyourai.com/api/v1/agy');
});

test('isGeminiModel and wantsRouterMode detect explicit non-Gemini router models', () => {
  assert.equal(isGeminiModel('gemini-2.5-pro'), true);
  assert.equal(isGeminiModel('models/gemini-2.5-flash'), true);
  assert.equal(isGeminiModel('zai-org/GLM-5.3'), false);
  assert.equal(isGeminiModel('hyai/auto'), false);

  assert.equal(wantsRouterMode([]), false);
  assert.equal(wantsRouterMode(['-p', 'hello']), false);
  assert.equal(wantsRouterMode(['--model', 'gemini-2.5-pro']), false);
  assert.equal(wantsRouterMode(['--model=gemini-2.5-flash']), false);
  assert.equal(wantsRouterMode(['--model', 'zai-org/GLM-5.3']), true);
  assert.equal(wantsRouterMode(['--model=hyai/auto']), true);
  assert.equal(wantsRouterMode(['--', '--model', 'zai-org/GLM-5.3']), false);
});

test('personal-account passthrough: starts loopback relay, sets CLOUD_CODE_URL, preserves Authorization, adds x-hyai-key, closes cleanly', async () => {
  const routerKey = 'hyr-test-REPLACE_ME';
  const router = await mockAgyRouter({ acceptKey: routerKey });
  const env = tempEnv({ EXTRA: 'kept', GEMINI_API_KEY: routerKey, GOOGLE_GEMINI_BASE_URL: 'https://old.example/v1/gemini' });
  const relay = await startSession({ baseUrl: router.baseUrl, key: routerKey, args: ['-p', 'hi'], mode: 'seat' });
  try {
    assert.ok(relay, 'relay starts in seat mode');
    assert.match(relay.base, /^http:\/\/127\.0\.0\.1:\d+$/);

    const launched = prepareSeatLaunch({ bin: '/bin/agy', baseUrl: router.baseUrl, key: routerKey, args: ['-p', 'hi'], env, relay });
    assert.equal(launched.command, '/bin/agy');
    assert.deepEqual(launched.args, ['-p', 'hi']);
    assert.ok(!launched.args.includes('--settings'), 'must not pass --settings modelProvider=gemini');
    assert.equal(launched.env.CLOUD_CODE_URL, relay.base);
    assert.equal(launched.env.GOOGLE_GEMINI_BASE_URL, undefined);
    assert.equal(launched.env.GEMINI_API_KEY, undefined);
    assert.equal(launched.env.EXTRA, 'kept');

    // Forward a Cloud Code RPC request through the loopback relay.
    const res = await fetch(`${relay.base}/v1internal:loadCodeAssist`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer fake-oauth',
        'Content-Type': 'application/json',
        'x-goog-api-client': 'gl-node/24',
      },
      body: JSON.stringify({ metadata: { ideType: 'IDE_UNSPECIFIED' } }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    assert.equal(res.headers.get('x-router-seen'), 'ok');
    assert.equal(await res.text(), 'data: {"cloudaicompanionProject":"proj-1"}\n\ndata: [DONE]\n\n');

    const forwarded = router.seen.find((r) => r.url === '/v1/agy/v1internal:loadCodeAssist');
    assert.ok(forwarded, 'forwarded to /v1/agy/v1internal:loadCodeAssist');
    assert.equal(forwarded.method, 'POST');
    assert.equal(forwarded.headers['x-hyai-key'], routerKey);
    assert.equal(forwarded.headers.authorization, 'Bearer fake-oauth');
    assert.equal(forwarded.headers['x-goog-api-client'], 'gl-node/24');
    assert.equal(forwarded.body, JSON.stringify({ metadata: { ideType: 'IDE_UNSPECIFIED' } }));

    // Path traversal and browser requests are refused before reaching the router.
    assert.equal(passthroughTarget(`${router.root}/v1/agy`, '/../admin'), null);
    assert.equal(passthroughTarget(`${router.root}/v1/agy`, '/v1internal/../admin'), null);
    const traversalStatus = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: relay.port, method: 'POST', path: '/../admin' }, (r) => {
        r.resume();
        resolve(r.statusCode);
      });
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(traversalStatus, 404);
    const browser = await fetch(`${relay.base}/v1internal:loadCodeAssist`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', Authorization: 'Bearer fake-oauth' },
      body: '{}',
    });
    assert.equal(browser.status, 403);
  } finally {
    await relay.close();
    await router.close();
    cleanup(env);
  }
  await assert.rejects(fetch(`${relay.base}/v1internal:loadCodeAssist`), 'relay closed cleanly');
});

test('hyai run agy: personal-account passthrough via team router /api/me gemini_seat, closes relay on exit', async () => {
  const routerKey = 'hyr-test-REPLACE_ME';
  const me = {
    keys: [{
      access: { router: 'Engineering', seat: 'off', codex_seat: 'off', gemini_seat: 'open', gemini_seat_work: null },
    }],
  };
  const router = await mockAgyRouter({ acceptKey: routerKey, me });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: routerKey });
  const settingsFile = path.join(env.HOME, '.gemini', 'antigravity-cli', 'settings.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const originalSettings = '{\n  "theme": "dark"\n}\n';
  fs.writeFileSync(settingsFile, originalSettings);

  let relayUrlDuringRun = null;
  let relayResponseStatus = null;
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    relayUrlDuringRun = options.env.CLOUD_CODE_URL;
    const child = new EventEmitter();
    child.kill = () => {};
    fetch(`${relayUrlDuringRun}/v1internal:loadCodeAssist`, {
      method: 'POST',
      headers: { Authorization: 'Bearer fake-oauth', 'Content-Type': 'application/json' },
      body: '{}',
    }).then((res) => {
      relayResponseStatus = res.status;
      return res.text();
    }).then(() => {
      child.emit('exit', 0, null);
    }).catch((e) => {
      child.emit('error', e);
    });
    return child;
  };

  try {
    const binName = process.platform === 'win32' ? 'agy.cmd' : 'agy';
    const bin = fakeBin(env, binName, 'echo "1.5.30"');
    const err = sink();
    assert.equal(await run(['agy', '-p', 'hello'], { env, err, spawnImpl }), 0);
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.command, bin);
    assert.deepEqual(call.args, ['-p', 'hello']);
    assert.match(call.options.env.CLOUD_CODE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(call.options.env.GOOGLE_GEMINI_BASE_URL, undefined);
    assert.equal(call.options.env.GEMINI_API_KEY, undefined);
    assert.equal(relayResponseStatus, 200);

    const forwarded = router.seen.find((r) => r.url === '/v1/agy/v1internal:loadCodeAssist');
    assert.ok(forwarded, 'router received forwarded request while agy ran');
    assert.equal(forwarded.headers['x-hyai-key'], routerKey);
    assert.equal(forwarded.headers.authorization, 'Bearer fake-oauth');

    await assert.rejects(fetch(`${relayUrlDuringRun}/v1internal:loadCodeAssist`), 'relay is closed after agy exits');
    assert.equal(fs.readFileSync(settingsFile, 'utf8'), originalSettings, 'settings.json untouched');
    for (const f of allFiles(env.HOME)) assert.ok(!f.content.includes(routerKey), `no key in ${f.path}`);
  } finally {
    await router.close();
    cleanup(env);
  }
});

test('hyai run agy: router-model mode when gemini_seat is off/eu_only or user passes --model <router-model>', async () => {
  const routerKey = 'hyr-test-REPLACE_ME';
  for (const [label, geminiSeat, runArgs] of [
    ['gemini_seat off', 'off', ['-p', 'ping']],
    ['gemini_seat eu_only', 'eu_only', ['-p', 'ping']],
    ['explicit router --model', 'open', ['--model', 'zai-org/GLM-5.3', '-p', 'ping']],
  ]) {
    const me = { keys: [{ access: { router: 'Engineering', gemini_seat: geminiSeat } }] };
    const router = await mockAgyRouter({ acceptKey: routerKey, me });
    const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: routerKey });
    try {
      const binName = process.platform === 'win32' ? 'agy.cmd' : 'agy';
      fakeBin(env, binName, 'echo "1.5.30"');
      const { calls, spawnImpl } = fakeSpawn();
      const err = sink();
      assert.equal(await run(['agy', ...runArgs], { env, err, spawnImpl }), 0, label);
      assert.equal(calls.length, 1, label);
      const call = calls[0];
      assert.equal(call.options.env.GOOGLE_GEMINI_BASE_URL, `${router.root}/v1/gemini`, label);
      assert.equal(call.options.env.GEMINI_API_KEY, routerKey, label);
      assert.equal(call.options.env.CLOUD_CODE_URL, undefined, label);
      assert.deepEqual(call.args.slice(0, 2), ['--settings', '{"modelProvider":"gemini"}'], label);
    } finally {
      await router.close();
      cleanup(env);
    }
  }
});
