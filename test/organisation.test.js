import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { main } from '../src/cli.js';
import { listProfiles } from '../src/profiles.js';
import { setSetting } from '../src/settings.js';
import { cleanup, fakeBin, fixtureRows, sink, tempEnv } from './helpers.js';

const dummy = (host) => 'placeholder-' + host.split('.')[0];
const managed = { base_url: 'work.example/ui', team: 'Engineering', agent: 'pi' };
const locked = { ...managed, locked: ['base_url', 'team', 'agent'] };

// A virtual administrator file. No test reads real machine settings or opens a browser.
function machine(t, policy, permissions = {}) {
  if (process.getuid) t.mock.method(process, 'getuid', () => 501);
  const env = tempEnv();
  t.after(() => cleanup(env));
  const file = process.platform === 'darwin' ? '/Library/Application Support/HostYourAI/hyai.json' : '/etc/hyai/hyai.json';
  const dir = path.dirname(file);
  const local = { policy, calls: [], launched: [] };
  const { accessSync, lstatSync, readFileSync } = fs;
  t.mock.method(fs, 'accessSync', (p, ...args) => {
    if (p === file || p === dir) throw Object.assign(new Error(), { code: 'EACCES' });
    return accessSync(p, ...args);
  });
  t.mock.method(fs, 'lstatSync', (p, ...args) => {
    if (p !== file && p !== dir) return lstatSync(p, ...args);
    if (p === file && local.policy === null) throw Object.assign(new Error(), { code: 'ENOENT' });
    return { uid: 0, mode: 0o755, isFile: () => p === file, isDirectory: () => p === dir, ...permissions[p === file ? 'file' : 'dir'] };
  });
  t.mock.method(fs, 'readFileSync', (p, ...args) => {
    if (p !== file) return readFileSync(p, ...args);
    return typeof local.policy === 'string' ? local.policy : JSON.stringify(local.policy);
  });
  async function fetchImpl(url, options) {
    const host = new URL(url).hostname;
    const auth = options.headers.Authorization;
    local.calls.push({ url, team: options.body && JSON.parse(options.body).team,
      ...(auth && { correctKey: auth === 'Bearer ' + dummy(host) }) });
    if (url.endsWith('/code')) return Response.json({ device_code: 'placeholder', user_code: 'BCDF-GHJK' });
    if (url.endsWith('/token')) return Response.json({ key: dummy(host), team: 'Engineering', team_id: 'team_1' });
    if (url.endsWith('/models')) return Response.json({ data: fixtureRows() });
    return new Response('{}', { status: 404 });
  }
  function spawnImpl(bin) {
    local.launched.push(path.basename(bin));
    const child = new EventEmitter();
    setImmediate(() => child.emit('exit', 0));
    return child;
  }
  const unexpected = () => assert.fail('Unexpected prompt');
  const io = { env, interactive: true, out: sink(), err: sink(), ask: unexpected, askAddress: unexpected,
    openUrl: () => true, sleep: async () => {}, fetchImpl, spawnImpl, readManaged: () => null };
  return Object.assign(local, { env, io, run: (...args) => main(args, io) });
}

test('device login and default launch use the organisation router, team and agent without questions', async (t) => {
  const m = machine(t, locked);
  m.env.HYAI_BASE_URL = 'other.example';
  m.env.PATH = m.env.HOME;
  fs.writeFileSync(path.join(m.env.HOME, 'pi'), '', { mode: 0o700 });
  assert.equal(await m.run('login'), 0);
  assert.deepEqual(m.calls[0], { url: 'https://work.example/api/device/code', team: 'Engineering' });
  assert.doesNotMatch(m.io.out.text(), /choose the team/);
  assert.equal(await m.run('code'), 0);
  assert.equal(await m.run('run'), 0);
  assert.deepEqual(m.launched, ['pi', 'pi']);
  assert.ok(m.calls.every(({ url }) => url.startsWith('https://work.example/')));
});

test('a Windows Path still finds the managed agent', async (t) => {
  const m = machine(t, locked);
  m.env.Path = path.dirname(fakeBin(m.env, 'pi'));
  Object.defineProperty(m.env, 'PATH', { enumerable: false, get() { return this.Path; } });
  await m.run('login');
  assert.equal(await m.run('code'), 0);
  assert.deepEqual(m.launched, ['pi']);
});

test('a Windows Path still finds the agent on a computer nobody manages', async (t) => {
  const m = machine(t, null);
  m.env.Path = path.dirname(fakeBin(m.env, 'pi'));
  Object.defineProperty(m.env, 'PATH', { enumerable: false, get() { return this.Path; } });
  await m.run('login', '-r', 'work.example');
  assert.equal(await m.run('run', 'pi'), 0);
  assert.deepEqual(m.launched, ['pi']);
});

test('locked values reject writes and explicit overrides before a request, also under blast', async (t) => {
  const m = machine(t, locked);
  m.io.program = 'blast';
  for (const args of [['login', '-r', 'other.example'], ['run', 'codex'], ['config', 'set', 'team', 'Ops'],
    ['config', 'set', 'agent', 'claude'], ['config', 'unset', 'base_url']]) {
    await assert.rejects(m.run(...args), /^UserError: Your organisation manages \w+\.$/);
  }
  assert.equal(m.calls.length, 0);
  await m.run('login');
  assert.equal(m.calls[0].url, 'https://work.example/api/device/code');
});

test('personal values override defaults and config names their sources', async (t) => {
  const m = machine(t, managed);
  await m.run('config', 'set', 'agent', 'opencode');
  await m.run('config', 'set', 'team', 'Ops');
  m.env.HYAI_BASE_URL = 'personal.example';
  await m.run('config');
  assert.match(m.io.out.text(), /base_url = https:\/\/personal.example\/v1 .*HYAI_BASE_URL/);
  assert.match(m.io.out.text(), /agent = opencode .*personal/);
  await m.run('login', '--router', 'work.example');
  assert.equal(m.calls[0].team, 'Ops');
});

test('config, doctor and whoami identify managed settings before login', async (t) => {
  const m = machine(t, { ...managed, locked: ['team'] });
  for (const command of ['config', 'doctor', 'whoami']) {
    m.io.out = sink();
    await m.run(command);
    assert.match(m.io.out.text(), /base_url = https:\/\/work.example\/v1 .*organisation/);
    assert.match(m.io.out.text(), /team = Engineering .*organisation.*locked/);
    assert.match(m.io.out.text(), /agent = pi .*organisation/);
  }
});

test('a locked router selects its parked profile and preserves other sign-ins', async (t) => {
  const m = machine(t, {});
  await m.run('login', '-r', 'work.example');
  await m.run('login', '-r', 'other.example');
  m.calls.length = 0;
  await m.run('whoami');
  m.policy = { ...locked, team: 'team_1' };
  await m.run('whoami');
  assert.deepEqual(m.calls.map((c) => [c.url, c.correctKey]), [
    ['https://other.example/api/me', true], ['https://work.example/api/me', true],
  ]);
  assert.equal(listProfiles(m.env).find((p) => p.active).name, 'work.example/Engineering');
  await assert.rejects(m.run('login', '--use', '2'), /organisation manages base_url/);
  assert.equal(listProfiles(m.env).length, 2);
});

test('a new locked router never receives the old sign-in, even on the first account lookup', async (t) => {
  const m = machine(t, {});
  await m.run('login', '-r', 'other.example');
  m.policy = locked;
  m.calls.length = 0;
  await m.run('whoami');
  assert.equal(m.calls.length, 0);
  await m.run('login');
  assert.equal(listProfiles(m.env).length, 2);
});

test('an older router can offer a picker but cannot replace a locked team', async (t) => {
  const m = machine(t, { ...locked, team: 'Other' });
  await assert.rejects(m.run('login'), /organisation manages team/);
  assert.deepEqual(listProfiles(m.env), []);
});

for (const [label, permissions] of [
  ['user owned file', { file: { uid: 501 } }], ['user owned directory', { dir: { uid: 501 } }],
  ['group writable directory', { dir: { mode: 0o775 } }], ['world writable file', { file: { mode: 0o646 } }],
  ['linked file', { file: { isFile: () => false } }], ['linked directory', { dir: { isDirectory: () => false } }],
]) {
  test('doctor ignores and warns once for a ' + label, async (t) => {
    const m = machine(t, locked, permissions);
    await m.run('doctor');
    assert.equal(m.io.out.text().match(/hyai\.json/g)?.length, 1);
    assert.doesNotMatch(m.io.out.text(), /work\.example/);
  });
}

for (const bad of ['{', { api_key: 'private' }, { token: 'private' }, { agent: 'private' },
  { base_url: 'work.example/tenant/v1' }, { base_url: 'https://hostyourai.com/app' },
  { base_url: 'work.example/ui/account' }, { team: 'hys-placeholder' },
  { base_url: 'https://user:private@other.example' }, { locked: ['agent'] }, { locked: 'base_url' }]) {
  test('invalid policy is ignored as a whole without echoing ' + (typeof bad === 'string' ? 'JSON' : JSON.stringify(Object.keys(bad))), async (t) => {
    const m = machine(t, typeof bad === 'string' ? bad : { base_url: 'private.example', ...bad });
    await m.run('config', 'get', 'base_url');
    assert.equal(m.io.out.text(), 'https://hostyourai.com/api/v1\n');
    assert.match(m.io.err.text(), /^[^\n]*hyai\.json[^\n]*\n$/);
    assert.doesNotMatch(m.io.err.text(), /private/);
  });
}

test('a broken policy cannot redirect a previously locked sign-in via the shell', async (t) => {
  const m = machine(t, locked);
  await m.run('login');
  m.policy = '{';
  m.env.HYAI_BASE_URL = 'other.example';
  m.calls.length = 0;
  await m.run('whoami');
  assert.equal(m.calls.length, 0);
});

test('a pasted sign-in checks a locked ID against the router account', async (t) => {
  const m = machine(t, { ...locked, team: 'team_1' });
  m.io.ask = async () => 'placeholder';
  const fetch = m.io.fetchImpl;
  m.io.fetchImpl = (url, opts) => url.endsWith('/api/me') ? Response.json({
    user: { name: 'Ada' }, teams: [{ id: 'team_1', name: 'Engineering' }], keys: [{ access: { team: 'Engineering' } }],
  }) : fetch(url, opts);
  assert.equal(await m.run('login', '--key'), 0);
  assert.equal(await m.run('whoami'), 0);
});

test('a service account can sign in only for its own locked team', async (t) => {
  const m = machine(t, { ...locked, team: 'team_1' });
  m.io.ask = async () => 'placeholder';
  const fetch = m.io.fetchImpl;
  m.io.fetchImpl = (url, opts) => url.endsWith('/api/me') ? Response.json({
    user: null, role: 'member', name: 'bot', teams: [{ id: 'team_1', name: 'Engineering' }],
  }) : fetch(url, opts);
  assert.equal(await m.run('login', '--key'), 0);
  assert.equal(listProfiles(m.env)[0].team, 'Engineering');
  m.policy = { ...locked, team: 'Other' };
  await assert.rejects(m.run('login', '--key'), /organisation manages team/);
});

test('a board hook cannot use a locked sign-in on another host', async (t) => {
  const m = machine(t, locked);
  await m.run('login');
  m.calls.length = 0;
  Object.assign(m.env, { HYAI_BOARD_CARD: 'card', HYAI_BOARD_URL: 'https://other.example', HYAI_BOARD_NOTES: '1' });
  m.io.stdin = JSON.stringify({ hook_event_name: 'UserPromptSubmit' });
  await m.run('board', 'hook');
  assert.equal(m.calls.length, 0);
});

test('an unlocked organisation address still shows its source after the first login', async (t) => {
  const m = machine(t, managed);
  await m.run('login');
  await m.run('whoami');
  assert.match(m.io.out.text(), /base_url = https:\/\/work.example\/v1 .*organisation/);
});

test('an active personal default router wins over an unlocked organisation address at login', async (t) => {
  const m = machine(t, {});
  await m.run('login', '--router', 'hostyourai.com');
  m.policy = managed;
  m.calls.length = 0;
  await m.run('login');
  assert.equal(m.calls[0].url, 'https://hostyourai.com/api/device/code');
  assert.equal(m.calls[0].team, undefined);
});

test('a writable ACL overrides the Unix mode bits', async (t) => {
  const m = machine(t, locked);
  const access = fs.accessSync;
  t.mock.method(fs, 'accessSync', (file, mode) => mode === fs.constants.W_OK ? undefined : access(file, mode));
  await m.run('config', 'get', 'agent');
  assert.equal(m.io.out.text(), 'opencode\n');
});

test('setup signs in on the locked router when the old profile is unrelated', async (t) => {
  const m = machine(t, {});
  await m.run('login', '-r', 'other.example');
  m.policy = locked;
  m.calls.length = 0;
  m.env.PATH = m.env.HOME;
  fs.writeFileSync(path.join(m.env.HOME, 'pi'), '#!/bin/sh\necho 1.1.0\n', { mode: 0o700 });
  assert.equal(await m.run('setup'), 0);
  assert.equal(m.calls[0].url, 'https://work.example/api/device/code');
  assert.match(m.io.out.text(), /Router reachable and key accepted/);
});

test('a different router does not learn the organisation team', async (t) => {
  const m = machine(t, managed);
  await m.run('login', '-r', 'personal.example');
  assert.equal(m.calls[0].team, undefined);
});

test('an organisation default never redirects a shell credential with no router', async (t) => {
  const m = machine(t, managed);
  m.env.HYAI_API_KEY = 'placeholder';
  await m.run('whoami');
  assert.equal(m.calls.length, 0);
  m.env.HYAI_BASE_URL = 'work.example/v1';
  await m.run('whoami');
  assert.equal(m.calls.length, 0);
});

test('rejects credentials in a team setting before saving or displaying it', async (t) => {
  const m = machine(t, managed);
  for (const prefix of ['Bearer ', 'hys-', 'hyt-', 'hyl-', 'hyd-', 'hyst-', 'ghp_', 'glpat-', 'xoxb-', 'rk_live_']) {
    await assert.rejects(m.run('config', 'set', 'team', prefix + 'placeholder'), /credentials/);
  }
  assert.doesNotMatch(m.io.out.text(), /placeholder/);
});

test('without a managed agent a bare run keeps the usual usage error', async (t) => {
  const m = machine(t, {});
  await assert.rejects(m.run('run'), /Which agent/);
});

test('a personal team choice goes to a personally selected router', async (t) => {
  const m = machine(t, managed);
  await m.run('config', 'set', 'team', 'Ops');
  await m.run('login', '-r', 'personal.example');
  assert.equal(m.calls[0].team, 'Ops');
});

test('an explicit login address overrides an invalid shell default', async (t) => {
  const m = machine(t, managed);
  m.env.HYAI_BASE_URL = 'http://remote.example';
  await m.run('login', '-r', 'work.example');
  assert.equal(m.calls[0].url, 'https://work.example/api/device/code');
});

for (const [program, policy] of [['hyai', null], ['blast', { agent: 'pi' }]]) {
  test(program + ' refuses a shell redirect after the router lock disappears', async (t) => {
    const m = machine(t, locked);
    m.io.program = program;
    await m.run('login');
    m.policy = policy;
    m.calls.length = 0;
    m.env.HYAI_BASE_URL = 'other.example';
    await assert.rejects(m.run('models'), (e) => e.message.includes(program + ' login --router https://other.example/v1'));
    assert.equal(m.calls.length, 0);
    m.env.HYAI_API_KEY = dummy('other');
    assert.equal(await m.run('models'), 0);
    assert.equal(m.calls[0].correctKey, true);
  });
}

test('setup never forwards the new sign-in to the shell router during doctor', async (t) => {
  const m = machine(t, managed);
  m.env.HYAI_BASE_URL = 'other.example';
  assert.equal(await m.run('setup', '--router', 'work.example'), 1);
  assert.ok(m.calls.some((c) => c.url === 'https://work.example/v1/models' && c.correctKey));
  assert.ok(m.calls.every((c) => c.correctKey !== false));
  assert.match(m.io.out.text(), /^FAIL  .*hyai login --router https:\/\/other\.example\/v1/m);
});

test('a board hook stays silent after switching routers without policy', async (t) => {
  const m = machine(t, null);
  await m.run('login', '-r', 'work.example');
  Object.assign(m.env, { TMPDIR: m.env.HOME, HYAI_BOARD_CARD: 'card', HYAI_BOARD_URL: 'https://work.example' });
  m.io.stdin = JSON.stringify({ hook_event_name: 'UserPromptSubmit' });
  await m.run('board', 'hook');
  assert.equal(m.calls.at(-1).url, 'https://work.example/api/board/card/context');
  assert.equal(m.calls.at(-1).correctKey, true);
  await m.run('login', '-r', 'other.example');
  m.env.HYAI_BOARD_CARD = 'another';
  m.calls.length = 0;
  assert.equal(await m.run('board', 'hook'), 0);
  assert.equal(m.calls.length, 0);
});

test('a launch keeps its sign-in when another terminal switches during the account lookup', async (t) => {
  const m = machine(t, null);
  await m.run('login', '-r', 'work.example');
  await m.run('login', '-r', 'other.example');
  m.policy = locked;
  m.env.PATH = m.env.HOME;
  fs.writeFileSync(path.join(m.env.HOME, 'pi'), '', { mode: 0o700 });
  const fetch = m.io.fetchImpl;
  m.io.fetchImpl = async (url, opts) => {
    if (url.endsWith('/api/me')) {
      m.policy = null;
      await m.run('login', '--use', '2');
    }
    return fetch(url, opts);
  };
  m.calls.length = 0;
  assert.equal(await m.run('code'), 0);
  assert.equal(listProfiles(m.env).find((p) => p.active).name, 'other.example/Engineering');
  assert.deepEqual(m.calls.map((c) => [c.url, c.correctKey]), [
    ['https://work.example/api/me', true], ['https://work.example/v1/models', true],
  ]);
});

function fakeSpawn(t, run) {
  const mock = t.mock.method(childProcess, 'spawnSync', run);
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

test('doctor reports a stale keychain entry under a new router lock in one line', async (t) => {
  const m = machine(t, locked);
  let stored;
  fakeSpawn(t, (_, args, opts) => {
    if (args[0] === '-i') stored = opts.input.trim().split(' ').at(-1);
    if (args[0] === 'delete-generic-password') stored = null;
    return { status: stored ? 0 : 1, stdout: stored };
  });
  m.env.HYAI_KEYSTORE = 'keychain';
  await m.run('login');
  m.policy = { ...locked, base_url: 'other.example' };
  m.env.HYAI_KEYSTORE = 'file';
  await m.run('login');
  m.env.HYAI_KEYSTORE = 'keychain';
  m.calls.length = 0;
  m.io.out = sink();
  await m.run('doctor');
  assert.ok(m.calls.every((c) => c.correctKey === undefined));
  const failures = m.io.out.text().split('\n').filter((s) => /^FAIL  .*key/i.test(s));
  assert.equal(failures.length, 1);
  assert.match(failures[0], /hyai login --router https:\/\/other\.example\/v1/);
});

test('without a policy config leaves out an unset team even if the directory is writable', async (t) => {
  const m = machine(t, null, { dir: { mode: 0o777 } });
  await m.run('config');
  assert.doesNotMatch(m.io.out.text(), /^team = /m);
  assert.equal(m.io.err.text(), '');
  await m.run('help', 'settings');
  assert.match(m.io.out.text(), /^  team$/m);
});

test('Windows checks for the file before starting PowerShell', async (t) => {
  const m = machine(t, null);
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', { value: platform }));
  let exists = false;
  t.mock.method(fs, 'existsSync', () => exists);
  let starts = 0;
  fakeSpawn(t, () => { starts++; return { status: 2 }; });
  await m.run('config', 'get', 'agent');
  assert.equal(starts, 0);
  exists = true;
  await m.run('config', 'get', 'agent');
  assert.equal(starts, 1);
});

// Blast 0.33.0 (18 Dec 2026) starts sessions on an endpoint of the person's own, and bare blast
// signs in and picks an agent by itself. Neither goes around what the organisation fixed.
test('a locked router wins over an own endpoint, stored before or given now', async (t) => {
  const m = machine(t, null);
  await m.run('login', '--router', 'https://work.example');
  setSetting('endpoint', 'http://127.0.0.1:9/v1', m.env);
  m.policy = { base_url: 'work.example', agent: 'pi', locked: ['base_url'] };
  m.env.HYAI_AGENT_BIN = fakeBin(m.env, 'pi');
  m.calls.length = 0;
  assert.equal(await m.run('code'), 0);
  assert.ok(m.calls.length > 0);
  assert.ok(m.calls.every((c) => new URL(c.url).hostname === 'work.example'), 'only the router of the organisation is asked');
  await assert.rejects(m.run('login', '--endpoint', 'http://127.0.0.1:9'), /Your organisation manages base_url\./);
  assert.ok(m.calls.every((c) => new URL(c.url).hostname === 'work.example'));
});

test('without a lock the own endpoint stays the choice of the person', async (t) => {
  const m = machine(t, { base_url: 'work.example', agent: 'pi' });
  setSetting('endpoint', 'http://127.0.0.1:9/v1', m.env);
  m.env.PATH = path.dirname(fakeBin(m.env, 'pi'));
  assert.equal(await m.run('code'), 0);
  assert.deepEqual(m.calls.map((c) => c.url), ['http://127.0.0.1:9/v1/models']);
});

test('bare blast signs in at the router of the organisation, for its team, and starts its agent', async (t) => {
  const m = machine(t, locked);
  for (const name of ['claude', 'pi']) fakeBin(m.env, name);
  m.env.PATH = path.dirname(fakeBin(m.env, 'pi'));
  // The first sign-in asks what blast starts: the organisation set the router and the agent, so
  // only the model is asked (Enter: best available), and the line says the agent is theirs.
  const asked = [];
  const err = sink();
  assert.equal(await main([], { ...m.io, err, program: 'blast', choose: async (q) => { asked.push(q); return ''; } }), 0);
  assert.equal(asked.length, 1, 'the model only');
  assert.match(err.text(), /^Agent: Pi, set by your organisation\.$/m);
  assert.match(err.text(), /^Where: set by your organisation's settings\.$/m);
  const grant = m.calls.find((c) => c.url.endsWith('/code'));
  assert.equal(new URL(grant.url).hostname, 'work.example');
  assert.equal(grant.team, 'Engineering');
  assert.ok(m.calls.every((c) => new URL(c.url).hostname === 'work.example'), 'nothing is asked at HostYourAI');
  assert.deepEqual(m.launched, ['pi']);
});
