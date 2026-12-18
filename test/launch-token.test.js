import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { run } from '../src/commands/code.js';
import { fetchLaunchToken } from '../src/router.js';
import * as claude from '../src/adapters/claude.js';
import { cleanup, sink, tempEnv } from './helpers.js';

// 14 Nov 2026: Claude Code sends every ANTHROPIC_CUSTOM_HEADERS line on its own startup call
// GET https://api.anthropic.com/api/claude_cli/bootstrap as well, which never passes the router
// (measured on Claude Code 2.1.325 with a capture proxy). So on the own login the header carries a
// launch token from the router, never the router key.

const TEAM_ROUTER = 'https://acme.route.hostyourai.com/v1';
const ROUTE_KEY = 'hyr-test-not-a-real-key-0000000000';
const TOKEN = 'hyt-sealed-by-the-router-AAAA';

function fakeAgent(env) {
  const bin = path.join(env.HOME, 'bin', 'claude');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
  // Signed in to Claude Code, as Claude Code leaves it: the own login is there.
  fs.writeFileSync(path.join(env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'someone@example.com' } }));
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

/** A team router that allows the own subscription and answers /route/launch as `launch` says. */
function router(launch) {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url: String(url), init });
    if (String(url).endsWith('/route/launch')) return launch(init);
    if (String(url).endsWith('/api/me')) return { ok: true, status: 200, json: async () => ({ keys: [{ access: { router: null, seat: 'open', codex_seat: 'open' } }] }) };
    return { ok: true, status: 200, json: async () => ({ data: [] }) };
  };
  return { seen, fetchImpl };
}

test('Claude Code on the own login carries a launch token, never the router key', async () => {
  const env = tempEnv({ HYAI_API_KEY: ROUTE_KEY, HYAI_BASE_URL: TEAM_ROUTER, HYAI_ORG: 'acme', ANTHROPIC_CUSTOM_HEADERS: 'x-trace: 1' });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { seen, fetchImpl } = router(async () => ({ ok: true, status: 200, json: async () => ({ token: TOKEN, expires_ms: 1 }) }));
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['claude'], { env, err, spawnImpl, fetchImpl }), 0);
    const e = calls[0].options.env;
    assert.equal(e.ANTHROPIC_CUSTOM_HEADERS, `x-trace: 1\nx-hyai-key: ${TOKEN}`, 'the token only, the launch facts are sealed in it');
    assert.equal(e.OTEL_EXPORTER_OTLP_HEADERS, `Authorization=Bearer ${TOKEN}`);
    for (const [name, value] of Object.entries(e)) {
      if (name !== 'HYAI_API_KEY') assert.ok(!String(value).includes(ROUTE_KEY), `${name} holds the router key`);
    }
    // The router key asked for the token, with the launch id and organisation in the body.
    const ask = seen.find((s) => s.url === `${TEAM_ROUTER}/route/launch`);
    assert.equal(ask.init.method, 'POST');
    assert.equal(ask.init.headers.Authorization, `Bearer ${ROUTE_KEY}`);
    const body = JSON.parse(ask.init.body);
    assert.match(body.launch, /^[0-9a-f-]{36}$/);
    assert.equal(body.org, 'acme');
    assert.ok(!/launch token/.test(err.text()), 'nothing to say when it worked');
  } finally {
    cleanup(env);
  }
});

test('an older router without launch tokens: the session still starts on the key, and hyai says why once', async () => {
  const env = tempEnv({ HYAI_API_KEY: ROUTE_KEY, HYAI_BASE_URL: TEAM_ROUTER });
  try {
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const { fetchImpl } = router(async () => ({ ok: false, status: 404, json: async () => ({}) }));
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    assert.equal(await run(['claude'], { env, err, spawnImpl, fetchImpl }), 0);
    assert.match(calls[0].options.env.ANTHROPIC_CUSTOM_HEADERS, new RegExp(`^x-hyai-key: ${ROUTE_KEY}\\nx-hyai-launch: `));
    assert.equal(err.text().split('\n').filter((l) => /older than 14 Nov 2026 and has no launch tokens/.test(l)).length, 1);
    assert.doesNotMatch(err.text(), /[–—]/, 'no dashes in copy');
  } finally {
    cleanup(env);
  }
});

// e2e 29 Nov 2026: hyai run claude inside another hyai Claude Code session inherited the outer
// x-hyai-key launch token and sent it to the new router (401 Unknown launch token).
test('x-hyai header lines from an outer hyai session are dropped; the user\'s own lines stay', () => {
  const inherited = { ANTHROPIC_CUSTOM_HEADERS: 'x-trace: 1\nx-hyai-key: hyt-OUTER-madeup\nX-HYAI-Launch: outer-launch\nx-hyai-org: outer' };
  const seat = claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: TEAM_ROUTER, key: ROUTE_KEY, launchToken: TOKEN, env: inherited, cwd: '/' });
  assert.equal(seat.env.ANTHROPIC_CUSTOM_HEADERS, `x-trace: 1\nx-hyai-key: ${TOKEN}`);
  const config = { baseUrl: TEAM_ROUTER, model: 'm', smallModel: 's', picker: [] };
  const quiet = claude.prepareLaunch({ bin: '/bin/claude', config, key: ROUTE_KEY, env: inherited, cacheDir: null });
  assert.equal(quiet.env.ANTHROPIC_CUSTOM_HEADERS, 'x-trace: 1', 'no telemetry: nothing of ours, and nothing of the outer session');
  const onlyOuter = claude.prepareLaunch({ bin: '/bin/claude', config, key: ROUTE_KEY, env: { ANTHROPIC_CUSTOM_HEADERS: 'x-hyai-key: hyt-OUTER-madeup' }, cacheDir: null });
  assert.equal(onlyOuter.env.ANTHROPIC_CUSTOM_HEADERS, undefined);
});

test('fetchLaunchToken never throws and only takes a launch token', async () => {
  const ok = await fetchLaunchToken(TEAM_ROUTER, ROUTE_KEY, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ token: TOKEN }) }) });
  // 14 Nov 2026: the answer also says whether the router transcribes voice (null on older routers).
  assert.deepEqual(ok, { token: TOKEN, voice: null });
  const voice = await fetchLaunchToken(TEAM_ROUTER, ROUTE_KEY, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ token: TOKEN, voice: '/v1/voice/stream' }) }) });
  assert.deepEqual(voice, { token: TOKEN, voice: '/v1/voice/stream' });
  const odd = await fetchLaunchToken(TEAM_ROUTER, ROUTE_KEY, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ token: TOKEN, voice: 'https://elsewhere.example/v' }) }) });
  assert.equal(odd.voice, null, 'only a path on the router itself');
  assert.equal(await fetchLaunchToken(TEAM_ROUTER, ROUTE_KEY, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ token: ROUTE_KEY }) }) }), null, 'a key is never taken as a token');
  assert.equal(await fetchLaunchToken(TEAM_ROUTER, ROUTE_KEY, { fetchImpl: async () => { throw new Error('offline'); } }), null);
  assert.equal(await fetchLaunchToken(TEAM_ROUTER, ROUTE_KEY, { fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }) }), null);
  assert.deepEqual(await fetchLaunchToken(TEAM_ROUTER, ROUTE_KEY, { fetchImpl: async () => ({ ok: false, status: 405, json: async () => ({}) }) }), { missing: true });
});

test('a launch answer can only name a voice path on the router itself, and a plain token', async () => {
  const answer = (body) => async () => ({ ok: true, status: 200, json: async () => body });
  // "//host/..." starts with a slash but resolves to another host: the bridge would send the
  // launch token there.
  assert.equal((await fetchLaunchToken(TEAM_ROUTER, ROUTE_KEY, { fetchImpl: answer({ token: TOKEN, voice: '//evil.example/v1/voice/stream' }) })).voice, null);
  assert.equal((await fetchLaunchToken(TEAM_ROUTER, ROUTE_KEY, { fetchImpl: answer({ token: TOKEN, voice: '/\\evil.example/x' }) })).voice, null);
  assert.equal((await fetchLaunchToken(TEAM_ROUTER, ROUTE_KEY, { fetchImpl: answer({ token: TOKEN, voice: '/v1/voice/stream' }) })).voice, '/v1/voice/stream');
  // A token travels in a header line (x-hyai-key, ANTHROPIC_CUSTOM_HEADERS): no line breaks or spaces.
  assert.equal(await fetchLaunchToken(TEAM_ROUTER, ROUTE_KEY, { fetchImpl: answer({ token: `${TOKEN}\nx-evil: 1` }) }), null);
  assert.equal(await fetchLaunchToken(TEAM_ROUTER, ROUTE_KEY, { fetchImpl: answer({ token: 'hyt-a b' }) }), null);
});
