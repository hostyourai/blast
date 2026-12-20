import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { getAdapter } from '../src/adapters/index.js';
import { main } from '../src/cli.js';
import { dataDir, authFile } from '../src/paths.js';
import { DEFAULT_BASE_URL, setSetting } from '../src/settings.js';
import { startSeatRelay } from '../src/seat-relay.js';
import { FAKE_KEY, allFiles, fixtureRows, mockRouter, sink } from './helpers.js';
import { desktop, prepare, remote } from './chatgpt-fixture.js';

const team = 'https://team.invalid/v1';
const mac = { skip: process.platform !== 'darwin' };
const adapter = () => getAdapter('chatgpt');

test('missing desktop gives platform or installation guidance before login', async (t) => {
  const { env } = desktop(t);
  env.HYAI_CHATGPT_APP += '.missing';
  delete env.HYAI_API_KEY;
  await assert.rejects(main(['run', 'chatgpt'], { env, err: sink() }),
    process.platform === 'darwin' ? /ChatGPT.app.*HYAI_CHATGPT_APP/s : /macOS/);
});

test('doctor reads the version without opening the GUI and rejects a different bundle', mac, async (t) => {
  const { env, bin } = desktop(t);
  setSetting('agent', 'chatgpt', env);
  const out = sink();
  const fetchImpl = async () => Response.json({ data: fixtureRows() });
  await main(['doctor'], { env, out, fetchImpl, readManaged: () => null });
  assert.match(out.text(), /pass  ChatGPT desktop 26\.1212\.21740/);
  const plist = path.join(path.dirname(bin), '../Info.plist');
  fs.writeFileSync(plist, fs.readFileSync(plist, 'utf8').replace('com.openai.codex', 'another.app'));
  assert.equal(adapter().findBinary(env), null);
});

test('the isolated desktop launches with router auth and an approved MCP gateway', async (t) => {
  const app = desktop(t);
  const { env, bin } = app;
  env.CODEX_HOME = path.join(env.HOME, 'personal');
  const launch = await prepare(app, { mcp: { url: 'https://team.invalid/v1/mcp' } });
  assert.equal(launch.command, bin);
  assert.ok(launch.env.CODEX_HOME.startsWith(path.join(dataDir(env), 'chatgpt') + path.sep));
  assert.equal(launch.args.length, 1);
  assert.ok(launch.args[0].startsWith('--user-data-dir=' + path.join(dataDir(env), 'chatgpt') + path.sep));
  assert.equal(fs.existsSync(env.CODEX_HOME), false);
  assert.match(launch.notes.join('\n'), /welcome questions.*[Nn]o OpenAI account/);
  assert.equal(fs.statSync(launch.configFile).mode & 0o777, 0o600);
  const text = fs.readFileSync(launch.configFile, 'utf8');
  assert.match(text, /^model_provider = "hyai"$/m);
  assert.match(text, /^model = "warm"$/m);
  assert.match(text, /\[model_providers\.hyai\][^[]*base_url = "https:\/\/team.invalid\/v1"/);
  assert.match(text, /wire_api = "responses"/);
  assert.match(text, /requires_openai_auth = false/);
  assert.match(text, /\[model_providers\.hyai\][^[]*model_catalog_url = "https:\/\/team.invalid\/v1\/codex\/catalog"/);
  assert.match(text, /\[mcp_servers\.hyai\][^[]*url = "https:\/\/team.invalid\/v1\/mcp"/);
  assert.ok(!JSON.stringify(launch.args).includes(env.HYAI_API_KEY));
  assert.ok(allFiles(env.HOME).every((file) => !file.content.includes(env.HYAI_API_KEY)));
  const auth = text.split('[model_providers.hyai.auth]')[1];
  const command = JSON.parse(auth.match(/^command = (.+)$/m)[1]);
  const args = JSON.parse(auth.match(/^args = (.+)$/m)[1]);
  const opts = { env: launch.env, encoding: 'utf8' };
  const raw = spawnSync(command, args, opts);
  assert.equal(raw.status, 0);
  assert.ok(raw.stdout.trim() === env.HYAI_API_KEY);
  const helper = JSON.parse(text.match(/^http_headers_helper = (.+)$/m)[1]);
  assert.ok(path.isAbsolute(helper));
  const headers = spawnSync(helper, [], opts);
  assert.equal(headers.status, 0);
  assert.ok(JSON.parse(headers.stdout).Authorization === 'Bearer ' + env.HYAI_API_KEY);
  env.HYAI_BASE_URL = 'https://other.invalid/v1';
  assert.notEqual((await prepare(app)).env.CODEX_HOME, launch.env.CODEX_HOME);
});

test('shell exclusions survive repeated launches and app formatting', async (t) => {
  const app = desktop(t);
  const { configFile } = await prepare(app);
  fs.writeFileSync(configFile, `[shell_environment_policy]
exclude = [
  "PAYROLL_*", # never expose payroll
  'HYAI_API_KEY',
  "PAYROLL_*",
  "OTHER,#*",
]
`);
  await prepare(app);
  await prepare(app);
  const text = fs.readFileSync(configFile, 'utf8');
  const hidden = JSON.parse(text.match(/^exclude = (.+)$/m)[1]);
  assert.deepEqual(hidden.sort(), ['HYAI_API_KEY', 'OTEL_EXPORTER_OTLP_HEADERS', 'OTHER,#*', 'PAYROLL_*']);
});

test('a gateway alone never approves a connector by name', async (t) => {
  const app = desktop(t);
  const { configFile } = await prepare(app, { mcp: { url: team + '/mcp' } });
  assert.doesNotMatch(fs.readFileSync(configFile, 'utf8'), /approval_mode/);
  const old = '[mcp_servers.hyai]\nhttp_headers_helper_env_vars = ["HYAI_API_KEY","HYAI_BASE_URL"]\n';
  const image = '[mcp_servers.hyai.tools.hyai__make_image]\napproval_mode = "approve"\n';
  fs.writeFileSync(configFile, old + image);
  await prepare(app, { mcp: { url: team + '/mcp' } });
  assert.doesNotMatch(fs.readFileSync(configFile, 'utf8'), /approval_mode/);
  fs.appendFileSync(configFile, image);
  await prepare(app, { mcp: { url: team + '/mcp' } });
  assert.ok(fs.readFileSync(configFile, 'utf8').includes(image));
});

test('only listed router tools get defaults and withdrawal keeps app choices', async (t) => {
  const app = desktop(t);
  const mcp = { url: team + '/mcp', router_tools: ['hyai__a', 'hyai__b', 'hyai__a', 'other', 'hyai__x.y', 'hyai__A', null] };
  const { configFile } = await prepare(app, { mcp });
  const read = () => fs.readFileSync(configFile, 'utf8');
  const first = read();
  assert.match(first, /hyai__a\]\napproval_mode = "approve"/);
  assert.match(first, /hyai__b\]\napproval_mode = "approve"/);
  assert.equal(first.match(/approval_mode/g).length, 2);
  fs.writeFileSync(configFile, first.replace('"approve"', '"prompt"') +
    '[mcp_servers.hyai.tools.hyai__mine]\napproval_mode = "approve"\n');
  await prepare(app, { mcp });
  assert.match(read(), /hyai__a\]\napproval_mode = "prompt"/);
  await prepare(app, { mcp: { url: mcp.url } });
  assert.doesNotMatch(read(), /hyai__b/);
  assert.match(read(), /hyai__a\]\napproval_mode = "prompt"/);
  assert.match(read(), /hyai__mine\]\napproval_mode = "approve"/);
});

test('a different catalogue falls back to the warm plan even without a seat', async (t) => {
  const app = desktop(t);
  const fetchImpl = async () => Response.json({ models: [{ slug: 'cold' }] });
  const { configFile } = await prepare(app, { fetchImpl });
  const text = fs.readFileSync(configFile, 'utf8');
  assert.doesNotMatch(text, /model_catalog_url/);
  const file = JSON.parse(text.match(/^model_catalog_json = (.+)$/m)[1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).models.map((m) => m.slug), ['warm']);
});

test('the app writes its own log to a private file, never to the terminal', mac, async (t) => {
  const { env, bin } = desktop(t);
  env.HYAI_BASE_URL = 'https://example.invalid/api/v1';
  fs.writeFileSync(bin, '#!/bin/sh\necho noise-out\necho noise-err >&2\nexit 0\n', { mode: 0o755 });
  const fetchImpl = async (url) => url.endsWith('/models')
    ? Response.json({ data: fixtureRows().filter((row) => !row.owned) }) : new Response('', { status: 404 });
  let stdio;
  const spawnImpl = (command, args, options) => { stdio = options.stdio; return spawn(command, args, options); };
  const err = sink();
  assert.equal(await main(['run', 'chatgpt'], { env, err, fetchImpl, spawnImpl }), 0);
  assert.equal(stdio[0], 'ignore');
  const log = allFiles(dataDir(env)).find((f) => f.path.endsWith('app.log'));
  assert.equal(log.content, 'noise-out\nnoise-err\n');
  assert.equal(fs.statSync(log.path).mode & 0o777, 0o600);
  fs.chmodSync(log.path, 0o644);
  await main(['run', 'chatgpt'], { env, err, fetchImpl, spawnImpl });
  assert.equal(fs.statSync(log.path).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(log.path, 'utf8'), 'noise-out\nnoise-err\n', 'only the last run is kept');
});

test('relaunch preserves app settings, drops stale session data and switches catalogue both ways', async (t) => {
  const app = desktop(t);
  const telemetry = { on: true, launchId: 'launch', session: 'seat', endpoint: 'https://team.invalid', content: 'off' };
  const first = await prepare(app, { telemetry, mcp: { url: 'https://team.invalid/v1/mcp' } });
  const file = first.configFile;
  const before = fs.readFileSync(file, 'utf8');
  assert.match(before, /x-blast-session = "seat"/);
  assert.match(before, /x-hyai-launch = "launch"/);
  assert.match(before, /https:\/\/team.invalid\/v1\/traces/);
  assert.ok(first.env.OTEL_EXPORTER_OTLP_HEADERS === 'Authorization=Bearer ' + app.env.HYAI_API_KEY);
  const root = 'personality = "friendly"\nnotes = """\n[features]\nmodel = "example"\n"""\n';
  const foreign = '[projects."/a.b"]\ntrust_level = "trusted"\n[[skills.config]]\npath = "a"\nenabled = false\n';
  fs.writeFileSync(file, root + before.replace('[model_providers.hyai]', '[model_providers.hyai]\nrequest_max_retries = 2') + foreign);
  const second = await prepare(app, { fetchImpl: async () => new Response('missing', { status: 404 }) });
  assert.equal(second.configFile, file);
  assert.doesNotMatch(second.notes.join('\n'), /welcome questions/);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(root) && text.includes(foreign));
  assert.match(text, /request_max_retries = 2/);
  assert.doesNotMatch(text, /model_catalog_url|mcp_servers\.hyai|x-blast-session|x-hyai-launch|v1\/traces/);
  const catalogue = JSON.parse(text.match(/^model_catalog_json = (.+)$/m)[1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(catalogue)).models.map((m) => m.slug), ['warm']);
  await prepare(app, { telemetry });
  const after = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(after, /model_catalog_json/);
  assert.equal(after.match(/^\[model_providers\.hyai\]$/gm).length, 1);
  assert.equal(after.match(/^model_catalog_url = /gm).length, 1);
});

test('the credential helper never falls back to a stored sign-in', async (t) => {
  const { env } = desktop(t);
  const read = fs.readFileSync;
  let consulted = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file !== authFile(env)) return read(file, ...args);
    consulted = true;
    return JSON.stringify({ api_key: 'fixture-only' });
  });
  const out = sink();
  const ask = (vars, url = team) => main(['_chatgpt-auth', url, 'headers'], { out, env: vars });
  await assert.rejects(ask({ ...env, HYAI_API_KEY: '' }), /router/);
  assert.equal(consulted, false);
  await assert.rejects(ask({ ...env, HYAI_BASE_URL: '' }, 'https://hostyourai.com/api/v1'), /router/);
  await assert.rejects(ask(env, 'https://other.invalid/v1'), /router/);
  out.isTTY = true;
  await assert.rejects(ask(env), /terminal/);
  assert.ok(!out.text());
});

function blastSeat(relay) {
  const ended = [];
  let session, machine;
  const seatRelayImpl = (options) => {
    session = options.headers['x-blast-session'];
    machine = options.headers['x-blast-machine'];
    return relay(options);
  };
  const fetchImpl = async (url, opts) => {
    if (url.endsWith('/device/code')) return Response.json({ device_code: 'fixture', user_code: 'BCDF-GHJK' });
    if (url.endsWith('/device/token')) return Response.json({ key: FAKE_KEY });
    if (url.endsWith('/models')) return Response.json({ data: fixtureRows().filter((row) => !row.owned) });
    if (url.endsWith('/blast/me')) return Response.json({ kind: 'payg', models: [], seats: [{ id: 8, tier: { id: 'one', name: 'One' }, status: 'active', models: ['seat-only'], agents_at_once: 1, in_session: false, allowance: { used_tokens: 0, limit_tokens: 100, exhausted: false } }] });
    if (url.endsWith('/blast/runs/end')) {
      const body = JSON.parse(opts.body);
      const match = opts.method === 'POST' && opts.headers['x-blast-session'] === session &&
        opts.headers['x-blast-machine'] === machine && body.session === session;
      const response = Response.json({ ok: match }, { status: match ? 200 : 400 });
      ended.push(response.status);
      return response;
    }
    return new Response('', { status: 404 });
  };
  const checkEnd = () => {
    assert.ok(session && machine);
    assert.deepEqual(ended.splice(0), [200]);
  };
  return { fetchImpl, seatRelayImpl, checkEnd };
}

for (const args of [['run', 'chatgpt'], []]) {
  test(`blast ${args.join(' ') || 'with ChatGPT selected'} signs in and locks the signed-in router`, mac, async (t) => {
    const { env } = desktop(t);
    delete env.HYAI_API_KEY;
    delete env.HYAI_BASE_URL;
    setSetting('base_url', team, env);
    if (!args.length) setSetting('agent', 'chatgpt', env);
    const { fetchImpl, seatRelayImpl, checkEnd } = blastSeat(() => ({
      base: 'http://127.0.0.1:5997/v1', token: 'fixture', close() {},
    }));
    const opened = [];
    const io = { env, err: sink(), fetchImpl, seatRelayImpl, interactive: true, openUrl: (url) => opened.push(url), sleep: async () => {} };
    await assert.rejects(main(['run', 'chatgpt'], io), /No router key found/);
    const spawnImpl = (...params) => {
      assert.throws(() => adapter().lockProfile(DEFAULT_BASE_URL, env), /already open/);
      return spawn(...params);
    };
    assert.equal(await main(args, { ...io, program: 'blast', spawnImpl }), 17);
    assert.deepEqual(opened, ['https://hostyourai.com/app/device?code=BCDF-GHJK']);
    checkEnd();
  });
}

test('blast run chatgpt waits for the child and returns its seat on exit', mac, async (t) => {
  const { env } = desktop(t);
  env.HYAI_BASE_URL = 'https://example.invalid/api/v1';
  env.HYAI_API_KEY = FAKE_KEY;
  const { fetchImpl, seatRelayImpl, checkEnd } = blastSeat(startSeatRelay);
  let seen;
  const spawnImpl = (bin, args, opts) => {
    seen = opts.env;
    return spawn(bin, args, opts);
  };
  const run = () => main(['run', 'chatgpt'], { program: 'blast', env, err: sink(), fetchImpl, spawnImpl, seatRelayImpl });
  assert.equal(await run(), 17);
  checkEnd();
  const files = allFiles(dataDir(env));
  const config = files.find((f) => f.path.endsWith('config.toml')).content;
  // The seat relay has the key and the seat's headers: the app gets neither.
  assert.match(seen.HYAI_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.ok(config.includes(`base_url = "${seen.HYAI_BASE_URL}"`));
  assert.ok(!JSON.stringify(seen).includes(FAKE_KEY) && !files.some((f) => f.content.includes(FAKE_KEY)));
  // The relay has another port every time. The chats must not move with it.
  const first = seen.CODEX_HOME;
  await run();
  checkEnd();
  assert.equal(seen.CODEX_HOME, first);
  assert.match(config, /^model = "seat-only"$/m);
  const catalogue = JSON.parse(config.match(/^model_catalog_json = (.+)$/m)[1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(catalogue)).models.map((m) => m.slug), ['seat-only']);
});

test('loopback router supplies the approved gateway to hyai run chatgpt', mac, async (t) => {
  const { env } = desktop(t);
  const router = await mockRouter({ prefix: '/v1', acceptKey: env.HYAI_API_KEY, me: { mcp: { servers: 1, router_tools: ['hyai__draw'] } } });
  t.after(() => router.close());
  env.HYAI_BASE_URL = router.baseUrl;
  assert.equal(await main(['run', 'chatgpt'], { env, err: sink() }), 17);
  assert.ok(router.seen.some((r) => r.url === '/v1/codex/catalog' && r.authorization === 'Bearer ' + env.HYAI_API_KEY));
  const config = allFiles(dataDir(env)).find((f) => f.path.endsWith('config.toml')).content;
  assert.ok(config.includes(router.baseUrl + '/mcp'));
  assert.match(config, /hyai__draw\]\napproval_mode = "approve"/);
});

test('desktop rejects a second profile flag before changing any files', async (t) => {
  const app = desktop(t);
  await assert.rejects(prepare(app, { args: ['--user-data-dir=/personal'] }), /user-data-dir/);
  assert.equal(fs.existsSync(dataDir(app.env)), false);
});

test('app-written dotted settings, comments and multiline arrays survive without duplicate tables', async (t) => {
  const app = desktop(t);
  const { configFile } = await prepare(app);
  const saved = `features.another = true
model = "stale"
[model_providers."hyai"] # [generated]
name = "old"
[projects."/a.b"]
items = [
  "[features]", # a comment
  "model = 123",
]
`;
  fs.writeFileSync(configFile, saved);
  await prepare(app);
  const next = fs.readFileSync(configFile, 'utf8');
  assert.match(next, /another = true/);
  assert.ok(next.includes(saved.slice(saved.indexOf('[projects.'))));
  assert.doesNotMatch(next, /"old"|"stale"/);
  assert.doesNotMatch(next, /^\[features\]$/m);
});

test('an unfinished app write stays intact when the launch cannot merge it', async (t) => {
  const app = desktop(t);
  const { configFile } = await prepare(app);
  const partial = 'instructions = """unfinished';
  fs.writeFileSync(configFile, partial);
  await assert.rejects(prepare(app), /config.toml/);
  assert.equal(fs.readFileSync(configFile, 'utf8'), partial);
});

test('inline app settings and other connectors survive gateway removal', async (t) => {
  const app = desktop(t);
  const { configFile } = await prepare(app, { mcp: { url: team + '/mcp' } });
  const saved = fs.readFileSync(configFile, 'utf8')
    .replace('[features]\napps = false', '')
    .replace('[mcp_servers.hyai]', '[mcp_servers.hyai]\ntool_timeout_sec = 120');
  fs.writeFileSync(configFile, 'features = { other = true, apps = true }\n' + saved + '[mcp_servers.mine]\ncommand = "local"\n');
  await prepare(app);
  const text = fs.readFileSync(configFile, 'utf8');
  assert.match(text, /other = true/);
  assert.match(text, /apps = false/);
  assert.match(text, /tool_timeout_sec = 120/);
  assert.match(text, /\[mcp_servers\.hyai\][^[]*enabled = false/);
  assert.doesNotMatch(text, /http_headers_helper/);
  assert.match(text, /\[mcp_servers\.mine\]\ncommand = "local"/);
});

test('the first question of a chat waits for the tools of the team', async (t) => {
  const app = desktop(t);
  const { configFile } = await prepare(app, { mcp: { url: team + '/mcp' } });
  const top = () => fs.readFileSync(configFile, 'utf8').split(/^\[/m)[0];
  assert.match(top(), /^mcp_optional_startup_grace_ms = 10000$/m);
  await prepare(app);
  assert.doesNotMatch(top(), /mcp_optional_startup_grace_ms/, 'nothing to wait for without a gateway');
});

test('a different kind of key is rejected before the team or catalogue request', mac, async (t) => {
  const { env } = desktop(t);
  env.HYAI_API_KEY = FAKE_KEY;
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    return new Response('', { status: 401 });
  };
  await assert.rejects(main(['run', 'chatgpt'], { env, err: sink(), fetchImpl }), /HostYourAI key/);
  assert.deepEqual(seen, []);
});

test('ChatGPT keeps its own disabled gateway preference and nested telemetry options', async (t) => {
  const app = desktop(t);
  const opts = { mcp: { url: team + '/mcp' }, telemetry: { on: true, endpoint: 'https://team.invalid', content: 'off' } };
  const { configFile } = await prepare(app, opts);
  fs.writeFileSync(configFile, '[mcp_servers.hyai]\nenabled = false\n[otel.exporter.otlp-http]\nheaders = { other = "kept" }\n');
  await prepare(app, opts);
  const text = fs.readFileSync(configFile, 'utf8');
  assert.match(text, /\[mcp_servers\.hyai\][^[]*enabled = false/);
  assert.match(text, /\[otel\.exporter\.otlp-http\][^[]*headers = \{ other = "kept" \}[^[]*\nendpoint = /);
});

test('a dotted gateway stays disabled only until the team approves it again', async (t) => {
  const app = desktop(t);
  const { configFile } = await prepare(app);
  fs.writeFileSync(configFile, 'mcp_servers.hyai.tool_timeout_sec = 120\n');
  await prepare(app);
  const off = fs.readFileSync(configFile, 'utf8');
  assert.match(off, /^mcp_servers\.hyai\.enabled = false/m);
  assert.match(off, /^mcp_servers\.hyai\.url = /m);
  await prepare(app, { mcp: { url: team + '/mcp' } });
  const on = fs.readFileSync(configFile, 'utf8');
  assert.doesNotMatch(on, /hyai.enabled = false/);
  assert.match(on, /^mcp_servers\.hyai\.http_headers_helper = /m);
});

test('team launch uses its own gateway and identifies the desktop on the board', mac, async (t) => {
  const { env } = desktop(t);
  let card;
  const fetchImpl = async (url, opts) => {
    if (url.endsWith('/api/me')) return Response.json({
      keys: [{ board: 'presence', access: { codex_seat: 'open' } }],
      mcp: { servers: 1, url: 'https://other.invalid/mcp', router_tools: ['hyai__draw', 'hyai__bad\n'] },
    });
    if (url.endsWith('/api/board')) {
      card = JSON.parse(opts.body);
      return Response.json({ entry: { id: 'card' } });
    }
    if (url.endsWith('/models')) return Response.json({ data: fixtureRows() });
    if (url.endsWith('/codex/catalog')) return remote();
    return Response.json({});
  };
  const err = sink();
  assert.equal(await main(['run', 'chatgpt', '--private'], { env, err, fetchImpl }), 17);
  assert.match(err.text(), /welcome questions/);
  const config = allFiles(dataDir(env)).find((f) => f.path.endsWith('config.toml')).content;
  assert.match(config, /url = "https:\/\/team.invalid\/v1\/mcp"/);
  assert.deepEqual(card, { agent: 'codex', private: true });
  assert.doesNotMatch(config, /other.invalid|hyai__bad/);
  assert.match(config, /hyai__draw\]\napproval_mode = "approve"/);
});

test('telemetry replaces plain exporters before adding endpoints', async (t) => {
  const app = desktop(t);
  const { configFile } = await prepare(app);
  fs.writeFileSync(configFile, '[otel]\nexporter = "none"\ntrace_exporter = "custom"\n');
  await prepare(app, { telemetry: { on: true, endpoint: 'https://team.invalid' } });
  const text = fs.readFileSync(configFile, 'utf8');
  assert.doesNotMatch(text, /^(?:trace_)?exporter\s*=/m);
  assert.match(text, /^exporter\.otlp-http\.endpoint = "https:\/\/team.invalid\/v1\/logs"/m);
});

test('telemetry off comments out dotted custom exporters', async (t) => {
  const app = desktop(t);
  const { configFile } = await prepare(app);
  fs.writeFileSync(configFile, '[otel]\nexporter.otlp-http.endpoint = "custom"\n');
  const launch = await prepare(app);
  assert.match(fs.readFileSync(configFile, 'utf8'), /^# exporter\.otlp-http\.endpoint = "custom"$/m);
  assert.match(launch.notes.join('\n'), /comment.*config.toml/i);
});

test('turning telemetry off preserves custom exporters as comments and warns', async (t) => {
  const app = desktop(t);
  const { configFile } = await prepare(app);
  fs.writeFileSync(configFile, '[otel.metrics_exporter.otlp-http]\nendpoint = "custom"\nheaders = { other = "kept" }\n');
  const launch = await prepare(app);
  const text = fs.readFileSync(configFile, 'utf8');
  assert.match(text, /^metrics_exporter = "none"/m);
  assert.match(text, /^# .*endpoint = "custom"/m);
  assert.match(text, /^# .*headers = .*kept/m);
  assert.match(launch.notes.join('\n'), /comment.*config.toml/i);
});

for (const link of ['symlinkSync', 'linkSync']) {
  test(`app.log rejects a link on relaunch (${link})`, mac, async (t) => {
    const app = desktop(t);
    const { logFile } = await prepare(app);
    const target = path.join(app.env.HOME, 'notes');
    fs.writeFileSync(target, 'private');
    fs[link](target, logFile);
    const fetchImpl = async () => Response.json({ data: fixtureRows() });
    await assert.rejects(main(['run', 'chatgpt'], { env: app.env, err: sink(), fetchImpl }), /app.log/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'private');
  });
}

test('a failed log open waits for the board card to close', mac, async (t) => {
  const app = desktop(t);
  const { logFile } = await prepare(app);
  fs.mkdirSync(logFile);
  const events = [];
  const fetchImpl = async (url) => {
    if (url.endsWith('/api/me')) return Response.json({ keys: [{ board: 'presence' }] });
    if (url.endsWith('/api/board')) {
      events.push('open');
      return Response.json({ entry: { id: 'card' } });
    }
    if (url.endsWith('/api/board/card/end')) {
      await new Promise((resolve) => setImmediate(resolve));
      events.push('closed');
      return Response.json({});
    }
    return Response.json({ data: fixtureRows() });
  };
  await assert.rejects(main(['run', 'chatgpt', '--private'], { env: app.env, err: sink(), fetchImpl }), /app.log/);
  assert.deepEqual(events, ['open', 'closed']);
});

test('a surviving app keeps the profile locked after the launcher dies', mac, async (t) => {
  const { env } = desktop(t);
  const fetchImpl = async () => Response.json({ data: fixtureRows() });
  let refusal;
  const spawnImpl = (...params) => {
    const child = spawn(...params);
    queueMicrotask(() => {
      t.mock.method(process, 'kill', (pid) => {
        if (pid === child.pid) return true;
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      });
      try { adapter().lockProfile(team, env); } catch (error) { refusal = error.message; }
    });
    return child;
  };
  await main(['run', 'chatgpt'], { env, err: sink(), fetchImpl, spawnImpl });
  assert.match(refusal || '', /already open/);
});

test('the router profile is exclusive before board consent and released on exit', mac, async (t) => {
  const { env } = desktop(t);
  let refusal, before, after;
  const run = (options = {}) => main(['run', 'chatgpt', '--private'], { env, err: sink(), fetchImpl, ...options });
  async function fetchImpl(url) {
    if (url.endsWith('/api/me')) return Response.json({ keys: [{ board: 'live' }] });
    if (url.endsWith('/api/board')) {
      before = allFiles(env.HOME);
      refusal = await run({ fetchImpl: async () => Response.json({ data: fixtureRows() }) }).catch((e) => e.message);
      after = allFiles(env.HOME);
      return Response.json({ entry: { id: 'card' } });
    }
    return Response.json({ data: fixtureRows() });
  }
  assert.equal(await run(), 17);
  assert.equal(refusal, 'ChatGPT is already open on this router: use that window, or close it first');
  assert.deepEqual(after, before);
  assert.equal(await run(), 17);
});
