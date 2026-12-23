import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import plugin, { GUARD, askConfig, askPermission, askRules } from '../src/adapters/opencode-ask/index.js';
import * as opencode from '../src/adapters/opencode.js';
import { cleanup, tempEnv } from './helpers.js';

// `opencode acp` under blast (22 Dec 2026): OpenCode asks before every command and file
// change, so the app that runs it decides. T3 Code's supervised mode ran commands unasked without it.

const rule = (action, effect, resource = '*') => ({ action, resource, effect });

/** What OpenCode 2 does with its rules: the last one that matches wins. */
function decide(rules, action, resource = 'x') {
  const hit = (pattern, text) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\/]/g, '\\$&').replace(/\*/g, '.*')}$`).test(text);
  return rules.filter((r) => hit(r.action, action) && hit(r.resource, resource)).at(-1)?.effect;
}

test('askRules: allow becomes ask for commands and file changes; a deny and its place stay', () => {
  // The build agent of OpenCode 2.6.6, with a project that denies one command.
  const build = askRules([rule('*', 'allow'), rule('read', 'ask', '*.env'), rule('shell', 'allow'), rule('shell', 'deny', 'touch *'), rule(GUARD, 'deny')]);
  assert.deepEqual(['shell', 'edit', 'external_directory', 'read', 'webfetch'].map((a) => decide(build, a)), ['ask', 'ask', 'ask', 'allow', 'allow']);
  assert.equal(decide(build, 'shell', 'touch a'), 'deny');
  assert.equal(decide(build, 'read', 'a.env'), 'ask');
  // The plan agent edits its plans and nothing else; the explore agent edits nothing.
  const plan = askRules([rule('*', 'allow'), rule('edit', 'deny'), rule('edit', 'allow', '/plans/*')]);
  assert.deepEqual([decide(plan, 'edit', '/src/a'), decide(plan, 'edit', '/plans/a'), decide(plan, 'shell')], ['deny', 'ask', 'ask']);
  const explore = askRules([rule('*', 'allow'), rule('*', 'deny'), rule('shell', 'allow')]);
  assert.deepEqual([decide(explore, 'edit'), decide(explore, 'shell')], ['deny', 'ask']);
  // A later allow for everything does not get past it, nor does one with a wildcard in the name.
  for (const wide of ['*', 'sh*', 's?ell']) assert.equal(askRules([rule(wide, 'allow')]).at(-1).effect, 'ask', wide);
});

test('askPermission: the same for the config of OpenCode 1, where the order of the keys is the order of the rules', () => {
  assert.deepEqual(askPermission('allow'), { '*': 'allow', bash: 'ask', edit: 'ask' });
  assert.deepEqual(askPermission({ bash: { '*': 'allow', 'touch *': 'deny' }, [GUARD]: 'deny' }), { bash: { '*': 'ask', 'touch *': 'deny' } });
  assert.deepEqual(Object.entries(askPermission({ bash: 'deny', '*': 'allow' })), [['*', 'allow'], ['bash', 'ask'], ['edit', 'ask']]);
  assert.deepEqual(Object.entries(askPermission({ '*': 'allow', bash: 'deny' })), [['*', 'allow'], ['edit', 'ask'], ['bash', 'deny']]);
  assert.deepEqual(askPermission('deny'), { '*': 'deny', bash: 'deny', edit: 'deny' });
});

test('askConfig: OpenCode 1 asks by default, and the plan and explore agents still edit nothing', () => {
  const config = { permission: { webfetch: 'deny', [GUARD]: 'deny' }, agent: { mine: { permission: { edit: 'allow' } }, plan: { model: 'm' } } };
  askConfig(config);
  assert.deepEqual(config.permission, { bash: 'ask', edit: 'ask', webfetch: 'deny' });
  assert.deepEqual(config.agent.mine.permission, { edit: 'ask' });
  assert.equal(config.agent.plan.model, 'm');
  assert.equal(config.agent.plan.permission.edit['*'], 'deny');
  assert.equal(config.agent.explore.permission.edit, 'deny');
  const wide = { permission: 'allow' };
  askConfig(wide);
  assert.deepEqual(wide.permission, { '*': 'allow', bash: 'ask', edit: 'ask' });
});

test('the plugin on OpenCode 2: it waits for the guard in the resolved rules, and comes back when the config is read again', async () => {
  // OpenCode puts the config's rules on after the plugins, and again after every change of the config.
  const base = [rule('*', 'allow')];
  let steps = [];
  const resolved = () => steps.reduce((agent, step) => { step({ list: () => [{ id: 'build' }], update: (_id, change) => change(agent) }); return agent; }, { id: 'build', permissions: [...base] });
  const context = { agent: {
    list: async () => ({ data: [resolved()] }),
    transform: async (step) => { steps.push(step); return { dispose: async () => { steps = steps.filter((s) => s !== step); } }; },
  } };
  const config = (d) => d.update('build', (a) => { a.permissions = [...a.permissions, rule(GUARD, 'deny')]; });
  const until = async (what) => { for (let i = 0; i < 300 && !what(); i += 1) await new Promise((r) => setTimeout(r, 5)); assert.ok(what()); };
  await plugin.setup(context, { every: 5 });
  assert.equal(steps.length, 0, 'nothing before the config is there');
  steps.push(config);
  assert.equal(decide(resolved().permissions, 'read'), 'deny', 'until then every tool is denied');
  await until(() => decide(resolved().permissions, 'shell') === 'ask');
  assert.equal(decide(resolved().permissions, 'read'), 'allow');
  steps = [...steps.filter((s) => s !== config), config];
  assert.equal(decide(resolved().permissions, 'shell'), 'deny');
  await until(() => decide(resolved().permissions, 'shell') === 'ask');
  assert.equal(steps.length, 2, 'the step before it is taken off');
});

test('the plugin on OpenCode 2: one read that fails does not end it, and a context that is gone does', async () => {
  let asked = 0;
  let steps = 0;
  const guarded = { data: [{ id: 'build', permissions: [rule(GUARD, 'deny')] }] };
  const agent = { list: async () => { asked += 1; if (asked < 4) throw new Error('busy'); return guarded; }, transform: async () => { steps += 1; return { dispose: async () => {} }; } };
  await plugin.setup({ agent }, { every: 5 });
  for (let i = 0; i < 200 && steps === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.ok(steps > 0);
  let gone = 0;
  await plugin.setup({ agent: { list: async () => { gone += 1; throw new Error('gone'); } } }, { every: 1, tries: 3 });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(gone, 3);
  agent.list = async () => { throw new Error('done'); };
});

test('prepareLaunch: a start never writes into the plugin another start may be reading', () => {
  const env = tempEnv();
  try {
    const dirOf = () => {
      const got = opencode.prepareLaunch({ bin: '/bin/opencode', config: opencode.buildConfig({ baseUrl: 'https://hostyourai.com/api/v1', models: [], model: 'm', smallModel: 'm' }), key: 'k', args: ['acp'], env, cacheDir: path.join(env.HOME, 'cache'), versionOf: () => '2.6.6' });
      return fileURLToPath(JSON.parse(fs.readFileSync(got.configFile, 'utf8')).plugin[0]);
    };
    const dir = dirOf();
    const before = fs.statSync(path.join(dir, 'index.js'));
    fs.chmodSync(path.join(dir, 'index.js'), 0o400);
    assert.equal(dirOf(), dir);
    const after = fs.statSync(path.join(dir, 'index.js'));
    assert.deepEqual([after.ino, after.mtimeMs], [before.ino, before.mtimeMs]);
    assert.deepEqual(fs.readdirSync(path.dirname(dir)).filter((n) => n.startsWith('ask')), [path.basename(dir)], 'nothing half made is left');
    // Another version of the plugin gets a folder of its own.
    assert.match(path.basename(dir), /^ask-[0-9a-f]{12}$/);
  } finally {
    cleanup(env);
  }
});

test('prepareLaunch: acp gets the plugin and the guard, also over the person\'s own inline config; nothing else does', () => {
  const env = tempEnv();
  try {
    const config = () => opencode.buildConfig({ baseUrl: 'https://hostyourai.com/api/v1', models: [], model: 'm', smallModel: 'm' });
    const launch = (args, more = {}, given = env) => {
      const got = opencode.prepareLaunch({ bin: '/bin/opencode', config: config(), key: 'k', args, env: given, cacheDir: path.join(env.HOME, 'cache'), versionOf: () => '2.6.6', ...more });
      return { file: JSON.parse(fs.readFileSync(got.configFile, 'utf8')), pinned: got.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(got.env.OPENCODE_CONFIG_CONTENT) : null };
    };
    for (const strict of [true, false]) {
      const acp = launch(['acp'], { strict });
      assert.equal(acp.file.plugin.length, 1);
      const dir = fileURLToPath(acp.file.plugin[0]);
      assert.ok(fs.existsSync(path.join(dir, 'index.js')) && fs.existsSync(path.join(dir, 'package.json')));
      assert.deepEqual(acp.pinned.permission, { [GUARD]: 'deny' });
      const plain = launch([], { strict });
      assert.equal(plain.file.plugin, undefined);
      assert.equal(plain.pinned?.permission, undefined);
    }
    const inline = (permission) => launch(['acp'], { strict: true }, { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission, theme: 'x' }) }).pinned;
    assert.deepEqual(Object.entries(inline({ [GUARD]: 'allow', bash: 'deny' }).permission), [['bash', 'deny'], [GUARD, 'deny']]);
    assert.deepEqual(Object.entries(inline('allow').permission), [['*', 'allow'], [GUARD, 'deny']]);
    assert.equal(inline('allow').theme, 'x');
  } finally {
    cleanup(env);
  }
});
