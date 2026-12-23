import { organisationCommand } from './organisation.js';
import { desktopAuth } from './desktop-app.js';
import { VERSION } from './version.js';
import { UserError } from './errors.js';
import { login, logout } from './commands/login.js';
import { models } from './commands/models.js';
import { budget } from './budget.js';
import { last } from './commands/last.js';
import { code, run } from './commands/code.js';
import { config } from './commands/config.js';
import { doctor } from './commands/doctor.js';
import { help } from './commands/help.js';
import { update } from './commands/update.js';
import { mcp } from './commands/mcp.js';
import { setup } from './commands/setup.js';
import { whoami } from './commands/whoami.js';
import { use } from './blast-use.js';
import { board } from './commands/board.js';
import { chatgpt } from './commands/chatgpt.js';
import { capacity } from './commands/capacity.js';
import { fix } from './commands/fix.js';
import { link } from './commands/link.js';
import { renameText, renamed } from './program-name.js';
import { sessionLook } from './blast-look.js';

const COMMANDS = { setup, login, logout, models, last, code, run, config, doctor, whoami, use, help, update, mcp, board, capacity, fix, link, chatgpt, budget };
/** The commands by name: what "hyai" is followed by where it is the command typed (program-name.js). */
export const COMMAND_NAMES = Object.keys(COMMANDS);

/**
 * Splits argv into the command and what belongs to it. Everything after
 * "code" is kept exactly as typed, flags included, because it is the agent's.
 */
export function parse(argv) {
  const [first, ...rest] = argv;
  // Bare `hyai` opens the agent in this folder, and `hyai -c` continues the
  // last session: one word to start working, the way terminal agents do.
  if (first === undefined) return { command: 'code', args: [] };
  // The agent continues in its own words (code.js): Codex has no -c for it, its -c is --config.
  if (first === '-c' || first === '--continue') return { command: 'code', args: rest, continueLast: first };
  // `hyai --pay-as-you-go`: the same start, on the shared router on purpose (blast.js); `blast
  // --team-router`: the same start, on the team router's sign-in instead of a Blast seat (seat-first.js).
  if (first === '--pay-as-you-go' || first === '--team-router' || first === '--seat-only') return { command: 'code', args: argv };
  if (first === 'help' || first === '--help' || first === '-h') return { command: 'help', args: rest };
  if (first === '--version' || first === '-v' || first === 'version') return { command: 'version', args: [] };
  return { command: first, args: rest };
}

/**
 * `io.program` is the name the program was started under: hyai, or blast, its second name
 * (program-name.js). The commands are the same; what they print names the one that was typed.
 */
export async function main(argv, io = {}) {
  if (argv[0] === '_chatgpt-auth') return desktopAuth(argv.slice(1), io);
  const { program = 'hyai', ...rest } = io;
  if (program === 'hyai') return dispatch(argv, { ...rest, program });
  // Under blast a session's lines are quiet on a colour terminal (blast-look.js), after the renaming.
  const err = program === 'blast' ? sessionLook(rest.err || process.stderr, rest.env || process.env) : rest.err || process.stderr;
  const said = { ...rest, program, out: renamed(rest.out || process.stdout, program, COMMAND_NAMES), err: renamed(err, program, COMMAND_NAMES) };
  try {
    return await dispatch(argv, said);
  } catch (e) {
    if (e instanceof UserError) e.message = renameText(e.message, program, COMMAND_NAMES);
    throw e;
  }
}

async function dispatch(argv, io) {
  const { command, args, continueLast } = parse(argv);
  if (command === 'version') {
    (io.out || process.stdout).write(`${VERSION}\n`);
    return 0;
  }
  const run = COMMANDS[command];
  if (!run) throw new UserError(`Unknown command "${command}". Run "hyai help".`, 2);
  return run(args, organisationCommand(command, args, continueLast ? { ...io, continueLast } : io));
}
