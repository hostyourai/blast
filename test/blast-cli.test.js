import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blastLogo, wantsColor } from '../src/blast-logo.js';
import { main } from '../src/cli.js';
import { login } from '../src/commands/login.js';
import { loadSettings } from '../src/settings.js';
import { storeBaseUrl } from '../src/profiles.js';
import { FAKE_KEY, cleanup, sink, tempEnv } from './helpers.js';

// blast, 16 Dec 2026: `blast login` signs in at HostYourAI, never at a team router hyai was
// signed in at, and blast shows the Blast logo on a terminal.

const TEAM = 'https://acme.route.hostyourai.com/v1';

/** A terminal: a sink that says it is one. */
function tty() {
  const s = sink();
  s.isTTY = true;
  return s;
}

test('blast login signs in at HostYourAI, also when hyai was signed in at a team router', async () => {
  const env = tempEnv();
  try {
    storeBaseUrl(TEAM, env);
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(String(url));
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    assert.equal(await login(['--key'], { env, out: sink(), ask: async () => FAKE_KEY, interactive: false, fetchImpl, program: 'blast' }), 0);
    assert.ok(seen.length > 0 && seen.every((u) => u.startsWith('https://hostyourai.com/api/v1/')), seen.join(' '));
    assert.equal(loadSettings(env).base_url, 'https://hostyourai.com/api/v1');
  } finally {
    cleanup(env);
  }
});

test('hyai login keeps the router it is signed in at; --router and HYAI_BASE_URL still win for blast', async () => {
  const env = tempEnv();
  try {
    storeBaseUrl(TEAM, env);
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(String(url));
      return new Response('{}', { status: 401 });
    };
    // hyai: the stored team router, where a hyai-rt key is refused before anything is sent.
    await assert.rejects(login(['--key'], { env, out: sink(), ask: async () => FAKE_KEY, interactive: false, fetchImpl }), /HostYourAI key/);
    assert.deepEqual(seen, []);
    // blast with HYAI_BASE_URL in the shell: that address, as for hyai.
    await assert.rejects(login(['--key'], { env: { ...env, HYAI_BASE_URL: TEAM }, out: sink(), ask: async () => FAKE_KEY, interactive: false, fetchImpl, program: 'blast' }), /HostYourAI key/);
    assert.deepEqual(seen, []);
  } finally {
    cleanup(env);
  }
});

test('the Blast logo: the Blast word in its pink on a terminal, plain without colour, nothing for a script', () => {
  const plain = blastLogo({ color: false });
  const lines = plain.split('\n').filter(Boolean);
  assert.equal(lines.length, 14, plain);
  assert.ok(lines.every((l) => [...l].length <= 76), 'fits an 80 column terminal');
  assert.doesNotMatch(plain, /\x1b/);
  const lit = blastLogo({ color: true });
  assert.match(lit, /\x1b\[38;2;255;46;151m/, 'the rim pink of the Blast sign (#ff2e97)');
  assert.match(lit, /\x1b\[0m/);
  assert.equal(wantsColor(tty(), {}), true);
  assert.equal(wantsColor(tty(), { NO_COLOR: '1' }), false);
  assert.equal(wantsColor(tty(), { TERM: 'dumb' }), false);
  assert.equal(wantsColor(sink(), {}), false);
});

test('blast help opens with the logo; hyai help and a pipe do not', async () => {
  const out = tty();
  await main(['help'], { program: 'blast', out, err: sink(), env: {} });
  assert.match(out.text(), /^ *\x1b\[/, 'the logo comes first');
  assert.match(out.text(), /blast login/);
  const hyai = tty();
  await main(['help'], { program: 'hyai', out: hyai, err: sink(), env: {} });
  assert.doesNotMatch(hyai.text(), /\x1b\[/);
  const piped = sink();
  await main(['help'], { program: 'blast', out: piped, err: sink(), env: {} });
  assert.doesNotMatch(piped.text(), /\x1b\[/);
  assert.match(piped.text(), /^blast /, 'a pipe gets the text only');
});
