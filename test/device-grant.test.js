import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserLogin } from '../src/device-login.js';
import { sink } from './helpers.js';

// Review of the unlimited Blast CLI (17 Dec 2026), principle 7: the device grant is read strictly.
// No browser opens on an answer without a real code, a lifetime of 0 is not ten minutes, and the
// last poll is before the code expires, never at that moment.

const BASE = 'https://hostyourai.com/api/v1';

/** A router whose /code answers `grant` (a 200) and whose /token keeps saying "pending"; a clock that sleeps. */
function router(grant, { status = 200 } = {}) {
  let t = 0;
  const polls = [];
  const sleeps = [];
  const opened = [];
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/code')) return { ok: status === 200, status, json: async () => grant };
    polls.push(t);
    return { ok: false, status: 400, json: async () => ({ error: { code: 'authorization_pending' } }) };
  };
  const io = { out: sink(), fetchImpl, openUrl: (u) => { opened.push(u); return true; }, sleep: async (ms) => { sleeps.push(ms); t += ms; }, now: () => t, hostname: 'test-host' };
  return { io, polls, sleeps, opened };
}

test('an answer without a real code opens no browser: no user_code, an empty one, no device_code, null', async () => {
  for (const grant of [{ device_code: 'hyd-PLACEHOLDER', expires_in: 600 }, { device_code: 'hyd-PLACEHOLDER', user_code: '', expires_in: 600 }, { device_code: 'hyd-PLACEHOLDER', user_code: 42, expires_in: 600 }]) {
    const r = router(grant);
    await assert.rejects(browserLogin(BASE, r.io), /sign-in answer/, JSON.stringify(grant));
    assert.deepEqual(r.opened, []);
  }
  for (const grant of [null, {}, { user_code: 'BCDF-GHJK' }, 'text']) {
    const r = router(grant);
    assert.equal(await browserLogin(BASE, r.io), null, 'a router without browser sign-in');
    assert.deepEqual(r.opened, []);
  }
});

test('a lifetime or interval that is no positive number is refused before the browser opens', async () => {
  for (const extra of [{ expires_in: 0 }, { expires_in: -5 }, { expires_in: 'soon' }, { expires_in: 600, interval: 0 }, { expires_in: 600, interval: -1 }]) {
    const r = router({ device_code: 'hyd-PLACEHOLDER', user_code: 'BCDF-GHJK', ...extra });
    await assert.rejects(browserLogin(BASE, r.io), /sign-in answer/, JSON.stringify(extra));
    assert.deepEqual(r.opened, []);
  }
});

test('the last poll is before the code expires: none at the deadline, and the wait never runs past it', async () => {
  const same = router({ device_code: 'hyd-PLACEHOLDER', user_code: 'BCDF-GHJK', expires_in: 5, interval: 5 });
  await assert.rejects(browserLogin(BASE, same.io), /expired/);
  assert.deepEqual(same.polls, [], 'expires_in equal to the interval: the first poll would be at the deadline');
  const short = router({ device_code: 'hyd-PLACEHOLDER', user_code: 'BCDF-GHJK', expires_in: 7, interval: 5 });
  await assert.rejects(browserLogin(BASE, short.io), /expired/);
  assert.deepEqual(short.polls, [5000]);
  assert.deepEqual(short.sleeps, [5000, 2000], 'the last wait is what is left');
});

// Walking the Blast journey (hardening, 19 Dec 2026): the approval page on HostYourAI asks for no
// team, so "choose the team and approve" sent a new buyer looking for a step that is not there. A
// router of a company's own does ask for one; the line says so only as an "if".
test('the line under the address says to approve, and to choose a team only if the page asks', async () => {
  const r = router({ device_code: 'dev-1', user_code: 'ABCD-EFGH', expires_in: 10, interval: 5 });
  await assert.rejects(browserLogin(BASE, r.io), /expired/);
  const text = r.io.out.text();
  assert.match(text, /Check that it shows the code ABCD-EFGH, sign in if asked and approve/);
  assert.match(text, /if the page asks for one/);
  assert.doesNotMatch(text, /choose the team and approve/);
});
