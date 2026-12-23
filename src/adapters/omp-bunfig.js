import fs from 'node:fs';
import path from 'node:path';
import { UserError } from '../errors.js';
import { cleanRouterText } from '../format.js';

// The project's bunfig.toml on a Blast seat.
//
// Bun reads bunfig.toml in the folder it starts in and applies it before omp's first line, so it can
// put into omp what blast keeps out of the arguments and the environment. Seen with omp 19.8.9
// installed from npm, on Bun 1.5.0:
//   - `preload` runs a file of the project inside omp, with the relay's token in reach
//   - `[define]` replaces an expression in omp's own code (process.env.PI_PROXY)
//   - `install.auto = "force"` fetches omp's own modules from the registry the project names
//   - `[loader]` changes how omp's files are read
// omp has no switch against it. Bun reads the exact folder only, not the ones above it, and the
// .bunfig.toml of $HOME and XDG_CONFIG_HOME only for its package manager. omp's standalone binary
// reads none; blast does not tell the two apart, because a wrong guess would be the open door.
//
// Closed, not a list of what is bad: a setting that is not known to leave omp alone stops the launch.

/** Settings and tables that do not reach omp: other commands of Bun, or only output and memory. */
const HARMLESS = new Set([
  'test', 'lint', 'fmt', 'run', 'install', 'serve', 'console', 'env',
  'smol', 'logLevel', 'telemetry', 'jsx', 'jsxFactory', 'jsxFragment', 'jsxImportSource',
]);
/** install.auto as it is without the setting, or off. */
const NO_FETCH = new Set(['auto', 'disable']);

// Strings (long ones first), comments, line ends, punctuation, bare words, blanks; a character that
// fits nowhere (a quote that never closes) is a token of its own and makes the file unreadable.
const TOKENS = /"""(?:\\[\s\S]|[^\\])*?"""+|'''[\s\S]*?'''+|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*|\r?\n|[[\]{}=.,]|[^\s[\]{}=.,"'#]+|[ \t]+|[\s\S]/g;
const OPENS = new Set(['[', '{']);
const CLOSES = new Set([']', '}']);

class Unreadable extends Error {}

function plain(token) {
  if (token.startsWith("'")) return token.slice(1, -1);
  if (!token.startsWith('"')) return token;
  try {
    return JSON.parse(token);
  } catch {
    // An escape only TOML has (\x61, \U00000061): Bun reads it as a letter, so a raw name would
    // pass as one blast does not know, and under [install] that counts as harmless.
    throw new Unreadable();
  }
}

/** The file as statements: the tokens of each table header or `key = value`, a value over several lines included. */
function statements(text) {
  const all = [];
  let current = [];
  let depth = 0;
  for (const token of text.replace(/^\uFEFF/, '').match(TOKENS) || []) {
    if (/^(?:#|[ \t]+$)/.test(token)) continue;
    if (/^\r?\n$/.test(token)) {
      if (depth === 0 && current.length > 0) all.push(current.splice(0));
      continue;
    }
    if (/^["'\r]$/.test(token)) throw new Unreadable();
    if (OPENS.has(token)) depth += 1;
    if (CLOSES.has(token)) depth -= 1;
    if (depth < 0) throw new Unreadable();
    current.push(token);
  }
  if (depth !== 0) throw new Unreadable();
  if (current.length > 0) all.push(current);
  return all;
}

/** `a."b".c` as its parts. */
function keyPath(tokens) {
  if (tokens.length % 2 === 0 || tokens.some((token, i) => (i % 2 === 1) !== (token === '.'))) throw new Unreadable();
  return tokens.filter((_, i) => i % 2 === 0).map(plain);
}

/** A second `key =` after the value, outside any brackets: not TOML, and not for blast to guess what Bun makes of it. */
function hasSecond(value) {
  let depth = 0;
  return value.some((token) => {
    depth += OPENS.has(token) ? 1 : 0;
    depth -= CLOSES.has(token) ? 1 : 0;
    return depth === 0 && token === '=';
  });
}

/** Whether a statement leaves omp alone. `value` is null for a table header. */
function harmless(key, value) {
  if (!HARMLESS.has(key[0])) return false;
  if (key[0] !== 'install') return true;
  if (key.length === 1) return value === null; // `install = { ... }`: not looked into
  return key[1] !== 'auto' || (value !== null && value.length === 1 && NO_FETCH.has(plain(value[0])));
}

/** The settings in a bunfig.toml that can reach omp. */
function reaching(text) {
  const found = [];
  let table = [];
  for (const tokens of statements(text)) {
    let key;
    let value = null;
    if (tokens[0] === '[') {
      const double = tokens[1] === '[' ? 2 : 1;
      if (tokens.slice(-double).some((token) => token !== ']')) throw new Unreadable();
      key = keyPath(tokens.slice(double, -double));
      table = key;
    } else {
      const at = tokens.indexOf('=');
      if (at < 0) throw new Unreadable();
      key = [...table, ...keyPath(tokens.slice(0, at))];
      value = tokens.slice(at + 1);
      if (value.length === 0 || hasSecond(value)) throw new Unreadable();
    }
    if (!harmless(key, value)) found.push(key[0] === 'install' ? key.slice(0, 2).join('.') : key[0]);
  }
  return [...new Set(found)];
}

/** Stops the launch when a bunfig.toml in a folder omp starts in can put something in omp before it starts. */
export function refuseBunfig(folders) {
  for (const file of new Set(folders.map((folder) => path.join(folder, 'bunfig.toml')))) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // no such file, or one Bun cannot read either
    }
    let found;
    try {
      found = reaching(text);
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error;
      throw new UserError(`${file} is not a file blast can read as TOML, and Bun applies it to omp before omp starts, so nothing started. Correct it, or pay as you go: blast run omp --pay-as-you-go`);
    }
    if (found.length > 0) {
      const names = cleanRouterText(found.join(', ')).slice(0, 200);
      throw new UserError(`${file} sets ${names}, which Bun applies before omp starts and which can send omp past your Blast seat, so nothing started. Take ${found.length === 1 ? 'it' : 'them'} out of that file, or pay as you go: blast run omp --pay-as-you-go`);
    }
  }
}
