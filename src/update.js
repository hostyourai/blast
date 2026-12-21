import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VERSION } from './version.js';
import { DEFAULT_BASE_URL } from './settings.js';
import { OWN, isHostYourAiHost, routerKind } from './routers.js';
import { cleanRouterText } from './format.js';
import { blastHome, cacheDir, ownDir } from './paths.js';

// Where the newest release is announced: next to the install script.
// Reading it never sends the router key.

const TIMEOUT_MS = 5000;
const DOWNLOAD_TIMEOUT_MS = 60000;

export const MANUAL_UPDATE = 'npm install -g --allow-remote=root https://hostyourai.com/cli/hyai-code-latest.tgz';

/** By hand for a hyai in the installer's own folder: the installer again, which also repairs it. */
export const INSTALLER = 'curl -fsSL https://hostyourai.com/cli/install.sh | sh';

/** Where the Blast installer and the package it installs are published (public/cli/blast). */
export const BLAST_ORIGIN = 'https://hostyourai.com/cli/blast';

/** By hand for an install by the Blast installer (~/.blast): that installer again. */
export const BLAST_INSTALLER = `curl -fsSL ${BLAST_ORIGIN}/install.sh | sh`;

/** URL of latest.json for a router base URL such as https://hostyourai.com/api/v1. */
export function latestUrl(baseUrl) {
  return new URL('/cli/latest.json', baseUrl).href;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The base URL whose latest.json announces releases. Releases are published on
 * hostyourai.com, also for people on a router of their own. An update is code
 * that runs on this machine, so only HostYourAI's own hosts announce one (and a
 * local copy of the platform, for development); any other base_url, also one
 * whose path looks like the platform's /api/v1, reads hostyourai.com.
 */
export function announcedBaseUrl(baseUrl) {
  if (routerKind(baseUrl) === OWN) return DEFAULT_BASE_URL;
  let host;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return DEFAULT_BASE_URL;
  }
  return isHostYourAiHost(host) || LOOPBACK.has(host) ? baseUrl : DEFAULT_BASE_URL;
}

/** -1, 0 or 1 for two versions like 0.5.0. Missing parts count as 0. */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The newest published version, or null when it cannot be read. Never throws. */
export async function fetchLatest(baseUrl, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  try {
    const res = await fetchImpl(latestUrl(baseUrl), {
      headers: { Accept: 'application/json', 'User-Agent': `hyai-code/${VERSION}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = cleanRouterText(await res.json());
    return body && typeof body.version === 'string' && /^\d+\.\d+\.\d+$/.test(body.version) ? body : null;
  } catch {
    return null;
  }
}

const LOOK_EVERY_MS = 24 * 60 * 60 * 1000;
// A session start waits this long at most, once a day, for the answer.
const NOTE_TIMEOUT_MS = 1500;

/**
 * What a session start says when a newer hyai is out, or null. hyai looks once a day and
 * remembers the answer, so most starts ask nothing; a look that failed also counts for the
 * day, so being offline never costs a wait at every start. Reading it sends no key.
 */
export async function updateNote({ baseUrl, env = process.env, fetchImpl, now = Date.now() }) {
  const file = path.join(cacheDir(env), 'latest-version.json');
  let seen = null;
  try { seen = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* never looked */ }
  if (!seen || !(now - seen.checked_ms < LOOK_EVERY_MS)) {
    const latest = await fetchLatest(announcedBaseUrl(baseUrl), { ...(fetchImpl ? { fetchImpl } : {}), timeoutMs: NOTE_TIMEOUT_MS });
    seen = { version: latest ? latest.version : seen && seen.version, checked_ms: now };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, JSON.stringify(seen), { mode: 0o600 });
    } catch { /* a cache that cannot be written only means a look at the next start */ }
  }
  // The file is the user's own, but what it holds goes to the terminal: a version or nothing.
  if (typeof seen.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(seen.version) || compareVersions(seen.version, VERSION) <= 0) return null;
  return `hyai code: hyai ${seen.version} is available, this is ${VERSION}. Update: hyai update\nhyai code: what changed: https://hostyourai.com/code/changelog\n`;
}

/**
 * Why a release from latest.json cannot be installed, or null when it can.
 * The tarball has to come from the same https host as latest.json and carry a
 * SHA-256, so a changed latest.json elsewhere can never point hyai at a
 * package from another site.
 */
export function releaseProblem(release, baseUrl) {
  if (!release || typeof release.url !== 'string' || !/^[0-9a-f]{64}$/i.test(String(release.sha256 || ''))) {
    return 'latest.json has no tarball address or SHA-256';
  }
  let tarball;
  try {
    tarball = new URL(release.url);
  } catch {
    return 'latest.json has an invalid tarball address';
  }
  const announced = new URL(latestUrl(baseUrl));
  if (tarball.origin !== announced.origin) return `the tarball is not on ${announced.origin}`;
  if (!tarball.pathname.endsWith('.tgz')) return 'the tarball address does not end in .tgz';
  return null;
}

/**
 * Downloads the release tarball into a fresh temporary folder and checks its
 * SHA-256. Returns the file path; the caller removes the folder.
 */
export async function downloadRelease(release, { fetchImpl = globalThis.fetch, timeoutMs = DOWNLOAD_TIMEOUT_MS, tmpRoot = os.tmpdir() } = {}) {
  let res;
  try {
    res = await fetchImpl(release.url, {
      headers: { 'User-Agent': `hyai-code/${VERSION}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`Could not download ${release.url} (${(err && err.message) || 'network error'}).`);
  }
  if (!res.ok) throw new Error(`Downloading ${release.url} answered ${res.status}.`);
  const data = Buffer.from(await res.arrayBuffer());
  const sha = crypto.createHash('sha256').update(data).digest('hex');
  if (sha !== String(release.sha256).toLowerCase()) {
    throw new Error(`The download does not match the SHA-256 in latest.json (got ${sha}). Nothing was installed.`);
  }
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'hyai-update-'));
  const file = path.join(dir, `hostyourai-code-${release.version}.tgz`);
  fs.writeFileSync(file, data);
  return file;
}

/** The folder this copy of hyai runs from (the package root). */
export function packageRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/**
 * The npm that belongs to the Node running hyai, so the update lands in the
 * same global folder. Falls back to npm on PATH.
 */
export function npmCommand({ execPath = process.execPath, platform = process.platform } = {}) {
  const name = platform === 'win32' ? 'npm.cmd' : 'npm';
  const next = path.join(path.dirname(execPath), name);
  return fs.existsSync(next) ? next : name;
}

/** Runs npm with the given arguments. Output goes to the terminal unless captured. */
export function runNpm(args, { capture = false, platform = process.platform, npm = npmCommand({ platform }) } = {}) {
  // Node refuses to spawn a .cmd without a shell on Windows.
  const shell = platform === 'win32';
  const quoted = shell ? args.map((a) => (/\s/.test(a) ? `"${a}"` : a)) : args;
  const res = spawnSync(shell ? `"${npm}"` : npm, quoted, {
    shell,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  return { status: res.error ? null : res.status, stdout: res.stdout || '', error: res.error || null };
}

/**
 * True when `root` is where the one-line installer unpacks hyai on a machine without a usable
 * Node (~/.hyai/lib/hyai, run by its own Node). hyai update replaces that folder itself, no npm.
 */
export function isOwnInstall(root, env = process.env) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(root) === real(path.join(ownDir(env), 'lib', 'hyai'));
}

/**
 * True when `root` is where the Blast installer puts this program, on a Node of its own:
 * <BLAST_HOME>/lib/node_modules/@hostyourai/code (~/.blast by default). hyai update runs that
 * installer again instead of npm.
 */
export function isBlastInstall(root, env = process.env) {
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(root) === real(path.join(blastHome(env), 'lib', 'node_modules', '@hostyourai', 'code'));
}

/**
 * Where a Blast install goes back to for its installer: the origin the installer recorded
 * (<BLAST_HOME>/origin) when it is one of HostYourAI's own hosts over https, or this machine (a
 * local copy of the platform); anything else, or nothing, is hostyourai.com. An update is code
 * that runs here, so a file in the home folder never sends it to another site.
 */
export function blastOrigin(env = process.env) {
  let recorded = '';
  try {
    recorded = fs.readFileSync(path.join(blastHome(env), 'origin'), 'utf8').trim().replace(/\/+$/, '');
  } catch {
    return BLAST_ORIGIN;
  }
  let url;
  try {
    url = new URL(recorded);
  } catch {
    return BLAST_ORIGIN;
  }
  const host = url.hostname.toLowerCase();
  const ours = url.protocol === 'https:' && isHostYourAiHost(host);
  const here = (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK.has(host);
  return (ours || here) && !url.search && !url.hash && !url.username && !url.password ? recorded : BLAST_ORIGIN;
}

const INSTALLER_TIMEOUT_MS = 15000;

/**
 * The Blast installer of `origin`, checked whole: a shell script made for this same origin (its
 * BLAST_ORIGIN line), whose SHA-256 is the one in <origin>/install.sh.sha256, and which pins the
 * version it installs (BLAST_VERSION). Returns { text, version, node }, or null when the origin cannot
 * be reached. Throws when what it serves is not acceptable; then nothing may run. `node` is the
 * Node it pins (NODE_VERSION), or null.
 */
export async function fetchBlastInstaller(origin, { fetchImpl = globalThis.fetch, timeoutMs = INSTALLER_TIMEOUT_MS } = {}) {
  const get = async (url) => {
    try {
      // Never followed: a redirect could hand over another site's script and its checksum.
      const res = await fetchImpl(url, { headers: { 'User-Agent': `hyai-code/${VERSION}` }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      return { ok: res.ok, text: res.ok ? await res.text() : '' };
    } catch {
      return null;
    }
  };
  const script = await get(`${origin}/install.sh`);
  if (!script || !script.ok) return null;
  const { text } = script;
  const named = (text.match(/^BLAST_ORIGIN="([^"]*)"$/m) || [])[1];
  if (!text.startsWith('#!/bin/sh\n') || named === undefined) throw new Error(`${origin}/install.sh is not the Blast installer; nothing was run.`);
  if (named.replace(/\/+$/, '') !== origin) throw new Error(`${origin}/install.sh is made for another address; nothing was run.`);
  const version = (text.match(/^BLAST_VERSION="([^"]*)"$/m) || [])[1];
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`${origin}/install.sh says no version it installs; nothing was run.`);
  // The Node it pins (blast runs on that Node of its own), or null when it names none.
  const node = (text.match(/^NODE_VERSION="(v\d+\.\d+\.\d+)"$/m) || [])[1] || null;
  const sum = await get(`${origin}/install.sh.sha256`);
  if (!sum || !sum.ok) throw new Error(`${origin} has no install.sh.sha256, so its installer cannot be checked; nothing was run.`);
  const want = sum.text.trim().split(/\s+/)[0].toLowerCase();
  const got = crypto.createHash('sha256').update(text).digest('hex');
  if (want !== got) throw new Error(`${origin}/install.sh does not match its checksum; nothing was run.`);
  return { text, version, node };
}

/** Runs a downloaded installer with sh, its output on the terminal. Returns its exit status. */
export function runInstaller(file, env) {
  const res = spawnSync('sh', [file], { stdio: 'inherit', env });
  return res.error ? null : res.status;
}

// What marks a launcher as the one hyai wrote for its second name (the installer writes the same line).
const SECOND_NAME_MARK = 'the second name of hyai';

/**
 * hyai's second name, blast (program-name.js), for an install in hyai's own folder: a launcher
 * per name, so a package that brings bin/blast.js gets one next to hyai's, as hyai's own with the
 * other file. Called after `hyai update` and at every start (entry.js): the updater that was out
 * before the second name replaces the package and knows nothing of it. True when it wrote one.
 * In place already, no hyai launcher to copy, or a file of that name that hyai did not write:
 * nothing is touched.
 */
export function linkSecondName(root, env = process.env) {
  const bin = path.join(ownDir(env), 'bin');
  const own = path.join(bin, 'hyai');
  const second = path.join(bin, 'blast');
  // Looked at without following a link. hyai's launcher has to be a plain file, and the second
  // name has to be free: whatever is under it, hyai's own or not, stays as it is (the installer
  // brings hyai's own in line), and so does a name that cannot be looked at.
  const plain = (file) => {
    try {
      return fs.lstatSync(file).isFile();
    } catch {
      return false;
    }
  };
  const free = (file) => {
    try {
      fs.lstatSync(file);
      return false;
    } catch (e) {
      return Boolean(e) && e.code === 'ENOENT';
    }
  };
  if (!fs.existsSync(path.join(root, 'bin', 'blast.js')) || !plain(own) || !free(second)) return false;
  const text = fs.readFileSync(own, 'utf8');
  if (!text.includes('/bin/hyai.js"')) return false;
  const next = text.replace('# hyai on its own Node', `# blast, ${SECOND_NAME_MARK}, on its own Node`).replace('/bin/hyai.js"', '/bin/blast.js"');
  // Written whole into a new file of its own, which then gets the name only while the name is
  // still free (a hard link never replaces): the launcher is there whole or not at all, and
  // nothing that appeared under the name meanwhile is written over.
  const tmp = path.join(bin, `.blast-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  let made = false;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o755);
    made = true;
    try {
      fs.writeFileSync(fd, next);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(tmp, second);
    return true;
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  } finally {
    if (made) fs.rmSync(tmp, { force: true });
  }
}

/**
 * Puts the release in `file` (a tarball from npm pack: package/...) in place of the hyai in
 * `root`. The old folder stays until the new one is complete, and comes back when the swap fails.
 */
export function replaceOwnInstall(file, root) {
  const stage = fs.mkdtempSync(path.join(path.dirname(root), '.hyai-update-'));
  try {
    const res = spawnSync('tar', ['-xzf', file, '-C', stage], { encoding: 'utf8' });
    const next = path.join(stage, 'package');
    if (res.status !== 0 || !fs.existsSync(path.join(next, 'bin', 'hyai.js')) || !fs.existsSync(path.join(next, 'package.json'))) {
      throw new Error('The download is not a hyai package. Nothing was installed.');
    }
    const old = path.join(stage, 'old');
    fs.renameSync(root, old);
    try {
      fs.renameSync(next, root);
    } catch (e) {
      fs.renameSync(old, root);
      throw e;
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/**
 * True when npm's global bin folder holds a `blast` that is not the one of the hyai in `root`:
 * Blast's own installer links one there (19 Dec 2026). npm refuses a package as a whole over one
 * taken name (EEXIST, and --no-bin-links does not help), so hyai then replaces its own folder,
 * which its own name already points at. Not on Windows, where npm writes its names differently.
 */
export function blastNameTaken(root, globalRoot, { platform = process.platform } = {}) {
  if (platform === 'win32') return false;
  const name = path.join(globalRoot, '..', '..', 'bin', 'blast');
  try {
    if (!fs.lstatSync(name).isSymbolicLink()) return true;
  } catch {
    return false;
  }
  const target = path.resolve(fs.realpathSync(path.dirname(name)), fs.readlinkSync(name));
  return target !== path.join(fs.realpathSync(root), 'bin', 'blast.js');
}

/**
 * True when `root` sits in npm's global folder: only then can hyai update
 * itself with npm install -g. A checkout or another package manager cannot.
 */
export function isGlobalNpmInstall(root, globalRoot) {
  if (!globalRoot) return false;
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const rel = path.relative(real(globalRoot), real(root));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
