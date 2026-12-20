import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import * as claude from '../src/adapters/claude.js';
import * as codex from '../src/adapters/codex.js';
import * as opencode from '../src/adapters/opencode.js';
import * as pi from '../src/adapters/pi.js';
import * as hermes from '../src/adapters/hermes.js';
import * as t3 from '../src/adapters/t3.js';
import { code, run } from '../src/commands/code.js';
import { MCP_KEY_ENV, mcpFrom, mcpNote } from '../src/mcp-servers.js';
import { agentModels, autopilotRow } from '../src/models.js';
import { FAKE_KEY, cleanup, fixtureRows, mockRouter, sink, tempEnv } from './helpers.js';

// The approved MCP servers of a team router: one address, /v1/mcp, with the
// person's own credential. `hyai run` hands it to every agent that takes an MCP server for one
// session, in that agent's own setting, and says what to add for the ones that take none.

const TEAM_ROUTER = 'https://acme.route.hostyourai.com/v1';
const GATEWAY = 'https://acme.route.hostyourai.com/v1/mcp';
const ROUTE_KEY = 'hyr-test-not-a-real-key-0000000000';
const TOKEN = 'hyt-test-launch-token-0000';

test('the address is the router\'s own gateway, only when the router names servers for this key', () => {
  assert.deepEqual(mcpFrom({ mcp: { url: GATEWAY, servers: 2 } }, TEAM_ROUTER), { url: GATEWAY, servers: 2 });
  // Whatever address the answer names, the key only ever goes to the router it belongs to.
  assert.deepEqual(mcpFrom({ mcp: { url: 'https://elsewhere.example/v1/mcp', servers: 1 } }, TEAM_ROUTER), { url: GATEWAY, servers: 1 });
  assert.equal(mcpFrom({ mcp: { servers: 0 } }, TEAM_ROUTER), null);
  assert.equal(mcpFrom({ keys: [] }, TEAM_ROUTER), null);
  assert.equal(mcpFrom(null, TEAM_ROUTER), null);
  assert.equal(mcpFrom({ mcp: 'yes' }, TEAM_ROUTER), null);
});

test('every agent says whether it takes the address for one session', () => {
  for (const a of [claude, codex, opencode]) assert.equal(a.mcpGateway, true, a.id);
  for (const a of [pi, hermes]) assert.notEqual(a.mcpGateway, true, a.id);
  const note = mcpNote('Pi', GATEWAY);
  assert.match(note, /https:\/\/acme\.route\.hostyourai\.com\/v1\/mcp/);
  assert.match(note, /Bearer/);
  assert.ok(!note.includes(ROUTE_KEY));
});

function claudeConfig() {
  const rows = fixtureRows();
  return claude.buildConfig({ baseUrl: TEAM_ROUTER, models: agentModels(rows), autopilot: autopilotRow(rows), model: 'deepseek-ai/DeepSeek-V4.1-Flash', smallModel: 'mistral-small-3.2-24b-instruct-2506' });
}

function mcpConfigOf(args) {
  const at = args.indexOf('--mcp-config');
  assert.ok(at >= 0, `no --mcp-config in ${args.join(' ')}`);
  return JSON.parse(args[at + 1]);
}

test('Claude Code on the router: --mcp-config names the gateway, the key comes from the environment', () => {
  const launch = claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig(), key: FAKE_KEY, env: {}, mcp: { url: GATEWAY } });
  assert.deepEqual(mcpConfigOf(launch.args), { mcpServers: { hyai: { type: 'http', url: GATEWAY, headers: { Authorization: `Bearer \${${MCP_KEY_ENV}}` } } } });
  assert.equal(launch.env[MCP_KEY_ENV], FAKE_KEY);
  assert.ok(launch.args.every((a) => !a.includes(FAKE_KEY)), 'the key is in no argument');
  const plain = claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig(), key: FAKE_KEY, env: {} });
  assert.ok(!plain.args.includes('--mcp-config'));
  assert.equal(plain.env[MCP_KEY_ENV], undefined);
  // The person's own arguments come after ours, unchanged.
  const own = claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig(), key: FAKE_KEY, env: {}, args: ['--mcp-config', 'mine.json'], mcp: { url: GATEWAY } });
  assert.deepEqual(own.args.slice(-2), ['--mcp-config', 'mine.json']);
});

test('Claude Code on the own login: the launch token reaches the gateway, never the router key', () => {
  const seat = claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: TEAM_ROUTER, key: ROUTE_KEY, launchToken: TOKEN, env: {}, cwd: '/', mcp: { url: GATEWAY } });
  assert.equal(mcpConfigOf(seat.args).mcpServers.hyai.url, GATEWAY);
  assert.equal(seat.env[MCP_KEY_ENV], TOKEN);
  assert.ok(!Object.values(seat.env).includes(ROUTE_KEY), 'the router key stays out of the session');
  const old = claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: TEAM_ROUTER, key: ROUTE_KEY, env: {}, cwd: '/', mcp: { url: GATEWAY } });
  assert.equal(old.env[MCP_KEY_ENV], ROUTE_KEY, 'a router without launch tokens: the key, as for the model requests');
});

const overrides = (args) => args.filter((_, i) => args[i - 1] === '-c');

test('Codex: the gateway and the variable that holds the key, on the router and on the own login', () => {
  const config = codex.buildConfig({ baseUrl: TEAM_ROUTER, models: agentModels(fixtureRows()), model: 'deepseek-ai/DeepSeek-V4.1-Flash' });
  const launch = codex.prepareLaunch({ bin: '/bin/codex', config, key: FAKE_KEY, env: {}, cacheDir: null, readBundled: () => null, mcp: { url: GATEWAY } });
  assert.ok(overrides(launch.args).includes(`mcp_servers.hyai.url="${GATEWAY}"`), launch.args.join(' '));
  assert.ok(overrides(launch.args).includes(`mcp_servers.hyai.bearer_token_env_var="${codex.KEY_ENV}"`));
  assert.ok(overrides(launch.args).includes('mcp_optional_startup_grace_ms=10000'), 'the first question waits for the tools');
  assert.equal(launch.env[codex.KEY_ENV], FAKE_KEY);
  assert.ok(launch.args.every((a) => !a.includes(FAKE_KEY)));
  const seat = codex.prepareSeatLaunch({ bin: '/bin/codex', baseUrl: TEAM_ROUTER, key: ROUTE_KEY, env: {}, readBundled: () => null, mcp: { url: GATEWAY } });
  assert.ok(overrides(seat.args).includes(`mcp_servers.hyai.url="${GATEWAY}"`));
  assert.ok(overrides(seat.args).includes(`mcp_servers.hyai.bearer_token_env_var="${codex.KEY_ENV}"`));
  const plain = codex.prepareLaunch({ bin: '/bin/codex', config, key: FAKE_KEY, env: {}, cacheDir: null, readBundled: () => null });
  assert.ok(!plain.args.some((a) => a.startsWith('mcp_servers.')));
});

test('OpenCode: a remote server in hyai\'s own config file, the key from the environment', () => {
  const rows = fixtureRows();
  const config = opencode.buildConfig({ baseUrl: TEAM_ROUTER, models: agentModels(rows), autopilot: autopilotRow(rows), kind: 'own', model: 'deepseek-ai/DeepSeek-V4.1-Flash', smallModel: 'mistral-small-3.2-24b-instruct-2506', mcp: { url: GATEWAY } });
  assert.deepEqual(config.mcp, { hyai: { type: 'remote', url: GATEWAY, enabled: true, headers: { Authorization: `Bearer {env:${opencode.KEY_ENV}}` } } });
  const plain = opencode.buildConfig({ baseUrl: TEAM_ROUTER, models: agentModels(rows), model: 'x', smallModel: 'y' });
  assert.equal(plain.mcp, undefined, 'no MCP block without servers: the config is as it was');
});

test('T3 Code: its Codex gets the gateway with the same overrides', () => {
  assert.equal(typeof t3.prepareCompositeLaunch, 'function');
  const src = fs.readFileSync(new URL('../src/adapters/t3.js', import.meta.url), 'utf8');
  assert.match(src, /codex\.prepareSeatLaunch\(\{[^}]*mcp[,}]/);
  assert.match(src, /codex\.prepareLaunch\(\{[^}]*mcp[,}]/);
});

/** A team router's /api/me for a team key whose team may use two MCP servers. */
function meWithServers(seat = 'no_step') {
  return { user: { id: 'u1', name: 'teammate', role: 'member' }, teams: [{ id: 't1', name: 'Engineering' }],
    keys: [{ id: 'k1', name: 'laptop', access: { router: 'Engineering', seat, seat_work: null, codex_seat: 'no_step', codex_seat_work: null } }],
    mcp: { url: 'https://does-not-matter.example/v1/mcp', servers: 2 } };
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

function fakeBin(env, name) {
  const dir = path.join(env.HOME, 'bin');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
  return bin;
}

for (const agent of ['claude', 'codex', 'opencode']) {
  test(`hyai run ${agent} on a team router with MCP servers: the agent gets the gateway by itself`, async () => {
    const router = await mockRouter({ prefix: '/v1', acceptKey: ROUTE_KEY, me: meWithServers() });
    const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: ROUTE_KEY, HYAI_TELEMETRY: 'off' });
    try {
      env.HYAI_AGENT_BIN = fakeBin(env, agent);
      const { calls, spawnImpl } = fakeSpawn();
      const err = sink();
      assert.equal(await (agent === 'opencode' ? code([], { env, err, spawnImpl }) : run([agent], { env, err, spawnImpl })), 0, err.text());
      const gateway = `${new URL(router.baseUrl).origin}/v1/mcp`;
      const { args, options } = calls[0];
      if (agent === 'claude') {
        assert.equal(mcpConfigOf(args).mcpServers.hyai.url, gateway);
        assert.equal(options.env[MCP_KEY_ENV], ROUTE_KEY);
      } else if (agent === 'codex') {
        assert.ok(overrides(args).includes(`mcp_servers.hyai.url="${gateway}"`), args.join(' '));
      } else {
        const file = options.env.OPENCODE_CONFIG;
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).mcp.hyai.url, gateway);
        assert.ok(!fs.readFileSync(file, 'utf8').includes(ROUTE_KEY), 'no key in the file');
      }
      assert.match(err.text(), /2 MCP servers of your team/);
    } finally {
      cleanup(env);
      await router.close();
    }
  });
}

/** The router as it is, but its first `times` answers to /api/me fail the way `how` says. */
function meFailsFirst(times, how) {
  const seen = { me: 0 };
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/api/me') && (seen.me += 1) <= times) {
      if (how === 'unreachable') throw new TypeError('fetch failed');
      return new Response('{}', { status: how });
    }
    return fetch(url, init);
  };
  return { seen, fetchImpl };
}

async function runCodexWhile(times, how) {
  const router = await mockRouter({ prefix: '/v1', acceptKey: ROUTE_KEY, me: meWithServers() });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: ROUTE_KEY, HYAI_TELEMETRY: 'off' });
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, 'codex');
    const { calls, spawnImpl } = fakeSpawn();
    const err = sink();
    const { seen, fetchImpl } = meFailsFirst(times, how);
    assert.equal(await run(['codex'], { env, err, spawnImpl, fetchImpl }), 0, err.text());
    return { seen, said: err.text(), gateway: calls[0].args.join(' ').includes('mcp_servers.hyai.url') };
  } finally {
    cleanup(env);
    await router.close();
  }
}

for (const how of [503, 'unreachable']) {
  test(`one failed read of the team at the start (${how}) does not cost the session its MCP servers`, async () => {
    const { seen, said, gateway } = await runCodexWhile(1, how);
    assert.equal(gateway, true, said);
    assert.equal(seen.me, 2);
    assert.doesNotMatch(said, /did not answer/);
  });
}

test('a router that keeps failing starts the session and says the MCP servers are missing', async () => {
  const { seen, said, gateway } = await runCodexWhile(9, 503);
  assert.equal(gateway, false);
  assert.equal(seen.me, 2, 'one more try, not a wait without end');
  assert.match(said, /did not answer.*MCP servers.*start again/i);
});

test('a key the router refuses is not asked twice, and nothing is said about MCP servers', async () => {
  const { seen, said } = await runCodexWhile(9, 403);
  assert.equal(seen.me, 1);
  assert.doesNotMatch(said, /did not answer/);
});
