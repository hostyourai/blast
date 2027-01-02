import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as opencode from '../src/adapters/opencode.js';
import { getAdapter } from '../src/adapters/index.js';
import { agentModels, autopilotRow } from '../src/models.js';
import { FAKE_KEY, allFiles, cleanup, fixtureRows, tempEnv } from './helpers.js';

function build() {
  const rows = fixtureRows();
  return opencode.buildConfig({
    baseUrl: 'https://hostyourai.com/api/v1',
    models: agentModels(rows),
    autopilot: autopilotRow(rows),
    model: 'deepseek-ai/DeepSeek-V4.1-Flash',
    smallModel: 'mistral-small-3.2-24b-instruct-2506',
  });
}

test('snapshot: the generated OpenCode config for the fixture model list', () => {
  const expected = JSON.parse(fs.readFileSync(new URL('./fixtures/opencode.expected.json', import.meta.url), 'utf8'));
  assert.deepEqual(build(), expected);
});

test('the config only lists usable models: no cold, dedicated only, variant, embedding or audio rows', () => {
  const listed = Object.keys(build().provider.hostyourai.models);
  for (const id of ['zai-org/GLM-5.3', 'moonshotai/Kimi-K3', 'Qwen/Qwen3.8-27B-FP8', 'qwen3-embedding-8b', 'whisper-large-v3', 'hyai/loes-large', 'gemma-3-27b-it']) {
    assert.ok(!listed.includes(id), `${id} must not be offered`);
  }
});

test('the output budget follows the context a warm machine really serves', () => {
  const models = build().provider.hostyourai.models;
  assert.deepEqual(models['Qwen/Qwen3.8-27B'].limit, { context: 32768, output: 8192 });
  assert.deepEqual(models['deepseek-ai/DeepSeek-V4.1-Flash'].limit, { context: 131072, output: 32768 });
  assert.equal(models['hyai/auto'].limit, undefined);
});

// 26 Nov 2026: the hyai/auto row carried no window, so every harness assumed
// its own (Pi 131,072) and compacted early while the box behind Autopilot serves 262,144.
test('Autopilot gets the window the router states for it, in every harness', () => {
  const autopilot = { id: 'hyai/auto', available: true, context_length: 262144 };
  const models = [{ id: 'nvidia/GLM-5.3-NVFP4', context_length: 262144, owned: true }];
  const oc = opencode.buildConfig({ baseUrl: 'https://acme.route.hostyourai.com/v1', models, autopilot, kind: 'own', model: 'hyai/auto', smallModel: 'hyai/auto' });
  assert.deepEqual(oc.provider.hostyourai.models['hyai/auto'].limit, { context: 262144, output: 32768 });
  const claude = getAdapter('claude');
  const config = claude.buildConfig({ baseUrl: 'https://acme.route.hostyourai.com/v1', models, autopilot, model: 'hyai/auto', smallModel: 'hyai/auto' });
  assert.equal(config.context, 262144);
  const launch = claude.prepareLaunch({ bin: '/bin/claude', config, key: FAKE_KEY, args: [], env: { HOME: '/h' } });
  assert.equal(launch.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '262144');
  // A router that states none (an older one, or a route that only reaches a model whose window
  // nobody gave): nothing is made up.
  const bare = claude.buildConfig({ baseUrl: 'https://acme.route.hostyourai.com/v1', models, autopilot: { id: 'hyai/auto', available: true }, model: 'hyai/auto' });
  assert.equal(bare.context, null);
});

test('the output budget follows the measured maximum of the router, bounded by a quarter of the context', () => {
  const config = opencode.buildConfig({
    baseUrl: 'https://hostyourai.com/api/v1',
    models: [
      { id: 'a/big', served_context_length: 262144, max_output_tokens: 262144 },
      { id: 'b/capped', served_context_length: 262144, max_output_tokens: 16384 },
      { id: 'c/unmeasured', served_context_length: 262144 },
    ],
    model: 'a/big',
    smallModel: 'b/capped',
  });
  const m = config.provider.hostyourai.models;
  assert.equal(m['a/big'].limit.output, 65536);
  assert.equal(m['b/capped'].limit.output, 16384);
  assert.equal(m['c/unmeasured'].limit.output, 32768);
});

// OpenCode sent no thinking level at any variant, because the model entry named none.
// Measured on a seat on 1 Jan 2027 with these entries: none 0 thinking tokens, low, high and max
// each reach the box as that level.
test('a model that thinks gets its own levels as OpenCode variants, and no level it refuses', () => {
  const box = { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', context_length: 262144, reasoning_effort_values: ['none', 'low', 'high', 'xhigh', 'max'] };
  assert.deepEqual(opencode.variantsFor(box), {
    none: { reasoningEffort: 'none' },
    minimal: { disabled: true },
    low: { reasoningEffort: 'low' },
    medium: { disabled: true },
    high: { reasoningEffort: 'high' },
    xhigh: { reasoningEffort: 'xhigh' },
    max: { reasoningEffort: 'max' },
  });
  const config = opencode.buildConfig({ baseUrl: 'https://blast.route.hostyourai.com/v1', models: [box, { id: 'qwen/Qwen3.8-27B', context_length: 65536 }], model: box.id });
  const [thinker, plain] = [config.provider[opencode.PROVIDER_ID].models[box.id], config.provider[opencode.PROVIDER_ID].models['qwen/Qwen3.8-27B']];
  assert.equal(thinker.reasoning, true);
  assert.deepEqual(Object.keys(thinker.variants).filter((k) => !thinker.variants[k].disabled), ['none', 'low', 'high', 'xhigh', 'max']);
  // Bare models get nothing set: no list from the router, or a list without a thinking level.
  assert.equal(plain.reasoning, undefined);
  assert.equal(plain.variants, undefined);
  assert.equal(opencode.variantsFor({ reasoning_effort_values: [] }), null);
  assert.equal(opencode.variantsFor({ reasoning_effort_values: ['none'] }), null);
  assert.equal(opencode.variantsFor({}), null);
});

test('the picker shows the measured writing speed', () => {
  const config = opencode.buildConfig({
    baseUrl: 'https://hostyourai.com/api/v1',
    models: [{ id: 'moonshotai/Kimi-K3', display_name: 'Kimi K3', output_tokens_per_second: 47 }, { id: 'x/y' }],
    model: 'x/y',
    smallModel: 'x/y',
  });
  assert.equal(config.provider.hostyourai.models['moonshotai/Kimi-K3'].name, 'Kimi K3 · 47 tok/s');
  assert.equal(config.provider.hostyourai.models['x/y'].name, 'x/y');
});

test('Autopilot accepts images, so OpenCode passes a pasted image on to the router', () => {
  const auto = build().provider.hostyourai.models['hyai/auto'];
  assert.equal(auto.attachment, true);
  assert.deepEqual(auto.modalities, { input: ['text', 'image'], output: ['text'] });
});

test('a named model accepts images only when its catalog modality says so', () => {
  const config = opencode.buildConfig({
    baseUrl: 'https://hostyourai.com/api/v1',
    models: [
      { id: 'a/vision', modality: 'text+image->text' },
      { id: 'b/text', modality: 'text->text' },
      { id: 'c/unknown' },
    ],
    model: 'a/vision',
    smallModel: 'b/text',
  });
  const m = config.provider.hostyourai.models;
  assert.equal(m['a/vision'].attachment, true);
  assert.equal(m['b/text'].attachment, undefined);
  assert.equal(m['c/unknown'].attachment, undefined);
});

test('on a team router every model takes images, the router describes them for a text-only model', () => {
  const config = opencode.buildConfig({
    baseUrl: 'https://team.route.example.com/v1',
    kind: 'own',
    models: [{ id: 'a/vision', modality: 'text+image->text' }, { id: 'b/text', modality: 'text->text' }],
    model: 'b/text',
    smallModel: 'b/text',
  });
  const m = config.provider.hostyourai.models;
  assert.equal(m['b/text'].attachment, true);
  assert.deepEqual(m['b/text'].modalities, { input: ['text', 'image'], output: ['text'] });
  assert.equal(m['a/vision'].attachment, true);
});

test('the config holds a reference to the key, never the key, and no money fields', () => {
  const text = JSON.stringify(build());
  assert.ok(text.includes('{env:HYAI_API_KEY}'));
  assert.ok(!/"cost"/.test(text), 'prices are not copied into the agent, it would compute spend on its own');
});

test('prepareLaunch writes the config to the per-user cache and passes the key through the environment only', () => {
  const env = tempEnv({ OPENCODE_CONFIG: '/somewhere/else.json' });
  try {
    const cacheDir = path.join(env.HOME, '.cache', 'hyai');
    const launch = opencode.prepareLaunch({ bin: '/bin/agent', config: build(), key: FAKE_KEY, args: ['run', '--model', 'x', 'fix the bug'], env, cacheDir });

    assert.equal(launch.command, '/bin/agent');
    assert.deepEqual(launch.args, ['run', '--model', 'x', 'fix the bug']);
    assert.equal(launch.env.HYAI_API_KEY, FAKE_KEY);
    // A file of this launch's own (launch-files.js), in the per-user cache.
    assert.equal(path.dirname(launch.env.OPENCODE_CONFIG), path.join(cacheDir, 'opencode'));
    assert.match(path.basename(launch.env.OPENCODE_CONFIG), new RegExp(`^opencode-launch-${process.pid}-[0-9a-f]{8}\\.json$`));
    assert.equal(launch.notes.length, 1, 'says that an existing OPENCODE_CONFIG is replaced');
    assert.ok(!launch.args.join(' ').includes(FAKE_KEY));

    const files = allFiles(env.HOME);
    assert.equal(files.length, 5, 'opencode.json, tui.json and the three files of the logo plugin');
    for (const file of files) assert.ok(!file.content.includes(FAKE_KEY), `${file.path} contains the key`);
    assert.equal(fs.statSync(launch.configFile).mode & 0o777, 0o600);
  } finally {
    cleanup(env);
  }
});

test('OpenCode starts in the HostYourAI look: our logo and theme through a tui config of our own', () => {
  const env = tempEnv({});
  try {
    const cacheDir = path.join(env.HOME, '.cache', 'hyai');
    const launch = opencode.prepareLaunch({ bin: '/bin/agent', config: build(), key: FAKE_KEY, env, cacheDir });
    const file = launch.env.OPENCODE_TUI_CONFIG;
    assert.equal(path.dirname(file), path.join(cacheDir, 'opencode'));
    assert.match(path.basename(file), /^tui-launch-\d+-[0-9a-f]{8}\.json$/);
    const tui = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(tui.theme, 'hostyourai');
    assert.equal(tui.plugin.length, 1);
    const brand = new URL(tui.plugin[0]);
    assert.equal(brand.protocol, 'file:');
    // OpenCode skips a TUI plugin on a path under node_modules, which is where an installed hyai lives.
    assert.equal(fileURLToPath(brand), path.join(cacheDir, 'opencode', 'brand'), 'a copy in our cache, outside node_modules');
    assert.ok(fs.existsSync(path.join(brand.pathname, 'tui.tsx')), 'the logo plugin ships with hyai');
    const theme = JSON.parse(fs.readFileSync(path.join(brand.pathname, 'themes', 'hostyourai.json'), 'utf8'));
    assert.equal(Object.keys(theme.theme).length, 50, 'every colour OpenCode 1.18 asks of a theme');
    assert.equal(theme.defs.accent, '#4F46E5');
  } finally {
    cleanup(env);
  }
});

test('a theme the user set in OpenCode stays theirs; their own OPENCODE_TUI_CONFIG is left alone', () => {
  const env = tempEnv({});
  try {
    const cacheDir = path.join(env.HOME, '.cache', 'hyai');
    fs.mkdirSync(path.join(env.HOME, '.config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(env.HOME, '.config', 'opencode', 'tui.json'), '{ "theme": "tokyonight" }');
    const mine = opencode.prepareLaunch({ bin: '/bin/agent', config: build(), key: FAKE_KEY, env, cacheDir });
    const tui = JSON.parse(fs.readFileSync(mine.env.OPENCODE_TUI_CONFIG, 'utf8'));
    assert.equal(tui.theme, undefined);
    assert.equal(tui.plugin.length, 1, 'the logo still comes');

    const own = opencode.prepareLaunch({ bin: '/bin/agent', config: build(), key: FAKE_KEY, env: { ...env, OPENCODE_TUI_CONFIG: '/mine/tui.json' }, cacheDir });
    assert.equal(own.env.OPENCODE_TUI_CONFIG, '/mine/tui.json');
  } finally {
    cleanup(env);
  }
});

test('findBinary: HYAI_AGENT_BIN, then PATH, else null', () => {
  const env = tempEnv();
  try {
    assert.equal(opencode.findBinary(env), null);
    const binDir = path.join(env.HOME, 'bin');
    fs.mkdirSync(binDir);
    const bin = path.join(binDir, 'opencode');
    fs.writeFileSync(bin, '#!/bin/sh\necho 9.9.9\n', { mode: 0o755 });
    assert.equal(opencode.findBinary({ ...env, PATH: binDir }), bin);
    assert.equal(opencode.findBinary({ ...env, HYAI_AGENT_BIN: bin }), bin);
    assert.equal(opencode.findBinary({ ...env, PATH: binDir, HYAI_AGENT_BIN: '/nope/opencode' }), null);
    assert.equal(opencode.version(bin), '9.9.9');
  } finally {
    cleanup(env);
  }
});

// The one-line installer puts OpenCode's official release in ~/.hyai/opencode when
// none on the machine starts. It is hyai's own, not on PATH; one the user has always wins.
test('findBinary: hyai\'s own OpenCode from the installer when none is on PATH or in OpenCode\'s own folder', () => {
  const env = tempEnv();
  try {
    const own = path.join(env.HOME, '.hyai', 'opencode', 'opencode');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '#!/bin/sh\necho 1.18.31\n', { mode: 0o755 });
    assert.equal(opencode.findBinary(env), own);
    assert.equal(opencode.bundledBinary(env), own);

    const installer = path.join(env.HOME, '.opencode', 'bin', 'opencode');
    fs.mkdirSync(path.dirname(installer), { recursive: true });
    fs.writeFileSync(installer, '#!/bin/sh\necho 2.0.0\n', { mode: 0o755 });
    assert.equal(opencode.findBinary(env), installer, 'OpenCode\'s own installer folder comes first');

    const binDir = path.join(env.HOME, 'bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(path.join(binDir, 'opencode'), '#!/bin/sh\necho 9.9.9\n', { mode: 0o755 });
    assert.equal(opencode.findBinary({ ...env, PATH: binDir }), path.join(binDir, 'opencode'), 'one on PATH comes first');
    assert.equal(opencode.findBinary({ ...env, HYAI_AGENT_BIN: '/nope/opencode' }), null, 'HYAI_AGENT_BIN is never second-guessed');

    fs.rmSync(installer);
    fs.chmodSync(own, 0o644);
    assert.equal(opencode.findBinary(env), null, 'a file that cannot run is not an OpenCode');
  } finally {
    cleanup(env);
  }
});

test('adapters are looked up by name and an unknown name is a plain error', () => {
  assert.equal(getAdapter('opencode').id, 'opencode');
  assert.throws(() => getAdapter('something-else'), /Unknown agent/);
});

test('the agent does not phone home by default, and a value from the shell wins', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-quiet-'));
  try {
    const quiet = opencode.prepareLaunch({ bin: '/x/opencode', config: {}, key: 'k', env: {}, cacheDir: dir });
    assert.equal(quiet.env.OPENCODE_DISABLE_AUTOUPDATE, '1');
    assert.equal(quiet.env.OPENCODE_DISABLE_MODELS_FETCH, '1');
    const own = opencode.prepareLaunch({ bin: '/x/opencode', config: {}, key: 'k', env: { OPENCODE_DISABLE_AUTOUPDATE: '0' }, cacheDir: dir });
    assert.equal(own.env.OPENCODE_DISABLE_AUTOUPDATE, '0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the Codex adapter passes the provider on the command line, writes no file and keeps the key in the environment', async () => {
  const codex = getAdapter('codex');
  const config = codex.buildConfig({ baseUrl: 'https://hostyourai.com/api/v1', model: 'zai-org/GLM-5.3' });
  const launch = codex.prepareLaunch({ bin: '/bin/codex', config, key: FAKE_KEY, args: ['exec', 'fix it'], env: {} });
  assert.equal(launch.configFile, null);
  assert.equal(launch.env.HYAI_API_KEY, FAKE_KEY);
  assert.ok(!launch.args.join(' ').includes(FAKE_KEY));
  assert.ok(launch.args.includes('model_provider="hostyourai"'));
  assert.ok(launch.args.includes('model="zai-org/GLM-5.3"'));
  assert.ok(launch.args.includes('model_providers.hostyourai.wire_api="responses"'));
  assert.deepEqual(launch.args.slice(-2), ['exec', 'fix it']);
});

test('the Claude Code adapter points the agent at the router through the environment only', () => {
  const claude = getAdapter('claude');
  const config = claude.buildConfig({ baseUrl: 'https://hostyourai.com/api/v1/', models: [{ id: 'zai-org/GLM-5.3', served_context_length: 131072 }], model: 'zai-org/GLM-5.3', smallModel: 'zai-org/GLM-5.3-Flash' });
  assert.equal(config.baseUrl, 'https://hostyourai.com/api');
  const launch = claude.prepareLaunch({ bin: '/bin/claude', config, key: FAKE_KEY, args: ['-p', 'fix it'], env: { ANTHROPIC_API_KEY: 'sk-ant-placeholder', HOME: '/h' } });
  // Without a cache folder no file is written and the arguments pass untouched.
  assert.equal(launch.configFile, null);
  assert.deepEqual(launch.args, ['-p', 'fix it']);
  assert.equal(launch.env.ANTHROPIC_AUTH_TOKEN, FAKE_KEY);
  assert.equal(launch.env.ANTHROPIC_MODEL, 'zai-org/GLM-5.3');
  assert.equal(launch.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'zai-org/GLM-5.3-Flash');
  assert.equal(launch.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(launch.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.equal(launch.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '131072');
  // The ANTHROPIC_API_KEY note, and the launch profile's (launch-profile.test.js, 17 Dec 2026).
  assert.equal(launch.notes.length, 2);
  assert.match(launch.notes[1], /^launch profile:/);
});

test('Claude Code on the team models: sonnet, opus and Default name team rows, never a Claude model', () => {
  const claude = getAdapter('claude');
  const config = claude.buildConfig({ baseUrl: 'https://hostyourai.com/api/v1', models: [{ id: 'zai-org/GLM-5.3' }], model: 'zai-org/GLM-5.3', smallModel: 'zai-org/GLM-5.3-Flash' });
  const launch = claude.prepareLaunch({ bin: '/bin/claude', config, key: FAKE_KEY, env: {} });
  // A subagent or custom agent with model: sonnet or opus, and the Default row of /model (which
  // Claude Code 2.1.325 resolves to the opus slot), all asked for claude-*-5-5 and got a 404.
  assert.equal(launch.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'zai-org/GLM-5.3');
  assert.equal(launch.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'zai-org/GLM-5.3');
  assert.equal(launch.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'zai-org/GLM-5.3-Flash');
  assert.equal(launch.env.CLAUDE_CODE_SUBAGENT_MODEL, 'zai-org/GLM-5.3');
  // A subagent model the user set themselves stays theirs.
  const own = claude.prepareLaunch({ bin: '/bin/claude', config, key: FAKE_KEY, env: { CLAUDE_CODE_SUBAGENT_MODEL: 'zai-org/GLM-5.3-Flash' } });
  assert.equal(own.env.CLAUDE_CODE_SUBAGENT_MODEL, 'zai-org/GLM-5.3-Flash');
});

test('Claude Code gets the router models in its /model picker, from a settings file of our own', () => {
  const claude = getAdapter('claude');
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-claude-'));
  try {
    const models = [
      { id: 'zai-org/GLM-5.3', display_name: 'GLM 5.3', served_context_length: 131072 },
      { id: 'acme/own', display_name: 'Own', owned: true },
    ];
    const config = claude.buildConfig({ baseUrl: 'https://hostyourai.com/api/v1', models, autopilot: { id: 'hyai/auto' }, model: 'zai-org/GLM-5.3' });
    const launch = claude.prepareLaunch({ bin: '/bin/claude', config, key: FAKE_KEY, args: ['-c'], env: {}, cacheDir });
    assert.deepEqual(launch.args, ['--settings', launch.configFile, '-c']);
    assert.ok(launch.configFile.startsWith(cacheDir));
    const written = JSON.parse(fs.readFileSync(launch.configFile, 'utf8'));
    // The shape Claude Code 2.1.278 really reads: options with `model`, and the built in rows replaced.
    assert.equal(written.modelPicker.replaceBuiltInOptions, true);
    assert.deepEqual(written.modelPicker.options.map((o) => o.model), ['zai-org/GLM-5.3', 'acme/own', 'hyai/auto']);
    assert.match(written.modelPicker.options[0].description, /131k context/);
    assert.match(written.modelPicker.options[1].description, /own dedicated instance/);
    assert.doesNotMatch(written.modelPicker.options[1].description, /context/, 'no window the router did not give');
    assert.ok(!fs.readFileSync(launch.configFile, 'utf8').includes(FAKE_KEY));
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('Codex on the team models switches the ChatGPT apps off; on the own login they stay', () => {
  const codex = getAdapter('codex');
  const config = codex.buildConfig({ baseUrl: 'https://hostyourai.com/api/v1', model: 'zai-org/GLM-5.3' });
  const launch = codex.prepareLaunch({ bin: '/bin/codex', config, key: FAKE_KEY, args: ['exec', 'x'], env: {} });
  // The apps (codex_apps MCP) call OpenAI on the user's ChatGPT login, outside the router.
  assert.ok(launch.args.includes('features.apps=false'), launch.args.join(' '));
  // The user's own -c comes after ours and keeps the last word.
  assert.ok(launch.args.indexOf('features.apps=false') < launch.args.indexOf('exec'));
  const seat = codex.prepareSeatLaunch({ bin: '/bin/codex', baseUrl: 'https://acme.route.hostyourai.com/v1', key: FAKE_KEY, env: {}, readBundled: () => null });
  assert.ok(!seat.args.some((a) => String(a).startsWith('features.apps')), 'the own login keeps its apps');
});

test('Codex gets the router models in its /model picker, shaped after the most conservative entry of the installed agent', () => {
  const codex = getAdapter('codex');
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-codex-'));
  try {
    const bundled = [
      { slug: 'new-one', tool_mode: 'code_mode_only', use_responses_lite: true, context_window: 1, base_instructions: 'x' },
      { slug: 'plain', tool_mode: null, use_responses_lite: false, context_window: 272000, visibility: 'hide', priority: 9, base_instructions: 'You are Codex, based on GPT-5. Work.', upgrade: { model: 'new-one' } },
    ];
    const models = [{ id: 'zai-org/GLM-5.3', display_name: 'GLM 5.3', served_context_length: 131072 }, { id: 'acme/own', owned: true }];
    const config = codex.buildConfig({ baseUrl: 'https://hostyourai.com/api/v1', models, autopilot: { id: 'hyai/auto', display_name: 'claude router', router: { id: 'rtr_1', name: 'claude router' } }, model: 'zai-org/GLM-5.3' });
    const env = { CODEX_HOME: cacheDir };
    const launch = codex.prepareLaunch({ bin: '/bin/codex', config, key: FAKE_KEY, args: [], env, cacheDir, readBundled: () => bundled });
    assert.ok(launch.args.includes(`model_catalog_json=${JSON.stringify(launch.configFile)}`));
    assert.ok(launch.args.includes('check_for_update_on_startup=false'));
    const written = JSON.parse(fs.readFileSync(launch.configFile, 'utf8')).models;
    assert.deepEqual(written.map((m) => m.slug), ['zai-org/GLM-5.3', 'acme/own', 'hyai/auto']);
    assert.equal(written[2].display_name, 'claude router');
    assert.equal(written[2].description, 'claude router, picks the model per request');
    assert.equal(written[0].tool_mode, null);
    assert.equal(written[0].visibility, 'list');
    assert.equal(written[0].upgrade, null);
    assert.equal(written[0].context_window, 131072);
    assert.equal(written[1].context_window, 272000);
    // The router gave no window for acme/own: Codex needs a number to run, but the picker never
    // shows the bundled one as if it were the model's (an own-contract model said "33k", 19 Nov 2026).
    assert.equal(written[0].description, 'HostYourAI router, 131k context');
    assert.equal(written[1].description, 'Your own dedicated instance');
    assert.ok(!written[0].base_instructions.includes('GPT-5'));
    assert.ok(!fs.readFileSync(launch.configFile, 'utf8').includes(FAKE_KEY));

    // Reasoning levels (14 Nov 2026): a measured row offers what it takes, an unmeasured row the
    // standard levels, so Codex's own xhigh is never offered for a model whose source refuses it.
    const levels = ['low', 'medium', 'high', 'xhigh'].map((effort) => ({ effort, description: effort }));
    const shaped = [{ ...bundled[1], supported_reasoning_levels: levels, default_reasoning_level: 'xhigh' }];
    const rows = [{ id: 'deepseek-ai/DeepSeek-V4.1-Flash', reasoning_effort_values: ['none', 'low', 'medium', 'high'] }, { id: 'nvidia/GLM-5.3-NVFP4' }, { id: 'x/thinks-hard', reasoning_effort_values: ['high', 'xhigh'] }];
    const cat = codex.buildCatalogue(shaped, rows).models;
    assert.deepEqual(cat[0].supported_reasoning_levels.map((l) => l.effort), ['low', 'medium', 'high']);
    assert.equal(cat[0].default_reasoning_level, 'high');
    assert.deepEqual(cat[1].supported_reasoning_levels.map((l) => l.effort), ['low', 'medium', 'high']);
    assert.equal(cat[1].default_reasoning_level, 'high');
    assert.deepEqual(cat[2].supported_reasoning_levels.map((l) => l.effort), ['high', 'xhigh']);
    assert.equal(cat[2].default_reasoning_level, 'xhigh');

    // An agent version without a conservative entry: no catalogue, a note instead, never a guess.
    const none = codex.prepareLaunch({ bin: '/bin/codex', config, key: FAKE_KEY, args: [], env, cacheDir, readBundled: () => [bundled[0]] });
    assert.equal(none.configFile, null);
    assert.ok(!none.args.join(' ').includes('model_catalog_json'));
    assert.equal(none.notes.length, 1);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('OpenCode 2 gets its own server so a running background service cannot hide the router', () => {
  assert.deepEqual(opencode.withOwnServer([], '2.0.25'), ['--standalone']);
  assert.deepEqual(opencode.withOwnServer(['run', 'fix it'], 'v2.0.20'), ['run', 'fix it', '--standalone']);
  assert.deepEqual(opencode.withOwnServer(['--server', 'http://x'], '2.0.25'), ['--server', 'http://x']);
  assert.deepEqual(opencode.withOwnServer(['--standalone'], '2.1.0'), ['--standalone']);
  assert.deepEqual(opencode.withOwnServer([], '1.18.35'), []);
  assert.deepEqual(opencode.withOwnServer([], null), []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-oc2-'));
  try {
    const launch = opencode.prepareLaunch({ bin: '/x/opencode', config: {}, key: 'k', env: {}, cacheDir: dir, versionOf: () => '2.0.25' });
    assert.deepEqual(launch.args, ['--standalone']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--standalone only goes to OpenCode 2 commands that take it; images count from supports_images', () => {
  assert.deepEqual(opencode.withOwnServer(['serve'], '2.0.25'), ['serve']);
  assert.deepEqual(opencode.withOwnServer(['upgrade'], '2.0.25'), ['upgrade']);
  assert.deepEqual(opencode.withOwnServer(['./my-project'], '2.0.25'), ['./my-project', '--standalone']);
  assert.deepEqual(opencode.withOwnServer(['session', 'list'], '2.0.25'), ['session', 'list', '--standalone']);
  const cfg = opencode.buildConfig({ baseUrl: 'https://r/v1', models: [{ id: 'v', supports_images: true }], model: 'v', smallModel: 'v' });
  assert.deepEqual(cfg.provider.hostyourai.models.v.modalities.input, ['text', 'image']);
});

test('Codex starts on a reasoning effort the model takes', async () => {
  const codex = await import('../src/adapters/codex.js');
  assert.equal(codex.fitEffort('medium', ['none', 'low', 'high']), 'high');
  assert.equal(codex.fitEffort('xhigh', ['none', 'low', 'high']), 'high');
  assert.equal(codex.fitEffort('high', ['none', 'low', 'high']), null);
  assert.equal(codex.fitEffort('medium', undefined), null);
  assert.equal(codex.fitEffort('medium', []), null);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-codex-'));
  try {
    const env = { CODEX_HOME: home };
    assert.equal(codex.userEffort(env), 'medium');
    fs.writeFileSync(path.join(home, 'config.toml'), 'model = "gpt"\nmodel_reasoning_effort = "xhigh"\n\n[profiles.x]\nmodel_reasoning_effort = "low"\n');
    assert.equal(codex.userEffort(env), 'xhigh');
    const config = { baseUrl: 'https://r.example/v1', model: 'a/b', models: [{ id: 'a/b', reasoning_effort_values: ['none', 'low', 'high'] }] };
    const launch = codex.prepareLaunch({ bin: '/bin/codex', config, key: FAKE_KEY, args: ['exec', 'hi'], env });
    assert.ok(launch.args.includes('model_reasoning_effort="high"'), launch.args.join(' '));
    assert.ok(launch.notes.some((n) => /does not take reasoning effort "xhigh", so this session uses "high"/.test(n)));
    const fine = codex.prepareLaunch({ bin: '/bin/codex', config: { ...config, models: [{ id: 'a/b', reasoning_effort_values: ['low', 'high', 'xhigh'] }] }, key: FAKE_KEY, args: [], env });
    assert.ok(!fine.args.some((a) => a.startsWith('model_reasoning_effort')));
    // 14 Nov 2026: a row the router has not measured takes the standard levels, so xhigh (OpenAI's)
    // becomes high; the source behind GLM 5.3 refused xhigh.
    const unmeasured = codex.prepareLaunch({ bin: '/bin/codex', config: { ...config, models: [{ id: 'a/b' }] }, key: FAKE_KEY, args: [], env });
    assert.ok(unmeasured.args.includes('model_reasoning_effort="high"'), unmeasured.args.join(' '));
    // The model named with -m decides, not the plan's: here the plan's model takes xhigh, the -m one does not.
    const two = { ...config, model: 'x/y', models: [{ id: 'x/y', reasoning_effort_values: ['xhigh'] }, { id: 'a/b', reasoning_effort_values: ['none', 'low', 'high'] }] };
    const named = codex.prepareLaunch({ bin: '/bin/codex', config: two, key: FAKE_KEY, args: ['-m', 'a/b', 'exec', 'hi'], env });
    assert.ok(named.args.includes('model_reasoning_effort="high"'), named.args.join(' '));
    assert.ok(named.notes.some((n) => /^a\/b does not take/.test(n)));
    // An effort on the command line is the user's own: left alone.
    const own = codex.prepareLaunch({ bin: '/bin/codex', config, key: FAKE_KEY, args: ['-c', 'model_reasoning_effort=low'], env });
    assert.ok(!own.args.includes('model_reasoning_effort="high"'));
    assert.equal(codex.modelArg(['--model=q/r']), 'q/r');
    assert.equal(codex.modelArg(['-c', 'model="q/s"']), 'q/s');
    assert.equal(codex.modelArg(['exec', 'hi']), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
