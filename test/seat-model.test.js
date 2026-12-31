import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as claude from '../src/adapters/claude.js';
import * as codex from '../src/adapters/codex.js';
import { cleanup, tempEnv } from './helpers.js';

// Reported 12 Nov 2026: `hyai run claude`, pick a router model in /model, quit,
// then `hyai run claude` on the own login. Claude Code had saved the router model as the
// default and sent it to the user's own login, so every request broke. Codex
// saves its /model choice the same way, in ~/.codex/config.toml.

const BASE = 'https://acme.route.hostyourai.com/v1';
const KEY = 'hyr-test-not-a-real-key-0000000000';
const ROUTER_MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash';

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function claudeHome(env, model) {
  const file = path.join(env.HOME, '.claude', 'settings.json');
  writeJson(file, { model, theme: 'dark' });
  return file;
}

test('own login after a router run starts on the account default, without touching settings.json', () => {
  const env = tempEnv();
  try {
    const file = claudeHome(env, ROUTER_MODEL);
    const before = fs.readFileSync(file, 'utf8');
    const launch = claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, args: ['-c'], env, cwd: env.HOME });
    assert.deepEqual(launch.args, ['--model', 'default', '-c'], 'the saved router model is overridden for this launch only');
    assert.match(launch.notes.join('\n'), /deepseek-ai\/DeepSeek-V4\.1-Flash, a router model/);
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'the user\'s own settings file is never changed');
  } finally {
    cleanup(env);
  }
});

test('own login keeps a saved Claude model, a --model the user passes, and no saved model at all', () => {
  const env = tempEnv();
  try {
    claudeHome(env, 'opus');
    assert.deepEqual(claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, args: [], env, cwd: env.HOME }).args, []);
    claudeHome(env, ROUTER_MODEL);
    assert.deepEqual(claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, args: ['--model', 'sonnet'], env, cwd: env.HOME }).args, ['--model', 'sonnet']);
    assert.deepEqual(claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, args: ['--model=haiku'], env, cwd: env.HOME }).args, ['--model=haiku']);
    fs.rmSync(path.join(env.HOME, '.claude'), { recursive: true });
    assert.deepEqual(claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, args: [], env, cwd: env.HOME }).args, []);
  } finally {
    cleanup(env);
  }
});

test('own login reads project and local settings first, and CLAUDE_CONFIG_DIR', () => {
  const env = tempEnv();
  try {
    claudeHome(env, 'opus');
    const project = path.join(env.HOME, 'work');
    writeJson(path.join(project, '.claude', 'settings.local.json'), { model: 'hyai/auto' });
    assert.deepEqual(claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, env, cwd: project }).args, ['--model', 'default']);
    const other = path.join(env.HOME, 'cfg');
    writeJson(path.join(other, 'settings.json'), { model: ROUTER_MODEL });
    assert.deepEqual(claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, env: { ...env, CLAUDE_CONFIG_DIR: other }, cwd: path.join(env.HOME, 'elsewhere') }).args, ['--model', 'default']);
  } finally {
    cleanup(env);
  }
});

test('own login drops router models from the shell\'s model variables and keeps Claude ones', () => {
  const env = tempEnv({ ANTHROPIC_MODEL: ROUTER_MODEL, ANTHROPIC_SMALL_FAST_MODEL: ROUTER_MODEL, ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-5-5' });
  try {
    const launch = claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, env, cwd: env.HOME });
    assert.equal(launch.env.ANTHROPIC_MODEL, undefined);
    assert.equal(launch.env.ANTHROPIC_SMALL_FAST_MODEL, undefined);
    assert.equal(launch.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'claude-haiku-5-5');
    assert.match(launch.notes.join('\n'), /ANTHROPIC_MODEL named deepseek/);
  } finally {
    cleanup(env);
  }
});

test('a router run names its model over a saved Claude model', () => {
  const env = tempEnv();
  try {
    claudeHome(env, 'opus');
    const config = { baseUrl: 'https://acme.route.hostyourai.com', model: ROUTER_MODEL, smallModel: ROUTER_MODEL, picker: [] };
    const launch = claude.prepareLaunch({ bin: '/bin/claude', config, key: KEY, env });
    // ANTHROPIC_MODEL wins over the model in settings.json (checked on Claude Code 2.1.322).
    assert.equal(launch.env.ANTHROPIC_MODEL, ROUTER_MODEL);
  } finally {
    cleanup(env);
  }
});

test('isClaudeModel tells Claude names from router slugs', () => {
  for (const name of ['default', 'opus', 'sonnet[1m]', 'opusplan', 'claude-opus-5-5', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0']) assert.ok(claude.isClaudeModel(name), name);
  for (const name of [ROUTER_MODEL, 'hyai/auto', 'anthropic/claude-x', 'gpt-6', '']) assert.ok(!claude.isClaudeModel(name), name);
});

const BUNDLED = [
  { slug: 'gpt-6-astra', priority: 2, visibility: 'list' },
  { slug: 'gpt-6.1-sol', priority: 1, visibility: 'list' },
  { slug: 'codex-auto-review', priority: 0, visibility: 'hide' },
];

function codexHome(env, top) {
  const file = path.join(env.HOME, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${top}\n[projects."/x"]\nmodel = "not-top-level"\n`);
  return file;
}

function overridesOf(launch) {
  return launch.args.filter((a, i) => launch.args[i - 1] === '-c');
}

test('codex own login after a router run starts on Codex\'s first listed model, without touching config.toml', () => {
  const env = tempEnv();
  try {
    const file = codexHome(env, `model = "${ROUTER_MODEL}"\nmodel_reasoning_effort = "high"`);
    const before = fs.readFileSync(file, 'utf8');
    const launch = codex.prepareSeatLaunch({ bin: '/bin/codex', baseUrl: BASE, key: KEY, args: ['exec', 'hi'], env, readBundled: () => BUNDLED });
    assert.ok(overridesOf(launch).includes('model="gpt-6.1-sol"'), 'the lowest priority listed model, never a hidden one');
    assert.deepEqual(launch.args.slice(-2), ['exec', 'hi']);
    assert.match(launch.notes.join('\n'), /a router model; this session starts on gpt-6\.1-sol/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  } finally {
    cleanup(env);
  }
});

test('OpenAI\'s open models run on the router, not on a ChatGPT login, whatever their name starts with', () => {
  for (const m of ['gpt-oss-120b', 'GPT-OSS-20b', 'openai/gpt-oss-120b']) assert.equal(codex.isOpenAiModel(m), false, m);
  for (const m of ['gpt-6-astra', 'gpt-5.5-codex', 'codex-mini', 'o3']) assert.equal(codex.isOpenAiModel(m), true, m);
  // Also when a Codex lists one: its own login does not serve it.
  assert.equal(codex.isOpenAiModel('gpt-oss-120b', [{ slug: 'gpt-oss-120b' }]), false);
});

test('codex own login keeps an OpenAI model, a model the user passes, and no saved model', () => {
  const env = tempEnv();
  let asked = 0;
  const readBundled = () => { asked += 1; return BUNDLED; };
  try {
    codexHome(env, 'model = "gpt-6-astra"');
    assert.ok(!overridesOf(codex.prepareSeatLaunch({ bin: '/bin/codex', baseUrl: BASE, key: KEY, env, readBundled })).some((o) => o.startsWith('model=')));
    assert.equal(asked, 0, 'an OpenAI name needs no catalogue');
    codexHome(env, `model = "${ROUTER_MODEL}"`);
    for (const args of [['-m', 'gpt-6-astra'], ['--model', 'gpt-6-astra'], ['--model=gpt-6-astra'], ['-c', 'model="gpt-6-astra"']]) {
      const launch = codex.prepareSeatLaunch({ bin: '/bin/codex', baseUrl: BASE, key: KEY, args, env, readBundled });
      assert.equal(overridesOf(launch).filter((o) => /^model=/.test(o)).length, args[0] === '-c' ? 1 : 0, args.join(' '));
    }
    fs.rmSync(path.join(env.HOME, '.codex'), { recursive: true });
    assert.ok(!overridesOf(codex.prepareSeatLaunch({ bin: '/bin/codex', baseUrl: BASE, key: KEY, env, readBundled })).some((o) => o.startsWith('model=')));
  } finally {
    cleanup(env);
  }
});

test('codex own login without a bundled list says how to pick a model', () => {
  const env = tempEnv();
  try {
    codexHome(env, 'model = "hyai/auto"');
    const launch = codex.prepareSeatLaunch({ bin: '/bin/codex', baseUrl: BASE, key: KEY, env, readBundled: () => null });
    assert.ok(!overridesOf(launch).some((o) => o.startsWith('model=')));
    assert.match(launch.notes.join('\n'), /hyai run codex -m <model>/);
  } finally {
    cleanup(env);
  }
});

test('a codex router run names its model over a saved OpenAI model', () => {
  const env = tempEnv();
  try {
    codexHome(env, 'model = "gpt-6-astra"');
    const launch = codex.prepareLaunch({ bin: '/bin/codex', config: { baseUrl: BASE, model: ROUTER_MODEL, models: [] }, key: KEY, env });
    assert.ok(overridesOf(launch).includes(`model="${ROUTER_MODEL}"`));
  } finally {
    cleanup(env);
  }
});

// 12 Nov 2026: a route with an Own subscription step starts on the own login only when the agent
// has one on this machine; never signed in means the team's models.
test('hasOwnLogin: Claude Code sign-in, keys in the shell, never a router key', async () => {
  const { hasOwnLogin: claudeLogin } = await import('../src/adapters/claude.js');
  const { hasOwnLogin: codexLogin } = await import('../src/adapters/codex.js');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-login-'));
  try {
    const env = { HOME: home };
    assert.equal(claudeLogin({ env }), false, 'never signed in');
    assert.equal(claudeLogin({ env: { ...env, ANTHROPIC_API_KEY: 'hyr-router' } }), false, 'a router key is not an own login');
    assert.equal(claudeLogin({ env: { ...env, ANTHROPIC_API_KEY: 'sk-ant-own' } }), true);
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ numStartups: 3 }));
    assert.equal(claudeLogin({ env }), false, 'started once, never signed in');
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'a@example.com' } }));
    assert.equal(claudeLogin({ env }), true, 'claude.ai sign-in');

    assert.equal(codexLogin({ env }), false);
    assert.equal(codexLogin({ env: { ...env, OPENAI_API_KEY: 'hyai-rt-x' } }), false);
    fs.mkdirSync(path.join(home, '.codex'));
    fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}');
    assert.equal(codexLogin({ env }), true, 'codex login');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 13 Nov 2026: on the own subscription /model shows the agent's own models AND the team's rows.
const TEAM = [
  { id: 'zai-org/GLM-5.3', display_name: 'GLM 5.3', served_context_length: 200000, supports_tools: true },
  { id: 'hyai/auto', display_name: 'Autopilot', available: true, router: { name: 'Engineering' } },
];

test('claude own login adds the team rows to /model and keeps Claude models', () => {
  const env = tempEnv();
  try {
    const launch = claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, env, models: TEAM, cacheDir: path.join(env.HOME, 'cache'), cwd: env.HOME });
    const at = launch.args.indexOf('--settings');
    assert.ok(at >= 0, launch.args.join(' '));
    const picker = JSON.parse(fs.readFileSync(launch.args[at + 1], 'utf8')).modelPicker;
    assert.equal(picker.replaceBuiltInOptions, false);
    assert.deepEqual(picker.options.map((o) => o.model), ['zai-org/GLM-5.3', 'hyai/auto']);
    // A saved team row still on the list is kept, not reset to the account default.
    fs.mkdirSync(path.join(env.HOME, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(env.HOME, '.claude', 'settings.json'), JSON.stringify({ model: 'zai-org/GLM-5.3' }));
    const again = claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, env, models: TEAM, cacheDir: path.join(env.HOME, 'cache'), cwd: env.HOME });
    assert.ok(!again.args.includes('default'), again.args.join(' '));
    // No team rows (the router did not answer): no settings file, Claude's own list.
    assert.ok(!claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, env, cwd: env.HOME }).args.includes('--settings'));
  } finally {
    cleanup(env);
  }
});

test('codex own login lists an open model once, as the team has it, also when Codex brings one', () => {
  const bundled = [...BUNDLED, { ...BUNDLED.find((m) => m && m.slug), slug: 'gpt-oss-120b' }].map((m) => ({ ...m, tool_mode: null, use_responses_lite: false, context_window: 272000 }));
  const slugs = codex.seatCatalogue(bundled, [{ ...TEAM[0], id: 'gpt-oss-120b' }]).models.map((m) => m.slug);
  assert.deepEqual(slugs.filter((m) => m === 'gpt-oss-120b').length, 1, slugs.join(' '));
});

test('codex own login lists its own OpenAI models first, then the team rows', () => {
  const env = tempEnv();
  try {
    const bundled = BUNDLED.map((m) => ({ ...m, tool_mode: null, use_responses_lite: false, context_window: 272000 }));
    const launch = codex.prepareSeatLaunch({ bin: '/bin/codex', baseUrl: BASE, key: KEY, env, readBundled: () => bundled, models: TEAM, cacheDir: path.join(env.HOME, 'cache') });
    const file = overridesOf(launch).find((o) => o.startsWith('model_catalog_json='));
    assert.ok(file, overridesOf(launch).join('\n'));
    const slugs = JSON.parse(fs.readFileSync(JSON.parse(file.slice('model_catalog_json='.length)), 'utf8')).models.map((m) => m.slug);
    const own = BUNDLED.filter((m) => m && m.slug).map((m) => m.slug);
    assert.deepEqual(slugs, [...own, 'zai-org/GLM-5.3', 'hyai/auto']);
  } finally {
    cleanup(env);
  }
});

test('the Claude meter reaches Claude Code without team rows, a budget line alone does not', () => {
  const env = tempEnv();
  try {
    const start = (more) => claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, env, cwd: env.HOME,
      cacheDir: path.join(env.HOME, 'cache'), budgetFile: path.join(env.HOME, 'budget.json'), ...more });
    assert.ok(!start({ budgets: [{ model: 'm' }] }).args.includes('--settings'), 'a router without the field: as before');
    const launch = start({ limits: true });
    assert.ok(!launch.notes.some((n) => n.includes('/model shows')), 'no word about team models there are not');
    const at = launch.args.indexOf('--settings');
    assert.ok(at >= 0, 'the status line settings reach Claude Code');
    const settings = JSON.parse(fs.readFileSync(launch.args[at + 1], 'utf8'));
    assert.match(settings.statusLine.command, /last --line/);
    assert.equal(settings.modelPicker, undefined);
  } finally {
    cleanup(env);
  }
});

test('a person\'s own status line stays when no team rows are written', () => {
  const env = tempEnv();
  try {
    writeJson(path.join(env.HOME, '.claude', 'settings.json'), { statusLine: { type: 'command', command: 'mine' } });
    const launch = claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, env, cwd: env.HOME,
      cacheDir: path.join(env.HOME, 'cache'), budgetFile: path.join(env.HOME, 'budget.json'), limits: true });
    assert.ok(!launch.args.includes('--settings'));
    assert.equal(launch.customStatus, true);
  } finally {
    cleanup(env);
  }
});
