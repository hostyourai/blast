import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main, parse } from '../src/cli.js';
import { login } from '../src/commands/login.js';
import { listProfiles } from '../src/profiles.js';
import { routerKind } from '../src/routers.js';
import { ORGANISATION } from '../src/settings.js';
import { seatFirst, seatName, takeTeamRouter } from '../src/seat-first.js';
import { FAKE_KEY, cleanup, fakeBin, fixtureRows, mockRouter, recordSpawn, sink, tempEnv } from './helpers.js';

// A customer report of 21 Dec 2026: a developer with a Blast Pro seat ran `blast` on a machine
// where hyai was signed in to his company's own router (a team without a route, with the own
// Claude subscription switched on, and a person budget). blast shares hyai's sign-ins, so it
// started Claude Code on his own Claude account through the team's router, and the seat was never
// asked about: "so I have blast, but it doesn't use it?". Under blast a Blast seat comes first
// (seat-first.js); the team's router is one flag away, and every start says in one line which of
// the two runs and why. hyai keeps the active sign-in.

const TEAM_KEY = 'hyr-test-not-a-real-key-0000000000';
const SEAT_KEY = FAKE_KEY;
const KIMI = 'moonshotai/Kimi-K3';
const QWEN = 'Qwen/Qwen4-35B-A3B';
// As GET /api/v1/blast/me sends it with Blast unlimited on: the plan's id per seat, its name once
// for the seat this machine lands on (BlastKeyController accountSeats and accountUnlimited).
const PRO = { id: 20, tier: { id: 'kimi', name: 'Kimi K3' }, status: 'active', models: [KIMI], agents_at_once: 1, in_session: false, cancel_at_period_end: false, allowance: null, plan: 'pro', unlimited: true };
const PRO_ME = { kind: 'payg', seats: [PRO], plan: 'pro', plan_name: 'Blast Pro', model: KIMI, unlimited: true };
const RELAY = { base: 'http://127.0.0.1:5998/v1', token: 'blast-relay-test-token' };

/** The team router's /api/me: a team without a route, own Claude allowed, a person budget of EUR 200. */
const TEAM_ME = {
  user: { id: 'u1', name: 'developer', role: 'member' },
  teams: [{ id: 't1', name: 'Developers' }],
  keys: [{ id: 'k1', name: 'laptop', access: { router: null, seat: 'open', codex_seat: 'open' } }],
  model_budgets: [{ model: QWEN, closed: false, reason: 'person', left: 58.45, limit: 200, spent: 141.55, period: 'month', resets_ms: null }],
};

const TEAM_ROWS = [{ id: QWEN, object: 'model', supports_tools: true, warm: true, billing: 'per_token', context_length: 1_000_000 }];

/** A Claude Code sign-in as Claude Code leaves it: this machine has the person's own Claude login. */
function signInClaude(env) {
  fs.writeFileSync(path.join(env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'someone@example.com' } }));
}

/** A key pasted at `blast login --router <url> --key`, as a person does it. */
async function signIn(env, baseUrl, key) {
  await login(['--router', baseUrl, '--key'], { env, out: sink(), ask: async () => key, interactive: false });
}

/**
 * His machine: the HostYourAI sign-in (`seat`: what its /blast/me says; null: never signed in
 * there) and then hyai's sign-in at the team router, which is the active one. `blast run claude`
 * with `args`; `shell` adds variables to the environment.
 */
async function hisMachine({ seat = PRO_ME, blastStatus = null, blastBody = null, args = [], shell = {}, program = 'blast', hostyourai = true } = {}) {
  const home = await mockRouter({ acceptKey: SEAT_KEY, blast: seat, blastStatus, blastBody });
  const team = await mockRouter({ prefix: '/v1', acceptKey: TEAM_KEY, me: TEAM_ME, rows: TEAM_ROWS });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  const started = [];
  try {
    if (hostyourai) await signIn(env, home.baseUrl, SEAT_KEY);
    await signIn(env, team.baseUrl, TEAM_KEY);
    Object.assign(env, typeof shell === 'function' ? shell({ team, home }) : shell);
    env.HYAI_AGENT_BIN = fakeBin(env, 'claude', '2.1.0');
    signInClaude(env);
    home.seen.length = 0;
    team.seen.length = 0;
    const { calls, spawnImpl } = recordSpawn(0);
    const err = sink();
    let error = null;
    let status = null;
    try {
      status = await main(['run', 'claude', ...args], {
        program, env, err, out: sink(), spawnImpl, seatLookupSleep: async () => {},
        seatRelayImpl: async (opts) => { started.push(opts); return { ...RELAY, port: 5998, preferred: true, close: async () => {} }; },
      });
    } catch (e) {
      error = e;
    }
    const active = listProfiles(env).find((p) => p.active);
    return { status, error, calls, text: err.text(), relays: started, home, team, active };
  } finally {
    cleanup(env);
    await home.close();
    await team.close();
  }
}

const childEnv = (r) => r.calls[0].options.env;

test('his machine: a Blast Pro seat at HostYourAI and hyai active on the team router: blast starts on the seat', async () => {
  const r = await hisMachine();
  assert.equal(r.error, null, r.error && r.error.message);
  assert.equal(r.calls.length, 1, 'the agent started');
  assert.equal(r.relays.length, 1, 'on the seat relay');
  assert.equal(r.relays[0].baseUrl, r.home.baseUrl, 'which sends to HostYourAI');
  assert.equal(r.relays[0].key, SEAT_KEY, 'with the HostYourAI key');
  assert.deepEqual(r.relays[0].seatModels, [KIMI]);
  assert.equal(childEnv(r).ANTHROPIC_BASE_URL.replace(/\/v1$/, ''), RELAY.base.replace(/\/v1$/, ''));
  assert.ok(!String(childEnv(r).ANTHROPIC_CUSTOM_HEADERS || '').includes(TEAM_KEY), 'the team key goes nowhere');
  assert.deepEqual(r.team.seen, [], 'the team router is not asked');
  // One line: what runs, and how to get the team's router instead.
  const line = r.text.split('\n').find((l) => /Blast Pro seat/.test(l));
  assert.ok(line, r.text);
  assert.match(line, /Claude Code on your Blast Pro seat \(Kimi K3\) at HostYourAI, not on your team's router at 127\.0\.0\.1:\d+ · change with blast use$/m);
  assert.ok(!/own Claude account/.test(r.text), r.text);
  // hyai keeps its own sign-in: the team router stays the active one.
  assert.equal(routerKind(r.active.base_url), 'own');
});

test('--team-router starts on the team router as before: the own Claude login, the team key only names the person', async () => {
  const r = await hisMachine({ args: ['--team-router'] });
  assert.equal(r.error, null, r.error && r.error.message);
  assert.equal(r.calls.length, 1);
  assert.equal(r.relays.length, 0, 'no seat');
  assert.ok(!r.calls[0].args.includes('--team-router'), 'blast\'s own word, never the agent\'s');
  assert.equal(childEnv(r).ANTHROPIC_AUTH_TOKEN, undefined, 'the own login is the credential');
  assert.match(childEnv(r).ANTHROPIC_CUSTOM_HEADERS, new RegExp(`x-hyai-key: ${TEAM_KEY}`));
  assert.ok(!r.home.seen.some((s) => s.url.endsWith('/blast/me')), 'no seat is looked up');
  assert.match(r.text, /Claude Code on your team's router at 127\.0\.0\.1:\d+, as asked \(--team-router\)\./);
  assert.match(r.text, /Claude Code starts on your own Claude account, which your team allows here; that account pays for it\./);
});

test('only the team router signed in: it starts there and says how to get a seat on this machine', async () => {
  const r = await hisMachine({ hostyourai: false });
  assert.equal(r.error, null, r.error && r.error.message);
  assert.equal(r.calls.length, 1);
  assert.equal(r.relays.length, 0);
  assert.match(r.text, /Claude Code on your team's router at 127\.0\.0\.1:\d+: this machine has no sign-in at HostYourAI, so no Blast seat\. For your Blast seat, sign in there once: blast login$/m);
});

test('a HostYourAI sign-in without a seat, or with one that ended: the team router, and the line says so', async () => {
  const none = await hisMachine({ seat: { kind: 'payg', seats: [] } });
  assert.equal(none.error, null, none.error && none.error.message);
  assert.equal(none.relays.length, 0);
  assert.equal(none.calls.length, 1);
  assert.match(none.text, /Claude Code on your team's router at 127\.0\.0\.1:\d+: your sign-in at HostYourAI has no Blast seat · change with blast use$/m);
  const ended = await hisMachine({ blastStatus: 402, blastBody: { error: { code: 'seat_ended', message: 'Your Blast seat ended on 20 Dec 2026.' } } });
  assert.equal(ended.error, null, ended.error && ended.error.message);
  assert.equal(ended.relays.length, 0);
  assert.equal(ended.calls.length, 1);
  assert.match(ended.text, /Claude Code on your team's router at 127\.0\.0\.1:\d+: Your Blast seat ended on 20 Dec 2026\./);
});

test('a seat lookup that fails starts nothing: neither the seat nor, unasked, the team router', async () => {
  const r = await hisMachine({ blastStatus: 503 });
  assert.equal(r.calls.length, 0);
  assert.ok(r.error);
  assert.match(r.error.message, /^Could not look up your Blast seat at HostYourAI \(HTTP 503\)\. Nothing started\. Try again in a moment, or start on your team's router on purpose: blast run claude --team-router$/);
});

test('HYAI_BASE_URL or HYAI_API_KEY in the shell name the team router: it stays, and the line says why', async () => {
  const r = await hisMachine({ shell: ({ team }) => ({ HYAI_BASE_URL: team.baseUrl }) });
  assert.equal(r.error, null, r.error && r.error.message);
  assert.equal(r.relays.length, 0);
  assert.match(r.text, /Claude Code on your team's router at 127\.0\.0\.1:\d+: HYAI_BASE_URL in this shell names it\. Without it, blast starts on your Blast seat when you have one\./);
  const k = await hisMachine({ shell: () => ({ HYAI_API_KEY: TEAM_KEY }) });
  assert.equal(k.error, null, k.error && k.error.message);
  assert.equal(k.relays.length, 0);
  assert.match(k.text, /HYAI_API_KEY in this shell holds its key\./);
});

test('hyai keeps the active sign-in: on the team router, no seat lookup and no new line', async () => {
  const r = await hisMachine({ program: 'hyai' });
  assert.equal(r.error, null, r.error && r.error.message);
  assert.equal(r.relays.length, 0);
  assert.ok(!r.home.seen.length, 'HostYourAI is not asked');
  assert.ok(!/On your/.test(r.text), r.text);
});

test('a HostYourAI sign-in that is the active one: nothing changes, no line about a team router', async () => {
  const home = await mockRouter({ acceptKey: SEAT_KEY, blast: { kind: 'payg', seats: [PRO] }, rows: fixtureRows() });
  const env = tempEnv({ HYAI_TELEMETRY: 'off' });
  try {
    await signIn(env, home.baseUrl, SEAT_KEY);
    env.HYAI_AGENT_BIN = fakeBin(env, 'claude', '2.1.0');
    const relays = [];
    const { calls, spawnImpl } = recordSpawn(0);
    const err = sink();
    await main(['run', 'claude'], { program: 'blast', env, err, out: sink(), spawnImpl, seatLookupSleep: async () => {}, seatRelayImpl: async (o) => { relays.push(o); return { ...RELAY, port: 5998, close: async () => {} }; } });
    assert.equal(calls.length, 1);
    assert.equal(relays.length, 1);
    assert.equal(home.seen.filter((s) => s.url.endsWith('/blast/me')).length, 1, 'one lookup, as before');
    assert.ok(!/team's router/.test(err.text()), err.text());
  } finally {
    cleanup(env);
    await home.close();
  }
});

test('an organisation that names the router keeps it, and HostYourAI is not asked', async () => {
  const env = tempEnv();
  try {
    Object.defineProperty(env, ORGANISATION, { value: { values: { base_url: 'https://work.example/v1' }, locked: ['base_url'] } });
    const got = await seatFirst({ env, signIn: { settings: { base_url: 'https://work.example/v1' }, key: TEAM_KEY }, agent: 'claude', fetchImpl: async () => { throw new Error('nothing is asked'); } });
    assert.equal(got.signIn, undefined);
    assert.equal(got.line, "On your team's router at work.example: your organisation's settings name it.");
  } finally {
    cleanup(env);
  }
});

test('nothing to choose on HostYourAI itself or pay as you go; --team-router is blast\'s word, only before --', async () => {
  const env = tempEnv();
  try {
    const never = async () => { throw new Error('nothing is asked'); };
    assert.equal(await seatFirst({ env, signIn: { settings: { base_url: 'https://hostyourai.com/api/v1' }, key: SEAT_KEY }, fetchImpl: never }), null);
    assert.equal(await seatFirst({ env, signIn: { settings: { base_url: 'https://work.example/v1' }, key: TEAM_KEY }, payAsYouGo: true, fetchImpl: never }), null);
  } finally {
    cleanup(env);
  }
  assert.deepEqual(takeTeamRouter(['--team-router', '-p', 'x']), { args: ['-p', 'x'], teamRouter: true });
  assert.deepEqual(parse(['--team-router']), { command: 'code', args: ['--team-router'] }, 'bare blast --team-router starts a session');
  assert.deepEqual(takeTeamRouter(['--', '--team-router']), { args: ['--', '--team-router'], teamRouter: false });
  assert.equal(seatName([PRO], PRO_ME), 'Blast Pro seat (Kimi K3)');
  assert.equal(seatName([PRO]), 'Blast seat (Kimi K3)', 'without the account\'s answer the plan has no name');
  assert.equal(seatName([{ tier: { id: 'dsflash', name: 'DeepSeek Flash' }, models: ['deepseek-ai/DeepSeek-V4.1-Flash'] }]), 'Blast seat (DeepSeek Flash)');
  assert.equal(seatName([{ models: [KIMI] }]), `Blast seat (${KIMI})`);
});
