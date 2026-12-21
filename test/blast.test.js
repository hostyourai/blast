import test from 'node:test';
import assert from 'node:assert/strict';
import * as claude from '../src/adapters/claude.js';
import * as codex from '../src/adapters/codex.js';
import * as opencode from '../src/adapters/opencode.js';
import * as pi from '../src/adapters/pi.js';
import * as hermes from '../src/adapters/hermes.js';
import { SESSION_ENV, SESSION_HEADER, endSession, fetchSeats, listOnSeat, seatNotes, seatsOf, sessionFor, startOnSeat, takePayAsYouGo, withSeatModels, withoutSeatOnly } from '../src/blast.js';
import { chooseForSession } from '../src/session.js';
import { correlationHeaders, correlationMap, telemetryConfig } from '../src/telemetry.js';
import { COMMAND_NAMES, main } from '../src/cli.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renameText, renamed } from '../src/program-name.js';
import { ON_SEAT, agentModels, autopilotRow } from '../src/models.js';
import { fixtureRows, sink } from './helpers.js';

// One key for everything (14 Dec 2026): the HostYourAI key of an account that has a
// Blast seat runs a coding session on that seat. A session is a launch: every model request of
// the launch names it in a header, in every harness, and the seat is given back at the end.
// Whether people type hyai run or blast run, it works the same: blast is hyai's
// second name, not a second program.

const BASE = 'https://hostyourai.com/api/v1';
const KEY = 'hyai-rt-not-a-real-key';
const FLASH = 'deepseek-ai/DeepSeek-V4.1-Flash-1214';

function seat(over = {}) {
  return { id: 8, tier: { id: 'dsflash', name: 'DeepSeek Flash' }, status: 'active', models: [FLASH], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: { used_tokens: 62_400_000, limit_tokens: 100_000_000, exhausted: false }, ...over };
}

function cfg({ settings = {}, session = null } = {}) {
  return { ...telemetryConfig({ settings, env: {}, baseUrl: BASE, launchId: 'launch-1' }), session };
}

test('the seats of a key: an ordinary key lists its account\'s seats, a seat key is its one seat, any other answer is none', () => {
  assert.deepEqual(seatsOf({ kind: 'payg', models: [FLASH], seats: [seat(), seat({ id: 12 })] }).map((s) => s.id), [8, 12]);
  assert.deepEqual(seatsOf({ kind: 'seat', tier: { id: 'kimi', name: 'Kimi' }, models: ['moonshotai/Kimi-K3'], allowance: null }).map((s) => s.tier.name), ['Kimi']);
  assert.deepEqual(seatsOf({ kind: 'seat', active: false, tier: { id: 'kimi', name: 'Kimi' }, models: ['moonshotai/Kimi-K3'] }), [], 'a seat that ended or is unpaid is no seat');
  assert.deepEqual(seatsOf({ kind: 'payg' }), []);
  assert.deepEqual(seatsOf(null), []);
  assert.deepEqual(seatsOf({ kind: 'payg', seats: 'nope' }), []);
});

test('only a launch on HostYourAI with a seat names its session; a team router and a key without seats get nothing', () => {
  assert.equal(sessionFor({ baseUrl: BASE, launchId: 'launch-1', seats: [seat()] }), 'launch-1');
  assert.equal(sessionFor({ baseUrl: BASE, launchId: 'launch-1', seats: [] }), null);
  assert.equal(sessionFor({ baseUrl: 'https://acme.route.hostyourai.com/v1', launchId: 'launch-1', seats: [seat()] }), null);
  assert.equal(sessionFor({ baseUrl: BASE, launchId: null, seats: [seat()] }), null);
});

test('what the person is told at the start: which models run on a seat, what is left, and that the rest is pay as you go', () => {
  const one = seatNotes([seat()], { timeZone: 'UTC' });
  assert.deepEqual(one, ['Blast: seat (DeepSeek Flash): deepseek-ai/DeepSeek-V4.1-Flash-1214 runs on a seat in this session, prepaid (62.4M of 100M tokens). Any other model is pay as you go from your credits.']);
  // The router's own sentence wins over the figures, and nothing here adds seats up: with several, each has its own allowance.
  assert.match(seatNotes([seat({ allowance: { display: '38% used this week', used_tokens: 1, limit_tokens: 2 } })])[0], /prepaid \(38% used this week\)/);
  const notes = seatNotes([seat(), seat({ id: 12, tier: { id: 'kimi', name: 'Kimi' }, models: ['moonshotai/Kimi-K3'] })], { timeZone: 'UTC' });
  assert.deepEqual(notes, ['Blast: 2 seats (DeepSeek Flash, Kimi): deepseek-ai/DeepSeek-V4.1-Flash-1214, moonshotai/Kimi-K3 run on a seat in this session, prepaid. Any other model is pay as you go from your credits.']);

  // Blast is unlimited (17 Dec 2026): an allowance that is used up gets no slow lane text; the
  // router's figures still show, and a busy box is the busy line (busy-line.test.js).
  const slow = seatNotes([seat({ allowance: { used_tokens: 100_000_000, limit_tokens: 100_000_000, exhausted: true, resets_at: '2026-12-21T14:00:00Z' } })], { timeZone: 'UTC' });
  assert.match(slow[0], /^Blast: seat \(DeepSeek Flash\)/);
  assert.doesNotMatch(slow[0], /slow lane|pause/);
  assert.deepEqual(seatNotes([]), []);
  assert.ok(!/undefined|NaN|null/.test(seatNotes([seat({ allowance: null, tier: 'dsflash' })]).join(' ')));
});

// A seat is paid for already: a session starts on it. Since 18 Dec 2026 strictly: on a seat every
// request runs on the seat's model, so a saved model outside it stops the launch, also with the
// stored opt-in, and a machine of their own is no part of the session.
test('a session starts on the seat\'s model, unless the person set a model or runs a machine of their own', () => {
  const shared = fixtureRows().filter((r) => !r.id.startsWith('acme/'));
  const FIXTURE_FLASH = 'deepseek-ai/DeepSeek-V4.1-Flash';
  const mine = [seat({ models: [FIXTURE_FLASH] })];

  const before = chooseForSession(shared, {});
  const started = startOnSeat(before, mine, {});
  assert.deepEqual(started.plan.main, { id: FIXTURE_FLASH, reason: 'your Blast seat, prepaid' });
  assert.deepEqual(started.plan.small, started.plan.main, 'titles and summaries stay on the seat too, so a seat needs no credits');
  assert.equal(started.note, null);
  assert.equal(started.plan.models, before.models, 'the list itself is the router\'s');

  // Their own setting outside the seat stops the launch, for the main and for the small model,
  // with or without the stored opt-in.
  for (const extra of [{}, { pay_as_you_go_fallback: 'on' }]) {
    const set = { model: 'mistral-small-3.2-24b-instruct-2506', ...extra };
    assert.match(startOnSeat(chooseForSession(shared, set), mine, set).stop, /^Your saved model \(mistral-small-3\.2-24b-instruct-2506\) is not on your Blast seat \(deepseek-ai\/DeepSeek-V4\.1-Flash\), so nothing started: on a seat every request runs on the seat's model\. On the seat: hyai config unset model\.$/);
    const smallSet = { small_model: 'mistral-small-3.2-24b-instruct-2506', ...extra };
    assert.match(startOnSeat(chooseForSession(shared, smallSet), mine, smallSet).stop, /^Your saved small model .+ On the seat: hyai config unset small_model\.$/);
  }
  // Their setting is the seat's model: it says so, and the small model follows it onto the seat.
  const same = { model: FIXTURE_FLASH };
  const onIt = startOnSeat(chooseForSession(shared, same), mine, same).plan;
  assert.deepEqual([onIt.main, onIt.small.id], [{ id: FIXTURE_FLASH, reason: 'your setting, on your Blast seat, prepaid' }, FIXTURE_FLASH]);
  // The seat's model is not the list's first choice: the seat still comes first.
  const second = [seat({ models: ['mistral-small-3.2-24b-instruct-2506'] })];
  assert.equal(startOnSeat(before, second, {}).plan.main.id, 'mistral-small-3.2-24b-instruct-2506');
  assert.notEqual(before.main.id, 'mistral-small-3.2-24b-instruct-2506');
  // A setting that is not usable right now is no choice: the seat comes before the shared list.
  const cold = { model: 'moonshotai/Kimi-K3' };
  assert.equal(startOnSeat(chooseForSession(shared, cold), mine, cold).plan.main.id, FIXTURE_FLASH);

  // A machine of their own is no part of a seat session: the main and the small model are the seat's.
  const owned = chooseForSession(fixtureRows(), {});
  assert.ok(owned.main.id.startsWith('acme/'), 'without the seat their machine comes first');
  const onOwn = startOnSeat(owned, mine, {}).plan;
  assert.deepEqual([onOwn.main.id, onOwn.small.id], [FIXTURE_FLASH, FIXTURE_FLASH]);

  // The seat's model is not on this key's list right now: the launch stops (17 Dec 2026), with or
  // without the stored opt-in; --pay-as-you-go is the way on without the seat.
  for (const settings of [{}, { pay_as_you_go_fallback: 'on' }]) {
    const stopped = startOnSeat(before, [seat({ models: ['moonshotai/Kimi-K3'] })], settings);
    assert.equal(stopped.plan, before);
    assert.equal(stopped.retry, true);
    assert.match(stopped.stop, /^Your Blast seat's model \(moonshotai\/Kimi-K3\) is not on this key's model list right now, so nothing started/);
  }

  // A key that follows its team's route starts on the route; no seat, no change.
  const routed = { ...before, router: { name: 'Engineering' } };
  assert.equal(startOnSeat(routed, mine, {}).plan, routed);
  assert.deepEqual(startOnSeat(before, [], {}), { plan: before, note: null });
});

// The seat's model runs on the seat's own cluster, which the shared list says nothing about: on a
// test platform (14 Dec 2026) a key with a seat listed nothing usable per token and could not
// start.
// What the router says the seat covers is usable in a session; it never starts a machine for it.
test('the models of a seat are usable in a session, whatever the shared list says about them', () => {
  const rows = fixtureRows();
  // In the fixture Kimi K3 only runs dedicated: no token rate, so never a pick for a per token key.
  const cold = rows.find((r) => r.id === 'moonshotai/Kimi-K3');
  assert.ok(!agentModels(rows).some((m) => m.id === cold.id), 'not usable per token');

  const marked = withSeatModels(rows, [seat({ models: [cold.id] }), seat({ id: 12, models: ['deepseek-ai/DeepSeek-V4.1-Flash-1214'] })]);
  const usable = agentModels(marked);
  const kimi = usable.find((m) => m.id === cold.id);
  assert.equal(kimi[ON_SEAT], true);
  assert.equal(kimi.context_length, cold.context_length, 'the facts are the router\'s row');
  // Not on the list at all: the id the router named for the seat, nothing invented about it.
  assert.deepEqual(usable.find((m) => m.id === 'deepseek-ai/DeepSeek-V4.1-Flash-1214'), { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1214', supports_tools: true, [ON_SEAT]: true });
  assert.equal(rows.find((r) => r.id === cold.id)[ON_SEAT], undefined, 'the rows given are left as they were');

  // Where no session can be named (a settings file that outlives the launch), only what is usable
  // per token is offered: a model that only the seat made usable would be asked of the shared
  // pool there, which may have to start a machine for it.
  assert.deepEqual(withoutSeatOnly(usable).map((m) => m.id), agentModels(rows).map((m) => m.id));

  assert.equal(withSeatModels(rows, []), rows);
  assert.equal(withSeatModels(rows, null), rows);
  // A seat's model that cannot call tools is still no agent model.
  assert.ok(!agentModels(withSeatModels([{ ...cold, supports_tools: false }], [seat({ models: [cold.id] })])).length);
});

test('asking for the seats is one read that never stops a launch', async () => {
  const calls = [];
  const ok = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ kind: 'payg', models: [FLASH], seats: [seat()] }) };
  };
  const seats = await fetchSeats(BASE, KEY, { fetchImpl: ok });
  assert.deepEqual(seats.map((s) => s.id), [8]);
  assert.equal(calls[0].url, `${BASE}/blast/me`);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(calls[0].init.headers[SESSION_HEADER], undefined, 'a read names no session');

  assert.deepEqual(await fetchSeats(BASE, KEY, { fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }) }), [], 'Blast is not on here');
  assert.deepEqual(await fetchSeats(BASE, KEY, { fetchImpl: async () => { throw new Error('offline'); } }), []);
  assert.deepEqual(await fetchSeats(BASE, KEY, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error('not json'); } }) }), []);
  assert.deepEqual(await fetchSeats('https://acme.route.hostyourai.com/v1', 'hyr-x', { fetchImpl: ok }), [], 'a team router is never asked');
  assert.equal(calls.length, 1);
});

test('the end of the launch gives the seat back, by the session\'s name, and never throws', async () => {
  const calls = [];
  await endSession(BASE, KEY, 'launch-1', { fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; } });
  assert.equal(calls[0].url, `${BASE}/blast/runs/end`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers[SESSION_HEADER], 'launch-1');
  await endSession(BASE, KEY, 'launch-1', { fetchImpl: async () => { throw new Error('offline'); } });
  // Without a session there is no seat to give back: nothing is sent at all.
  let asked = 0;
  await endSession(BASE, KEY, null, { fetchImpl: async () => { asked += 1; return { ok: true, status: 200 }; } });
  await endSession(BASE, KEY, '', { fetchImpl: async () => { asked += 1; return { ok: true, status: 200 }; } });
  assert.equal(asked, 0);
});

test('the session rides on every model request, with telemetry on or off, and nothing changes without one', () => {
  assert.equal(correlationHeaders(cfg({ session: 'launch-1' })), 'x-blast-session: launch-1\nx-hyai-launch: launch-1');
  assert.equal(correlationHeaders(cfg({ settings: { telemetry: 'off' }, session: 'launch-1' })), 'x-blast-session: launch-1', 'a seat needs its session, also with telemetry off');
  assert.equal(correlationHeaders(cfg()), 'x-hyai-launch: launch-1');
  assert.equal(correlationHeaders(cfg({ settings: { telemetry: 'off' } })), null);
  assert.deepEqual(correlationMap(cfg({ settings: { telemetry: 'off' }, session: 'a\nb' })), { 'x-blast-session': 'a b' }, 'a newline cannot forge a header');
});

test('every harness sends it: Claude Code, Codex, OpenCode, Pi and Hermes each in their own way', async () => {
  const telemetry = cfg({ settings: { telemetry: 'off' }, session: 'launch-1' });
  const rows = fixtureRows();

  const c = claude.prepareLaunch({ bin: '/bin/claude', config: { baseUrl: BASE, model: 'm', smallModel: 's', picker: [] }, key: KEY, env: {}, telemetry });
  assert.equal(c.env.ANTHROPIC_CUSTOM_HEADERS, 'x-blast-session: launch-1');

  const k = codex.prepareLaunch({ bin: '/bin/codex', config: { baseUrl: BASE, model: 'm', models: [] }, key: KEY, env: {}, telemetry, readBundled: () => null });
  const at = k.args.indexOf('model_providers.hostyourai.http_headers.x-blast-session="launch-1"');
  assert.ok(at > 0 && k.args[at - 1] === '-c', k.args.join(' '));

  const o = opencode.buildConfig({ baseUrl: BASE, models: agentModels(rows), autopilot: autopilotRow(rows), model: 'deepseek-ai/DeepSeek-V4.1-Flash', smallModel: 'mistral-small-3.2-24b-instruct-2506', telemetry });
  // By reference: the config file is shared by every OpenCode launch of this user, the name is this launch's.
  assert.deepEqual(o.provider.hostyourai.options.headers, { [SESSION_HEADER]: `{env:${SESSION_ENV}}` });
  assert.equal(opencode.sessionEnv(telemetry)[SESSION_ENV], 'launch-1');

  // Pi: the extension hyai writes for this one launch carries it, through the launch itself.
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-pi-'));
  try {
    const pConfig = pi.buildConfig({ baseUrl: BASE, models: agentModels(rows), autopilot: autopilotRow(rows), model: 'deepseek-ai/DeepSeek-V4.1-Flash' });
    const p = pi.prepareLaunch({ bin: '/bin/pi', config: pConfig, key: KEY, args: [], env: { HOME: cache }, cacheDir: cache, telemetry });
    const extension = fs.readFileSync(p.args[p.args.indexOf('-e') + 1], 'utf8');
    assert.match(extension, /"x-blast-session": "launch-1"/);
    const quiet = pi.prepareLaunch({ bin: '/bin/pi', config: pConfig, key: KEY, args: [], env: { HOME: cache }, cacheDir: cache, telemetry: cfg({ settings: { telemetry: 'off' } }) });
    assert.doesNotMatch(fs.readFileSync(quiet.args[quiet.args.indexOf('-e') + 1], 'utf8'), /x-blast-session/);
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }

  // Hermes's model requests come from its gateway: the relay in between adds the header.
  let relay = null;
  await hermes.startSession({ bin: '/nowhere/hermes', config: { baseUrl: BASE, model: 'm' }, key: KEY, args: [], env: {}, telemetry, relayImpl: async (o) => { relay = o; return { base: 'x' }; } });
  assert.equal(relay.headers['x-blast-session'], 'launch-1');

  // An outer session's name in the shell is not this launch's: Claude Code inside Claude Code keeps one line, its own.
  const nested = claude.prepareLaunch({ bin: '/bin/claude', config: { baseUrl: BASE, model: 'm', smallModel: 's', picker: [] }, key: KEY, env: { ANTHROPIC_CUSTOM_HEADERS: 'x-blast-session: outer\nx-hyai-launch: outer\nX-Blast-Project: mine\nx-mine: kept' }, telemetry });
  assert.equal(nested.env.ANTHROPIC_CUSTOM_HEADERS, 'X-Blast-Project: mine\nx-mine: kept\nx-blast-session: launch-1', 'only the lines hyai sets itself are an outer session\'s');
  // Every x-hyai- line is hyai's, as before the seat: also one with a name hyai does not set today.
  const dotted = claude.prepareLaunch({ bin: '/bin/claude', config: { baseUrl: BASE, model: 'm', smallModel: 's', picker: [] }, key: KEY, env: { ANTHROPIC_CUSTOM_HEADERS: 'x-hyai-launch.token: outer\nX-HYAI-Seat : outer\nx-blast-sessions: mine' }, telemetry });
  assert.equal(dotted.env.ANTHROPIC_CUSTOM_HEADERS, 'x-blast-sessions: mine\nx-blast-session: launch-1');
  const nestedNone = claude.prepareLaunch({ bin: '/bin/claude', config: { baseUrl: BASE, model: 'm', smallModel: 's', picker: [] }, key: KEY, env: { ANTHROPIC_CUSTOM_HEADERS: 'x-blast-session: outer' }, telemetry: cfg({ settings: { telemetry: 'off' } }) });
  assert.equal(nestedNone.env.ANTHROPIC_CUSTOM_HEADERS, undefined);

  // Without a session not one of them changes.
  const none = cfg({ settings: { telemetry: 'off' } });
  assert.equal(claude.prepareLaunch({ bin: '/bin/claude', config: { baseUrl: BASE, model: 'm', smallModel: 's', picker: [] }, key: KEY, env: {}, telemetry: none }).env.ANTHROPIC_CUSTOM_HEADERS, undefined);
  assert.ok(!codex.prepareLaunch({ bin: '/bin/codex', config: { baseUrl: BASE, model: 'm', models: [] }, key: KEY, env: {}, telemetry: none, readBundled: () => null }).args.some((a) => a.includes('x-blast-session')));
  assert.equal(opencode.buildConfig({ baseUrl: BASE, models: agentModels(rows), autopilot: autopilotRow(rows), model: 'deepseek-ai/DeepSeek-V4.1-Flash', smallModel: 'mistral-small-3.2-24b-instruct-2506', telemetry: none }).provider.hostyourai.options.headers, undefined);
  assert.deepEqual(opencode.sessionEnv(none), {});
});

test('blast is the same program under its second name: what it prints says blast where it said hyai', async () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(pkg.bin, { hyai: 'bin/hyai.js', blast: 'bin/blast.js' });
  for (const [name, file] of Object.entries(pkg.bin)) {
    assert.match(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), new RegExp(`import \\{ start \\} from '\\.\\./src/entry\\.js';\\s+start\\('${name}'\\);`), `${file} starts the one program as ${name}`);
  }
  const as = (text) => renameText(text, 'blast', COMMAND_NAMES);
  // Only the command a person types is renamed: a model id, a key, a folder, a header and a variable are the same under both names.
  const same = 'hyai/auto hyai-rt-abc ~/.hyai/bin x-hyai-key HYAI_API_KEY hyai-code/0.28.1 https://hostyourai.com/cli/hyai-code-latest.tgz';
  assert.equal(as(same), same);
  assert.equal(as('Off: hyai config set telemetry off (`hyai doctor`), or: hyai -c'), 'Off: blast config set telemetry off (`blast doctor`), or: blast -c');
  assert.equal(renameText('hyai login', 'someone-else', COMMAND_NAMES), 'hyai login', 'only its own two names');
  // A stored value is never the command: a team, a profile or a key that is called hyai keeps its name.
  for (const value of [
    'hyai\n',
    'org = hyai\n    The organisation your sessions are counted under.\n',
    'profile = hyai\n\nSigned in on this machine:\n* 1. hyai\n  2. hyai-acme\n',
    'Signed in as jan in hyai at https://acme.route.hostyourai.com/v1: key "hyai" stored in your keychain.\n',
    'team    = hyai\nroute   = hyai (3 models)\n',
  ]) assert.equal(as(value), value);
  assert.equal(
    as('run: hyai run hermes --profile hyai --resume latest   (a plain "hermes --resume" starts without the router)'),
    'run: blast run hermes --profile hyai --resume latest   (a plain "hermes --resume" starts without the router)',
  );
  // Every command of the program is known to the rule; a longer word is not the command.
  // `code` is the session itself, and under blast that is the one word (see the test on start hints).
  for (const command of COMMAND_NAMES) assert.equal(as(`Try: hyai ${command}.`), command === 'code' ? 'Try: blast.' : `Try: blast ${command}.`, command);
  assert.equal(as('hyai config-file and hyai runs'), 'hyai config-file and hyai runs');
  // The help page: its title, the bare command, and the columns stay in line. The program in a
  // sentence keeps its first name: blast is hyai's second name, so that is true under both.
  assert.equal(
    as('hyai 0.28.1, by HostYourAI\n  hyai setup            first run\n  hyai                  start the agent\n  hyai -c               continue\n  hyai run claude --resume <id>   come back; hyai prints this line\n  hyai --version\n'),
    'blast 0.28.1, by HostYourAI\n  blast setup           first run\n  blast                 start the agent\n  blast -c              continue\n  blast run claude --resume <id>  come back; hyai prints this line\n  blast --version\n',
  );
  assert.equal(as('install the newest hyai (--check: only look)'), 'install the newest hyai (--check: only look)');
  // Output for a script is data: `blast models --json` gives what `hyai models --json` gives.
  const json = '[\n  { "id": "hyai/auto", "hint": "run hyai login" }\n]\n';
  assert.equal(as(json), json);

  const out = sink();
  const stream = renamed({ write: (t) => out.write(t), isTTY: true, columns: 80 }, 'blast', COMMAND_NAMES);
  stream.write('hyai code: Claude Code on model x. Run "hyai login", or set HYAI_API_KEY.\nUsage: hyai run <agent>\n');
  assert.equal(out.text(), 'blast code: Claude Code on model x. Run "blast login", or set HYAI_API_KEY.\nUsage: blast run <agent>\n');
  assert.equal(stream.isTTY, true);
  assert.equal(stream.columns, 80);
  assert.equal(renamed(process.stderr, 'hyai', COMMAND_NAMES), process.stderr, 'under its first name nothing is wrapped');

  const help = sink();
  await main(['help'], { program: 'blast', out: help, err: help });
  assert.match(help.text(), /^blast \d+\.\d+\.\d+, by HostYourAI$/m);
  // The second column starts where it starts under the first name.
  const plain = sink();
  await main(['help'], { out: plain, err: plain });
  for (const what of ['the same in Claude Code', 'start the coding agent in this folder', 'check the setup']) {
    const at = (text) => text.split('\n').find((l) => l.endsWith(what)).indexOf(what);
    assert.equal(at(help.text()), at(plain.text()), what);
  }
  assert.match(help.text(), /^ {2}blast run claude +the same in Claude Code$/m);
  assert.ok(!new RegExp(`(^|[\\s"\`(])hyai (${COMMAND_NAMES.join('|')})\\b`, 'm').test(help.text()) && !/^ {2}hyai\b/m.test(help.text()), help.text());
  await assert.rejects(main(['nope'], { program: 'blast' }), /Run "blast help"/);
});

test('only the router\'s answer about the seat makes a model a seat model: a row of the list cannot mark itself', () => {
  // A dedicated only row that says "seat" about itself is a row like any other: never usable per token.
  const forged = { id: 'acme/cold-one', available: true, seat: true, dedicated_only: true, supports_tools: true };
  assert.deepEqual(agentModels([forged]), []);
  assert.ok(!agentModels(withSeatModels([forged], [seat()])).some((m) => m.id === forged.id), 'another model\'s seat does not cover it');
  assert.ok(agentModels(withSeatModels([forged], [seat({ models: [forged.id] })])).some((m) => m.id === forged.id), 'its own seat does');
  // Nothing that came over the wire can carry the mark.
  assert.equal(JSON.parse(JSON.stringify(withSeatModels([forged], [seat({ models: [forged.id] })])))[0][ON_SEAT], undefined);
});

test('a model on the person\'s own provider key is offered, never chosen over the seat', () => {
  const mine = [seat({ models: ['acme/seat-model'] })];
  // Their own Claude key first on the list, nothing from the preference list: the first usable row would win.
  const byok = { id: 'anthropic/claude-own', available: true, supports_tools: true, owned: true, own_key: true };
  const plan = chooseForSession(withSeatModels([byok], mine), {});
  assert.equal(plan.main.id, byok.id, 'the first usable one, as without a seat');
  const started = startOnSeat(plan, mine, {});
  assert.deepEqual(started.plan.main, { id: 'acme/seat-model', reason: 'your Blast seat, prepaid' });
  assert.equal(started.plan.small.id, 'acme/seat-model');
  // Asked for by name on a seat it stops the launch (18 Dec 2026): on a seat every request runs on the seat's model.
  const asked = chooseForSession(withSeatModels([byok], mine), { model: byok.id });
  assert.match(startOnSeat(asked, mine, { model: byok.id }).stop, /^Your saved model \(anthropic\/claude-own\) is not on your Blast seat \(acme\/seat-model\), so nothing started/);
  // A machine of their own (no provider key) is no part of a seat session either.
  const machine = { ...byok, id: 'acme/on-my-box', own_key: false };
  const boxed = chooseForSession(withSeatModels([machine], mine), {});
  assert.equal(startOnSeat(boxed, mine, {}).plan.main.id, 'acme/seat-model');
});

// A seat does not make a model warm on the shared pool. What a row says about itself stays the
// router's, so the question "usable without the seat?" gets the true answer (14 Dec 2026: a cold
// priced model on a seat reached Pi inside T3, which names no session).
test('a seat does not make a cold model warm: usable in the session, never where no session is named', () => {
  const rows = fixtureRows();
  const glm = rows.find((r) => r.id === 'zai-org/GLM-5.3');
  assert.equal(glm.available, false, 'priced per token and not warm');
  const warm = 'deepseek-ai/DeepSeek-V4.1-Flash';
  const marked = withSeatModels(rows, [seat({ models: [glm.id] }), seat({ id: 9, models: [warm] }), seat({ id: 10, models: [FLASH] })]);
  assert.equal(marked.find((r) => r.id === glm.id).available, false, 'the facts of a row stay the router\'s');
  const usable = agentModels(marked);
  assert.ok(usable.some((m) => m.id === glm.id), 'the seat\'s cluster serves it in a session');
  const perToken = withoutSeatOnly(usable).map((m) => m.id);
  assert.ok(!perToken.includes(glm.id), 'asked per token it could start a machine');
  assert.ok(!perToken.includes(FLASH), 'not on the list at all');
  assert.ok(perToken.includes(warm), 'warm and priced: usable either way');
  assert.deepEqual(perToken, agentModels(rows).map((m) => m.id));
});

// What a session on a seat lists (15 Dec 2026): with the key of a seat you only need to see that
// model, because that is what the subscription covers, and on shared you see everything. A
// person on a seat with the whole router in the picker picks a model that is paid per token
// without noticing, or one they have no credits for.
test('a session on a seat lists the seat\'s model only; without a seat the list is the router\'s', () => {
  const shared = fixtureRows().filter((r) => !r.id.startsWith('acme/'));
  const WARM = 'deepseek-ai/DeepSeek-V4.1-Flash';
  const SMALL = 'mistral-small-3.2-24b-instruct-2506';
  const mine = [seat({ models: [WARM] })];
  const planned = (rows, settings = {}, seats = mine) => startOnSeat(chooseForSession(withSeatModels(rows, seats), settings), seats, settings).plan;
  const ids = (plan) => plan.models.map((m) => m.id);

  const started = planned(shared);
  assert.ok(started.models.length > 2 && started.autopilot, 'the router lists more than the seat');
  const listed = listOnSeat(started, mine);
  assert.equal(listed.only, true);
  assert.deepEqual(ids(listed.plan), [WARM]);
  assert.equal(listed.plan.autopilot, null, 'Autopilot picks from the whole list, per token');
  assert.deepEqual([listed.plan.main, listed.plan.small], [started.main, started.small], 'where the session starts is not this rule\'s');
  // The whole list stays with the plan, for an agent that cannot run on the seat (Pi inside T3).
  assert.equal(listed.plan.offSeat.models, started.models);
  assert.equal(listed.plan.offSeat.autopilot, started.autopilot);

  // No seat: nothing changes, the list is the router's.
  const plain = chooseForSession(shared, {});
  assert.deepEqual(listOnSeat(plain, []), { plan: plain, only: false });
  assert.deepEqual(listOnSeat(plain, null), { plan: plain, only: false });

  // Strict since 18 Dec 2026: on a seat every request runs on the seat's model. A saved model or
  // small model outside it, Autopilot set by hand included, stops the launch (startOnSeat) instead
  // of widening the list.
  const stopped = (settings, rows = shared) => startOnSeat(chooseForSession(withSeatModels(rows, mine), settings), mine, settings).stop;
  assert.match(stopped({ model: SMALL }), /^Your saved model \(mistral-small-3\.2-24b-instruct-2506\) is not on your Blast seat/);
  assert.match(stopped({ small_model: SMALL }), /^Your saved small model \(mistral-small-3\.2-24b-instruct-2506\) is not on your Blast seat/);
  assert.match(stopped({ model: 'hyai/auto' }), /^Your saved model \(hyai\/auto\) is not on your Blast seat/);
  // Their setting on the seat is theirs.
  assert.deepEqual(planned(shared, { model: WARM }).main, { id: WARM, reason: 'your setting, on your Blast seat, prepaid' });

  // A machine of their own is no part of a seat session: it starts on the seat, the list is the seat's.
  const second = { id: 'acme/second-box', available: true, owned: true, supports_tools: true };
  const boxes = listOnSeat(planned([...fixtureRows(), second]), mine).plan;
  assert.equal(boxes.main.id, WARM, 'the session starts on the seat');
  assert.deepEqual(ids(boxes), [WARM]);
  // A model on their own provider key: not on the list, and saved as their model it stops the launch.
  const byok = { id: 'anthropic/claude-own', available: true, supports_tools: true, owned: true, own_key: true };
  assert.deepEqual(ids(listOnSeat(planned([...shared, byok]), mine).plan), [WARM]);
  assert.match(stopped({ model: byok.id }, [...shared, byok]), /^Your saved model \(anthropic\/claude-own\) is not on your Blast seat/);

  // Several seats: every seat's model. A model only the seat's cluster serves is listed like any other.
  const two = [seat({ models: ['moonshotai/Kimi-K3'] }), seat({ id: 12, models: [WARM] })];
  assert.deepEqual(ids(listOnSeat(planned(shared, {}, two), two).plan).sort(), ['moonshotai/Kimi-K3', WARM].sort());

  // The seat's model is not on this key's list: nothing is narrowed (startOnSeat stops that launch).
  assert.deepEqual(listOnSeat(plain, [seat({ models: ['moonshotai/Kimi-K3'] })]), { plan: plain, only: false });
  // A key that follows its team's route: the route decides, nothing is narrowed.
  const routed = { ...started, router: { name: 'Engineering' } };
  assert.deepEqual(listOnSeat(routed, mine), { plan: routed, only: false });
  assert.deepEqual(listOnSeat(null, mine), { plan: null, only: false });
});

test('on a seat the person is told that the list is the seat\'s, and how to get every model', () => {
  const how = 'hyai run claude --pay-as-you-go';
  assert.deepEqual(seatNotes([seat()], { timeZone: 'UTC', everything: how }), [
    'Blast: seat (DeepSeek Flash): deepseek-ai/DeepSeek-V4.1-Flash-1214 runs on a seat in this session, prepaid (62.4M of 100M tokens). This session lists that model only. Every model, pay as you go from your credits: hyai run claude --pay-as-you-go',
  ]);
  const two = seatNotes([seat(), seat({ id: 12, tier: { id: 'kimi', name: 'Kimi' }, models: ['moonshotai/Kimi-K3'] })], { timeZone: 'UTC', everything: how });
  assert.match(two[0], /prepaid\. This session lists those models only\. Every model, pay as you go from your credits: hyai run claude --pay-as-you-go$/);
  // Without it the sentence is the one it was: doctor, and a session that lists the whole router.
  assert.match(seatNotes([seat()], { timeZone: 'UTC' })[0], /Any other model is pay as you go from your credits\.$/);
  // Under the second name the command is blast's.
  assert.match(renameText(seatNotes([seat()], { everything: how })[0], 'blast', COMMAND_NAMES), /: blast run claude --pay-as-you-go$/);
});

test('--pay-as-you-go is hyai\'s own word: taken out of what the agent gets, and only before --', () => {
  assert.deepEqual(takePayAsYouGo(['--pay-as-you-go', '-p', 'hi']), { args: ['-p', 'hi'], payAsYouGo: true });
  assert.deepEqual(takePayAsYouGo(['run', '--pay-as-you-go', 'hi']), { args: ['run', 'hi'], payAsYouGo: true });
  assert.deepEqual(takePayAsYouGo(['-p', 'say --pay-as-you-go']), { args: ['-p', 'say --pay-as-you-go'], payAsYouGo: false });
  assert.deepEqual(takePayAsYouGo(['--', '--pay-as-you-go']), { args: ['--', '--pay-as-you-go'], payAsYouGo: false }, 'after -- everything is the agent\'s');
  assert.deepEqual(takePayAsYouGo([]), { args: [], payAsYouGo: false });
});

// The one command is `blast` (lead, 17 Dec 2026, from the local end-to-end run): under blast every
// hint to start a session says `blast`, never "blast code"; `blast run <agent>` picks one. A line's
// label ("blast code: ...") and a command with options stay as they are. hyai keeps `hyai code`.
test('under blast a hint to start says blast, not blast code; hyai keeps hyai code', async () => {
  const as = (text) => renameText(text, 'blast', COMMAND_NAMES);
  assert.equal(as('3 models are usable right now. Start with: hyai code'), '3 models are usable right now. Start with: blast');
  assert.equal(as('12 usable models, hyai code would start on hyai/auto (Autopilot)'), '12 usable models, blast would start on hyai/auto (Autopilot)');
  assert.equal(as('Run `hyai code`.'), 'Run `blast`.');
  assert.equal(as('Kimi  moonshotai/Kimi-K3  (not offered in hyai code)'), 'Kimi  moonshotai/Kimi-K3  (not offered in blast)');
  assert.equal(as('hyai code: OpenCode on model x.'), 'blast code: OpenCode on model x.', 'a label stays');
  assert.equal(as('Try: hyai code --model a/b'), 'Try: blast code --model a/b', 'with options the command stays whole');
  assert.equal(as('hyai run codex -m <model>'), 'blast run codex -m <model>');
  assert.equal(renameText('Start with: hyai code', 'hyai', COMMAND_NAMES), 'Start with: hyai code');

  // End to end: a sign-in and doctor under blast never print "blast code" outside a label.
  const { FAKE_KEY, cleanup, mockRouter, tempEnv } = await import('./helpers.js');
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_TELEMETRY: 'off' });
  try {
    const out = sink();
    assert.equal(await main(['login', '--key'], { program: 'blast', env, out, err: sink(), ask: async () => FAKE_KEY, interactive: false }), 0);
    assert.match(out.text(), /Start with: blast$/m);
    const doctor = sink();
    await main(['doctor'], { program: 'blast', env, out: doctor, err: doctor }).catch(() => 1);
    for (const text of [out.text(), doctor.text()]) assert.doesNotMatch(text, /blast code(?!:)/, text);
    const plain = sink();
    assert.equal(await main(['login', '--key'], { program: 'hyai', env, out: plain, err: sink(), ask: async () => FAKE_KEY, interactive: false }), 0);
    assert.match(plain.text(), /Start with: hyai code$/m);
  } finally {
    cleanup(env);
    await router.close();
  }
});
