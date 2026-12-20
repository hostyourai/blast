import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { withBudgets } from '../src/budget.js';
import { tempEnv, cleanup, sink } from './helpers.js';
import * as codex from '../src/adapters/codex.js';
import * as claude from '../src/adapters/claude.js';
import { claudeChoices, codexChoices } from '../src/subagents.js';

function models(count, width = 0) {
  return Array.from({ length: count }, (_, i) => ({
    id: 'team-' + (count - i) + 'x'.repeat(width), available: true, supports_tools: true, owned: true,
  }));
}

test('opting into delegation respects a personal Claude pin', (t) => {
  const env = tempEnv({ CLAUDE_CODE_SUBAGENT_MODEL: 'my-choice' });
  t.after(() => cleanup(env));
  const rows = models(2);
  const config = claude.buildConfig({ baseUrl: 'https://example.invalid/v1', models: rows, model: 'team-2' });
  const launch = claude.prepareLaunch({ env, config, models: rows, subagentModels: true, cwd: env.HOME });
  assert.equal(launch.env.CLAUDE_CODE_SUBAGENT_MODEL, 'my-choice');
  assert.ok(!launch.args.includes('--agents'));
});

for (const width of [0, 500]) {
  test('Claude limits the complete choice arguments in team order, extra id length ' + width, () => {
    const rows = models(130, width);
    const args = claudeChoices(rows, []);
    const roles = Object.values(JSON.parse(args[args.indexOf('--agents') + 1]));
    assert.ok(roles.length > 0 && roles.length <= 24);
    if (!width) assert.equal(roles.length, 24);
    assert.deepEqual(roles.map((r) => r.model), rows.slice(0, roles.length).map((m) => m.id));
    assert.ok(args.join(' ').length <= 12000);
    assert.match(args.join(' '), /more models/i);
  });

  test('Codex limits the complete choice arguments in team order, extra id length ' + width, (t) => {
    const env = tempEnv();
    t.after(() => cleanup(env));
    const rows = models(130, width);
    const overrides = [];
    const close = codexChoices(rows, env.HOME, overrides);
    t.after(close);
    const files = overrides.filter((v) => v.includes('.config_file=')).map((v) => JSON.parse(v.split('=')[1]));
    assert.ok(files.length > 0 && files.length <= 24);
    if (!width) assert.equal(files.length, 24);
    assert.match(fs.readFileSync(files[0], 'utf8'), /team-130/);
    const config = files.map((f) => fs.readFileSync(f, 'utf8')).join('');
    assert.ok(overrides.map((v) => '-c ' + v).join(' ').length + config.length <= 12000);
    assert.match(overrides.join(' '), /more models/i);
  });
}

test('Codex roles select warm team models through session config files', (t) => {
  const env = tempEnv();
  t.after(() => cleanup(env));
  const base = 'https://example.invalid/v1';
  const data = [{ ...models(1)[0], id: 'm' }, { ...models(1)[0], id: 'other', supports_images: true, price_class: 'low' }];
  const config = codex.buildConfig({ baseUrl: base, models: data.slice(0, 2), model: 'm' });
  const launch = codex.prepareLaunch({ bin: 'codex', env, config, cacheDir: env.HOME, subagentModels: true,
    budgets: [{ model: 'm', left: 12.4, limit: 50, reason: 'key' }], readBundled: () => [{ use_responses_lite: false }] });
  const files = launch.args.filter((a) => /^agents\.\w+\.config_file=/.test(a));
  assert.equal(files.length, 2);
  assert.match(fs.readFileSync(JSON.parse(files[1].split('=')[1]), 'utf8'), /model = "other"/);
  assert.ok(launch.args.some((a) => /description=.*other.*images.*low/.test(a)));
  assert.match(JSON.parse(fs.readFileSync(launch.configFile)).models[0].description, /12.40/);
  launch.cleanup();
});

test('the status command runs through sh with literal installation paths', { skip: process.platform === 'win32' }, (t) => {
  const env = tempEnv();
  t.after(() => cleanup(env));
  const script = path.join(env.HOME, "a $HOME `echo hi` ' here.cjs");
  fs.writeFileSync(script, "process.stdout.write(process.argv.slice(2).join(' '))");
  const original = process.argv[1];
  process.argv[1] = script;
  t.after(() => { process.argv[1] = original; });
  const config = claude.buildConfig({ baseUrl: 'https://example.invalid/v1', models: models(1), model: 'team-1' });
  const launch = claude.prepareLaunch({ env, config, cacheDir: env.HOME, cwd: env.HOME });
  const { statusLine } = JSON.parse(fs.readFileSync(launch.configFile));
  const out = execFileSync('/bin/sh', ['-c', statusLine.command], { env: { HOME: env.HOME }, encoding: 'utf8', stdio: 'pipe' });
  assert.equal(out, 'last --line');
});

test('the Codex subscription catalogue only labels billed team models', async (t) => {
  const env = tempEnv();
  t.after(() => cleanup(env));
  const baseUrl = 'https://example.invalid/v1';
  const team = [...models(1), { ...models(1)[0], id: 'gpt-test' }];
  const row = { spent: 1, limit: 5, left: 4, closed: false, resets_ms: null, reason: 'key' };
  const me = { model_budgets: team.map(({ id }) => ({ model: id, ...row })) };
  const launch = await withBudgets({ agent: 'codex', me, baseUrl, cacheDir: env.HOME, readAt: Date.now(),
    ownModel: codex.isOpenAiModel, err: sink() }, (opts) => codex.prepareSeatLaunch({
    ...opts, baseUrl, env, models: team, readBundled: () => [{ slug: 'gpt-test', use_responses_lite: false }],
  }));
  t.after(launch.cleanup);
  const rows = JSON.parse(fs.readFileSync(launch.configFile)).models;
  assert.deepEqual(rows.filter((r) => /EUR 4\.00/.test(r.description)).map((r) => r.slug), ['team-1']);
});
