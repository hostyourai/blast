import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as codex from '../src/adapters/codex.js';
import * as t3 from '../src/adapters/t3.js';
import { UserError } from '../src/errors.js';
import { cleanup, tempEnv } from './helpers.js';

// 17 Dec 2026. Codex 0.165 and later (0.178 in the desktop app too) ask ChatGPT which
// backend origin the account's workspace uses (GET <chatgpt_base_url>/wham/accounts/check) and send
// a provider named "OpenAI" there instead, keeping its path and its headers, x-hyai-key included.
// Codex only does that when the provider is "workspace bound": its base URL is chatgpt.com's own
// Codex backend, or it shares its origin with chatgpt_base_url, or the discovered origin is its own
// (app-server account_processor/workspace_routing.rs, the same in 0.165.0, 0.177.4 and 0.178.0).
// The seat provider below is none of those while chatgpt_base_url stays on chatgpt.com: checked
// against the real binaries with tools/codex-seat-capture (turn, compaction, image and the model
// list on the router; the router key nowhere else). With chatgpt_base_url on the router's origin
// every turn went to the discovered origin, past the router, with the router key. So the launch
// refuses that one configuration, and these tests pin the provider shape the check relies on.

const BASE = 'https://acme.route.hostyourai.com/v1';
const KEY = 'hyr-test-not-a-real-key-0000000000';

function overridesOf(launch) {
  return launch.args.filter((a, i) => launch.args[i - 1] === '-c');
}

function codexConfig(env, text) {
  const file = path.join(env.HOME, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${text}\n`);
  return file;
}

function launch(env, args = []) {
  return codex.prepareSeatLaunch({ bin: '/bin/codex', baseUrl: BASE, key: KEY, args, env, readBundled: () => null, keepModel: true });
}

test('the seat provider is the shape checked on Codex 0.165 to 0.178: named OpenAI, ChatGPT auth, the router as its base, the key as a header only', () => {
  const env = tempEnv();
  try {
    const o = overridesOf(launch(env));
    const id = codex.SEAT_PROVIDER_ID;
    // "OpenAI" keeps Codex's own-backend behaviour (remote compaction, the routing hint, zstd);
    // any other name loses it and gains nothing (tools/codex-seat-capture/README.md).
    assert.ok(o.includes(`model_providers.${id}.name="OpenAI"`));
    assert.ok(o.includes(`model_providers.${id}.requires_openai_auth=true`));
    assert.ok(o.includes(`model_providers.${id}.base_url="https://acme.route.hostyourai.com/v1/codex/backend-api/codex"`));
    assert.ok(o.includes(`model_providers.${id}.env_http_headers.x-hyai-key="${codex.KEY_ENV}"`));
    assert.ok(o.includes(`model_provider="${id}"`));
    // An env_key would make the router key the credential, sent as a Bearer token.
    assert.ok(!o.some((x) => x.startsWith(`model_providers.${id}.env_key`)));
    // The launch never moves Codex's ChatGPT backend: on the router's origin it would bind the
    // provider to the discovered workspace origin.
    assert.ok(!o.some((x) => x.startsWith('chatgpt_base_url')));
    // The key travels in the child's environment, never on the command line.
    assert.ok(!launch(env).args.join(' ').includes(KEY));
  } finally {
    cleanup(env);
  }
});

test('chatgptBaseUrl: the command line wins, then the top level of config.toml, else none', () => {
  const env = tempEnv();
  try {
    assert.equal(codex.chatgptBaseUrl({ env }), null);
    codexConfig(env, 'model = "gpt-6-astra"\n\n[profiles.x]\nchatgpt_base_url = "https://acme.route.hostyourai.com/backend-api/"');
    assert.equal(codex.chatgptBaseUrl({ env }), null, 'a profile is not the top level');
    codexConfig(env, 'chatgpt_base_url = "https://chatgpt.com/backend-api/"\nmodel = "gpt-6-astra"');
    assert.equal(codex.chatgptBaseUrl({ env }), 'https://chatgpt.com/backend-api/');
    assert.equal(codex.chatgptBaseUrl({ env, args: ['-c', 'chatgpt_base_url="https://other.example/backend-api/"'] }), 'https://other.example/backend-api/');
    assert.equal(codex.chatgptBaseUrl({ env, args: ['--config', "chatgpt_base_url='https://other.example/x/'"] }), 'https://other.example/x/');
    assert.equal(codex.chatgptBaseUrl({ env: { ...env, CODEX_HOME: path.join(env.HOME, 'elsewhere') } }), null);
  } finally {
    cleanup(env);
  }
});

test('discoveryBypass: only a ChatGPT backend on the router\'s own origin binds the seat to the discovered origin', () => {
  const router = 'https://acme.route.hostyourai.com/v1';
  for (const url of [
    'https://acme.route.hostyourai.com/backend-api/',
    'https://acme.route.hostyourai.com:443/api/codex',
    'https://ACME.route.hostyourai.com/v1/codex/',
  ]) assert.equal(codex.discoveryBypass({ baseUrl: router, chatgptBase: url }), url, url);
  for (const url of [
    null,
    'https://chatgpt.com/backend-api/',
    'https://gov.chatgpt.com/backend-api/',
    'https://acme.route.hostyourai.com:8443/backend-api/',
    'http://acme.route.hostyourai.com/backend-api/',
    'https://team.route.hostyourai.com/backend-api/',
    'not a url',
  ]) assert.equal(codex.discoveryBypass({ baseUrl: router, chatgptBase: url }), null, String(url));
  assert.equal(codex.discoveryBypass({ baseUrl: 'http://127.0.0.1:8080/v1', chatgptBase: 'http://127.0.0.1:8080/backend-api/' }), 'http://127.0.0.1:8080/backend-api/');
  assert.equal(codex.discoveryBypass({ baseUrl: 'http://127.0.0.1:8080/v1', chatgptBase: 'http://127.0.0.1:8081/backend-api/' }), null);
});

test('a seat launch refuses a ChatGPT backend on the router\'s origin, from config.toml or the command line, and says what to remove', () => {
  const env = tempEnv();
  try {
    const file = codexConfig(env, 'chatgpt_base_url = "https://acme.route.hostyourai.com/backend-api/"');
    assert.throws(() => launch(env), (err) => {
      assert.ok(err instanceof UserError);
      assert.match(err.message, /chatgpt_base_url/);
      assert.ok(err.message.includes(file), 'names the file');
      assert.match(err.message, /past the router/);
      assert.ok(!err.message.includes(KEY));
      return true;
    });
    fs.rmSync(file);
    assert.throws(() => launch(env, ['-c', 'chatgpt_base_url="https://acme.route.hostyourai.com/backend-api/"']), (err) => err instanceof UserError && /-c chatgpt_base_url/.test(err.message));
  } finally {
    cleanup(env);
  }
});

test('a seat launch refuses the router\'s origin however Codex can be told it: a quoted key, a profile, the short flag', () => {
  const env = tempEnv();
  try {
    const own = 'https://acme.route.hostyourai.com/backend-api/';
    const refused = (args = []) => assert.throws(() => launch(env, args), (err) => err instanceof UserError && /chatgpt_base_url/.test(err.message) && !err.message.includes(KEY), args.join(' '));
    for (const key of ['"chatgpt_base_url"', "'chatgpt_base_url'"]) {
      codexConfig(env, `${key} = "${own}"`);
      refused();
    }
    const file = codexConfig(env, 'model = "gpt-6-astra"');
    for (const args of [['-c', `"chatgpt_base_url"="${own}"`], [`-cchatgpt_base_url=${own}`], [`-c=chatgpt_base_url=${own}`], [`--config="chatgpt_base_url"=${own}`]]) refused(args);
    // A profile is a file of its own that Codex lays over config.toml (codex-cli 0.177).
    const profile = path.join(path.dirname(file), 'work.config.toml');
    fs.writeFileSync(profile, `chatgpt_base_url = "${own}"\n`);
    assert.doesNotThrow(() => launch(env), 'a profile nobody picked does nothing');
    for (const args of [['-p', 'work'], ['-pwork'], ['--profile', 'work'], ['--profile=work']]) {
      assert.throws(() => launch(env, args), (err) => err instanceof UserError && err.message.includes(profile), args.join(' '));
      assert.doesNotThrow(() => launch(env, [...args, '-c', 'chatgpt_base_url="https://chatgpt.com/backend-api/"']), 'the command line wins');
    }
    // The profile wins over config.toml, both ways.
    codexConfig(env, `chatgpt_base_url = "${own}"`);
    fs.writeFileSync(profile, 'chatgpt_base_url = "https://chatgpt.com/backend-api/"\n');
    refused();
    assert.doesNotThrow(() => launch(env, ['-p', 'work']));
    // What comes after `--` is the prompt, not a setting.
    codexConfig(env, 'model = "gpt-6-astra"');
    assert.doesNotThrow(() => launch(env, ['--', '-c', `chatgpt_base_url=${own}`]));
  } finally {
    cleanup(env);
  }
});

test('a seat launch keeps a ChatGPT backend of OpenAI\'s own, and the file is never changed', () => {
  const env = tempEnv();
  try {
    const file = codexConfig(env, 'chatgpt_base_url = "https://chatgpt.com/backend-api/"');
    const before = fs.readFileSync(file, 'utf8');
    const o = overridesOf(launch(env));
    assert.ok(o.includes(`model_provider="${codex.SEAT_PROVIDER_ID}"`));
    assert.ok(!o.some((x) => x.startsWith('chatgpt_base_url')));
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  } finally {
    cleanup(env);
  }
});

test('T3 checks the last ChatGPT backend passed to Codex', () => {
  const env = tempEnv();
  try {
    codexConfig(env, 'chatgpt_base_url = "https://acme.route.hostyourai.com/backend-api/"');
    const userdata = path.join(env.HOME, 't3', 'userdata');
    fs.mkdirSync(userdata, { recursive: true });
    const config = { launchArgs: `-c 'chatgpt_base_url="https://chatgpt.com/backend-api/"'` };
    fs.writeFileSync(path.join(userdata, 'settings.json'), JSON.stringify({ providerInstances: { codex: { config } } }));
    const start = () => t3.prepareCompositeLaunch({ bin: '/bin/t3', baseUrl: BASE, key: KEY, env, dataDir: env.HOME, modes: { claude: 'seat', codex: 'seat' }, findAgent: () => null });
    const args = t3.splitArgs(start().env.T3CODE_CODEX_LAUNCH_ARGS);
    assert.deepEqual(args.filter(a => a.startsWith('chatgpt_base_url=')), ['chatgpt_base_url="https://chatgpt.com/backend-api/"']);
    env.T3CODE_CODEX_LAUNCH_ARGS = '-c chatgpt_base_url=https://acme.route.hostyourai.com/';
    assert.throws(start, /-c chatgpt_base_url/);
  } finally {
    cleanup(env);
  }
});

test('hyai run t3 with Codex on the own login refuses the same configuration: T3 starts Codex with the same config.toml', () => {
  const env = tempEnv();
  try {
    const file = codexConfig(env, 'chatgpt_base_url = "https://acme.route.hostyourai.com/backend-api/"');
    const composite = () => t3.prepareCompositeLaunch({ bin: '/bin/t3', baseUrl: BASE, key: KEY, env, cacheDir: null, dataDir: path.join(env.HOME, 't3'), modes: { claude: 'seat', codex: 'seat' }, findAgent: () => null, readBundled: () => null });
    assert.throws(composite, (err) => err instanceof UserError && err.message.includes(file) && !err.message.includes(KEY));
    fs.rmSync(file);
    assert.doesNotThrow(composite);
  } finally {
    cleanup(env);
  }
});
