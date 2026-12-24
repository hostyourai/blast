import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as claude from '../src/adapters/claude.js';
import * as codex from '../src/adapters/codex.js';
import * as opencode from '../src/adapters/opencode.js';
import { code } from '../src/commands/code.js';
import { toolBudgetOn } from '../src/launch-profile.js';
import { setSetting } from '../src/settings.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// Three quick wins from the Blast optimisation study (section 4, 17 Dec 2026). Each keeps a value
// the person set and says what it did in one launch note:
//   1. the Claude Code launch profile: gateway hint headers on, the attribution header off on the
//      router (not on the person's own Claude traffic in a lane launch);
//   2. tool output budgets for Claude Code, Codex and OpenCode: to be measured before they are a
//      default, so behind tool_budget, which is on by itself only for Blast seat sessions;
//   3. a busy seat that does not drop turns: Claude Code's retry watchdog, OpenCode's compaction
//      in the foreground, on seat sessions.

const BASE = 'https://hostyourai.com/api/v1';
const SEAT = { session: 'launch-1', machine: 'a'.repeat(32), on: false };
const claudeConfig = { baseUrl: BASE, model: 'm', smallModel: 's', picker: [] };

function settingsFile(launch) {
  const at = launch.args.indexOf('--settings');
  return at >= 0 ? JSON.parse(fs.readFileSync(launch.args[at + 1], 'utf8')) : null;
}

test('tool_budget: on and off are the person\'s; unset it is on for a seat session only', () => {
  assert.equal(toolBudgetOn({}, true), true);
  assert.equal(toolBudgetOn({}, false), false);
  assert.equal(toolBudgetOn({ tool_budget: 'on' }, false), true);
  assert.equal(toolBudgetOn({ tool_budget: 'off' }, true), false);
});

test('Claude Code on the router: hint headers on, attribution off, a value in the shell wins, one note', () => {
  const env = tempEnv();
  try {
    const plain = claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig, key: FAKE_KEY, env, cacheDir: path.join(env.HOME, 'cache') });
    assert.equal(plain.env.CLAUDE_CODE_GATEWAY_HINT_HEADERS, '1');
    assert.equal(plain.env.CLAUDE_CODE_ATTRIBUTION_HEADER, '0');
    assert.equal(plain.notes.filter((n) => n.startsWith('launch profile:')).length, 1);
    assert.equal(plain.env.CLAUDE_CODE_RETRY_WATCHDOG, undefined, 'not a seat: no watchdog');
    assert.equal(plain.env.MAX_MCP_OUTPUT_TOKENS, undefined, 'no budget unasked off a seat');
    const theirs = claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig, key: FAKE_KEY, env: { ...env, CLAUDE_CODE_ATTRIBUTION_HEADER: '1', CLAUDE_CODE_GATEWAY_HINT_HEADERS: '0' }, cacheDir: path.join(env.HOME, 'cache') });
    assert.equal(theirs.env.CLAUDE_CODE_ATTRIBUTION_HEADER, '1');
    assert.equal(theirs.env.CLAUDE_CODE_GATEWAY_HINT_HEADERS, '0');
    assert.ok(!theirs.notes.some((n) => n.startsWith('launch profile:')), 'nothing set, nothing said');
  } finally {
    cleanup(env);
  }
});

test('Claude Code on a seat: the watchdog waits 15 minutes, and the budget goes in a settings file written every launch', () => {
  const env = tempEnv();
  try {
    const cacheDir = path.join(env.HOME, 'cache');
    const seat = claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig, key: FAKE_KEY, env, cacheDir, telemetry: SEAT, toolBudget: true, cwd: env.HOME });
    assert.equal(seat.env.CLAUDE_CODE_RETRY_WATCHDOG, '1');
    assert.equal(seat.env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS, '900000');
    assert.equal(seat.env.MAX_MCP_OUTPUT_TOKENS, '8000');
    assert.equal(settingsFile(seat).bashOutputMaxChars, 12000, 'written although the picker is empty');
    assert.ok(seat.notes.some((n) => /^busy seat: Claude Code waits up to 15 minutes/.test(n)));
    assert.ok(seat.notes.some((n) => /^tool output budget: Bash output up to 12000 characters, MCP output up to 8000 tokens \(tool_budget: on by default for Blast seat sessions while it is measured; hyai config set tool_budget off\)\.$/.test(n)));
    // Their own values: the shell's, and a bashOutputMaxChars in any of Claude Code's settings files.
    const shell = claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig, key: FAKE_KEY, env: { ...env, BASH_MAX_OUTPUT_LENGTH: '30000', MAX_MCP_OUTPUT_TOKENS: '25000', CLAUDE_CODE_RETRY_WATCHDOG: '0' }, cacheDir, telemetry: SEAT, toolBudget: true, cwd: env.HOME });
    assert.equal(shell.env.MAX_MCP_OUTPUT_TOKENS, '25000');
    assert.equal(shell.env.CLAUDE_CODE_RETRY_WATCHDOG, '0');
    assert.equal(shell.env.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS, undefined, 'their watchdog choice, no wait of ours');
    assert.equal((settingsFile(shell) || {}).bashOutputMaxChars, undefined, 'BASH_MAX_OUTPUT_LENGTH would be ignored next to it');
    const project = path.join(env.HOME, 'project');
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(project, '.claude', 'settings.json'), JSON.stringify({ bashOutputMaxChars: 50000 }));
    const own = claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig, key: FAKE_KEY, env, cacheDir, telemetry: SEAT, toolBudget: true, cwd: project });
    assert.equal((settingsFile(own) || {}).bashOutputMaxChars, undefined);
    // tool_budget off: none of it.
    const off = claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig, key: FAKE_KEY, env, cacheDir, telemetry: SEAT, toolBudget: false, cwd: env.HOME });
    assert.equal(off.env.MAX_MCP_OUTPUT_TOKENS, undefined);
    assert.equal(settingsFile(off).bashOutputMaxChars, undefined, 'no budget; the file holds the seat session\'s permissions (24 Dec 2026)');
  } finally {
    cleanup(env);
  }
});

// 24 Dec 2026, Claude Code in a Blast seat session: nothing ran on its own, and the API credits
// and a connector warning sat at the top. Auto mode asks Anthropic's own
// server check, which needs a Claude model: on a seat every command stopped at "Auto mode can't
// check actions in this session". A seat session starts in accept edits with Claude Code's own
// sandbox (commands in it run without asking), without claude.ai connectors (the own login is out
// of a seat session, so they could not load and only warned), and with a line that says the seat
// is prepaid. A choice of the person's own wins, except auto mode, which cannot work on a seat.
test('Claude Code on a seat: accept edits with the sandbox, no connectors, a prepaid line; the person\'s own choice wins', () => {
  const env = tempEnv();
  try {
    const cacheDir = path.join(env.HOME, 'cache');
    const seat = claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig, key: FAKE_KEY, env, cacheDir, telemetry: SEAT, cwd: env.HOME, platform: 'darwin' });
    const file = settingsFile(seat);
    assert.equal(file.permissions.defaultMode, 'acceptEdits');
    assert.deepEqual(file.sandbox, { enabled: true, autoAllowBashIfSandboxed: true });
    assert.equal(file.disableClaudeAiConnectors, true);
    assert.equal(file.statusLine.type, 'command');
    assert.equal(file.statusLine.command, 'echo "Blast seat: prepaid and not billed per token"', 'quoted: one line in sh and PowerShell too');
    assert.ok(!/\bhyai\b|\blast\b/.test(file.statusLine.command), 'a fixed line: it asks the router nothing on a redraw');
    assert.equal(seat.notes.filter((n) => n.startsWith('permissions:')).length, 1);
    // The header Claude Code draws is the row's label then "API Usage Billing", which nothing turns
    // off: on a seat the label says it is the seat, and the row says it is prepaid.
    const row = { model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', label: 'DeepSeek V4.1 Flash 1214', description: 'deepseek-ai/DeepSeek-V4.1-Flash-1214, HostYourAI router, 262k context' };
    const named = settingsFile(claude.prepareLaunch({ bin: '/bin/claude', config: { ...claudeConfig, picker: [row] }, key: FAKE_KEY, env, cacheDir, telemetry: SEAT, cwd: env.HOME, platform: 'darwin' }));
    assert.equal(named.modelPicker.options[0].label, 'Blast seat: DeepSeek V4.1 Flash 1214');
    assert.equal(named.modelPicker.options[0].description, 'deepseek-ai/DeepSeek-V4.1-Flash-1214, your Blast seat (prepaid), 262k context');
    const offSeat = settingsFile(claude.prepareLaunch({ bin: '/bin/claude', config: { ...claudeConfig, picker: [row] }, key: FAKE_KEY, env, cacheDir, cwd: env.HOME, platform: 'darwin' }));
    assert.equal(offSeat.modelPicker.options[0].label, 'DeepSeek V4.1 Flash 1214', 'pay as you go and team routers keep the label');
    // Off a seat (a team router), and on the own login (both lanes): none of it.
    const router = claude.prepareLaunch({ bin: '/bin/claude', config: { ...claudeConfig, picker: [{ model: 'm', label: 'm', description: 'd' }] }, key: FAKE_KEY, env, cacheDir, cwd: env.HOME, platform: 'darwin' });
    const routerFile = settingsFile(router) || {};
    assert.equal(routerFile.permissions, undefined);
    assert.equal(routerFile.sandbox, undefined);
    assert.equal(routerFile.disableClaudeAiConnectors, undefined);
    const lane = claude.prepareLaneLaunch({ bin: '/bin/claude', relay: { base: 'http://127.0.0.1:1', token: 't' }, picker: [{ model: 'm' }], env, cacheDir, cwd: env.HOME });
    assert.equal(settingsFile(lane).permissions, undefined, 'the own login can run auto mode on a Claude model');
    // Their own: a mode on the command line, a mode, a sandbox, connectors and a status line in
    // their settings. Auto mode in their settings is replaced, with the reason in the note.
    const typed = claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig, key: FAKE_KEY, env, cacheDir, telemetry: SEAT, cwd: env.HOME, platform: 'darwin', args: ['--permission-mode', 'plan'] });
    assert.equal((settingsFile(typed).permissions || {}).defaultMode, undefined);
    const project = path.join(env.HOME, 'project');
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
    const launchIn = (cwd, extra = {}) => claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig, key: FAKE_KEY, env, cacheDir, telemetry: SEAT, cwd, platform: 'darwin', ...extra });
    const write = (dir, json) => fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify(json));
    // Each of their own settings alone (second read of 24 Dec 2026: one guard must not hide another).
    write(project, { permissions: { defaultMode: 'default' } });
    assert.equal((settingsFile(launchIn(project)).permissions || {}).defaultMode, undefined, 'their mode');
    write(project, { sandbox: { enabled: false } });
    const noSandbox = settingsFile(launchIn(project));
    assert.equal(noSandbox.permissions.defaultMode, 'acceptEdits');
    assert.equal(noSandbox.sandbox, undefined, 'their sandbox setting');
    write(project, { disableClaudeAiConnectors: false });
    assert.equal(settingsFile(launchIn(project)).disableClaudeAiConnectors, undefined, 'their connectors');
    write(project, { statusLine: { type: 'command', command: 'echo mine' } });
    assert.equal(settingsFile(launchIn(project)).statusLine, undefined, 'their status line');
    write(project, { permissions: { defaultMode: 'auto' } });
    const auto = launchIn(project);
    assert.equal(settingsFile(auto).permissions.defaultMode, 'acceptEdits');
    assert.ok(auto.notes.some((n) => /^permissions:.*auto mode/.test(n)));
    // Auto in the project over plan of their own in the user's file: their plan stays, whichever
    // of the two Claude Code applies.
    fs.mkdirSync(path.join(env.HOME, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(env.HOME, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'plan' } }));
    assert.equal((settingsFile(launchIn(project)).permissions || {}).defaultMode, undefined, 'a plan of their own stays');
    fs.rmSync(path.join(env.HOME, '.claude', 'settings.json'));
    // Started in a folder under the repository: the repository's settings count too.
    write(project, { permissions: { defaultMode: 'default' } });
    fs.mkdirSync(path.join(project, '.git'));
    const sub = path.join(project, 'src', 'deep');
    fs.mkdirSync(sub, { recursive: true });
    assert.equal((settingsFile(launchIn(sub)).permissions || {}).defaultMode, undefined, 'the repository root\'s mode');
    // No sandbox where Claude Code has none: Windows, and Linux without bubblewrap. Edits still go
    // without asking; commands ask, as they would.
    const windows = settingsFile(claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig, key: FAKE_KEY, env: { ...env, PATH: '' }, cacheDir, telemetry: SEAT, cwd: env.HOME, platform: 'win32' }));
    assert.equal(windows.permissions.defaultMode, 'acceptEdits');
    assert.equal(windows.sandbox, undefined);
    const linux = settingsFile(claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig, key: FAKE_KEY, env: { ...env, PATH: '' }, cacheDir, telemetry: SEAT, cwd: env.HOME, platform: 'linux' }));
    assert.equal(linux.sandbox, undefined);
    // Claude Code's sandbox on Linux needs bubblewrap and socat, both.
    const tools = path.join(env.HOME, 'tools');
    fs.mkdirSync(tools);
    fs.writeFileSync(path.join(tools, 'bwrap'), '');
    const linuxOn = (dir) => settingsFile(claude.prepareLaunch({ bin: '/bin/claude', config: claudeConfig, key: FAKE_KEY, env: { ...env, PATH: tools }, cacheDir, telemetry: SEAT, cwd: env.HOME, platform: 'linux' }));
    assert.equal(linuxOn().sandbox, undefined, 'bubblewrap without socat');
    fs.writeFileSync(path.join(tools, 'socat'), '');
    assert.deepEqual(linuxOn().sandbox, { enabled: true, autoAllowBashIfSandboxed: true });
  } finally {
    cleanup(env);
  }
});

test('Claude Code on both lanes: hint headers and the watchdog, the attribution of the own Claude traffic untouched', () => {
  const env = tempEnv();
  try {
    const lane = claude.prepareLaneLaunch({ bin: '/bin/claude', relay: { base: 'http://127.0.0.1:1', token: 't' }, picker: [{ model: 'm' }], env, cacheDir: path.join(env.HOME, 'cache'), cwd: env.HOME, toolBudget: true });
    assert.equal(lane.env.CLAUDE_CODE_GATEWAY_HINT_HEADERS, '1');
    assert.equal(lane.env.CLAUDE_CODE_ATTRIBUTION_HEADER, undefined);
    assert.equal(lane.env.CLAUDE_CODE_RETRY_WATCHDOG, '1');
    assert.equal(settingsFile(lane).bashOutputMaxChars, 12000);
  } finally {
    cleanup(env);
  }
});

test('Codex: a tool output limit of 4000 tokens only where the inherited policy allows more, and never over the person\'s own', () => {
  const env = tempEnv({ CODEX_HOME: '' });
  try {
    env.CODEX_HOME = path.join(env.HOME, '.codex');
    const cacheDir = path.join(env.HOME, 'cache');
    const shape = (policy) => () => [{ slug: 'x', tool_mode: null, use_responses_lite: false, context_window: 200000, truncation_policy: policy, supported_reasoning_levels: [] }];
    const launch = (policy, extra = {}) => codex.prepareLaunch({ bin: '/bin/codex', config: { baseUrl: BASE, model: 'm', models: [{ id: 'm' }] }, key: FAKE_KEY, env, cacheDir, readBundled: shape(policy), toolBudget: true, ...extra });
    const has = (l) => l.args.includes('tool_output_token_limit=4000');
    assert.ok(has(launch({ mode: 'tokens', limit: 10000 })));
    assert.ok(!has(launch({ mode: 'tokens', limit: 2000 })), 'already lower');
    assert.ok(has(launch({ mode: 'bytes', limit: 40000 })), '40000 bytes is about 10000 tokens');
    assert.ok(!has(launch({ mode: 'bytes', limit: 12000 })));
    assert.ok(!has(launch(undefined)), 'no policy to compare with: left alone');
    assert.ok(!has(launch({ mode: 'tokens', limit: 10000 }, { args: ['-c', 'tool_output_token_limit=9000'] })));
    assert.ok(!has(launch({ mode: 'tokens', limit: 10000 }, { toolBudget: false })));
    assert.ok(launch({ mode: 'tokens', limit: 10000 }).notes.some((n) => /^tool output budget: tool output up to 4000 tokens/.test(n)));
    fs.mkdirSync(env.CODEX_HOME, { recursive: true });
    fs.writeFileSync(path.join(env.CODEX_HOME, 'config.toml'), 'tool_output_token_limit = 20000\n');
    assert.ok(!has(launch({ mode: 'tokens', limit: 10000 })), 'their config.toml');
  } finally {
    cleanup(env);
  }
});

test('OpenCode 2: tool output 1000 lines or 16 KB with the budget, compaction in the foreground on a seat; OpenCode 1 untouched', () => {
  const env = tempEnv();
  try {
    const cacheDir = path.join(env.HOME, 'cache');
    const config = opencode.buildConfig({ baseUrl: BASE, models: [], model: 'm', smallModel: 'm' });
    const launch = (v, extra = {}) => {
      const l = opencode.prepareLaunch({ bin: '/bin/opencode', config, key: FAKE_KEY, env, cacheDir, versionOf: () => v, telemetry: SEAT, toolBudget: true, ...extra });
      return { ...l, written: JSON.parse(fs.readFileSync(l.configFile, 'utf8')) };
    };
    const two = launch('2.0.25');
    assert.deepEqual(two.written.tool_output, { max_lines: 1000, max_bytes: 16384 });
    assert.deepEqual(two.written.compaction, { background: false });
    assert.ok(two.notes.some((n) => /^busy seat: OpenCode compacts before the next turn/.test(n)));
    assert.ok(two.notes.some((n) => /^tool output budget: tool output up to 1000 lines or 16 KB/.test(n)));
    const one = launch('1.18.31');
    assert.equal(one.written.tool_output, undefined);
    assert.equal(one.written.compaction, undefined);
    const offSeat = launch('2.0.25', { telemetry: null, toolBudget: false });
    assert.equal(offSeat.written.tool_output, undefined);
    assert.equal(offSeat.written.compaction, undefined, 'not a seat');
    // Their own global config has either: theirs stays (OPENCODE_CONFIG is merged after it).
    const global = path.join(env.HOME, '.config', 'opencode');
    fs.mkdirSync(global, { recursive: true });
    fs.writeFileSync(path.join(global, 'opencode.jsonc'), '{\n  // mine\n  "tool_output": { "max_lines": 5000 },\n  "compaction": { "background": true }\n}\n');
    const theirs = launch('2.0.25');
    assert.equal(theirs.written.tool_output, undefined);
    assert.equal(theirs.written.compaction, undefined);
  } finally {
    cleanup(env);
  }
});

test('a launch decides the budget from tool_budget and the seat, and hands it to the agent', async () => {
  const seat = { id: 8, plan: 'blast', status: 'active', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], allowance: null };
  const run = async (blast, setting) => {
    const router = await mockRouter({ blast });
    const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
    try {
      env.HYAI_AGENT_BIN = fakeBin(env, 'opencode', '2.0.25');
      if (setting) setSetting('tool_budget', setting, env);
      const { calls, spawnImpl } = recordSpawn(0);
      assert.equal(await code([], { env, err: sink(), spawnImpl }), 0);
      return JSON.parse(fs.readFileSync(calls[0].options.env.OPENCODE_CONFIG, 'utf8'));
    } finally {
      cleanup(env);
      await router.close();
    }
  };
  assert.ok((await run({ kind: 'payg', seats: [seat] })).tool_output, 'a seat: on');
  assert.equal((await run(null)).tool_output, undefined, 'no seat: off');
  assert.ok((await run(null, 'on')).tool_output, 'switched on');
  assert.equal((await run({ kind: 'payg', seats: [seat] }, 'off')).tool_output, undefined, 'switched off');
});

// Review of 17 Dec 2026: a limit of the person's that a simple read misses still counts. A quoted
// key, a limit in a profile, one on the command line in quotes: the budget stays out. And
// OpenCode's global config is all its files (config.json, opencode.json, opencode.jsonc): a value
// in any of them is theirs.
test('Codex: a quoted or profile tool_output_token_limit is the person\'s too', () => {
  const env = tempEnv();
  try {
    env.CODEX_HOME = path.join(env.HOME, '.codex');
    fs.mkdirSync(env.CODEX_HOME, { recursive: true });
    const cacheDir = path.join(env.HOME, 'cache');
    const shape = () => [{ slug: 'x', tool_mode: null, use_responses_lite: false, context_window: 200000, truncation_policy: { mode: 'tokens', limit: 10000 }, supported_reasoning_levels: [] }];
    const launch = (extra = {}) => codex.prepareLaunch({ bin: '/bin/codex', config: { baseUrl: BASE, model: 'm', models: [{ id: 'm' }] }, key: FAKE_KEY, env, cacheDir, readBundled: shape, toolBudget: true, ...extra });
    const has = (l) => l.args.includes('tool_output_token_limit=4000');
    for (const toml of ['"tool_output_token_limit" = 2000\n', "'tool_output_token_limit' = 2000\n", 'model = "m"\n\n[profiles.tight]\ntool_output_token_limit = 2000\n']) {
      fs.writeFileSync(path.join(env.CODEX_HOME, 'config.toml'), toml);
      assert.ok(!has(launch()), toml);
    }
    fs.writeFileSync(path.join(env.CODEX_HOME, 'config.toml'), 'model = "m"\n');
    assert.ok(has(launch()), 'nothing of theirs: the budget');
    assert.ok(!has(launch({ args: ['-c', '"tool_output_token_limit"=2000'] })));
  } finally {
    cleanup(env);
  }
});

test('OpenCode 2: a setting in opencode.jsonc counts next to an opencode.json without it', () => {
  const env = tempEnv();
  try {
    const cacheDir = path.join(env.HOME, 'cache');
    const config = opencode.buildConfig({ baseUrl: BASE, models: [], model: 'm', smallModel: 'm' });
    const launch = () => {
      const l = opencode.prepareLaunch({ bin: '/bin/opencode', config, key: FAKE_KEY, env, cacheDir, versionOf: () => '2.0.25', telemetry: SEAT, toolBudget: true });
      return JSON.parse(fs.readFileSync(l.configFile, 'utf8'));
    };
    const global = path.join(env.HOME, '.config', 'opencode');
    fs.mkdirSync(global, { recursive: true });
    fs.writeFileSync(path.join(global, 'opencode.json'), '{}\n');
    fs.writeFileSync(path.join(global, 'opencode.jsonc'), '{\n  // mine\n  "tool_output": { "max_lines": 5000 },\n  "compaction": { "background": true }\n}\n');
    const both = launch();
    assert.equal(both.tool_output, undefined);
    assert.equal(both.compaction, undefined);
    fs.rmSync(path.join(global, 'opencode.jsonc'));
    fs.writeFileSync(path.join(global, 'config.json'), '{ "compaction": { "background": true } }\n');
    const legacy = launch();
    assert.equal(legacy.compaction, undefined, 'config.json is theirs too');
    assert.deepEqual(legacy.tool_output, { max_lines: 1000, max_bytes: 16384 });
  } finally {
    cleanup(env);
  }
});
