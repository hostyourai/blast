import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { configDir } from './paths.js';

// One seat, one sign-in (17 Dec 2026): every request on a Blast seat names
// this install next to the session's name (x-blast-machine, telemetry.js seatHeaders), so the
// router can warn, then block, a second machine on one seat. The id is random: it says nothing
// about the machine, the person or the network (no fingerprinting). Made once, on the first
// launch on a seat, and kept in the config folder, readable only by the user.

const ID = /^[0-9a-f]{32}$/;

/** Where the install id lives: next to the settings. */
export function machineFile(env = process.env) {
  return path.join(configDir(env), 'machine.json');
}

function read(file) {
  try {
    const id = JSON.parse(fs.readFileSync(file, 'utf8')).id;
    return typeof id === 'string' && ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * This install's id, made on first use. Two launches at the same first moment agree on one: the
 * file is linked into place only when it is not there yet. Null when the folder cannot be
 * written; a launch then goes without the header, never stops for it.
 */
export function machineId(env = process.env) {
  const file = machineFile(env);
  const found = read(file);
  if (found) {
    // A file restored or copied with wider rights is made the user's own again (review of 17 Dec
    // 2026). A link, or a file of another user, is no id of this install: the launch goes without.
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) return null;
      fs.chmodSync(file, 0o600);
      fs.chmodSync(path.dirname(file), 0o700);
    } catch {
      return null;
    }
    return found;
  }
  try {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ id: randomBytes(16).toString('hex') })}\n`, { mode: 0o600, flag: 'wx' });
    try {
      // A broken file is replaced; a good one somebody else wrote just now is kept.
      if (fs.existsSync(file) && !read(file)) fs.rmSync(file, { force: true });
      fs.linkSync(tmp, file);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return read(file);
  } catch {
    return null;
  }
}
