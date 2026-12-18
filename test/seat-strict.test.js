import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { main } from '../src/cli.js';
import { listOnSeat, providerEscapes, startOnSeat } from '../src/blast.js';
import { setSetting } from '../src/settings.js';
import { FAKE_KEY, cleanup, fakeBin, fixtureRows, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// Blast 0.33.0 made safe for the production flag (18 Dec 2026), after the daily harness
// certification ran the real Claude Code and Codex through blast:
//   1. Money first: without a confirmed seat answer (GET /blast/me failed: a 5xx, no network, no
//      answer in time) nothing starts, also with the stored opt-in. Only --pay-as-you-go does.
//   2. Claude Code on a seat runs on the seat, not on a Claude login that happens to be on the
//      machine: the own login joins only with BLAST_OWN_LOGIN=1.
//   3. On a seat every request goes to the seat's model: every agent talks to the seat relay
//      (seat-relay.js), which holds the key; a saved model, a machine of their own, an argument
//      or a project config that names something else stops the launch or never leaves the machine.

const FLASH = 'deepseek-ai/DeepSeek-V4.1-Flash';
const QWEN = 'Qwen/Qwen3.8-27B';
const SEAT = { id: 8, plan: 'blast', status: 'active', models: [FLASH], allowance: null };
const SEATED = { kind: 'payg', seats: [SEAT] };
const RELAY = { base: 'http://127.0.0.1:5998/v1', token: 'blast-relay-test-token' };

/** A seat relay that records how it was started and is never connected to. */
function fakeSeatRelay() {
  const started = [];
  let closed = 0;
  const impl = async (opts) => {
    started.push(opts);
    return { ...RELAY, port: 5998, preferred: true, close: async () => { closed += 1; } };
  };
  return { impl, started, closed: () => closed };
}

/** `blast run <agent> ...args` against a router with `blast`; resolves to what happened. */
async function launch(agent, args = [], { blast = SEATED, blastStatus = null, setup = () => {}, router: given = null, version = '1.2.3' } = {}) {
  const router = given || await mockRouter({ blast, blastStatus });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  const relay = fakeSeatRelay();
  const laneCalls = [];
  try {
    env.HYAI_AGENT_BIN = fakeBin(env, agent, version);
    setup(env);
    const recorded = recordSpawn(0);
    const { calls } = recorded;
    // The launch files are read when the agent starts: some are removed when it exits (Pi's extension).
    let files = '';
    const spawnImpl = (command, a, options) => {
      files = launchFiles({ args: a, options });
      return recorded.spawnImpl(command, a, options);
    };
    const err = sink();
    let status = null;
    let error = null;
    try {
      status = await main(['run', agent, ...args], { program: 'blast', env, err, out: sink(), spawnImpl, seatRelayImpl: relay.impl, laneRelayImpl: async (o) => { laneCalls.push(o); return { base: 'http://127.0.0.1:5997', token: o.token, stateFile: o.stateFile, close: async () => {} }; }, seatLookupSleep: async () => {} });
    } catch (e) {
      error = e;
    }
    return { status, error, calls, text: err.text(), relay, laneCalls, seen: router.seen, files };
  } finally {
    cleanup(env);
    if (!given) await router.close();
  }
}

/** Every launch file an agent was pointed at (config, settings, extension), as one text. */
function launchFiles(call) {
  const text = [];
  const values = [...Object.values(call.options.env || {}), ...(call.args || [])].map(String);
  for (const v of values) {
    for (const part of v.split(/[\s=]+/)) {
      const file = part.replace(/^["']|["']$/g, '');
      try {
        if (path.isAbsolute(file) && fs.statSync(file).isFile()) text.push(fs.readFileSync(file, 'utf8'));
      } catch { /* not a file */ }
    }
  }
  return text.join('\n');
}

/** A router whose /blast/me drops the connection: no network for the lookup, everything else answered. */
async function droppingRouter() {
  const inner = await mockRouter({ blast: SEATED });
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url });
    if (req.url.endsWith('/blast/me')) {
      req.socket.destroy();
      return;
    }
    const up = http.request(new URL(req.url, inner.root), { method: req.method, headers: req.headers }, (got) => {
      res.writeHead(got.statusCode, got.headers);
      got.pipe(res);
    });
    req.pipe(up);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, seen, close: async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); await inner.close(); } };
}

test('fix 1: a seat lookup that fails starts nothing for Claude Code or Codex, also with the stored opt-in; --pay-as-you-go does', async () => {
  for (const agent of ['claude', 'codex']) {
    for (const blastStatus of [500, 502, 503]) {
      const r = await launch(agent, [], { blastStatus, setup: (env) => setSetting('pay_as_you_go_fallback', 'on', env) });
      assert.equal(r.calls.length, 0, `${agent} ${blastStatus}: nothing started`);
      assert.ok(r.error, `${agent} ${blastStatus}`);
      assert.notEqual(r.error.exitCode, 0, 'a failure, not a quiet end');
      assert.ok(!r.error.message.includes('\n'), 'one line');
      assert.match(r.error.message, new RegExp(`^Could not look up your Blast seat at HostYourAI \\(HTTP ${blastStatus}\\)\\. Nothing started.+ ${agent} --pay-as-you-go$`));
      assert.equal(r.relay.started.length, 0);
    }
    // No network for the lookup.
    const dropping = await droppingRouter();
    try {
      const r = await launch(agent, [], { router: dropping, setup: (env) => setSetting('pay_as_you_go_fallback', 'on', env) });
      assert.equal(r.calls.length, 0, `${agent} without an answer`);
      assert.match(r.error.message, /^Could not look up your Blast seat at HostYourAI \((?!HTTP)[^)]+\)\. Nothing started/);
    } finally {
      await dropping.close();
    }
    const paid = await launch(agent, ['--pay-as-you-go'], { blastStatus: 500 });
    assert.equal(paid.status, 0, `${agent}: pay as you go on purpose`);
    assert.equal(paid.calls.length, 1);
    assert.equal(paid.relay.started.length, 0, 'no seat, no seat relay');
    assert.ok(!paid.seen.some((s) => s.url.endsWith('/blast/me')), 'the seat is not even asked for');
  }
});

test('fix 2: Claude Code on a seat with a Claude login on the machine runs on the seat; its own login only with BLAST_OWN_LOGIN=1', async () => {
  const login = (env) => fs.writeFileSync(path.join(env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'someone@example.com' } }));
  const seat = await launch('claude', ['-p', 'hi'], { setup: login, version: '2.1.278' });
  assert.equal(seat.status, 0, seat.text);
  assert.equal(seat.laneCalls.length, 0, 'not on the own login');
  assert.equal(seat.relay.started.length, 1, 'through the seat relay');
  const env = seat.calls[0].options.env;
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:5998', 'every request to the relay, and through it to our router');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, RELAY.token, 'which outranks the login on the machine');
  assert.match(seat.text, /your own Claude login stays out of a seat session; BLAST_OWN_LOGIN=1 adds it\./);

  const both = await launch('claude', ['-p', 'hi'], { setup: (e) => { login(e); e.BLAST_OWN_LOGIN = '1'; }, version: '2.1.278' });
  assert.equal(both.status, 0, both.text);
  assert.equal(both.laneCalls.length, 1, 'both lanes on opt-in');
  assert.equal(both.relay.started.length, 0);
  assert.match(both.text, /BLAST_OWN_LOGIN=1/);
});

test('fix 3: on a seat every agent talks to the seat relay, which alone holds the router key and the seat\'s models', async () => {
  for (const agent of ['claude', 'codex', 'opencode', 'pi']) {
    const r = await launch(agent, agent === 'pi' ? ['-p', 'hi'] : []);
    assert.equal(r.status, 0, `${agent}: ${r.error && r.error.message}`);
    assert.equal(r.relay.started.length, 1, agent);
    const opts = r.relay.started[0];
    assert.equal(opts.key, FAKE_KEY, 'the relay has the key');
    assert.deepEqual(opts.seatModels, [FLASH], 'and the seat\'s models, nothing else');
    assert.ok(opts.headers['x-blast-session'], 'and the seat\'s session');
    assert.match(opts.hint, new RegExp(`blast run ${agent} --pay-as-you-go|hyai run ${agent} --pay-as-you-go`));
    const everything = JSON.stringify(r.calls[0]) + r.files;
    assert.ok(!everything.includes(FAKE_KEY), `${agent}: the router key is nowhere in the agent's launch`);
    assert.ok(everything.includes('127.0.0.1:5998'), `${agent}: the relay is its address`);
    assert.equal(r.relay.closed(), 1, 'closed when the agent is gone');
  }
  // Pay as you go on purpose: no relay, as before.
  const paid = await launch('codex', ['--pay-as-you-go']);
  assert.equal(paid.relay.started.length, 0);
});

test('fix 3: OpenCode on a seat pins its provider and models above a project config', async () => {
  const r = await launch('opencode');
  const inline = JSON.parse(r.calls[0].options.env.OPENCODE_CONFIG_CONTENT);
  assert.deepEqual(inline.enabled_providers, ['hostyourai']);
  assert.equal(inline.model, `hostyourai/${FLASH}`);
  assert.equal(inline.small_model, `hostyourai/${FLASH}`);
  assert.equal(inline.provider.hostyourai.options.baseURL, RELAY.base);
  // The person's own inline config keeps everything else.
  const own = await launch('opencode', [], { setup: (env) => { env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ theme: 'mine', enabled_providers: ['openai'] }); } });
  const merged = JSON.parse(own.calls[0].options.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(merged.theme, 'mine');
  assert.deepEqual(merged.enabled_providers, ['hostyourai']);
  // Pay as you go: OpenCode's own precedence, as before.
  const paid = await launch('opencode', ['--pay-as-you-go']);
  assert.equal(paid.calls[0].options.env.OPENCODE_CONFIG_CONTENT, undefined);
});

test('fix 3: arguments that send the agent to another provider stop a seat launch', async () => {
  assert.deepEqual(providerEscapes('codex', ['-c', 'model_provider="openai"']), ['-c model_provider="openai"']);
  assert.deepEqual(providerEscapes('codex', ['--config=model_providers.hostyourai.base_url="https://elsewhere.example/v1"']), ['--config=model_providers.hostyourai.base_url="https://elsewhere.example/v1"']);
  assert.deepEqual(providerEscapes('codex', ['--oss']), ['--oss']);
  assert.deepEqual(providerEscapes('codex', ['-c', 'model_reasoning_effort=high', '-m', FLASH]), []);
  assert.deepEqual(providerEscapes('pi', ['--provider', 'openai']), ['--provider openai']);
  assert.deepEqual(providerEscapes('pi', ['--provider', 'hostyourai']), []);
  assert.deepEqual(providerEscapes('opencode', ['-m', 'anthropic/claude-x']), ['-m anthropic/claude-x']);
  assert.deepEqual(providerEscapes('codex', ['--', '--oss']), [], 'after -- it is the prompt');

  for (const [agent, args] of [['codex', ['-c', 'model_provider=openai']], ['pi', ['--provider', 'openai', '-p', 'hi']], ['opencode', ['-m', 'anthropic/claude-x']]]) {
    const r = await launch(agent, args);
    assert.equal(r.calls.length, 0, agent);
    assert.match(r.error.message, /not your Blast seat, so nothing started/);
    assert.match(r.error.message, /--pay-as-you-go/);
  }
});

test('fix 3: a seat session lists and starts on the seat only: a saved model, a machine of their own or the opt-in no longer mix in', async () => {
  const rows = fixtureRows().filter((r) => r.id !== 'hyai/auto');
  const own = rows.find((r) => r.owned === true && r.own_key !== true);
  assert.ok(own, 'the fixtures have a machine of their own');
  const plan = { models: rows, main: { id: QWEN }, small: { id: QWEN }, router: null, autopilot: null };
  for (const settings of [{ model: QWEN }, { model: QWEN, pay_as_you_go_fallback: 'on' }, { model: own.id }, { small_model: QWEN, pay_as_you_go_fallback: 'on' }]) {
    const got = startOnSeat({ ...plan, main: { id: settings.model || FLASH }, small: { id: settings.small_model || settings.model || FLASH } }, [SEAT], settings);
    assert.ok(got.stop, JSON.stringify(settings));
    assert.match(got.stop, /on a seat every request runs on the seat's model/);
  }
  const seated = startOnSeat({ ...plan, main: { id: own.id } }, [SEAT], {});
  assert.equal(seated.plan.main.id, FLASH, 'a machine of their own picked for them gives way to the seat');
  const listed = listOnSeat(seated.plan, [SEAT]);
  assert.deepEqual(listed.plan.models.map((m) => m.id), [FLASH]);
  assert.equal(listed.plan.autopilot, null);

  const saved = await launch('codex', [], { setup: (env) => { setSetting('model', QWEN, env); setSetting('pay_as_you_go_fallback', 'on', env); } });
  assert.equal(saved.calls.length, 0);
  assert.match(saved.error.message, /saved model/);
});

test('fix 3: Hermes on a seat gets the seat relay as its own relay', async () => {
  const r = await launch('hermes', ['-q', 'hi', '--oneshot']);
  assert.equal(r.status, 0, r.error && r.error.message);
  assert.equal(r.relay.started.length, 1);
  const opts = r.relay.started[0];
  assert.deepEqual(opts.seatModels, [FLASH]);
  assert.equal(opts.key, FAKE_KEY);
  assert.ok(opts.agentKey, 'Hermes\'s own relay name');
  assert.ok(opts.port > 0, 'on its usual port, so sessions resume');
});

test('fix 3: T3 Code on a seat: its agents talk to the seat relay, and launch arguments that send Codex elsewhere stop it', async () => {
  const r = await launch('t3', ['--port', '4000'], { version: 't3 v0.1.7' });
  assert.equal(r.status, 0, r.error && r.error.message);
  assert.equal(r.relay.started.length, 1);
  const env = r.calls[0].options.env;
  assert.equal(env.HYAI_API_KEY, RELAY.token);
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:5998');
  assert.match(env.T3CODE_CODEX_LAUNCH_ARGS, /127\.0\.0\.1:5998/);
  assert.ok(!JSON.stringify(env).includes(FAKE_KEY));
  const escaped = await launch('t3', ['--port', '4000'], { version: 't3 v0.1.7', setup: (e) => { e.T3CODE_CODEX_LAUNCH_ARGS = '-c model_provider=openai'; } });
  assert.equal(escaped.calls.length, 0);
  assert.match(escaped.error.message, /T3CODE_CODEX_LAUNCH_ARGS.+not your Blast seat, so nothing started/);
  const offSeat = await launch('t3', ['--port', '4000'], { version: 't3 v0.1.7', setup: (e) => { e.T3CODE_CODEX_LAUNCH_ARGS = `-m ${QWEN}`; } });
  assert.equal(offSeat.calls.length, 0);
  assert.match(offSeat.error.message, /Qwen\/Qwen3\.8-27B is not on your Blast seat/);
});

// The second read of 18 Dec 2026 (findings on the money path and on the key).

test('second read: under blast a lookup that says Blast is not there (404, 405) stops too, also with the stored opt-in', async () => {
  for (const blastStatus of [404, 405]) {
    const r = await launch('claude', [], { blastStatus, setup: (env) => setSetting('pay_as_you_go_fallback', 'on', env) });
    assert.equal(r.calls.length, 0, String(blastStatus));
    assert.match(r.error.message, /Blast does not answer for this key here, so nothing started.+blast run claude --pay-as-you-go$/);
    assert.equal((await launch('claude', ['--pay-as-you-go'], { blastStatus })).status, 0, 'on purpose');
  }
});

test('second read: an agent that cannot carry the seat (agy) does not start on a seat with the stored opt-in either', async () => {
  const r = await launch('agy', [], { setup: (env) => setSetting('pay_as_you_go_fallback', 'on', env) });
  assert.equal(r.calls.length, 0);
  assert.match(r.error.message, /cannot carry your Blast seat/);
  assert.match(r.error.message, /blast run agy --pay-as-you-go/);
});

test('second read: the router key reaches no agent on a seat, under any name or inside another value', async () => {
  const login = (env) => fs.writeFileSync(path.join(env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'someone@example.com' } }));
  const cases = [['claude', []], ['codex', []], ['opencode', []], ['pi', ['-p', 'hi']], ['hermes', ['-q', 'hi', '--oneshot']], ['claude', [], { BLAST_OWN_LOGIN: '1' }]];
  for (const [agent, args, extra = {}] of cases) {
    const r = await launch(agent, args, {
      version: agent === 'claude' ? '2.1.278' : '1.2.3',
      setup: (env) => {
        Object.assign(env, { OPENAI_API_KEY: FAKE_KEY, ANTHROPIC_CUSTOM_HEADERS: `x-own: Bearer ${FAKE_KEY}`, ...extra });
        if (extra.BLAST_OWN_LOGIN) login(env);
      },
    });
    assert.equal(r.status, 0, `${agent}: ${r.error && r.error.message}`);
    const call = r.calls[0];
    assert.ok(!JSON.stringify([call.options.env, call.args]).includes(FAKE_KEY), `${agent}${extra.BLAST_OWN_LOGIN ? ' with its own login' : ''}: the key is in the launch`);
    assert.ok(!r.files.includes(FAKE_KEY), `${agent}: the key is in a launch file`);
  }
});

test('second read: the version and catalogue probes of an agent never get the router key', async () => {
  const { version } = await import('../src/adapters/opencode.js');
  const { bundledCatalogue } = await import('../src/adapters/codex.js');
  const env = tempEnv();
  const seen = path.join(env.HOME, 'probe-env.txt');
  const bin = path.join(env.HOME, 'agent');
  fs.writeFileSync(bin, `#!/bin/sh\nenv >> "${seen}"\necho '{"models":[]}'\necho 1.2.3 >&2\n`, { mode: 0o755 });
  const before = process.env.HYAI_API_KEY;
  try {
    process.env.HYAI_API_KEY = FAKE_KEY;
    version(bin);
    bundledCatalogue(bin);
    const text = fs.readFileSync(seen, 'utf8');
    assert.ok(text.includes('PATH='), 'the probes ran');
    assert.ok(!text.includes(FAKE_KEY));
  } finally {
    if (before === undefined) delete process.env.HYAI_API_KEY;
    else process.env.HYAI_API_KEY = before;
    cleanup(env);
  }
});

test('second read: Codex provider overrides in every form, and OpenCode on a server of its own, stop a seat launch', () => {
  // Codex: the attached short form, a whole table, a whole profile.
  for (const given of [['-cmodel_provider=openai'], ['-c', 'model_providers={ openai = { base_url = "https://elsewhere.example" } }'], ['--config', 'profiles.work={ model_provider = "openai" }'], ['-c', 'profiles={}'], ['-c=oss_provider=ollama'], ['-c', 'profiles.work.model_provider="openai"']]) {
    assert.equal(providerEscapes('codex', given).length, 1, given.join(' '));
  }
  assert.deepEqual(providerEscapes('codex', ['-cmodel_reasoning_effort=high', '-c', 'profiles.work.model_reasoning_effort="high"']), []);
  // OpenCode: a server it attaches to read its own config, never this seat's.
  for (const given of [['--server', 'http://127.0.0.1:4096'], ['--server=http://127.0.0.1:4096'], ['run', '--attach', 'http://127.0.0.1:4096', 'hi'], ['attach', 'http://127.0.0.1:4096']]) {
    assert.equal(providerEscapes('opencode', given).length, 1, given.join(' '));
  }
  assert.deepEqual(providerEscapes('opencode', ['run', 'attach the file']), [], 'a prompt is no subcommand');
  assert.deepEqual(providerEscapes('opencode', ['.', '--standalone']), []);
});

test('second read: T3 Code on a seat with a data directory of its own name: its Codex launch arguments are checked too, and Pi gets an empty agent directory', async () => {
  const named = (args) => (env) => {
    const home = path.join(env.HOME, 'my-t3');
    fs.mkdirSync(path.join(home, 'userdata'), { recursive: true });
    fs.writeFileSync(path.join(home, 'userdata', 'settings.json'), JSON.stringify({ providerInstances: { codex: { config: { launchArgs: args } } } }));
    env.T3CODE_HOME = home;
  };
  const escaped = await launch('t3', ['--port', '4000'], { version: 't3 v0.1.7', setup: named('-c model_provider=openai') });
  assert.equal(escaped.calls.length, 0);
  assert.match(escaped.error.message, /T3 Code's Codex launch arguments.+not your Blast seat, so nothing started/);

  // Pi inside T3 is off on a seat: an instance switched on before finds no providers of the
  // person's own either (their PI_CODING_AGENT_DIR is not used in this session).
  const r = await launch('t3', ['--port', '4000'], {
    version: 't3 v0.1.7',
    setup: (env) => {
      fakeBin(env, 'pi', '0.73.1');
      const theirs = path.join(env.HOME, 'their-pi');
      fs.mkdirSync(theirs, { recursive: true });
      fs.writeFileSync(path.join(theirs, 'models.json'), '{"providers":{"openai":{}}}');
      env.PI_CODING_AGENT_DIR = theirs;
    },
  });
  assert.equal(r.status, 0, r.error && r.error.message);
  const dir = r.calls[0].options.env.PI_CODING_AGENT_DIR;
  assert.ok(dir && !dir.endsWith('their-pi'), String(dir));
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
});
