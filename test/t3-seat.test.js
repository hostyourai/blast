import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import { login } from '../src/commands/login.js';
import { listProfiles } from '../src/profiles.js';
import { setSetting } from '../src/settings.js';
import { useFile } from '../src/blast-use.js';
import { SEAT_ICON, SEAT_INSTANCE, SEAT_NAME, appRunsCommands, mergeSeatProvider } from '../src/t3-seat.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// A Blast seat as a provider in the person's own T3 Code app (22 Dec 2026). The provider
// starts blast itself (`blast run opencode --seat-only acp`, the Agent Client Protocol on stdio), so
// the seat is looked up at every start and nothing in the app's settings can be paid with.

const TEAM_KEY = 'hyr-test-not-a-real-key-0000000000';
const FLASH = 'deepseek-ai/DeepSeek-V4.1-Flash';
const SEAT = { id: 8, plan: 'blast', status: 'active', models: [FLASH], allowance: null };
const RELAY = { base: 'http://127.0.0.1:5998/v1', token: 'blast-relay-test-token' };
const BLAST_JS = fileURLToPath(new URL('../bin/blast.js', import.meta.url));

function tty(answer) {
  const input = new EventEmitter();
  Object.assign(input, { isTTY: true, pause() {}, resume() {}, setEncoding() {} });
  input.on('newListener', (event) => {
    if (event === 'data') setImmediate(() => input.emit('data', `${answer}\n`));
  });
  return input;
}

async function signIn(env, baseUrl, key) {
  await login(['--router', baseUrl, '--key'], { env, out: sink(), ask: async () => key, interactive: false });
}

/** A machine signed in at HostYourAI (with `seats`), with OpenCode, T3 and the T3 Code app on it. */
async function machine({ seats = [SEAT], opencode = true, bundle = 'x acpRegistry y commandArgs z' } = {}) {
  const home = await mockRouter({ blast: { kind: 'payg', models: seats.flatMap((s) => s.models), seats } });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  await signIn(env, home.baseUrl, FAKE_KEY);
  env.PATH = path.join(env.HOME, 'bin');
  fakeBin(env, 't3', 't3 v0.1.17');
  if (opencode) fakeBin(env, 'opencode', '2.6.6');
  const app = path.join(env.HOME, 'Apps', 'T3 Code.app');
  fs.mkdirSync(path.join(app, 'Contents', 'Resources'), { recursive: true });
  if (bundle !== null) fs.writeFileSync(path.join(app, 'Contents', 'Resources', 'app.asar'), bundle);
  env.HYAI_T3_APP = app;
  const file = path.join(env.HOME, '.t3', 'userdata', 'settings.json');
  const run = async (argv, { program = 'blast', input, shell = {} } = {}) => {
    const err = sink();
    const opened = [];
    const { calls, spawnImpl } = recordSpawn(0);
    let status = null;
    let error = null;
    try {
      status = await main(argv, {
        program, env: { ...env, ...shell }, err, out: sink(), spawnImpl, interactive: false, linkImpl: () => {}, seatLookupSleep: async () => {}, input: input || new EventEmitter(),
        desktopImpl: async () => true,
        appRunImpl: async (command, args) => { opened.push([command, ...args]); return { status: 0, stdout: '' }; },
        seatRelayImpl: async () => ({ ...RELAY, port: 5998, preferred: true, close: async () => {} }),
      });
    } catch (e) {
      error = e;
    }
    return { status, error, err: err.text(), calls, opened };
  };
  const settings = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);
  return { env, home, app, file, run, settings, close: async () => { cleanup(env); await home.close(); } };
}

async function on(opts, body) {
  const m = await machine(opts);
  try {
    await body(m);
  } finally {
    await m.close();
  }
}

// --seat-only

test('--seat-only: on a seat the agent starts on it, and never sees the word', () => on({}, async (m) => {
  const got = await m.run(['run', 'opencode', '--seat-only', 'acp']);
  assert.equal(got.error, null);
  assert.deepEqual(got.calls[0].args, ['acp']);
  assert.match(got.err, /your Blast seat, prepaid/);
}));

test('--seat-only: without a seat nothing starts, also with the stored pay as you go opt-in, under both names', () => on({ seats: [] }, async (m) => {
  setSetting('pay_as_you_go_fallback', 'on', m.env);
  for (const program of ['blast', 'hyai']) {
    const got = await m.run(['run', 'opencode', '--seat-only', 'acp'], { program });
    assert.match(got.error?.message || '', /^This start is for a Blast seat only \(--seat-only\), and this sign-in has none, so nothing started\./, program);
    assert.equal(got.calls.length, 0, program);
  }
  // Without the word the opt-in counts, as before.
  assert.equal((await m.run(['run', 'opencode', 'acp'])).calls.length, 1);
}));

test('--seat-only: a choice in blast use for something else is left aside, and the seat runs', () => on({}, async (m) => {
  const name = listProfiles(m.env)[0].name;
  for (const choice of [{ kind: 'payg', label: 'Pay as you go', sign_in: name }, { kind: 'endpoint', label: 'Own endpoint', endpoint: 'http://127.0.0.1:9/v1' }]) {
    fs.writeFileSync(useFile(m.env), JSON.stringify(choice));
    const got = await m.run(['run', 'opencode', '--seat-only', 'acp']);
    assert.equal(got.error, null, choice.kind);
    assert.match(got.err, /your Blast seat, prepaid/, choice.kind);
    assert.doesNotMatch(got.err, /pay as you go at|own endpoint/i, choice.kind);
    assert.ok(fs.existsSync(useFile(m.env)), 'the choice itself stays');
  }
}));

test('--seat-only: on a team router the seat at HostYourAI runs under blast; hyai, which stays on the router, starts nothing', () => on({}, async (m) => {
  const team = await mockRouter({ prefix: '/v1', acceptKey: TEAM_KEY, me: { user: { id: 'u' }, teams: [], keys: [] } });
  try {
    await signIn(m.env, team.baseUrl, TEAM_KEY);
    const got = await m.run(['run', 'opencode', '--seat-only', 'acp']);
    assert.equal(got.error, null);
    assert.match(got.err, /your Blast seat, prepaid/);
    const hyai = await m.run(['run', 'opencode', '--seat-only', 'acp'], { program: 'hyai' });
    assert.match(hyai.error?.message || '', /^This start is for a Blast seat only/);
    assert.equal(hyai.calls.length, 0);
  } finally {
    await team.close();
  }
}));

test('--seat-only goes for T3 Code itself too', () => on({ seats: [] }, async (m) => {
  setSetting('pay_as_you_go_fallback', 'on', m.env);
  const got = await m.run(['run', 't3', '--seat-only']);
  assert.match(got.error?.message || '', /^This start is for a Blast seat only/);
  assert.equal(got.calls.length, 0);
}));

// The provider in the app

test('appRunsCommands: read from the app itself, also where the words cross two reads', () => on({}, async (m) => {
  assert.equal(appRunsCommands(m.app), true);
  const asar = path.join(m.app, 'Contents', 'Resources', 'app.asar');
  fs.writeFileSync(asar, 'an older T3 Code: acpRegistry only');
  assert.equal(appRunsCommands(m.app), false);
  fs.writeFileSync(asar, '1234acpRegistry56commandArgs78');
  for (let chunk = 1; chunk < 32; chunk += 1) assert.equal(appRunsCommands(m.app, { chunk }), true, `chunk ${chunk}`);
  fs.rmSync(asar);
  assert.equal(appRunsCommands(m.app), false);
}));

test('mergeSeatProvider: one provider that runs blast, next to everything else; what the person changed on it stays', () => {
  const before = { wordWrap: true, providerInstances: { codex: { driver: 'codex' } } };
  const first = mergeSeatProvider(before, ['/b/blast']);
  assert.deepEqual(first, { wordWrap: true, providerInstances: { codex: { driver: 'codex' }, [SEAT_INSTANCE]: { driver: 'acpRegistry', displayName: SEAT_NAME, accentColor: '#ff2e97', enabled: true, iconUrl: SEAT_ICON, config: { source: 'local', commandPath: '/b/blast', commandArgs: ['run', 'opencode', '--seat-only', 'acp'] } } } });
  assert.deepEqual(before.providerInstances, { codex: { driver: 'codex' } }, 'the given settings are not changed');
  const theirs = structuredClone(first);
  Object.assign(theirs.providerInstances[SEAT_INSTANCE], { displayName: 'My seat', enabled: false, accentColor: '#123456', environment: [{ name: 'A', value: '1', sensitive: false }] });
  theirs.providerInstances[SEAT_INSTANCE].config.customModels = ['m'];
  const again = mergeSeatProvider(theirs, ['/n/node', '/b/blast.js']).providerInstances[SEAT_INSTANCE];
  assert.deepEqual([again.displayName, again.enabled, again.accentColor, again.environment.length, again.config.customModels], ['My seat', false, '#123456', 1, ['m']]);
  delete theirs.providerInstances[SEAT_INSTANCE].accentColor;
  assert.equal(mergeSeatProvider(theirs, ['/b/blast']).providerInstances[SEAT_INSTANCE].accentColor, undefined, 'a colour taken off stays off');
  assert.deepEqual([again.config.commandPath, again.config.commandArgs], ['/n/node', ['/b/blast.js', 'run', 'opencode', '--seat-only', 'acp']]);
});

test('mergeSeatProvider: the Blast icon, put back when T3 Code dropped it; an icon of the person\'s own stays', () => {
  assert.match(SEAT_ICON, /^https:\/\/hostyourai\.com\/\S+\.png$/, 'T3 takes HTTPS only, and its phone apps get a PNG');
  const provider = (iconUrl) => ({ providerInstances: { [SEAT_INSTANCE]: { driver: 'acpRegistry', displayName: SEAT_NAME, ...(iconUrl === undefined ? {} : { iconUrl }), config: {} } } });
  const icon = (settings) => mergeSeatProvider(settings, ['/b/blast']).providerInstances[SEAT_INSTANCE].iconUrl;
  assert.equal(icon(provider()), SEAT_ICON);
  assert.equal(icon(provider('https://example.com/mine.png')), 'https://example.com/mine.png');
});

test('blast run t3 on a seat, with the app: asks once, adds one provider without a key, opens the app, starts no server', () => on({}, async (m) => {
  fs.mkdirSync(path.dirname(m.file), { recursive: true });
  fs.writeFileSync(m.file, JSON.stringify({ wordWrap: true }));
  // The stored opt-in is for an account without a seat: it adds no paid provider here.
  setSetting('pay_as_you_go_fallback', 'on', m.env);
  const got = await m.run(['run', 't3'], { input: tty('') });
  assert.deepEqual([got.error, got.status, got.calls.length], [null, 0, 0]);
  assert.match(got.err, /Add HostYourAI Blast to T3 Code\? \[Y\/n\]/);
  assert.deepEqual(got.opened, [['open', '-a', m.app]]);
  assert.doesNotMatch(got.err, /paid per token/);
  const s = m.settings();
  assert.equal(s.wordWrap, true);
  assert.deepEqual(Object.keys(s.providerInstances), [SEAT_INSTANCE], 'none of the providers that are paid per token');
  const raw = fs.readFileSync(m.file, 'utf8');
  assert.ok(!raw.includes(FAKE_KEY) && !raw.includes(RELAY.token), 'no key and no token');
  // The next time: no question, and no terminal needed.
  const again = await m.run(['run', 't3']);
  assert.deepEqual([again.status, again.calls.length], [0, 0]);
  assert.doesNotMatch(again.err, /\[Y\/n\]/);
}));

test('blast run t3 on a seat: providers that are paid per token stay in the app, and every run says that they are', () => on({}, async (m) => {
  fs.mkdirSync(path.dirname(m.file), { recursive: true });
  const paid = { hostyourai: { driver: 'claudeAgent', displayName: 'HostYourAI' }, 'hostyourai-pi': { driver: 'pi' }, 'hostyourai-codex': { driver: 'codex', enabled: false } };
  fs.writeFileSync(m.file, JSON.stringify({ providerInstances: paid }));
  for (const input of [tty('y'), undefined]) {
    const got = await m.run(['run', 't3'], { input });
    assert.match(got.err, /HostYourAI and HostYourAI \(Pi\) in T3 Code are not on your seat: they are paid per token, from your credits\. Switch them off in Settings, Providers/);
    const { [SEAT_INSTANCE]: _seat, ...rest } = m.settings().providerInstances;
    assert.deepEqual(rest, paid);
  }
}));

test('blast run t3 --pay-as-you-go with a seat: the providers that are paid per token, as asked, and not the seat\'s', () => on({}, async (m) => {
  const got = await m.run(['run', 't3', '--pay-as-you-go'], { input: tty('y') });
  assert.equal(got.error, null);
  assert.match(got.err, /Add HostYourAI to T3 Code\? \[Y\/n\]/);
  assert.deepEqual(Object.keys(m.settings().providerInstances), ['hostyourai', 'hostyourai-codex']);
}));

test('blast run t3 on a seat: the provider starts the installer\'s blast when there is one', () => on({}, async (m) => {
  const launcher = path.join(m.env.HOME, '.blast', 'bin', 'blast');
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.writeFileSync(launcher, '#!/bin/sh\n', { mode: 0o755 });
  await m.run(['run', 't3'], { input: tty('y'), shell: { BLAST_HOME: path.join(m.env.HOME, '.blast') } });
  assert.equal(m.settings().providerInstances[SEAT_INSTANCE].config.commandPath, launcher);
}));

for (const [name, opts, call, line] of [
  ['a no', {}, { input: tty('n') }, /not added/],
  ['no terminal to ask in', {}, {}, /run blast run t3 in a terminal/i],
  ['a T3 Code that cannot run a command as a provider', { bundle: 'acpRegistry' }, { input: tty('y') }, /update T3 Code/i],
  ['no OpenCode', { opencode: false }, { input: tty('y') }, /OpenCode is not installed/],
  ['a key that only this shell has', {}, { input: tty('y'), shell: { HYAI_API_KEY: FAKE_KEY } }, /HYAI_API_KEY in this shell/],
]) {
  test(`blast run t3 on a seat: ${name} leaves the app's settings alone, says why, and runs the separate environment`, () => on(opts, async (m) => {
    const shell = call.shell ? { ...call.shell, HYAI_BASE_URL: m.home.baseUrl } : {};
    const got = await m.run(['run', 't3'], { ...call, shell });
    assert.equal(got.error, null);
    assert.equal(m.settings(), null);
    assert.equal(got.calls.length, 1, 'the T3 server of this session');
    assert.match(got.err, line);
    assert.match(got.err, /as a separate environment/);
  }));
}

test('blast run t3 on a seat: settings that cannot be read are never overwritten', () => on({}, async (m) => {
  fs.mkdirSync(path.dirname(m.file), { recursive: true });
  for (const broken of ['{ not json', '[]', '{"providerInstances":[]}']) {
    fs.writeFileSync(m.file, broken);
    const got = await m.run(['run', 't3'], { input: tty('y') });
    assert.equal(fs.readFileSync(m.file, 'utf8'), broken);
    assert.equal(got.calls.length, 1);
    assert.match(got.err, /could not read/);
  }
}));

// T3 reads the protocol from standard output: one line of ours there breaks the session.
test('the command the provider runs: standard output carries the agent\'s own bytes and nothing else', () => on({}, async (m) => {
  fs.writeFileSync(path.join(m.env.HOME, 'bin', 'opencode'), '#!/bin/sh\n[ "$1" = acp ] || { echo 2.6.6; exit 0; }\nread -r line\necho "{\\"got\\":$line}"\n', { mode: 0o755 });
  const child = spawn(process.execPath, [BLAST_JS, 'run', 'opencode', '--seat-only', 'acp'], { env: { ...m.env, PATH: `${m.env.PATH}:/usr/bin:/bin` }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.stdin.end('{"id":1}\n');
  const status = await new Promise((r) => child.on('close', r));
  assert.equal(status, 0, err);
  assert.equal(out, '{"got":{"id":1}}\n');
  assert.match(err, /Blast seat/);
}));
