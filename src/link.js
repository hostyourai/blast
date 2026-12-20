import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cacheDir, dataDir, homeDir } from './paths.js';

// The Fix my setup button on the Blast page (19 Dec 2026): a blast:// link. The operating system
// hands it to blast, which opens a terminal that runs `blast fix <agent>`. Weighed against a
// request the page leaves on the server for the next blast start (nothing opens on the click) and
// a port on 127.0.0.1 the page calls (needs blast running, and Chrome asks for local network
// access): a link is what a click on a page can open without anything running.
//
// The link carries one of the six agent ids and nothing else: no prompt, no key, no path. What a
// web page can make blast do with it is open a terminal that asks before it checks that agent.
// Set up quietly once, the first time blast starts a session on this machine (and by blast fix):
//   macOS  a small AppleScript app in blast's data folder ("Blast Link"), compiled with
//          osacompile, that takes blast:// links (CFBundleURLTypes), registered with
//          LaunchServices. It hands the link to `blast link`, which writes a .command file
//          and opens it, so Terminal (or the person's own terminal for .command files)
//          opens it. No Automation permission is needed for that.
//   Linux  a desktop entry with Terminal=true, the default for x-scheme-handler/blast.
//   other  nothing: on Windows blast runs under WSL, where a browser link does not reach.
// Off: `blast link off` (remembered), or BLAST_NO_LINK=1 in the shell.

export const SCHEME = 'blast';
/** The agents a link can name: the six that carry a Blast seat (first-run.js BLAST_ORDER). */
export const FIX_HARNESSES = ['claude', 'codex', 'opencode', 'pi', 'hermes', 't3'];
export const LINK_APP = 'Blast Link.app';
export const LINK_DESKTOP = 'blast-link.desktop';
export const BUNDLE_ID = 'com.hostyourai.blast.link';
export const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const SUPPORTED = ['darwin', 'linux'];
const SCRIPT = fileURLToPath(new URL('../bin/blast.js', import.meta.url));

/** The link that opens `blast fix <id>`. */
export function fixLink(id) {
  return `${SCHEME}://fix/${id}`;
}

/** The agent a link names, or null for anything that is not exactly blast://fix/<one of the six>. */
export function parseFixLink(url) {
  if (typeof url !== 'string') return null;
  const m = /^blast:\/\/fix\/([a-z0-9]+)\/?$/i.exec(url.trim());
  if (!m) return null;
  const id = m[1].toLowerCase();
  return FIX_HARNESSES.includes(id) ? id : null;
}

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The program the link starts: the Blast installer's launcher when this runs under it (its path
 * stays the same through updates, its Node does not), else this Node with this program.
 */
export function linkCommand(env = process.env, { node = process.execPath, script = SCRIPT } = {}) {
  const launcher = env.BLAST_HOME ? path.join(env.BLAST_HOME, 'bin', 'blast') : null;
  return launcher && executable(launcher) ? [launcher] : [node, script];
}

/** The AppleScript of the Mac link app: the link goes to `blast link`, quoted, in the background. */
export function appleScript(command) {
  const literal = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const program = command.map((part) => `quoted form of ${literal(part)}`).join(' & " " & ');
  return [
    '-- Written by blast: hands a blast:// link from the Blast page to blast link. Off: blast link off',
    'on open location theURL',
    `\tdo shell script ${program} & " link " & quoted form of theURL & " >/dev/null 2>&1 &"`,
    'end open location',
    '',
  ].join('\n');
}

/** The Linux desktop entry: `blast link <url>` in a terminal, for blast:// links only. */
export function desktopEntry(command) {
  // The desktop entry spec: an argument in double quotes, with " ` $ \ escaped, and % written %%.
  const quote = (s) => `"${String(s).replace(/([\\"`$])/g, '\\$1').replace(/%/g, '%%')}"`;
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Blast',
    'Comment=Opens blast fix from the Blast page',
    `Exec=${command.map(quote).join(' ')} link %u`,
    'Terminal=true',
    'NoDisplay=true',
    'MimeType=x-scheme-handler/blast;',
    '',
  ].join('\n');
}

function markerFile(env) {
  return path.join(dataDir(env), 'link.json');
}

function readMarker(env) {
  try {
    const m = JSON.parse(fs.readFileSync(markerFile(env), 'utf8'));
    return m && typeof m === 'object' ? m : null;
  } catch {
    return null;
  }
}

function writeMarker(env, data) {
  fs.mkdirSync(dataDir(env), { recursive: true, mode: 0o700 });
  fs.writeFileSync(markerFile(env), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function sameCommand(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
}

function macApp(env) {
  return path.join(dataDir(env), LINK_APP);
}

function linuxEntry(env) {
  const base = env.XDG_DATA_HOME || path.join(homeDir(env), '.local', 'share');
  return path.join(base, 'applications', LINK_DESKTOP);
}

/** Runs a program quietly: { status, stderr }. Never through a shell. */
export function runQuiet(command, args) {
  const res = spawnSync(command, args, { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { status: res.error ? null : res.status, stderr: res.error ? res.error.message : String(res.stderr || '') };
}

function step(run, command, args) {
  const res = run(command, args);
  if (res && res.status === 0) return null;
  const said = String((res && res.stderr) || '').trim().split('\n')[0];
  return `${path.basename(command)} did not work${said ? ` (${said})` : ''}`;
}

function registerMac(env, run, command) {
  const dir = dataDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const app = macApp(env);
  const src = path.join(dir, 'blast-link.applescript');
  fs.writeFileSync(src, appleScript(command), { mode: 0o600 });
  fs.rmSync(app, { recursive: true, force: true });
  try {
    const plist = path.join(app, 'Contents', 'Info.plist');
    const why = step(run, 'osacompile', ['-o', app, src])
      || step(run, 'plutil', ['-replace', 'CFBundleIdentifier', '-string', BUNDLE_ID, plist])
      || step(run, 'plutil', ['-replace', 'CFBundleURLTypes', '-json', JSON.stringify([{ CFBundleURLName: BUNDLE_ID, CFBundleURLSchemes: [SCHEME] }]), plist])
      || step(run, 'plutil', ['-replace', 'LSUIElement', '-bool', 'YES', plist]);
    if (why) return { ok: false, why, where: app };
    // The edited plist no longer matches the app's own signature: sign it again for this machine.
    step(run, 'codesign', ['--force', '--sign', '-', app]);
    const known = step(run, LSREGISTER, ['-f', app]);
    return known ? { ok: false, why: known, where: app } : { ok: true, where: app };
  } finally {
    fs.rmSync(src, { force: true });
  }
}

function registerLinux(env, run, command) {
  const file = linuxEntry(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, desktopEntry(command), { mode: 0o644 });
  const why = step(run, 'xdg-mime', ['default', LINK_DESKTOP, `x-scheme-handler/${SCHEME}`]);
  // Some desktops read MimeType from this cache; where the tool is missing nothing is lost.
  step(run, 'update-desktop-database', [path.dirname(file)]);
  return why ? { ok: false, why, where: file } : { ok: true, where: file };
}

/**
 * Sets the link up on this machine now, also after `blast link off` (which this undoes).
 * Returns { ok, where, why }. Remembers what it set up, so ensureLink does not repeat it.
 */
export function registerLink({ env = process.env, platform = process.platform, run = runQuiet, command = linkCommand(env) } = {}) {
  if (!SUPPORTED.includes(platform)) return { ok: false, why: 'links from a browser reach blast on macOS and Linux only (on Windows blast runs under WSL)' };
  let got;
  try {
    got = platform === 'darwin' ? registerMac(env, run, command) : registerLinux(env, run, command);
  } catch (e) {
    got = { ok: false, why: e.message };
  }
  try {
    writeMarker(env, { platform, command, where: got.where || null, ok: got.ok, at: new Date().toISOString() });
  } catch { /* the next start tries again */ }
  return got;
}

/** Removes the link from this machine and remembers that, so it is not set up again by itself. */
export function removeLink({ env = process.env, platform = process.platform, run = runQuiet } = {}) {
  if (platform === 'darwin') {
    const app = macApp(env);
    if (fs.existsSync(app)) step(run, LSREGISTER, ['-u', app]);
    fs.rmSync(app, { recursive: true, force: true });
  } else if (platform === 'linux') {
    fs.rmSync(linuxEntry(env), { force: true });
  }
  writeMarker(env, { off: true, at: new Date().toISOString() });
}

/** 'on', 'off' (blast link off or BLAST_NO_LINK), 'missing', 'failed' or 'unsupported'. */
export function linkState({ env = process.env, platform = process.platform, command = linkCommand(env) } = {}) {
  if (!SUPPORTED.includes(platform)) return 'unsupported';
  if (env.BLAST_NO_LINK === '1') return 'off';
  const m = readMarker(env);
  if (m && m.off) return 'off';
  if (!m || !sameCommand(m.command, command) || !m.where || !fs.existsSync(m.where)) return 'missing';
  return m.ok ? 'on' : 'failed';
}

/**
 * The link, set up once: at the start of an interactive blast session and by blast fix. Again only
 * when the program it starts moved; never after blast link off, never with BLAST_NO_LINK=1, and a
 * try that failed is not repeated at every start (blast link on tries again). One line when it
 * was set up. Never throws and never stops a session.
 */
export function ensureLink({ env = process.env, platform = process.platform, run = runQuiet, command = linkCommand(env), err = null } = {}) {
  try {
    const state = linkState({ env, platform, command });
    if (state === 'on' || state === 'off' || state === 'unsupported') return null;
    const m = readMarker(env);
    if (state === 'failed' || (m && m.ok === false && sameCommand(m.command, command))) return null;
    const got = registerLink({ env, platform, run, command });
    if (got.ok && err) err.write('hyai code: Fix my setup on the Blast page can now open hyai fix on this computer (a blast:// link). Off: hyai link off\n');
    return got;
  } catch {
    return null;
  }
}

/**
 * The .command file the Mac link app has opened in a terminal: `blast fix <id> --from-page`, run
 * in blast's own fix folder (not a project, not the home folder). Only the checked id goes in.
 */
export function writeCommandFile({ env = process.env, harness, command = linkCommand(env) }) {
  if (!FIX_HARNESSES.includes(harness)) throw new Error(`not an agent blast fixes: ${harness}`);
  const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const dir = path.join(cacheDir(env), 'link');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const work = fixFolder(env);
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `blast-fix-${harness}.command`);
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, [
    '#!/bin/sh',
    `# Written by blast for Fix my setup on the Blast page: checks ${harness} and opens an agent to finish it.`,
    `cd ${quote(work)} || exit 1`,
    `exec ${command.map(quote).join(' ')} fix ${harness} --from-page`,
    '',
  ].join('\n'), { mode: 0o700, flag: 'wx' });
  fs.chmodSync(file, 0o700);
  return file;
}

/** The folder an agent opened from the page works in: blast's own, empty, private. */
export function fixFolder(env = process.env) {
  return path.join(dataDir(env), 'fix');
}
