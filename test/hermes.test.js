import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { run } from '../src/commands/code.js';
import { adapterNames } from '../src/adapters/index.js';
import { HELP } from '../src/commands/help.js';
import { VERSION } from '../src/version.js';
import { UserError } from '../src/errors.js';
import { AGENT_KEY, buildConfig, findBinary, isSession, parseVersion, prepareLaunch, relayPort, sessionArgs, startSession } from '../src/adapters/hermes.js';
import { ownerProblem, peerUid, routerTarget, startPassthroughRelay, startRouterRelay, uidFromLsof, uidFromProcNet, uidViaLsof } from '../src/router-relay.js';
import { RELAY_HEADER, startLaneRelay } from '../src/lane-relay.js';
import { startSeatRelay } from '../src/seat-relay.js';
import { FAKE_KEY, allFiles, cleanup, fixtureRows, mockRouter, sink, tempEnv } from './helpers.js';

// Hermes Agent (29 Nov 2026): `hyai run hermes` starts Hermes on the user's own
// Hermes home and passes the router for the session only: `--provider custom --base-url` on a
// relay hyai runs on 127.0.0.1, which adds the router key. Hermes runs every session in a shared
// background gateway that does not inherit the client's environment, and it records its own
// command line in ~/.hermes/spawn-ledger.json, so the key can travel in neither.

function fakeBin(env, name, output = '') {
  const dir = path.join(env.HOME, 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!/bin/sh\n${output ? `echo "${output}"\n` : ''}exit 0\n`, { mode: 0o755 });
  env.PATH = [dir, env.PATH].filter(Boolean).join(path.delimiter);
  return bin;
}

/** An upstream that records what it gets and answers a small event stream. */
async function upstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(req.url.endsWith('/missing') ? 404 : 200, { 'content-type': 'text/event-stream', 'x-request-id': 'r-1' });
      res.write('data: one\n\n');
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { seen, base: `http://127.0.0.1:${server.address().port}/api/v1`, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('hermes is an agent of hyai run, and in the help', () => {
  assert.ok(adapterNames().includes('hermes'));
  assert.match(HELP, /hyai run hermes {3,}the same in Hermes Agent/);
});

test('the relay adds the router key and who is calling; a caller without the agent\'s key gets nothing', async () => {
  const up = await upstream();
  const relay = await startRouterRelay({ baseUrl: up.base, key: FAKE_KEY, agentKey: 'session-token', headers: { 'User-Agent': 'hermes-agent/1 (hyai-code/1)', 'x-hyai-launch': 'L-1' } });
  try {
    assert.match(relay.base, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    const refused = await fetch(`${relay.base}/chat/completions`, { method: 'POST', headers: { Authorization: 'Bearer wrong' }, body: '{}' });
    assert.equal(refused.status, 401);
    const none = await fetch(`${relay.base}/models`);
    assert.equal(none.status, 401);
    assert.equal(up.seen.length, 0, 'nothing reaches the router without the agent\'s key');

    const res = await fetch(`${relay.base}/chat/completions?x=1`, {
      method: 'POST',
      headers: { Authorization: 'Bearer session-token', 'Content-Type': 'application/json', 'User-Agent': 'OpenAI/Python 2.54.0', traceparent: '00-abc-def-01', Cookie: 'a=b', 'x-stainless-os': 'MacOS' },
      body: '{"model":"hyai/auto","stream":true}',
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    assert.equal(res.headers.get('x-request-id'), 'r-1');
    assert.equal(await res.text(), 'data: one\n\ndata: [DONE]\n\n');
    const [got] = up.seen;
    assert.equal(got.method, 'POST');
    assert.equal(got.url, '/api/v1/chat/completions?x=1', 'the router\'s own path, whatever its prefix');
    assert.equal(got.headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.equal(got.headers['user-agent'], 'hermes-agent/1 (hyai-code/1)');
    assert.equal(got.headers['x-hyai-launch'], 'L-1');
    assert.equal(got.headers.traceparent, '00-abc-def-01', 'the trace goes on');
    assert.equal(got.headers['content-type'], 'application/json');
    assert.equal(got.headers.cookie, undefined);
    assert.equal(got.headers['x-stainless-os'], undefined);
    assert.equal(got.body, '{"model":"hyai/auto","stream":true}');

    // The router's own status comes back as it is.
    const missing = await fetch(`${relay.base}/missing`, { headers: { Authorization: 'Bearer session-token' } });
    assert.equal(missing.status, 404);
    // Hermes probes other paths on the host (an Ollama check, /api/v1/models): they stay here.
    const before = up.seen.length;
    for (const probe of ['/api/show', '/api/v1/models', '/v1/../admin', '/']) {
      const out = await fetch(`${new URL(relay.base).origin}${probe}`, { method: 'POST', headers: { Authorization: 'Bearer session-token' }, body: '{}' });
      assert.equal(out.status, 404, probe);
    }
    assert.equal(up.seen.length, before);
  } finally {
    await relay.close();
    await up.close();
  }
  await assert.rejects(fetch(`${relay.base}/models`), 'closed with the session');
});

test('the relay takes the port it is asked for, and another one when that is taken', async () => {
  const up = await upstream();
  const first = await startRouterRelay({ baseUrl: up.base, key: FAKE_KEY, agentKey: 't', port: 0 });
  const second = await startRouterRelay({ baseUrl: up.base, key: FAKE_KEY, agentKey: 't', port: first.port });
  try {
    assert.notEqual(second.port, first.port);
    assert.equal(second.preferred, false);
    assert.equal(first.preferred, true);
  } finally {
    await first.close();
    await second.close();
    await up.close();
  }
});

// Codex 2: what Hermes holds is no credential. Its --api-key is in `ps` and in Hermes's own
// spawn ledger, so the relay serves only a connection from a process of this same user.
test('the relay serves only this user\'s processes: another owner, or one it cannot tell, gets nothing', async () => {
  const up = await upstream();
  const auth = { Authorization: `Bearer ${AGENT_KEY}` };
  try {
    for (const owner of [process.getuid() + 1, null]) {
      const relay = await startRouterRelay({ baseUrl: up.base, key: FAKE_KEY, agentKey: AGENT_KEY, ownerOf: async () => owner });
      try {
        const res = await rawRequest(relay.port, { method: 'POST', path: '/v1/chat/completions', headers: auth, body: '{}' });
        assert.equal(res.status, 403, String(owner));
        assert.ok(!res.text.includes(FAKE_KEY));
      } finally {
        await relay.close();
      }
    }
    assert.equal(up.seen.length, 0, 'nothing reached the router');
    // The real check, on a connection from this process: it is ours.
    const relay = await startRouterRelay({ baseUrl: up.base, key: FAKE_KEY, agentKey: AGENT_KEY });
    try {
      assert.equal((await rawRequest(relay.port, { headers: auth })).status, 200);
    } finally {
      await relay.close();
    }
  } finally {
    await up.close();
  }
});

test('peerUid reads the owner of the other end; the parsers take only the exact connection', async () => {
  const proc = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:4E21 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1001        0 1 1',
    '   1: 0100007F:D431 0100007F:4E21 01 00000000:00000000 00:00000000 00000000  1000        0 2 1',
  ].join('\n');
  assert.equal(uidFromProcNet(proc, 0xD431, 0x4E21), 1000);
  assert.equal(uidFromProcNet(proc, 0x4E21, 0xD431), 1001);
  assert.equal(uidFromProcNet(proc, 1, 0x4E21), null);
  const lsof = 'p10\nu501\nf13\nn127.0.0.1:54321->127.0.0.1:20001\np11\nu502\nf9\nn127.0.0.1:20001->127.0.0.1:54321\n';
  assert.equal(uidFromLsof(lsof, 54321, 20001), 501);
  assert.equal(uidFromLsof(lsof, 20001, 54321), 502);
  assert.equal(uidFromLsof(lsof, 5432, 20001), null);
  if (process.platform !== 'linux' && process.platform !== 'darwin') return;
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const accepted = new Promise((resolve) => server.once('connection', resolve));
  const client = net.connect(server.address().port, '127.0.0.1');
  try {
    assert.equal(await peerUid(await accepted), process.getuid());
  } finally {
    client.destroy();
    server.close();
  }
});

// lsof exits 1 when it met any error, also when it did list the connection, and without -b it waits
// on a network drive that is slow to answer (24 Dec 2026): both made blast refuse the user's own agent.
test('uidViaLsof takes the answer lsof gave, whatever its exit code, and nothing else', async () => {
  const dir = tempEnv().HOME;
  const fakeLsof = (name, lines, code) => {
    const bin = path.join(dir, name);
    fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > '${bin}.args'\necho "lsof: WARNING: can't stat() smbfs file system" >&2\ncat <<'END'\n${lines.join('\n')}\nEND\nexit ${code}\n`, { mode: 0o755 });
    return bin;
  };
  const mine = 'n127.0.0.1:54321->127.0.0.1:20001';
  const found = fakeLsof('found', ['p10', 'u501', 'f13', mine], 1);
  assert.equal(await uidViaLsof(54321, 20001, found), 501);
  assert.equal(await uidViaLsof(54321, 20001, fakeLsof('clean', ['p10', 'u501', 'f13', mine], 0)), 501);
  assert.equal(await uidViaLsof(54321, 20001, fakeLsof('other-user', ['p10', 'u502', 'f13', mine], 1)), 502, 'the owner lsof names, not ours');
  assert.equal(await uidViaLsof(54321, 20001, fakeLsof('other-connection', ['p10', 'u501', 'f13', 'n127.0.0.1:54322->127.0.0.1:20001'], 1)), null);
  assert.equal(await uidViaLsof(54321, 20001, fakeLsof('no-owner', ['p10', 'u501', 'f3', 'n127.0.0.1:1->127.0.0.1:2', 'p11', 'f13', mine], 1)), null, 'never the owner of the process before it');
  assert.equal(await uidViaLsof(54321, 20001, fakeLsof('nothing', [], 1)), null);
  assert.equal(await uidViaLsof(54321, 20001, path.join(dir, 'no-such-lsof')), null);
  // -b: no stat() on a mounted drive that may hang; -w: no warnings about what -b leaves out.
  const args = fs.readFileSync(`${found}.args`, 'utf8').split('\n');
  assert.ok(args.includes('-b') && args.includes('-w'), args.join(' '));
});

test('every relay refuses an owner it cannot find, and does not call it another user', async () => {
  assert.equal(ownerProblem(501, 501, 'blast'), null);
  assert.match(ownerProblem(null, 501, 'blast'), /Restart the agent/, 'a refused connection stays refused');
  assert.match(ownerProblem(502, 501, 'blast'), /blast session of another user/);
  const token = 'relay-token';
  const base = 'http://127.0.0.1:9/api/v1';
  const start = {
    router: (ownerOf) => startRouterRelay({ baseUrl: base, key: FAKE_KEY, agentKey: token, ownerOf }),
    passthrough: (ownerOf) => startPassthroughRelay({ baseUrl: base, key: FAKE_KEY, ownerOf }),
    seat: (ownerOf) => startSeatRelay({ baseUrl: base, key: FAKE_KEY, agentKey: token, seatModels: ['m'], ownerOf }),
    lane: (ownerOf) => startLaneRelay({ seatBase: base, key: FAKE_KEY, seatModels: ['m'], fallback: 'm', token, ownerOf }),
  };
  for (const [name, relayWith] of Object.entries(start)) {
    for (const [owner, text] of [[null, /could not check/], [process.getuid() + 1, /another user/]]) {
      const relay = await relayWith(async () => owner);
      try {
        const res = await rawRequest(relay.port, { headers: { authorization: `Bearer ${token}`, [RELAY_HEADER]: token } });
        assert.equal(res.status, 403, `${name} ${owner}`);
        assert.match(res.text, text, `${name} ${owner}`);
        if (owner === null) assert.doesNotMatch(res.text, /another user/, name);
      } finally {
        await relay.close();
      }
    }
  }
});

test('relayPort: one port per router and user, so a session can be continued on the same address', () => {
  const a = relayPort('https://acme.route.hostyourai.com/v1', 501);
  assert.equal(a, relayPort('https://acme.route.hostyourai.com/v1', 501));
  assert.notEqual(a, relayPort('https://hostyourai.com/api/v1', 501));
  assert.notEqual(a, relayPort('https://acme.route.hostyourai.com/v1', 502), 'two users on one machine');
  assert.ok(a >= 20000 && a < 60000);
});

test('startSession: no salt, no version spawn; the relay gets the router, its port, the launch id', async () => {
  const env = tempEnv();
  try {
    let asked = null;
    const config = buildConfig({ baseUrl: 'https://r.example/v1', model: 'm' });
    const telemetry = { on: true, launchId: 'L-9' };
    const relay = await startSession({ bin: '/nowhere/hermes', config, key: FAKE_KEY, args: [], env, telemetry, relayImpl: async (o) => { asked = o; return { base: 'x' }; } });
    assert.deepEqual(relay, { base: 'x' });
    assert.equal(asked.agentKey, AGENT_KEY);
    assert.ok(!AGENT_KEY.includes(FAKE_KEY));
    assert.equal(asked.port, relayPort('https://r.example/v1', process.getuid()));
    assert.equal(asked.headers['x-hyai-launch'], 'L-9');
    assert.equal(asked.headers['User-Agent'], `hermes-agent/unknown (hyai-code/${VERSION})`);
    assert.deepEqual(allFiles(env.HOME), [], 'nothing written');
    await assert.rejects(startSession({ bin: '/bin/hermes', config, key: FAKE_KEY, args: ['--tui'], env, relayImpl: async () => assert.fail('nothing starts before the refusal') }), UserError);
    await assert.rejects(startSession({ bin: '/bin/hermes', config, key: FAKE_KEY, args: ['doctor'], env, relayImpl: async () => assert.fail('no relay for a command') }), UserError);
  } finally {
    cleanup(env);
  }
});

test('parseVersion: Hermes names a calendar version, a tag or only a commit', () => {
  assert.equal(parseVersion('Hermes Agent vgit.7bdd2f4 (2026.9.24) · stable · local 7bdd2f4eee06\nPython: 3.14.6'), '2026.9.24');
  assert.equal(parseVersion('Hermes Agent v0.21.0'), '0.21.0');
  assert.equal(parseVersion('Hermes Agent vunknown'), null);
  assert.equal(parseVersion(''), null);
});

test('findBinary: HYAI_AGENT_BIN, then PATH, then the installer\'s folder', () => {
  const env = tempEnv();
  try {
    assert.equal(findBinary(env), null);
    const local = path.join(env.HOME, '.local', 'bin');
    fs.mkdirSync(local, { recursive: true });
    fs.writeFileSync(path.join(local, 'hermes'), '#!/bin/sh\n', { mode: 0o755 });
    assert.equal(findBinary(env), path.join(local, 'hermes'));
    const onPath = fakeBin(env, 'hermes');
    assert.equal(findBinary(env), onPath);
    assert.equal(findBinary({ ...env, HYAI_AGENT_BIN: '/nowhere/hermes' }), null);
  } finally {
    cleanup(env);
  }
});

test('isSession: a chat is a session on the router; a command, --help, --version or an own provider is not', () => {
  for (const args of [[], ['chat'], ['chat', '-q', 'hi'], ['-c'], ['-c', 'my session'], ['--resume', 'latest'], ['-p', 'work'], ['--profile', 'work', 'chat'], ['--yolo'], ['-w'], ['--in', '/repo'], ['-m', 'hyai/auto'], ['--brand-new']]) {
    assert.equal(isSession(args), true, args.join(' '));
  }
  for (const args of [['model'], ['gateway', 'status'], ['config', 'set', 'a', 'b'], ['doctor'], ['-p', 'work', 'setup'], ['--version'], ['-V'], ['--help'], ['-h'], ['chat', '--help'], ['fix the bug'], ['--provider', 'anthropic'], ['chat', '--base-url', 'http://localhost:8000/v1']]) {
    assert.equal(isSession(args), false, args.join(' '));
  }
});

// Codex 17: options and their values are read once, so a prompt is never taken for an option.
test('sessionArgs: an option\'s value is never read as an option or as the command', () => {
  const relay = { base: 'http://127.0.0.1:41000/v1' };
  const ours = ['chat', '--cli', '--provider', 'custom', '--base-url', relay.base, '--api-key', AGENT_KEY, '--model', 'm'];
  assert.equal(isSession(['-q', '--provider']), true, 'the prompt "--provider" is no provider of the user\'s');
  assert.deepEqual(sessionArgs(['-q', '--provider'], { relay, model: 'm' }), [...ours, '-q', '--provider']);
  assert.deepEqual(sessionArgs(['-q', '--profile'], { relay, model: 'm' }), [...ours, '-q', '--profile'], '-q keeps its value; no profile is moved');
  assert.deepEqual(sessionArgs(['-q', 'doctor'], { relay, model: 'm' }), [...ours, '-q', 'doctor'], 'a prompt is not the command');
  assert.deepEqual(sessionArgs(['-m', '-c'], { relay, model: 'm' }), [...ours.slice(0, -2), '-m', '-c'], 'a model value is not a resume');
  assert.deepEqual(sessionArgs(['--oneshot', '-q', 'hi'], { relay, model: 'm' }), [...ours, '--oneshot', '-q', 'hi']);
  assert.throws(() => sessionArgs(['--oneshot', 'summarise'], { relay, model: 'm' }), (e) => e instanceof UserError && /-q "summarise" --oneshot/.test(e.message));
});

test('sessionArgs: the router for this session only, on the classic interface', () => {
  const relay = { base: 'http://127.0.0.1:41000/v1' };
  const ours = ['chat', '--cli', '--provider', 'custom', '--base-url', relay.base, '--api-key', AGENT_KEY];
  assert.deepEqual(sessionArgs([], { relay, model: 'hyai/auto' }), [...ours, '--model', 'hyai/auto']);
  assert.deepEqual(sessionArgs(['chat', '-q', 'fix it', '--oneshot'], { relay, model: 'hyai/auto' }), [...ours, '--model', 'hyai/auto', '-q', 'fix it', '--oneshot']);
  // The user's own model, on the router.
  assert.deepEqual(sessionArgs(['-m', 'nvidia/GLM-5.3-NVFP4', '--reasoning', 'high'], { relay, model: 'hyai/auto' }), [...ours, '-m', 'nvidia/GLM-5.3-NVFP4', '--reasoning', 'high']);
  assert.deepEqual(sessionArgs(['--model=x'], { relay, model: 'hyai/auto' }), [...ours, '--model=x']);
  // An earlier session keeps the model it was started on; Hermes refuses a changed one.
  assert.deepEqual(sessionArgs(['-c'], { relay, model: 'hyai/auto' }), [...ours, '-c']);
  assert.deepEqual(sessionArgs(['--resume', 'latest'], { relay, model: 'hyai/auto' }), [...ours, '--resume', 'latest']);
  // A profile is chosen before the command.
  assert.deepEqual(sessionArgs(['-p', 'work', '--yolo'], { relay, model: 'm' }), ['-p', 'work', ...ours, '--model', 'm', '--yolo']);
  assert.deepEqual(sessionArgs(['--profile=work', 'chat'], { relay, model: 'm' }), ['--profile=work', ...ours, '--model', 'm']);
  // An option hyai does not know stays an option of the session.
  assert.deepEqual(sessionArgs(['--brand-new=value', '--worktree'], { relay, model: 'm' }), [...ours, '--model', 'm', '--brand-new=value', '--worktree']);
});

test('sessionArgs: anything but a session answers in one line: run hermes directly', () => {
  const relay = { base: 'http://127.0.0.1:41000/v1' };
  for (const args of [['gateway', 'status'], ['--provider', 'anthropic'], ['chat', '--base-url', 'http://localhost:8000/v1'], ['--version'], ['fix the bug'], ['-p', 'work', 'setup']]) {
    assert.throws(() => sessionArgs(args, { relay, model: 'm' }), (e) => e instanceof UserError && !e.message.includes('\n') && e.message.includes(`run \`hermes ${args.join(' ')}\` directly`), args.join(' '));
  }
  assert.throws(() => sessionArgs(['--tui'], { relay, model: 'm' }), (e) => e instanceof UserError && /classic interface/.test(e.message));
  assert.throws(() => sessionArgs(['-z', 'summarise'], { relay, model: 'm' }), (e) => e instanceof UserError && /-q "summarise" --oneshot/.test(e.message));
});

test('prepareLaunch: the key is in no argument and no variable; a fresh Hermes finds a provider', () => {
  const config = buildConfig({ baseUrl: 'https://r.example/v1', model: 'hyai/auto' });
  assert.deepEqual(config, { baseUrl: 'https://r.example/v1', model: 'hyai/auto' });
  const relay = { base: 'http://127.0.0.1:41000/v1', preferred: true };
  const launch = prepareLaunch({ bin: '/bin/hermes', config, key: FAKE_KEY, args: ['--yolo'], env: { HOME: '/h', HYAI_API_KEY: FAKE_KEY, OTHER: '1' }, relay });
  assert.equal(launch.command, '/bin/hermes');
  assert.ok(!launch.args.join(' ').includes(FAKE_KEY));
  assert.equal(launch.args[launch.args.indexOf('--api-key') + 1], AGENT_KEY);
  assert.equal(launch.env.HYAI_API_KEY, undefined, 'Hermes never needs the router key, so it is not in its environment');
  assert.equal(launch.env.OTHER, '1');
  // Without ~/.hermes/config.yaml Hermes stops with "isn't configured yet" unless OPENAI_BASE_URL is set.
  assert.equal(launch.env.OPENAI_BASE_URL, relay.base);
  assert.equal(launch.configFile, null);
  assert.equal(launch.notes.length, 1);
  assert.match(launch.notes[0], /your own Hermes config/);
  for (const again of [[], ['-c'], ['--resume', 'latest']]) {
    const taken = prepareLaunch({ bin: '/bin/hermes', config, key: FAKE_KEY, args: again, env: { HOME: '/h' }, relay: { ...relay, preferred: false } });
    assert.equal(taken.notes.length, 2);
    assert.match(taken.notes[1], /another hyai run hermes/);
  }
});

test('hyai run hermes: Hermes on the user\'s own home, the router through the relay for the session only', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    // The engineer's own Hermes: a config with their own provider, a fallback, an MCP server, and secrets.
    const home = path.join(env.HOME, '.hermes');
    fs.mkdirSync(home, { recursive: true });
    const ownFiles = {
      'config.yaml': 'model:\n  provider: anthropic   # mine\n  default: claude-sonnet-5\nfallback_providers:\n  - provider: anthropic\nmcp_servers:\n  jira:\n    command: jira-mcp\n',
      '.env': 'ANTHROPIC_API_KEY=own-secret\n',
    };
    for (const [name, text] of Object.entries(ownFiles)) fs.writeFileSync(path.join(home, name), text);
    const bin = fakeBin(env, 'hermes', 'Hermes Agent vgit.7bdd2f4 (2026.9.24)');
    const calls = [];
    let through = null;
    const spawnImpl = (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.kill = () => {};
      // While Hermes runs, its gateway reaches the router through the relay with the session token.
      const base = args[args.indexOf('--base-url') + 1];
      const token = args[args.indexOf('--api-key') + 1];
      fetch(`${base}/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: '{}' })
        .then((res) => { through = { base, status: res.status }; })
        .catch((e) => { through = { error: e.message }; })
        .finally(() => child.emit('exit', 0, null));
      return child;
    };
    const err = sink();
    assert.equal(await run(['hermes', '--yolo'], { env, err, spawnImpl }), 0);
    const call = calls[0];
    assert.equal(call.command, bin);
    assert.deepEqual(call.args.slice(0, 4), ['chat', '--cli', '--provider', 'custom']);
    assert.equal(call.args.at(-1), '--yolo');
    assert.ok(call.args.includes('--model'));
    assert.ok(!call.args.join(' ').includes(FAKE_KEY), 'the router key is not on the command line');
    assert.ok(!Object.values(call.options.env).includes(FAKE_KEY), 'nor in Hermes\'s environment');
    assert.match(through.base, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    const routed = router.seen.find((r) => r.method === 'POST');
    assert.equal(routed.url, '/api/v1/chat/completions');
    assert.equal(routed.authorization, `Bearer ${FAKE_KEY}`, 'the relay adds the key');
    await assert.rejects(fetch(`${through.base}/models`), 'the relay stops with the session');
    for (const [name, text] of Object.entries(ownFiles)) assert.equal(fs.readFileSync(path.join(home, name), 'utf8'), text, `${name} is byte for byte the user's`);
    assert.deepEqual(fs.readdirSync(home).sort(), ['.env', 'config.yaml'], 'nothing added to ~/.hermes');
    for (const f of allFiles(env.HOME)) assert.ok(!f.content.includes(FAKE_KEY), `no key in ${f.path}`);
    assert.match(err.text(), /Hermes Agent on model/);
    assert.match(err.text(), /your own Hermes config/);
  } finally {
    await router.close();
    cleanup(env);
  }
});

test('hyai run hermes with anything but a session: one line, nothing started, no relay left', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    fakeBin(env, 'hermes');
    const calls = [];
    const spawnImpl = (...a) => { calls.push(a); const c = new EventEmitter(); c.kill = () => {}; setImmediate(() => c.emit('exit', 0, null)); return c; };
    for (const args of [['gateway', 'status'], ['fix the bug'], ['--provider', 'anthropic'], ['--version']]) {
      const err = sink();
      await assert.rejects(run(['hermes', ...args], { env, err, spawnImpl }), (e) => e instanceof UserError && e.message.includes(`run \`hermes ${args.join(' ')}\` directly`));
      assert.doesNotMatch(err.text(), /on model|usable models/, args.join(' '));
    }
    assert.equal(calls.length, 0, 'Hermes is not started');
  } finally {
    await router.close();
    cleanup(env);
  }
});

// Codex 13: the relay lives from its start to Hermes's exit, also when the board refuses the launch.
test('hyai run hermes --private: the board not answering stops the launch and closes the relay', async () => {
  const env = tempEnv({ HYAI_BASE_URL: 'https://acme.route.hostyourai.com/v1', HYAI_API_KEY: 'hyr-test-not-a-real-key-0000000000' });
  try {
    fakeBin(env, 'hermes');
    const fetchImpl = async (url) => {
      const u = String(url);
      const ok = (body) => ({ ok: true, status: 200, json: async () => body });
      if (u.endsWith('/api/me')) return ok({ keys: [{ prefix: 'hyr-test', board: 'live' }] });
      if (u.endsWith('/models')) return ok({ data: fixtureRows() });
      if (u.includes('/api/board')) throw new Error('connect ECONNREFUSED');
      return { ok: false, status: 404, json: async () => ({}) };
    };
    let relay = null;
    const realListen = net.Server.prototype.listen;
    net.Server.prototype.listen = function patched(...a) {
      this.once('listening', () => { relay = this; });
      return realListen.apply(this, a);
    };
    try {
      await assert.rejects(run(['hermes', '--private'], { env, err: sink(), fetchImpl, spawnImpl: () => assert.fail('Hermes is not started') }), (e) => e instanceof UserError && /kept off the team board/.test(e.message));
    } finally {
      net.Server.prototype.listen = realListen;
    }
    assert.ok(relay, 'a relay was started');
    assert.equal(relay.listening, false, 'and is closed again');
  } finally {
    cleanup(env);
  }
});

test('hyai run hermes without Hermes: how to install it', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    await assert.rejects(run(['hermes'], { env, err: sink() }), (e) => e instanceof UserError && e.exitCode === 127 && /Hermes Agent is not installed/.test(e.message) && /hermes-agent\.nousresearch\.com\/install\.sh/.test(e.message));
  } finally {
    await router.close();
    cleanup(env);
  }
});

test('the relay answers the router being away with a gateway error, and stays up', async () => {
  const relay = await startRouterRelay({ baseUrl: 'http://127.0.0.1:9/v1', key: FAKE_KEY, agentKey: 't' });
  try {
    const res = await fetch(`${relay.base}/models`, { headers: { Authorization: 'Bearer t' } });
    assert.equal(res.status, 502);
    assert.match((await res.json()).error.message, /router/);
    assert.ok(!JSON.stringify(await (await fetch(`${relay.base}/models`, { headers: { Authorization: 'Bearer t' } })).json()).includes(FAKE_KEY));
  } finally {
    await relay.close();
  }
  assert.equal(typeof VERSION, 'string');
});

// R2 and R3: the address the key is sent to.
test('routerTarget: only the router\'s own origin and its own /v1, whatever the path says', () => {
  const bases = ['https://r.example/v1', 'https://r.example/api/v1', 'https://r.example', 'https://r.example/', 'http://127.0.0.1:8080'];
  for (const base of bases) {
    const prefix = new URL(base).pathname.replace(/\/+$/, '');
    assert.equal(routerTarget(base, '/v1/chat/completions?a=1').href, `${new URL(base).origin}${prefix}/chat/completions?a=1`, base);
    const refused = [
      '/v1//evil.example/x', '/v1/\\evil.example/x', '/v1\\..\\api', '//evil.example/v1/x', 'http://evil.example/v1/x', 'https://evil.example/v1/x',
      '/v1/..%2fapi/me', '/v1/..%2Fapi/me', '/v1/..%5capi/me', '/v1/..%5Capi/me', '/v1/%2e%2e/api/me', '/v1/%2E%2e/api/me', '/v1/../api/me', '/v1/./x', '/v1/x/..', '/v1/x/%2e',
      '/v1/a//b', '/v1/a%2f%2fb', '/v1/%', '/v1/a b', '/v1/a\tb', '/v1/x#f', '/V1/x', '/v1', '/api/me', '/', '',
    ];
    for (const asked of refused) assert.equal(routerTarget(base, asked), null, `${base} ${JSON.stringify(asked)}`);
    // Every address it does give is on the router's origin and under its own prefix.
    for (const asked of ['/v1/models', '/v1/models/zai-org/GLM-5.3', '/v1/@evil.example/x', '/v1/x:y/z', '/v1/a%20b', '/v1/x?next=//evil.example']) {
      const target = routerTarget(base, asked);
      if (target === null) continue;
      assert.equal(target.origin, new URL(base).origin, `${base} ${asked}`);
      assert.ok(target.pathname.startsWith(`${prefix}/`), `${base} ${asked}`);
    }
  }
});

function rawRequest(port, { method = 'GET', path: p = '/v1/models', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('the relay refuses: a bent path, another Host, a browser (Origin, preflight); the key goes nowhere', async () => {
  const up = await upstream();
  const relay = await startRouterRelay({ baseUrl: up.base, key: FAKE_KEY, agentKey: 'tok' });
  const auth = { Authorization: 'Bearer tok' };
  try {
    for (const p of ['/v1/..%2fapi/me', '/v1/..%5Capi/me', '/v1//evil.example/x', '/v1/%2e%2e/api/me', '/v1/a//b']) {
      const res = await rawRequest(relay.port, { path: p, headers: auth });
      assert.equal(res.status, 404, p);
    }
    // A name that points at 127.0.0.1 (rebinding): not this relay's address.
    for (const host of ['evil.example', `evil.example:${relay.port}`, '127.0.0.1:1', `localhost.evil.example:${relay.port}`]) {
      const res = await rawRequest(relay.port, { headers: { ...auth, Host: host } });
      assert.equal(res.status, 421, host);
    }
    // A web page: a preflight is never answered with permission, and a request that names an Origin is refused.
    const preflight = await rawRequest(relay.port, { method: 'OPTIONS', path: '/v1/chat/completions', headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization' } });
    assert.ok(preflight.status >= 400, String(preflight.status));
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
    assert.equal(preflight.headers['access-control-allow-headers'], undefined);
    const withToken = await rawRequest(relay.port, { method: 'OPTIONS', path: '/v1/chat/completions', headers: { ...auth, Origin: 'http://evil.example' } });
    assert.ok(withToken.status >= 400);
    const paged = await rawRequest(relay.port, { method: 'POST', path: '/v1/chat/completions', headers: { ...auth, Origin: 'http://evil.example', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(paged.status, 403);
    // A page's plain GET (an image, a no-cors fetch) names no Origin, but a browser marks it.
    const fetched = await rawRequest(relay.port, { headers: { ...auth, 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(fetched.status, 403);
    assert.equal(up.seen.length, 0, 'none of these reached the router');
    for (const res of [preflight, withToken, paged, fetched]) assert.ok(!res.text.includes(FAKE_KEY));
    // The agent's own request still goes through (Host 127.0.0.1:<port>, and localhost).
    assert.equal((await rawRequest(relay.port, { headers: auth })).status, 200);
    assert.equal((await rawRequest(relay.port, { headers: { ...auth, Host: `localhost:${relay.port}` } })).status, 200);
  } finally {
    await relay.close();
    await up.close();
  }
});

test('the relay drops the request to the router when the agent hangs up', async () => {
  let upstreamClosed = null;
  const gone = new Promise((resolve) => { upstreamClosed = resolve; });
  let reached = null;
  const arrived = new Promise((resolve) => { reached = resolve; });
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: one\n\n');
    reached();
    res.on('close', () => upstreamClosed(res.writableEnded));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const relay = await startRouterRelay({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, key: FAKE_KEY, agentKey: 'tok' });
  try {
    const req = http.request({ host: '127.0.0.1', port: relay.port, path: '/v1/chat/completions', method: 'POST', headers: { Authorization: 'Bearer tok' } });
    req.on('error', () => {});
    req.end('{}');
    await arrived;
    req.destroy();
    assert.equal(await gone, false, 'the router\'s answer was cut off, not left streaming');
    // And the relay still serves the next request.
    const next = http.request({ host: '127.0.0.1', port: relay.port, path: '/v1/models', headers: { Authorization: 'Bearer tok' } });
    const status = await new Promise((resolve, reject) => { next.on('response', (res) => { resolve(res.statusCode); res.destroy(); }); next.on('error', reject); next.end(); });
    assert.equal(status, 200);
  } finally {
    await relay.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

// 29 Nov 2026: Hermes ends with its own "hermes --resume <id>", which starts without the
// router. hyai prints the line that comes back through it.
test('the resume line goes through hyai run, for the session resumed or Hermes\'s latest here', async () => {
  const hermes = await import('../src/adapters/hermes.js');
  assert.equal(typeof hermes.resumeHint, 'function', 'the adapter says how to resume');
  const fresh = hermes.resumeHint({ args: [] });
  assert.match(fresh, /hyai run hermes --resume latest/);
  assert.match(fresh, /plain "hermes --resume" starts without the router/);
  assert.match(hermes.resumeHint({ args: ['--resume', 'local-1f3671d7ce2799a591c2'] }), /hyai run hermes --resume local-1f3671d7ce2799a591c2 /);
  assert.match(hermes.resumeHint({ args: ['--resume=local-abc'] }), /hyai run hermes --resume local-abc /);
  assert.match(hermes.resumeHint({ args: ['-p', 'work', 'chat'] }), /hyai run hermes -p work --resume latest/, 'the profile it ran in');
  assert.equal(hermes.resumeHint({ args: ['--version'] }), null, 'no session, no line');
  assert.equal(hermes.resumeHint({ args: ['--provider', 'openrouter'] }), null, 'not a session on the router');
  // What the line says is a command hyai run hermes takes.
  const relay = { base: 'http://127.0.0.1:20001/v1' };
  const line = hermes.resumeHint({ args: ['-p', 'work'] });
  const again = line.split('hyai run hermes ')[1].split('   ')[0].split(' ');
  assert.deepEqual(sessionArgs(again, { relay, model: 'glm' }), ['-p', 'work', 'chat', '--cli', '--provider', 'custom', '--base-url', relay.base, '--api-key', AGENT_KEY, '--resume', 'latest']);
});
