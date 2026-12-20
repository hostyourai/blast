import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';

export const FAKE_KEY = 'hyai-rt-REPLACE_ME';

export function fixtureRows() {
  const file = new URL('./fixtures/models.json', import.meta.url);
  return JSON.parse(fs.readFileSync(file, 'utf8')).data;
}

/** A throwaway HOME. The file keystore is forced so the real keychain is never touched. */
export function tempEnv(extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-test-'));
  // HYAI_T3_APP=browser: a test never opens the T3 Code app installed on the machine running it.
  // BLAST_NO_LINK=1: nor sets up the blast:// link (link.js) on it.
  return { HOME: home, PATH: '', HYAI_KEYSTORE: 'file', HYAI_T3_APP: 'browser', BLAST_NO_LINK: '1', ...extra };
}

export function cleanup(env) {
  fs.rmSync(env.HOME, { recursive: true, force: true });
}

/** Collects what a command writes. */
export function sink() {
  const chunks = [];
  return { write: (text) => chunks.push(String(text)), text: () => chunks.join('') };
}

/** Every file under a directory, as { path, content }. */
export function allFiles(dir) {
  const found = [];
  if (!fs.existsSync(dir)) return found;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...allFiles(full));
    else found.push({ path: full, content: fs.readFileSync(full, 'utf8') });
  }
  return found;
}

/**
 * A tiny local router. Answers GET {prefix}/models for the accepted key and
 * records every request it sees. The prefix is /api/v1 like HostYourAI, or
 * /v1 like a router of your own (hyai-route). `me` is the body of a team
 * router's GET /api/me (the key's own access); without it /api/me is a 404.
 * `blast` is the body of GET {prefix}/blast/me (the seats of the key); without
 * it Blast is not on there and both Blast paths are a 404. `device` switches the browser sign-in
 * on (POST /api/device/code and /api/device/token): the approval hands out the accepted key.
 * `chat` answers POST {prefix}/chat/completions with { status, body } (blast fix's test request);
 * those requests are recorded with their headers.
 */
export async function mockRouter({ rows = fixtureRows(), acceptKey = FAKE_KEY, status = null, prefix = '/api/v1', me = null, blast = null, blastStatus = null, blastBody = null, device = false, chat = null } = {}) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const session = req.headers['x-blast-session'];
    const machine = req.headers['x-blast-machine'];
    const completion = req.method === 'POST' && req.url === `${prefix}/chat/completions`;
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization || null, ...(session ? { session } : {}), ...(machine ? { machine } : {}), ...(body ? { body } : {}), ...(completion && chat ? { headers: { ...req.headers } } : {}) });
    res.setHeader('content-type', 'application/json');
    if (device && req.method === 'POST' && req.url === '/api/device/code') {
      res.writeHead(200);
      res.end(JSON.stringify({ device_code: 'hyd-PLACEHOLDER', user_code: 'BCDF-GHJK', expires_in: 600, interval: 5 }));
    } else if (device && req.method === 'POST' && req.url === '/api/device/token') {
      res.writeHead(200);
      res.end(JSON.stringify({ key: acceptKey, key_name: 'blast on test-host', user: 'Test User' }));
    } else if (status) {
      res.writeHead(status);
      res.end(JSON.stringify({ error: { message: 'mock' } }));
    } else if (req.headers.authorization !== `Bearer ${acceptKey}`) {
      res.writeHead(401);
      res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
    } else if (req.method === 'GET' && req.url === `${prefix}/models`) {
      res.writeHead(200);
      res.end(JSON.stringify({ object: 'list', data: rows }));
    } else if (req.method === 'GET' && req.url === `${prefix}/blast/me` && blastStatus) {
      // `blastStatus`: the seat lookup fails this way (a 5xx, an overloaded proxy).
      res.writeHead(blastStatus);
      res.end(JSON.stringify(blastBody || { error: { message: 'mock' } }));
    } else if (req.method === 'GET' && req.url === `${prefix}/blast/me` && blast) {
      res.writeHead(200);
      res.end(JSON.stringify(blast));
    } else if (req.method === 'POST' && req.url === `${prefix}/blast/runs/end` && blast) {
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
    } else if (completion && chat) {
      res.writeHead(chat.status || 200);
      res.end(JSON.stringify(chat.body || {}));
    } else if (req.method === 'GET' && req.url === '/api/me' && me) {
      res.writeHead(200);
      res.end(JSON.stringify(me));
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}${prefix}`,
    root: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** A stand-in agent program in the throwaway HOME: prints a version and exits. */
export function fakeBin(env, name = 'opencode', version = '1.2.3') {
  const dir = path.join(env.HOME, 'bin');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  return bin;
}

/** A spawn that records what it was asked to start and lets the child exit at once. */
export function recordSpawn(status = 0) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit('exit', status, null));
    return child;
  };
  return { calls, spawnImpl };
}
