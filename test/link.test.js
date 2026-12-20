import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../src/cli.js';
import { appleScript, desktopEntry, ensureLink, fixLink, linkCommand, linkState, parseFixLink, registerLink, removeLink, BUNDLE_ID, LSREGISTER } from '../src/link.js';
import { cacheDir, dataDir } from '../src/paths.js';
import { cleanup, sink, tempEnv } from './helpers.js';

// The Fix my setup button on the Blast page (19 Dec 2026): a blast:// link the operating system
// hands to blast, which opens a terminal that runs `blast fix <agent>`. The link carries nothing
// but one of the six agent ids; anything else is refused before a terminal opens.

const CMD = ['/opt/blast/node', '/opt/blast/lib/bin/blast.js'];

/** A runner that records every program it was asked to run and answers `status`. */
function runner(status = 0, { fail = null } = {}) {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    if (fail && command === fail) return { status: 1, stderr: `${fail} failed` };
    // osacompile makes the app: the plist plutil edits next has to be there.
    if (command === 'osacompile') {
      const app = args[args.indexOf('-o') + 1];
      fs.mkdirSync(path.join(app, 'Contents'), { recursive: true });
      fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), '<plist/>');
    }
    return { status, stderr: '' };
  };
  return { run, calls };
}

/** A throwaway HOME where links may be set up (the helper switches them off for every other test). */
function linkEnv(extra = {}) {
  const env = tempEnv(extra);
  delete env.BLAST_NO_LINK;
  return env;
}

test('a fix link names one of the six agents and nothing else', () => {
  assert.equal(fixLink('codex'), 'blast://fix/codex');
  assert.equal(parseFixLink('blast://fix/codex'), 'codex');
  assert.equal(parseFixLink('BLAST://fix/Claude/'), 'claude');
  assert.equal(parseFixLink(' blast://fix/t3 '), 't3');
  for (const bad of ['blast://fix/agy', 'blast://fix/', 'blast://run/codex', 'blast://fix/codex?prompt=x', 'blast://fix/codex/extra',
    'blast://fix/codex;rm -rf ~', "blast://fix/codex' && x", 'https://hostyourai.com/app/blast', 'blast:fix/codex', '', null, undefined]) {
    assert.equal(parseFixLink(bad), null, String(bad));
  }
});

test('the link opens the Blast installer\'s own launcher when there is one, else this Node and this program', () => {
  const env = tempEnv();
  try {
    const launcher = path.join(env.HOME, '.blast', 'bin', 'blast');
    fs.mkdirSync(path.dirname(launcher), { recursive: true });
    fs.writeFileSync(launcher, '#!/bin/sh\n', { mode: 0o755 });
    assert.deepEqual(linkCommand({ ...env, BLAST_HOME: path.join(env.HOME, '.blast') }), [launcher]);
    const plain = linkCommand(env);
    assert.equal(plain.length, 2);
    assert.equal(plain[0], process.execPath);
    assert.match(plain[1], /bin[\\/]blast\.js$/);
    assert.ok(fs.existsSync(plain[1]));
  } finally {
    cleanup(env);
  }
});

test('on a Mac the link app hands the link to blast link, quoted, in the background', () => {
  const src = appleScript(['/Users/a b/.blast/bin/blast']);
  assert.match(src, /^on open location theURL$/m);
  assert.match(src, /do shell script quoted form of "\/Users\/a b\/\.blast\/bin\/blast" & " link " & quoted form of theURL & " >\/dev\/null 2>&1 &"/);
  assert.match(src, /^end open location$/m);
  // A quote or a backslash in a path stays inside the AppleScript string.
  assert.match(appleScript(['/x/"y\\z']), /quoted form of "\/x\/\\"y\\\\z"/);
});

test('on Linux the desktop entry opens blast link in a terminal for blast:// links', () => {
  const entry = desktopEntry(['/home/a b/.blast/bin/blast']);
  assert.match(entry, /^\[Desktop Entry\]$/m);
  assert.match(entry, /^Exec="\/home\/a b\/\.blast\/bin\/blast" link %u$/m);
  assert.match(entry, /^Terminal=true$/m);
  assert.match(entry, /^NoDisplay=true$/m);
  assert.match(entry, /^MimeType=x-scheme-handler\/blast;$/m);
  assert.match(desktopEntry(['/x/$y"z%']), /^Exec="\/x\/\\\$y\\"z%%" link %u$/m);
});

test('registering on a Mac: the app is compiled, takes blast:// links, and is known to the system', () => {
  const env = linkEnv();
  try {
    const { run, calls } = runner();
    const got = registerLink({ env, platform: 'darwin', run, command: CMD });
    assert.equal(got.ok, true, JSON.stringify(got));
    const app = path.join(dataDir(env), 'Blast Link.app');
    const plist = path.join(app, 'Contents', 'Info.plist');
    assert.deepEqual(calls[0].slice(0, 3), ['osacompile', '-o', app]);
    assert.ok(calls.some((c) => c.join(' ') === `plutil -replace CFBundleIdentifier -string ${BUNDLE_ID} ${plist}`));
    const types = calls.find((c) => c[0] === 'plutil' && c[2] === 'CFBundleURLTypes');
    assert.deepEqual(JSON.parse(types[4]), [{ CFBundleURLName: BUNDLE_ID, CFBundleURLSchemes: ['blast'] }]);
    assert.ok(calls.some((c) => c[0] === 'plutil' && c[2] === 'LSUIElement'), 'no icon in the Dock while it hands a link on');
    assert.deepEqual(calls[calls.length - 1], [LSREGISTER, '-f', app]);
    // The script it compiled is gone again; what it does is in the app.
    assert.deepEqual(fs.readdirSync(dataDir(env)).filter((f) => f.endsWith('.applescript')), []);
    assert.equal(linkState({ env, platform: 'darwin', command: CMD }), 'on');
  } finally {
    cleanup(env);
  }
});

test('registering on Linux: the desktop entry, then blast:// as its default', () => {
  const env = linkEnv({ XDG_DATA_HOME: '' });
  try {
    const { run, calls } = runner();
    const got = registerLink({ env, platform: 'linux', run, command: CMD });
    assert.equal(got.ok, true);
    const file = path.join(env.HOME, '.local', 'share', 'applications', 'blast-link.desktop');
    assert.match(fs.readFileSync(file, 'utf8'), /^Exec="\/opt\/blast\/node" "\/opt\/blast\/lib\/bin\/blast\.js" link %u$/m);
    assert.deepEqual(calls[0], ['xdg-mime', 'default', 'blast-link.desktop', 'x-scheme-handler/blast']);
  } finally {
    cleanup(env);
  }
});

test('a step that fails says which, and nothing claims the link works', () => {
  const env = linkEnv();
  try {
    const { run } = runner(0, { fail: 'osacompile' });
    const got = registerLink({ env, platform: 'darwin', run, command: CMD });
    assert.equal(got.ok, false);
    assert.match(got.why, /osacompile/);
    assert.notEqual(linkState({ env, platform: 'darwin', command: CMD }), 'on');
    assert.equal(registerLink({ env, platform: 'win32', run, command: CMD }).ok, false, 'Windows runs blast under WSL: no link there');
  } finally {
    cleanup(env);
  }
});

test('ensureLink sets the link up once, again when the command moved, never after blast link off or with BLAST_NO_LINK', () => {
  const env = linkEnv();
  try {
    const err = sink();
    const first = runner();
    ensureLink({ env, platform: 'darwin', run: first.run, command: CMD, err });
    assert.ok(first.calls.length > 0);
    assert.match(err.text(), /Blast page can now open hyai fix on this computer/);
    const again = runner();
    ensureLink({ env, platform: 'darwin', run: again.run, command: CMD, err: sink() });
    assert.deepEqual(again.calls, [], 'set up already: nothing runs');
    const moved = runner();
    ensureLink({ env, platform: 'darwin', run: moved.run, command: ['/elsewhere/blast'], err: sink() });
    assert.ok(moved.calls.length > 0, 'a new launcher: set up again');
    removeLink({ env, platform: 'darwin', run: runner().run });
    const off = runner();
    ensureLink({ env, platform: 'darwin', run: off.run, command: CMD, err: sink() });
    assert.deepEqual(off.calls, []);
    assert.equal(linkState({ env, platform: 'darwin', command: CMD }), 'off');
    const optedOut = runner();
    ensureLink({ env: { ...linkEnv(), BLAST_NO_LINK: '1' }, platform: 'darwin', run: optedOut.run, command: CMD, err: sink() });
    assert.deepEqual(optedOut.calls, []);
  } finally {
    cleanup(env);
  }
});

test('blast link refuses anything but a fix link, and opens nothing for it', async () => {
  const env = linkEnv();
  try {
    const { run, calls } = runner();
    await assert.rejects(main(['link', 'blast://fix/codex;open -a Calculator'], { program: 'blast', env, out: sink(), err: sink(), run, platform: 'darwin' }), /not a link blast opens/);
    await assert.rejects(main(['link', 'blast://fix/agy'], { program: 'blast', env, out: sink(), err: sink(), run, platform: 'darwin' }), /not a link blast opens/);
    assert.deepEqual(calls, []);
  } finally {
    cleanup(env);
  }
});

test('from the Mac link app (no terminal) blast link opens a terminal that runs blast fix for that agent', async () => {
  const env = linkEnv();
  try {
    const { run, calls } = runner();
    const status = await main(['link', 'blast://fix/codex'], { program: 'blast', env, out: sink(), err: sink(), run, platform: 'darwin', interactive: false, linkCommand: CMD });
    assert.equal(status, 0);
    const file = path.join(cacheDir(env), 'link', 'blast-fix-codex.command');
    assert.deepEqual(calls, [['open', file]]);
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /^#!\/bin\/sh$/m);
    assert.match(text, new RegExp(`^cd '${path.join(dataDir(env), 'fix').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}' \\|\\| exit 1$`, 'm'));
    assert.match(text, /^exec '\/opt\/blast\/node' '\/opt\/blast\/lib\/bin\/blast\.js' fix codex --from-page$/m);
    assert.equal(fs.statSync(file).mode & 0o777, 0o700);
    assert.ok(fs.statSync(path.join(dataDir(env), 'fix')).isDirectory(), 'the agent gets a folder of its own');
  } finally {
    cleanup(env);
  }
});

test('in a terminal (Linux opens one for the link) blast link runs blast fix itself, from the page', async () => {
  const env = linkEnv();
  try {
    const asked = [];
    const status = await main(['link', 'blast://fix/pi'], { program: 'blast', env, out: sink(), err: sink(), run: runner().run, platform: 'linux', interactive: true, chdir: () => {}, fixImpl: async (args) => { asked.push(args); return 0; } });
    assert.equal(status, 0);
    assert.deepEqual(asked, [['pi', '--from-page']]);
  } finally {
    cleanup(env);
  }
});

test('blast link off removes the link app and remembers it; blast link on sets it up again', async () => {
  const env = linkEnv();
  try {
    const { run, calls } = runner();
    registerLink({ env, platform: 'darwin', run, command: CMD });
    const out = sink();
    assert.equal(await main(['link', 'off'], { program: 'blast', env, out, err: sink(), run, platform: 'darwin', linkCommand: CMD }), 0);
    const app = path.join(dataDir(env), 'Blast Link.app');
    assert.ok(calls.some((c) => c.join(' ') === `${LSREGISTER} -u ${app}`));
    assert.equal(fs.existsSync(app), false);
    assert.match(out.text(), /no longer open blast here/);
    assert.equal(linkState({ env, platform: 'darwin', command: CMD }), 'off');
    const on = sink();
    assert.equal(await main(['link', 'on'], { program: 'blast', env, out: on, err: sink(), run, platform: 'darwin', linkCommand: CMD }), 0);
    assert.equal(linkState({ env, platform: 'darwin', command: CMD }), 'on');
    assert.match(on.text(), /Fix my setup on the Blast page now opens blast fix here/);
  } finally {
    cleanup(env);
  }
});

test('blast doctor says whether Fix my setup on the Blast page opens here, and how to switch it', async () => {
  const { doctor } = await import('../src/commands/doctor.js');
  const env = linkEnv();
  try {
    const io = { program: 'blast', platform: 'darwin', linkCommand: CMD, fetchImpl: async () => { throw new Error('offline'); } };
    const missing = sink();
    await doctor([], { ...io, env, out: missing });
    assert.match(missing.text(), /^note {2}Fix my setup on the Blast page does not open blast here yet\. Set it up: hyai link on$/m);
    registerLink({ env, platform: 'darwin', run: runner().run, command: CMD });
    const on = sink();
    await doctor([], { ...io, env, out: on });
    assert.match(on.text(), /^pass {2}Fix my setup on the Blast page opens hyai fix here \(a blast:\/\/ link\)$/m);
    const off = sink();
    await doctor([], { ...io, env: { ...env, BLAST_NO_LINK: '1' }, out: off });
    assert.match(off.text(), /^skip {2}Fix my setup on the Blast page does not open blast here \(switched off\)\. On: hyai link on$/m);
    const hyai = sink();
    await doctor([], { ...io, program: 'hyai', env, out: hyai });
    assert.doesNotMatch(hyai.text(), /Fix my setup/);
  } finally {
    cleanup(env);
  }
});
