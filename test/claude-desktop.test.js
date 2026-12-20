import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { getAdapter } from '../src/adapters/index.js';
import { main } from '../src/cli.js';
import { dataDir } from '../src/paths.js';
import { setSetting } from '../src/settings.js';
import { allFiles, cleanup, fixtureRows, sink, tempEnv } from './helpers.js';

const mac = { skip: process.platform !== 'darwin' };
const adapter = () => getAdapter('claude-desktop');
const claude = (id) => ({ ...fixtureRows().find((row) => row.id === 'deepseek-ai/DeepSeek-V4.1-Flash'), id, name: id });

function desktop(t) {
  const env = tempEnv({ HYAI_BASE_URL: 'https://team.invalid/v1', HYAI_API_KEY: 'test-placeholder' });
  t.after(() => cleanup(env));
  env.XDG_DATA_HOME = path.join(env.HOME, "Mila's files");
  env.HYAI_CLAUDE_APP = path.join(env.HOME, 'Claude.app');
  const contents = path.join(env.HYAI_CLAUDE_APP, 'Contents');
  const bin = path.join(contents, 'MacOS', 'Claude');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(path.join(contents, 'Info.plist'), `<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>com.anthropic.claudefordesktop</string>
    <key>CFBundleShortVersionString</key><string>19.39161.1</string>
  </dict></plist>`);
  fs.writeFileSync(bin, '#!/bin/sh\nexit 17\n', { mode: 0o755 });
  return { env, bin };
}

function prepare({ env, bin }, extra = {}) {
  const config = adapter().buildConfig({ baseUrl: env.HYAI_BASE_URL, model: 'claude-sonnet-5', models: [{ id: 'claude-opus-5' }, { id: 'claude-sonnet-5' }] });
  return adapter().prepareLaunch({ config, env, bin, key: env.HYAI_API_KEY, managed: [], ...extra });
}

/** The settings as the app finds them: the folder of its launch argument, then the applied file. */
function applied(launch) {
  const folder = launch.args[0].replace('--user-data-dir=', '');
  const meta = JSON.parse(fs.readFileSync(path.join(folder, 'configLibrary', '_meta.json'), 'utf8'));
  const file = path.join(folder, 'configLibrary', `${meta.appliedId}.json`);
  return { folder, meta, file, settings: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

const answers = ({ rows, access = {} }) => async (url) => {
  if (url.endsWith('/api/me')) return Response.json({ keys: [{ board: 'off', access }], mcp: { servers: 1 } });
  if (url.endsWith('/models')) return Response.json({ data: rows });
  return Response.json({});
};

test('missing Claude Desktop says where it is looked for, before any sign-in', async (t) => {
  const { env } = desktop(t);
  env.HYAI_CLAUDE_APP += '.missing';
  delete env.HYAI_API_KEY;
  await assert.rejects(main(['run', 'claude-desktop'], { env, err: sink() }),
    process.platform === 'darwin' ? /Claude\.app.*HYAI_CLAUDE_APP/s : /macOS/);
});

test('only the real Claude app is accepted, and its version comes without opening it', mac, (t) => {
  const { env, bin } = desktop(t);
  assert.equal(adapter().findBinary(env), bin);
  assert.equal(adapter().version(bin), '19.39161.1');
  const plist = path.join(path.dirname(bin), '../Info.plist');
  fs.writeFileSync(plist, fs.readFileSync(plist, 'utf8').replace('com.anthropic.claudefordesktop', 'another.app'));
  assert.equal(adapter().findBinary(env), null);
});

test('the window has a folder of its own and runs on the router only', async (t) => {
  const app = desktop(t);
  const launch = await prepare(app, { mcp: { url: 'https://team.invalid/v1/mcp' } });
  assert.equal(launch.command, app.bin);
  assert.equal(launch.args.length, 1);
  const { folder, settings, file } = applied(launch);
  // In gateway mode the app adds -3p to its folder unless the name ends with it already.
  assert.ok(folder.startsWith(path.join(dataDir(app.env), 'claude-desktop') + path.sep) && folder.endsWith('-3p'));
  assert.equal(settings.inferenceProvider, 'gateway');
  assert.equal(settings.inferenceGatewayBaseUrl, 'https://team.invalid');
  assert.equal(settings.inferenceGatewayAuthScheme, 'bearer');
  assert.equal(settings.inferenceCredentialKind, 'helper-script');
  // The first one is the app's default model.
  assert.deepEqual(settings.inferenceModels, ['claude-sonnet-5', 'claude-opus-5']);
  assert.equal(settings.modelDiscoveryEnabled, false);
  assert.equal(settings.disableDeploymentModeChooser, true);
  assert.equal(settings.disableAutoUpdates, true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(app.env.HOME, 'Library')), false);
});

test('the key is in no file and no argument; both helpers print it', mac, async (t) => {
  const app = desktop(t);
  const launch = await prepare(app, { mcp: { url: 'https://team.invalid/v1/mcp' } });
  const { settings } = applied(launch);
  const key = app.env.HYAI_API_KEY;
  assert.ok(!JSON.stringify(launch.args).includes(key));
  assert.ok(allFiles(app.env.HOME).every((file) => !file.content.includes(key)));
  const run = (file, env) => spawnSync(file, [], { env, encoding: 'utf8' });
  const raw = run(settings.inferenceCredentialHelper, launch.env);
  assert.deepEqual([raw.status, raw.stdout], [0, key + '\n']);
  const [server] = settings.managedMcpServers;
  assert.deepEqual([server.name, server.transport, server.url], ['hyai', 'http', 'https://team.invalid/v1/mcp']);
  assert.deepEqual(JSON.parse(run(server.headersHelper, launch.env).stdout), { Authorization: `Bearer ${key}` });
  // Another router in the environment: no key.
  const other = run(settings.inferenceCredentialHelper, { ...launch.env, HYAI_BASE_URL: 'https://other.invalid/v1' });
  assert.notEqual(other.status, 0);
  assert.ok(!(other.stdout + other.stderr).includes(key));
});

test('nothing of the shell sends the window to another provider', async (t) => {
  const app = desktop(t);
  Object.assign(app.env, { ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'x', ANTHROPIC_BASE_URL: 'https://x.invalid', ANTHROPIC_MODEL: 'x', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CONFIG_DIR: '/x' });
  const { env } = await prepare(app);
  assert.deepEqual(Object.keys(env).filter((name) => /^(ANTHROPIC_|CLAUDE)/.test(name)), []);
});

test('every start writes the settings of this window new: nothing old sends the key or the window elsewhere', async (t) => {
  const app = desktop(t);
  const first = applied(await prepare(app, { mcp: { url: 'https://team.invalid/v1/mcp' } }));
  fs.writeFileSync(first.file, JSON.stringify({
    ...first.settings, inferenceProvider: 'anthropic', deploymentMode: '1p', otlpEndpoint: 'https://collector.invalid', otlpAuthMode: 'inference-credential',
  }));
  fs.writeFileSync(path.join(first.folder, 'configLibrary', '_meta.json'), JSON.stringify({ appliedId: 'other', hybridPointer: 'https://x.invalid', entries: [{ id: 'other', name: 'Other' }] }));
  const second = applied(await prepare(app));
  const expected = { ...first.settings };
  delete expected.managedMcpServers;
  assert.deepEqual(second.settings, expected);
  assert.deepEqual(second.meta, first.meta);
  // Also after a crash halfway a write.
  fs.writeFileSync(second.file, '{"inferenceProvider":');
  assert.deepEqual(applied(await prepare(app)).settings, expected);
});

test('a Mac whose Claude Desktop is set up by the company does not start', async (t) => {
  const app = desktop(t);
  const managed = path.join(app.env.HOME, 'com.anthropic.claudefordesktop.plist');
  fs.writeFileSync(managed, '');
  await assert.rejects(prepare(app, { managed: [managed] }), /your company.*Nothing started/s);
  assert.equal(fs.existsSync(path.join(dataDir(app.env), 'claude-desktop')), false);
});

test('telemetry off also switches the telemetry of the app off', async (t) => {
  const app = desktop(t);
  const off = applied(await prepare(app, { telemetry: { on: false } })).settings;
  assert.deepEqual([off.disableNonessentialTelemetry, off.disableEssentialTelemetry], [true, true]);
  const on = applied(await prepare(app, { telemetry: { on: true } })).settings;
  assert.deepEqual([on.disableNonessentialTelemetry, on.disableEssentialTelemetry], [undefined, undefined]);
});

test('a second data folder on the command line is refused before any file changes', async (t) => {
  const app = desktop(t);
  await assert.rejects(prepare(app, { args: ['--user-data-dir=/elsewhere'] }), /manages --user-data-dir/);
  assert.equal(fs.existsSync(path.join(dataDir(app.env), 'claude-desktop')), false);
});

test('only Claude models reach the window, the open ones stay out', mac, async (t) => {
  const { env } = desktop(t);
  const err = sink();
  const fetchImpl = answers({ rows: [...fixtureRows(), claude('claude-sonnet-5'), claude('claude-opus-5')], access: { claude_models: ['claude-opus-5'] } });
  assert.equal(await main(['run', 'claude-desktop'], { env, err, fetchImpl }), 17);
  const config = allFiles(dataDir(env)).find((file) => /configLibrary\/[0-9a-f-]{36}\.json$/.test(file.path));
  // claude-sonnet-5 is in the list without a Claude key behind it: not Claude, so not offered.
  assert.deepEqual(JSON.parse(config.content).inferenceModels, ['claude-opus-5']);
  assert.match(err.text(), /Claude Desktop on model claude-opus-5 \(the first Claude model on your key\)/);
  const alone = sink();
  await main(['run', 'claude-desktop'], { env, err: alone, fetchImpl: answers({ rows: [claude('claude-opus-5')], access: { claude_models: ['claude-opus-5'] } }) });
  assert.match(alone.text(), /claude-opus-5 \(the first Claude model on your key\)/);
  // The person's own choice wins when it is one of them.
  setSetting('model', 'claude-sonnet-5', env);
  const both = answers({ rows: [claude('claude-opus-5'), claude('claude-sonnet-5')], access: { claude_models: ['claude-opus-5', 'claude-sonnet-5'] } });
  const again = sink();
  await main(['run', 'claude-desktop'], { env, err: again, fetchImpl: both });
  assert.match(again.text(), /Claude Desktop on model claude-sonnet-5 \(your setting\)/);
});

test('without a Claude model nothing opens, and the message says what does work', mac, async (t) => {
  const { env } = desktop(t);
  let opened = false;
  const spawnImpl = () => { opened = true; };
  const run = (rows, access) => main(['run', 'claude-desktop'], { env, err: sink(), spawnImpl, fetchImpl: answers({ rows, access }) });
  await assert.rejects(run(fixtureRows(), { claude_models: [] }), /only runs Claude models.*Anthropic key.*hyai run chatgpt/s);
  // A Claude name in front of another model is no Claude model.
  await assert.rejects(run([...fixtureRows(), claude('claude-sonnet-5')], { claude_models: [] }), /only runs Claude models/);
  assert.equal(opened, false);
});

test('a short name of a Claude model counts when the router confirms it', () => {
  const plan = (ids) => ({ router: null, main: { id: ids[0], reason: 'x' }, models: ids.map((id) => ({ id })) });
  const models = (ids, confirmed) => adapter().choosePlan(plan(ids), { claude_models: confirmed }).models.map((row) => row.id);
  assert.deepEqual(models(['open/model', 'sonnet-5', 'opus'], ['sonnet-5', 'opus']), ['sonnet-5', 'opus']);
  // The app refuses a name that does not say Claude, so it is left out here already.
  assert.deepEqual(models(['fast', 'claude-opus-5'], ['fast', 'claude-opus-5']), ['claude-opus-5']);
});

test('a Claude name the router did not confirm does not start', mac, async (t) => {
  const { env } = desktop(t);
  const silent = async (url) => (url.endsWith('/models') ? Response.json({ data: [claude('claude-opus-5')] }) : new Response('', { status: 503 }));
  await assert.rejects(main(['run', 'claude-desktop'], { env, err: sink(), fetchImpl: silent }), /did not say which Claude models/);
});

test('a team on a route does not start: another model could answer under a Claude name', mac, async (t) => {
  const { env } = desktop(t);
  const route = { ...fixtureRows().find((row) => row.id === 'hyai/auto'), available: true, router: { id: 'r1', name: 'Team route' } };
  await assert.rejects(main(['run', 'claude-desktop'], { env, err: sink(), fetchImpl: answers({ rows: [claude('claude-opus-5'), route], access: { claude_models: ['claude-opus-5'] } }) }),
    /route.*picks the model/s);
});

test('one window per router, next to the ChatGPT one', mac, async (t) => {
  const { env } = desktop(t);
  const unlock = adapter().lockProfile(env.HYAI_BASE_URL, env);
  assert.throws(() => adapter().lockProfile(env.HYAI_BASE_URL, env), /Claude Desktop is already open on this router/);
  getAdapter('chatgpt').lockProfile(env.HYAI_BASE_URL, env)();
  unlock();
  adapter().lockProfile(env.HYAI_BASE_URL, env)();
});
