import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import * as claude from '../src/adapters/claude.js';
import { claudeVoice } from '../src/commands/code.js';
import { INTERCEPT_HOST, VOICE_PATH, makeCertificates, startVoiceBridge, upgradeRequest, writeCaFile } from '../src/voice-bridge.js';
import { cleanup, tempEnv } from './helpers.js';

// Claude Code's /voice on the team's models (14 Nov 2026): the bridge opens api.anthropic.com
// itself, hands only the dictation socket to the router and answers everything else locally.
// Measured on Claude Code 2.1.325.

const TOKEN = 'hyt-test-launch-token-not-real';
const KEY = 'hyr-test-not-a-real-key-0000000000';
const QUERY = '?encoding=linear16&sample_rate=16000&channels=1&language=en';

/** A stand-in router: records each voice upgrade, answers 101 and echoes the bytes after it. */
function fakeRouter() {
  const seen = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    res.writeHead(404).end();
  });
  server.on('connection', (c) => sockets.add(c));
  server.stop = () => {
    for (const c of sockets) c.destroy();
    server.close();
  };
  server.on('upgrade', (req, socket) => {
    seen.push({ method: 'UPGRADE', url: req.url, headers: req.headers });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

/** Opens a TLS connection to `host` through the proxy, as Claude Code does, trusting `caPem`. */
function viaProxy(proxyUrl, host, port, caPem) {
  const proxy = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: `${host}:${port}` });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) return reject(new Error(`CONNECT ${res.statusCode}`));
      if (!caPem) return resolve(socket);
      const t = tls.connect({ socket, servername: host, ca: caPem, ALPNProtocols: ['http/1.1'] }, () => resolve(t));
      t.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

function readUntil(socket, pred) {
  return new Promise((resolve) => {
    let buf = '';
    const on = (d) => {
      buf += d.toString();
      if (pred(buf)) {
        socket.removeListener('data', on);
        resolve(buf);
      }
    };
    socket.on('data', on);
  });
}

test('the per-launch certificate is valid for api.anthropic.com under its own CA only', async () => {
  const certs = makeCertificates();
  assert.ok(!certs.caPem.includes('PRIVATE KEY') && !certs.certPem.includes('PRIVATE KEY'));
  const server = tls.createServer({ key: certs.keyPem, cert: certs.certPem }, (s) => s.end('ok'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const ok = await new Promise((resolve, reject) => {
    const s = tls.connect({ port, host: '127.0.0.1', servername: INTERCEPT_HOST, ca: certs.caPem }, () => {
      resolve(s.authorized);
      s.destroy();
    });
    s.on('error', reject);
  });
  assert.equal(ok, true);
  const other = makeCertificates();
  await assert.rejects(new Promise((resolve, reject) => {
    const s = tls.connect({ port, host: '127.0.0.1', servername: INTERCEPT_HOST, ca: other.caPem }, () => {
      s.destroy();
      resolve();
    });
    s.on('error', reject);
  }), 'another launch\'s CA does not trust it');
  server.close();
});

test('the dictation socket reaches the router on the launch token, bytes untouched', async () => {
  const router = await fakeRouter();
  const certs = makeCertificates();
  const bridge = await startVoiceBridge({ voiceUrl: `${router.url}/v1/voice/stream`, token: TOKEN, certs });
  try {
    const t = await viaProxy(bridge.proxyUrl, INTERCEPT_HOST, 443, certs.caPem);
    t.write(`GET ${VOICE_PATH}${QUERY} HTTP/1.1\r\nHost: ${INTERCEPT_HOST}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${Buffer.from("the sample nonce").toString("base64")}\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer some-claude-ai-login\r\nUser-Agent: claude-cli/2.1.325 (external, cli)\r\nx-app: cli\r\nx-api-key: sk-ant-fixture\r\n\r\n`);
    const head = await readUntil(t, (b) => b.includes('\r\n\r\n'));
    assert.match(head, /^HTTP\/1\.1 101/);
    t.write('pcm-bytes');
    assert.equal(await readUntil(t, (b) => b.includes('pcm-bytes')), 'echo:pcm-bytes');
    t.destroy();
    const up = router.seen.find((s) => s.method === 'UPGRADE');
    assert.equal(up.url, `/v1/voice/stream${QUERY}`);
    assert.equal(up.headers.authorization, `Bearer ${TOKEN}`, 'the bridge\'s own token, never what the client sent');
    assert.equal(up.headers['x-api-key'], undefined);
    assert.equal(up.headers['user-agent'], 'claude-cli/2.1.325 (external, cli)', 'the router names the harness');
    assert.equal(up.headers['sec-websocket-key'], 'dGhlIHNhbXBsZSBub25jZQ==');
  } finally {
    bridge.close();
    router.server.stop();
  }
});

test('every other api.anthropic.com request stays on this machine', async () => {
  const router = await fakeRouter();
  const certs = makeCertificates();
  const events = [];
  const bridge = await startVoiceBridge({ voiceUrl: `${router.url}/v1/voice/stream`, token: TOKEN, certs, onEvent: (e) => events.push(e) });
  try {
    for (const [p, status] of [['/api/hello', 200], ['/api/claude_cli/bootstrap', 404], ['/v1/messages', 404]]) {
      const t = await viaProxy(bridge.proxyUrl, INTERCEPT_HOST, 443, certs.caPem);
      t.write(`GET ${p} HTTP/1.1\r\nHost: ${INTERCEPT_HOST}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n\r\n`);
      const res = await readUntil(t, (b) => b.includes('\r\n\r\n') && b.includes('}'));
      assert.match(res, new RegExp(`^HTTP/1\\.1 ${status}`), p);
      t.destroy();
    }
    assert.equal(router.seen.length, 0, 'nothing reached the router either');
    assert.deepEqual(events.map((e) => e.path), ['/api/hello', '/api/claude_cli/bootstrap', '/v1/messages']);
  } finally {
    bridge.close();
    router.server.stop();
  }
});

test('other hosts pass through the bridge untouched', async () => {
  const conns = new Set();
  const echo = net.createServer((s) => {
    conns.add(s);
    s.on('data', (d) => s.write(d));
  });
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const bridge = await startVoiceBridge({ voiceUrl: 'http://127.0.0.1:9/v1/voice/stream', token: TOKEN });
  try {
    const s = await viaProxy(bridge.proxyUrl, '127.0.0.1', echo.address().port, null);
    s.write('plain');
    assert.equal(await readUntil(s, (b) => b.includes('plain')), 'plain');
    s.destroy();
  } finally {
    bridge.close();
    for (const c of conns) c.destroy();
    echo.close();
  }
});

test('the upgrade request carries no line breaks from a header', () => {
  const r = upgradeRequest({ target: new URL('https://acme.route.hostyourai.com/v1/voice/stream'), query: '', headers: { 'user-agent': 'x\r\nX-Evil: 1', 'x-app': 'cli' }, token: TOKEN });
  assert.doesNotMatch(r, /X-Evil/);
  assert.match(r, /^GET \/v1\/voice\/stream HTTP\/1\.1\r\nHost: acme\.route\.hostyourai\.com\r\n/);
  assert.match(r, /\r\nx-app: cli\r\n/);
});

test('the router launch with voice runs on the launch token and the bridge, the key nowhere', () => {
  const env = tempEnv({ ANTHROPIC_AUTH_TOKEN: 'sk-ant-their-own', NO_PROXY: 'corp.example' });
  try {
    const config = claude.buildConfig({ baseUrl: 'https://acme.route.hostyourai.com/v1', models: [{ id: 'm' }], model: 'm' });
    const voice = { proxyUrl: 'http://127.0.0.1:5555', caFile: '/tmp/ca.pem', token: TOKEN, routerHost: 'acme.route.hostyourai.com' };
    const launch = claude.prepareLaunch({ bin: '/bin/claude', config, key: KEY, env, cacheDir: null, voice });
    assert.equal(launch.env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN);
    assert.equal(launch.env.ANTHROPIC_AUTH_TOKEN, undefined, 'it would switch /voice off');
    assert.equal(launch.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(launch.env.ANTHROPIC_BASE_URL, 'https://acme.route.hostyourai.com');
    assert.equal(launch.env.HTTPS_PROXY, voice.proxyUrl);
    assert.equal(launch.env.NODE_EXTRA_CA_CERTS, voice.caFile);
    assert.equal(launch.env.NO_PROXY, 'corp.example,acme.route.hostyourai.com,localhost,127.0.0.1');
    assert.equal(launch.env.CLAUDE_CODE_AUTO_MODE_MODEL, 'm', 'auto mode asks the session model, not Sonnet 5');
    assert.ok(Object.values(launch.env).every((v) => !String(v).includes(KEY)), 'the router key is not in the session');
  } finally {
    cleanup(env);
  }
});

test('the router launch with voice keeps Claude Code\'s own traffic as it was: the bridge answers it here', () => {
  // Without voice a router launch switches Claude Code's non-essential traffic off; with voice
  // the bridge keeps api.anthropic.com on this machine already, and the switch is left alone so
  // it cannot take /voice with it.
  const config = claude.buildConfig({ baseUrl: 'https://acme.route.hostyourai.com/v1', models: [{ id: 'm' }], model: 'm' });
  const voice = { proxyUrl: 'http://127.0.0.1:5555', caFile: '/tmp/ca.pem', token: TOKEN, routerHost: 'acme.route.hostyourai.com' };
  const telemetry = { on: true, content: 'off', endpoint: 'https://acme.route.hostyourai.com', launchId: 'l', sendsKey: true };
  assert.equal(claude.prepareLaunch({ bin: '/bin/claude', config, key: KEY, env: {}, cacheDir: null, voice, telemetry }).env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined);
  assert.equal(claude.prepareLaunch({ bin: '/bin/claude', config, key: KEY, env: {}, cacheDir: null, telemetry }).env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
});

function withVoice(env, on) {
  const file = path.join(env.HOME, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ voiceEnabled: on }));
}

const launchReply = (body) => async () => ({ ok: true, status: 200, json: async () => body });

test('claudeVoice starts the bridge only when voice is on and the router has it, and says why not', async () => {
  const env = tempEnv();
  const base = 'https://acme.route.hostyourai.com/v1';
  const started = [];
  const bridgeImpl = async (o) => {
    started.push(o);
    return { proxyUrl: 'http://127.0.0.1:1', close: () => started.push('closed') };
  };
  const ask = (e, body) => claudeVoice({ adapter: claude, baseUrl: base, key: KEY, env: e, telemetry: null, fetchImpl: launchReply(body), bridgeImpl });
  try {
    assert.equal(await ask(env, { token: TOKEN, voice: '/v1/voice/stream' }), null, 'voice off: nothing changes');
    withVoice(env, true);
    const old = await ask(env, { token: TOKEN });
    assert.equal(old.voice, null);
    assert.match(old.note, /does not transcribe voice yet/);
    const proxied = await ask({ ...env, HTTPS_PROXY: 'http://corp:8080' }, { token: TOKEN, voice: '/v1/voice/stream' });
    assert.match(proxied.note, /HTTPS_PROXY/);
    assert.equal(started.length, 0);
    const on = await ask(env, { token: TOKEN, voice: '/v1/voice/stream' });
    assert.equal(on.note, claude.VOICE_ON_NOTE);
    assert.equal(started[0].voiceUrl, 'https://acme.route.hostyourai.com/v1/voice/stream');
    assert.equal(started[0].token, TOKEN);
    assert.equal(on.voice.routerHost, 'acme.route.hostyourai.com');
    const ca = fs.readFileSync(on.voice.caFile, 'utf8');
    assert.match(ca, /BEGIN CERTIFICATE/);
    assert.doesNotMatch(ca, /PRIVATE KEY/, 'only the CA certificate is written');
    assert.equal(fs.statSync(on.voice.caFile).mode & 0o777, 0o600);
    on.close();
    assert.equal(fs.existsSync(on.voice.caFile), false, 'removed when the session ends');
    assert.equal(started.at(-1), 'closed');
    assert.equal(await ask({ ...env, HYAI_VOICE: '0' }, { token: TOKEN, voice: '/v1/voice/stream' }), null, 'HYAI_VOICE=0 turns it off');
  } finally {
    cleanup(env);
  }
});

test('the CA file keeps the CAs the user already trusts', () => {
  const env = tempEnv();
  try {
    const theirs = path.join(env.HOME, 'corp.pem');
    fs.writeFileSync(theirs, '-----BEGIN CERTIFICATE-----\ncorp\n-----END CERTIFICATE-----\n');
    const file = writeCaFile(path.join(env.HOME, 'cache'), 'OURS\n', { NODE_EXTRA_CA_CERTS: theirs });
    assert.equal(fs.readFileSync(file, 'utf8'), '-----BEGIN CERTIFICATE-----\ncorp\n-----END CERTIFICATE-----\nOURS\n');
  } finally {
    cleanup(env);
  }
});
