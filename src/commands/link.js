import { UserError } from '../errors.js';
import { fixFolder, linkCommand, linkState, parseFixLink, registerLink, removeLink, runQuiet, writeCommandFile } from '../link.js';
import { fix } from './fix.js';
import fs from 'node:fs';

// blast link (19 Dec 2026): what the operating system runs for a blast:// link (link.js), and the
// switch for it.
//   blast link blast://fix/<agent>   from the Blast page's Fix my setup: blast fix <agent>, asked first
//   blast link on | off              set the link up on this computer, or remove it for good
//   blast link                       whether it is on

export async function link(args = [], io = {}) {
  const {
    env = process.env,
    out = process.stdout,
    err = process.stderr,
    input = process.stdin,
    platform = process.platform,
    run = runQuiet,
    interactive = Boolean(input && input.isTTY && out && out.isTTY && err && err.isTTY),
    fixImpl = fix,
    chdir = (dir) => process.chdir(dir),
  } = io;
  const command = io.linkCommand || linkCommand(env);
  const [first] = args;

  if (first === 'off') {
    removeLink({ env, platform, run });
    out.write('Links from the Blast page no longer open blast here. On again: hyai link on\n');
    return 0;
  }
  if (first === 'on') {
    const got = registerLink({ env, platform, run, command });
    if (!got.ok) throw new UserError(`The link could not be set up here: ${got.why}. Fix my setup still works as a command: hyai fix <agent>`);
    out.write('Fix my setup on the Blast page now opens hyai fix here. Off: hyai link off\n');
    return 0;
  }
  if (first === undefined) {
    const state = linkState({ env, platform, command });
    const lines = {
      on: 'Fix my setup on the Blast page opens hyai fix here. Off: hyai link off',
      off: 'Links from the Blast page do not open blast here. On: hyai link on',
      missing: 'The link for Fix my setup is not set up here yet. Set it up: hyai link on',
      failed: 'The link for Fix my setup could not be set up here. Try again: hyai link on',
      unsupported: 'Links from a browser reach blast on macOS and Linux. Here: hyai fix <agent>',
    };
    out.write(`${lines[state]}\n`);
    return 0;
  }

  // A link: exactly blast://fix/<one of the six>, or nothing opens (a web page can send any link).
  const harness = parseFixLink(first);
  if (!harness) throw new UserError('This is not a link blast opens. From the Blast page, Fix my setup sends blast://fix/<agent>; here: hyai fix <agent>', 2);
  if (interactive) {
    // A terminal opened for the link (Linux: Terminal=true). The agent works in blast's own folder.
    const dir = fixFolder(env);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    chdir(dir);
    return fixImpl([harness, '--from-page'], { ...io, env, out, err, input, interactive });
  }
  // No terminal (the Mac link app runs this in the background): open one that runs blast fix.
  const file = writeCommandFile({ env, harness, command });
  const opener = platform === 'darwin' ? ['open', [file]] : ['x-terminal-emulator', ['-e', file]];
  const res = run(opener[0], opener[1]);
  return res && res.status === 0 ? 0 : 1;
}
