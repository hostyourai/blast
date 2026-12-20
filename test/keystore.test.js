import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { backend, deleteKey, describeSource, keyFile, resolveKey, storeKey } from '../src/keystore.js';
import { getSetting, loadSettings, setSetting, unsetSetting } from '../src/settings.js';
import { FAKE_KEY, cleanup, tempEnv } from './helpers.js';

const mode = (file) => fs.statSync(file).mode & 0o777;

// The key has a file of its own since 29 Nov 2026: config.json holds
// settings and can go into dotfiles, auth.json holds the secret, the way Claude Code
// (.credentials.json), Codex and Pi (auth.json) split them.
test('the key is stored in ~/.config/hyai/auth.json with mode 0600 in a 0700 directory, never in config.json', () => {
  const env = tempEnv();
  try {
    assert.equal(resolveKey(env), null);
    setSetting('model', 'a/b', env);
    assert.equal(storeKey(FAKE_KEY, env), 'file');

    const dir = path.join(env.HOME, '.config', 'hyai');
    const file = path.join(dir, 'auth.json');
    assert.equal(mode(file), 0o600);
    assert.equal(mode(dir), 0o700);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { api_key: FAKE_KEY });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')), { model: 'a/b' }, 'settings only');
    assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' });
    assert.equal(keyFile(env), file);
  } finally {
    cleanup(env);
  }
});

test('the file keeps mode 0600 when it already existed with wider permissions', () => {
  const env = tempEnv();
  try {
    const dir = path.join(env.HOME, '.config', 'hyai');
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'config.json'), '{"model":"a/b"}', { mode: 0o644 });
    fs.writeFileSync(path.join(dir, 'auth.json'), '{}', { mode: 0o644 });
    storeKey(FAKE_KEY, env);
    assert.equal(mode(path.join(dir, 'auth.json')), 0o600);
    assert.equal(mode(dir), 0o700);
    assert.equal(getSetting('model', env), 'a/b', 'settings survive a login');
  } finally {
    cleanup(env);
  }
});

test('HYAI_API_KEY wins over the stored key', () => {
  const env = tempEnv();
  try {
    storeKey(FAKE_KEY, env);
    const found = resolveKey({ ...env, HYAI_API_KEY: 'hyai-rt-FROM_ENV_PLACEHOLDER' });
    assert.deepEqual(found, { key: 'hyai-rt-FROM_ENV_PLACEHOLDER', source: 'env' });
  } finally {
    cleanup(env);
  }
});

test('logout removes the key and leaves the settings', () => {
  const env = tempEnv();
  try {
    setSetting('model', 'Qwen/Qwen3.8-27B', env);
    storeKey(FAKE_KEY, env);
    assert.deepEqual(deleteKey(env), ['file']);
    assert.equal(resolveKey(env), null);
    assert.equal(getSetting('model', env), 'Qwen/Qwen3.8-27B');
    assert.ok(!fs.existsSync(path.join(env.HOME, '.config', 'hyai', 'auth.json')), 'no empty auth file is left behind');
    assert.deepEqual(deleteKey(env), []);
  } finally {
    cleanup(env);
  }
});

test('XDG_CONFIG_HOME is respected', () => {
  const env = tempEnv();
  try {
    const xdg = path.join(env.HOME, 'xdg');
    storeKey(FAKE_KEY, { ...env, XDG_CONFIG_HOME: xdg });
    assert.ok(fs.existsSync(path.join(xdg, 'hyai', 'auth.json')));
    assert.ok(!fs.existsSync(path.join(env.HOME, '.config')));
  } finally {
    cleanup(env);
  }
});

test('something that is not a key is refused before anything is written', () => {
  const env = tempEnv();
  try {
    assert.throws(() => storeKey('short', env), /does not look like a router key/);
    assert.throws(() => storeKey('hyai-rt- with spaces', env), /does not look like a router key/);
    assert.ok(!fs.existsSync(path.join(env.HOME, '.config')));
  } finally {
    cleanup(env);
  }
});

test('the backend can be forced, and is the file outside macOS', () => {
  assert.equal(backend({ HYAI_KEYSTORE: 'file' }, 'darwin'), 'file');
  assert.equal(backend({}, 'linux'), 'file');
});

test('settings: defaults, set, unset, and the key is not a setting', () => {
  const env = tempEnv();
  try {
    // Telemetry is on by default for every agent (2 Nov 2026; the seat_* keys
    // of 25 Oct are aliases now). Its content level is off by default:
    // reporting must never carry prompts unless someone says so.
    assert.deepEqual(loadSettings(env), {
      model: null,
      small_model: null, subagent_models: 'off',
      base_url: 'https://hostyourai.com/api/v1',
      agent: 'opencode',
      telemetry: 'on',
    telemetry_content: 'off',
    org: null,
    environment: null,
    telemetry_url: null,
    // A seat holder never goes on pay as you go unasked (17 Dec 2026).
    pay_as_you_go_fallback: 'off',
    // Your own endpoint: none until login --endpoint sets one (17 Dec 2026).
    endpoint: null,
    // The tool output budgets: unset is on for Blast seat sessions only (17 Dec 2026).
    tool_budget: null,
    });
    setSetting('base_url', 'https://hostyourai.com/api/v1/', env);
    assert.equal(getSetting('base_url', env), 'https://hostyourai.com/api/v1');
    unsetSetting('base_url', env);
    assert.equal(getSetting('base_url', env), 'https://hostyourai.com/api/v1');
    assert.throws(() => getSetting('api_key', env), /Unknown setting/);
    assert.throws(() => setSetting('api_key', FAKE_KEY, env), /Unknown setting/);
    assert.throws(() => setSetting('base_url', 'http://example.com/v1', env), /https/);
    assert.equal(loadSettings({ ...env, HYAI_BASE_URL: 'http://127.0.0.1:9/api/v1' }).base_url, 'http://127.0.0.1:9/api/v1');
  } finally {
    cleanup(env);
  }
});

// An install from before the split has the key as api_key inside config.json.
function legacyInstall(env, extra = {}) {
  const dir = path.join(env.HOME, '.config', 'hyai');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ model: 'a/b', api_key: FAKE_KEY, base_url: 'https://acme.route.hostyourai.com/v1', ...extra }), { mode: 0o600 });
  return { dir, config: path.join(dir, 'config.json'), auth: path.join(dir, 'auth.json') };
}

test('a key from before the split is still read, and moves to auth.json on that first read', () => {
  const env = tempEnv();
  try {
    const { config, auth } = legacyInstall(env);
    assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' });
    assert.deepEqual(JSON.parse(fs.readFileSync(auth, 'utf8')), { api_key: FAKE_KEY });
    assert.equal(mode(auth), 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), { model: 'a/b', base_url: 'https://acme.route.hostyourai.com/v1' }, 'every other setting stays');
    assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' }, 'and it is read from auth.json afterwards');
  } finally {
    cleanup(env);
  }
});

test('a login on an install from before the split leaves no key in config.json', () => {
  const env = tempEnv();
  try {
    const { config, auth } = legacyInstall(env);
    const fresh = 'hyai-rt-ANOTHER_PLACEHOLDER';
    assert.equal(storeKey(fresh, env), 'file');
    assert.deepEqual(JSON.parse(fs.readFileSync(auth, 'utf8')), { api_key: fresh });
    assert.ok(!('api_key' in JSON.parse(fs.readFileSync(config, 'utf8'))));
    assert.equal(getSetting('model', env), 'a/b');
    assert.deepEqual(resolveKey(env), { key: fresh, source: 'file' });
  } finally {
    cleanup(env);
  }
});

// Review of !1876 (29 Nov 2026): a stale key left in config.json (an older hyai, an interrupted
// login) went over a good auth.json on every read. Only the first move moves; after that
// auth.json wins and the copy between the settings goes, said in one line.
test('a key in config.json that differs from auth.json: auth.json wins, the other is removed with one line on stderr', () => {
  const env = tempEnv();
  const said = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk) => { said.push(String(chunk)); return true; };
  try {
    const { config, auth } = legacyInstall(env);
    const good = 'hyai-rt-AUTH_FILE_PLACEHOLDER';
    fs.writeFileSync(auth, JSON.stringify({ api_key: good }), { mode: 0o600 });
    assert.deepEqual(resolveKey(env), { key: good, source: 'file' });
    assert.deepEqual(JSON.parse(fs.readFileSync(auth, 'utf8')), { api_key: good });
    assert.ok(!('api_key' in JSON.parse(fs.readFileSync(config, 'utf8'))));
    assert.equal(getSetting('model', env), 'a/b');
    assert.equal(said.length, 1, said.join(''));
    assert.match(said[0], /config\.json.*auth\.json/);
    assert.ok(!said[0].includes(FAKE_KEY) && !said[0].includes(good), 'no key on stderr');
    assert.deepEqual(resolveKey(env), { key: good, source: 'file' });
    assert.equal(said.length, 1, 'said once');
  } finally {
    process.stderr.write = write;
    cleanup(env);
  }
});

test('the same key in both files: the copy between the settings is removed', () => {
  const env = tempEnv();
  try {
    const { config, auth } = legacyInstall(env);
    fs.writeFileSync(auth, JSON.stringify({ api_key: FAKE_KEY }), { mode: 0o600 });
    assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' });
    assert.ok(!('api_key' in JSON.parse(fs.readFileSync(config, 'utf8'))));
    assert.equal(keyFile(env), auth);
  } finally {
    cleanup(env);
  }
});

test('a folder somebody made read-only is left as it is on a read: the key works from config.json', { skip: process.getuid && process.getuid() === 0 }, () => {
  const env = tempEnv();
  const dir = path.join(env.HOME, '.config', 'hyai');
  try {
    const { config, auth } = legacyInstall(env);
    fs.chmodSync(dir, 0o500);
    assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' });
    assert.equal(mode(dir), 0o500, 'reading the key never opens up a folder');
    assert.ok(!fs.existsSync(auth));
    assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).api_key, FAKE_KEY);
    assert.equal(keyFile(env), config);
    assert.match(describeSource('file', env), /config\.json/);
    assert.doesNotMatch(describeSource('file', env), /auth file \(/);
  } finally {
    fs.chmodSync(dir, 0o700);
    cleanup(env);
  }
});

test('a config.json that is a link (dotfiles) stays a link: hyai writes through to the file behind it', () => {
  const env = tempEnv();
  try {
    const dir = path.join(env.HOME, '.config', 'hyai');
    const dotfiles = path.join(env.HOME, 'dotfiles');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(dotfiles);
    const target = path.join(dotfiles, 'hyai-config.json');
    fs.writeFileSync(target, JSON.stringify({ model: 'a/b', api_key: FAKE_KEY }));
    const config = path.join(dir, 'config.json');
    fs.symlinkSync(target, config);

    assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' });
    assert.ok(fs.lstatSync(config).isSymbolicLink(), 'still a link after the key moved');
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { model: 'a/b' });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8')), { api_key: FAKE_KEY });

    setSetting('agent', 'codex', env);
    assert.ok(fs.lstatSync(config).isSymbolicLink(), 'still a link after hyai config set');
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { model: 'a/b', agent: 'codex' });
  } finally {
    cleanup(env);
  }
});

test('an empty or broken auth.json next to a working key in config.json does not stop anything', () => {
  for (const text of ['', '{nope', '[]']) {
    const env = tempEnv();
    try {
      const { auth } = legacyInstall(env);
      fs.writeFileSync(auth, text);
      assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' }, JSON.stringify(text));
      assert.deepEqual(JSON.parse(fs.readFileSync(auth, 'utf8')), { api_key: FAKE_KEY }, 'and the move repaired it');
    } finally {
      cleanup(env);
    }
  }
});

// Review of !1876: behind a link hyai cannot tell whose file it writes or keep it 0600, so it
// reads a key through a link (a secret store) and never writes or empties one.
test('an auth.json that is a link is read, and hyai refuses to write a key through it or empty it', () => {
  const env = tempEnv();
  try {
    const dir = path.join(env.HOME, '.config', 'hyai');
    const store = path.join(env.HOME, 'secrets');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(store);
    const target = path.join(store, 'hyai-auth.json');
    fs.writeFileSync(target, JSON.stringify({ api_key: FAKE_KEY }), { mode: 0o644 });
    const auth = path.join(dir, 'auth.json');
    fs.symlinkSync(target, auth);
    assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' });
    assert.throws(() => storeKey('hyai-rt-ANOTHER_PLACEHOLDER', env), /auth\.json is a link; hyai will not write a key through it/);
    assert.throws(() => deleteKey(env), /auth\.json is a link/);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { api_key: FAKE_KEY }, 'the file behind it is untouched');
    assert.equal(mode(target), 0o644);
    assert.ok(fs.lstatSync(auth).isSymbolicLink());

    // a link to a file that is not JSON: logout does not write {} over it
    fs.writeFileSync(target, 'KEY=managed-by-something-else\n');
    assert.throws(() => deleteKey(env), /auth\.json is a link/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'KEY=managed-by-something-else\n');
  } finally {
    cleanup(env);
  }
});

test('an auth.json linked to a missing file gets no key written behind it: the key from before the split keeps working where it is', () => {
  const env = tempEnv();
  try {
    const { config, auth } = legacyInstall(env);
    const missing = path.join(env.HOME, 'elsewhere', 'auth.json');
    fs.symlinkSync(missing, auth);
    assert.deepEqual(resolveKey(env), { key: FAKE_KEY, source: 'file' });
    assert.ok(!fs.existsSync(missing), 'nothing written behind the link');
    assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).api_key, FAKE_KEY, 'not removed before it is safe in auth.json');
    assert.equal(keyFile(env), config);
    assert.throws(() => storeKey(FAKE_KEY, env), /auth\.json is a link/);
    assert.ok(!fs.existsSync(missing));
  } finally {
    cleanup(env);
  }
});

test('the key file is written through a temporary file of its own: a name somebody put there first is never followed', () => {
  const env = tempEnv();
  try {
    const dir = path.join(env.HOME, '.config', 'hyai');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const foreign = path.join(env.HOME, 'foreign.txt');
    fs.writeFileSync(foreign, 'not yours\n', { mode: 0o644 });
    fs.symlinkSync(foreign, path.join(dir, `auth.json.${process.pid}.tmp`));
    storeKey(FAKE_KEY, env);
    assert.equal(fs.readFileSync(foreign, 'utf8'), 'not yours\n');
    const auth = path.join(dir, 'auth.json');
    assert.ok(!fs.lstatSync(auth).isSymbolicLink());
    assert.equal(mode(auth), 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(auth, 'utf8')), { api_key: FAKE_KEY });
    assert.ok(!fs.readdirSync(dir).some((n) => n.endsWith('.tmp') && n !== `auth.json.${process.pid}.tmp`), 'no temporary file left');
  } finally {
    cleanup(env);
  }
});

test('the key\'s file is named by its real path', () => {
  const env = tempEnv();
  try {
    const xdg = { ...env, XDG_CONFIG_HOME: path.join(env.HOME, 'xdg') };
    storeKey(FAKE_KEY, xdg);
    assert.match(describeSource('file', xdg), /your hyai auth file \(~\/xdg\/hyai\/auth\.json\)/);
    storeKey(FAKE_KEY, env);
    assert.match(describeSource('file', env), /your hyai auth file \(~\/\.config\/hyai\/auth\.json\)/);
  } finally {
    cleanup(env);
  }
});

test('logout clears auth.json and a key left in config.json', () => {
  const env = tempEnv();
  try {
    const { config, auth } = legacyInstall(env);
    fs.writeFileSync(auth, JSON.stringify({ api_key: FAKE_KEY }), { mode: 0o600 });
    assert.deepEqual(deleteKey(env), ['file']);
    assert.ok(!fs.existsSync(auth));
    assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), { model: 'a/b', base_url: 'https://acme.route.hostyourai.com/v1' });
    assert.equal(resolveKey(env), null);
  } finally {
    cleanup(env);
  }
});

test('an auth.json that is not JSON says which file to fix, and names the auth file as the source', () => {
  const env = tempEnv();
  try {
    const dir = path.join(env.HOME, '.config', 'hyai');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'auth.json'), '{nope');
    assert.throws(() => resolveKey(env), /auth\.json is not valid JSON/);
    assert.match(describeSource('file'), /auth\.json/);
  } finally {
    cleanup(env);
  }
});
