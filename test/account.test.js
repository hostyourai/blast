import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fetchAccount, describeAccount } from '../src/account.js';
import { config } from '../src/commands/config.js';
import { whoami } from '../src/commands/whoami.js';
import { doctor } from '../src/commands/doctor.js';
import { parse } from '../src/cli.js';
import { storeKey } from '../src/keystore.js';
import { setSetting } from '../src/settings.js';
import { FAKE_KEY, cleanup, mockRouter, sink, tempEnv } from './helpers.js';

const OWN_KEY = 'hyr-REPLACE_ME_PLACEHOLDER';

/** Lets local requests through and answers 404 for anything else (the update check). */
const localOnly = (url, opts) => (String(url).startsWith('http://127.0.0.1')
  ? globalThis.fetch(url, opts)
  : Promise.resolve(new Response('{}', { status: 404 })));

/** GET /api/me of hyai-route for a team key: the key's owner, its one team and the key itself. */
const TEAM_ME = {
  user: { id: 'usr_1', name: 'Ada Lovelace', role: 'member' },
  teams: [{ id: 'team_1', name: 'Frontend Engineering', role: 'owner', router: 'Frontend Engineering models', eu_only: true, members: 4 }],
  keys: [{ id: 'key_1', name: 'laptop', prefix: 'hyr-AbCdEf', access: { team: 'Frontend Engineering', router: null, seat: 'open', codex_seat: 'open' } }],
  month: '2026-11',
};

function fakeAgent(env) {
  const binDir = path.join(env.HOME, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const bin = path.join(binDir, 'opencode');
  fs.writeFileSync(bin, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
  return bin;
}

test('fetchAccount: a team key on an own router gives account, team, role, route and key', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY, me: TEAM_ME });
  try {
    const a = await fetchAccount(router.baseUrl, OWN_KEY);
    assert.deepEqual(a, {
      user: 'Ada Lovelace',
      team: 'Frontend Engineering',
      team_id: 'team_1',
      role: 'owner',
      route: 'Frontend Engineering models',
      eu_only: true,
      key: { name: 'laptop', prefix: 'hyr-AbCdEf' },
    });
  } finally {
    await router.close();
  }
});

test('fetchAccount: a personal key (several keys back) has no team', async () => {
  const me = { ...TEAM_ME, keys: [TEAM_ME.keys[0], { id: 'key_2', name: 'ci', prefix: 'hyr-XyZ', access: { team: null } }] };
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY, me });
  try {
    const a = await fetchAccount(router.baseUrl, OWN_KEY);
    assert.equal(a.user, 'Ada Lovelace');
    assert.equal(a.team, null);
    assert.equal(a.key, null);
  } finally {
    await router.close();
  }
});

test('fetchAccount: null when the router cannot say, and the HostYourAI router is never asked', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY });
  try {
    assert.equal(await fetchAccount(router.baseUrl, OWN_KEY), null, 'an older router without /api/me');
  } finally {
    await router.close();
  }
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    return new Response('{}', { status: 200 });
  };
  assert.equal(await fetchAccount('https://hostyourai.com/api/v1', FAKE_KEY, { fetchImpl }), null);
  assert.deepEqual(seen, []);
  assert.equal(await fetchAccount('http://127.0.0.1:1/v1', OWN_KEY, { timeoutMs: 500 }), null, 'unreachable');
});

test('describeAccount: one aligned line per fact', () => {
  const text = describeAccount({ user: 'Ada Lovelace', team: 'Frontend Engineering', role: 'owner', route: 'Frontend Engineering models', eu_only: true, key: { name: 'laptop', prefix: 'hyr-AbCdEf' } });
  assert.match(text, /^account = Ada Lovelace$/m);
  assert.match(text, /^team {4}= Frontend Engineering \(owner\)$/m);
  assert.match(text, /^route {3}= Frontend Engineering models, EU only$/m);
  assert.match(text, /^key {5}= laptop \(hyr-AbCdEf\.\.\.\)$/m);
  const personal = describeAccount({ user: 'Ada Lovelace', team: null, role: null, route: null, eu_only: false, key: null });
  assert.match(personal, /^team {4}= none \(a personal key, it follows no team route\)$/m);
});

test('hyai config shows the team from the router above the local settings', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY, me: TEAM_ME });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(OWN_KEY, env);
    const out = sink();
    assert.equal(await config([], { env, out, fetchImpl: localOnly }), 0);
    const text = out.text();
    assert.match(text, /^From your router \(127\.0\.0\.1:\d+\)$/m);
    assert.match(text, /^team {4}= Frontend Engineering \(owner\)$/m);
    assert.match(text, /^Settings on this computer$/m);
    assert.ok(text.indexOf('team    =') < text.indexOf('model ='), 'router facts come first');
    assert.ok(!text.includes(OWN_KEY), 'the key itself is never printed');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai config marks a model the router does not serve and says what starts instead', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY, me: TEAM_ME });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(OWN_KEY, env);
    await config(['set', 'model', 'acme/retired-model'], { env, out: sink() });
    const out = sink();
    await config([], { env, out, fetchImpl: localOnly });
    assert.match(out.text(), /^model = acme\/retired-model\n {4}Not used now: this router does not serve it\. hyai starts on \S+\. Clear it: hyai config unset model$/m);

    // A model the router knows but cannot start now (cold) says so instead.
    await config(['set', 'model', 'hyai/loes-large'], { env, out: sink() });
    const cold = sink();
    await config([], { env, out: cold, fetchImpl: localOnly });
    assert.match(cold.text(), /^model = hyai\/loes-large\n {4}Not used now: it is not usable right now\. hyai starts on \S+\./m);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai config without a key or router answer still shows the settings, and get <key> never calls out', async () => {
  const env = tempEnv();
  try {
    const out = sink();
    const fetchImpl = async () => {
      throw new Error('no network in this test');
    };
    assert.equal(await config([], { env, out, fetchImpl }), 0);
    assert.match(out.text(), /^Not signed in: hyai login$/m);
    assert.match(out.text(), /^agent = opencode$/m);
  } finally {
    cleanup(env);
  }
});

test('hyai whoami prints the router facts, and fails plainly when the router cannot say', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY, me: TEAM_ME });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(OWN_KEY, env);
    const out = sink();
    assert.equal(await whoami([], { env, out, fetchImpl: localOnly }), 0);
    assert.match(out.text(), /^account = Ada Lovelace$/m);
    assert.match(out.text(), /^router {2}= http:\/\/127\.0\.0\.1:\d+\/v1$/m);
  } finally {
    cleanup(env);
    await router.close();
  }

  const env2 = tempEnv();
  try {
    storeKey(FAKE_KEY, env2);
    const out = sink();
    assert.equal(await whoami([], { env: env2, out, fetchImpl: async () => { throw new Error('offline'); } }), 1);
    assert.match(out.text(), /HostYourAI router does not report a team/);
    assert.ok(!/^seat/m.test(out.text()));
  } finally {
    cleanup(env2);
  }
  assert.equal(parse(['whoami']).command, 'whoami');
});

test('hyai whoami on HostYourAI lists the Blast seats of the key, each with its own allowance as the router gave it', async () => {
  const seats = [
    { id: 8, tier: { id: 'dsflash', name: 'DeepSeek Flash' }, status: 'active', models: ['deepseek-ai/DeepSeek-V4.1-Flash'], allowance: { used_tokens: 62_400_000, limit_tokens: 100_000_000, exhausted: false } },
    { id: 12, tier: { id: 'kimi', name: 'Kimi' }, status: 'active', models: ['moonshotai/Kimi-K3'], allowance: { display: '38% used this week', exhausted: true } },
  ];
  const router = await mockRouter({ blast: { kind: 'payg', models: seats.flatMap((s) => s.models), seats } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    const out = sink();
    assert.equal(await whoami([], { env, out }), 0, 'the router said what this key has');
    assert.match(out.text(), /^seat {4}= DeepSeek Flash \| deepseek-ai\/DeepSeek-V4\.1-Flash \| active \| 62\.4M of 100M tokens$/m);
    assert.match(out.text(), /^seat {4}= Kimi \| moonshotai\/Kimi-K3 \| active \| 38% used this week$/m, 'no slow lane any more (Blast unlimited, 17 Dec 2026)');
    assert.match(out.text(), /These models run on a seat in a coding session \(hyai run <agent>\), prepaid; any other model is pay as you go from your credits\./);
    assert.ok(!out.text().includes(FAKE_KEY));
    assert.deepEqual(router.seen.map((r) => `${r.method} ${r.url}`), ['GET /api/v1/blast/me'], 'one read, nothing started');
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai doctor names the team of the key', async () => {
  const router = await mockRouter({ prefix: '/v1', acceptKey: OWN_KEY, me: TEAM_ME });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl });
  try {
    setSetting('base_url', router.baseUrl, env);
    storeKey(OWN_KEY, env);
    env.HYAI_AGENT_BIN = fakeAgent(env);
    const out = sink();
    assert.equal(await doctor([], { env, out, fetchImpl: localOnly }), 0, out.text());
    assert.match(out.text(), /^pass {2}Team: Frontend Engineering \(owner\), key laptop, route Frontend Engineering models$/m);
  } finally {
    cleanup(env);
    await router.close();
  }
});
