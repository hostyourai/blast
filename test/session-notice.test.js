// The session notice (20 Nov 2026): a team or company on a router of its own can have
// hyai show a short notice before Claude Code, Codex, OpenCode or T3 Code starts, such as
// "this session's data goes to our OpenTelemetry collector". Optionally the person presses
// Enter once per session. The router's word is cached, so a short outage still shows it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { code, run } from '../src/commands/code.js';
import { noticeFrom, renderNotice } from '../src/session-notice.js';
import { cleanup, fixtureRows, sink, tempEnv } from './helpers.js';

const TEAM_ROUTER = 'https://acme.route.hostyourai.com/v1';
const ROUTE_KEY = 'hyr-test-not-a-real-key-0000000000';
const TEXT = 'Welcome to hyai code.\nThis session\'s data goes to our OpenTelemetry collector and is used for analysis.';
const NOTICE = { company: null, team: TEXT, team_name: 'Engineering', ack: false, id: 'n1' };

function fakeBin(env, name) {
  const dir = path.join(env.HOME, 'bin');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, `#!/bin/sh\necho "${name} 1.2.3"\n`, { mode: 0o755 });
  return bin;
}

/** A spawn stand-in that records what stderr held when the agent started. */
function fakeSpawn(err) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options, errBefore: err.text() });
    const child = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit('exit', 0, null));
    return child;
  };
  return { calls, spawnImpl };
}

/** A team router: /api/me for the key (its access and its notice), the fixture model list. */
function teamFetch(notice, { access = { seat: 'no_step', codex_seat: 'no_step', router: 'Engineering' }, down = false } = {}) {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (down) throw new Error('connect ECONNREFUSED');
    if (String(url).endsWith('/api/me')) return { ok: true, status: 200, json: async () => ({ user: { name: 'Lars' }, keys: [{ prefix: 'hyr-test', access, session_notice: notice }] }) };
    if (String(url).endsWith('/models')) return { ok: true, status: 200, json: async () => ({ data: fixtureRows() }) };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetchImpl, seen };
}

/** A terminal on both sides: stdin answers Enter as soon as it is read. */
function tty(err) {
  err.isTTY = true;
  const input = new EventEmitter();
  input.isTTY = true;
  input.reads = 0;
  input.setEncoding = () => {};
  input.pause = () => {};
  input.resume = () => { input.reads += 1; setImmediate(() => input.emit('data', '\n')); };
  return input;
}

const pipe = () => { const i = new EventEmitter(); i.isTTY = false; i.setEncoding = () => {}; i.pause = () => {}; i.resume = () => { i.reads = (i.reads || 0) + 1; }; return i; };

for (const [label, start, bin] of [
  ['hyai (OpenCode)', (io) => code([], io), 'opencode'],
  ['hyai run claude', (io) => run(['claude'], io), 'claude'],
  ['hyai run codex', (io) => run(['codex'], io), 'codex'],
  ['hyai run opencode', (io) => run(['opencode'], io), 'opencode'],
  ['hyai run t3', (io) => run(['t3'], io), 't3'],
]) {
  test(`${label} shows the team's notice before the agent starts`, async () => {
    const env = tempEnv({ HYAI_BASE_URL: TEAM_ROUTER, HYAI_API_KEY: ROUTE_KEY });
    try {
      env.HYAI_AGENT_BIN = fakeBin(env, bin);
      const err = sink();
      const { calls, spawnImpl } = fakeSpawn(err);
      const { fetchImpl } = teamFetch(NOTICE);
      assert.equal(await start({ env, err, spawnImpl, fetchImpl, input: pipe() }), 0, err.text());
      assert.equal(calls.length, 1);
      assert.ok(calls[0].errBefore.includes('This session\'s data goes to our OpenTelemetry collector'), `before the start: ${calls[0].errBefore}`);
      assert.ok(calls[0].errBefore.includes('Notice from team Engineering'));
      assert.ok(!err.text().includes('Press Enter'), 'no question without session_notice_ack');
    } finally {
      cleanup(env);
    }
  });
}

test('without a notice nothing extra is printed', async () => {
  const env = tempEnv({ HYAI_BASE_URL: TEAM_ROUTER, HYAI_API_KEY: ROUTE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 'claude');
    const err = sink();
    const { spawnImpl } = fakeSpawn(err);
    assert.equal(await run(['claude'], { env, err, spawnImpl, fetchImpl: teamFetch(null).fetchImpl, input: pipe() }), 0);
    assert.ok(!err.text().includes('Notice'), err.text());
  } finally {
    cleanup(env);
  }
});

test('with session_notice_ack on a terminal, the agent starts after Enter, once', async () => {
  const env = tempEnv({ HYAI_BASE_URL: TEAM_ROUTER, HYAI_API_KEY: ROUTE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 'claude');
    const err = sink();
    const input = tty(err);
    const { calls, spawnImpl } = fakeSpawn(err);
    assert.equal(await run(['claude'], { env, err, spawnImpl, fetchImpl: teamFetch({ ...NOTICE, ack: true }).fetchImpl, input }), 0);
    assert.equal(input.reads, 1, 'one Enter');
    assert.match(calls[0].errBefore, /Press Enter to start Claude Code/);
  } finally {
    cleanup(env);
  }
});

test('without a terminal the notice goes to stderr and the agent starts, also with ack', async () => {
  const env = tempEnv({ HYAI_BASE_URL: TEAM_ROUTER, HYAI_API_KEY: ROUTE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 'codex');
    const err = sink();
    const input = pipe();
    const { calls, spawnImpl } = fakeSpawn(err);
    assert.equal(await run(['codex', 'exec', 'hi'], { env, err, spawnImpl, fetchImpl: teamFetch({ ...NOTICE, ack: true }).fetchImpl, input }), 0);
    assert.equal(calls.length, 1);
    assert.ok(!input.reads, 'nothing is read from a pipe');
    assert.match(calls[0].errBefore, /OpenTelemetry collector/);
    assert.match(calls[0].errBefore, /no terminal to confirm on/);
  } finally {
    cleanup(env);
  }
});

test('the last notice is cached: a router that is briefly down still shows it, a removed one goes', async () => {
  const env = tempEnv({ HYAI_BASE_URL: TEAM_ROUTER, HYAI_API_KEY: ROUTE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 'claude');
    const once = async (fetch) => {
      const err = sink();
      const { spawnImpl } = fakeSpawn(err);
      await run(['claude'], { env, err, spawnImpl, fetchImpl: fetch.fetchImpl, input: pipe() }).catch(() => {});
      return err.text();
    };
    assert.match(await once(teamFetch(NOTICE)), /OpenTelemetry collector/);
    const down = await once(teamFetch(NOTICE, { down: true }));
    assert.match(down, /OpenTelemetry collector/, 'from the cache');
    const cached = fs.readdirSync(path.join(env.HOME, '.cache', 'hyai')).filter((f) => f.startsWith('session-notice-'));
    assert.equal(cached.length, 1);
    assert.ok(!fs.readFileSync(path.join(env.HOME, '.cache', 'hyai', cached[0]), 'utf8').includes(ROUTE_KEY), 'the cache never holds the key');
    assert.ok(!(await once(teamFetch(null))).includes('OpenTelemetry'), 'the router says none: none');
    assert.ok(!(await once(teamFetch(NOTICE, { down: true }))).includes('OpenTelemetry'), 'and the cache forgot it');
  } finally {
    cleanup(env);
  }
});

test('the notice of the key itself, and a calm block with the company above the team', () => {
  const body = { keys: [{ prefix: 'hyr-other', session_notice: { team: 'other team' } }, { prefix: 'hyr-test', session_notice: NOTICE }] };
  assert.equal(noticeFrom(body, ROUTE_KEY).team, TEXT, 'a personal key: the notice of the key in use');
  assert.equal(noticeFrom({ keys: [{ prefix: 'hyr-test' }] }, ROUTE_KEY), null);
  const text = renderNotice({ company: 'Acme: sessions are logged.', team: TEXT, team_name: 'Engineering' }, { agent: 'Claude Code', width: 60 });
  assert.ok(text.indexOf('Acme') < text.indexOf('Welcome'), text);
  assert.ok(text.split('\n').every((l) => l.length <= 62), text);
  assert.ok(!/\u001b/.test(text), 'no colour codes');
});

// A newer hyai: said once before the agent starts, to a person at a terminal only.
function withLatest(fetchImpl, version) {
  const looks = [];
  return { looks, fetchImpl: async (url) => {
    if (!String(url).endsWith('/cli/latest.json')) return fetchImpl(url);
    looks.push(String(url));
    return { ok: true, status: 200, json: async () => ({ version }) };
  } };
}

test('a session on a terminal says a newer hyai is out before the agent starts', async () => {
  const env = tempEnv({ HYAI_BASE_URL: TEAM_ROUTER, HYAI_API_KEY: ROUTE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 'claude');
    const err = sink();
    const input = tty(err);
    const { calls, spawnImpl } = fakeSpawn(err);
    const { fetchImpl } = withLatest(teamFetch(null).fetchImpl, '99.0.0');
    assert.equal(await run(['claude'], { env, err, spawnImpl, fetchImpl, input }), 0, err.text());
    assert.match(calls[0].errBefore, /hyai 99\.0\.0 is available, this is \d+\.\d+\.\d+\. Update: hyai update/);
  } finally {
    cleanup(env);
  }
});

test('without a terminal, and for a question the agent answers and exits on, hyai does not look for a newer version', async () => {
  const env = tempEnv({ HYAI_BASE_URL: TEAM_ROUTER, HYAI_API_KEY: ROUTE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 'claude');
    const piped = sink();
    const { looks, fetchImpl } = withLatest(teamFetch(null).fetchImpl, '99.0.0');
    assert.equal(await run(['claude'], { env, err: piped, spawnImpl: fakeSpawn(piped).spawnImpl, fetchImpl, input: pipe() }), 0, piped.text());
    const err = sink();
    const input = tty(err);
    assert.equal(await run(['claude', '--version'], { env, err, spawnImpl: fakeSpawn(err).spawnImpl, fetchImpl, input }), 0, err.text());
    assert.deepEqual(looks, []);
    assert.ok(!(piped.text() + err.text()).includes('is available'));
  } finally {
    cleanup(env);
  }
});
