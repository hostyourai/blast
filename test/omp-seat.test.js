import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { dataDir } from '../src/paths.js';
import * as omp from '../src/adapters/omp.js';
import { ompCatalog } from '../src/adapters/omp-catalog.js';
import { OMP_FLAGS } from '../src/omp-args.js';
import { FAKE_KEY, cleanup, tempEnv } from './helpers.js';
import { FLASH, QWEN, RELAY, SEAT, seated } from './omp-seat-helpers.js';

// `blast run omp` on a Blast seat: omp runs in an agent directory of blast's own, keyed on the
// router's address, and talks to the seat relay like every other agent (the one-session extension
// registers the provider at the relay: its port is new every launch, so no shared file holds it).
// Its own settings are closed as far as they go (a --config overlay and --offline outrank a
// project's config, every role on the seat, other providers off); what they cannot close is named
// in one start line.
// The arguments are in omp-args.test.js, the environment and its files in omp-env.test.js.

const ROLES = ['default', 'smol', 'slow', 'vision', 'plan', 'commit', 'tiny', 'memory', 'task', 'advisor', 'widget', 'judge'];

test('blast run omp on a seat starts: no refusal, the seat relay is the provider, omp runs in blast\'s own agent dir keyed on the router, not on the relay\'s port', async () => {
  assert.notEqual(omp.carriesSeat, false);
  const r = await seated([], { again: true });
  assert.equal(r.status, 0, r.error && r.error.message);
  assert.equal(r.second.status, 0);
  assert.equal(r.calls.length, 2);
  assert.equal(r.relay.started.length, 2);
  assert.deepEqual(r.relay.started[0].seatModels, [FLASH]);
  const [a, b] = r.calls;
  const dir = a.options.env.PI_CODING_AGENT_DIR;
  assert.equal(dir, b.options.env.PI_CODING_AGENT_DIR, 'the same dir every launch, so -c and --resume find the sessions');
  assert.ok(dir.startsWith(path.join(dataDir(r.env), 'omp') + path.sep), dir);
  assert.ok(!dir.includes('5998') && !dir.includes('127.0.0.1_5998'), 'not keyed on the relay\'s port');
  assert.equal(a.options.env.HYAI_API_KEY, RELAY.token, 'the relay token is the key; the router key never reaches omp');
  assert.ok(!JSON.stringify(a).includes(FAKE_KEY));
});

test('seat launch: the extension registers the seat\'s models behind the relay, no key in any file', async () => {
  const r = await seated([]);
  const [call] = await registeredAt(r.calls[0].extension);
  assert.equal(call.name, 'hostyourai');
  assert.equal(call.config.baseUrl, RELAY.base);
  assert.equal(call.config.api, 'openai-completions');
  assert.equal(call.config.apiKey, RELAY.token, 'omp\'s environment holds the relay token, read at load');
  assert.deepEqual(call.config.models.map((m) => m.id), [FLASH], 'the seat\'s models only');
  assert.match(call.config.headers['User-Agent'], /^omp\/19\.8\.9 \(hyai-code\/\d/);
  for (const text of [r.calls[0].extension, r.calls[0].overlay, ...Object.values(r.files)]) {
    assert.ok(!text.includes(FAKE_KEY) && !text.includes(RELAY.token), 'no key in any file');
  }
  assert.deepEqual(Object.keys(r.files).filter((n) => /^models\./.test(n)), [], 'no shared models file: sessions on one router have different relays');
});

test('seat launch: --config overlay and --offline outrank a project config; roles, enabled models and providers pinned', async () => {
  const r = await seated([]);
  const args = r.calls[0].args;
  assert.deepEqual(args.slice(0, 2), ['launch', '--no-extensions'], 'a session, whatever words follow; project and installed extensions off');
  assert.ok(args.includes('-e') && args.includes('--config') && args.includes('--offline'), args.join(' '));
  assert.ok(args.indexOf('--no-extensions') < args.indexOf('-e'));
  assert.deepEqual(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2), ['--model', `hostyourai/${FLASH}`]);
  const overlay = r.calls[0].overlay;
  assert.match(overlay, /^startup:\n {2}checkUpdate: false$/m);
  for (const role of ROLES) assert.match(overlay, new RegExp(`^ {2}${role}: "hostyourai/${FLASH}"$`, 'm'), role);
  assert.match(overlay, new RegExp(`^enabledModels:\\n {2}- "hostyourai/${FLASH}"$`, 'm'));
  const listed = [...overlay.slice(overlay.indexOf('disabledProviders:')).matchAll(/^ {2}- "([^"]+)"$/gm)].map((m) => m[1]);
  assert.deepEqual(listed, ['native', 'a-provider-of-next-year', 'anthropic', 'openai', 'openai-codex'], 'what this omp says it has, without the seat\'s own; "native" is omp\'s own project setup');
  for (const [group, key] of [['hindsight', 'apiUrl'], ['live', 'endpoint'], ['compaction', 'remoteEndpoint'], ['mnemopi', 'llmBaseUrl'], ['mnemopi', 'embeddingApiUrl']]) {
    assert.match(overlay, new RegExp(`^${group}:\\n(?: {2}.*\\n)*? {2}${key}: ""$`, 'm'), `${group}.${key} names no server`);
  }
  assert.match(overlay, /^telemetry:\n {2}otlpExportEnabled: false$/m);
  assert.ok(!r.calls[0].args.includes('--api-key'));
});

test('seat launch: the one-session extension and the overlay are removed when omp is gone', async () => {
  const r = await seated([]);
  assert.ok(r.calls[0].extension.includes('registerProvider'));
  assert.ok(!fs.existsSync(r.calls[0].extensionFile));
  assert.ok(!fs.existsSync(r.calls[0].overlayFile));
});

/** What a one-session extension registers, with the key in omp's environment as the launch has it. */
async function registeredAt(source) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'omp-reg-'));
  const file = path.join(dir, 'ext.mjs');
  fs.writeFileSync(file, source);
  const calls = [];
  const mod = await import(`${pathToFileURL(file).href}?t=${Math.random()}`);
  const before = process.env.HYAI_API_KEY;
  process.env.HYAI_API_KEY = RELAY.token;
  try {
    mod.default({ registerProvider: (name, config) => calls.push({ name, config }), on: () => {} });
  } finally {
    if (before === undefined) delete process.env.HYAI_API_KEY;
    else process.env.HYAI_API_KEY = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return calls;
}

/** The seat notice, loaded the way omp does, with a fake omp around it. */
async function loadGuard(models, start) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'omp-guard-'));
  const file = path.join(dir, 'ext.mjs');
  const provider = omp.buildConfig({ baseUrl: RELAY.base, models: models.map((id) => ({ id })), model: start }).models.providers.hostyourai;
  fs.writeFileSync(file, omp.extensionSource(provider, {}, 'HYAI_API_KEY', { models, start }));
  const handlers = {};
  const calls = { setModel: [], notify: [], abort: 0, registered: 0 };
  const mod = await import(`${pathToFileURL(file).href}?t=${Math.random()}`);
  mod.default({
    on: (event, fn) => { handlers[event] = fn; },
    setModel: async (m) => { calls.setModel.push(m); },
    registerProvider: () => { calls.registered += 1; },
  });
  fs.rmSync(dir, { recursive: true, force: true });
  const ctx = (model) => ({
    model,
    abort: () => { calls.abort += 1; },
    ui: { notify: (...a) => calls.notify.push(a) },
    modelRegistry: { find: (p, id) => ({ provider: p, id }) },
  });
  return { handlers, calls, ctx };
}

test('seat notice: a session that starts or turns off the seat is moved back with the seat line; a request off the seat aborts and throws', async () => {
  const g = await loadGuard([FLASH], FLASH);
  assert.equal(g.calls.registered, 1, 'the provider and the notice are one extension');
  const onSeat = { provider: 'hostyourai', id: FLASH };
  await g.handlers.session_start({}, g.ctx(onSeat));
  assert.equal(g.calls.setModel.length, 0, 'on the seat nothing happens');
  for (const event of ['session_start', 'turn_start']) {
    await g.handlers[event]({}, g.ctx({ provider: 'openai', id: 'gpt-x' }));
  }
  assert.deepEqual(g.calls.setModel, [{ provider: 'hostyourai', id: FLASH }, { provider: 'hostyourai', id: FLASH }]);
  assert.match(g.calls.notify[0][0], new RegExp(`not your Blast seat: this session stays on ${FLASH.replace('/', '\\/')}\\. .*blast run omp --pay-as-you-go`));
  assert.equal(g.handlers.before_provider_request({}, g.ctx(onSeat)), undefined);
  assert.throws(() => g.handlers.before_provider_request({}, g.ctx({ provider: 'openai', id: 'gpt-x' })), /not your Blast seat/);
  assert.equal(g.calls.abort, 1);
  // A seat model under another case is still the seat's.
  await g.handlers.turn_start({}, g.ctx({ provider: 'hostyourai', id: FLASH.toUpperCase() }));
  assert.equal(g.calls.setModel.length, 2);
});

test('seat launch: -c and --resume leave the start model to the session and open the same dir; a pick of a seat model survives, a pick off the seat moves back', async () => {
  for (const args of [['-c'], ['--resume'], ['--session', 'abc']]) {
    const r = await seated(args);
    assert.equal(r.status, 0, args.join(' '));
    assert.ok(!r.calls[0].args.includes('--model'), `${args.join(' ')} carries its own model`);
    assert.ok(r.calls[0].args.includes('--config'), 'but the overlay is still on top of it');
  }
  const two = { ...SEAT, models: [FLASH, QWEN] };
  const pick = (value) => (env) => {
    const dir = omp.seatDir(env.HYAI_BASE_URL, env);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.yml'), `theme: dark\nmodelRoles:\n  default: ${value}\n  smol: ${value}\n`);
  };
  const kept = await seated([], { seat: two, setup: pick(`hostyourai/${QWEN}`) });
  assert.equal(kept.status, 0, kept.error && kept.error.message);
  assert.deepEqual(kept.calls[0].args.slice(kept.calls[0].args.indexOf('--model'), kept.calls[0].args.indexOf('--model') + 2), ['--model', `hostyourai/${QWEN}`]);
  assert.match(kept.calls[0].overlay, new RegExp(`^ {2}default: "hostyourai/${QWEN}"$`, 'm'));
  assert.match(kept.calls[0].overlay, new RegExp(`^ {2}task: "hostyourai/${QWEN}"$`, 'm'), 'every role follows');
  const moved = await seated([], { seat: two, setup: pick('"anthropic/claude-x"') });
  assert.match(moved.calls[0].overlay, new RegExp(`^ {2}default: "hostyourai/${FLASH}"$`, 'm'), 'a pick off the seat is not kept');
  // Their own settings in that dir stay untouched by blast.
  assert.match(moved.files['config.yml'], /^theme: dark$/m);
});

test('seat launch: an omp that does not say which providers it has does not start', async () => {
  for (const catalog of [null, { providers: [], vars: [] }, { providers: 'openai' }]) {
    const r = await seated([], { catalog });
    assert.equal(r.calls.length, 0);
    assert.match(r.error.message, /which providers it has.*nothing started/);
  }
  // What omp says about it is passed on: a Bun too old is not solved by updating omp.
  const old = await seated([], { catalog: null });
  assert.match(old.error.message, /omp said: error: Bun runtime must be >= 1\.4\.0/);
});

// Against the real omp, where it is installed: HYAI_TEST_OMP_BIN=<path to omp> npm test. Run it for
// each omp version before testedVersion moves (the providers and flags are omp's, not ours).
test('the real omp names its providers and key variables, and takes every flag blast lets through', { skip: !process.env.HYAI_TEST_OMP_BIN }, () => {
  const bin = process.env.HYAI_TEST_OMP_BIN;
  const env = tempEnv({ PATH: process.env.PATH });
  try {
    const { providers, vars } = ompCatalog({ bin, env, cacheDir: path.join(env.HOME, 'cache') });
    for (const name of ['openai', 'openai-codex', 'azure', 'minimax', 'snowflake', 'kiro', 'llama.cpp', 'apple', 'ollama']) assert.ok(providers.includes(name), name);
    for (const name of ['OPENAI_API_KEY', 'SNOWFLAKE_PAT', 'AWS_BEARER_TOKEN_BEDROCK']) assert.ok(vars.includes(name), name);
    const help = spawnSync(bin, ['launch', '--help'], { env: { ...env, HOME: env.HOME }, encoding: 'utf8' }).stdout;
    const named = [...new Set([...help.matchAll(/(?<![\w-])(--[a-z]+(?:-[a-z]+)*)(?![\w-])/g)].map((m) => m[1]))];
    assert.ok(named.length > 30, help);
    assert.deepEqual(named.filter((flag) => !OMP_FLAGS.has(flag)), [], 'flags of omp blast does not know: they are refused on a seat until they are in omp-args.js');
  } finally {
    cleanup(env);
  }
});

test('pay as you go on purpose is the off-seat launch, as before: the user\'s own setup and the router as a provider', async () => {
  const r = await seated(['--pay-as-you-go']);
  assert.equal(r.status, 0, r.error && r.error.message);
  assert.ok(!r.calls[0].args.includes('--no-extensions'));
  assert.ok(r.calls[0].extension.includes('registerProvider'));
  assert.equal(r.relay.started.length, 0);
  assert.equal(r.calls[0].options.env.PI_CODING_AGENT_DIR, undefined);
});
