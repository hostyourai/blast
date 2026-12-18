import { main } from './cli.js';
import { isOwnInstall, linkSecondName, packageRoot } from './update.js';

/**
 * An install in hyai's own folder (~/.hyai) has a launcher per name. One that got this version
 * through the updater of before the second name has only hyai's: the other is put next to it
 * here, once and quietly. Never a reason not to start.
 */
function secondNameInPlace() {
  try {
    const root = packageRoot();
    if (isOwnInstall(root)) linkSecondName(root);
  } catch { /* the installer writes it on its next run */ }
}

/** The program under one of its names (bin/hyai.js, bin/blast.js): runs it and sets the exit status. */
export function start(program) {
  secondNameInPlace();
  return main(process.argv.slice(2), { program }).then(
    (code) => {
      process.exitCode = typeof code === 'number' ? code : 0;
    },
    (err) => {
      // Errors meant for the user carry a plain message (cli.js names the command typed in it).
      // Anything else is a bug, so show the stack when HYAI_DEBUG is set.
      const message = err && err.message ? err.message : String(err);
      process.stderr.write(`${program}: ${message}\n`);
      if (process.env.HYAI_DEBUG && err && err.stack) {
        process.stderr.write(`${err.stack}\n`);
      }
      process.exitCode = err && typeof err.exitCode === 'number' ? err.exitCode : 1;
    },
  );
}
