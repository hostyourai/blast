import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../src/cli.js';
import { HELP } from '../src/commands/help.js';
import { adapterNames, getAdapter } from '../src/adapters/index.js';
import { VERSION } from '../src/version.js';
import { FAKE_KEY, cleanup, fixtureRows, sink, tempEnv } from './helpers.js';

// The screens around the Blast logo: calm, aligned, one accent. What Blast
// says: the one command is blast, signing in is the browser, a key only under Advanced.

const ESC = '\x1b';
const strip = (text) => text.replace(/\x1b\[[0-9;]*m/g, '');

/** A terminal: a sink that says it is one, `columns` wide. */
function tty(columns = 100) {
  const s = sink();
  s.isTTY = true;
  s.columns = columns;
  return s;
}

async function helpOf({ program = 'blast', out = sink(), env = {}, args = ['help'] } = {}) {
  await main(args, { program, out, err: sink(), env });
  return out.text();
}

test('blast help: the one command first, the browser sign-in, every agent, a key only under Advanced', async () => {
  const page = await helpOf();
  const lines = page.split('\n');
  assert.equal(lines[0], `blast ${VERSION}, by HostYourAI`);
  assert.doesNotMatch(page, new RegExp(ESC), 'a pipe gets plain text');
  const headings = lines.filter((l) => /^[A-Z][a-z]+$/.test(l));
  assert.deepEqual(headings, ['Start', 'Agents', 'Account', 'Advanced']);
  const start = lines.indexOf('Start');
  assert.match(lines[start + 1], /^ {2}blast {2,}start the coding agent in this folder$/, 'the one command, first');
  assert.match(page, /^ {2}blast login {2,}sign in in the browser/m);
  // Every agent the program can start has its row, also one added later.
  for (const id of adapterNames()) assert.match(page, new RegExp(`^ {2}blast run ${id} {2,}the same in ${getAdapter(id).displayName}$`, 'm'), id);
  // A key is advanced: nothing above Advanced mentions one.
  const advanced = lines.indexOf('Advanced');
  assert.ok(lines.slice(0, advanced).every((l) => !/\bkeys?\b|--key/i.test(l)), lines.slice(0, advanced).join('\n'));
  assert.match(lines.slice(advanced).join('\n'), /blast login --key/);
  // Pay as you go is advanced too (17 Dec 2026): Blast is the seat, the flag is the way around it.
  assert.ok(lines.slice(0, advanced).every((l) => !/pay-as-you-go|pay as you go/i.test(l)), 'nothing above Advanced is pay as you go');
  assert.match(lines.slice(advanced).join('\n'), /--pay-as-you-go: every model, from your credits, not your seat\./);
  // So is the team's router when the seat comes first (21 Dec 2026, seat-first.js).
  assert.match(lines.slice(advanced).join('\n'), /^ {2}Add --team-router: your team's router \(a hyai sign-in\), not your seat\.$/m);
  // Your own Claude login next to the seat is an opt-in (18 Dec 2026), said where the way around the seat is.
  assert.match(lines.slice(advanced).join('\n'), /^ {2}BLAST_OWN_LOGIN=1 blast run claude: your own Claude login next to your seat\.$/m);
  // One column for every row, the column of hyai's page. A longer command runs past it, as there.
  const long = lines.filter((l) => /^ {2}blast run claude-desktop {2}\S/.test(l));
  assert.equal(long.length, 1);
  const rows = lines.filter((l) => /^ {2}blast/.test(l) && !long.includes(l));
  assert.ok(rows.length > 10);
  for (const row of rows) assert.match(row, /^ {2}\S.{0,20}\S? {2,}\S/, row);
  assert.ok(rows.every((row) => row.search(/(?<=\S) {2,}\S/) <= 22 && /^.{24}\S/.test(row) && row[23] === ' '), rows.join('\n'));
  assert.ok(lines.every((l) => l.length <= 80), 'fits an 80 column terminal');
  assert.doesNotMatch(page, /@/, 'no address on the page');
  assert.doesNotMatch(page, /\u2014|\u2013/);
});

test('blast help on a colour terminal: the logo, then the same page with one accent and dim descriptions', async () => {
  const out = tty();
  const page = await helpOf({ out, env: { COLORTERM: 'truecolor' } });
  const plain = await helpOf();
  assert.match(page, /^ *\x1b\[/, 'the logo first: the script starts a few columns in');
  const text = strip(page);
  assert.ok(text.endsWith(plain), 'below the logo, the very page a pipe gets');
  assert.match(page, /\x1b\[38;2;255;46;151mStart\x1b\[0m/, 'a heading in the Blast pink');
  assert.match(page, / {2}blast run claude {6}\x1b\[2mthe same in Claude Code\x1b\[0m/, 'the command plain, the description dim');
  const accents = new Set([...page.matchAll(/\x1b\[38;2;(\d+;\d+;\d+)m[A-Za-z]/g)].map((m) => m[1]));
  assert.deepEqual([...accents], ['255;46;151'], 'text in one colour only');
  // 256 colours: the nearest pink.
  assert.match(await helpOf({ out: tty(), env: {} }), /\x1b\[38;5;198mStart/);
  // NO_COLOR: the plain logo and the plain page, not one escape.
  const bare = await helpOf({ out: tty(), env: { NO_COLOR: '1' } });
  assert.doesNotMatch(bare, new RegExp(ESC));
  assert.ok(bare.endsWith(plain));
  // blast help settings: the page, then every setting.
  assert.match(await helpOf({ args: ['help', 'settings'] }), /^blast [\d.]+, by HostYourAI\n[\s\S]*Settings:\n[\s\S]*blast config set model hyai\/auto/);
});

test('hyai help stays hyai\'s page, plain, also on a colour terminal', async () => {
  assert.equal(await helpOf({ program: 'hyai' }), HELP);
  assert.equal(await helpOf({ program: 'hyai', out: tty(), env: { COLORTERM: 'truecolor' } }), HELP);
});

// A session start: HostYourAI with a Blast seat on GLM 5.3, OpenCode as the agent, nothing real.
const SEAT = { id: 8, tier: { id: 'glm', name: 'GLM' }, status: 'active', models: ['zai-org/GLM-5.3'], allowance: { used_tokens: 12_000_000, limit_tokens: 100_000_000, exhausted: false } };

function hostyourai() {
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  return async (url) => {
    const at = new URL(String(url)).pathname;
    if (at === '/api/v1/models') return json({ object: 'list', data: fixtureRows().filter((row) => row.owned !== true) });
    if (at === '/api/v1/blast/me') return json({ kind: 'payg', models: [], seats: [SEAT] });
    if (at === '/api/v1/blast/runs/end') return json({ ok: true });
    return json({}, 404);
  };
}

/** A session start, the agent a stand-in that exits at once: what the person sees on `err`. */
async function sessionStart({ program = 'blast', agent = 'opencode', ownClaude = false, err = sink(), env: extra = {} } = {}) {
  const env = tempEnv({ HYAI_API_KEY: FAKE_KEY, ...extra });
  try {
    const bin = path.join(env.HOME, agent);
    fs.writeFileSync(bin, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
    env.HYAI_AGENT_BIN = bin;
    // A Claude login of their own: Claude Code on it, with the seat next to it (lane-relay.js).
    if (ownClaude) fs.writeFileSync(path.join(env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'test' } }));
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => child.emit('exit', 0, null));
      return child;
    };
    const laneRelayImpl = async (opts) => ({ base: 'http://127.0.0.1:5999', token: opts.token, stateFile: opts.stateFile, close: async () => {} });
    assert.equal(await main(['run', agent], { program, err, out: sink(), env, fetchImpl: hostyourai(), spawnImpl, laneRelayImpl }), 0);
    return err.text();
  } finally {
    cleanup(env);
  }
}

test('a blast session on a colour terminal: the logo, three aligned lines, the notes quiet below', async () => {
  const text = await sessionStart({ err: tty(100), env: { COLORTERM: 'truecolor' } });
  assert.match(text, /^ *\x1b\[/, 'the logo first: the script starts a few columns in');
  const plain = strip(text);
  assert.match(plain, /^agent {3}OpenCode$/m);
  assert.match(plain, /^model {3}zai-org\/GLM-5\.3 {2}your Blast seat, prepaid$/m);
  assert.match(plain, /^router {2}HostYourAI {2}\d+ usable models?$/m);
  assert.match(text, /\x1b\[2magent\x1b\[0m {3}OpenCode/, 'the label dim, the value plain');
  assert.doesNotMatch(plain, /blast code:|hyai code:/, 'below the logo no prefix is needed');
  assert.match(text, /\x1b\[2mBlast: seat \(GLM\): zai-org\/GLM-5\.3 runs on a seat/, 'the seat note, dim');
  assert.match(plain, /blast run opencode --pay-as-you-go/, 'the command in a note names the program typed');
  assert.ok(plain.split('\n').every((l) => [...l].length <= 100), 'notes wrap at the terminal width');
  assert.doesNotMatch(text, /\u2014|\u2013/);
  // 80 columns: every line fits, and a command at the end of a note is never cut in two.
  const narrow = strip(await sessionStart({ err: tty(80), env: { COLORTERM: 'truecolor' } }));
  assert.ok(narrow.split('\n').every((l) => [...l].length <= 80), narrow);
  assert.match(narrow, /^ {2}blast run opencode --pay-as-you-go$/m);
  assert.match(narrow, /^ {2}Off: blast config set telemetry off$/m, 'a note goes on two spaces in');
});

test('the same session for a pipe, with NO_COLOR, and under hyai: the lines as before, no escape', async () => {
  const before = /^blast code: OpenCode on model zai-org\/GLM-5\.3 \(your Blast seat, prepaid\); \d+ usable models? from the HostYourAI router\.$/m;
  const piped = await sessionStart();
  assert.match(piped, before);
  assert.doesNotMatch(piped, new RegExp(ESC));
  const bare = await sessionStart({ err: tty(100), env: { NO_COLOR: '1' } });
  assert.match(bare, before);
  assert.doesNotMatch(bare, new RegExp(ESC));
  assert.match(bare, /^ *[▀▄█]/, 'the plain logo first');
  const hyai = await sessionStart({ program: 'hyai', err: tty(100), env: { COLORTERM: 'truecolor' } });
  assert.match(hyai, /^hyai code: OpenCode on model zai-org\/GLM-5\.3/m);
  assert.doesNotMatch(hyai, new RegExp(ESC));
});

test('blast run claude on an own Claude login: the same calm start, the own account and the seat in two lines', async () => {
  // Only on opt-in since 18 Dec 2026 (BLAST_OWN_LOGIN=1); without it the seat alone, in one line.
  const text = strip(await sessionStart({ agent: 'claude', ownClaude: true, err: tty(80), env: { COLORTERM: 'truecolor', BLAST_OWN_LOGIN: '1' } }));
  assert.match(text, /^agent {3}Claude Code {2}on your own Claude account, with your Blast seat next to it$/m);
  assert.match(text, /^seat {4}zai-org\/GLM-5\.3 {2}in \/model; it takes over at your Claude limit$/m);
  assert.match(text, /^your own Claude login is on \(BLAST_OWN_LOGIN=1\); without it, only the seat\.$/m);
  assert.ok(text.split('\n').every((l) => [...l].length <= 80), text);
  const piped = await sessionStart({ agent: 'claude', ownClaude: true, env: { BLAST_OWN_LOGIN: '1' } });
  assert.match(piped, /^blast code: Claude Code on your own Claude account, with your Blast seat next to it: \/model lists/m, 'a pipe: the sentence as before');
  const seatOnly = strip(await sessionStart({ agent: 'claude', ownClaude: true, err: tty(80), env: { COLORTERM: 'truecolor' } }));
  assert.match(seatOnly, /^agent {3}Claude Code$/m, 'on the seat');
  assert.match(seatOnly, /^your own Claude login stays out of a seat session; BLAST_OWN_LOGIN=1 adds it\.$/m);
  assert.ok(seatOnly.split('\n').every((l) => [...l].length <= 80), seatOnly);
});
