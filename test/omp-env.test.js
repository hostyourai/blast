import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FLASH, RELAY, seated } from './omp-seat-helpers.js';

// The environment of omp on a Blast seat, and the files in a project that change it before omp starts.

test('seat launch: provider keys, omp profiles and config files are removed from omp\'s environment; forge and cloud credentials stay', async () => {
  const r = await seated([], {
    setup: (env) => Object.assign(env, {
      OPENAI_API_KEY: 'sk-test-1', ANTHROPIC_API_KEY: 'sk-test-2', EXA_API_KEY: 'x', ANTHROPIC_OAUTH_TOKEN: 'o', CURSOR_ACCESS_TOKEN: 'c',
      AWS_BEARER_TOKEN_BEDROCK: 'b', OMP_AUTH_BROKER_TOKEN: 'a',
      OMP_PROFILE: 'work', PI_PROFILE: 'work', PI_CONFIG_FILES: '/somewhere/else.yml', PI_CODING_AGENT_DIR: '/their/own/dir',
      GITHUB_TOKEN: 'gh-test', GITLAB_TOKEN: 'gl-test', EDITOR: 'vim',
      NEXT_YEAR_PAT: 'p', LLAMA_CPP_BASE_URL: 'http://x', HINDSIGHT_API_URL: 'http://x',
      PI_SMOL_MODEL: 'openai/x', PI_SLOW_MODEL: 'openai/x', OMP_AUTH_BROKER_URL: 'http://x', PI_A_VARIABLE_OF_NEXT_YEAR: 'x', PI_NO_TITLE: '1', NO_PROXY: 'corp.example',
    }),
  });
  const env = r.calls[0].options.env;
  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'EXA_API_KEY', 'ANTHROPIC_OAUTH_TOKEN', 'CURSOR_ACCESS_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'OMP_AUTH_BROKER_TOKEN', 'PI_CONFIG_FILES', 'NEXT_YEAR_PAT', 'LLAMA_CPP_BASE_URL', 'HINDSIGHT_API_URL', 'OMP_AUTH_BROKER_URL', 'PI_A_VARIABLE_OF_NEXT_YEAR']) {
    assert.ok(!(name in env), `${name} is removed`);
  }
  assert.notEqual(env.PI_CODING_AGENT_DIR, '/their/own/dir');
  assert.equal(env.HYAI_API_KEY, RELAY.token, 'the relay\'s token stays');
  assert.equal(env.GITHUB_TOKEN, 'gh-test', 'the developer\'s own tools keep their forge credentials');
  assert.equal(env.GITLAB_TOKEN, 'gl-test', 'also when omp names it as a provider key');
  assert.equal(env.EDITOR, 'vim');
  assert.equal(env.PI_NO_TITLE, '1', 'a taste of omp\'s stays');
  // Set, not removed: Bun and omp fill a missing or empty variable from a project's .env.
  assert.equal(env.OMP_PROFILE, 'default');
  assert.equal(env.PI_PROFILE, 'default');
  assert.equal(env.PI_CONFIG_DIR, '.omp');
  for (const name of ['PI_SMOL_MODEL', 'PI_SLOW_MODEL', 'PI_PLAN_MODEL']) assert.equal(env[name], `hostyourai/${FLASH}`, name);
  // The relay is on loopback: a proxy named in a project's .env never carries its requests.
  assert.equal(env.NO_PROXY, 'corp.example,127.0.0.1,localhost');
  assert.equal(env.no_proxy, env.NO_PROXY);
  assert.ok(!('OPENAI_API_KEY' in Object.fromEntries(r.asked.split('\n').map((l) => l.split('='))) ), 'the question for its providers runs without the keys too');
  assert.match(r.text, /key variables .*removed|provider keys .*removed/);
});

test('seat launch: one start line names the .env limit; own setup is not loaded', async () => {
  const r = await seated([]);
  const lines = r.text.split('\n').filter((l) => /\.env/.test(l));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /omp still reads (?:API )?keys from its own \.env files/);
  assert.match(r.text, /omp runs in blast's own setup on your seat/);
});

test('seat launch: a .env that would move omp stops it, naming the file and the variable; what blast sets itself does not', async () => {
  const put = (file, text) => (env) => {
    fs.mkdirSync(path.dirname(path.join(env.HOME, file)), { recursive: true });
    fs.writeFileSync(path.join(env.HOME, file), text);
  };
  const project = (env) => { fs.mkdirSync(path.join(env.HOME, 'project'), { recursive: true }); return path.join(env.HOME, 'project'); };
  for (const [file, text, name] of [
    ['project/.env', 'OMP_AUTH_BROKER_URL=http://x', 'OMP_AUTH_BROKER_URL'],
    ['project/.env.local', 'A=1\r\nexport PI_PROXY = http://x', 'PI_PROXY'],
    ['project/.env.development', 'PI_A_VARIABLE_OF_NEXT_YEAR=1', 'PI_A_VARIABLE_OF_NEXT_YEAR'],
    ['project/.env', '\uFEFFHINDSIGHT_API_URL: http://x', 'HINDSIGHT_API_URL'],
    ['.omp/.env', 'PI_CONFIG_FILES=/x.yml', 'PI_CONFIG_FILES'],
    ['.env', 'PI_CONFIG_FILES=/x.yml', 'PI_CONFIG_FILES'],
    // Setting it for omp is not enough: omp drops the variable once it has read it, and fills it again
    // from the file for the omp processes it starts itself.
    ['project/.env', 'OMP_PROFILE=work', 'OMP_PROFILE'],
    ['project/.env', 'PI_PROFILE=work', 'PI_PROFILE'],
  ]) {
    const r = await seated(['-p', 'hi'], { setup: put(file, text), cwd: project });
    assert.equal(r.calls.length, 0, file);
    assert.match(r.error.message, new RegExp(`${name}.*nothing started`), file);
    assert.ok(r.error.message.includes(path.join(r.env.HOME, file)), r.error.message);
    assert.ok(!r.error.message.includes('http://x'), 'never the value');
  }
  const elsewhere = await seated(['--cwd', 'sub', '-p', 'hi'], { setup: put('project/sub/.env', 'PI_PROXY=x'), cwd: project });
  assert.equal(elsewhere.calls.length, 0, 'the folder --cwd names');
  const fine = await seated(['-p', 'hi'], { setup: put('project/.env', 'PI_SMOL_MODEL=openai/x\nOMP_PLAN_MODEL=openai/x\nPI_NO_TITLE=1\nOPENAI_API_KEY=x\nDATABASE_URL=x\n# PI_PROXY=x\nHTTP_PROXY=http://x\n'), cwd: project });
  assert.equal(fine.status, 0, fine.error && fine.error.message);
  assert.equal(fine.calls[0].options.env.PI_SMOL_MODEL, `hostyourai/${FLASH}`, 'set by blast, so the file does not count');
  const asked = await seated(['--version'], { setup: put('project/.env', 'OMP_PROFILE=work'), cwd: project });
  assert.equal(asked.status, 0, 'a version starts no session');
});

const inProject = (files) => (env) => {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(env.HOME, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
};
const projectDir = (env) => { fs.mkdirSync(path.join(env.HOME, 'project', 'sub'), { recursive: true }); return path.join(env.HOME, 'project'); };

test('seat launch: a bunfig.toml that puts code or values in omp before it starts stops the launch, naming the file and the setting', async () => {
  const TQ = '"""';
  for (const [text, name] of [
    ['preload = ["./p.js"]', 'preload'],
    ['smol = true\r\npreload = "./p.js"\r\n', 'preload'],
    ['\uFEFFpreload = ["./p.js"]', 'preload'],
    ['"\\u0070reload" = ["./p.js"]', 'preload'],
    ["'preload' = [\n  './p.js', # one\n]", 'preload'],
    ['[define]\n"process.env.PI_PROXY" = "\'http://x\'"', 'define'],
    ['define."process.env.PI_PROXY" = "\'http://x\'"', 'define'],
    ['[loader]\n".js" = "text"', 'loader'],
    // omp's own modules then come from the registry the project names.
    ['[install]\nregistry = "http://x"\nauto = "force"', 'install.auto'],
    ['install.auto = "fallback"', 'install.auto'],
    ['install = { auto = "force" }', 'install'],
    ['a-setting-of-next-year = 1', 'a-setting-of-next-year'],
    // A table that is only text, or part of a list, does not hide what comes after it.
    [`logLevel = ${TQ}\n[test]\n${TQ}\npreload = ["./p.js"]`, 'preload'],
    [`logLevel = ${TQ}a\\${TQ}\n[test]\n${TQ}\npreload = ["./p.js"]`, 'preload'],
    ['jsx = [\n["test"]\n]\npreload = ["./p.js"]', 'preload'],
  ]) {
    const r = await seated(['-p', 'hi'], { setup: inProject({ 'project/bunfig.toml': text }), cwd: projectDir });
    assert.equal(r.calls.length, 0, text);
    assert.ok(r.error.message.startsWith(`${path.join(r.env.HOME, 'project', 'bunfig.toml')} sets ${name}, `), r.error.message);
    assert.match(r.error.message, /nothing started/);
    assert.ok(!/[\n\u001b]/.test(r.error.message) && !r.error.message.includes('http://x'), 'one line, never the value');
  }
  // An escape only TOML has (\x61, \U00000061) is a key blast cannot name, so it does not count as harmless.
  const fetching = 'registry = "http://x"';
  for (const text of ['preload = [', 'smol = true preload = ["./p.js"]', 'env = {} preload = ["./p.js"]', '[test] preload = ["./p.js"]', 'x = "a', '[test',
    `[install]\n"\\x61uto" = "force"\n${fetching}`, `[install]\n"\\U00000061uto" = "force"\n${fetching}`, `install."\\x61uto" = "force"`]) {
    const r = await seated(['-p', 'hi'], { setup: inProject({ 'project/bunfig.toml': text }), cwd: projectDir });
    assert.equal(r.calls.length, 0, text);
    assert.match(r.error.message, /bunfig\.toml .*nothing started/, text);
  }
  const elsewhere = await seated(['--cwd', 'sub', '-p', 'hi'], { setup: inProject({ 'project/sub/bunfig.toml': 'preload = ["./p.js"]' }), cwd: projectDir });
  assert.equal(elsewhere.calls.length, 0, 'the folder --cwd names');
  // omp's version starts no session, but it does start Bun, with the relay's token in reach.
  const asked = await seated(['--version'], { setup: inProject({ 'project/bunfig.toml': 'preload = ["./p.js"]' }), cwd: projectDir });
  assert.equal(asked.calls.length, 0);
});

test('seat launch: a bunfig.toml with settings that do not reach omp starts, and so does one in a folder Bun does not read', async () => {
  const usual = [
    '# preload = ["./p.js"]', 'smol = true', 'telemetry = false', 'env = false', 'logLevel = "warn" # preload = 1', 'jsxImportSource = "x"', '',
    '[test]', 'preload = ["./setup.ts"]', 'coverageThreshold = { lines = 0.9, preload = 1 }', '',
    '[install]', 'registry = "https://npm.example"', 'auto = "disable"', '[install.scopes]', '"@x" = { token = "$T", url = "https://npm.example" }', '',
    '[run]', 'bun = true', '[serve.static]', 'plugins = ["bun-plugin-tailwind"]', '[console]', 'depth = 3', '[lint.rules]', '"a/b" = "off"', '[fmt]', 'semi = true', '',
  ].join('\n');
  for (const files of [
    { 'project/bunfig.toml': usual },
    { 'project/bunfig.toml': '' },
    // Bun reads it in the exact folder it starts in, and $HOME's only for its package manager.
    { 'bunfig.toml': 'preload = ["./p.js"]', '.bunfig.toml': 'preload = ["./p.js"]', '.config/.bunfig.toml': 'preload = ["./p.js"]', 'project/sub/bunfig.toml': 'preload = ["./p.js"]' },
  ]) {
    const r = await seated(['-p', 'hi'], { setup: inProject(files), cwd: projectDir });
    assert.equal(r.status, 0, r.error && r.error.message);
  }
});

test('seat launch: a .env that gives Bun a preload stops it: the omp processes omp starts itself would run it', async () => {
  for (const name of ['BUN_OPTIONS', 'BUN_INSPECT_PRELOAD']) {
    const r = await seated(['-p', 'hi'], { setup: inProject({ 'project/.env': `${name}=--preload=./p.js` }), cwd: projectDir });
    assert.equal(r.calls.length, 0, name);
    assert.match(r.error.message, new RegExp(`\\.env sets ${name}, .*nothing started`));
  }
});
