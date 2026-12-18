import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CHANGELOG_URL, modelSwitch, stateFile } from '../src/model-switch.js';
import { code } from '../src/commands/code.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// Blast runs the best model of the moment (17 Dec 2026): a person sets one model per plan on the
// server, and the CLI remembers the last one it saw per plan. Another one is one line at the
// start: "Blast now runs X (was Y). What changed: hostyourai.com/blast/changelog".

const me = (plan, model) => ({ kind: 'payg', seats: [], plan, model });

test('the first launch only remembers; another model the next time is one line, said once', () => {
  const env = tempEnv();
  try {
    assert.equal(CHANGELOG_URL, 'hostyourai.com/blast/changelog');
    assert.equal(modelSwitch(me('blast', { id: 'acme/coder-1', name: 'Coder 1' }), env), null, 'nothing to compare with yet');
    assert.equal(modelSwitch(me('blast', { id: 'acme/coder-1', name: 'Coder 1' }), env), null, 'the same model');
    assert.equal(modelSwitch(me('blast', { id: 'acme/coder-2', name: 'Coder 2' }), env), 'Blast now runs Coder 2 (was Coder 1). What changed: hostyourai.com/blast/changelog');
    assert.equal(modelSwitch(me('blast', { id: 'acme/coder-2', name: 'Coder 2' }), env), null, 'said once');
    // Per plan: Pro has its own model, and its first sight says nothing.
    assert.equal(modelSwitch(me({ id: 'blast_pro', name: 'Blast Pro' }, 'acme/coder-pro'), env), null);
    assert.equal(modelSwitch(me('blast', 'acme/coder-2'), env), null, 'an id alone is the same model');
    assert.equal(modelSwitch(me({ id: 'blast_pro' }, 'acme/coder-pro-2'), env), 'Blast now runs acme/coder-pro-2 (was acme/coder-pro). What changed: hostyourai.com/blast/changelog');
    const file = stateFile(env);
    assert.equal(path.dirname(file), path.join(env.HOME, '.config', 'hyai'));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    // No plan or no model named: nothing said, nothing written; a broken file starts over.
    assert.equal(modelSwitch({ seats: [] }, env), null);
    assert.equal(modelSwitch(null, env), null);
    fs.writeFileSync(file, '{broken');
    assert.equal(modelSwitch(me('blast', 'acme/coder-3'), env), null);
    // Text from the router is printed: no escape sequences, no newlines.
    assert.equal(modelSwitch(me('blast', { id: 'acme/x', name: 'Bad\nName\u001b[31m' }), env), 'Blast now runs Bad Name (was acme/coder-3). What changed: hostyourai.com/blast/changelog');
  } finally {
    cleanup(env);
  }
});

test('a launch on a seat says it at the start', async () => {
  const seat = { id: 8, plan: 'blast', status: 'active', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], allowance: null };
  const env = tempEnv({ HYAI_TELEMETRY: 'off', HYAI_API_KEY: FAKE_KEY });
  try {
    for (const [model, expected] of [['acme/old', null], ['deepseek-ai/DeepSeek-V4.1-Flash', /^hyai code: Blast now runs deepseek-ai\/DeepSeek-V4\.1-Flash \(was acme\/old\)\. What changed: hostyourai\.com\/blast\/changelog$/m]]) {
      const router = await mockRouter({ blast: { kind: 'payg', seats: [seat], plan: 'blast', model } });
      try {
        env.HYAI_BASE_URL = router.baseUrl;
        env.HYAI_AGENT_BIN = fakeBin(env);
        const err = sink();
        assert.equal(await code([], { env, err, spawnImpl: recordSpawn(0).spawnImpl }), 0);
        if (expected) assert.match(err.text(), expected);
        else assert.doesNotMatch(err.text(), /Blast now runs/);
      } finally {
        await router.close();
      }
    }
  } finally {
    cleanup(env);
  }
});

// Review of 17 Dec 2026: the switch is remembered when its line is said, not before. A launch that
// stops before the start (the agent is not installed) leaves the line for the next one.
test('a launch that stops before its start does not use up the line', async () => {
  const seat = { id: 8, plan: 'blast', status: 'active', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], allowance: null };
  const env = tempEnv({ HYAI_TELEMETRY: 'off', HYAI_API_KEY: FAKE_KEY });
  try {
    const launch = async (model, installed) => {
      const router = await mockRouter({ blast: { kind: 'payg', seats: [seat], plan: 'blast', model } });
      try {
        env.HYAI_BASE_URL = router.baseUrl;
        env.HYAI_AGENT_BIN = installed ? fakeBin(env) : path.join(env.HOME, 'nowhere', 'opencode');
        const err = sink();
        const status = await code([], { env, err, spawnImpl: recordSpawn(0).spawnImpl }).catch((e) => e);
        return { status, text: err.text() };
      } finally {
        await router.close();
      }
    };
    assert.equal((await launch('acme/old', true)).status, 0);
    const failed = await launch('deepseek-ai/DeepSeek-V4.1-Flash', false);
    assert.ok(failed.status instanceof Error, 'the agent is not there');
    const next = await launch('deepseek-ai/DeepSeek-V4.1-Flash', true);
    assert.match(next.text, /Blast now runs deepseek-ai\/DeepSeek-V4\.1-Flash \(was acme\/old\)/);
  } finally {
    cleanup(env);
  }
});
