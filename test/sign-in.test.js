import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { login } from '../src/commands/login.js';
import { models } from '../src/commands/models.js';
import { whoami } from '../src/commands/whoami.js';
import { config } from '../src/commands/config.js';
import { profilesFile } from '../src/profiles.js';
import { storeKey } from '../src/keystore.js';
import { configDir, configFile } from '../src/paths.js';
import { setSetting } from '../src/settings.js';
import { cleanup, fixtureRows, sink, tempEnv } from './helpers.js';

const work = 'https://work.example/v1';
const other = 'https://other.example/v1';

function fixture(t) {
  const env = tempEnv();
  t.after(() => cleanup(env));
  const file = profilesFile(env);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith('/models')) return Response.json({ data: fixtureRows() });
    return Response.json({ user: { name: 'Ada' }, keys: [] });
  };
  const io = { env, out: sink(), fetchImpl, readManaged: () => null, ask: async () => 'placeholder-work' };
  return { io, file, calls, profile: () => JSON.parse(fs.readFileSync(file, 'utf8')).profiles['work.example'] };
}

test('a pasted sign-in records only a short fingerprint alongside the address', async (t) => {
  const { io, file, profile } = fixture(t);
  await login(['--key', '-r', work], io);
  assert.equal(profile().base_url, work);
  assert.equal(profile().fingerprint, '57e448572649272a');
  assert.ok(!fs.readFileSync(file, 'utf8').includes('placeholder'));
});

test('retrying an interrupted switch keeps the previous profile key', async (t) => {
  const { io, file } = fixture(t);
  await login(['--key', '-r', work], io);
  io.ask = async () => 'placeholder-other';
  await login(['--key', '-r', other], io);
  // The slot already changed, but the last profiles write never landed.
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.active = 'work.example';
  data.keys['other.example'] = 'placeholder-other';
  fs.writeFileSync(file, JSON.stringify(data));
  await login(['--use', '2'], io);
  await login(['--use', '1'], io);
  assert.equal(await whoami([], io), 0);
});

for (const changed of [false, true]) {
  test('a legacy upgrade preserves a concurrent login ' + (changed ? 'to the same profile' : 'to another profile'), async (t) => {
    const { io, file } = fixture(t);
    setSetting('base_url', work, io.env);
    storeKey('placeholder-work', io.env);
    const before = JSON.stringify({ active: 'work.example', profiles: { 'work.example': { base_url: work } } });
    const data = changed
      ? { active: 'work.example', profiles: { 'work.example': { base_url: work, user: 'New owner' } }, keys: {} }
      : { active: 'other.example', profiles: { 'work.example': { base_url: work }, 'other.example': { base_url: other } },
          keys: { 'work.example': 'placeholder-work' } };
    fs.writeFileSync(file, JSON.stringify(data));
    // Only the first read predates the other terminal's login.
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (p, ...args) => {
      if (p !== file) return read(p, ...args);
      fs.readFileSync.mock.restore();
      return before;
    });
    await models(['--json'], io);
    if (!changed) data.profiles['work.example'].fingerprint = '57e448572649272a';
    assert.deepEqual(JSON.parse(read(file, 'utf8')), data);
  });
}

test('models and whoami work with read-only legacy settings', { skip: process.getuid?.() === 0 }, async (t) => {
  const { io, file, calls } = fixture(t);
  setSetting('base_url', work, io.env);
  storeKey('placeholder-work', io.env);
  const dir = configDir(io.env);
  fs.chmodSync(dir, 0o500);
  try {
    assert.equal(await models(['--json'], io), 0);
    assert.equal(await whoami([], io), 0);
    assert.deepEqual(calls, ['https://work.example/v1/models', 'https://work.example/api/me']);
    assert.ok(!fs.existsSync(file));
  } finally {
    fs.chmodSync(dir, 0o700);
  }
});

test('a legacy profile gets a fingerprint only on its own router, then detects a replaced file key', async (t) => {
  const { io, file, calls, profile } = fixture(t);
  setSetting('base_url', work, io.env);
  storeKey('placeholder-work', io.env);
  fs.writeFileSync(file, JSON.stringify({ active: 'work.example', profiles: { 'work.example': { base_url: work } } }));
  io.env.HYAI_BASE_URL = other;
  assert.equal(await whoami([], io), 1);
  assert.equal(calls.length, 0);
  assert.equal(profile().fingerprint, undefined);
  delete io.env.HYAI_BASE_URL;
  assert.equal(await whoami([], io), 0);
  assert.equal(profile().fingerprint, '57e448572649272a');
  storeKey('placeholder-other', io.env);
  await assert.rejects(models([], io), /hyai login --router https:\/\/work\.example\/v1/);
  assert.deepEqual(calls, ['https://work.example/api/me']);
});

test('a pre-profile install uses the saved address even when the shell points elsewhere', async (t) => {
  const { io, calls, profile } = fixture(t);
  setSetting('base_url', work, io.env);
  storeKey('placeholder-work', io.env);
  io.env.HYAI_BASE_URL = other;
  await config([], io);
  assert.equal(calls.length, 0);
  assert.match(io.out.text(), /hyai login --router https:\/\/other\.example\/v1/);
  delete io.env.HYAI_BASE_URL;
  await models([], io);
  assert.equal(profile().fingerprint, '57e448572649272a');
});

test('changing base_url in config cannot move a stored sign-in to another router', async (t) => {
  const { io, calls } = fixture(t);
  await login(['--key', '-r', work], io);
  calls.length = 0;
  await config(['set', 'base_url', other], io);
  await assert.rejects(models([], io), /hyai login --router https:\/\/other\.example\/v1/);
  assert.equal(calls.length, 0);
});

test('a leftover key after logout is not an install from before profiles', async (t) => {
  const { io, file, calls } = fixture(t);
  setSetting('base_url', other, io.env);
  storeKey('placeholder-work', io.env);
  fs.writeFileSync(file, JSON.stringify({
    active: null, profiles: { 'work.example': { base_url: work, fingerprint: '57e448572649272a' } },
  }));
  await assert.rejects(models([], io), /hyai login --router https:\/\/other\.example\/v1/);
  assert.equal(calls.length, 0);
});

test('a known key from another router cannot enrol as a legacy sign-in', async (t) => {
  const { io, file, calls } = fixture(t);
  setSetting('base_url', other, io.env);
  storeKey('placeholder-work', io.env);
  fs.writeFileSync(file, JSON.stringify({
    active: 'other.example',
    profiles: { 'work.example': { base_url: work, fingerprint: '57e448572649272a' }, 'other.example': { base_url: other } },
  }));
  await assert.rejects(models([], io), /hyai login --router https:\/\/other\.example\/v1/);
  assert.equal(calls.length, 0);
});

test('an older sign-in with a slash behind its address keeps working', async (t) => {
  for (const profiles of [null, { active: 'work.example', profiles: { 'work.example': { base_url: `${work}/` } } }]) {
    const { io, file, calls, profile } = fixture(t);
    storeKey('placeholder-work', io.env);
    fs.writeFileSync(configFile(io.env), JSON.stringify({ base_url: `${work}/` }));
    if (profiles) fs.writeFileSync(file, JSON.stringify(profiles));
    assert.equal(await whoami([], io), 0);
    assert.equal(profile().fingerprint, '57e448572649272a');
    assert.ok(calls.length > 0 && calls.every((url) => url.startsWith('https://work.example/')));
  }
});
