import test from 'node:test';
import assert from 'node:assert/strict';
import { HOSTYOURAI, OWN, deviceApiUrl, deviceUrl, keyKind, keyPageUrl, mismatch, normaliseRouterUrl, rejectedKeyMessage, routerKind } from '../src/routers.js';
import { login, logout, parseLoginArgs } from '../src/commands/login.js';
import { doctor } from '../src/commands/doctor.js';
import { resolveKey, storeKey } from '../src/keystore.js';
import { loadSettings, readFile, setSetting, writeFile } from '../src/settings.js';
import { fetchModels } from '../src/router.js';
import { FAKE_KEY, cleanup, fixtureRows, mockRouter, sink, tempEnv } from './helpers.js';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { whoami } from '../src/commands/whoami.js';

const OWN_KEY = 'hyr-REPLACE_ME_PLACEHOLDER';

/** Lets local requests through and answers 404 for anything else (the update check). */
const localOnly = (url, opts) => (String(url).startsWith('http://127.0.0.1')
  ? globalThis.fetch(url, opts)
  : Promise.resolve(new Response('{}', { status: 404 })));

function fakeAgent(env) {
  const binDir = path.join(env.HOME, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const bin = path.join(binDir, 'opencode');
  fs.writeFileSync(bin, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
  return bin;
}

test('normaliseRouterUrl: root, /v1 and /ui of a router all become its /v1', () => {
  assert.equal(normaliseRouterUrl('https://acme.route.hostyourai.com'), 'https://acme.route.hostyourai.com/v1');
  assert.equal(normaliseRouterUrl('https://acme.route.hostyourai.com/'), 'https://acme.route.hostyourai.com/v1');
  assert.equal(normaliseRouterUrl('https://acme.route.hostyourai.com/v1'), 'https://acme.route.hostyourai.com/v1');
  assert.equal(normaliseRouterUrl('https://acme.route.hostyourai.com/v1/'), 'https://acme.route.hostyourai.com/v1');
  assert.equal(normaliseRouterUrl('https://acme.route.hostyourai.com/ui'), 'https://acme.route.hostyourai.com/v1');
  assert.equal(normaliseRouterUrl('https://acme.route.hostyourai.com/ui/keys?x=1#top'), 'https://acme.route.hostyourai.com/v1');
  assert.equal(normaliseRouterUrl('acme.route.hostyourai.com'), 'https://acme.route.hostyourai.com/v1');
  assert.equal(normaliseRouterUrl('http://127.0.0.1:4000'), 'http://127.0.0.1:4000/v1');
  assert.equal(normaliseRouterUrl('http://127.0.0.1:4000/v1'), 'http://127.0.0.1:4000/v1');
  assert.equal(normaliseRouterUrl('http://localhost:4000/ui/'), 'http://localhost:4000/v1');
});

test('normaliseRouterUrl: hostyourai.com always becomes https://hostyourai.com/api/v1', () => {
  assert.equal(normaliseRouterUrl('https://hostyourai.com'), 'https://hostyourai.com/api/v1');
  assert.equal(normaliseRouterUrl('hostyourai.com'), 'https://hostyourai.com/api/v1');
  assert.equal(normaliseRouterUrl('https://hostyourai.com/api/v1'), 'https://hostyourai.com/api/v1');
  assert.equal(normaliseRouterUrl('https://www.hostyourai.com/app/api-keys'), 'https://hostyourai.com/api/v1');
  assert.equal(normaliseRouterUrl('https://staging.hostyourai.com'), 'https://staging.hostyourai.com/api/v1');
});

test('normaliseRouterUrl: plain http only for a local address, nonsense is refused', () => {
  assert.throws(() => normaliseRouterUrl('http://acme.route.hostyourai.com'), /https/);
  assert.throws(() => normaliseRouterUrl(''), /router address/);
  assert.throws(() => normaliseRouterUrl('https://'), /not a router address/);
});

test('keyKind and routerKind', () => {
  assert.equal(keyKind('hyr-abc'), OWN);
  assert.equal(keyKind('hyai-rt-abc'), HOSTYOURAI);
  assert.equal(keyKind('sk-something'), null);
  assert.equal(routerKind('https://hostyourai.com/api/v1'), HOSTYOURAI);
  assert.equal(routerKind('http://127.0.0.1:8000/api/v1'), HOSTYOURAI);
  assert.equal(routerKind('https://acme.route.hostyourai.com/v1'), OWN);
  assert.equal(routerKind('http://127.0.0.1:4000/v1'), OWN);
});

test('mismatch: says what is wrong and how to fix it, in both directions', () => {
  assert.equal(mismatch('hyai-rt-x', 'https://hostyourai.com/api/v1'), null);
  assert.equal(mismatch('hyr-x', 'https://acme.route.hostyourai.com/v1'), null);
  assert.equal(mismatch('sk-x', 'https://acme.route.hostyourai.com/v1'), null);

  const own = mismatch('hyr-x', 'https://hostyourai.com/api/v1');
  assert.match(own.problem, /key for your own router/);
  assert.match(own.fix, /hyai login --router https:\/\/<your-router>/);

  const hy = mismatch('hyai-rt-x', 'https://acme.route.hostyourai.com/v1');
  assert.match(hy.problem, /HostYourAI key/);
  assert.match(hy.fix, /hyai login --router https:\/\/hostyourai\.com/);

  assert.match(mismatch('hyr-x', 'https://hostyourai.com/api/v1', { fromEnv: true }).fix, /HYAI_BASE_URL/);
});

test('rejectedKeyMessage points at the other router type', () => {
  assert.match(rejectedKeyMessage('hyr-x', 'https://acme.route.hostyourai.com/v1'), /did not accept this key.*hyr- belongs to your own router/);
  assert.match(rejectedKeyMessage('hyai-rt-x', 'https://acme.route.hostyourai.com/v1'), /hyai-rt- belongs to HostYourAI: run hyai login --router https:\/\/hostyourai\.com/);
  assert.ok(!/belongs to/.test(rejectedKeyMessage('hyai-rt-x', 'https://hostyourai.com/api/v1')));
});

test('parseLoginArgs: --router, -r and --router=', () => {
  // endpoint: --endpoint <url> (-e), an OpenAI-compatible endpoint of your own (endpoint.test.js).
  const none = { router: null, key: false, use: null, endpoint: null };
  assert.deepEqual(parseLoginArgs([]), none);
  assert.deepEqual(parseLoginArgs(['--router', 'https://a.example']), { ...none, router: 'https://a.example' });
  assert.deepEqual(parseLoginArgs(['-r', 'https://a.example']), { ...none, router: 'https://a.example' });
  assert.deepEqual(parseLoginArgs(['--router=https://a.example']), { ...none, router: 'https://a.example' });
  assert.deepEqual(parseLoginArgs(['--key', '--use', '2']), { ...none, key: true, use: '2' });
  assert.deepEqual(parseLoginArgs(['--use']), { ...none, use: '' });
  assert.throws(() => parseLoginArgs(['--router']), /needs an address/);
  assert.throws(() => parseLoginArgs(['--frob']), /Unknown option/);
  assert.deepEqual(parseLoginArgs(['-e', 'http://localhost:11434']), { ...none, endpoint: 'http://localhost:11434' });
  assert.throws(() => parseLoginArgs(['--endpoint', 'http://localhost:11434', '-r', 'https://a.example']), /goes alone/);
});

test('hyai login --router: checks the key on that router and stores address and key', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY });
  const env = tempEnv();
  try {
    const out = sink();
    assert.equal(await login(['--router', `${router.root}/ui`], { env, out, ask: async () => OWN_KEY }), 0);
    assert.deepEqual(resolveKey(env), { key: OWN_KEY, source: 'file' });
    assert.equal(loadSettings(env).base_url, router.baseUrl);
    assert.match(out.text(), /your own router at http:\/\/127\.0\.0\.1:\d+\/v1/);
    assert.ok(!out.text().includes(OWN_KEY));
    // The model list checks the key; /api/me names the sign-in after its team (read only).
    assert.deepEqual(router.seen.map((r) => `${r.method} ${r.url}`), ['GET /v1/models', 'GET /api/me']);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai login: a hyr- key on the HostYourAI default fails non-interactively and stores nothing', async () => {
  const env = tempEnv();
  try {
    let called = false;
    const fetchImpl = async () => {
      called = true;
      return new Response('{}', { status: 401 });
    };
    await assert.rejects(
      login([], { env, out: sink(), ask: async () => OWN_KEY, interactive: false, fetchImpl }),
      /This is a key for your own router; run hyai login --router https:\/\/<your-router>/,
    );
    assert.equal(called, false, 'the key is never sent to hostyourai.com');
    assert.equal(resolveKey(env), null);
    assert.deepEqual(readFile(env), {});
  } finally {
    cleanup(env);
  }
});

test('hyai login: a hyr- key on the default asks for the address when interactive', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY });
  const env = tempEnv();
  try {
    const asked = [];
    const askAddress = async (q) => {
      asked.push(q);
      return router.root;
    };
    assert.equal(await login(['--key'], { env, out: sink(), ask: async () => OWN_KEY, askAddress, interactive: true }), 0);
    assert.equal(asked.length, 1);
    assert.equal(loadSettings(env).base_url, router.baseUrl);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai login: a hyai-rt- key on an own router stops before the key is sent', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY });
  const env = tempEnv();
  try {
    await assert.rejects(
      login(['-r', router.root], { env, out: sink(), ask: async () => FAKE_KEY }),
      (e) => /This is a HostYourAI key/.test(e.message) && /hyai login --router https:\/\/hostyourai\.com/.test(e.message),
    );
    assert.deepEqual(router.seen, [], 'no request reaches the other router');
    assert.equal(resolveKey(env), null);
    assert.equal(readFile(env).base_url, undefined, 'a refused login stores no address');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai login: a hyr- key with HostYourAI as the answer or in HYAI_BASE_URL stops before any request', async () => {
  const env = tempEnv();
  try {
    const seen = [];
    const fetchImpl = async (url, opts) => {
      seen.push({ url: String(url), authorization: opts && opts.headers && opts.headers.Authorization });
      return new Response('{}', { status: 401 });
    };
    await assert.rejects(
      login(['--key'], { env, out: sink(), ask: async () => OWN_KEY, askAddress: async () => 'https://hostyourai.com', interactive: true, fetchImpl }),
      /key for your own router/,
    );
    await assert.rejects(
      login(['--router', 'https://hostyourai.com'], { env, out: sink(), ask: async () => OWN_KEY, fetchImpl }),
      /key for your own router/,
    );
    const withEnv = { ...env, HYAI_BASE_URL: 'https://hostyourai.com/api/v1' };
    await assert.rejects(
      login(['--key'], { env: withEnv, out: sink(), ask: async () => OWN_KEY, interactive: true, fetchImpl }),
      /HYAI_BASE_URL/,
    );
    assert.deepEqual(seen, [], 'the key never left the machine');
    assert.equal(resolveKey(env), null);
  } finally {
    cleanup(env);
  }
});

test('hyai login --router https://hostyourai.com clears an own router address', async () => {
  const env = tempEnv();
  try {
    fs.mkdirSync(path.join(env.HOME, '.config', 'hyai'), { recursive: true });
    fs.writeFileSync(path.join(env.HOME, '.config', 'hyai', 'config.json'), JSON.stringify({ base_url: 'https://acme.route.hostyourai.com/v1' }));
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    };
    assert.equal(await login(['--router', 'https://hostyourai.com'], { env, out: sink(), ask: async () => FAKE_KEY, fetchImpl }), 0);
    assert.deepEqual(seen, ['https://hostyourai.com/api/v1/models']);
    assert.equal(readFile(env).base_url, undefined);
    assert.equal(loadSettings(env).base_url, 'https://hostyourai.com/api/v1');
  } finally {
    cleanup(env);
  }
});

test('hyai doctor: names an own router and passes with a hyr- key', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(OWN_KEY, env);
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const out = sink();
    assert.equal(await doctor([], { env, out, fetchImpl: localOnly }), 0, out.text());
    assert.match(out.text(), /pass {2}Router: your own router at http:\/\/127\.0\.0\.1:\d+\/v1, from HYAI_BASE_URL/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai doctor: a hyr- key against HostYourAI is a FAIL with the fix, and the key is not sent', async () => {
  const env = tempEnv();
  try {
    storeKey(OWN_KEY, env);
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const out = sink();
    const seen = [];
    const fetchImpl = async (url, opts) => {
      seen.push({ url: String(url), authorization: (opts && opts.headers && opts.headers.Authorization) || null });
      return new Response('{}', { status: 404 });
    };
    assert.equal(await doctor([], { env, out, fetchImpl }), 1);
    assert.match(out.text(), /pass {2}Router: HostYourAI at https:\/\/hostyourai\.com\/api\/v1/);
    assert.match(out.text(), /FAIL {2}This is a key for your own router/);
    assert.match(out.text(), /hyai login --router https:\/\/<your-router>/);
    assert.match(out.text(), /skip {2}Router check skipped/);
    assert.deepEqual(seen.filter((r) => r.authorization), [], 'no request carries the key');
    assert.ok(!seen.some((r) => r.url.endsWith('/models')));
  } finally {
    cleanup(env);
  }
});

test('hyai doctor: a hyai-rt- key against an own router does not reach that router', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: FAKE_KEY });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const out = sink();
    assert.equal(await doctor([], { env, out, fetchImpl: localOnly }), 1);
    assert.match(out.text(), /FAIL {2}This is a HostYourAI key/);
    assert.match(out.text(), /HYAI_BASE_URL in your shell wins/);
    assert.deepEqual(router.seen, []);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai doctor: a router that cannot serve the key is a FAIL with the reason', async () => {
  const rows = [{ id: 'hyai/auto', available: false, router: { id: 'rtr_1', name: 'Acme' } }];
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY, rows });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(OWN_KEY, env);
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const out = sink();
    assert.equal(await doctor([], { env, out, fetchImpl: localOnly }), 1, out.text());
    assert.match(out.text(), /FAIL {2}Router Acme cannot answer for this key right now/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('keyPageUrl: the page where a key for this router is made', () => {
  assert.equal(keyPageUrl('https://hostyourai.com/api/v1'), 'https://hostyourai.com/app/api-keys');
  assert.equal(keyPageUrl('https://staging.hostyourai.com/api/v1'), 'https://staging.hostyourai.com/app/api-keys');
  assert.equal(keyPageUrl('https://acme.route.hostyourai.com/v1'), 'https://acme.route.hostyourai.com/ui#/account');
  assert.equal(keyPageUrl('https://gw.example/route/v1/'), 'https://gw.example/route/ui#/account');
  assert.equal(keyPageUrl('https://gw.example/route/api/v1'), 'https://gw.example/route/app/api-keys');
  assert.equal(keyPageUrl('not a url'), 'https://hostyourai.com/app/api-keys');
});

test('hyai login --router: names the My account page of that router, not hostyourai.com', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY });
  const env = tempEnv();
  try {
    const out = sink();
    assert.equal(await login(['--router', router.root], { env, out, ask: async () => OWN_KEY }), 0);
    assert.ok(out.text().includes(`${router.root}/ui#/account`), out.text());
    assert.ok(!out.text().includes('hostyourai.com/app/api-keys'), out.text());
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai login: with a router of your own already stored, names that router\'s My account page', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY });
  const env = tempEnv();
  try {
    writeFile({ base_url: router.baseUrl }, env);
    const out = sink();
    assert.equal(await login([], { env, out, ask: async () => OWN_KEY }), 0);
    assert.ok(out.text().includes(`${router.root}/ui#/account`), out.text());
    assert.ok(!out.text().includes('hostyourai.com/app/api-keys'), out.text());
    assert.match(out.text(), /hyai login --router https:\/\/hostyourai\.com/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai login: on the HostYourAI default it says where the key of an own router is made', async () => {
  const env = tempEnv();
  try {
    const out = sink();
    const fetchImpl = async () => new Response('{}', { status: 401 });
    await assert.rejects(login([], { env, out, ask: async () => FAKE_KEY, fetchImpl }), /did not accept this key/);
    assert.ok(out.text().includes('https://hostyourai.com/app/api-keys'), out.text());
    assert.ok(out.text().includes('https://<your-router>/ui#/account'), out.text());
  } finally {
    cleanup(env);
  }
});

test('a rejected key on a router of your own points at that router\'s My account page', async () => {
  const base = 'https://acme.route.hostyourai.com/v1';
  assert.match(rejectedKeyMessage(OWN_KEY, base), /https:\/\/acme\.route\.hostyourai\.com\/ui#\/account/);
  const fetchImpl = async () => new Response('{}', { status: 401 });
  await assert.rejects(
    fetchModels(base, OWN_KEY, { fetchImpl }),
    (e) => e.kind === 'unauthorized' && e.message.includes('https://acme.route.hostyourai.com/ui#/account'),
  );
});

// ---------------------------------------------------------------- hyai login in the browser, sign-ins

// Placeholders, never real keys.
const KEY_A = 'hyr-PLACEHOLDER_TEAM_A';
const KEY_B = 'hyr-PLACEHOLDER_TEAM_B';
const KEY_OTHER = 'hyr-PLACEHOLDER_OTHER_ROUTER';

/**
 * A router with the device grant. `polls` is what /api/device/token answers, one per poll
 * (the last one repeats): an RFC error code, or { key, team } for success. `device: false`
 * plays an older router without the endpoint.
 */
async function deviceRouter({ polls = [{ key: KEY_B, team: 'Team B' }], device = true, keys = { [KEY_A]: 'Team A', [KEY_B]: 'Team B' } } = {}) {
  const seen = [];
  let poll = 0;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, url: req.url, body, authorization: req.headers.authorization || null });
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    const auth = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (req.url === '/api/device/code' && req.method === 'POST' && device) {
      return send(200, { device_code: 'hyd-PLACEHOLDER', user_code: 'BCDF-GHJK', verification_uri: 'https://elsewhere.example/ui#/device', verification_uri_complete: 'https://elsewhere.example/ui#/device?code=BCDF-GHJK', expires_in: 600, interval: 5 });
    }
    if (req.url === '/api/device/token' && req.method === 'POST' && device) {
      const step = polls[Math.min(poll, polls.length - 1)];
      poll += 1;
      if (typeof step === 'string') return send(400, { error: { code: step, message: `mock ${step}` } });
      return send(200, { key: step.key, key_name: 'hyai on test-host', team: step.team, user: 'Mira' });
    }
    if (req.url === '/v1/models' && keys[auth]) return send(200, { object: 'list', data: fixtureRows() });
    if (req.url === '/api/me' && keys[auth]) {
      return send(200, { user: { name: 'Mira' }, teams: [{ name: keys[auth], role: 'member' }], keys: [{ name: 'hyai on test-host', prefix: auth.slice(0, 10), access: { team: keys[auth] } }] });
    }
    if (req.url.startsWith('/v1/') || req.url === '/api/me') return send(401, { error: { message: 'Invalid API key' } });
    return send(404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { root: `http://127.0.0.1:${port}`, baseUrl: `http://127.0.0.1:${port}/v1`, host: `127.0.0.1:${port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

function browserDeps(extra = {}) {
  const opened = [];
  const waits = [];
  return {
    opened,
    waits,
    deps: { interactive: true, openUrl: (url) => { opened.push(url); return true; }, sleep: async (ms) => { waits.push(ms); }, hostname: 'test-host', ask: async () => { throw new Error('no paste expected'); }, ...extra },
  };
}

test('device urls follow the router address, its path prefix included', () => {
  assert.equal(deviceUrl('https://acme.route.hostyourai.com/v1', 'BCDF-GHJK'), 'https://acme.route.hostyourai.com/ui#/device?code=BCDF-GHJK');
  assert.equal(deviceUrl('https://gw.example/route/v1', 'BCDF-GHJK'), 'https://gw.example/route/ui#/device?code=BCDF-GHJK');
  assert.equal(deviceApiUrl('https://gw.example/route/v1'), 'https://gw.example/route/api/device');
  assert.equal(deviceApiUrl('https://hostyourai.com/api/v1'), 'https://hostyourai.com/api/device');
});

test('hyai login on a terminal: approve in the browser, the key arrives and is stored, never printed', async () => {
  const router = await deviceRouter({ polls: ['authorization_pending', 'slow_down', { key: KEY_B, team: 'Team B' }] });
  const env = tempEnv();
  try {
    const out = sink();
    const { opened, waits, deps } = browserDeps();
    assert.equal(await login(['--router', router.root], { env, out, ...deps }), 0);
    assert.deepEqual(resolveKey(env), { key: KEY_B, source: 'file' });
    assert.equal(loadSettings(env).base_url, router.baseUrl);
    // The page on the router we asked, never the address the answer names.
    assert.deepEqual(opened, [`${router.root}/ui#/device?code=BCDF-GHJK`]);
    assert.match(out.text(), /BCDF-GHJK/);
    assert.match(out.text(), /Team B/);
    assert.ok(!out.text().includes(KEY_B), 'the key is never printed');
    // slow_down adds five seconds to every wait after it.
    assert.deepEqual(waits, [5000, 5000, 10000]);
    const ask = JSON.parse(router.seen.find((r) => r.url === '/api/device/code').body);
    assert.equal(ask.client_name, 'hyai on test-host');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('denied or expired in the browser: a clear message and nothing stored', async () => {
  for (const [step, message] of [['access_denied', /denied in the browser/i], ['expired_token', /expired/i]]) {
    const router = await deviceRouter({ polls: [step] });
    const env = tempEnv();
    try {
      await assert.rejects(login(['--router', router.root], { env, out: sink(), ...browserDeps().deps }), message);
      assert.equal(resolveKey(env), null);
    } finally {
      cleanup(env);
      await router.close();
    }
  }
});

test('a router without browser sign-in says so and asks for the key instead; --key skips the browser', async () => {
  const router = await deviceRouter({ device: false });
  const env = tempEnv();
  try {
    const out = sink();
    const { deps } = browserDeps({ ask: async () => KEY_A });
    assert.equal(await login(['--router', router.root], { env, out, ...deps }), 0);
    assert.match(out.text(), /no browser sign-in/);
    assert.equal(resolveKey(env).key, KEY_A);

    const withDevice = await deviceRouter();
    try {
      const { deps: d2, opened } = browserDeps({ ask: async () => KEY_A });
      assert.equal(await login(['--router', withDevice.root, '--key'], { env, out: sink(), ...d2 }), 0);
      assert.deepEqual(opened, []);
      assert.ok(!withDevice.seen.some((r) => r.url.startsWith('/api/device')), 'no device request with --key');
    } finally {
      await withDevice.close();
    }
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('profiles: a second router or team is added, whoami lists them, --use switches key and router together', async () => {
  const one = await deviceRouter({ polls: [{ key: KEY_B, team: 'Team B' }] });
  const two = await deviceRouter({ polls: [{ key: KEY_OTHER, team: 'Ops' }], keys: { [KEY_OTHER]: 'Ops' } });
  const env = tempEnv();
  try {
    assert.equal(await login(['--router', one.root], { env, out: sink(), ...browserDeps().deps }), 0);
    // A paste of another team's key on the same router is a profile of its own.
    assert.equal(await login(['--router', one.root, '--key'], { env, out: sink(), ...browserDeps({ ask: async () => KEY_A }).deps }), 0);
    assert.equal(await login(['--router', two.root], { env, out: sink(), ...browserDeps().deps }), 0);
    assert.equal(resolveKey(env).key, KEY_OTHER);
    assert.equal(loadSettings(env).base_url, two.baseUrl);

    const out = sink();
    assert.equal(await whoami([], { env, out }), 0);
    const text = out.text();
    assert.match(text, new RegExp(`profile = ${two.host}/Ops`));
    // Numbered in the order they were signed in to.
    assert.match(text, new RegExp(`1\\. ${one.host}/Team B`));
    assert.match(text, new RegExp(`2\\. ${one.host}/Team A`));
    assert.match(text, /hyai login --use/);
    for (const k of [KEY_A, KEY_B, KEY_OTHER]) assert.ok(!text.includes(k));

    // By number, then by name: the key and the router address always move together.
    assert.equal(await login(['--use', '1'], { env, out: sink() }), 0);
    assert.equal(resolveKey(env).key, KEY_B);
    assert.equal(loadSettings(env).base_url, one.baseUrl);
    assert.equal(await login(['--use', `${two.host}/Ops`], { env, out: sink() }), 0);
    assert.equal(resolveKey(env).key, KEY_OTHER);
    assert.equal(loadSettings(env).base_url, two.baseUrl);
    await assert.rejects(login(['--use', 'nope'], { env, out: sink() }), /No sign-in named "nope"/);

    // Parked keys live in a 0600 file next to the settings, never in config.json.
    const dir = path.join(env.HOME, '.config', 'hyai');
    assert.equal(fs.statSync(path.join(dir, 'profiles.json')).mode & 0o777, 0o600);
    const config = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
    for (const k of [KEY_A, KEY_B]) assert.ok(!config.includes(k));

    // Logout signs out of the active profile only.
    const bye = sink();
    assert.equal(await logout([], { env, out: bye }), 0);
    assert.equal(resolveKey(env), null);
    assert.match(bye.text(), /hyai login --use/);
    assert.equal(await login(['--use', `${one.host}/Team B`], { env, out: sink() }), 0);
    assert.equal(resolveKey(env).key, KEY_B);
  } finally {
    cleanup(env);
    await one.close();
    await two.close();
  }
});

test('an install from before profiles keeps its key: it is parked under its router on the next sign-in', async () => {
  const old = await deviceRouter({ keys: { [KEY_A]: 'Team A' } });
  const fresh = await deviceRouter({ polls: [{ key: KEY_OTHER, team: 'Ops' }], keys: { [KEY_OTHER]: 'Ops' } });
  const env = tempEnv();
  try {
    const dir = path.join(env.HOME, '.config', 'hyai');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ base_url: old.baseUrl, api_key: KEY_A }));
    assert.equal(await login(['--router', fresh.root], { env, out: sink(), ...browserDeps().deps }), 0);
    assert.equal(await login(['--use', old.host], { env, out: sink() }), 0);
    assert.equal(resolveKey(env).key, KEY_A);
    assert.equal(loadSettings(env).base_url, old.baseUrl);
  } finally {
    cleanup(env);
    await old.close();
    await fresh.close();
  }
});

test('HYAI_API_KEY in the shell is never parked or stored as a profile', async () => {
  const one = await deviceRouter({ keys: { [KEY_A]: 'Team A' } });
  const two = await deviceRouter({ polls: [{ key: KEY_OTHER, team: 'Ops' }], keys: { [KEY_OTHER]: 'Ops' } });
  const env = tempEnv();
  try {
    assert.equal(await login(['--router', one.root, '--key'], { env, out: sink(), ...browserDeps({ ask: async () => KEY_A }).deps }), 0);
    const shell = { ...env, HYAI_API_KEY: 'hyr-PLACEHOLDER_FROM_SHELL' };
    assert.equal(await login(['--router', two.root], { env: shell, out: sink(), ...browserDeps().deps }), 0);
    const files = fs.readdirSync(path.join(env.HOME, '.config', 'hyai')).map((f) => fs.readFileSync(path.join(env.HOME, '.config', 'hyai', f), 'utf8')).join('\n');
    assert.ok(!files.includes('FROM_SHELL'));
    assert.equal(await login(['--use', `${one.host}/Team A`], { env, out: sink() }), 0);
    assert.equal(resolveKey(env).key, KEY_A);
  } finally {
    cleanup(env);
    await one.close();
    await two.close();
  }
});

test('review: a sign-in always writes its own router address, also when HYAI_BASE_URL chose it', async () => {
  const a = await deviceRouter({ keys: { [KEY_A]: 'Team A' } });
  const b = await deviceRouter({ polls: [{ key: KEY_OTHER, team: 'Ops' }], keys: { [KEY_OTHER]: 'Ops' } });
  const env = tempEnv();
  try {
    assert.equal(await login(['--router', a.root, '--key'], { env, out: sink(), ...browserDeps({ ask: async () => KEY_A }).deps }), 0);
    // This shell points at B; the next shell will not. B's key must never sit next to A's address.
    assert.equal(await login([], { env: { ...env, HYAI_BASE_URL: b.baseUrl }, out: sink(), ...browserDeps().deps }), 0);
    assert.equal(resolveKey(env).key, KEY_OTHER);
    assert.equal(loadSettings(env).base_url, b.baseUrl);
  } finally {
    cleanup(env);
    await a.close();
    await b.close();
  }
});

test('review: a value after --key is refused without being echoed', () => {
  assert.throws(() => parseLoginArgs(['--key', 'hyr-PLACEHOLDER_PASTED']), (e) => !String(e.message).includes('PLACEHOLDER_PASTED') && /--key takes no value/.test(e.message));
});

test('review: device requests never follow a redirect, and a dropped network never polls faster than slow_down asked', async () => {
  const seen = [];
  let n = 0;
  const steps = ['slow_down', 'slow_down', 'slow_down', 'slow_down', 'slow_down', 'slow_down', 'slow_down', 'slow_down', 'slow_down', 'slow_down', 'slow_down', 'slow_down', 'throw', 'access_denied'];
  const fetchImpl = async (url, opts) => {
    seen.push(opts.redirect);
    if (String(url).endsWith('/code')) return new Response(JSON.stringify({ device_code: 'hyd-PLACEHOLDER', user_code: 'BCDF-GHJK', expires_in: 3600, interval: 5 }), { status: 200 });
    const step = steps[n++];
    if (step === 'throw') throw new Error('network down');
    return new Response(JSON.stringify({ error: { code: step } }), { status: 400 });
  };
  const waits = [];
  const { browserLogin } = await import('../src/device-login.js');
  await assert.rejects(browserLogin('http://127.0.0.1:9/v1', { out: sink(), fetchImpl, openUrl: () => false, sleep: async (ms) => { waits.push(ms); }, hostname: 'h' }), /denied/);
  assert.ok(seen.every((r) => r === 'error'), 'redirect: error on every device request');
  const before = waits[waits.length - 2];
  const after = waits[waits.length - 1];
  assert.ok(before > 60000 && after >= before, `waits ${before} then ${after}`);
});

test('review: the team lookup at login keeps the router path prefix', async () => {
  const { fetchAccount } = await import('../src/account.js');
  const urls = [];
  await fetchAccount('https://gw.example/route/v1', 'hyr-PLACEHOLDER', { fetchImpl: async (url) => { urls.push(String(url)); return new Response('{}', { status: 404 }); } });
  assert.deepEqual(urls, ['https://gw.example/route/api/me']);
});
