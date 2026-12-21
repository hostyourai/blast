import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { main } from '../src/cli.js';
import { login } from '../src/commands/login.js';
import { listProfiles } from '../src/profiles.js';
import { routerKind } from '../src/routers.js';
import { ORGANISATION } from '../src/settings.js';
import { seatLabel, useFile, whoWins } from '../src/blast-use.js';
import { FAKE_KEY, cleanup, fakeBin, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// blast use (21 Dec 2026, the owner: "you should be able to choose your seat in blast, so which one
// you want to use when you have several logins, several seats and routers"). One numbered list of
// every way this machine can start blast: each seat on a sign-in at HostYourAI with the model it
// runs today, pay as you go there, each team router sign-in, an own endpoint. The choice is
// blast's and this machine's; hyai keeps its own sign-in. A first start with more than one way
// asks once on a terminal; without one the 0.35.1 rule holds (a seat first) and the start line
// says how to choose. The shell and IT's settings still win, and say so.

const TEAM_KEY = 'hyr-test-not-a-real-key-0000000000';
const SEAT_KEY = FAKE_KEY;
const KIMI = 'moonshotai/Kimi-K3';
const FLASH_ID = 'deepseek-ai/DeepSeek-V4.1-Flash-1017';
const QWEN = 'Qwen/Qwen4-35B-A3B';
const ENDPOINT_KEY = 'sk-endpoint-FAKE';
const RELAY = { base: 'http://127.0.0.1:5998/v1', token: 'blast-relay-test-token' };

// The seats as GET /api/v1/blast/me sends them with Blast unlimited on (BlastKeyController
// accountSeats and accountUnlimited): per seat its plan's id, and the plan's name once, for the
// seat this machine lands on.
const PRO = { id: 20, tier: { id: 'kimi', name: 'Kimi K3' }, status: 'active', models: [KIMI], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: null, plan: 'pro', unlimited: true };
const FLASH = { id: 31, tier: { id: 'dsflash', name: 'DeepSeek V4.1 Flash' }, status: 'active', models: [FLASH_ID], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: null, plan: 'blast', unlimited: true };
const twoSeats = () => ({ kind: 'payg', models: [KIMI, FLASH_ID], seats: [PRO, FLASH], plan: 'pro', plan_name: 'Blast Pro', model: KIMI, unlimited: true, in_line: false, notice: null });

const TEAM_ME = {
  user: { id: 'u1', name: 'developer', role: 'member' },
  teams: [{ id: 't1', name: 'Developers' }],
  keys: [{ id: 'k1', name: 'laptop', access: { team: 'Developers', router: null, seat: 'open', codex_seat: 'open' } }],
};

/** An OpenAI-compatible endpoint on 127.0.0.1 that takes ENDPOINT_KEY: GET /v1/models. */
async function fakeEndpoint() {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    seen.push({ method: req.method, url: req.url });
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/v1/models' && req.headers.authorization === `Bearer ${ENDPOINT_KEY}`) {
      res.writeHead(200);
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'local-coder', object: 'model' }] }));
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${server.address().port}`;
  return { root, base: `${root}/v1`, seen, close: () => new Promise((r) => server.close(r)) };
}

/** A key pasted at `blast login --router <url> --key`, as a person does it. */
async function signIn(env, baseUrl, key) {
  await login(['--router', baseUrl, '--key'], { env, out: sink(), ask: async () => key, interactive: false });
}

/**
 * A machine with a sign-in at HostYourAI (two seats: Blast Pro on Kimi K3 and Blast on DeepSeek
 * V4.1 Flash), then hyai's sign-in at a team router, which is the active one, and with `endpoint`
 * an own endpoint set with login --endpoint. `run(argv, opts)` runs blast (or `program`) there.
 */
async function machine({ endpoint = false, seats = twoSeats() } = {}) {
  const home = await mockRouter({ acceptKey: SEAT_KEY, blast: seats });
  const team = await mockRouter({ prefix: '/v1', acceptKey: TEAM_KEY, me: TEAM_ME });
  const ep = endpoint ? await fakeEndpoint() : null;
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  await signIn(env, home.baseUrl, SEAT_KEY);
  await signIn(env, team.baseUrl, TEAM_KEY);
  if (ep) await main(['login', '--endpoint', ep.root], { program: 'blast', env, err: sink(), out: sink(), ask: async () => ENDPOINT_KEY, interactive: false });
  env.HYAI_AGENT_BIN = fakeBin(env, 'claude', '2.1.0');
  const run = async (argv, { program = 'blast', interactive = false, answer = null, ask = null, shell = {} } = {}) => {
    home.seen.length = 0;
    team.seen.length = 0;
    if (ep) ep.seen.length = 0;
    const err = sink();
    const out = sink();
    const relays = [];
    const { calls, spawnImpl } = recordSpawn(0);
    let input;
    if (answer !== null) {
      input = new PassThrough();
      input.end(`${answer}\n`);
    }
    let status = null;
    let error = null;
    try {
      status = await main(argv, {
        program, env: { ...env, ...shell }, err, out, spawnImpl, interactive, linkImpl: () => {}, seatLookupSleep: async () => {},
        ...(input ? { input } : {}),
        ...(ask ? { ask } : {}),
        seatRelayImpl: async (opts) => { relays.push(opts); return { ...RELAY, port: 5998, preferred: true, close: async () => {} }; },
      });
    } catch (e) {
      error = e;
    }
    return { status, error, err: err.text(), out: out.text(), calls, relays, homeSeen: [...home.seen], teamSeen: [...team.seen], endpointSeen: ep ? [...ep.seen] : [] };
  };
  const close = async () => {
    cleanup(env);
    await home.close();
    await team.close();
    if (ep) await ep.close();
  };
  return { env, home, team, ep, seats, run, close, active: () => listProfiles(env).find((p) => p.active) };
}

const lookedUp = (seen) => seen.some((s) => s.url.endsWith('/blast/me'));

test('blast use lists every way this machine can start, one plain line each, and chooses nothing by itself', async () => {
  const m = await machine({ endpoint: true });
  try {
    const r = await m.run(['use']);
    assert.equal(r.error, null, r.error && r.error.message);
    assert.equal(r.status, 0);
    const lines = r.out.split('\n');
    const row = (n) => lines.find((l) => new RegExp(`^[* ] ${n}\\. `).test(l));
    assert.match(row(1), /^ {2}1\. Your Blast Pro seat \(Kimi K3\) at HostYourAI$/);
    assert.match(row(2), /^ {2}2\. Your Blast seat \(DeepSeek V4\.1 Flash\) at HostYourAI$/);
    assert.match(row(3), /^ {2}3\. Pay as you go at HostYourAI, from your credits$/);
    assert.match(row(4), /^ {2}4\. Your team's router at 127\.0\.0\.1:\d+ \(team Developers\)$/);
    // The own endpoint is where hyai starts now (login --endpoint), so blast too until it is chosen.
    assert.match(row(5), /^\* 5\. Your own endpoint at http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.equal(row(6), undefined);
    assert.match(r.out, /hyai keeps its own sign-in/);
    assert.match(r.out, /^Choose with: blast use <number>$/m);
    assert.match(r.out, /^Agent: OpenCode\. Model: best available\. On a terminal blast use asks for both\.$/m, 'the endpoint: the model setting, else best available');
    assert.ok(!fs.existsSync(useFile(m.env)), 'a list chooses nothing');
    assert.ok(!r.out.includes(SEAT_KEY) && !r.out.includes(TEAM_KEY) && !r.out.includes(ENDPOINT_KEY), 'no key in the list');
  } finally {
    await m.close();
  }
});

test('blast use <number> keeps a seat for blast only: blast starts on that seat, hyai stays on its own sign-in', async () => {
  const m = await machine();
  try {
    const chose = await m.run(['use', '2']);
    assert.equal(chose.error, null, chose.error && chose.error.message);
    assert.equal(chose.status, 0);
    assert.match(chose.out, /^blast starts on your Blast seat \(DeepSeek V4\.1 Flash\) at HostYourAI from now on\./m);
    assert.equal(routerKind(m.active().base_url), 'own', 'hyai\'s sign-in is not switched');

    const r = await m.run(['run', 'claude']);
    assert.equal(r.error, null, r.error && r.error.message);
    assert.equal(r.calls.length, 1, 'the agent started');
    assert.equal(r.relays.length, 1, 'on a seat');
    assert.deepEqual(r.relays[0].seatModels, [FLASH_ID], 'on the chosen seat only');
    assert.equal(r.relays[0].key, SEAT_KEY);
    assert.deepEqual(r.teamSeen, [], 'the team router is not asked');
    assert.match(r.err, /Claude Code on your Blast seat \(DeepSeek V4\.1 Flash\) at HostYourAI, your choice · change with blast use$/m);
    assert.equal(routerKind(m.active().base_url), 'own', 'still hyai\'s');

    // hyai itself starts where it did: its own active sign-in, the team router.
    const h = await m.run(['run', 'claude'], { program: 'hyai' });
    assert.equal(h.error, null, h.error && h.error.message);
    assert.equal(h.relays.length, 0, 'no seat under hyai');
    assert.ok(h.teamSeen.length > 0, 'hyai on the team router');
    assert.ok(!/your choice/.test(h.err), h.err);
  } finally {
    await m.close();
  }
});

test('the team router, pay as you go and the own endpoint are choices too; an endpoint choice outlives hyai leaving it', async () => {
  const m = await machine({ endpoint: true });
  try {
    assert.equal((await m.run(['use', '4'])).status, 0);
    const router = await m.run(['run', 'claude']);
    assert.equal(router.error, null, router.error && router.error.message);
    assert.equal(router.relays.length, 0);
    assert.ok(router.teamSeen.length > 0, 'on the team router');
    assert.ok(!lookedUp(router.homeSeen), 'no seat is looked up');
    assert.match(router.err, /Claude Code on your team's router at 127\.0\.0\.1:\d+ \(team Developers\), your choice · change with blast use$/m);

    assert.equal((await m.run(['use', '3'])).status, 0);
    const paid = await m.run(['run', 'claude']);
    assert.equal(paid.error, null, paid.error && paid.error.message);
    assert.equal(paid.relays.length, 0, 'no seat');
    assert.equal(paid.calls[0].options.env.HYAI_BLAST_SESSION, undefined, 'no session: pay per token');
    assert.ok(!paid.homeSeen.some((s) => s.session), 'no request names a session');
    assert.match(paid.err, /Claude Code on pay as you go at HostYourAI, from your credits, your choice · change with blast use$/m);

    assert.equal((await m.run(['use', '5'])).status, 0);
    // hyai goes back to a router sign-in: blast keeps its own choice, the endpoint.
    assert.equal(await main(['login', '--use', '1'], { program: 'hyai', env: m.env, out: sink(), err: sink(), interactive: false }), 0);
    const own = await m.run(['run', 'claude']);
    assert.equal(own.error, null, own.error && own.error.message);
    assert.ok(own.endpointSeen.length > 0, 'on the endpoint');
    assert.deepEqual(own.homeSeen, [], 'nothing goes to HostYourAI');
    assert.deepEqual(own.teamSeen, []);
    assert.match(own.err, /Claude Code on your own endpoint at http:\/\/127\.0\.0\.1:\d+\/v1, your choice · change with blast use$/m);
  } finally {
    await m.close();
  }
});

test('a machine signed in before is never asked at a start: one line once, and blast use asks where on a terminal', async () => {
  const m = await machine();
  try {
    const first = await m.run(['run', 'claude'], { interactive: true });
    assert.equal(first.error, null, first.error && first.error.message);
    assert.ok(!/Where should blast start/.test(first.err), 'no question at a start');
    assert.match(first.err, /New: blast use chooses the seat, agent and model blast starts\.$/m);
    assert.deepEqual(first.relays[0].seatModels, [KIMI, FLASH_ID], 'the 0.35.1 rule: both seats');
    assert.ok(!fs.existsSync(useFile(m.env)), 'nothing chosen for the person');
    const again = await m.run(['run', 'claude'], { interactive: true });
    assert.ok(!/New: blast use/.test(again.err), 'said once');

    const asked = [];
    const chose = await m.run(['use'], { interactive: true, ask: async (q) => { asked.push(q); return '2'; } });
    assert.equal(chose.error, null, chose.error && chose.error.message);
    // HYAI_AGENT_BIN names the agent's binary and a seat decides the model: only where is asked.
    assert.equal(asked.length, 1);
    assert.match(chose.out, /^\* 1\. Your Blast Pro seat \(Kimi K3\) at HostYourAI$/m, 'the list, the default marked');
    assert.match(chose.out, /^Your Blast seat runs DeepSeek V4\.1 Flash\.$/m);
    assert.match(chose.out, /^blast starts OpenCode on your Blast seat at HostYourAI \(DeepSeek V4\.1 Flash\)\. Change: blast use$/m);
    const r = await m.run(['run', 'claude']);
    assert.deepEqual(r.relays[0].seatModels, [FLASH_ID]);
    assert.match(r.err, /Claude Code on your Blast seat \(DeepSeek V4\.1 Flash\) at HostYourAI, your choice · change with blast use$/m);
  } finally {
    await m.close();
  }
});

test('Enter at the where question of blast use keeps it as it is', async () => {
  const m = await machine();
  try {
    const r = await m.run(['use'], { interactive: true, ask: async () => '' });
    assert.equal(r.error, null, r.error && r.error.message);
    assert.ok(!fs.existsSync(useFile(m.env)), 'Enter chooses nothing');
    assert.match(r.out, /^Your 2 Blast seats run Kimi K3 and DeepSeek V4\.1 Flash\.$/m);
    assert.match(r.out, /^blast starts OpenCode on your 2 Blast seats at HostYourAI \(Kimi K3, DeepSeek V4\.1 Flash\)\. Change: blast use$/m);
  } finally {
    await m.close();
  }
});

test('without a terminal nothing is asked: a seat comes first as in 0.35.1, and the start line says how to choose', async () => {
  const m = await machine();
  try {
    const r = await m.run(['run', 'claude']);
    assert.equal(r.error, null, r.error && r.error.message);
    assert.equal(r.relays.length, 1, 'on the seats');
    assert.deepEqual(r.relays[0].seatModels, [KIMI, FLASH_ID], 'both seats, as before');
    assert.match(r.err, /Claude Code on your 2 Blast seats \(Kimi K3, DeepSeek V4\.1 Flash\) at HostYourAI, not on your team's router at 127\.0\.0\.1:\d+ · change with blast use$/m);
    assert.ok(!/Where should blast start/.test(r.err));
    assert.ok(!fs.existsSync(useFile(m.env)), 'nothing chosen for the person');
  } finally {
    await m.close();
  }
});

test('blast whoami shows where blast starts and why', async () => {
  const m = await machine();
  try {
    const before = await m.run(['whoami']);
    assert.match(before.out, /^start {3}= Your 2 Blast seats \(Kimi K3, DeepSeek V4\.1 Flash\) at HostYourAI, nothing chosen yet · choose with blast use$/m);
    await m.run(['use', '4']);
    const after = await m.run(['whoami']);
    assert.match(after.out, /^start {3}= Your team's router at 127\.0\.0\.1:\d+ \(team Developers\), your choice · change with blast use$/m);
    const hyai = await m.run(['whoami'], { program: 'hyai' });
    assert.ok(!/^start /m.test(hyai.out), 'hyai whoami is about hyai');
  } finally {
    await m.close();
  }
});

test('a choice that no longer exists falls back to the default rule and says so once', async () => {
  const m = await machine();
  try {
    await m.run(['use', '2']);
    // The Blast seat ended: the router lists the Pro seat only.
    m.seats.seats = [PRO];
    const r = await m.run(['run', 'claude']);
    assert.equal(r.error, null, r.error && r.error.message);
    assert.match(r.err, /Your choice in blast use \(your Blast seat \(DeepSeek V4\.1 Flash\) at HostYourAI\) is no longer on this machine, so blast starts by the default rule\. Choose again: blast use$/m);
    assert.deepEqual(r.relays[0].seatModels, [KIMI], 'the default rule: the seat there is');
    const again = await m.run(['run', 'claude']);
    assert.ok(!/no longer on this machine/.test(again.err), 'said once');
    assert.deepEqual(again.relays[0].seatModels, [KIMI]);
  } finally {
    await m.close();
  }
});

test('the shell still wins over a choice, and the list and the start say so', async () => {
  const m = await machine();
  try {
    await m.run(['use', '2']);
    const shell = { HYAI_BASE_URL: m.team.baseUrl };
    const r = await m.run(['run', 'claude'], { shell });
    assert.equal(r.error, null, r.error && r.error.message);
    assert.equal(r.relays.length, 0, 'the shell names the team router');
    assert.ok(r.teamSeen.length > 0);
    assert.match(r.err, /HYAI_BASE_URL in this shell wins over your choice in blast use \(your Blast seat \(DeepSeek V4\.1 Flash\) at HostYourAI\) while it is set\./);
    const list = await m.run(['use'], { shell });
    assert.match(list.out, /HYAI_BASE_URL in this shell wins over this list while it is set\./);
    assert.match(list.out, /^\* 2\. Your Blast seat \(DeepSeek V4\.1 Flash\) at HostYourAI$/m, 'the choice stays marked');
  } finally {
    await m.close();
  }
});

test('who wins over the list: HYAI_BASE_URL, HYAI_API_KEY, then IT\'s settings that name a router', () => {
  assert.equal(whoWins({}), null);
  assert.equal(whoWins({ HYAI_BASE_URL: 'https://acme.route.hostyourai.com' }), 'HYAI_BASE_URL in this shell');
  assert.equal(whoWins({ HYAI_API_KEY: SEAT_KEY }), 'HYAI_API_KEY in this shell');
  const it = { [ORGANISATION]: { values: { base_url: 'https://acme.route.hostyourai.com/v1' }, locked: [] } };
  assert.equal(whoWins(it), "your organisation's settings");
  assert.equal(whoWins({ [ORGANISATION]: { values: {}, locked: ['base_url'] } }), "your organisation's settings");
  assert.equal(whoWins({ [ORGANISATION]: { values: { agent: 'claude' }, locked: [] } }), null, 'IT\'s settings about something else');
});

test('a seat is named in the server\'s own words: the plan\'s name and the model it runs today', () => {
  const me = twoSeats();
  assert.equal(seatLabel(PRO, me), 'Blast Pro seat (Kimi K3)', 'the account names the plan of the seat it lands on');
  assert.equal(seatLabel(FLASH, me), 'Blast seat (DeepSeek V4.1 Flash)');
  assert.equal(seatLabel({ ...FLASH, plan: 'team', plan_name: 'Blast Team' }, me), 'Blast Team seat (DeepSeek V4.1 Flash)', 'a name per seat wins');
  assert.equal(seatLabel({ models: [QWEN] }, null), `Blast seat (${QWEN})`, 'a seat key: its model id');
});

// A buyer of team seats (the owner's own machine, 21 Dec 2026): GET /blast/me lists every seat her
// account sits on, also the ones she handed out by an invitation that is not accepted yet, all on
// one plan and one model. `handed_out` is the one field the server needs to add per seat (true:
// an open invitation to another person is on it); the CLI reads it when it is there.
const flashSeat = (id, extra = {}) => ({ id, tier: { id: 'dsflash', name: 'DeepSeek V4.1 Flash' }, status: 'active', models: [FLASH_ID], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: null, plan: 'blast', unlimited: true, ...extra });
const buyer = ({ field = true } = {}) => ({
  kind: 'payg', models: [FLASH_ID], plan: 'blast', plan_name: 'Blast', model: FLASH_ID, unlimited: true, in_line: false, notice: null,
  seats: [
    ...[101, 102, 103, 104, 105, 106, 107].map((id) => flashSeat(id, field ? { handed_out: true } : {})),
    flashSeat(108, field ? { handed_out: false, in_session: true } : { in_session: true }),
    flashSeat(109, field ? { handed_out: false } : {}),
  ],
});
const numbered = (text) => text.split('\n').filter((l) => /^[* ] \d+\. /.test(l));

test('a buyer of nine seats: one line per plan she may start on, the handed out ones in one quiet line, one star', async () => {
  const m = await machine({ seats: buyer() });
  try {
    const r = await m.run(['use']);
    assert.equal(r.error, null, r.error && r.error.message);
    const rows = numbered(r.out);
    assert.deepEqual(rows.map((l) => l.replace(/127\.0\.0\.1:\d+/, 'HOST')), [
      '* 1. Your Blast seats (2 free, DeepSeek V4.1 Flash) at HostYourAI',
      '  2. Pay as you go at HostYourAI, from your credits',
      "  3. Your team's router at HOST (team Developers)",
    ]);
    assert.match(r.out, /^ {2}7 Blast seats are handed out to your team\.$/m);
    assert.equal(r.out.split('\n').filter((l) => l.startsWith('*')).length, 1, 'exactly one star');

    assert.equal((await m.run(['use', '1'])).status, 0);
    const run = await m.run(['run', 'claude']);
    assert.equal(run.error, null, run.error && run.error.message);
    assert.deepEqual(run.relays[0].seatModels, [FLASH_ID]);
    assert.match(run.err, /Claude Code on your Blast seats \(2 free, DeepSeek V4\.1 Flash\) at HostYourAI, your choice · change with blast use$/m);
  } finally {
    await m.close();
  }
});

test('as the server answers today, without handed_out: the nine seats are still one line with one star', async () => {
  const m = await machine({ seats: buyer({ field: false }) });
  try {
    const r = await m.run(['use']);
    assert.equal(r.error, null, r.error && r.error.message);
    const rows = numbered(r.out);
    assert.equal(rows.length, 3);
    assert.equal(rows[0], '* 1. Your Blast seats (DeepSeek V4.1 Flash) at HostYourAI', 'no count it cannot know');
    assert.ok(!/handed out/.test(r.out));
    assert.equal(r.out.split('\n').filter((l) => l.startsWith('*')).length, 1);
  } finally {
    await m.close();
  }
});

test('a person on one seat handed out to her: that seat, once', async () => {
  const m = await machine({ seats: { kind: 'payg', models: [FLASH_ID], plan: 'blast', plan_name: 'Blast', model: FLASH_ID, unlimited: true, seats: [flashSeat(104, { handed_out: false })] } });
  try {
    const r = await m.run(['use']);
    const rows = numbered(r.out);
    assert.equal(rows[0], '* 1. Your Blast seat (DeepSeek V4.1 Flash) at HostYourAI');
    assert.equal(rows.length, 3);
    assert.ok(!/handed out/.test(r.out));
  } finally {
    await m.close();
  }
});

test('two plans on the default sign-in: still exactly one star', async () => {
  const m = await machine();
  try {
    const r = await m.run(['use']);
    assert.equal(r.out.split('\n').filter((l) => l.startsWith('*')).length, 1, r.out);
    assert.match(r.out, /^\* 1\. Your Blast Pro seat \(Kimi K3\) at HostYourAI$/m);
    assert.match(r.out, /^Agent: OpenCode\. Model: Kimi K3, DeepSeek V4\.1 Flash, the seat's\. /m, 'on a seat the plan decides the model');
  } finally {
    await m.close();
  }
});

test('blast use without a sign-in or an endpoint says how to get one', async () => {
  const env = tempEnv();
  try {
    const out = sink();
    assert.equal(await main(['use'], { program: 'blast', env, out, err: sink(), interactive: false }), 1);
    assert.match(out.text(), /Nothing to choose from on this machine yet\. Sign in: blast login/);
  } finally {
    cleanup(env);
  }
});

test('a number that is not on the list chooses nothing', async () => {
  const m = await machine();
  try {
    const r = await m.run(['use', '9']);
    assert.ok(r.error, 'refused');
    assert.match(r.error.message, /No start numbered 9\. See them all: blast use/);
    assert.ok(!fs.existsSync(useFile(m.env)));
  } finally {
    await m.close();
  }
});

test('the choice is kept in a file of its own, with no key in it', async () => {
  const m = await machine();
  try {
    await m.run(['use', '1']);
    const file = useFile(m.env);
    assert.equal(path.dirname(file), path.join(m.env.HOME, '.config', 'hyai'));
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes(SEAT_KEY) && !text.includes(TEAM_KEY));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    await m.close();
  }
});
