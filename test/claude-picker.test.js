import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as claude from '../src/adapters/claude.js';
import { FAKE_KEY } from './helpers.js';

// What a person sees in Claude Code on the team's models: the start screen and /model.
// Measured on Claude Code 2.1.330 against a local router, 23 Nov 2026.

const TEAM = 'https://acme.route.hostyourai.com/v1';
const PLATFORM = 'https://hostyourai.com/api/v1';

function written(launch) {
  return JSON.parse(fs.readFileSync(launch.configFile, 'utf8'));
}

function withCache(fn) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-claude-picker-'));
  try {
    return fn(cacheDir);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
}

test('a row reads as a model name, and still says which id it is', () => {
  // hyai-route sends no display_name: the row used to be titled with the raw slug.
  const { picker } = claude.buildConfig({ baseUrl: TEAM, models: [{ id: 'zai-org/GLM-5.3-Flash', context_length: 1048576 }, { id: 'gpt-6-luna', context_length: 200000 }], model: 'gpt-6-luna' });
  assert.equal(picker[0].label, 'GLM 5.3 Flash');
  assert.match(picker[0].description, /^zai-org\/GLM-5\.3-Flash, /, 'the id to type after --model stays in sight');
  // An API id without a publisher is the name people know it by: it stays as it is, once.
  assert.equal(picker[1].label, 'gpt-6-luna');
  assert.doesNotMatch(picker[1].description, /gpt-6-luna/);
  // The router's own name for a model wins.
  const named = claude.buildConfig({ baseUrl: PLATFORM, models: [{ id: 'zai-org/GLM-5.3', display_name: 'GLM 5.3 (EU)' }], model: 'zai-org/GLM-5.3' }).picker[0];
  assert.equal(named.label, 'GLM 5.3 (EU)');
});

test('a row says where the model runs without claiming more than the router told', () => {
  const rows = [{ id: 'gpt-6-luna', context_length: 200000 }];
  // On a team's own router a model may run on the team's own provider key: it is not ours to claim.
  const team = claude.buildConfig({ baseUrl: TEAM, models: rows, model: 'gpt-6-luna' }).picker[0];
  assert.equal(team.description, "your team's router, 200k context");
  const ours = claude.buildConfig({ baseUrl: PLATFORM, models: rows, model: 'gpt-6-luna' }).picker[0];
  assert.equal(ours.description, 'HostYourAI router, 200k context');
  const own = claude.buildConfig({ baseUrl: PLATFORM, models: [{ id: 'gpt-6-luna', owned: true, own_key: true }, { id: 'acme/box', owned: true }], model: 'gpt-6-luna' }).picker;
  assert.equal(own[0].description, 'your own provider key');
  assert.equal(own[1].description, 'acme/box, your own dedicated instance');
});

test('a window of a million tokens reads as 1M, not 1049k', () => {
  const { picker } = claude.buildConfig({ baseUrl: TEAM, models: [{ id: 'a', context_length: 1048576 }, { id: 'b', served_context_length: 131072, context_length: 262144 }, { id: 'c' }], model: 'a' });
  assert.match(picker[0].description, /, 1M context$/);
  assert.match(picker[1].description, /, 131k context$/);
  assert.doesNotMatch(picker[2].description, /context/, 'no window the router did not give');
});

test('every model is in the picker once', () => {
  const { picker } = claude.buildConfig({ baseUrl: TEAM, models: [{ id: 'gpt-6-luna' }, { id: 'gpt-6-luna' }, { id: 'hyai/auto' }], autopilot: { id: 'hyai/auto' }, model: 'gpt-6-luna' });
  assert.deepEqual(picker.map((o) => o.model), ['gpt-6-luna', 'hyai/auto']);
});

test('a model with a smaller window than a million tokens is not shown or run as a [1m] variant', () => {
  // Claude Code 2.1.330 showed "Default (currently gpt-6-luna[1m])" for a 200k model, and an
  // id with [1m] is sized at a million tokens whatever CLAUDE_CODE_MAX_CONTEXT_TOKENS says.
  const config = claude.buildConfig({ baseUrl: TEAM, models: [{ id: 'gpt-6-luna', context_length: 200000 }, { id: 'big', context_length: 1048576 }], model: 'gpt-6-luna' });
  const small = claude.prepareLaunch({ bin: '/bin/claude', config, key: FAKE_KEY, env: {} });
  assert.equal(small.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '200000');
  assert.equal(small.env.CLAUDE_CODE_DISABLE_1M_CONTEXT, '1');
  // A model that does take a million tokens keeps its window.
  const big = claude.prepareLaunch({ bin: '/bin/claude', config: { ...config, model: 'big', context: 1048576 }, key: FAKE_KEY, env: {} });
  assert.equal(big.env.CLAUDE_CODE_DISABLE_1M_CONTEXT, undefined);
  // A window the router did not give: nothing is claimed either way.
  const unknown = claude.buildConfig({ baseUrl: TEAM, models: [{ id: 'new-model' }], model: 'new-model' });
  const blind = claude.prepareLaunch({ bin: '/bin/claude', config: unknown, key: FAKE_KEY, env: {} });
  assert.equal(blind.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
  assert.equal(blind.env.CLAUDE_CODE_DISABLE_1M_CONTEXT, undefined);
  // A Claude model the router serves (the team's own Anthropic key) has a 1M window of its own
  // that the switch would cut to 200k after a /model: it stays off.
  const mixed = claude.buildConfig({ baseUrl: TEAM, models: [{ id: 'gpt-6-luna', context_length: 200000 }, { id: 'claude-sonnet-5-5', context_length: 1000000 }], model: 'gpt-6-luna' });
  assert.equal(claude.prepareLaunch({ bin: '/bin/claude', config: mixed, key: FAKE_KEY, env: {} }).env.CLAUDE_CODE_DISABLE_1M_CONTEXT, undefined);
  // What the user set in the shell themselves is theirs.
  const mine = claude.prepareLaunch({ bin: '/bin/claude', config, key: FAKE_KEY, env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '120000', CLAUDE_CODE_DISABLE_1M_CONTEXT: '0' } });
  assert.equal(mine.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '120000');
  assert.equal(mine.env.CLAUDE_CODE_DISABLE_1M_CONTEXT, '0');
});

test('--model with a team model starts the whole session on it, with its own window', () => {
  // hyai run claude --model gpt-6-luna ran the session on gpt-6-luna with the window of the
  // configured model, and sent subagents and the Default row to that other model.
  const models = [{ id: 'acme/box', owned: true, context_length: 32768 }, { id: 'gpt-6-luna', context_length: 200000 }, { id: 'small', context_length: 64000 }];
  const config = claude.buildConfig({ baseUrl: TEAM, models, model: 'acme/box', smallModel: 'small' });
  for (const args of [['--model', 'gpt-6-luna', '-p', 'hi'], ['--model=gpt-6-luna']]) {
    const launch = claude.prepareLaunch({ bin: '/bin/claude', config, key: FAKE_KEY, args, env: {} });
    assert.equal(launch.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '200000');
    assert.equal(launch.env.ANTHROPIC_MODEL, 'gpt-6-luna');
    assert.equal(launch.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'gpt-6-luna');
    assert.equal(launch.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'gpt-6-luna');
    assert.equal(launch.env.CLAUDE_CODE_SUBAGENT_MODEL, 'gpt-6-luna');
    assert.equal(launch.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'small', 'the small model stays the small model');
    assert.deepEqual(launch.args, args, 'the arguments pass untouched');
  }
  // A name that is no team row (an alias, a typo) changes nothing: Claude Code resolves it.
  const alias = claude.prepareLaunch({ bin: '/bin/claude', config, key: FAKE_KEY, args: ['--model', 'sonnet'], env: {} });
  assert.equal(alias.env.ANTHROPIC_MODEL, 'acme/box');
  assert.equal(alias.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '32768');
});

test('a model the user put in their own Claude Code settings stays in /model', () => withCache((cacheDir) => {
  // Our lineup replaces the built-in one, and Claude Code takes the whole lineup from the
  // highest settings source that has one: the user's own rows would be gone without this.
  const home = path.join(cacheDir, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({
    modelPicker: { options: [{ model: 'my/own-model', label: 'Mine', description: 'my pick' }, { model: 'gpt-6-luna', label: 'dup' }, { label: 'no model' }, 'junk'] },
  }));
  const config = claude.buildConfig({ baseUrl: TEAM, models: [{ id: 'gpt-6-luna', context_length: 200000 }], model: 'gpt-6-luna' });
  const env = { HOME: home, ANTHROPIC_CUSTOM_MODEL_OPTION: 'my/test-model', ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: 'Test model' };
  const launch = claude.prepareLaunch({ bin: '/bin/claude', config, key: FAKE_KEY, env, cacheDir });
  const picker = written(launch).modelPicker;
  assert.equal(picker.replaceBuiltInOptions, true);
  assert.deepEqual(picker.options.map((o) => o.model), ['gpt-6-luna', 'my/own-model', 'my/test-model']);
  assert.deepEqual(picker.options[1], { model: 'my/own-model', label: 'Mine', description: 'my pick' });
  assert.equal(picker.options[2].label, 'Test model');
  assert.match(picker.options[2].description, /your own setting/);
  assert.equal(picker.options[0].label, 'gpt-6-luna', "the team's row is not relabelled by a duplicate");
  // The user's file is read, never written.
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'))).join(), 'modelPicker');
}));

test('a provider is never named in a row of our shared models', () => {
  const rows = [{ id: 'zai-org/GLM-5.3', display_name: 'GLM 5.3', owned_by: 'hostyourai', provider: 'upstream-a', served_by: 'upstream-b', served_context_length: 131072 }];
  const text = JSON.stringify(claude.buildConfig({ baseUrl: PLATFORM, models: rows, model: 'zai-org/GLM-5.3' }).picker);
  assert.doesNotMatch(text, /upstream-a|upstream-b/i);
});

test('a session that can reach a Claude model keeps the 1M window', () => {
  // CLAUDE_CODE_DISABLE_1M_CONTEXT cuts a real Claude model with a native 1M window to 200k.
  const config = claude.buildConfig({ baseUrl: TEAM, models: [{ id: 'gpt-6-luna', context_length: 200000 }], model: 'gpt-6-luna' });
  const flag = (args, env = {}, cacheDir = null) => claude.prepareLaunch({ bin: '/bin/claude', config, key: FAKE_KEY, args, env, cacheDir }).env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
  assert.equal(flag([]), '1', 'no Claude model in reach: the switch is on');
  // --model with a Claude model outside the team's lineup, in every spelling Claude Code knows.
  for (const name of ['claude-sonnet-5-5', 'sonnet', 'opus[1m]', 'us.anthropic.claude-opus-4-8', 'anthropic/claude-opus-4-8']) {
    assert.equal(flag(['--model', name]), undefined, name);
  }
  // A Claude row the user added to /model themselves.
  assert.equal(flag([], { ANTHROPIC_CUSTOM_MODEL_OPTION: 'my-gateway/claude-opus-5-5' }), undefined);
  withCache((cacheDir) => {
    const home = path.join(cacheDir, 'home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ modelPicker: { options: [{ model: 'claude-opus-5-5' }] } }));
    assert.equal(flag([], { HOME: home }), undefined, 'also without a cache folder to write the lineup to');
    assert.equal(flag([], { HOME: home }, cacheDir), undefined);
  });
  // A team row under a publisher.
  const routed = claude.buildConfig({ baseUrl: TEAM, models: [{ id: 'gpt-6-luna', context_length: 200000 }, { id: 'anthropic/claude-sonnet-5-5' }], model: 'gpt-6-luna' });
  assert.equal(claude.prepareLaunch({ bin: '/bin/claude', config: routed, key: FAKE_KEY, env: {} }).env.CLAUDE_CODE_DISABLE_1M_CONTEXT, undefined);
});

test('the model on the command line is read the way Claude Code reads it', () => {
  // Measured on Claude Code 2.1.330, 23 Nov 2026: the last --model wins; an option that takes a
  // value takes the next argument whatever it looks like; an optional value is not taken when it
  // starts with a dash; everything after -- is the prompt.
  assert.equal(claude.modelArg(['--model', 'a', '--model', 'b']), 'b');
  assert.equal(claude.modelArg(['--model=a', '-p', '--model', 'b']), 'b');
  assert.equal(claude.modelArg(['--model', 'b', '--model=a']), 'a');
  for (const option of ['--append-system-prompt', '--system-prompt', '--settings', '-n', '--name', '--fallback-model', '--betas', '--allowedTools', '--mcp-config']) {
    assert.equal(claude.modelArg([option, '--model=big']), null, option);
    // The option takes "--model" itself as its value: "big" is then a prompt, not a model.
    assert.equal(claude.modelArg([option, '--model', 'big']), null, option);
  }
  assert.equal(claude.modelArg(['--append-system-prompt', '--model', '--model', 'big']), 'big');
  assert.equal(claude.modelArg(['--append-system-prompt=x', '--model', 'big']), 'big', 'a value given with = takes no second argument');
  assert.equal(claude.modelArg(['--debug', '--model=big']), 'big', 'an optional value is not a dash argument');
  assert.equal(claude.modelArg(['-p', 'hi', '--', '--model=big']), null);
  assert.equal(claude.modelArg(['--model', 'a', '--', '--model', 'b']), 'a');
  assert.equal(claude.modelArg(['--model']), null);
  assert.equal(claude.modelArg(['-p', 'please use --model=big']), null);
  // The launch follows it: prompt text never moves the session to another model.
  const models = [{ id: 'small', context_length: 64000 }, { id: 'big', context_length: 1048576 }];
  const config = claude.buildConfig({ baseUrl: TEAM, models, model: 'small' });
  const launch = claude.prepareLaunch({ bin: '/bin/claude', config, key: FAKE_KEY, args: ['--append-system-prompt', '--model=big'], env: {} });
  assert.equal(launch.env.ANTHROPIC_MODEL, 'small');
  assert.equal(launch.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '64000');
});

test('a model named like an object property gets its own window, or none', () => {
  // A plain object as the lookup answered `__proto__` with Object.prototype: the window went
  // out as "[object Object]".
  for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const bare = claude.buildConfig({ baseUrl: TEAM, models: [{ id: 'small', context_length: 64000 }, { id: name }], model: 'small' });
    const none = claude.prepareLaunch({ bin: '/bin/claude', config: bare, key: FAKE_KEY, args: ['--model', name], env: {} });
    assert.equal(none.env.ANTHROPIC_MODEL, name);
    assert.equal(none.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined, name);
    const sized = claude.buildConfig({ baseUrl: TEAM, models: [{ id: 'small', context_length: 64000 }, { id: name, context_length: 200000 }], model: 'small' });
    const own = claude.prepareLaunch({ bin: '/bin/claude', config: sized, key: FAKE_KEY, args: ['--model', name], env: {} });
    assert.equal(own.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '200000', name);
  }
});
