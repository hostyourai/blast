import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';

// Codex's /voice on the team's models (15 Nov 2026).
//
// Codex 0.169.0's voice is a WebRTC call: Codex POSTs an SDP offer to
// <experimental_realtime_webrtc_call_base_url>/live (realtime v3, what the TUI
// asks for; v1 is /realtime/calls), opens the call's sideband socket at
// <experimental_realtime_ws_base_url>/live/<call id> (v1: /realtime?call_id=),
// and its voice helper sends the microphone's Opus over ICE to the address the
// SDP answer names. The router is that WebRTC peer and transcribes the audio on
// the team's EU speech model.
//
// Media over UDP does not reach the router, which is reached over TCP and HTTP
// only. So hyai runs this relay on 127.0.0.1 for a
// session on the team's models:
//   - both Codex addresses point here; the call request and the sideband socket
//     go on to the router (/v1/codex/voice/...) unchanged;
//   - the router's answer names ICE-TCP passive candidates at this relay's media
//     port (the router learns it from x-hyai-voice-relay) on the helper's own
//     host addresses: webrtc-rs matches an ICE-TCP connection to its candidates
//     by the connection's local IP, so 127.0.0.1 alone is never answered. The
//     media port therefore listens on every interface but takes connections from
//     this machine only. The voice helper dials it, and each connection goes to
//     the router as an HTTP upgrade (Upgrade: hyai-ice-tcp) carrying the same
//     framed bytes, with both ends of the connection (x-hyai-voice-peer/-local).
// All three carry the ingress's affinity cookie from the call's answer, so they
// reach the router pod that holds the call. Nothing is kept here: no audio, no
// text. Only requests that carry the session's own router key are relayed.

export const MEDIA_UPGRADE = 'hyai-ice-tcp';

/** The router root (no trailing /v1) of a base URL like https://team.route.hostyourai.com/v1. */
export function routerRoot(baseUrl) {
  return String(baseUrl).replace(/\/+$/, '').replace(/\/v1$/i, '');
}

/** The `name=value` parts of the router's Set-Cookie headers, as one Cookie header (or ''). */
export function cookieFrom(setCookies) {
  return (setCookies || []).map((c) => String(c).split(';')[0].trim()).filter((c) => /^[^=\s]+=[^;\r\n]*$/.test(c)).join('; ');
}

/** Codex's own headers that may travel on to the router (never Host, Cookie or framing). */
const PASSED = ['authorization', 'content-type', 'user-agent', 'originator', 'traceparent', 'x-session-id', 'session_id', 'x-codex-turn-metadata', 'openai-beta', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol'];

function passedHeaders(headers) {
  const out = {};
  for (const name of PASSED) {
    const v = headers[name];
    if (typeof v === 'string' && v && !/[\r\n]/.test(v)) out[name] = v;
  }
  return out;
}

/** A raw HTTP/1.1 upgrade request for the router. */
export function upgradeRequest({ host, path, headers, upgrade }) {
  const lines = [`GET ${path} HTTP/1.1`, `Host: ${host}`, 'Connection: Upgrade', `Upgrade: ${upgrade}`];
  for (const [k, v] of Object.entries(headers)) if (v && !/[\r\n]/.test(String(v))) lines.push(`${k}: ${v}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

/** An address as the router reads it (`ip:port`, IPv6 in brackets, no IPv4-mapped prefix). */
export function hostPort(address, port) {
  const ip = String(address || '').replace(/^::ffff:(?=\d+\.)/i, '');
  return ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`;
}

/** This machine's own addresses: the only ones the media port takes connections from. */
export function ownAddresses() {
  const out = new Set(['127.0.0.1', '::1']);
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) out.add(String(a.address).replace(/%.*$/, ''));
  return out;
}

function defaultConnect(target) {
  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  if (target.protocol === 'https:') return tls.connect({ host: target.hostname, port, servername: target.hostname, ALPNProtocols: ['http/1.1'] });
  return net.connect(port, target.hostname);
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

/**
 * Starts the relay for one Codex session. `baseUrl` is the router's base (…/v1), `key` the
 * session's router key (the one Codex sends as its Bearer token). Resolves to
 * { base, mediaPort, close }: `base` is what both Codex addresses are set to.
 */
/** An SDP offer is a few kilobytes; anything far larger is not a voice call. */
export const MAX_CALL_BYTES = 1024 * 1024;

export function startCodexVoiceRelay({ baseUrl, key, connect = defaultConnect, fetchImpl = fetch, onEvent = () => {}, mediaHost = '::', own = ownAddresses, upstreamTimeoutMs = 30000 }) {
  const root = new URL(`${routerRoot(baseUrl)}/`);
  const prefix = `${root.pathname.replace(/\/+$/, '')}/v1/codex/voice`;
  const sockets = new Set();
  const track = (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => s.destroy());
    return s;
  };
  let cookie = '';
  let callId = null;
  let mediaPort = 0;
  const ours = (headers) => headers.authorization === `Bearer ${key}`;

  // Each ICE-TCP connection of Codex's voice helper becomes one media upgrade to the router.
  const media = net.createServer((socket) => {
    track(socket);
    socket.pause();
    const from = String(socket.remoteAddress || '').replace(/^::ffff:(?=\d+\.)/i, '');
    if (!callId || !own().has(from)) return socket.destroy();
    const up = track(connect(new URL(root)));
    const headers = {
      authorization: `Bearer ${key}`,
      ...(cookie ? { cookie } : {}),
      'x-hyai-voice-peer': hostPort(socket.remoteAddress, socket.remotePort),
      'x-hyai-voice-local': hostPort(socket.localAddress, socket.localPort),
    };
    up.write(upgradeRequest({ host: root.host, path: `${prefix}/media?call_id=${encodeURIComponent(callId)}`, headers, upgrade: MEDIA_UPGRADE }));
    let head = Buffer.alloc(0);
    const onData = (d) => {
      head = Buffer.concat([head, d]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) {
        if (head.length > 8192) up.destroy();
        return;
      }
      up.removeListener('data', onData);
      const status = Number(head.subarray(0, end).toString('latin1').split(' ')[1]);
      if (status !== 101) {
        onEvent({ kind: 'media_refused', status });
        up.destroy();
        socket.destroy();
        return;
      }
      onEvent({ kind: 'media' });
      const rest = head.subarray(end + 4);
      if (rest.length) socket.write(rest);
      up.pipe(socket);
      socket.pipe(up);
      socket.resume();
    };
    up.on('data', onData);
    socket.on('close', () => up.destroy());
    up.on('close', () => socket.destroy());
  });

  const server = http.createServer(async (req, res) => {
    const [p, q = ''] = String(req.url).split(/\?(.*)/s);
    const call = p.match(/\/(live|realtime\/calls)$/);
    if (req.method !== 'POST' || !call || !ours(req.headers)) {
      return sendJson(res, 404, { error: { message: 'Not served here.', code: 'not_found' } });
    }
    const tooLarge = () => {
      res.setHeader('connection', 'close');
      sendJson(res, 413, { error: { message: 'A voice call request is not this large.', code: 'too_large' } });
      req.destroy();
    };
    if (Number(req.headers['content-length']) > MAX_CALL_BYTES) return tooLarge();
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_CALL_BYTES) return tooLarge();
      chunks.push(c);
    }
    const headers = { ...passedHeaders(req.headers), 'x-hyai-voice-relay': String(mediaPort), ...(cookie ? { cookie } : {}) };
    let r;
    let body;
    try {
      // The signal covers the answer's body too: a router that stops answering is a 504, not a hang.
      r = await fetchImpl(new URL(`${prefix}/${call[1]}${q ? `?${q}` : ''}`, root), { method: 'POST', headers, body: Buffer.concat(chunks), signal: AbortSignal.timeout(upstreamTimeoutMs) });
      body = Buffer.from(await r.arrayBuffer());
    } catch (e) {
      if (e && e.name === 'TimeoutError') return sendJson(res, 504, { error: { message: 'The router did not answer the voice call in time.', code: 'upstream_timeout' } });
      return sendJson(res, 502, { error: { message: 'The router could not be reached for the voice call.', code: 'upstream_unreachable' } });
    }
    const set = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
    if (set.length) cookie = cookieFrom(set) || cookie;
    if (r.status === 404 && !r.headers.get('location')) {
      // A router from before 15 Nov 2026 has no voice call.
      onEvent({ kind: 'call_refused', status: 404 });
      return sendJson(res, 501, { error: { message: "This router does not take Codex voice calls yet; updating the router turns voice on for the team's models.", code: 'voice_not_on_router' } });
    }
    const location = r.headers.get('location');
    const m = location && location.match(/(rtc_[A-Za-z0-9]+)/);
    if (r.status < 300 && m) callId = m[1];
    onEvent({ kind: 'call', status: r.status });
    const out = { 'content-type': r.headers.get('content-type') || 'application/octet-stream', 'content-length': body.length };
    if (location) out.location = location;
    res.writeHead(r.status, out);
    res.end(body);
  });

  // The call's sideband socket: on to the router as it is, with the affinity cookie.
  server.on('upgrade', (req, socket, head) => {
    track(socket);
    const [p, q = ''] = String(req.url).split(/\?(.*)/s);
    const side = p.match(/\/(realtime|live\/rtc_[A-Za-z0-9]+)$/);
    if (!side || !ours(req.headers)) {
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    onEvent({ kind: 'events' });
    const up = track(connect(new URL(root)));
    up.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'));
    const headers = { ...passedHeaders(req.headers), ...(cookie ? { cookie } : {}) };
    delete headers['content-type'];
    up.write(upgradeRequest({ host: root.host, path: `${prefix}/${side[1]}${q ? `?${q}` : ''}`, headers, upgrade: 'websocket' }));
    if (head && head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
    socket.on('close', () => up.destroy());
    up.on('close', () => socket.destroy());
  });
  server.on('clientError', (_e, s) => s.destroy());

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    // Dual stack where IPv6 exists, IPv4 only where it does not.
    media.once('error', (e) => {
      if (mediaHost !== '::') return reject(e);
      media.once('error', reject);
      media.listen(0, '0.0.0.0', started);
    });
    const started = () => {
      media.removeAllListeners('error');
      media.on('error', () => {});
      mediaPort = media.address().port;
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        resolve({
          base: `http://127.0.0.1:${port}/v1`,
          mediaPort,
          close: () => {
            for (const s of sockets) s.destroy();
            server.close();
            media.close();
          },
        });
      });
    };
    media.listen({ port: 0, host: mediaHost, ipv6Only: false }, started);
  });
}
