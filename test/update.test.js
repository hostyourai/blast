import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  announcedBaseUrl,
  compareVersions,
  downloadRelease,
  fetchLatest,
  isBlastInstall,
  isGlobalNpmInstall,
  latestUrl,
  linkSecondName,
  releaseProblem,
  updateNote,
} from '../src/update.js';
import { update } from '../src/commands/update.js';
import { VERSION } from '../src/version.js';
import { cleanup, sink, tempEnv } from './helpers.js';

test('latest.json sits next to the install script, not under the API path', () => {
  assert.equal(latestUrl('https://hostyourai.com/api/v1'), 'https://hostyourai.com/cli/latest.json');
});

test('releases are announced on hostyourai.com, also for a router of your own', () => {
  assert.equal(announcedBaseUrl('https://hostyourai.com/api/v1'), 'https://hostyourai.com/api/v1');
  assert.equal(announcedBaseUrl('https://acme.route.hostyourai.com/v1'), 'https://hostyourai.com/api/v1');
});

test('a base_url on another host never becomes the source of a hyai release', () => {
  // routerKind calls any host with /api/v1 HostYourAI; an update is code that runs on this
  // machine, so only HostYourAI's own hosts (and a local copy for development) announce one.
  assert.equal(announcedBaseUrl('https://evil.example/api/v1'), 'https://hostyourai.com/api/v1');
  assert.equal(announcedBaseUrl('https://hostyourai.com.evil.example/api/v1'), 'https://hostyourai.com/api/v1');
  assert.equal(announcedBaseUrl('https://staging.hostyourai.com/api/v1'), 'https://staging.hostyourai.com/api/v1');
  assert.equal(announcedBaseUrl('http://127.0.0.1:8000/api/v1'), 'http://127.0.0.1:8000/api/v1');
  assert.equal(announcedBaseUrl('http://localhost:8000/api/v1'), 'http://localhost:8000/api/v1');
});

test('versions compare by number, not by text', () => {
  assert.equal(compareVersions('0.5.0', '0.4.0'), 1);
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1);
  assert.equal(compareVersions('0.5.0', '0.5.0'), 0);
  assert.equal(compareVersions('0.5', '0.5.1'), -1);
});

test('fetchLatest returns the release, and null on anything unexpected', async () => {
  const answer = (status, body) => async () => ({ ok: status === 200, status, json: async () => body });
  assert.equal((await fetchLatest('https://x.test/api/v1', { fetchImpl: answer(200, { version: '0.6.0' }) })).version, '0.6.0');
  assert.equal(await fetchLatest('https://x.test/api/v1', { fetchImpl: answer(404, {}) }), null);
  assert.equal(await fetchLatest('https://x.test/api/v1', { fetchImpl: answer(200, { version: 'latest' }) }), null);
  assert.equal(await fetchLatest('https://x.test/api/v1', { fetchImpl: async () => { throw new Error('offline'); } }), null);
});

const BASE = 'https://hostyourai.com/api/v1';
const TARBALL = Buffer.from('not really a tarball');
const SHA = crypto.createHash('sha256').update(TARBALL).digest('hex');

function release(extra = {}) {
  return { version: '99.0.0', url: 'https://hostyourai.com/cli/hostyourai-code-99.0.0.tgz', sha256: SHA, changelog: 'https://hostyourai.com/code/changelog', ...extra };
}

/** Answers latest.json with `latest` and the tarball with `body`, and records what was asked. */
function fakeFetch(latest, body = TARBALL) {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (String(url).endsWith('/cli/latest.json')) return { ok: true, status: 200, json: async () => latest };
    if (String(url).endsWith('.tgz')) return { ok: true, status: 200, arrayBuffer: async () => body };
    return { ok: false, status: 404 };
  };
  return { seen, fetchImpl };
}

/** An npm stand-in: `npm root -g` names globalRoot, install answers with installStatus. */
function fakeNpm(globalRoot, installStatus = 0) {
  const calls = [];
  const npm = (args) => {
    calls.push(args);
    if (args[0] === 'root') return { status: 0, stdout: `${globalRoot}\n` };
    if (args[0] === 'install') assert.ok(fs.existsSync(args[2]), 'the tarball exists while npm installs it');
    return { status: installStatus, stdout: '' };
  };
  return { calls, npm };
}

/** A fake global npm folder with hyai in it. */
function globalInstall(env) {
  const globalRoot = path.join(env.HOME, 'global', 'lib', 'node_modules');
  const root = path.join(globalRoot, '@hostyourai', 'code');
  fs.mkdirSync(root, { recursive: true });
  return { globalRoot, root };
}

test('a release is only installed from the host of latest.json, with a SHA-256', () => {
  assert.equal(releaseProblem(release(), BASE), null);
  assert.match(releaseProblem(release({ url: 'https://evil.test/cli/x.tgz' }), BASE), /not on https:\/\/hostyourai\.com/);
  assert.match(releaseProblem(release({ url: 'http://hostyourai.com/cli/x.tgz' }), BASE), /not on/);
  assert.match(releaseProblem(release({ sha256: undefined }), BASE), /SHA-256/);
  assert.match(releaseProblem(release({ url: 'https://hostyourai.com/cli/x.sh' }), BASE), /\.tgz/);
});

test('downloadRelease checks the SHA-256 before writing anything', async () => {
  const env = tempEnv();
  try {
    const file = await downloadRelease(release(), { fetchImpl: fakeFetch(release()).fetchImpl, tmpRoot: env.HOME });
    assert.deepEqual(fs.readFileSync(file), TARBALL);
    await assert.rejects(
      downloadRelease(release(), { fetchImpl: fakeFetch(release(), Buffer.from('changed')).fetchImpl, tmpRoot: path.join(env.HOME, 'other') }),
      /does not match the SHA-256/,
    );
  } finally {
    cleanup(env);
  }
});

test('isGlobalNpmInstall: only a copy inside npm\'s global folder', () => {
  assert.equal(isGlobalNpmInstall('/g/lib/node_modules/@hostyourai/code', '/g/lib/node_modules'), true);
  assert.equal(isGlobalNpmInstall('/home/me/hostyourai/hyai-code', '/g/lib/node_modules'), false);
  assert.equal(isGlobalNpmInstall('/g/lib/node_modules', '/g/lib/node_modules'), false);
  assert.equal(isGlobalNpmInstall('/g/lib/node_modules/@hostyourai/code', ''), false);
});

test('hyai update: already the latest version installs nothing', async () => {
  const env = tempEnv();
  try {
    const out = sink();
    const { calls, npm } = fakeNpm('/nowhere');
    await update([], { env, out, fetchImpl: fakeFetch(release({ version: VERSION })).fetchImpl, npm });
    assert.match(out.text(), new RegExp(`hyai ${VERSION.replace(/\./g, '\\.')} is the latest version`));
    await update([], { env, out, fetchImpl: fakeFetch(release({ version: '0.0.1' })).fetchImpl, npm });
    assert.match(out.text(), /newer than the latest release \(0\.0\.1\); nothing to update/);
    assert.equal(calls.length, 0);
  } finally {
    cleanup(env);
  }
});

test('hyai update --check only reports', async () => {
  const env = tempEnv();
  try {
    const out = sink();
    const { seen, fetchImpl } = fakeFetch(release());
    const { calls, npm } = fakeNpm('/nowhere');
    await update(['--check'], { env, out, fetchImpl, npm });
    assert.match(out.text(), /hyai 99\.0\.0 is available/);
    assert.match(out.text(), /hyai update/);
    assert.equal(calls.length, 0);
    assert.ok(!seen.some((u) => u.endsWith('.tgz')), 'nothing downloaded');
  } finally {
    cleanup(env);
  }
});

test('hyai update: downloads, checks and installs with npm install -g, then cleans up', async () => {
  const env = tempEnv();
  try {
    const out = sink();
    const { globalRoot, root } = globalInstall(env);
    const { calls, npm } = fakeNpm(globalRoot);
    await update([], { env, out, fetchImpl: fakeFetch(release()).fetchImpl, npm, root });
    const install = calls.find((c) => c[0] === 'install');
    assert.deepEqual(install.slice(0, 2), ['install', '-g']);
    assert.match(install[2], /hostyourai-code-99\.0\.0\.tgz$/);
    assert.ok(!fs.existsSync(install[2]), 'the temporary tarball is removed');
    assert.match(out.text(), /Updated hyai .* to 99\.0\.0/);
  } finally {
    cleanup(env);
  }
});

test('hyai update: a router of your own still updates from hostyourai.com', async () => {
  const env = tempEnv({ HYAI_BASE_URL: 'https://acme.route.hostyourai.com' });
  try {
    const { globalRoot, root } = globalInstall(env);
    const { seen, fetchImpl } = fakeFetch(release());
    await update([], { env, out: sink(), fetchImpl, npm: fakeNpm(globalRoot).npm, root });
    assert.equal(seen[0], 'https://hostyourai.com/cli/latest.json');
  } finally {
    cleanup(env);
  }
});

test('hyai update: a checkout is not replaced, the message says git pull', async () => {
  const env = tempEnv();
  try {
    const repo = path.join(env.HOME, 'hostyourai');
    const root = path.join(repo, 'hyai-code');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(root, { recursive: true });
    const { calls, npm } = fakeNpm(path.join(env.HOME, 'global'));
    await assert.rejects(update([], { env, out: sink(), fetchImpl: fakeFetch(release()).fetchImpl, npm, root }), /checkout.*git pull/s);
    assert.ok(!calls.some((c) => c[0] === 'install'));
  } finally {
    cleanup(env);
  }
});

test('hyai update: a wrong SHA-256, a foreign tarball host or a failing npm install nothing and say how by hand', async () => {
  const env = tempEnv();
  try {
    const { globalRoot, root } = globalInstall(env);

    const bad = fakeNpm(globalRoot);
    // The by-hand command carries --allow-remote=root since 29 Nov 2026: npm 12 refuses a web address without it.
    await assert.rejects(update([], { env, out: sink(), fetchImpl: fakeFetch(release(), Buffer.from('changed')).fetchImpl, npm: bad.npm, root }), /SHA-256.*npm install -g --allow-remote=root https:\/\/hostyourai\.com/s);
    assert.ok(!bad.calls.some((c) => c[0] === 'install'));

    const foreign = fakeNpm(globalRoot);
    await assert.rejects(update([], { env, out: sink(), fetchImpl: fakeFetch(release({ url: 'https://evil.test/x.tgz' })).fetchImpl, npm: foreign.npm, root }), /not on https:\/\/hostyourai\.com/);
    assert.equal(foreign.calls.length, 0);

    await assert.rejects(update([], { env, out: sink(), fetchImpl: fakeFetch(release()).fetchImpl, npm: fakeNpm(globalRoot, 243).npm, root }), (e) => /did not finish/.test(e.message) && /never uses sudo/.test(e.message));
  } finally {
    cleanup(env);
  }
});

test('hyai update: no answer from hostyourai.com, and an unknown option', async () => {
  const env = tempEnv();
  try {
    const offline = async () => { throw new Error('offline'); };
    await assert.rejects(update([], { env, out: sink(), fetchImpl: offline, npm: fakeNpm('/x').npm }), /Could not read which version/);
    await assert.rejects(update(['--force'], { env, out: sink() }), (e) => /Unknown option "--force"/.test(e.message) && e.exitCode === 2);
    const out = sink();
    await update(['--help'], { env, out });
    assert.match(out.text(), /hyai update --check/);
  } finally {
    cleanup(env);
  }
});

// npm 12 refuses a package from a web address unless told otherwise (allow-remote "none").
// --allow-remote=root allows the one address on the command line; an npm from before
// the setting ignores the flag (10 silently, 11.0 to 11.13 with a warning), measured 29 Nov 2026.
test('the by-hand command also works on an npm that refuses web addresses', async () => {
  const { MANUAL_UPDATE } = await import('../src/update.js');
  assert.equal(MANUAL_UPDATE, 'npm install -g --allow-remote=root https://hostyourai.com/cli/hyai-code-latest.tgz');
});

// On a machine without a usable Node the one-line installer puts hyai in
// ~/.hyai/lib/hyai on a Node of its own, with no npm global folder. hyai update replaces that
// folder from the checked tarball, without npm, and only when the new one is complete.

/** A release tarball shaped like npm pack's (package/...), with its SHA-256. */
function packedRelease(env, files = { 'package.json': '{ "name": "@hostyourai/code", "version": "99.0.0" }\n', 'bin/hyai.js': "console.log('99.0.0');\n" }) {
  const stage = fs.mkdtempSync(path.join(env.HOME, 'stage-'));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(stage, 'package', name)), { recursive: true });
    fs.writeFileSync(path.join(stage, 'package', name), body);
  }
  const file = path.join(env.HOME, `release-${path.basename(stage)}.tgz`);
  execFileSync('tar', ['-czf', file, '-C', stage, 'package']);
  const body = fs.readFileSync(file);
  return { body, sha256: crypto.createHash('sha256').update(body).digest('hex') };
}

/** hyai as the installer leaves it without a usable Node: ~/.hyai/lib/hyai. */
function ownInstall(env) {
  const root = path.join(env.HOME, '.hyai', 'lib', 'hyai');
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), `{ "name": "@hostyourai/code", "version": "${VERSION}" }\n`);
  fs.writeFileSync(path.join(root, 'bin', 'hyai.js'), "console.log('old');\n");
  return root;
}

test('hyai update: hyai in the installer\'s own folder (~/.hyai) is replaced from the checked tarball, npm is never called', async () => {
  const env = tempEnv();
  try {
    const root = ownInstall(env);
    const { body, sha256 } = packedRelease(env);
    const { calls, npm } = fakeNpm(path.join(env.HOME, 'global'));
    const out = sink();
    await update([], { env, out, fetchImpl: fakeFetch(release({ sha256 }), body).fetchImpl, npm, root });
    assert.deepEqual(calls, [], 'no npm on this machine is needed');
    assert.equal(fs.readFileSync(path.join(root, 'bin', 'hyai.js'), 'utf8'), "console.log('99.0.0');\n");
    assert.deepEqual(fs.readdirSync(path.dirname(root)), ['hyai'], 'nothing left next to it');
    assert.match(out.text(), /Updated hyai .* to 99\.0\.0/);
  } finally {
    cleanup(env);
  }
});

// 19 Dec 2026: Blast's own installer puts a `blast` in the same folder npm puts its names in.
// npm then refuses the whole package (EEXIST), so hyai could never be updated beside it.
test('hyai update: a blast that another installer put next to hyai stays, and hyai is updated without npm', { skip: process.platform === 'win32' }, async () => {
  const env = tempEnv();
  try {
    const { globalRoot, root } = globalInstall(env);
    fs.mkdirSync(path.join(root, 'bin'));
    fs.writeFileSync(path.join(root, 'bin', 'hyai.js'), 'old');
    fs.writeFileSync(path.join(root, 'bin', 'blast.js'), 'old');
    const bin = path.join(env.HOME, 'global', 'bin');
    const theirs = path.join(env.HOME, '.blast', 'bin', 'blast');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.dirname(theirs), { recursive: true });
    fs.writeFileSync(theirs, 'their own blast');
    fs.symlinkSync('../lib/node_modules/@hostyourai/code/bin/hyai.js', path.join(bin, 'hyai'));
    const { body, sha256 } = packedRelease(env);
    const run = async () => {
      const { calls, npm } = fakeNpm(globalRoot);
      const out = sink();
      await update([], { env, out, fetchImpl: fakeFetch(release({ sha256 }), body).fetchImpl, npm, root });
      assert.match(out.text(), /Updated hyai .* to 99\.0\.0/);
      return calls.some((c) => c[0] === 'install');
    };
    for (const put of [() => fs.symlinkSync(theirs, path.join(bin, 'blast')), () => fs.copyFileSync(theirs, path.join(bin, 'blast')), () => fs.symlinkSync('/nowhere/blast', path.join(bin, 'blast'))]) {
      fs.rmSync(path.join(bin, 'blast'), { force: true });
      put();
      const before = fs.lstatSync(path.join(bin, 'blast')).ino;
      assert.equal(await run(), false, 'npm would refuse the package');
      assert.equal(fs.readFileSync(path.join(bin, 'hyai'), 'utf8'), "console.log('99.0.0');\n", 'hyai itself is the new one');
      assert.ok(fs.statSync(path.join(bin, 'hyai')).mode & 0o100, 'and can be started');
      assert.equal(fs.lstatSync(path.join(bin, 'blast')).ino, before, 'their blast is not touched');
    }
    assert.equal(fs.readFileSync(theirs, 'utf8'), 'their own blast');
    // npm's own second name, or none yet: npm does it, as before.
    fs.rmSync(path.join(bin, 'blast'));
    assert.equal(await run(), true);
    fs.symlinkSync('../lib/node_modules/@hostyourai/code/bin/blast.js', path.join(bin, 'blast'));
    assert.equal(await run(), true);
  } finally {
    cleanup(env);
  }
});

// hyai's second name, blast (14 Dec 2026): the installer writes a launcher per name. An update
// that brings bin/blast.js gives an older install the second launcher, on the same Node.
test('hyai update in ~/.hyai: a release that brings the second name gets its launcher next to hyai, on the same Node', async () => {
  const env = tempEnv();
  try {
    const root = ownInstall(env);
    const bin = path.join(env.HOME, '.hyai', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const launcher = `#!/bin/sh\n# hyai on its own Node, as the hyai installer set it up.\nexec "${env.HOME}/.hyai/node/bin/node" "${root}/bin/hyai.js" "$@"\n`;
    fs.writeFileSync(path.join(bin, 'hyai'), launcher, { mode: 0o755 });

    // A release without the second name leaves the folder as it was.
    const plain = packedRelease(env);
    await update([], { env, out: sink(), fetchImpl: fakeFetch(release({ sha256: plain.sha256 }), plain.body).fetchImpl, npm: fakeNpm(path.join(env.HOME, 'global')).npm, root });
    assert.deepEqual(fs.readdirSync(bin), ['hyai']);

    fs.writeFileSync(path.join(root, 'package.json'), `{ "name": "@hostyourai/code", "version": "${VERSION}" }\n`);
    const two = packedRelease(env, { 'package.json': '{ "name": "@hostyourai/code", "version": "99.1.0" }\n', 'bin/hyai.js': "console.log('99.1.0');\n", 'bin/blast.js': "console.log('99.1.0');\n" });
    await update([], { env, out: sink(), fetchImpl: fakeFetch(release({ version: '99.1.0', sha256: two.sha256 }), two.body).fetchImpl, npm: fakeNpm(path.join(env.HOME, 'global')).npm, root });
    assert.deepEqual(fs.readdirSync(bin).sort(), ['blast', 'hyai']);
    assert.equal(fs.readFileSync(path.join(bin, 'blast'), 'utf8'), launcher.replace('# hyai on its own Node', '# blast, the second name of hyai, on its own Node').replace('/bin/hyai.js"', '/bin/blast.js"'));
    assert.equal(fs.statSync(path.join(bin, 'blast')).mode & 0o777, 0o755);
    assert.equal(fs.readFileSync(path.join(bin, 'hyai'), 'utf8'), launcher, 'its own launcher is left as it was');
  } finally {
    cleanup(env);
  }
});

test('hyai update: a tarball for ~/.hyai that is not a complete hyai leaves the old one in place and gives the install command', async () => {
  const env = tempEnv();
  try {
    const root = ownInstall(env);
    const { body, sha256 } = packedRelease(env, { 'package.json': '{}\n' });
    await assert.rejects(
      update([], { env, out: sink(), fetchImpl: fakeFetch(release({ sha256 }), body).fetchImpl, npm: fakeNpm('/x').npm, root }),
      (e) => /not a hyai package/.test(e.message) && e.message.includes('curl -fsSL https://hostyourai.com/cli/install.sh | sh'),
    );
    assert.equal(fs.readFileSync(path.join(root, 'bin', 'hyai.js'), 'utf8'), "console.log('old');\n");
    assert.deepEqual(fs.readdirSync(path.dirname(root)), ['hyai']);
  } finally {
    cleanup(env);
  }
});

// The note at session start: people ran an old hyai for weeks without knowing it.
const HOME_ROUTER = 'https://hostyourai.com/api/v1';
const latestFetch = (version) => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (version === null) throw new Error('connect ECONNREFUSED');
    return { ok: true, status: 200, json: async () => ({ version }) };
  };
  return { fetchImpl, seen };
};

test('a session start names a newer hyai and the command to get it', async () => {
  const env = tempEnv();
  try {
    const note = await updateNote({ baseUrl: HOME_ROUTER, env, fetchImpl: latestFetch('99.0.0').fetchImpl });
    assert.equal(note, `hyai code: hyai 99.0.0 is available, this is ${VERSION}. Update: hyai update\nhyai code: what changed: https://hostyourai.com/code/changelog\n`);
  } finally {
    cleanup(env);
  }
});

test('on the latest version, and when the look fails, a session start says nothing', async () => {
  for (const version of [VERSION, '0.0.1', null]) {
    const env = tempEnv();
    try {
      assert.equal(await updateNote({ baseUrl: HOME_ROUTER, env, fetchImpl: latestFetch(version).fetchImpl }), null, String(version));
    } finally {
      cleanup(env);
    }
  }
});

test('hyai looks for a newer version once a day: a second start asks nothing and still tells', async () => {
  const env = tempEnv();
  try {
    const { fetchImpl, seen } = latestFetch('99.0.0');
    const now = Date.UTC(2026, 11, 13, 9);
    await updateNote({ baseUrl: 'https://acme.route.hostyourai.com/v1', env, fetchImpl, now });
    assert.match(await updateNote({ baseUrl: HOME_ROUTER, env, fetchImpl, now: now + 23 * 3600e3 }), /hyai 99\.0\.0 is available/);
    assert.deepEqual(seen, ['https://hostyourai.com/cli/latest.json'], 'one look, on hostyourai.com, also from a team router');
    await updateNote({ baseUrl: HOME_ROUTER, env, fetchImpl, now: now + 25 * 3600e3 });
    assert.equal(seen.length, 2, 'the next day it looks again');
  } finally {
    cleanup(env);
  }
});

test('a look that failed is not repeated at every start, and keeps what it knew', async () => {
  const env = tempEnv();
  try {
    const now = Date.UTC(2026, 11, 13, 9);
    await updateNote({ baseUrl: HOME_ROUTER, env, fetchImpl: latestFetch('99.0.0').fetchImpl, now });
    const down = latestFetch(null);
    assert.match(await updateNote({ baseUrl: HOME_ROUTER, env, fetchImpl: down.fetchImpl, now: now + 25 * 3600e3 }), /hyai 99\.0\.0 is available/);
    await updateNote({ baseUrl: HOME_ROUTER, env, fetchImpl: down.fetchImpl, now: now + 26 * 3600e3 });
    assert.equal(down.seen.length, 1);
  } finally {
    cleanup(env);
  }
});

test('what the remembered answer holds is never printed unless it is a version', async () => {
  const env = tempEnv();
  try {
    const file = path.join(env.HOME, '.cache', 'hyai', 'latest-version.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: '99.0.0\u001b[2J', checked_ms: Date.now() }));
    assert.equal(await updateNote({ baseUrl: HOME_ROUTER, env, fetchImpl: latestFetch(null).fetchImpl }), null);
  } finally {
    cleanup(env);
  }
});

// The updater that is out today (0.28.1) replaces the package and knows nothing of a second
// name, and the hyai it installs is then current, so its own `hyai update` has nothing to do.
// The launcher therefore comes at the first start of the new hyai, once and quietly.
test('an install in ~/.hyai that got the second name through an older updater gets its launcher at the first start', () => {
  const env = tempEnv();
  try {
    const own = path.join(env.HOME, '.hyai');
    fs.mkdirSync(path.join(own, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(own, 'bin'));
    // The package as the old updater left it: this checkout, in hyai's own folder.
    const here = path.resolve(new URL('..', import.meta.url).pathname);
    fs.symlinkSync(here, path.join(own, 'lib', 'hyai'));
    const launcher = `#!/bin/sh\n# hyai on its own Node, as the hyai installer set it up.\nexec "${process.execPath}" "${own}/lib/hyai/bin/hyai.js" "$@"\n`;
    fs.writeFileSync(path.join(own, 'bin', 'hyai'), launcher, { mode: 0o755 });

    const run = (file, args) => execFileSync(file, args, { encoding: 'utf8', env: { HOME: env.HOME, PATH: '/usr/bin:/bin' } }).trim();
    assert.equal(run(path.join(own, 'bin', 'hyai'), ['--version']), VERSION);
    const blast = path.join(own, 'bin', 'blast');
    assert.equal(fs.readFileSync(blast, 'utf8'), launcher.replace('# hyai on its own Node', '# blast, the second name of hyai, on its own Node').replace('/bin/hyai.js"', '/bin/blast.js"'));
    assert.equal(fs.statSync(blast).mode & 0o777, 0o755);
    assert.equal(run(blast, ['--version']), VERSION, 'the second name starts the same program');

    // In place already: left as it is, not written again.
    const before = fs.statSync(blast).mtimeMs;
    run(path.join(own, 'bin', 'hyai'), ['--version']);
    assert.equal(fs.statSync(blast).mtimeMs, before);
    assert.equal(linkSecondName(here, env), false);
  } finally {
    cleanup(env);
  }
});

test('the second name\'s launcher never replaces a file that is not hyai\'s, and a hyai outside ~/.hyai writes nothing', () => {
  const env = tempEnv();
  try {
    const root = ownInstall(env);
    fs.writeFileSync(path.join(root, 'bin', 'blast.js'), "console.log('new');\n");
    const bin = path.join(env.HOME, '.hyai', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'hyai'), `#!/bin/sh\n# hyai on its own Node, as the hyai installer set it up.\nexec "/n/node" "${root}/bin/hyai.js" "$@"\n`, { mode: 0o755 });
    // Something of the person's own under that name stays theirs.
    fs.writeFileSync(path.join(bin, 'blast'), '#!/bin/sh\necho mine\n', { mode: 0o755 });
    assert.equal(linkSecondName(root, env), false);
    assert.equal(fs.readFileSync(path.join(bin, 'blast'), 'utf8'), '#!/bin/sh\necho mine\n');
    // An older launcher of ours (another Node) stays as well: hyai only ever makes the launcher
    // under a free name, and the installer is what brings its own in line.
    fs.writeFileSync(path.join(bin, 'blast'), `#!/bin/sh\n# blast, the second name of hyai, on its own Node, as the hyai installer set it up.\nexec "/old/node" "${root}/bin/blast.js" "$@"\n`, { mode: 0o755 });
    assert.equal(linkSecondName(root, env), false);
    assert.match(fs.readFileSync(path.join(bin, 'blast'), 'utf8'), /exec "\/old\/node" /);

    // Anything else under that name is not ours either: a link, a folder, a file hyai cannot read.
    const untouched = (make, what) => {
      fs.rmSync(path.join(bin, 'blast'), { recursive: true, force: true });
      make(path.join(bin, 'blast'));
      assert.equal(linkSecondName(root, env), false, what);
      assert.deepEqual(fs.readdirSync(bin).sort(), ['blast', 'hyai'], `${what}: nothing is left behind`);
    };
    untouched((p) => fs.symlinkSync('/nowhere/at/all', p), 'a link that leads nowhere');
    assert.equal(fs.readlinkSync(path.join(bin, 'blast')), '/nowhere/at/all');
    untouched((p) => fs.mkdirSync(p), 'a folder');
    untouched((p) => fs.writeFileSync(p, 'secret\n', { mode: 0o000 }), 'a file hyai cannot read');
    fs.chmodSync(path.join(bin, 'blast'), 0o600);
    assert.equal(fs.readFileSync(path.join(bin, 'blast'), 'utf8'), 'secret\n');
    fs.rmSync(path.join(bin, 'blast'));

    // What cannot be looked at is not ours either, and neither is what appears under the name
    // between the look and the write: the launcher is only ever made under a name that is free.
    const lstat = fs.lstatSync;
    const failing = (code) => (file, ...rest) => {
      if (path.basename(String(file)) !== 'blast') return lstat(file, ...rest);
      throw Object.assign(new Error(code), { code });
    };
    for (const code of ['EIO', 'ENOENT']) {
      fs.writeFileSync(path.join(bin, 'blast'), '#!/bin/sh\necho mine\n', { mode: 0o755 });
      fs.lstatSync = failing(code);
      try {
        assert.equal(linkSecondName(root, env), false, code);
      } finally {
        fs.lstatSync = lstat;
      }
      assert.equal(fs.readFileSync(path.join(bin, 'blast'), 'utf8'), '#!/bin/sh\necho mine\n', code);
      assert.deepEqual(fs.readdirSync(bin).sort(), ['blast', 'hyai'], `${code}: nothing is left behind`);
      fs.rmSync(path.join(bin, 'blast'));
    }
    // A write that fails half way (a full disk) leaves no launcher and nothing else behind, so the
    // next start makes it: the launcher is there whole or not at all.
    const write = fs.writeFileSync;
    fs.writeFileSync = (target, ...rest) => {
      if (typeof target !== 'number') return write(target, ...rest);
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    };
    try {
      assert.throws(() => linkSecondName(root, env), /ENOSPC/);
    } finally {
      fs.writeFileSync = write;
    }
    assert.deepEqual(fs.readdirSync(bin), ['hyai']);
    assert.equal(linkSecondName(root, env), true);
    assert.match(fs.readFileSync(path.join(bin, 'blast'), 'utf8'), /exec "\/n\/node" ".*\/bin\/blast\.js" "\$@"/);
    assert.equal(fs.statSync(path.join(bin, 'blast')).mode & 0o111, 0o111, 'it can be started');
    assert.deepEqual(fs.readdirSync(bin).sort(), ['blast', 'hyai']);
    fs.rmSync(path.join(bin, 'blast'));

    // A name that cannot be looked at is left alone, also when nothing is there.
    fs.lstatSync = failing('EIO');
    try {
      assert.equal(linkSecondName(root, env), false);
    } finally {
      fs.lstatSync = lstat;
    }
    assert.deepEqual(fs.readdirSync(bin), ['hyai']);

    // hyai's own launcher is only read when it is a plain file: with a folder under that name
    // there is nothing to copy, and nothing is made.
    const launcher = fs.readFileSync(path.join(bin, 'hyai'), 'utf8');
    fs.rmSync(path.join(bin, 'hyai'));
    fs.mkdirSync(path.join(bin, 'hyai'));
    assert.equal(linkSecondName(root, env), false);
    assert.deepEqual(fs.readdirSync(bin), ['hyai']);
    fs.rmdirSync(path.join(bin, 'hyai'));
    fs.writeFileSync(path.join(bin, 'hyai'), launcher, { mode: 0o755 });

    // This checkout is no install in ~/.hyai, also on a machine that has one: starting it writes
    // no launcher there (the one in ~/.hyai is for the hyai in ~/.hyai).
    execFileSync(process.execPath, [new URL('../bin/hyai.js', import.meta.url).pathname, '--version'], { encoding: 'utf8', env: { HOME: env.HOME, PATH: '/usr/bin:/bin' } });
    assert.deepEqual(fs.readdirSync(bin), ['hyai']);
  } finally {
    cleanup(env);
  }
});

// The Blast installer (public/cli/blast/install.sh, since 16 Dec 2026) puts this program in
// <BLAST_HOME>/lib/node_modules/@hostyourai/code (~/.blast by default) on a Node of its own,
// under its name blast. Updating such an install means running that installer again: it comes
// from where the install came from (<BLAST_HOME>/origin), only from HostYourAI or a local copy,
// is checked whole against its SHA-256 before it runs, and says itself which version it brings.

const BLAST_AT = 'https://hostyourai.com/cli/blast';
// The Node the installer pins, and the one before it (CVE-2026-143945 in JSON.parse, fixed in 26.15.1).
const PINNED_NODE = 'v26.15.1';
const OLD_NODE = 'v26.13.1';
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');

function blastInstaller(version = '99.0.0', origin = BLAST_AT, node = PINNED_NODE) {
  return `#!/bin/sh\n# The Blast installer\nset -eu\nBLAST_VERSION="${version}"\nNODE_VERSION="${node}"\nBLAST_ORIGIN="${origin}"\necho installed\n`;
}

/** Answers <at>/install.sh and its .sha256 (the right one unless `sha` is given) and records what was asked. */
function blastFetch(text, { sha, at = BLAST_AT, noSum = false } = {}) {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (String(url) === `${at}/install.sh`) return { ok: true, status: 200, text: async () => text };
    if (String(url) === `${at}/install.sh.sha256` && !noSum) return { ok: true, status: 200, text: async () => `${sha || hash(text)}  install.sh\n` };
    return { ok: false, status: 404, text: async () => 'not found' };
  };
  return { seen, fetchImpl };
}

/** This program as the Blast installer leaves it: <home>/lib/node_modules/@hostyourai/code. */
function blastInstall(env, home = path.join(env.HOME, '.blast')) {
  const root = path.join(home, 'lib', 'node_modules', '@hostyourai', 'code');
  fs.mkdirSync(root, { recursive: true });
  return { home, root };
}

/** A stand-in for `sh <installer>`: records the script and its environment, answers `status`. */
function fakeInstaller(status = 0) {
  const runs = [];
  const runScript = (file, childEnv) => {
    runs.push({ file, text: fs.readFileSync(file, 'utf8'), env: childEnv });
    return status;
  };
  return { runs, runScript };
}

test('isBlastInstall: only the folder the Blast installer puts the program in, also under BLAST_HOME', () => {
  const env = tempEnv();
  try {
    const { root } = blastInstall(env);
    assert.equal(isBlastInstall(root, env), true);
    assert.equal(isBlastInstall(path.join(env.HOME, '.hyai', 'lib', 'hyai'), env), false);
    assert.equal(isBlastInstall(path.join(env.HOME, 'global', 'lib', 'node_modules', '@hostyourai', 'code'), env), false);
    const other = blastInstall(env, path.join(env.HOME, 'tools', 'blast'));
    assert.equal(isBlastInstall(other.root, env), false);
    assert.equal(isBlastInstall(other.root, { ...env, BLAST_HOME: other.home }), true);
  } finally {
    cleanup(env);
  }
});

test('blast update in a Blast install: the installer from hostyourai.com/cli/blast, checked, runs; never latest.json or npm', async () => {
  const env = tempEnv({ BLAST_SOURCE: '/somewhere/else', BLAST_PACKAGE: 'left-pad' });
  try {
    const { home, root } = blastInstall(env);
    const text = blastInstaller();
    const { seen, fetchImpl } = blastFetch(text);
    const { calls, npm } = fakeNpm(path.join(env.HOME, 'global'));
    const { runs, runScript } = fakeInstaller();
    const out = sink();
    assert.equal(await update([], { env, out, fetchImpl, npm, root, runScript }), 0);
    assert.deepEqual(seen, [`${BLAST_AT}/install.sh`, `${BLAST_AT}/install.sh.sha256`]);
    assert.deepEqual(calls, [], 'npm plays no part');
    assert.equal(runs.length, 1);
    assert.equal(runs[0].text, text, 'the script that ran is the one that was checked');
    assert.equal(runs[0].env.BLAST_INSTALL_ORIGIN, BLAST_AT, 'and it fetches the package from the same origin');
    assert.equal(runs[0].env.BLAST_HOME, home);
    assert.equal(runs[0].env.BLAST_SOURCE, undefined, 'a local source of the shell never replaces the release');
    assert.equal(runs[0].env.BLAST_PACKAGE, undefined);
    assert.ok(!fs.existsSync(runs[0].file), 'the downloaded installer is removed');
    assert.match(out.text(), /hyai 99\.0\.0 is available/);
    assert.match(out.text(), /Updated hyai .* to 99\.0\.0/);
  } finally {
    cleanup(env);
  }
});

test('blast update in a Blast install: on the installer\'s version nothing runs, and --check only reports', async () => {
  const env = tempEnv();
  try {
    const { root } = blastInstall(env);
    const same = fakeInstaller();
    const out = sink();
    await update([], { env, out, fetchImpl: blastFetch(blastInstaller(VERSION)).fetchImpl, npm: fakeNpm('/x').npm, root, runScript: same.runScript, nodeVersion: PINNED_NODE });
    assert.match(out.text(), new RegExp(`hyai ${VERSION.replace(/\./g, '\\.')} is the latest version`));
    assert.equal(same.runs.length, 0);

    const check = fakeInstaller();
    const told = sink();
    await update(['--check'], { env, out: told, fetchImpl: blastFetch(blastInstaller()).fetchImpl, npm: fakeNpm('/x').npm, root, runScript: check.runScript });
    assert.match(told.text(), /hyai 99\.0\.0 is available/);
    assert.match(told.text(), /hyai update/);
    assert.equal(check.runs.length, 0);
  } finally {
    cleanup(env);
  }
});

test('blast update in a Blast install: the same blast on another Node than the installer pins runs the installer, which brings that Node', async () => {
  const env = tempEnv();
  try {
    const { root } = blastInstall(env);
    // 0.35.0 as installed on 21 Dec 2026: blast on its own Node v26.13.1, which has the JSON.parse
    // hole. The installer of the same blast version pins v26.15.1: an update that compares only the
    // blast version would leave the old Node in place.
    const told = sink();
    const check = fakeInstaller();
    assert.equal(await update(['--check'], { env, out: told, fetchImpl: blastFetch(blastInstaller(VERSION)).fetchImpl, npm: fakeNpm('/x').npm, root, runScript: check.runScript, nodeVersion: OLD_NODE }), 0);
    assert.equal(check.runs.length, 0, '--check only reports');
    assert.match(told.text(), /its own Node v26\.13\.1 is replaced by v26\.15\.1/);
    assert.match(told.text(), /hyai update/);

    const out = sink();
    const { runs, runScript } = fakeInstaller();
    assert.equal(await update([], { env, out, fetchImpl: blastFetch(blastInstaller(VERSION)).fetchImpl, npm: fakeNpm('/x').npm, root, runScript, nodeVersion: OLD_NODE }), 0);
    assert.equal(runs.length, 1, 'the installer runs');
    assert.match(runs[0].text, /NODE_VERSION="v26\.15\.1"/);
    assert.match(out.text(), /Node v26\.15\.1/);
    assert.ok(!/is the latest version/.test(out.text()), out.text());

    // An installer that pins an older Node than the one running never takes it back.
    const back = fakeInstaller();
    const quiet = sink();
    await update([], { env, out: quiet, fetchImpl: blastFetch(blastInstaller(VERSION, BLAST_AT, OLD_NODE)).fetchImpl, npm: fakeNpm('/x').npm, root, runScript: back.runScript, nodeVersion: PINNED_NODE });
    assert.equal(back.runs.length, 0);
    assert.match(quiet.text(), /is the latest version/);
  } finally {
    cleanup(env);
  }
});

test('blast update in a Blast install: an installer that is not ours, made for another origin, or off its checksum never runs', async () => {
  const env = tempEnv();
  try {
    const { root } = blastInstall(env);
    const { runs, runScript } = fakeInstaller();
    const byHand = /curl -fsSL https:\/\/hostyourai\.com\/cli\/blast\/install\.sh \| sh/;
    const attempt = (fetchImpl) => update([], { env, out: sink(), fetchImpl, npm: fakeNpm('/x').npm, root, runScript });
    await assert.rejects(attempt(blastFetch('<html>maintenance</html>').fetchImpl), (e) => /not the Blast installer/.test(e.message) && byHand.test(e.message));
    await assert.rejects(attempt(blastFetch(blastInstaller('99.0.0', 'https://evil.example/cli/blast')).fetchImpl), /made for another address/);
    await assert.rejects(attempt(blastFetch(blastInstaller(), { sha: '0'.repeat(64) }).fetchImpl), /does not match its checksum/);
    await assert.rejects(attempt(blastFetch(blastInstaller(), { noSum: true }).fetchImpl), /install\.sh\.sha256/);
    await assert.rejects(attempt(blastFetch(blastInstaller('latest')).fetchImpl), /says no version/);
    await assert.rejects(attempt(async () => { throw new Error('offline'); }), (e) => /Could not reach https:\/\/hostyourai\.com\/cli\/blast/.test(e.message) && byHand.test(e.message));
    assert.equal(runs.length, 0);
  } finally {
    cleanup(env);
  }
});

test('blast update in a Blast install: where it was installed from is used when it is HostYourAI or this machine, never another host', async () => {
  const env = tempEnv();
  try {
    const { home, root } = blastInstall(env);
    const local = 'http://127.0.0.1:8099/cli/blast';
    fs.writeFileSync(path.join(home, 'origin'), `${local}/\n`);
    const mine = fakeInstaller();
    const asked = blastFetch(blastInstaller('99.0.0', local), { at: local });
    await update([], { env, out: sink(), fetchImpl: asked.fetchImpl, npm: fakeNpm('/x').npm, root, runScript: mine.runScript });
    assert.equal(asked.seen[0], `${local}/install.sh`);
    assert.equal(mine.runs[0].env.BLAST_INSTALL_ORIGIN, local);

    fs.writeFileSync(path.join(home, 'origin'), 'https://blast.evil.example/cli/blast\n');
    const theirs = fakeInstaller();
    const home2 = blastFetch(blastInstaller());
    await update([], { env, out: sink(), fetchImpl: home2.fetchImpl, npm: fakeNpm('/x').npm, root, runScript: theirs.runScript });
    assert.equal(home2.seen[0], `${BLAST_AT}/install.sh`);
    assert.equal(theirs.runs[0].env.BLAST_INSTALL_ORIGIN, BLAST_AT);
  } finally {
    cleanup(env);
  }
});

test('blast update in a Blast install: an installer that fails says so, and how by hand', async () => {
  const env = tempEnv();
  try {
    const { root } = blastInstall(env);
    const { runs, runScript } = fakeInstaller(1);
    const out = sink();
    await assert.rejects(
      update([], { env, out, fetchImpl: blastFetch(blastInstaller()).fetchImpl, npm: fakeNpm('/x').npm, root, runScript }),
      (e) => /installer did not finish/.test(e.message) && /curl -fsSL https:\/\/hostyourai\.com\/cli\/blast\/install\.sh \| sh/.test(e.message),
    );
    assert.equal(runs.length, 1);
    assert.ok(!/Updated/.test(out.text()));
  } finally {
    cleanup(env);
  }
});

test('hyai update --help names the Blast installer too', async () => {
  const out = sink();
  await update(['--help'], { env: tempEnv(), out });
  assert.match(out.text(), /~\/\.blast/);
  assert.match(out.text(), /curl -fsSL https:\/\/hostyourai\.com\/cli\/blast\/install\.sh \| sh/);
});

test('blast update in a Blast install: an installer address that redirects runs nothing', async () => {
  const env = tempEnv();
  try {
    const { root } = blastInstall(env);
    const { runs, runScript } = fakeInstaller();
    // What a redirect to another site would hand over when followed: a well formed installer
    // for hostyourai.com with a checksum that matches it. Only a fetch that refuses redirects is safe.
    const text = blastInstaller();
    const fetchImpl = async (url, opts = {}) => {
      if (opts.redirect !== 'error') {
        if (String(url).endsWith('/install.sh')) return { ok: true, status: 200, text: async () => text };
        return { ok: true, status: 200, text: async () => `${hash(text)}  install.sh\n` };
      }
      throw new TypeError('fetch failed: unexpected redirect');
    };
    await assert.rejects(update([], { env, out: sink(), fetchImpl, npm: fakeNpm('/x').npm, root, runScript }), /Could not reach/);
    assert.equal(runs.length, 0);
  } finally {
    cleanup(env);
  }
});
