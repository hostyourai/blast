// hyai has a second name, blast (14 Dec 2026): one program, started under either. What it
// prints then names the command the person typed, so the line they copy works: "blast login",
// not "hyai login". Only hyai as the command is renamed: in front of one of its own commands or
// options, as a row of the help page, and in the title with its version. Everything else keeps
// its name: a model id (hyai/auto), a key (hyai-rt-...), a folder (~/.hyai), a header
// (x-hyai-key), the package (hyai-code), a variable (HYAI_API_KEY), and any value a router or a
// person stored, such as a team, a profile or a key that is called hyai. The program in a
// sentence ("hyai never uses sudo") stays hyai too: blast is its second name, so that is true
// under both.

export const NAMES = ['hyai', 'blast'];

// The options hyai takes without a command (cli.js).
const OPTIONS = ['-c', '--continue', '--pay-as-you-go', '--team-router', '--seat-only', '--version', '--help', '-h'];

const escape = (word) => word.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
const rules = new Map();

/** "hyai" where it is the command, for a program with these commands. */
function commandWord(commands) {
  const key = commands.join(' ');
  if (!rules.has(key)) {
    const next = [...commands, ...OPTIONS].map(escape).join('|');
    rules.set(key, new RegExp(
      // In a sentence or a row: before a command or an option, or the title's version.
      `(^|[^\\w/.~-])hyai(?= (?:${next})(?![\\w-])| \\d+\\.\\d)`
      // The help page's row for the bare command: two spaces in, a column gap after it.
      + '|^( {2})hyai(?= {2,}\\S)',
      'gm',
    ));
  }
  return rules.get(key);
}

// "hyai code" as the session command in a sentence: not a line's label ("hyai code: ..."), not
// with options after it (those stay "blast code --model ..."), not a longer word.
const SESSION_COMMAND = /(^|[^\w/.~-])hyai code(?![\w:-]| -)/g;

/** `text` with the command renamed, for the name the program was started under. */
export function renameText(text, name, commands = []) {
  if (name === 'hyai' || !NAMES.includes(name)) return text;
  const whole = String(text);
  // Output for a script (--json) is data, not a sentence: it is the same under both names.
  if (/^\s*[[{]/.test(whole)) return whole;
  const word = commandWord(commands);
  const extra = name.length - 'hyai'.length;
  return whole.split('\n').map((given) => {
    // The one command is the program's own name (17 Dec 2026): "Start with: blast", not "blast code".
    const line = given.replace(SESSION_COMMAND, (_all, before) => `${before}${name}`);
    word.lastIndex = 0;
    const hit = word.exec(line);
    if (!hit) return line;
    const first = hit.index;
    const out = line.replace(word, (_all, before, indent) => `${indent !== undefined ? indent : before}${name}`);
    // A row of a table (the help page) starts with the command: the column after it stays where
    // it was. A sentence that names the command somewhere keeps its own spacing.
    if (extra <= 0 || line.slice(0, first).trim() !== '') return out;
    const head = out.slice(0, first);
    return head + out.slice(first).replace(/ {3,}/, (gap) => gap.slice(Math.min(extra, gap.length - 2)));
  }).join('\n');
}

/**
 * A stream that writes what `stream` would, with the command renamed. Under the first name the
 * stream itself: nothing is wrapped. Everything else a caller asks of it (isTTY, columns) is the
 * stream's own.
 */
export function renamed(stream, name, commands = []) {
  if (name === 'hyai' || !NAMES.includes(name)) return stream;
  return Object.create(stream, {
    write: {
      value: (chunk, ...rest) => stream.write(typeof chunk === 'string' ? renameText(chunk, name, commands) : chunk, ...rest),
    },
  });
}
