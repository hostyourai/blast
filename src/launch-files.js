import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// The files one launch hands its agent (review of the unlimited Blast CLI, 17 Dec 2026): an
// OpenCode config, Claude Code's settings, Codex's model list. They used to have one fixed name
// per agent, so a second launch could rewrite the file before the first agent read it: a router
// launch then read an endpoint's address with the HostYourAI key in its environment, or two
// endpoints each other's keys. Each launch now writes files of its own, named after the hyai
// process that waits for the agent, and the next launch clears the files of a process that is
// gone. They are not removed when the agent exits: what the agent read is still there to look at
// until the next launch, and a crash leaves nothing behind for longer than that.

const MARK = /-launch-(\d+)-[0-9a-f]{8}(?:\.[A-Za-z0-9]+)?$/;

function alive(pid) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: a process of another user holds that number, so it is not ours to judge.
    return err.code === 'EPERM';
  }
}

/** Removes the files in `dir` of launches whose hyai process is gone. Never throws. */
export function sweepLaunchFiles(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const hit = MARK.exec(name);
    if (!hit || alive(Number(hit[1]))) continue;
    try {
      fs.rmSync(path.join(dir, name), { force: true });
    } catch { /* the next launch tries again */ }
  }
}

/**
 * A new path for one file of this launch in `dir` (made 0700): `name` with this process and a
 * random part, "opencode.json" as "opencode-launch-<pid>-<random>.json".
 */
export function launchFile(dir, name) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  sweepLaunchFiles(dir);
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  return path.join(dir, `${base}-launch-${process.pid}-${randomBytes(4).toString('hex')}${ext}`);
}

/** Writes a new file of this launch: never through a file or link somebody put there. */
export function writeLaunchFile(file, text) {
  fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  return file;
}
