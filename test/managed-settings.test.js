// Claude Code's managed settings (the file a company's MDM puts on the machine) outrank what
// hyai run claude passes with --settings. hyai says when they conflict (19 Nov 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { conflicts, launchNote, managedPaths, managedReport, managedSnippet, readManaged } from '../src/managed-settings.js';
import { whoami } from '../src/commands/whoami.js';
import { doctor } from '../src/commands/doctor.js';
import { run } from '../src/commands/code.js';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { storeKey } from '../src/keystore.js';
import { setSetting } from '../src/settings.js';
import { FAKE_KEY, cleanup, mockRouter, sink, tempEnv } from './helpers.js';

const OWN_KEY = 'hyr-REPLACE_ME_PLACEHOLDER';
const localOnly = (url, opts) => (String(url).startsWith('http://127.0.0.1')
  ? globalThis.fetch(url, opts)
  : Promise.resolve(new Response('{}', { status: 404 })));
const TEAM_ME = {
  user: { id: 'usr_1', name: 'Ada Lovelace', role: 'member' },
  teams: [{ id: 'team_1', name: 'Frontend Engineering', role: 'member', router: null, members: 4 }],
  keys: [{ id: 'key_1', name: 'laptop', prefix: 'hyr-AbCdEf', access: { team: 'Frontend Engineering', router: null, seat: 'open', codex_seat: 'open' } }],
  month: '2026-11',
};

test('the managed settings file lives in one place per platform', () => {
  assert.equal(managedPaths('darwin')[0], '/Library/Application Support/ClaudeCode/managed-settings.json');
  assert.equal(managedPaths('linux')[0], '/etc/claude-code/managed-settings.json');
  assert.match(managedPaths('win32')[0], /ClaudeCode\\managed-settings\.json$/);
});

test('reading: none, a file, and a file that is not JSON', () => {
  const files = {};
  const io = { platform: 'linux', exists: (p) => p in files, read: (p) => files[p] };
  assert.equal(readManaged(io), null);
  files['/etc/claude-code/managed-settings.json'] = '{"modelPicker":{"replaceBuiltInOptions":true}}';
  assert.deepEqual(readManaged(io).settings, { modelPicker: { replaceBuiltInOptions: true } });
  files['/etc/claude-code/managed-settings.json'] = '{nope';
  assert.match(readManaged(io).error, /not valid JSON/);
});

test('each conflicting managed setting is named, with what to do', () => {
  assert.deepEqual(conflicts({}), []);
  assert.deepEqual(conflicts({ permissions: { deny: ['Bash(rm:*)'] } }), [], 'unrelated settings are fine');
  const all = conflicts({
    modelPicker: { options: [{ model: 'claude-sonnet-5' }], replaceBuiltInOptions: true },
    availableModels: ['sonnet', 'opus'],
    apiKeyHelper: '/usr/local/bin/key',
    env: { ANTHROPIC_BASE_URL: 'https://api.example.com', ANTHROPIC_CUSTOM_HEADERS: 'x: y' },
    forceLoginMethod: 'console',
    model: 'opus',
  }, { teamModels: ['mid-a'] });
  const text = all.join('\n');
  for (const word of ['modelPicker', 'availableModels', 'mid-a', 'apiKeyHelper', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'forceLoginMethod', 'model']) {
    assert.ok(text.includes(word), `${word} should be named: ${text}`);
  }
  assert.deepEqual(conflicts({ availableModels: ['sonnet', 'mid-a'] }, { teamModels: ['mid-a'] }), [], 'the team rows are allowed');
});

test('the report: nothing when there is no file, one line per conflict otherwise', () => {
  assert.deepEqual(managedReport(null), []);
  assert.match(managedReport({ path: '/x/managed-settings.json', settings: {} })[0], /no conflict/);
  const lines = managedReport({ path: '/x/managed-settings.json', settings: { apiKeyHelper: 'x' } });
  assert.match(lines[0], /\/x\/managed-settings\.json/);
  assert.ok(lines.some((l) => l.includes('apiKeyHelper')));
  assert.ok(lines.some((l) => l.includes('hyai doctor')), 'it points at hyai doctor for the lines to add');
});

test('hyai whoami and hyai doctor say when managed settings conflict', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY, me: TEAM_ME });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  const managed = () => ({ path: '/Library/Application Support/ClaudeCode/managed-settings.json', settings: { modelPicker: { replaceBuiltInOptions: true } } });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(OWN_KEY, env);
    const out = sink();
    assert.equal(await whoami([], { env, out, fetchImpl: localOnly, readManaged: managed }), 0);
    assert.match(out.text(), /managed settings/i);
    assert.match(out.text(), /replaceBuiltInOptions/);
    const out2 = sink();
    // e2e 29 Nov 2026: doctor said "All good." under its own warnings. A warning still exits 0.
    const agent = path.join(env.HOME, 'opencode');
    fs.writeFileSync(agent, '#!/bin/sh\necho 1.18.31\n', { mode: 0o755 });
    assert.equal(await doctor([], { env: { ...env, HYAI_AGENT_BIN: agent }, out: out2, fetchImpl: localOnly, readManaged: managed }), 0, out2.text());
    assert.match(out2.text(), /^warn {2}.*replaceBuiltInOptions/m);
    assert.doesNotMatch(out2.text(), /All good/);
    assert.match(out2.text(), /\nNo failures, 1 warning: see the warn line above\.\n$/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

// 29 Nov 2026: at one company /model showed only Anthropic's models. Their organisation
// delivers "availableModels": ["sonnet","haiku","opus","fable","mythos"] with
// "enforceAvailableModels": true from the claude.ai admin console, which also overrides the
// managed file their IT put on the machine. hyai names the setting and prints what to add.
const ACME = { availableModels: ['sonnet', 'haiku', 'opus', 'fable', 'mythos'], enforceAvailableModels: true };
const ROUTER_MODELS = ['nvidia/GLM-5.3-NVFP4', 'Qwen/Qwen3.8-27B', 'hyai/auto'];

test('an allowlist without the router\'s models: the setting is named, with what it does and what is missing', () => {
  const [line] = conflicts(ACME, { teamModels: ROUTER_MODELS });
  assert.match(line, /^availableModels allows only sonnet, haiku, opus, fable, mythos/);
  assert.match(line, /enforceAvailableModels is true/);
  assert.match(line, /3 of the router's models are not on it \(nvidia\/GLM-5\.3-NVFP4, Qwen\/Qwen3\.8-27B, hyai\/auto\)/);
  assert.match(line, /\/model/);
  assert.match(line, /resume/, 'it is also why a resumed session loses its model');
  assert.doesNotMatch(conflicts({ availableModels: ['sonnet'] }, { teamModels: ROUTER_MODELS })[0], /enforceAvailableModels/);
  assert.deepEqual(conflicts({ availableModels: ['sonnet', ...ROUTER_MODELS], enforceAvailableModels: true }, { teamModels: ROUTER_MODELS }), []);
  assert.match(conflicts({ availableModels: [] }, { teamModels: ROUTER_MODELS })[0], /availableModels is an empty list/);
});

test('a managed picker that already lists the router\'s models is no conflict; one that misses some is', () => {
  const listed = { modelPicker: { replaceBuiltInOptions: true, options: ROUTER_MODELS.map((model) => ({ model })) } };
  assert.deepEqual(conflicts(listed, { teamModels: ROUTER_MODELS }), [], 'the fix a company\'s IT made is recognised');
  const partly = { modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'claude-sonnet-5' }, { model: 'hyai/auto' }] } };
  const [line] = conflicts(partly, { teamModels: ROUTER_MODELS });
  assert.match(line, /modelPicker\.replaceBuiltInOptions is true/);
  assert.match(line, /nvidia\/GLM-5\.3-NVFP4, Qwen\/Qwen3\.8-27B/);
  assert.doesNotMatch(line, /hyai\/auto/);
});

test('the snippet is what the admin adds: the missing ids, the rest of their settings untouched', () => {
  assert.equal(managedSnippet({}, ROUTER_MODELS), null, 'nothing blocks, nothing to add');
  assert.equal(managedSnippet(ACME, null), null, 'without the router\'s list there is nothing to name');
  assert.deepEqual(managedSnippet(ACME, ROUTER_MODELS), {
    availableModels: ['sonnet', 'haiku', 'opus', 'fable', 'mythos', ...ROUTER_MODELS],
  });
  const both = managedSnippet({ ...ACME, modelPicker: { replaceBuiltInOptions: true, options: [{ model: 'claude-sonnet-5', label: 'Sonnet' }] } }, ROUTER_MODELS);
  assert.deepEqual(both.modelPicker, {
    replaceBuiltInOptions: true,
    options: [{ model: 'claude-sonnet-5', label: 'Sonnet' }, ...ROUTER_MODELS.map((model) => ({ model }))],
  });
  assert.equal(both.availableModels.length, 8);
});

test('the report prints the snippet and says where it has to go, and that hyai does not write it', () => {
  const file = '/Library/Application Support/ClaudeCode/managed-settings.json';
  const lines = managedReport({ path: file, source: 'file', settings: ACME }, { teamModels: ROUTER_MODELS });
  const text = lines.join('\n');
  assert.match(text, /availableModels allows only/);
  assert.match(text, /hyai never writes/);
  assert.match(text, /"nvidia\/GLM-5\.3-NVFP4"/);
  const json = text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  assert.deepEqual(JSON.parse(json).availableModels.slice(-3), ROUTER_MODELS, 'the printed snippet is valid JSON');
  assert.match(text, /MDM/);

  // Delivered from the claude.ai admin console: the file on the machine is not read at all.
  const server = managedReport({ path: '/home/ada/.claude/remote-settings.json', source: 'server', ignored: file, settings: ACME }, { teamModels: ROUTER_MODELS }).join('\n');
  assert.match(server, /admin console/);
  assert.match(server, /Organization settings, Claude Code, Managed settings/);
  assert.ok(server.includes(`${file} is not read`), 'a fix in the file does not help while the console delivers settings');
  assert.doesNotMatch(text + server, /[\u2013\u2014]/, 'no dashes in copy');

  // Without the router's list (hyai whoami) there is no snippet; it says where to get it.
  const blind = managedReport({ path: file, source: 'file', settings: ACME }).join('\n');
  assert.match(blind, /hyai doctor/);
});

test('settings delivered from the admin console win over the file on the machine', () => {
  const files = { '/etc/claude-code/managed-settings.json': '{"modelPicker":{"options":[{"model":"hyai/auto"}]}}' };
  const io = { platform: 'linux', exists: (p) => p in files, read: (p) => files[p], env: { HOME: '/home/ada' } };
  assert.equal(readManaged(io).source, 'file');
  files['/home/ada/.claude/remote-settings.json'] = JSON.stringify(ACME);
  const found = readManaged(io);
  assert.equal(found.source, 'server');
  assert.equal(found.path, '/home/ada/.claude/remote-settings.json');
  assert.equal(found.ignored, '/etc/claude-code/managed-settings.json');
  assert.deepEqual(found.settings, ACME);
  // A cache that holds no settings delivers nothing: the file counts.
  files['/home/ada/.claude/remote-settings.json'] = '{}';
  assert.equal(readManaged(io).source, 'file');
  // CLAUDE_CONFIG_DIR moves the cache with it, and a wrapped payload is unwrapped.
  files['/cfg/remote-settings.json'] = JSON.stringify({ settings: ACME, checksum: 'abc' });
  assert.deepEqual(readManaged({ ...io, env: { HOME: '/home/ada', CLAUDE_CONFIG_DIR: '/cfg' } }).settings, ACME);
});

test('one line at the start of hyai run claude when the managed settings hide the router\'s models', () => {
  assert.equal(launchNote(null, ROUTER_MODELS), null);
  assert.equal(launchNote({ path: '/x', source: 'file', settings: { permissions: {} } }, ROUTER_MODELS), null);
  assert.equal(launchNote({ path: '/x', source: 'file', error: 'is not valid JSON' }, ROUTER_MODELS), null);
  const note = launchNote({ path: '/x/managed-settings.json', source: 'file', settings: ACME }, ROUTER_MODELS);
  assert.match(note, /availableModels/);
  assert.match(note, /3 of the router's models/);
  assert.match(note, /hyai doctor/);
  assert.ok(!note.includes('\n'));
});

test('hyai doctor prints the snippet for the models this key can use', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY, me: TEAM_ME });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  const managed = () => ({ path: '/Library/Application Support/ClaudeCode/managed-settings.json', source: 'file', settings: ACME });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(OWN_KEY, env);
    const out = sink();
    await doctor([], { env, out, fetchImpl: localOnly, readManaged: managed });
    const text = out.text();
    assert.match(text, /^warn {2}Managed setting availableModels allows only sonnet, haiku, opus, fable, mythos/m);
    assert.match(text, /"availableModels": \[/);
    assert.match(text, /"deepseek-ai\/DeepSeek-V4\.1-Flash"/, 'a model from the router\'s own list');
    assert.match(text, /hyai never writes/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai run claude says so at the start when the managed settings hide the router\'s models', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    const bin = path.join(env.HOME, 'bin', 'claude');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
    env.HYAI_AGENT_BIN = bin;
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => child.emit('exit', 0, null));
      return child;
    };
    const blocked = sink();
    await run(['claude'], { env, err: blocked, spawnImpl, readManaged: () => ({ path: '/etc/claude-code/managed-settings.json', source: 'file', settings: ACME }) });
    assert.match(blocked.text(), /^hyai code: Claude Code's managed settings \(availableModels in \/etc\/claude-code\/managed-settings\.json\) keep \d+ of the router's models out of \/model/m);
    const fine = sink();
    await run(['claude'], { env, err: fine, spawnImpl, readManaged: () => null });
    assert.doesNotMatch(fine.text(), /managed settings/);
    // Another agent has nothing to do with Claude Code's managed settings.
    const other = sink();
    fs.copyFileSync(bin, path.join(env.HOME, 'bin', 'opencode'));
    await run(['opencode'], { env: { ...env, HYAI_AGENT_BIN: path.join(env.HOME, 'bin', 'opencode') }, err: other, spawnImpl, readManaged: () => { throw new Error('not read'); } });
    assert.doesNotMatch(other.text(), /managed settings/);
  } finally {
    cleanup(env);
    await router.close();
  }
});
