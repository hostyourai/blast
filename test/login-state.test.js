import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { main } from '../src/cli.js';
import { login, logout, parseLoginArgs } from '../src/commands/login.js';
import { endpointKey, endpointsFile } from '../src/endpoint.js';
import { authFile } from '../src/paths.js';
import { resolveKey } from '../src/keystore.js';
import { normaliseBaseUrl, readFile } from '../src/settings.js';
import { normaliseEndpoint, normaliseRouterUrl } from '../src/routers.js';
import { sessionArgs } from '../src/adapters/hermes.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// Review of the unlimited Blast CLI (17 Dec 2026), principles 4 to 6: login --use, logout and a
// switch of endpoint leave one consistent state; no error prints a secret (a password in an
// address, --key=..., --api-key ...); a credential file that cannot be read is never overwritten
// without a copy and a line that says so.

const ENDPOINT_KEY = 'sk-endpoint-FAKE';
const SECRET = 'sk-secret-PLACEHOLDER';

async function fakeEndpoint() {
  const server = http.createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.writeHead(req.url === '/v1/models' ? 200 : 404);
    res.end(req.url === '/v1/models' ? JSON.stringify({ data: [{ id: 'local-coder' }] }) : '{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${server.address().port}`;
  return { root, close: () => new Promise((r) => server.close(r)) };
}

const remote = async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'remote-coder' }] }) });

test('login --use after an endpoint: sessions start at that sign-in again, also when it was the active one', async () => {
  const router = await mockRouter();
  const ep = await fakeEndpoint();
  const env = tempEnv();
  try {
    assert.equal(await login(['--router', router.baseUrl, '--key'], { env, out: sink(), ask: async () => FAKE_KEY, interactive: false }), 0);
    for (const which of ['1', '1']) {
      assert.equal(await login(['--endpoint', ep.root], { env, out: sink(), ask: async () => '' }), 0);
      assert.ok(readFile(env).endpoint);
      const out = sink();
      assert.equal(await login(['--use', which], { env, out, interactive: false }), 0);
      assert.equal(readFile(env).endpoint, undefined, 'the endpoint is left');
      assert.match(out.text(), /Your own endpoint is no longer used/);
    }
  } finally {
    cleanup(env);
    await router.close();
    await ep.close();
  }
});

test('logout on an endpoint signs out of the endpoint: its key goes from both stores, the router sign-in stays', async () => {
  const router = await mockRouter();
  const env = tempEnv();
  try {
    assert.equal(await login(['--router', router.baseUrl, '--key'], { env, out: sink(), ask: async () => FAKE_KEY, interactive: false }), 0);
    assert.equal(await login(['--endpoint', 'https://llm.example'], { env, out: sink(), ask: async () => ENDPOINT_KEY, fetchImpl: remote }), 0);
    const out = sink();
    assert.equal(await logout([], { env, out }), 0);
    assert.equal(readFile(env).endpoint, undefined);
    assert.equal(endpointKey('https://llm.example/v1', env), null);
    assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' }, 'the router key is not touched');
    assert.match(out.text(), /Signed out of your endpoint at https:\/\/llm\.example\/v1/);
    assert.ok(!out.text().includes(ENDPOINT_KEY));
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('no error repeats a secret: a password in an address, --key=..., --api-key ...', async () => {
  for (const [fn, input] of [
    [normaliseEndpoint, `https://user:${SECRET}@llm.example:99999/v1`],
    [normaliseRouterUrl, `https://user:${SECRET}@acme.example:99999`],
    [normaliseBaseUrl, `https://user:${SECRET}@acme.example:99999/v1`],
  ]) {
    assert.throws(() => fn(input), (e) => !e.message.includes(SECRET), fn.name);
  }
  // A password in an address that does parse: refused as well, for a router too.
  assert.throws(() => normaliseRouterUrl(`https://user:${SECRET}@acme.example`), (e) => /no user or password/.test(e.message) && !e.message.includes(SECRET));
  assert.throws(() => normaliseBaseUrl(`https://user:${SECRET}@acme.example/v1`), (e) => /no user or password/.test(e.message) && !e.message.includes(SECRET));
  for (const args of [['-e', 'http://localhost:11434', `--key=${SECRET}`], [`--key=${SECRET}`], [`--token=${SECRET}`]]) {
    assert.throws(() => parseLoginArgs(args), (e) => !e.message.includes(SECRET), args.join(' '));
  }
  assert.throws(() => sessionArgs(['--api-key', SECRET], { relay: { base: '' }, model: null }), (e) => !e.message.includes(SECRET) && /--api-key/.test(e.message));
  assert.throws(() => sessionArgs([`--api-key=${SECRET}`], { relay: { base: '' }, model: null }), (e) => !e.message.includes(SECRET));
  // Through the whole program, under blast.
  const env = tempEnv();
  try {
    const err = await main(['login', '-e', 'http://localhost:11434', `--key=${SECRET}`], { program: 'blast', env, out: sink(), err: sink() }).catch((e) => e);
    assert.ok(err instanceof Error);
    assert.ok(!err.message.includes(SECRET));
  } finally {
    cleanup(env);
  }
});

test('an endpoints.json that cannot be read is kept aside, said, and never overwritten; a launch does not read it as no key', async () => {
  for (const broken of ['not json {', '{ "keys": ["x"] }', '{ "keys": { "https://llm.example": 7 } }']) {
    const env = tempEnv();
    try {
      const file = endpointsFile(env);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, broken);
      env.HYAI_AGENT_BIN = fakeBin(env, 'opencode');
      fs.writeFileSync(path.join(path.dirname(file), 'config.json'), JSON.stringify({ endpoint: 'https://llm.example/v1' }));
      await assert.rejects(main([], { program: 'blast', env, out: sink(), err: sink(), spawnImpl: recordSpawn(0).spawnImpl, fetchImpl: remote }), /endpoints\.json/);
      assert.equal(fs.readFileSync(file, 'utf8'), broken, 'a launch leaves it as it is');
      const out = sink();
      assert.equal(await login(['--endpoint', 'https://llm.example'], { env, out, ask: async () => ENDPOINT_KEY, fetchImpl: remote }), 0);
      const aside = fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith('endpoints.json.broken-'));
      assert.equal(aside.length, 1, broken);
      assert.equal(fs.readFileSync(path.join(path.dirname(file), aside[0]), 'utf8'), broken, 'the old file, as it was');
      assert.match(out.text(), /endpoints\.json could not be read: kept as endpoints\.json\.broken-/);
      assert.equal(endpointKey('https://llm.example/v1', env), ENDPOINT_KEY);
    } finally {
      cleanup(env);
    }
  }
});

// The router key's own file needed no change: a sign-in reads it first and stops on it, so it is
// never overwritten unasked. This test holds that in place.
test('an auth.json that cannot be read stops a sign-in with one line and stays as it was', async () => {
  const router = await mockRouter();
  const env = tempEnv();
  try {
    const file = authFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'garbled', { mode: 0o600 });
    await assert.rejects(login(['--router', router.baseUrl, '--key'], { env, out: sink(), ask: async () => FAKE_KEY, interactive: false }), /auth\.json is not valid JSON/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'garbled');
  } finally {
    cleanup(env);
    await router.close();
  }
});
