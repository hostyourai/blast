import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

// Claude Code's voice dictation on the team's models (14 Nov 2026).
//
// Measured on Claude Code 2.1.325: /voice dictates over a WebSocket to
// wss://api.anthropic.com/api/ws/speech_to_text/voice_stream, a host no setting
// moves (the override is compiled out of the public build), and only with a
// claude.ai OAuth token (CLAUDE_CODE_OAUTH_TOKEN), never with
// ANTHROPIC_AUTH_TOKEN. It does honour HTTPS_PROXY for that socket and
// NODE_EXTRA_CA_CERTS for its trust.
//
// So for a session on the team's models hyai runs this bridge on 127.0.0.1:
// an HTTPS proxy that opens exactly one host itself, api.anthropic.com, with a
// certificate from a CA made for this launch only (its private key never
// leaves memory). The dictation socket goes on to the router's
// /v1/voice/stream, which transcribes on the team's EU speech model. Every
// other request for api.anthropic.com is answered here and never leaves the
// machine, so the session's launch token (the OAuth token Claude Code sends
// with them) reaches no one but the router. Every other host passes through
// untouched.

export const INTERCEPT_HOST = 'api.anthropic.com';
export const VOICE_PATH = '/api/ws/speech_to_text/voice_stream';

// ---- a tiny DER writer, enough for two X.509 certificates ----

function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
const set = (...parts) => tlv(0x31, Buffer.concat(parts));
const explicit = (n, body) => tlv(0xa0 + n, body);
const octets = (b) => tlv(0x04, b);
const bits = (b, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), b]));
const bool = () => tlv(0x01, Buffer.from([0xff]));
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
function integer(b) {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i += 1;
  const v = b.subarray(i);
  return tlv(0x02, v[0] & 0x80 ? Buffer.concat([Buffer.from([0]), v]) : v);
}
function oid(dotted) {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [40 * a + b];
  for (const n of rest) {
    const chunk = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) chunk.unshift(0x80 | (v & 0x7f));
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}
function utcTime(d) {
  const p = (n) => String(n).padStart(2, '0');
  return tlv(0x17, Buffer.from(`${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`));
}
const name = (cn) => seq(set(seq(oid('2.5.4.3'), utf8(cn))));
const ext = (id, value, critical = false) => seq(oid(id), ...(critical ? [bool()] : []), octets(value));
const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));

function keyId(spkiDer) {
  // The subject public key bits sit at the end of the SPKI for P-256 (65 bytes).
  return crypto.createHash('sha1').update(spkiDer.subarray(spkiDer.length - 65)).digest();
}

function certificate({ subject, issuer, publicKey, signingKey, issuerKeyId, ca, hosts = [], days }) {
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const now = Date.now();
  const extensions = [
    ext('2.5.29.19', ca ? seq(bool()) : seq(), true),
    // keyCertSign + cRLSign for the CA, digitalSignature for the server.
    ext('2.5.29.15', ca ? bits(Buffer.from([0x06]), 1) : bits(Buffer.from([0x80]), 7), true),
    ext('2.5.29.14', octets(keyId(spki))),
    ...(issuerKeyId ? [ext('2.5.29.35', seq(tlv(0x80, issuerKeyId)))] : []),
    ...(ca ? [] : [ext('2.5.29.37', seq(oid('1.3.6.1.5.5.7.3.1'))), ext('2.5.29.17', seq(...hosts.map((h) => tlv(0x82, Buffer.from(h)))))]),
  ];
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(15)])),
    ECDSA_SHA256,
    name(issuer),
    seq(utcTime(new Date(now - 3600_000)), utcTime(new Date(now + days * 86_400_000))),
    name(subject),
    spki,
    explicit(3, seq(...extensions)),
  );
  const signature = crypto.sign('sha256', tbs, signingKey);
  return seq(tbs, ECDSA_SHA256, bits(signature));
}

const pem = (der, label = 'CERTIFICATE') => `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;

/**
 * A CA made for one launch and a server certificate for `hosts` signed by it. Only the CA
 * certificate is ever written to disk (for NODE_EXTRA_CA_CERTS); both private keys stay here.
 */
export function makeCertificates(hosts = [INTERCEPT_HOST], { days = 8 } = {}) {
  const ca = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const leaf = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const caName = `hyai voice bridge ${crypto.randomBytes(4).toString('hex')}`;
  const caDer = certificate({ subject: caName, issuer: caName, publicKey: ca.publicKey, signingKey: ca.privateKey, ca: true, days });
  const caKeyId = keyId(ca.publicKey.export({ type: 'spki', format: 'der' }));
  const leafDer = certificate({ subject: hosts[0], issuer: caName, publicKey: leaf.publicKey, signingKey: ca.privateKey, issuerKeyId: caKeyId, ca: false, hosts, days });
  return { caPem: pem(caDer), certPem: pem(leafDer), keyPem: leaf.privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

/** Writes the CA file Claude Code trusts: ours plus any the user already pointed it at. */
export function writeCaFile(dir, caPem, env = process.env) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `voice-ca-${process.pid}.pem`);
  let theirs = '';
  if (env.NODE_EXTRA_CA_CERTS) {
    try {
      theirs = fs.readFileSync(env.NODE_EXTRA_CA_CERTS, 'utf8');
    } catch { /* unreadable: Claude Code would not have used it either */ }
  }
  fs.writeFileSync(file, `${theirs.trim() ? `${theirs.trim()}\n` : ''}${caPem}`, { mode: 0o600 });
  return file;
}

/** The headers of Claude Code's own socket request that the router may see. */
const PASSED = ['user-agent', 'x-app', 'anthropic-client-platform', 'x-config-keyterms', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol', 'traceparent'];

/** The upgrade request for the router, as raw HTTP/1.1. The credential is always the bridge's own token. */
export function upgradeRequest({ target, query, headers, token }) {
  const lines = [`GET ${target.pathname.replace(/\/+$/, '')}${query} HTTP/1.1`, `Host: ${target.host}`, 'Connection: Upgrade', 'Upgrade: websocket', `Authorization: Bearer ${token}`];
  for (const name of PASSED) {
    const v = headers[name];
    if (typeof v === 'string' && v && !/[\r\n]/.test(v)) lines.push(`${name}: ${v}`);
  }
  return `${lines.join('\r\n')}\r\n\r\n`;
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

/**
 * Starts the bridge. `voiceUrl` is the router's full voice address
 * (https://team.route.hostyourai.com/v1/voice/stream), `token` the session's launch token.
 * Resolves to { proxyUrl, close }.
 */
export function startVoiceBridge({ voiceUrl, token, certs = makeCertificates(), connect = defaultConnect, onEvent = () => {} }) {
  const target = new URL(voiceUrl);
  const secureContext = tls.createSecureContext({ key: certs.keyPem, cert: certs.certPem + certs.caPem });
  const sockets = new Set();
  const track = (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => s.destroy());
    return s;
  };

  // What Claude Code asks of api.anthropic.com, after we opened its TLS.
  const inner = http.createServer((req, res) => {
    // Nothing for Anthropic leaves this machine in a session on the team's models.
    // /api/hello answers, so Claude Code's connectivity check passes.
    onEvent({ kind: 'local', path: String(req.url).split('?')[0] });
    req.resume();
    if (String(req.url).startsWith('/api/hello')) return json(res, 200, { message: 'hello' });
    return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: "Not served in a session on the team's models." } });
  });
  inner.on('upgrade', (req, socket, head) => {
    track(socket);
    const [p, q = ''] = String(req.url).split(/\?(.*)/s);
    if (p !== VOICE_PATH) {
      onEvent({ kind: 'refused', path: p });
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    onEvent({ kind: 'voice' });
    const up = track(connect(target));
    up.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'));
    up.write(upgradeRequest({ target, query: q ? `?${q}` : '', headers: req.headers, token }));
    if (head && head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
    socket.on('close', () => up.destroy());
    up.on('close', () => socket.destroy());
  });
  inner.on('clientError', (_e, s) => s.destroy());

  const outer = http.createServer((req, res) => {
    // A plain http:// request through the proxy: passed on as it is.
    let url;
    try {
      url = new URL(req.url);
    } catch {
      return json(res, 400, { error: 'proxy only' });
    }
    const fwd = http.request(url, { method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    fwd.on('error', () => json(res, 502, { error: 'unreachable' }));
    req.pipe(fwd);
  });
  outer.on('connect', (req, socket, head) => {
    track(socket);
    const [host, portText] = String(req.url).split(':');
    const port = Number(portText) || 443;
    if (host === INTERCEPT_HOST && port === 443) {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) socket.unshift(head);
      const tlsSocket = track(new tls.TLSSocket(socket, { isServer: true, secureContext, ALPNProtocols: ['http/1.1'] }));
      inner.emit('connection', tlsSocket);
      return;
    }
    const up = track(net.connect(port, host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    }));
    up.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    socket.on('close', () => up.destroy());
  });
  outer.on('clientError', (_e, s) => s.destroy());

  return new Promise((resolve, reject) => {
    outer.once('error', reject);
    outer.listen(0, '127.0.0.1', () => {
      const { port } = outer.address();
      resolve({
        proxyUrl: `http://127.0.0.1:${port}`,
        close: () => {
          for (const s of sockets) s.destroy();
          outer.close();
          inner.close();
        },
      });
    });
  });
}

function defaultConnect(target) {
  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  if (target.protocol === 'https:') return tls.connect({ host: target.hostname, port, servername: target.hostname, ALPNProtocols: ['http/1.1'] });
  return net.connect(port, target.hostname);
}
