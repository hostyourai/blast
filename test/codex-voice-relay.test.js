import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import * as codex from '../src/adapters/codex.js';
import { codexVoice } from '../src/commands/code.js';
import { cookieFrom, hostPort, ownAddresses, routerRoot, startCodexVoiceRelay } from '../src/codex-voice-relay.js';

// Codex's /voice on the team's models: the relay carries the call request, the
// sideband socket and the ICE-TCP media to the router, with the affinity cookie, and only for
// requests that carry the session's own key. What Codex sends is described in
// src/codex-voice-relay.js.

const KEY = 'hyr-test-not-a-real-key-0000000000';
const CALL = 'rtc_0123456789abcdef01234567';

/** A stand-in router: answers the call with an SDP and a cookie, echoes both upgrades. */
function fakeRouter({ calls = true } = {}) {
  const seen = [];
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    if (!calls) return res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"code":"not_found"}}');
    res.writeHead(201, { 'content-type': 'application/sdp', location: `/v1/realtime/calls/${CALL}`, 'set-cookie': 'hyai-route-pod=pod-1; Path=/; HttpOnly; Secure' });
    res.end('v=0\r\nanswer\r\n');
  });
  server.on('connection', (c) => sockets.add(c));
  server.on('upgrade', (req, socket) => {
    seen.push({ method: 'UPGRADE', url: req.url, headers: req.headers });
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: ${req.headers.upgrade}\r\nConnection: Upgrade\r\n\r\n`);
    socket.on('data', (d) => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
  });
  server.stop = () => {
    for (const c of sockets) c.destroy();
    server.close();
  };
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

function readUntil(socket, pred) {
  return new Promise((resolve) => {
    let buf = '';
    socket.on('data', (d) => {
      buf += d.toString('latin1');
      if (pred(buf)) resolve(buf);
    });
  });
}

function codexHeaders(key = KEY) {
  return { authorization: `Bearer ${key}`, 'user-agent': 'codex_cli_rs/0.169.0', originator: 'codex_cli_rs' };
}

test('the call request goes to the router with the media port, and its cookie is kept', async () => {
  const router = await fakeRouter();
  const relay = await startCodexVoiceRelay({ baseUrl: router.url, key: KEY });
  try {
    const body = '--b\r\nContent-Disposition: form-data; name="sdp"\r\n\r\nv=0\r\n--b--\r\n';
    const r = await fetch(`${relay.base}/realtime/calls?intent=quicksilver&architecture=avas`, { method: 'POST', headers: { ...codexHeaders(), 'content-type': 'multipart/form-data; boundary=b' }, body });
    assert.equal(r.status, 201);
    assert.equal(r.headers.get('location'), `/v1/realtime/calls/${CALL}`, 'Codex reads the call id here');
    assert.equal(await r.text(), 'v=0\r\nanswer\r\n');
    const got = router.seen[0];
    assert.equal(got.url, '/v1/codex/voice/realtime/calls?intent=quicksilver&architecture=avas');
    assert.equal(got.headers['x-hyai-voice-relay'], String(relay.mediaPort));
    assert.equal(got.headers.authorization, `Bearer ${KEY}`);
    assert.equal(got.headers.originator, 'codex_cli_rs', 'the router books it as Codex');
    assert.equal(got.body, body, 'the offer passes untouched');

    // The sideband socket: same router pod (the cookie), the router's path, Codex's handshake.
    const s = net.connect(Number(new URL(relay.base).port), '127.0.0.1');
    s.write(`GET /v1/realtime?intent=quicksilver&call_id=${CALL} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${KEY}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: ${Buffer.from("the sample nonce").toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    await readUntil(s, (b) => b.includes('\r\n\r\n'));
    s.write('frame');
    await readUntil(s, (b) => b.includes('echo:frame'));
    const ws = router.seen.find((x) => x.method === 'UPGRADE' && x.url.includes('/realtime?'));
    assert.equal(ws.url, `/v1/codex/voice/realtime?intent=quicksilver&call_id=${CALL}`);
    assert.equal(ws.headers.cookie, 'hyai-route-pod=pod-1');
    assert.equal(ws.headers['sec-websocket-key'], 'dGhlIHNhbXBsZSBub25jZQ==');
    s.destroy();

    // The voice helper's ICE-TCP connection: one media upgrade, the bytes as they are.
    const m = net.connect(relay.mediaPort, '127.0.0.1');
    m.write(Buffer.from([0, 3, 1, 2, 3]));
    const echoed = await readUntil(m, (b) => b.includes('echo:'));
    assert.ok(echoed.endsWith('echo:\u0000\u0003\u0001\u0002\u0003'), JSON.stringify(echoed));
    const up = router.seen.find((x) => x.method === 'UPGRADE' && x.url.includes('/media'));
    assert.equal(up.url, `/v1/codex/voice/media?call_id=${CALL}`);
    assert.equal(up.headers.upgrade, 'hyai-ice-tcp');
    assert.equal(up.headers.cookie, 'hyai-route-pod=pod-1');
    assert.equal(up.headers.authorization, `Bearer ${KEY}`);
    // Both ends of the helper's connection: the router's ICE agent sees what the helper sees.
    assert.equal(up.headers['x-hyai-voice-local'], `127.0.0.1:${relay.mediaPort}`);
    assert.match(up.headers['x-hyai-voice-peer'], /^127\.0\.0\.1:\d+$/);
    m.destroy();
  } finally {
    relay.close();
    router.server.stop();
  }
});

test("the TUI's realtime v3 call and sideband (/live) are relayed the same way", async () => {
  const router = await fakeRouter();
  const relay = await startCodexVoiceRelay({ baseUrl: router.url, key: KEY });
  try {
    const r = await fetch(`${relay.base}/live`, { method: 'POST', headers: { ...codexHeaders(), 'content-type': 'multipart/form-data; boundary=b' }, body: 'x' });
    assert.equal(r.status, 201);
    assert.equal(router.seen[0].url, '/v1/codex/voice/live');
    assert.equal(router.seen[0].headers['x-hyai-voice-relay'], String(relay.mediaPort));
    const s = net.connect(Number(new URL(relay.base).port), '127.0.0.1');
    s.write(`GET /v1/live/${CALL} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${KEY}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: ${Buffer.from("the sample nonce").toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    await readUntil(s, (b) => b.includes('\r\n\r\n'));
    const ws = router.seen.find((x) => x.method === 'UPGRADE');
    assert.equal(ws.url, `/v1/codex/voice/live/${CALL}`);
    assert.equal(ws.headers.cookie, 'hyai-route-pod=pod-1');
    s.destroy();
  } finally {
    relay.close();
    router.server.stop();
  }
});

test('only requests with the session key are relayed', async () => {
  const router = await fakeRouter();
  const relay = await startCodexVoiceRelay({ baseUrl: router.url, key: KEY });
  try {
    const r = await fetch(`${relay.base}/realtime/calls`, { method: 'POST', headers: codexHeaders('hyr-someone-else'), body: 'v=0' });
    assert.equal(r.status, 404);
    const r2 = await fetch(`${relay.base}/responses`, { method: 'POST', headers: codexHeaders(), body: '{}' });
    assert.equal(r2.status, 404);
    assert.equal(router.seen.length, 0, 'nothing reached the router');
    // Media before any call: dropped.
    const m = net.connect(relay.mediaPort, '127.0.0.1');
    await new Promise((resolve) => m.on('close', resolve));
    assert.equal(router.seen.length, 0);
  } finally {
    relay.close();
    router.server.stop();
  }
});

test('the media port takes connections from this machine only', async () => {
  const router = await fakeRouter();
  const relay = await startCodexVoiceRelay({ baseUrl: router.url, key: KEY, own: () => new Set(['192.0.2.1']) });
  try {
    await fetch(`${relay.base}/live`, { method: 'POST', headers: codexHeaders(), body: 'x' });
    const m = net.connect(relay.mediaPort, '127.0.0.1');
    await new Promise((resolve) => m.on('close', resolve));
    assert.equal(router.seen.filter((x) => x.method === 'UPGRADE').length, 0, 'a connection from elsewhere never reaches the router');
  } finally {
    relay.close();
    router.server.stop();
  }
});

test('helpers: addresses as the router reads them', () => {
  assert.equal(hostPort('::ffff:192.168.1.5', 5000), '192.168.1.5:5000');
  assert.equal(hostPort('2001:db8::7', 5000), '[2001:db8::7]:5000');
  assert.ok(ownAddresses().has('127.0.0.1'));
});

test('a router without Codex voice is said in words', async () => {
  const router = await fakeRouter({ calls: false });
  const relay = await startCodexVoiceRelay({ baseUrl: router.url, key: KEY });
  try {
    const r = await fetch(`${relay.base}/realtime/calls`, { method: 'POST', headers: codexHeaders(), body: 'v=0' });
    assert.equal(r.status, 501);
    const body = await r.json();
    assert.equal(body.error.code, 'voice_not_on_router');
    assert.match(body.error.message, /updating the router/);
  } finally {
    relay.close();
    router.server.stop();
  }
});

test('the router launch points both Codex voice addresses at the relay', () => {
  const config = codex.buildConfig({ baseUrl: 'https://acme.route.hostyourai.com/v1', models: [{ id: 'm' }], model: 'm' });
  const launch = codex.prepareLaunch({ bin: '/bin/codex', config, key: KEY, env: {}, cacheDir: null, readBundled: () => null, voice: { base: 'http://127.0.0.1:5555/v1' } });
  const o = launch.args.filter((_, i) => launch.args[i - 1] === '-c');
  assert.ok(o.includes('experimental_realtime_webrtc_call_base_url="http://127.0.0.1:5555/v1"'), o.join('\n'));
  assert.ok(o.includes('experimental_realtime_ws_base_url="http://127.0.0.1:5555/v1"'), o.join('\n'));
  assert.ok(launch.args.every((a) => !a.includes(KEY)), 'the key stays out of the argument list');
});

test('HYAI_VOICE=0 starts no relay; a relay that fails is said once', async () => {
  assert.equal(await codexVoice({ baseUrl: 'https://x/v1', key: KEY, env: { HYAI_VOICE: '0' }, relayImpl: () => assert.fail('no relay') }), null);
  const failed = await codexVoice({ baseUrl: 'https://x/v1', key: KEY, env: {}, relayImpl: async () => { throw new Error('port'); } });
  assert.equal(failed.voice, null);
  assert.match(failed.note, /voice relay on this machine did not start/);
});

test('helpers: the router root and the affinity cookie', () => {
  assert.equal(routerRoot('https://acme.route.hostyourai.com/v1/'), 'https://acme.route.hostyourai.com');
  assert.equal(cookieFrom(['hyai-route-pod=abc; Path=/; Secure', 'bad cookie', 'x=1']), 'hyai-route-pod=abc; x=1');
  assert.equal(cookieFrom([]), '');
});

test('a call request larger than an SDP offer is refused before it is read to the end', async () => {
  const router = await fakeRouter();
  const relay = await startCodexVoiceRelay({ baseUrl: router.url, key: KEY });
  try {
    const r = await fetch(`${relay.base}/realtime/calls`, { method: 'POST', headers: codexHeaders(), body: 'x'.repeat(2 * 1024 * 1024) }).catch((e) => e);
    // The relay answers 413, or closes the connection while the body is still coming.
    if (r instanceof Error) assert.ok(r);
    else assert.equal(r.status, 413);
    assert.equal(router.seen.length, 0, 'nothing reached the router');
  } finally {
    relay.close();
    router.server.stop();
  }
});

test('a router that does not answer the call is a 504 in time, not a hang', async () => {
  const silent = http.createServer(() => {});
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const relay = await startCodexVoiceRelay({ baseUrl: `http://127.0.0.1:${silent.address().port}/v1`, key: KEY, upstreamTimeoutMs: 200 });
  try {
    const r = await fetch(`${relay.base}/realtime/calls`, { method: 'POST', headers: codexHeaders(), body: 'v=0', signal: AbortSignal.timeout(3000) });
    assert.equal(r.status, 504);
  } finally {
    relay.close();
    silent.closeAllConnections();
    silent.close();
  }
});
