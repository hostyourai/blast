import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.js';

// The PID is the filename so two contenders for a stale lock can only remove
// the dead owner's marker, never the marker of the one that got there first.
function clearStale(lock, busy) {
  const stat = fs.lstatSync(lock, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw busy;
  const entries = fs.readdirSync(lock);
  if (!entries.length) return;
  const [owner] = entries;
  if (entries.length !== 1 || !/^[1-9]\d*(?:\.[1-9]\d*)?$/.test(owner)) throw busy;
  for (const pid of owner.split('.')) {
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      if (error.code === 'ESRCH') continue;
      throw busy;
    }
    throw busy;
  }
  fs.rmSync(path.join(lock, owner), { force: true });
}

/** Publish a complete, nonempty lock directory in one rename. */
export function lockFolder(folder, message) {
  const lock = path.join(folder, '.hyai.lock');
  const busy = new UserError(message);
  let owner = String(process.pid);
  clearStale(lock, busy);
  const pending = fs.mkdtempSync(lock + '-');
  try {
    fs.writeFileSync(path.join(pending, owner), '', { flag: 'wx', mode: 0o600 });
    fs.renameSync(pending, lock);
  } catch (error) {
    fs.rmSync(pending, { recursive: true, force: true });
    if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw busy;
    throw error;
  }
  const unlock = () => {
    fs.unlinkSync(path.join(lock, owner));
    try {
      fs.rmdirSync(lock);
    } catch (error) {
      // Another owner can already have replaced the empty directory.
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
    }
  };
  // The app can outlive its launcher. Publish both PIDs in one rename.
  unlock.track = (pid) => {
    const both = `${owner}.${pid}`;
    fs.renameSync(path.join(lock, owner), path.join(lock, both));
    owner = both;
  };
  return unlock;
}
