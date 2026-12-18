import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as claude from '../src/adapters/claude.js';
import * as codex from '../src/adapters/codex.js';
import { cleanup, tempEnv } from './helpers.js';

// Reported 14 Nov 2026: voice stops working when Claude Code runs through hyai. Measured
// on Claude Code 2.1.325 and Codex 0.169.0.

const BASE = 'https://acme.route.hostyourai.com/v1';
const KEY = 'hyr-test-not-a-real-key-0000000000';
const MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash';

function overridesOf(launch) {
  return launch.args.filter((_, i) => launch.args[i - 1] === '-c');
}

function withVoice(env, on) {
  const file = path.join(env.HOME, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ voiceEnabled: on }));
}

test('Claude Code on the own login keeps everything voice needs', () => {
  const env = tempEnv();
  try {
    withVoice(env, true);
    const launch = claude.prepareSeatLaunch({ bin: '/bin/claude', baseUrl: BASE, key: KEY, env, cwd: env.HOME });
    // Any of these turns Claude Code's claude.ai sign-in off, and /voice with it.
    for (const name of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
      assert.equal(launch.env[name], undefined, name);
    }
    assert.equal(launch.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined);
    assert.ok(!launch.notes.includes(claude.VOICE_ON_NOTE), 'voice works here, nothing to say');
  } finally {
    cleanup(env);
  }
});

test('Claude Code on the team models without the voice bridge keeps the router key and adds nothing', () => {
  const env = tempEnv();
  try {
    withVoice(env, true);
    const config = claude.buildConfig({ baseUrl: BASE, models: [{ id: MODEL }], model: MODEL });
    const launch = claude.prepareLaunch({ bin: '/bin/claude', config, key: KEY, env, cacheDir: null });
    assert.equal(launch.env.ANTHROPIC_AUTH_TOKEN, KEY);
    for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS']) assert.equal(launch.env[name], undefined, name);
    assert.doesNotMatch(claude.VOICE_ON_NOTE + claude.voiceOffNote('x'), /[\u2013\u2014]/, 'no dashes in copy');
  } finally {
    cleanup(env);
  }
});

test('voiceEnabled reads CLAUDE_CONFIG_DIR and survives a broken file', () => {
  const env = tempEnv();
  try {
    const dir = path.join(env.HOME, 'other');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ voiceEnabled: true }));
    assert.equal(claude.voiceEnabled({ env: { ...env, CLAUDE_CONFIG_DIR: dir } }), true);
    assert.equal(claude.voiceEnabled({ env }), false);
    fs.writeFileSync(path.join(dir, 'settings.json'), '{not json');
    assert.equal(claude.voiceEnabled({ env: { ...env, CLAUDE_CONFIG_DIR: dir } }), false);
  } finally {
    cleanup(env);
  }
});

test('Codex voice opens its socket at the router on both launches, never at OpenAI', () => {
  const env = tempEnv();
  try {
    const want = 'experimental_realtime_ws_base_url="https://acme.route.hostyourai.com/v1/codex/realtime"';
    const seat = codex.prepareSeatLaunch({ bin: '/bin/codex', baseUrl: BASE, key: KEY, env, readBundled: () => null });
    assert.ok(overridesOf(seat).includes(want), overridesOf(seat).join('\n'));
    const config = codex.buildConfig({ baseUrl: BASE, models: [{ id: MODEL }], model: MODEL });
    const router = codex.prepareLaunch({ bin: '/bin/codex', config, key: KEY, env, cacheDir: null, readBundled: () => null });
    assert.ok(overridesOf(router).includes(want), overridesOf(router).join('\n'));
    // The key never sits in the argument list, where ps would show it.
    for (const launch of [seat, router]) assert.ok(launch.args.every((a) => !a.includes(KEY)));
  } finally {
    cleanup(env);
  }
});

test('voiceBase takes the router address with or without /v1', () => {
  for (const base of ['https://acme.route.hostyourai.com/v1', 'https://acme.route.hostyourai.com/v1/', 'https://acme.route.hostyourai.com']) {
    assert.equal(codex.voiceBase(base), 'https://acme.route.hostyourai.com/v1/codex/realtime', base);
  }
});
