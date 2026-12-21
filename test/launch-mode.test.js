import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseLaunch } from '../src/launch-mode.js';
import { HOSTYOURAI, OWN } from '../src/routers.js';
import { fetchAccess } from '../src/router.js';

// 12 Nov 2026: the team decides, there is no flag. A route with an Own subscription
// step, or a team without a route whose Own subscription switch is on, starts on the own login;
// anything else on the team's models, and one line says why.
const route = (seat, extra = {}) => ({ router: 'Engineering', seat, seat_work: null, codex_seat: seat, codex_seat_work: null, ...extra });
const pick = (over) => chooseLaunch({ agent: 'claude', seatCapable: true, kind: OWN, access: null, ...over });

test('a route with an Own subscription step starts on the own login and says the router hands over', () => {
  const r = pick({ access: route('route') });
  assert.equal(r.mode, 'seat');
  assert.match(r.note, /Engineering route has an Own subscription step for Claude Code: your own Claude account\. When its budget is used, the router hands over to the next step\./);
  assert.match(pick({ access: route('route', { seat_work: ['main'] }) }).note, /your own Claude account for main work, the rest on the team's models/);
  assert.equal(pick({ access: route('route'), signedIn: null }).mode, 'seat', 'not knowing about the login never blocks');
});

test('a team without a route with the switch on starts on the own login', () => {
  const r = pick({ access: route('open') });
  assert.equal(r.mode, 'seat');
  assert.match(r.note, /Claude Code starts on your own Claude account, which your team allows here; that account pays for it\./);
  assert.equal(pick({ access: route('open'), signedIn: false }).mode, 'router');
});

test('allowed but no login on this machine: the team\'s models and how to sign in', () => {
  const r = pick({ access: route('route'), signedIn: false });
  assert.equal(r.mode, 'router');
  assert.match(r.note, /not signed in on this machine.*Sign in with: claude, then \/login/);
  assert.match(pick({ agent: 'codex', access: route('open'), signedIn: false }).note, /Sign in with: codex login/);
});

test('no step, EU only, off: the team\'s models, and the line says why', () => {
  assert.match(pick({ access: route('no_step') }).note, /Engineering route has no Own subscription step for Claude Code/);
  assert.match(pick({ access: route('eu_only') }).note, /EU-only \(this key or its team router\)/);
  assert.match(pick({ access: route('eu_company') }).note, /EU only is enforced at company level/);
  assert.match(pick({ access: route('off') }).note, /does not allow your own Claude account/);
  for (const seat of ['no_step', 'eu_only', 'eu_company', 'off']) assert.equal(pick({ access: route(seat) }).mode, 'router');
});

test('an unreadable answer starts on the team\'s models', () => {
  for (const access of [null, { seat: 'something-new' }, {}]) {
    const r = pick({ access });
    assert.equal(r.mode, 'router');
    assert.match(r.note, /could not read the route/);
  }
});

test('hostyourai.com and agents without a login: always the router\'s models', () => {
  assert.deepEqual(pick({ kind: HOSTYOURAI, access: route('open') }), { mode: 'router', note: null });
  assert.deepEqual(pick({ agent: 'opencode', seatCapable: false, access: route('route') }), { mode: 'router', note: null });
});

test('Codex reads its own field', () => {
  assert.equal(pick({ agent: 'codex', access: route('no_step', { codex_seat: 'route' }) }).mode, 'seat');
  assert.match(pick({ agent: 'codex', access: route('route', { codex_seat: 'no_step' }) }).note, /no Own subscription step for Codex/);
});

test('Antigravity CLI (agy) reads gemini_seat', () => {
  assert.equal(pick({ agent: 'agy', access: route('off', { gemini_seat: 'open' }) }).mode, 'seat');
  assert.equal(pick({ agent: 'agy', access: route('off', { gemini_seat: 'route' }) }).mode, 'seat');
  assert.equal(pick({ agent: 'agy', access: route('open', { gemini_seat: 'off' }) }).mode, 'router');
  assert.equal(pick({ agent: 'agy', access: route('open', { gemini_seat: 'eu_only' }) }).mode, 'router');
  assert.match(pick({ agent: 'agy', access: route('open', { gemini_seat: 'off' }) }).note, /your own Google account/);
  assert.match(pick({ agent: 'agy', access: route('open', { gemini_seat: 'open' }), signedIn: false }).note, /Sign in with: agy login/);
});

test('fetchAccess: a team key is the one key in the answer; several keys mean a key without a team', async () => {
  const answering = (status, body) => async () => ({ ok: status === 200, status, json: async () => body });
  const access = { router: 'Engineering', seat: 'route' };
  assert.deepEqual(await fetchAccess('https://acme.route.hostyourai.com/v1', 'hyr-x', { fetchImpl: answering(200, { keys: [{ access }] }) }), access);
  const personal = await fetchAccess('https://acme.route.hostyourai.com/v1', 'hyr-x', { fetchImpl: answering(200, { keys: [{ access }, { access }] }) });
  assert.equal(personal.seat, 'open');
  assert.equal(personal.codex_seat, 'open');
  assert.equal(personal.gemini_seat, 'open');
  assert.equal(await fetchAccess('https://acme.route.hostyourai.com/v1', 'hyr-x', { fetchImpl: answering(404, {}) }), null);
  assert.equal(await fetchAccess('https://acme.route.hostyourai.com/v1', 'hyr-x', { fetchImpl: async () => { throw new Error('down'); } }), null);
});
