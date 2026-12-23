// How omp (oh-my-pi) reads its own arguments: 19.8.9, packages/coding-agent/src/cli/flag-tables.ts,
// cli/args.ts and cli-commands.ts, read on 22 Dec 2026. A seat launch reads them the same way, so
// what blast checks is what omp runs: a value is never taken for a flag, a flag never for a value,
// and `--` ends the flags only where omp thinks so.
//
// On a seat this is an allow list. A flag that is not in these tables is refused, so a flag a newer
// omp adds stays outside a seat until somebody has looked at what it does. (--resume-prefix, for
// programs that wrap omp, is left out on purpose.)

/** Flags that take the next word, whatever it is (also `--`). */
const TAKES_VALUE = [
  '--cwd', '--fork', '--provider', '--model', '--smol', '--slow', '--preset', '--prewalk-into', '--plan-yolo-into',
  '--api-key', '--system-prompt', '--system-prompt-template', '--append-system-prompt', '--agent-name',
  '--provider-session-id', '--prompt-cache-key', '--session-dir', '--session-id', '--export', '--output-schema',
  '--config', '--add-dir', '--hook', '--skill', '--extension', '-e', '--trusted-extension', '--plugin-dir',
  '--mode', '--goal', '--max-time', '--warn-cost', '--max-cost', '--service-tier', '--spinner-interval', '--max-fps',
  '--motion', '--prepaint', '--models', '--tools', '--thinking', '--skills', '--only-mcp', '--approval-mode',
  '--output-schema-mode', '--profile', '--alias',
];
/** Flags that take the next word unless it looks like a flag. */
const MAY_TAKE_VALUE = ['--plan', '--resume', '-r', '--session', '--restore'];
const NO_VALUE = [
  '--help', '-h', '--version', '-v', '--allow-home', '--continue', '-c', '--from-claude', '--from-codex', '--from-agy',
  '--no-session', '--no-tools', '--no-lsp', '--no-pty', '--no-judge', '--no-spotlight', '--offline', '--hide-thinking',
  '--advisor', '--wait-async', '--external-thinking', '--prewalk', '--no-prewalk', '--plan-yolo', '--print', '-p',
  '--print-thoughts', '--no-extensions', '--no-skills', '--no-rules', '--no-context-files', '--no-title', '--no-ui',
  '--auto-approve', '--yolo',
];

const ALWAYS = new Set(TAKES_VALUE);
const MAYBE = new Set(MAY_TAKE_VALUE);
export const OMP_FLAGS = new Set([...TAKES_VALUE, ...MAY_TAKE_VALUE, ...NO_VALUE]);

/** omp's flags that name the session to open; a path among them can pick omp's profile. */
export const OMP_OPENS = ['--resume', '-r', '--session', '--restore'];

/**
 * `args` as omp reads them: `flags`, each { flag, value, typed, known } with its value where omp
 * takes one, and `first`, the index of the first word that is no flag nor a value (-1 when there is
 * none before a `--`). That word is where omp looks for one of its own commands.
 */
export function readOmpArgs(args = []) {
  const list = (Array.isArray(args) ? args : []).map(String);
  const flags = [];
  let first = -1;
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    if (a === '--') break;
    if (!a.startsWith('-') || a === '-') {
      if (first < 0) first = i;
      continue;
    }
    const at = a.startsWith('--') ? a.indexOf('=') : -1;
    const flag = at < 0 ? a : a.slice(0, at);
    const next = list[i + 1];
    const takes = at < 0 && next !== undefined && (ALWAYS.has(flag) || (MAYBE.has(flag) && !next.startsWith('-') && next !== ''));
    const value = at >= 0 ? a.slice(at + 1) : takes ? next : undefined;
    flags.push({ flag, value, typed: takes ? `${a} ${next}` : a, known: OMP_FLAGS.has(flag) });
    if (takes) i += 1;
  }
  return { flags, first };
}

// omp's own subcommands, with their aliases (cli-commands.ts): they manage packages, logins,
// models, sessions and tools and start no coding session. `launch` (omp's default command) and `acp`
// (a session over stdio) are sessions, so they are not here.
const OMP_COMMANDS = new Set([
  'help', 'auth', 'auth-broker', 'auth-gateway', 'agents', 'anonymize', 'bench', 'browser-relay',
  'cleanse', 'collab', 'commit', 'completions', '__complete', 'compress', 'config', 'debug', 'dry-balance',
  'find', 'gc', 'grep', 'gallery', 'git', 'grievances', 'images', 'img', 'if-bench', 'wm-bench', 'size-bench',
  'install', 'join', 'login', 'models', 'mv', 'plugin', 'plugins', 'predict', 'ps', 'say', 'clip', 'play',
  'share', 'secrets', 'session', 'setup', 'shell', 'zsh', 'bash', 'sh', 'read', 'render', 'render-system',
  'skill', 'skills', 'spot', 'spotlight', 'ssh', 'stats', 'stream', 'update', 'usage', 'tiny-models', 'token',
  'toks', 'ttsr', 'worktree', 'wt', 'search', 'q', 'web-search',
]);
// Plugin verbs omp answers with a hint instead of a session (RESERVED_TOP_LEVEL_WORDS and
// reservedTopLevelWordMessage), only as the very first word: alone, as a marketplace action or with
// a name@marketplace.
const OMP_RESERVED = new Set(['extensions', 'list', 'remove', 'uninstall', 'marketplace', 'discover', 'upgrade', 'enable', 'disable']);
const MARKETPLACE_ACTIONS = new Set(['add', 'remove', 'rm', 'update', 'list']);

/** The command of omp's own these arguments run (or its hint), also behind flags; null for a session. */
export function ompCommand(args) {
  const { first: at } = readOmpArgs(args);
  if (at >= 0 && OMP_COMMANDS.has(args[at])) return args[at];
  const [first, second] = args;
  if (!OMP_RESERVED.has(first)) return null;
  if (second === undefined) return first;
  if (first === 'marketplace' && MARKETPLACE_ACTIONS.has(second)) return first;
  return args.slice(1).some((a) => !a.startsWith('-') && a.includes('@')) ? first : null;
}

/**
 * The arguments with the session command in front: `launch` unless `acp` was typed. omp looks for a
 * command behind leading flags and then drops those flags; with `launch` first, every other word is
 * a prompt, also the name of a command this list does not have.
 */
export function asSession(args) {
  const { first } = readOmpArgs(args);
  const typed = first >= 0 && ['launch', 'acp'].includes(args[first]) ? args[first] : null;
  return { command: typed || 'launch', rest: typed ? args.filter((_, i) => i !== first) : [...args] };
}
