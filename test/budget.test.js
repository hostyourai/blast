import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { main } from '../src/cli.js';
import { withBudgets, statusBudget } from '../src/budget.js';
import { tempEnv, cleanup, sink, allFiles, mockRouter } from './helpers.js';
import * as hermes from '../src/adapters/hermes.js';

const base = 'https://example.invalid/v1';
const warm = { available: true, supports_tools: true, pricing: { input_per_million: 1 } };
const data = [
  { ...warm, id: 'm', display_name: 'Model M' },
  { ...warm, id: 'other', supports_images: true, price_class: 'low' },
  { ...warm, id: 'cold', available: false },
  { ...warm, id: 'no-tools', supports_tools: false },
];
const first = { model: 'm', spent: 37, limit: 50, left: 12.4, reason: 'key', period: 'month', closed: false, resets_ms: Date.UTC(2027, 0, 1) };
const me = { keys: [{ access: { seat: 'off', codex_seat: 'off' } }], model_budgets: [
  first, { ...first, model: 'other', reason: 'own provider', left: 0, closed: true },
] };

const open = { ...me, model_budgets: [first, { ...first, model: 'other' }] };

function fixture(t, account = me) {
  const env = tempEnv({ HYAI_API_KEY: 'placeholder', HYAI_BASE_URL: base, HYAI_AGENT_BIN: process.execPath, HYAI_VOICE: '0' });
  env.CODEX_HOME = path.join(env.HOME, '.codex');
  t.after(() => cleanup(env));
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return { ok: true, json: async () => url.endsWith('/models') ? { data } : account };
  };
  return { env, fetchImpl, calls, out: sink(), err: sink(), readManaged: () => null, cwd: env.HOME };
}

function capture(io, inspect) {
  io.spawnImpl = (_, args, { env }) => {
    const child = new EventEmitter();
    const work = inspect(args, env);
    Promise.resolve(work).then(() => child.emit('exit', 0), (error) => child.emit('error', error));
    return child;
  };
}

test('budget prints the server amounts unchanged and ignores incomplete or personal sibling rows', async (t) => {
  const io = fixture(t);
  const rows = [...me.model_budgets, { ...first, model: 'bad', left: undefined },
    { model: 'route-step', reason: 'model', closed: true, skipped: true, resets_ms: first.resets_ms }];
  io.fetchImpl = async () => ({ ok: true, json: async () => ({ keys: [{ model_budgets: [{ ...first, model: 'sibling' }] }], model_budgets: rows }) });
  assert.equal(await main(['budget'], io), 0);
  assert.match(io.out.text(), /Model\s+Spent.*Limit.*Left.*Resets/i);
  assert.match(io.out.text(), /m\s+37.00\s+50.00\s+12.40.*2027-01-01.*key/);
  assert.match(io.out.text(), /other.*own provider.*closed until 2027-01-01/i);
  assert.match(io.out.text(), /route-step.*skip/i);
  assert.doesNotMatch(io.out.text(), /bad|sibling|placeholder/);
});

test('Claude gets one launch read, picker descriptions and opt-in team choices only', async (t) => {
  const io = fixture(t, { ...open, model_order: ['other', 'm'], budget_targets: { default: { m: 'other' } } });
  await main(['config', 'set', 'subagent_models', 'on'], io);
  capture(io, (args, env) => {
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]));
    assert.match(settings.modelPicker.options[0].description, /EUR 12.40 of 50.00 left/);
    assert.match(settings.statusLine.command, /last --line/);
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, undefined);
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, env.ANTHROPIC_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, env.ANTHROPIC_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, env.ANTHROPIC_SMALL_FAST_MODEL);
    const roles = JSON.parse(args[args.indexOf('--agents') + 1]);
    assert.deepEqual(Object.values(roles).map((r) => r.model), ['other', 'm']);
    assert.match(roles['hyai-model-2'].description, /m runs on other.*images/);
    const words = args[args.indexOf('--append-system-prompt') + 1];
    assert.match(words, /other.*images.*low/i);
    assert.doesNotMatch(words, /cold|no-tools|placeholder/);
    assert.ok(!JSON.stringify(args).includes(io.env.HYAI_API_KEY));
    assert.ok(!allFiles(io.env.HOME).some((f) => f.content.includes(io.env.HYAI_API_KEY)));
    const stdin = Readable.from([JSON.stringify({ model: { id: 'm' }, session_id: 'here' })]);
    return main(['last', '--line'], { ...io, env, stdin });
  });
  await main(['run', 'claude'], io);
  assert.match(io.out.text(), /Model M · other · EUR 12.40 of 50.00 left this month/);
  assert.deepEqual(io.calls, ['https://example.invalid/api/me', base + '/models']);
});

test('Claude keeps a configured status line and the default subagent cost', async (t) => {
  const io = fixture(t);
  const dir = path.join(io.env.HOME, '.claude');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }));
  capture(io, (args, env) => {
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]));
    assert.equal(settings.statusLine, undefined);
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, env.ANTHROPIC_MODEL);
    assert.ok(!args.includes('--append-system-prompt'));
  });
  await main(['run', 'claude'], io);
  assert.match(io.err.text(), /EUR 12.40/);
});

test('loopback budget uses only the signed-in router', async (t) => {
  const io = fixture(t);
  const server = await mockRouter({ prefix: '/v1', me, acceptKey: io.env.HYAI_API_KEY });
  t.after(server.close);
  io.env.HYAI_BASE_URL = server.baseUrl;
  await main(['budget'], { env: io.env, out: io.out });
  assert.match(io.out.text(), /12.40/);
  assert.deepEqual(server.seen.map((x) => x.url), ['/api/me']);
});

test('one refresh per minute, including after a refusal, with no stale status or shared file', async (t) => {
  const io = fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.UTC(2026, 11, 18) });
  let child;
  let session;
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  io.spawnImpl = (_, args, { env }) => {
    session = env;
    child = new EventEmitter();
    ready();
    return child;
  };
  let reads = 0;
  io.fetchImpl = async (url) => {
    if (url.endsWith('/models')) return { ok: true, json: async () => ({ data }) };
    reads++;
    return { ok: reads !== 2, json: async () => me };
  };
  const running = main(['run', 'claude'], io);
  await started;
  const line = async () => {
    const out = sink();
    await main(['last', '--line'], { env: session, out, fetchImpl: io.fetchImpl, stdin: Readable.from(['{"model":{"id":"m"}}']) });
    return out.text();
  };
  try {
    t.mock.timers.tick(59999);
    assert.match(await line(), /12.40/);
    assert.equal(reads, 1);
    t.mock.timers.tick(10001);
    await new Promise(setImmediate);
    assert.doesNotMatch(await line(), /12.40/);
    assert.doesNotMatch(await line(), /12.40/);
    assert.equal(reads, 2);
    t.mock.timers.tick(30000);
    await line();
    t.mock.timers.tick(40000);
    await new Promise(setImmediate);
    assert.match(await line(), /12.40/);
    assert.equal(reads, 3);
  } finally {
    child.emit('exit', 0);
    await running;
  }
  t.mock.timers.tick(60000);
  assert.equal(reads, 3);
  assert.ok(!allFiles(io.env.HOME).some((f) => f.content.includes('12.40')));
});

test('Pi uses its extension for the current model and clears the line on another provider', async (t) => {
  const io = fixture(t);
  capture(io, async (args) => {
    const source = fs.readFileSync(args[1], 'utf8');
    assert.doesNotMatch(source, /placeholder/);
    const extension = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    extension.default({ registerProvider() {} });
    const handlers = {};
    extension.default({ registerProvider() {}, on: (event, fn) => { handlers[event] = fn; } });
    let text;
    const ctx = { hasUI: true, model: { id: 'm', provider: 'hostyourai' }, ui: { setStatus: (_, line) => { text = line; } } };
    try {
      handlers.session_start({}, ctx);
      assert.match(text, /12.40/);
      handlers.model_select({ model: { ...ctx.model, id: 'other' } }, ctx);
      assert.match(text, /closed/);
      handlers.model_select({ model: { id: 'm', provider: 'elsewhere' } }, ctx);
      assert.equal(text, undefined);
    } finally { handlers.session_shutdown(); }
  });
  await main(['run', 'pi'], io);
});

test('OpenCode picker carries the launch budget without changing the model id', async (t) => {
  const io = fixture(t);
  capture(io, (_, env) => {
    const conf = JSON.parse(fs.readFileSync(env.OPENCODE_CONFIG));
    const { models } = Object.values(conf.provider)[0];
    assert.match(models.m.name, /EUR 12.40/);
  });
  await main(['run', 'opencode', '-m', 'hostyourai/other'], io);
  assert.match(io.err.text(), /other.*closed/);
  assert.doesNotMatch(io.err.text(), /12.40/);
});

test('Claude keeps its slots even with named team mappings and shows the mapped budget', async (t) => {
  const io = fixture(t);
  await main(['config', 'set', 'subagent_models', 'on'], io);
  const mapped = { ...me, budget_targets: { claude: { m: 'other', sonnet: 'm' } } };
  io.fetchImpl = async (url) => ({ ok: true, json: async () => url.endsWith('/models') ? { data } : mapped });
  capture(io, (args, env) => {
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, env.ANTHROPIC_MODEL);
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, env.ANTHROPIC_MODEL);
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]));
    assert.match(settings.modelPicker.options[0].description, /other.*closed/);
    assert.ok(!args.includes('--agents'), 'both choices would reach a closed model');
  });
  await main(['run', 'claude'], io);
});

test('Amounts read in cents, a remainder below a cent stays visible, and a failed read produces no figure', async (t) => {
  const io = fixture(t);
  io.fetchImpl = async () => ({ ok: true, json: async () => ({ model_budgets: [{ ...first, left: 0.000012 }] }) });
  await main(['budget'], io);
  assert.match(io.out.text(), /0\.000012/);
  const cents = sink();
  await main(['budget'], { ...io, out: cents, fetchImpl: async () => ({ ok: true, json: async () => ({ model_budgets: [{ ...first, spent: 0.0034362, limit: 5, left: 4.9965638 }] }) }) });
  assert.match(cents.text(), /0\.0034 +5\.00 +5\.00 /, 'cents from one cent up, two digits below it');
  const out = sink();
  await main(['budget'], { ...io, out, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(out.text(), '');
});

test('agy prints the requested model budget once at launch', async (t) => {
  const io = fixture(t);
  capture(io, () => {});
  await main(['run', 'agy', '--model', 'other'], io);
  assert.equal(io.err.text().match(/closed until 2027-01-01/g)?.length, 1);
  assert.doesNotMatch(io.err.text(), /12.40/);
});

test('Hermes uses its own option parser for a model override', () => {
  assert.equal(hermes.modelArg(['chat', '-m', 'm', '-q', '--model=not-a-model']), 'm');
  assert.equal(hermes.modelArg(['chat', '--model=other']), 'other');
});

test('a session on a route stays on that route with subagent choice enabled', async (t) => {
  const io = fixture(t);
  await main(['config', 'set', 'subagent_models', 'on'], io);
  const route = { id: 'hyai/auto', available: true, router: { name: 'Team' } };
  io.fetchImpl = async (url) => ({ ok: true, json: async () => url.endsWith('/models') ? { data: [route] } : me });
  capture(io, (args, env) => {
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, 'hyai/auto');
    assert.ok(!args.includes('--agents'));
  });
  await main(['run', 'claude'], io);
});

test('a nested session cannot read the parent budget when this router gives no answer', async (t) => {
  const io = fixture(t);
  io.env.HYAI_BUDGET_FILE = 'foreign';
  io.fetchImpl = async (url) => ({ ok: url.endsWith('/models'), json: async () => ({ data }) });
  capture(io, (args, env) => {
    assert.notEqual(env.HYAI_BUDGET_FILE, 'foreign');
    const config = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]));
    assert.equal(config.statusLine, undefined, 'no fallback request on each redraw');
  });
  await main(['run', 'claude'], io);
});

test('subagent roles never offer a team mapping to a cold or forbidden target', async (t) => {
  const io = fixture(t);
  await main(['config', 'set', 'subagent_models', 'on'], io);
  const mapped = { ...me, budget_targets: { claude: { m: 'cold', other: null } } };
  io.fetchImpl = async (url) => ({ ok: true, json: async () => url.endsWith('/models') ? { data } : mapped });
  capture(io, (args) => { assert.ok(!args.includes('--agents')); });
  await main(['run', 'claude'], io);
});

test('a failed spawn leaves no session budget files', async (t) => {
  const io = fixture(t);
  io.spawnImpl = () => { throw new Error('test spawn failed'); };
  await assert.rejects(main(['run', 'claude'], io), /test spawn failed/);
  assert.ok(!allFiles(io.env.HOME).some((f) => f.content.includes('12.40')));
});

test('Autopilot shows the answering model even when its name maps elsewhere', async (t) => {
  const { env, err } = fixture(t);
  const model = 'org/GLM-5.3';
  const account = { model_budgets: [{ ...first, model }, me.model_budgets[1]],
    budget_targets: { claude: { [model]: 'other' } } };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 11, 18) });
  let session;
  const fetchImpl = async (_, { headers }) => {
    session = headers['x-claude-code-session-id'];
    return { ok: true, json: async () => ({ ...account, last_model: model }) };
  };
  const launch = await withBudgets({ agent: 'claude', main: 'hyai/auto', models: [], me: account, err,
    readAt: Date.now(), cacheDir: env.HOME, session: 'this-session', baseUrl: base, fetchImpl },
  () => ({ env: {} }));
  try {
    t.mock.timers.tick(30000);
    statusBudget(launch.env.HYAI_BUDGET_FILE, 'hyai/auto', Date.now());
    t.mock.timers.tick(40000);
    await new Promise(setImmediate);
    assert.equal(session, 'this-session');
    assert.match(statusBudget(launch.env.HYAI_BUDGET_FILE, model, Date.now()), /other.*closed/);
    assert.match(statusBudget(launch.env.HYAI_BUDGET_FILE, 'hyai/auto', Date.now()), /^GLM 5\.3 · EUR 12.40/);
  } finally { launch.cleanup(); }
});

async function polling(t, answers) {
  const { env, err } = fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 11, 18) });
  const fetchImpl = async () => ({ ok: true, json: async () => answers.shift() });
  const launch = await withBudgets({ agent: 'claude', main: 'm', models: data, me, err,
    readAt: Date.now(), cacheDir: env.HOME, baseUrl: base, fetchImpl }, () => ({ env: {} }));
  t.after(() => launch.cleanup?.());
  const file = launch.env.HYAI_BUDGET_FILE;
  const draw = () => statusBudget(file, 'm', Date.now());
  const refresh = async () => {
    t.mock.timers.tick(30000);
    draw();
    t.mock.timers.tick(40000);
    await new Promise(setImmediate);
    return draw();
  };
  return { file, refresh };
}

test('a short write leaves the published snapshot intact', async (t) => {
  const { file, refresh } = await polling(t, [me]);
  const before = fs.readFileSync(file, 'utf8');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (name) => {
    write(name, '{');
    throw new Error('disk full');
  });
  await refresh();
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('a redraw of a broken snapshot keeps polling alive', async (t) => {
  const { file, refresh } = await polling(t, [me]);
  fs.writeFileSync(file, '{');
  assert.match(await refresh(), /12.40/);
});

test('a missing budget field retries until an explicit empty list', async (t) => {
  const answers = [{}, me, { model_budgets: [] }, me];
  const { refresh } = await polling(t, answers);
  assert.doesNotMatch(await refresh(), /12.40/);
  assert.match(await refresh(), /12.40/);
  await refresh();
  await refresh();
  assert.equal(answers.length, 1);
});

test('a missing budget field at launch retries on redraw', async (t) => {
  const io = fixture(t, { keys: me.keys });
  capture(io, (args, env) => {
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]));
    assert.match(settings.statusLine?.command, /last --line/);
    assert.ok(fs.existsSync(env.HYAI_BUDGET_FILE));
  });
  await main(['run', 'claude'], io);
});

test('a quota closure shows the next try in UTC', async (t) => {
  const io = fixture(t, { model_budgets: [{ ...me.model_budgets[1], resets_ms: null,
    retry_ms: Date.UTC(2026, 11, 19, 13, 45) }] });
  await main(['budget'], io);
  assert.match(io.out.text(), /closed.*retry.*2026-12-19 13:45 UTC/);
  assert.doesNotMatch(io.out.text(), /no automatic reset|never/);
});

test('an agent that prepares its launch asynchronously keeps its cleanup, also when it fails', async (t) => {
  const { env, err } = fixture(t);
  const options = { agent: 'codex', main: 'm', models: data, me, err, readAt: Date.now(), cacheDir: env.HOME };
  let closed = 0;
  const launch = await withBudgets(options, async () => ({ env: {}, cleanup: () => { closed += 1; } }));
  assert.equal(fs.readdirSync(env.HOME).length, 1);
  launch.cleanup();
  assert.equal(closed, 1);
  assert.deepEqual(fs.readdirSync(env.HOME), []);
  await assert.rejects(async () => withBudgets(options, async () => { throw new Error('no app'); }), /no app/);
  assert.deepEqual(fs.readdirSync(env.HOME), []);
});

test('exit before the agent starts removes the session folder', (t) => {
  const { env } = fixture(t);
  const source = `
    import { withBudgets } from '${new URL('../src/budget.js', import.meta.url)}';
    withBudgets({ agent: 'claude', main: 'm', models: [], me: ${JSON.stringify(me)},
      readAt: Date.now(), cacheDir: process.env.HOME }, () => ({ env: {} }));
  `;
  for (const end of ['', 'process.kill(process.pid, "SIGINT"); setTimeout(() => {}, 500);']) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', source + end], { env });
    assert.ok(end ? child.signal === 'SIGINT' || child.status === 130 : child.status === 0);
    assert.deepEqual(fs.readdirSync(env.HOME), []);
  }
});

test('a named model without a cap never shows the budget of another model at startup', async (t) => {
  const io = fixture(t, { ...me, model_budgets: [first] });
  capture(io, () => {});
  await main(['run', 'agy', '--model', 'other'], io);
  assert.doesNotMatch(io.err.text(), /12.40/);
});

test('a refused private launch cleans up its account snapshot before any child starts', async (t) => {
  const io = fixture(t, { ...me, keys: [{ ...me.keys[0], board: 'presence' }] });
  io.spawnImpl = () => assert.fail('unexpected launch');
  await assert.rejects(main(['run', 'claude', '--private'], io), /kept off the team board/);
  assert.ok(!allFiles(io.env.HOME).some((f) => f.content.includes('12.40')));
});

test('reject an unknown agent before any account request', async (t) => {
  const io = fixture(t);
  await assert.rejects(main(['run', 'missing-agent'], io), /agent/i);
  assert.deepEqual(io.calls, []);
});

test('the hosted router points to the balance without an account read', async (t) => {
  const io = fixture(t);
  delete io.env.HYAI_BASE_URL;
  delete io.env.HYAI_API_KEY;
  assert.equal(await main(['budget'], io), 0);
  assert.match(io.out.text(), /^.*balance.*hostyourai\.com\/app\/.*\n$/i);
  assert.deepEqual(io.calls, []);
});

test('budget follows a key alias and withholds company amounts', async (t) => {
  const io = fixture(t, { budget_targets: { default: { m: 'other' } }, model_budgets: [
    first, { model: 'other', reason: 'company', restricted: true, closed: true, resets_ms: first.resets_ms },
  ] });
  await main(['budget'], io);
  assert.match(io.out.text(), /^m\s+.*company.*closed/m);
  assert.doesNotMatch(io.out.text(), /12.40/);
});

for (const [agent, id] of [['claude', 'claude-sonnet-5'], ['codex', 'gpt-5.5-codex'], ['codex', 'codex']]) {
  test(id + ' has no router budget on a personal login', async (t) => {
    const io = fixture(t);
    io.env[agent === 'claude' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'] = 'fixture-login';
    const account = { keys: [{ access: { seat: 'open', codex_seat: 'open' } }],
      model_budgets: [{ ...first, model: id }, { ...first, left: 3 }] };
    io.fetchImpl = async (url) => ({ ok: true, json: async () => url.endsWith('/models')
      ? { data: [...data, { ...warm, id }] } : account });
    capture(io, (args, env) => {
      if (agent === 'claude') {
        const picker = fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8');
        assert.match(picker, /3\.00 of/);
        assert.doesNotMatch(picker, /12\.40/);
        assert.doesNotMatch(statusBudget(env.HYAI_BUDGET_FILE, id, Date.now()), /12\.40/);
      }
    });
    await main(['run', agent, '--model', id], io);
    assert.match(io.err.text(), /on your own/);
    assert.doesNotMatch(io.err.text(), /12\.40/);
  });
}

test('uncapped and idle sessions make no refresh reads, active reads are jittered', async (t) => {
  const { env, err } = fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 11, 18) });
  t.mock.method(Math, 'random', () => 0.5);
  const reads = [];
  for (const [agent, account] of [['pi', { model_budgets: [] }], ['claude', { model_budgets: [] }], ['claude', me]]) {
    const fetchImpl = async () => { reads.push(agent); return { ok: true, json: async () => account }; };
    const launch = await withBudgets({ agent, main: 'm', models: data, me: account, err,
      readAt: Date.now(), cacheDir: env.HOME, baseUrl: base, fetchImpl }, () => ({ env: {} }));
    t.after(() => launch.cleanup?.());
    if (!account.model_budgets.length) assert.equal(launch.env.HYAI_BUDGET_FILE, undefined);
    t.mock.timers.tick(71000);
    await new Promise(setImmediate);
    assert.deepEqual(reads, []);
    if (!account.model_budgets.length) continue;
    const draw = () => statusBudget(launch.env.HYAI_BUDGET_FILE, 'm', Date.now());
    draw();
    t.mock.timers.tick(10000);
    await new Promise(setImmediate);
    assert.deepEqual(reads, ['claude']);
    t.mock.timers.tick(59000);
    draw();
    t.mock.timers.tick(1000);
    await new Promise(setImmediate);
    assert.deepEqual(reads, ['claude']);
    t.mock.timers.tick(10000);
    await new Promise(setImmediate);
    assert.deepEqual(reads, ['claude', 'claude']);
    t.mock.timers.tick(71000);
    await new Promise(setImmediate);
    assert.equal(reads.length, 2);
  }
});

test('a desktop app shows the budget of the table its agent runs on', async (t) => {
  for (const [agent, table] of [['chatgpt', 'codex'], ['claude-desktop', 'claude']]) {
    const { env, err } = fixture(t);
    const account = { model_budgets: [{ ...first, model: 'org/real' }], budget_targets: { [table]: { named: 'org/real' } } };
    const launch = await withBudgets({ agent, main: 'named', models: [], me: account, err,
      readAt: Date.now(), cacheDir: env.HOME, baseUrl: base }, async () => ({ env: {} }));
    t.after(() => launch.cleanup?.());
    assert.match(err.text(), /named · org\/real · EUR 12\.40/);
    // The line shows once, at the start: an app has no status line to refresh.
    assert.equal(launch.env.HYAI_BUDGET_FILE, undefined);
  }
});
