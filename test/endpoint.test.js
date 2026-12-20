import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { main } from '../src/cli.js';
import { activeEndpoint, endpointKey, normaliseEndpoint } from '../src/endpoint.js';
import { readFile } from '../src/settings.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// Your own endpoint (review of 17 Dec 2026): any OpenAI-compatible base URL,
// a local Ollama for one. A third kind next to HostYourAI and a team router: its own key per
// origin, none needed on this machine, no seats and no telemetry, and the HostYourAI key never
// goes there. HostYourAI stays the default: `blast login` without flags signs in there again.

const ENDPOINT_KEY = 'sk-endpoint-FAKE';

/** An OpenAI-compatible endpoint on 127.0.0.1: GET /v1/models, every request recorded. */
async function fakeEndpoint(ids = ['local-coder', 'nomic-embed-text']) {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization || null, headers: req.headers });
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

/** Every request a launch makes, wherever it goes. */
function recordingFetch() {
  const urls = [];
  return { urls, fetchImpl: (url, init) => { urls.push({ url: String(url), headers: (init && init.headers) || {} }); return globalThis.fetch(url, init); } };
}

const io = (extra = {}) => ({ err: sink(), out: sink(), interactive: true, ask: async () => '', ...extra });

test('an endpoint address: https, or http on this machine; an empty path is /v1; no password in it', () => {
  assert.equal(normaliseEndpoint('http://localhost:11434'), 'http://localhost:11434/v1');
  assert.equal(normaliseEndpoint('http://127.0.0.1:8000/v1/'), 'http://127.0.0.1:8000/v1');
  assert.equal(normaliseEndpoint('https://llm.example/openai/v1'), 'https://llm.example/openai/v1');
  assert.equal(normaliseEndpoint('http://[::1]:8080'), 'http://[::1]:8080/v1');
  assert.throws(() => normaliseEndpoint('http://llm.example/v1'), /https/);
  assert.throws(() => normaliseEndpoint('https://user:secret@llm.example/v1'), /password|user/i);
  assert.throws(() => normaliseEndpoint('ftp://llm.example'), /https/);
  assert.throws(() => normaliseEndpoint('not a url'), /address/i);
});

test('blast login --endpoint on this machine: no key needed, the HostYourAI key never goes there', async () => {
  const ep = await fakeEndpoint();
  const env = tempEnv({ HYAI_API_KEY: FAKE_KEY });
  try {
    const out = sink();
    assert.equal(await main(['login', '--endpoint', ep.root], { program: 'blast', env, ...io({ out }) }), 0);
    assert.equal(readFile(env).endpoint, ep.base);
    assert.equal(activeEndpoint(env), ep.base);
    assert.deepEqual(ep.seen.map((r) => `${r.method} ${r.url}`), ['GET /v1/models'], 'the standard list, nothing of ours');
    assert.equal(ep.seen[0].authorization, null, 'no key on this machine: no Authorization at all');
    assert.match(out.text(), /Your endpoint at http:\/\/127\.0\.0\.1:\d+\/v1 answers with 1 model/);
    assert.match(out.text(), /Back to HostYourAI: blast login$/m);
    // -e is the short form, like -r for --router.
    assert.equal(await main(['login', '-e', ep.base], { program: 'blast', env, ...io() }), 0);
    for (const r of ep.seen) assert.ok(!JSON.stringify(r.headers).includes(FAKE_KEY));
  } finally {
    cleanup(env);
    await ep.close();
  }
});

test('an endpoint elsewhere needs its own key, kept per origin; a HostYourAI key is refused there', async () => {
  const env = tempEnv({ HYAI_API_KEY: FAKE_KEY });
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url: String(url), authorization: init.headers.Authorization || init.headers.authorization || null });
    return { ok: true, status: 200, json: async () => ({ data: [{ id: 'remote-coder' }] }) };
  };
  try {
    await assert.rejects(main(['login', '--endpoint', 'https://llm.example'], { program: 'blast', env, ...io({ fetchImpl }) }), /needs a key/);
    assert.equal(sent.length, 0);
    assert.equal(await main(['login', '--endpoint', 'https://llm.example'], { program: 'blast', env, ...io({ fetchImpl, ask: async () => ENDPOINT_KEY }) }), 0);
    assert.deepEqual(sent, [{ url: 'https://llm.example/v1/models', authorization: `Bearer ${ENDPOINT_KEY}` }]);
    assert.equal(endpointKey('https://llm.example/v1', env), ENDPOINT_KEY);
    assert.equal(endpointKey('https://other.example/v1', env), null, 'one key per origin');
    const file = `${env.HOME}/.config/hyai/endpoints.json`;
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    // A key of ours is never pasted into somebody else's endpoint.
    for (const ours of [FAKE_KEY, 'hyr-PLACEHOLDER']) {
      await assert.rejects(main(['login', '--endpoint', 'https://llm.example'], { program: 'blast', env, ...io({ fetchImpl, ask: async () => ours }) }), /HostYourAI key.+never goes to another endpoint/);
    }
    assert.equal(sent.length, 1, 'refused before any request');
    // The session there: its own key on every request and in the agent, never the HostYourAI key.
    env.HYAI_AGENT_BIN = fakeBin(env, 'opencode');
    const { calls, spawnImpl } = recordSpawn(0);
    assert.equal(await main([], { program: 'blast', env, err: sink(), out: sink(), spawnImpl, fetchImpl }), 0);
    assert.deepEqual(sent.slice(1), [{ url: 'https://llm.example/v1/models', authorization: `Bearer ${ENDPOINT_KEY}` }]);
    // A variable of its own (review of 17 Dec 2026): HYAI_API_KEY is the HostYourAI key's.
    assert.equal(calls[0].options.env.HYAI_ENDPOINT_KEY, ENDPOINT_KEY, 'the agent\'s key variable holds the endpoint key');
    assert.equal(calls[0].options.env.HYAI_API_KEY, undefined);
    assert.ok(!Object.values(calls[0].options.env).some((v) => String(v).includes(FAKE_KEY)));
  } finally {
    cleanup(env);
  }
});

test('a session on the endpoint: its models, its key or none, no seat, no telemetry, and no HostYourAI key anywhere', async () => {
  const ep = await fakeEndpoint();
  const env = tempEnv({ HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'on' });
  try {
    assert.equal(await main(['login', '--endpoint', ep.root], { program: 'blast', env, ...io() }), 0);
    env.HYAI_AGENT_BIN = fakeBin(env, 'opencode');
    const { calls, spawnImpl } = recordSpawn(0);
    const { urls, fetchImpl } = recordingFetch();
    const err = sink();
    assert.equal(await main([], { program: 'blast', env, err, out: sink(), spawnImpl, fetchImpl }), 0);
    assert.ok(urls.every((u) => u.url.startsWith(ep.root)), urls.map((u) => u.url).join(' '));
    const child = calls[0].options.env;
    assert.ok(!Object.values(child).some((v) => String(v).includes(FAKE_KEY)), 'the HostYourAI key is in no variable of the agent');
    assert.equal(child.HYAI_BLAST_SESSION, undefined);
    assert.ok(!Object.keys(child).some((k) => k.startsWith('OTEL_') && k !== 'OTEL_SDK_DISABLED'), 'no telemetry');
    assert.equal(child.OTEL_SDK_DISABLED, 'true', 'and an agent that would start its own stays off');
    const config = JSON.parse(fs.readFileSync(child.OPENCODE_CONFIG, 'utf8'));
    assert.equal(config.provider.hostyourai.options.baseURL, ep.base);
    assert.equal(config.provider.hostyourai.name, 'Your endpoint');
    assert.deepEqual(Object.keys(config.provider.hostyourai.models), ['local-coder'], 'not the embedding model');
    assert.equal(config.model, 'hostyourai/local-coder');
    assert.match(err.text(), /^blast code: OpenCode on model local-coder from your endpoint at http:\/\/127\.0\.0\.1:\d+\/v1: no seat and no telemetry, nothing goes to HostYourAI\.$/m);
    for (const r of ep.seen) assert.ok(!JSON.stringify(r.headers).includes(FAKE_KEY));
  } finally {
    cleanup(env);
    await ep.close();
  }
});

test('T3 Code, agy, DeepSeek Harness and Conductor do not run on an endpoint; HYAI_BASE_URL wins over it; blast login goes back to HostYourAI', async () => {
  const ep = await fakeEndpoint();
  const env = tempEnv({ HYAI_API_KEY: FAKE_KEY });
  try {
    assert.equal(await main(['login', '--endpoint', ep.root], { program: 'blast', env, ...io() }), 0);
    for (const agent of ['t3', 'agy', 'chatgpt', 'claude-desktop', 'deepseek', 'conductor']) {
      env.HYAI_AGENT_BIN = fakeBin(env, agent);
      await assert.rejects(main(['run', agent], { program: 'blast', env, err: sink(), out: sink(), spawnImpl: recordSpawn(0).spawnImpl }), /does not run on your own endpoint/);
    }
    assert.equal(activeEndpoint({ ...env, HYAI_BASE_URL: 'https://hostyourai.com/api/v1' }), null);
    // The browser sign-in at HostYourAI makes HostYourAI the place sessions start again.
    const router = await mockRouter({ device: true });
    try {
      delete env.HYAI_API_KEY;
      const out = sink();
      assert.equal(await main(['login'], { program: 'blast', env: { ...env, HYAI_BASE_URL: router.baseUrl }, out, interactive: true, openUrl: () => true, sleep: async () => {}, hostname: 'test-host' }), 0);
      assert.equal(readFile(env).endpoint, undefined);
      assert.match(out.text(), /Your own endpoint is no longer used/);
    } finally {
      await router.close();
    }
  } finally {
    cleanup(env);
    await ep.close();
  }
});

test('the status line asks HostYourAI nothing during a session on an endpoint', async () => {
  const ep = await fakeEndpoint();
  const env = tempEnv({ HYAI_API_KEY: FAKE_KEY });
  try {
    assert.equal(await main(['login', '--endpoint', ep.root], { program: 'blast', env, ...io() }), 0);
    const out = sink();
    let asked = 0;
    assert.equal(await main(['last', '--line'], { env, out, fetchImpl: async () => { asked += 1; throw new Error('no'); }, stdin: null }), 0);
    assert.equal(asked, 0);
    assert.equal(out.text(), '\n');
  } finally {
    cleanup(env);
    await ep.close();
  }
});

test('blast help: the own endpoint is advanced', async () => {
  const out = sink();
  await main(['help'], { program: 'blast', out, env: {} });
  const page = out.text();
  const advanced = page.indexOf('\nAdvanced\n');
  assert.ok(advanced > 0);
  assert.match(page.slice(advanced), /^ {2}blast login -e <url> {2,}your own endpoint, for example a local Ollama$/m);
  assert.ok(!page.slice(0, advanced).includes('endpoint'));
});
