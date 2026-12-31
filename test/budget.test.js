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
import * as claude from '../src/adapters/claude.js';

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

// The Claude subscription meter on the own login: a status line from the launch's
// snapshot, refreshed once a minute, and never a request on a redraw.
const METER_NOW = Date.UTC(2026, 11, 18, 10, 0);
const RESET_WEEK = Date.UTC(2026, 11, 21, 9, 0);
const RESET_TODAY = Date.UTC(2026, 11, 18, 14, 0);
const claudeReading = {
  week: { used_pct: 68, passed_pct: 40, resets_ms: RESET_WEEK, read_ms: METER_NOW - 600000 },
  session: { used_pct: 12, passed_pct: 5, resets_ms: RESET_TODAY, read_ms: METER_NOW - 600000 },
  limit: null,
};
const seatAccount = (extra = {}) => ({ keys: [{ access: { seat: 'open', codex_seat: 'off' } }], model_budgets: [], ...extra });

function meterRun(t, initial, future = [initial], options = {}) {
  const { env, err } = fixture(t);
  const calls = [];
  let answered = 0;
  const fetchImpl = async (url) => {
    calls.push(url);
    const answer = future[Math.min(answered++, future.length - 1)];
    if (answer instanceof Error) throw answer;
    if (answer && answer.ok === false) return answer;
    return { ok: true, json: async () => answer };
  };
  const launching = withBudgets({ agent: 'claude', main: 'claude-opus-5-6', models: [], me: initial, err,
    readAt: Date.now(), cacheDir: env.HOME, baseUrl: base, fetchImpl, ownModel: claude.isClaudeModel, ...options },
  () => ({ env: {} }));
  return launching.then((launch) => {
    t.after(() => launch.cleanup?.());
    const file = launch.env.HYAI_BUDGET_FILE;
    const draw = (selected = 'claude-opus-5-6', at = Date.now(), zone = 'UTC') => statusBudget(file, selected, at, zone);
    const refresh = async (selected = 'claude-opus-5-6', zone = 'UTC') => {
      t.mock.timers.tick(30000);
      draw(selected, Date.now(), zone);
      t.mock.timers.tick(40000);
      await new Promise(setImmediate);
      return draw(selected, Date.now(), zone);
    };
    return { env, err, calls, launch, file, draw, refresh };
  });
}

test('the own Claude login meters its subscription with no budgets and no team models, and a redraw never fetches', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  const fuller = { ...claudeReading, session: { ...claudeReading.session, used_pct: 91 } };
  const limit = { ...claudeReading, limit: { until_ms: RESET_WEEK, to: 'zai-org/GLM-5.3', model: null } };
  const noNext = { ...claudeReading, limit: { until_ms: RESET_WEEK, to: null, model: null } };
  const run = await meterRun(t, seatAccount({ claude_limits: null }), [
    seatAccount({ claude_limits: claudeReading }), seatAccount({ claude_limits: fuller }),
    seatAccount({ claude_limits: limit }), seatAccount({ claude_limits: noNext }),
  ]);
  assert.ok(run.file, 'the launch hands the status line a snapshot file');
  assert.equal(run.calls.length, 0, 'the first snapshot comes from the launch read');
  assert.equal(run.draw(), '', 'no reading, no line');
  assert.equal(run.draw(), '');
  assert.equal(run.calls.length, 0, 'a redraw makes no request');
  assert.equal(await run.refresh(), 'Claude week 68% used, resets Mon 09:00');
  assert.equal(run.calls.length, 1);
  assert.equal(await run.refresh(), 'Claude session 91% used, resets 14:00');
  assert.equal(await run.refresh(), 'Claude limit reached, now on GLM 5.3, Claude back Mon 09:00');
  assert.equal(await run.refresh(), 'Claude limit reached, Claude back Mon 09:00');
});

test('the first Claude line comes from the launch read and its snapshot ends at its minute or first reset', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  const atReset = await meterRun(t, seatAccount({ claude_limits: { week: null, session: null, limit: { until_ms: METER_NOW + 30000, to: null, model: null } } }));
  assert.equal(atReset.draw(undefined, METER_NOW), 'Claude limit reached, Claude back 10:00');
  assert.equal(atReset.draw(undefined, METER_NOW + 29999), 'Claude limit reached, Claude back 10:00');
  assert.equal(atReset.draw(undefined, METER_NOW + 30000), '', 'no old limit after its reset');
  const atMinute = await meterRun(t, seatAccount({ claude_limits: claudeReading }));
  assert.equal(atMinute.draw(undefined, METER_NOW), 'Claude week 68% used, resets Mon 09:00');
  assert.equal(atMinute.draw(undefined, METER_NOW + 59999), 'Claude week 68% used, resets Mon 09:00');
  assert.equal(atMinute.draw(undefined, METER_NOW + 60000), '');
  assert.equal(atMinute.calls.length + atReset.calls.length, 0);
});

test('a failed read clears the Claude line without an error and polling goes on', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  const fuller = { ...claudeReading, session: { ...claudeReading.session, used_pct: 91 } };
  const run = await meterRun(t, seatAccount({ claude_limits: claudeReading }),
    [{ ok: false, status: 404 }, seatAccount({ claude_limits: fuller })]);
  assert.equal(run.draw(), 'Claude week 68% used, resets Mon 09:00');
  assert.equal(await run.refresh(), '', 'a failed read shows no line');
  assert.equal(await run.refresh(), 'Claude session 91% used, resets 14:00');
});

test('a router without claude_limits keeps the old launch: no meter without budgets', async (t) => {
  const { env, err } = fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  let prepared = null;
  let fetched = 0;
  const launch = await withBudgets({ agent: 'claude', main: 'claude-opus-5-6', models: [], me: seatAccount(), err,
    readAt: Date.now(), cacheDir: env.HOME, baseUrl: base, ownModel: claude.isClaudeModel,
    fetchImpl: async () => { fetched++; return { ok: true, json: async () => seatAccount() }; } },
  (opts) => { prepared = opts; return { env: {} }; });
  t.after(() => launch.cleanup?.());
  assert.equal(prepared.budgetFile, undefined);
  assert.equal(launch.env.HYAI_BUDGET_FILE, undefined);
  t.mock.timers.tick(120000);
  await new Promise(setImmediate);
  assert.equal(fetched, 0);
});

test('the team models, Codex, Pi and a team launch never get the Claude meter', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  for (const [agent, ownModel] of [['claude', undefined], ['codex', () => false], ['pi', claude.isClaudeModel]]) {
    const { env, err } = fixture(t);
    let prepared = null;
    const launch = await withBudgets({ agent, main: 'claude-opus-5-6', models: [], me: seatAccount({ claude_limits: claudeReading }), err,
      readAt: Date.now(), cacheDir: env.HOME, baseUrl: base, ...(ownModel ? { ownModel } : {}) },
    (opts) => { prepared = opts; return { env: {} }; });
    t.after(() => launch.cleanup?.());
    assert.equal(prepared.budgetFile, undefined, agent);
    assert.equal(launch.env.HYAI_BUDGET_FILE, undefined, agent);
  }
  const { env, err } = fixture(t);
  const account = { ...me, claude_limits: claudeReading };
  const launch = await withBudgets({ agent: 'claude', main: 'm', models: data, me: account, err,
    readAt: Date.now(), cacheDir: env.HOME, baseUrl: base, fetchImpl: async () => ({ ok: true, json: async () => account }) },
  () => ({ env: {} }));
  t.after(() => launch.cleanup?.());
  assert.match(statusBudget(launch.env.HYAI_BUDGET_FILE, 'm', Date.now(), 'UTC'), /Model M · .*EUR 12\.40/);
  assert.equal(statusBudget(launch.env.HYAI_BUDGET_FILE, 'claude-opus-5-6', Date.now(), 'UTC'), 'claude-opus-5-6');
});

test('next to budgets a Claude model gets the meter and a team model its budget', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  const initial = seatAccount({ claude_limits: claudeReading, model_budgets: [first] });
  const run = await meterRun(t, initial, [initial], { models: data });
  assert.equal(run.draw('claude-opus-5-6'), 'Claude week 68% used, resets Mon 09:00');
  assert.match(run.draw('m'), /^Model M · .*key budget/);
  assert.equal(run.draw('other'), 'other');
});

test('a limit of one model shows on that model only, also with its long window', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  const run = await meterRun(t, seatAccount({
    claude_limits: { ...claudeReading, limit: { until_ms: RESET_WEEK, to: null, model: 'claude-opus-5-6' } },
  }));
  assert.equal(run.draw('claude-opus-5-6'), 'Claude limit reached, Claude back Mon 09:00');
  assert.equal(run.draw('claude-opus-5-6[1m]'), 'Claude limit reached, Claude back Mon 09:00');
  assert.equal(run.draw('claude-sonnet-5-6'), 'Claude week 68% used, resets Mon 09:00');
});

test('at a limit the line names the model this session really ran on', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  const limits = { ...claudeReading, limit: { until_ms: RESET_WEEK, to: 'zai-org/GLM-5.3', model: null } };
  const lineWith = async (last_model) => (await meterRun(t, seatAccount({ claude_limits: limits, last_model }))).draw('claude-sonnet-5-6');
  assert.equal(await lineWith('deepseek-ai/DeepSeek-V4.1-Flash'), 'Claude limit reached, now on DeepSeek V4.1 Flash, Claude back Mon 09:00');
  // The session's last answer still came from Claude, or is not known: the person's last fallback.
  for (const last of ['claude-opus-5-6', null]) {
    assert.equal(await lineWith(last), 'Claude limit reached, now on GLM 5.3, Claude back Mon 09:00');
  }
});

test('the line ends at the first reset in it, also of the window it does not show', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  const soon = METER_NOW + 30000;
  for (const part of ['week', 'session']) {
    const reading = { ...claudeReading, [part]: { ...claudeReading[part], resets_ms: soon } };
    const run = await meterRun(t, seatAccount({ claude_limits: reading }));
    assert.match(run.draw(undefined, soon - 1), /^Claude week 68% used/, part);
    assert.equal(run.draw(undefined, soon), '', part);
  }
});

test('a window or limit that is already over is left out and the rest shows', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  const over = { used_pct: 99, passed_pct: 100, resets_ms: METER_NOW, read_ms: METER_NOW - 600000 };
  const lineOf = async (limits) => (await meterRun(t, seatAccount({ claude_limits: limits }))).draw();
  assert.equal(await lineOf({ ...claudeReading, session: over }), 'Claude week 68% used, resets Mon 09:00');
  assert.equal(await lineOf({ ...claudeReading, week: over }), 'Claude session 12% used, resets 14:00');
  assert.equal(await lineOf({ ...claudeReading, limit: { until_ms: METER_NOW, to: 'zai-org/GLM-5.3', model: null } }),
    'Claude week 68% used, resets Mon 09:00');
});

test('the share is shown as the router reports it, also 0 and above 100', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  for (const used of [0, 105]) {
    const run = await meterRun(t, seatAccount({ claude_limits: { week: { ...claudeReading.week, used_pct: used }, session: null, limit: null } }));
    assert.equal(run.draw(), `Claude week ${used}% used, resets Mon 09:00`);
  }
});

test('the day is the person\'s own, not the day in UTC', async (t) => {
  // 23:30 in Amsterdam; the session resets at 00:30 there, which is the same day in UTC.
  const now = Date.UTC(2026, 11, 18, 22, 30);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const reading = { week: null, session: { ...claudeReading.session, resets_ms: Date.UTC(2026, 11, 18, 23, 30) }, limit: null };
  const run = await meterRun(t, seatAccount({ claude_limits: reading }));
  assert.equal(run.draw(undefined, now, 'Europe/Amsterdam'), 'Claude session 12% used, resets Sat 00:30');
  assert.equal(run.draw(undefined, now, 'UTC'), 'Claude session 12% used, resets 23:30');
});

test('a meter without budgets reads once a minute, rests when idle and comes back on a redraw', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  const run = await meterRun(t, seatAccount({ claude_limits: null }), [
    seatAccount({ claude_limits: null }), seatAccount({ claude_limits: claudeReading })]);
  const pass = async (ms) => { t.mock.timers.tick(ms); await new Promise(setImmediate); };
  await pass(30000); run.draw(); await pass(29000);
  assert.equal(run.calls.length, 0, 'not before a minute');
  await pass(10000);
  assert.equal(run.calls.length, 1, 'then once');
  run.draw(); await pass(40000);
  assert.equal(run.calls.length, 1, 'and not again within the minute');
  await pass(600000);
  assert.equal(run.calls.length, 1, 'an idle session asks nothing');
  assert.equal(run.draw(), '', 'the old snapshot is over');
  for (let i = 0; i < 3; i++) await pass(10000);
  assert.equal(run.calls.length, 2, 'the redraw wakes it');
  assert.equal(run.draw(), 'Claude week 68% used, resets Mon 09:00', 'an earlier empty answer did not stop the reads');
});

test('a launch that took over a minute starts empty and reads at once', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  const run = await meterRun(t, seatAccount({ claude_limits: claudeReading }), undefined, { readAt: METER_NOW - 61000 });
  assert.equal(run.draw(), '', 'older than its minute');
  t.mock.timers.tick(10000);
  await new Promise(setImmediate);
  assert.equal(run.calls.length, 1);
  assert.equal(run.draw(), 'Claude week 68% used, resets Mon 09:00');
});

test('the meter also starts without a budget list, and its private files go with the session', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  const account = { keys: [], claude_limits: claudeReading };
  const run = await meterRun(t, account);
  assert.equal(run.draw(), 'Claude week 68% used, resets Mon 09:00');
  const dir = path.dirname(run.file);
  assert.ok(fs.existsSync(dir));
  run.launch.cleanup();
  assert.ok(!fs.existsSync(dir));
});

test('untrusted claude_limits values are cleaned or left out', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: METER_NOW });
  const partial = await meterRun(t, seatAccount({ claude_limits: {
    week: { used_pct: Number.NaN, passed_pct: 0, resets_ms: RESET_WEEK, read_ms: METER_NOW },
    session: { used_pct: 41, passed_pct: Infinity, resets_ms: RESET_TODAY, read_ms: METER_NOW },
    limit: { until_ms: 'soon', to: 'x', model: null },
  } }));
  assert.equal(partial.draw(), '');
  const sessionOnly = await meterRun(t, seatAccount({ claude_limits: {
    week: { used_pct: Number.POSITIVE_INFINITY, passed_pct: 0, resets_ms: RESET_WEEK, read_ms: METER_NOW },
    session: { used_pct: 41, passed_pct: 5, resets_ms: RESET_TODAY, read_ms: METER_NOW },
    limit: { until_ms: 'soon', to: 'x', model: null },
  } }));
  assert.equal(sessionOnly.draw(), 'Claude session 41% used, resets 14:00');
  const badTo = await meterRun(t, seatAccount({ claude_limits: {
    week: claudeReading.week,
    session: null,
    limit: { until_ms: RESET_TODAY, to: { evil: true }, model: null },
  } }));
  assert.equal(badTo.draw(), 'Claude week 68% used, resets Mon 09:00', 'a malformed limit is left out');
  const cleaned = await meterRun(t, seatAccount({ claude_limits: {
    week: null,
    session: null,
    limit: { until_ms: RESET_WEEK, to: '\u001b[31mzai-org/GLM-5.3\u001b[0m\n', model: null },
  } }));
  assert.equal(cleaned.draw(), 'Claude limit reached, now on GLM 5.3, Claude back Mon 09:00');
});

test('the own Claude login launch writes the status line without budgets or team models', async (t) => {
  const account = seatAccount({ claude_limits: null });
  const io = fixture(t, account);
  io.env.ANTHROPIC_API_KEY = 'fixture-login';
  io.fetchImpl = async (url) => {
    io.calls.push(url);
    return { ok: true, json: async () => url.endsWith('/models') ? { data: [] } : account };
  };
  capture(io, (args, env) => {
    assert.ok(env.HYAI_BUDGET_FILE);
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
    assert.match(settings.statusLine.command, /last --line/);
    assert.equal(settings.modelPicker, undefined);
  });
  await main(['run', 'claude'], io);
});

test('a configured status line on the own login stays and no meter watches', async (t) => {
  const account = seatAccount({ claude_limits: claudeReading });
  const io = fixture(t, account);
  io.env.ANTHROPIC_API_KEY = 'fixture-login';
  const dir = path.join(io.env.HOME, '.claude');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'mine' } }));
  let watched = null;
  capture(io, (args, env) => {
    watched = env.HYAI_BUDGET_FILE;
    if (args.includes('--settings')) {
      const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
      assert.equal(settings.statusLine, undefined);
    }
  });
  await main(['run', 'claude'], io);
  assert.equal(watched, undefined);
});
