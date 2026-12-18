import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { laneFor, limitReached, ownLane, startLaneRelay } from '../src/lane-relay.js';
import * as claude from '../src/adapters/claude.js';
import { FAKE_KEY } from './helpers.js';

// Your own Claude and your Blast seat in one session (16 Dec 2026): both in /model, and
// the seat's fast lane when the Claude login's limit is reached.
// Claude Code runs on the person's own Claude login; a relay on 127.0.0.1 sends a request for a
// seat model to HostYourAI with the seat key, and everything else to Anthropic as it came. The
// router key never goes to Anthropic, the Claude login never comes to us. When Anthropic says the
// subscription's limit is reached, the request goes on on the seat's fast lane until it resets.

const SEAT = 'deepseek-ai/DeepSeek-V4.1-Flash';
const OWN_TOKEN = 'own-claude-login-placeholder';

/** A fake upstream that records what it gets; `answer(req)` may return { status, headers, body }. */
async function upstream(answer = () => null) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const a = answer({ url: req.url, body }) || { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' };
      res.writeHead(a.status, a.headers || {});
      res.end(a.body || '');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { seen, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}

test('which lane a request takes: a seat model goes to the seat, anything else to the own login', () => {
  assert.equal(laneFor(SEAT, [SEAT]), 'seat');
  assert.equal(laneFor('DeepSeek-AI/deepseek-v4.1-flash', [SEAT]), 'seat');
  assert.equal(laneFor('claude-opus-5-5', [SEAT]), 'own');
  assert.equal(laneFor('opus', [SEAT]), 'own');
  assert.equal(laneFor(undefined, [SEAT]), 'own');
});

test('the subscription\'s limit is a 429 that says so; an ordinary 429 is not', () => {
  const now = Date.parse('2026-12-16T15:00:00Z');
  const reset = Math.floor(Date.parse('2026-12-16T18:00:00Z') / 1000);
  assert.deepEqual(limitReached(429, { 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-reset': String(reset) }, now), { reached: true, until: reset * 1000 });
  // No reset said: an hour, then the own login is tried again.
  assert.deepEqual(limitReached(429, { 'anthropic-ratelimit-unified-status': 'rejected' }, now), { reached: true, until: now + 3600_000 });
  assert.deepEqual(limitReached(429, {}, now), { reached: false, until: null });
  assert.deepEqual(limitReached(200, { 'anthropic-ratelimit-unified-status': 'allowed' }, now), { reached: false, until: null });
});

test('the both-lanes launch is for Claude Code on HostYourAI with a seat and a Claude login of its own, and only on opt-in', () => {
  // A seat session sends every request to our router (18 Dec 2026): the own login joins only
  // when the person asks for it with BLAST_OWN_LOGIN=1, never because a login is on the machine.
  const base = { agent: 'claude', kind: 'hostyourai', session: 'S-1', payAsYouGo: false, signedIn: true, env: { BLAST_OWN_LOGIN: '1' } };
  assert.equal(ownLane(base), true);
  assert.equal(ownLane({ ...base, env: {} }), false, 'a login on the machine is no opt-in');
  for (const value of ['0', 'yes', 'true', '']) assert.equal(ownLane({ ...base, env: { BLAST_OWN_LOGIN: value } }), false, value);
  assert.equal(ownLane({ ...base, signedIn: null }), false, 'only a login hyai can see');
  assert.equal(ownLane({ ...base, signedIn: false }), false);
  assert.equal(ownLane({ ...base, session: null }), false, 'no seat');
  assert.equal(ownLane({ ...base, kind: 'own' }), false, 'a team router has its own route for this');
  assert.equal(ownLane({ ...base, agent: 'opencode' }), false);
  assert.equal(ownLane({ ...base, payAsYouGo: true }), false);
});

test('the relay: a seat model goes to HostYourAI with the seat key, a Claude model to Anthropic with the own login, never crossed', async () => {
  const anthropic = await upstream();
  const router = await upstream();
  const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-lane-')), 'lane.json');
  const relay = await startLaneRelay({ ownBase: anthropic.base, seatBase: `${router.base}/api`, key: FAKE_KEY, seatModels: [SEAT], fallback: SEAT, headers: { 'x-blast-session': 'S-1' }, token: 'relay-token', stateFile: state, ownerOf: async () => process.getuid() });
  try {
    assert.match(relay.base, /^http:\/\/127\.0\.0\.1:\d+$/);
    const refused = await fetch(`${relay.base}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${OWN_TOKEN}` }, body: '{}' });
    assert.equal(refused.status, 401);
    assert.equal(anthropic.seen.length + router.seen.length, 0, 'nothing leaves without the session\'s relay header');

    const send = (model, extra = {}) => fetch(`${relay.base}/v1/messages?beta=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${OWN_TOKEN}`, 'x-hyai-relay': 'relay-token', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20', cookie: 'a=b', ...extra },
      body: JSON.stringify({ model, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }),
    });

    assert.equal((await send('claude-opus-5-5')).status, 200);
    const own = anthropic.seen[0];
    assert.equal(own.url, '/v1/messages?beta=true');
    assert.equal(own.headers.authorization, `Bearer ${OWN_TOKEN}`, 'the own login goes to Anthropic as it came');
    assert.equal(own.headers['x-hyai-relay'], undefined);
    assert.equal(own.headers['x-blast-session'], undefined);
    assert.ok(!JSON.stringify(own.headers).includes(FAKE_KEY), 'the router key never goes to Anthropic');
    // Every outbound call carries a trace (second read of 18 Dec 2026): the own lane too, a new one
    // when Claude Code sent none; one it sent goes on as it came.
    assert.match(own.headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    assert.equal(router.seen.length, 0);

    assert.equal((await send(SEAT)).status, 200);
    const seat = router.seen[0];
    assert.equal(seat.url, '/api/v1/messages?beta=true');
    assert.equal(seat.headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.equal(seat.headers['x-blast-session'], 'S-1', 'the request says it is on the seat');
    assert.equal(seat.headers['anthropic-version'], '2023-06-01');
    assert.equal(seat.headers.cookie, undefined);
    assert.ok(!JSON.stringify(seat.headers).includes(OWN_TOKEN), 'the Claude login never comes to HostYourAI');
    assert.equal(JSON.parse(seat.body).model, SEAT);
    assert.match(seat.headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/, 'a seat request carries a trace, like every call to our services');
    assert.equal(anthropic.seen.length, 1);
    const given = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    assert.equal((await send(SEAT, { traceparent: given })).status, 200);
    assert.equal(router.seen[1].headers.traceparent, given, 'one the agent sent goes on as it came');
    assert.equal((await send('claude-opus-5-5', { traceparent: given })).status, 200);
    assert.equal(anthropic.seen[1].headers.traceparent, given);

    const odd = await fetch(`${relay.base}//evil.example/v1/messages`, { method: 'POST', headers: { 'x-hyai-relay': 'relay-token' }, body: '{}' });
    assert.equal(odd.status, 404);
    assert.equal(anthropic.seen.length + router.seen.length, 4);
  } finally {
    await relay.close();
    await anthropic.close();
    await router.close();
  }
});

test('the relay: when the subscription\'s limit is reached the request goes on on the seat\'s fast lane until it resets', async () => {
  const reset = Math.floor(Date.now() / 1000) + 3 * 3600;
  let limited = true;
  const anthropic = await upstream(() => (limited
    ? { status: 429, headers: { 'content-type': 'application/json', 'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-reset': String(reset) }, body: '{"type":"error","error":{"type":"rate_limit_error"}}' }
    : null));
  const router = await upstream(() => ({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: 'data: seat\n\n' }));
  const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-lane-')), 'lane.json');
  const relay = await startLaneRelay({ ownBase: anthropic.base, seatBase: `${router.base}/api`, key: FAKE_KEY, seatModels: [SEAT], fallback: SEAT, headers: {}, token: 't', stateFile: state, ownerOf: async () => process.getuid() });
  const send = () => fetch(`${relay.base}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${OWN_TOKEN}`, 'x-hyai-relay': 't' }, body: JSON.stringify({ model: 'claude-opus-5-5', stream: true, messages: [] }) });
  try {
    const first = await send();
    assert.equal(first.status, 200);
    assert.equal(await first.text(), 'data: seat\n\n', 'the answer is the seat\'s');
    assert.equal(anthropic.seen.length, 1);
    assert.equal(router.seen.length, 1);
    assert.equal(JSON.parse(router.seen[0].body).model, SEAT, 'on the seat\'s own model');
    assert.equal(router.seen[0].headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.deepEqual(relay.state(), { lane: 'seat', until: reset * 1000, model: SEAT });
    assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), { lane: 'seat', until: reset * 1000, model: SEAT }, 'the status line reads it');

    // Until the reset the own login is not asked again.
    limited = false;
    assert.equal((await send()).status, 200);
    assert.equal(anthropic.seen.length, 1);
    assert.equal(router.seen.length, 2);
  } finally {
    await relay.close();
    await anthropic.close();
    await router.close();
  }
});

test('an ordinary 429 from Anthropic comes back as it is: Claude Code retries it itself', async () => {
  const anthropic = await upstream(() => ({ status: 429, headers: { 'retry-after': '3' }, body: 'slow down' }));
  const router = await upstream();
  const relay = await startLaneRelay({ ownBase: anthropic.base, seatBase: `${router.base}/api`, key: FAKE_KEY, seatModels: [SEAT], fallback: SEAT, headers: {}, token: 't', ownerOf: async () => process.getuid() });
  try {
    const res = await fetch(`${relay.base}/v1/messages`, { method: 'POST', headers: { 'x-hyai-relay': 't', 'content-type': 'application/json' }, body: '{"model":"claude-haiku-5-5"}' });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '3');
    assert.equal(router.seen.length, 0);
    assert.deepEqual(relay.state(), { lane: 'own', until: null, model: SEAT });
  } finally {
    await relay.close();
    await anthropic.close();
    await router.close();
  }
});

test('Claude Code on both lanes: its own login, the relay as its address, the seat\'s models added to /model, no router key', () => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-lane-cc-'));
  try {
    const launch = claude.prepareLaneLaunch({
      bin: '/bin/claude',
      relay: { base: 'http://127.0.0.1:5555', token: 'relay-token', stateFile: path.join(cache, 'lane.json') },
      picker: [{ model: SEAT, label: 'DeepSeek V4.1 Flash', description: 'your Blast seat' }],
      seatModel: SEAT,
      context: 262_144,
      args: ['--resume', 'x'],
      env: { HOME: cache, HYAI_API_KEY: FAKE_KEY, ANTHROPIC_AUTH_TOKEN: FAKE_KEY, ANTHROPIC_API_KEY: 'own-anthropic-key-placeholder', ANTHROPIC_MODEL: 'mistralai/Other', ANTHROPIC_CUSTOM_HEADERS: 'x-mine: kept\nx-hyai-key: old' },
      cacheDir: cache,
    });
    assert.equal(launch.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:5555');
    assert.equal(launch.env.ANTHROPIC_AUTH_TOKEN, undefined, 'a router key in the shell is left out');
    assert.equal(launch.env.ANTHROPIC_API_KEY, 'own-anthropic-key-placeholder', 'the person\'s own Anthropic key stays');
    assert.equal(launch.env.ANTHROPIC_MODEL, undefined, 'a model the own login does not have is left out');
    assert.equal(launch.env.ANTHROPIC_CUSTOM_HEADERS, 'x-mine: kept\nx-hyai-relay: relay-token');
    assert.equal(launch.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined, 'the own login is Claude Code as usual');
    // The seat's real window: Claude Code applies it to an id it does not know only, so Claude's
    // own models keep theirs (code.claude.com/docs/en/model-config, checked 16 Dec 2026).
    assert.equal(launch.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '262144');
    assert.equal(launch.env.CLAUDE_CODE_DISABLE_1M_CONTEXT, undefined, 'that would cut a Claude model with a 1M window');
    const settings = JSON.parse(fs.readFileSync(launch.args[launch.args.indexOf('--settings') + 1], 'utf8'));
    assert.deepEqual(settings.modelPicker, { options: [{ model: SEAT, label: 'DeepSeek V4.1 Flash', description: 'your Blast seat' }], replaceBuiltInOptions: false });
    assert.match(settings.statusLine.command, /last --line --lane /);
    assert.deepEqual(launch.args.slice(-2), ['--resume', 'x']);
    const everything = JSON.stringify([launch.env, launch.args, settings]);
    assert.ok(!everything.includes(FAKE_KEY), 'the router key is nowhere in Claude Code\'s launch');
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

test('the status line says the lane: your Claude first, then the seat\'s fast lane until the limit resets', async () => {
  const { lanePhrase, last } = await import('../src/commands/last.js');
  const now = Date.parse('2026-12-16T15:00:00Z');
  assert.equal(lanePhrase({ lane: 'own', until: null, model: SEAT }, now), 'your Claude · then Blast fast lane (DeepSeek-V4.1-Flash)');
  assert.match(lanePhrase({ lane: 'seat', until: now + 3600_000, model: SEAT }, now), /^Blast fast lane \(DeepSeek-V4\.1-Flash\) · your Claude limit resets at \d\d:\d\d$/);
  assert.equal(lanePhrase({ lane: 'seat', until: now - 1, model: SEAT }, now), 'your Claude · then Blast fast lane (DeepSeek-V4.1-Flash)', 'after the reset the own login is first again');
  assert.equal(lanePhrase({ lane: 'own', model: 'evil\x1b[31m/x\x1b]0;t\x07' }, now).includes('\x1b'), false, 'nothing from a file moves the cursor');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-lane-line-'));
  try {
    const file = path.join(dir, 'lane.json');
    fs.writeFileSync(file, JSON.stringify({ lane: 'own', until: null, model: SEAT }));
    const chunks = [];
    const out = { write: (t) => chunks.push(t) };
    let asked = false;
    assert.equal(await last(['--line', '--lane', file], { env: {}, out, fetchImpl: async () => { asked = true; }, stdin: null }), 0);
    assert.equal(chunks.join(''), 'your Claude · then Blast fast lane (DeepSeek-V4.1-Flash)\n');
    assert.equal(asked, false, 'no request for a status line');
    chunks.length = 0;
    await last(['--line', '--lane', path.join(dir, 'missing.json')], { env: {}, out, stdin: null });
    assert.equal(chunks.join(''), '\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

