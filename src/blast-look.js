// How a blast session starts on a colour terminal, calmly. Under
// the logo a few aligned lines say what starts where: the label dim, the value plain, what it
// means dim after it. Every other line the launch prints ("blast code: ...", the update note, the
// seat, the telemetry, the line at the end) is secondary: dim, without the prefix the logo makes
// unnecessary, a sentence per line so a command is never cut in two, the lines after the first of
// a note two spaces in. Only there: a pipe, NO_COLOR, TERM=dumb and hyai
// get the lines exactly as before (commands/code.js), so a script reading them sees no change.

import { wantsColor } from './blast-logo.js';

const PREFIX = 'blast code: ';
const LABEL = 8;
const WIDEST = 100;

const dim = (text) => `\x1b[2m${text}\x1b[0m`;
const widthOf = (stream) => Math.min(Number(stream && stream.columns) > 0 ? Number(stream.columns) : 80, WIDEST);

const fits = (text, width) => [...text].length <= width;

/** A sentence in lines: whole when it fits, else after its last colon that fits, else between words. */
function pieces(sentence, width) {
  if (fits(sentence, width)) return [sentence];
  const colon = sentence.lastIndexOf(': ', width - 1);
  if (colon > 0) return [sentence.slice(0, colon + 1), ...pieces(sentence.slice(colon + 2), width)];
  const lines = [];
  let line = '';
  for (const word of sentence.split(' ')) {
    if (line && !fits(`${line} ${word}`, width)) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  return [...lines, line];
}

/**
 * `text` in lines of at most `width` characters: a sentence per line, so a command at the end of
 * one stays whole; a longer sentence is broken after a colon, else between words (a word longer
 * than the line keeps a line of its own).
 */
export function wrap(text, width) {
  return String(text).split(/(?<=[.?!])\s+(?=[A-Z])/).flatMap((sentence) => pieces(sentence, width));
}

/** A whole chunk of session lines, each quiet; anything else (a prompt, a partial line) untouched. */
function quiet(chunk, width) {
  if (!chunk.endsWith('\n')) return chunk;
  const lines = chunk.slice(0, -1).split('\n');
  if (!lines.every((line) => line.startsWith(PREFIX))) return chunk;
  const note = (text) => wrap(text, width - 2).map((part, i) => dim(i === 0 ? part : `  ${part}`)).join('\n');
  return `${lines.map((line) => note(line.slice(PREFIX.length))).join('\n')}\n`;
}

/**
 * `stream` with blast's session lines quiet, on a colour terminal; the stream itself anywhere
 * else. It sits under the renaming (program-name.js), so it sees "blast code:" and a command in a
 * note is already the one the person typed. Everything else a caller asks of it is the stream's own.
 */
export function sessionLook(stream, env = process.env) {
  if (!wantsColor(stream, env)) return stream;
  return Object.create(stream, {
    write: { value: (chunk, ...rest) => stream.write(typeof chunk === 'string' ? quiet(chunk, widthOf(stream)) : chunk, ...rest) },
  });
}

/**
 * The aligned lines a session starts with, then an empty line: [label, value, what it means]. What
 * it means goes on the next line, under the value, when the row would not fit the terminal.
 */
export function sessionBlock(rows, columns) {
  const width = widthOf({ columns });
  const lines = [];
  for (const [label, value, about = ''] of rows) {
    const head = `${dim(label)}${' '.repeat(Math.max(1, LABEL - label.length))}${value}`;
    if (!about) lines.push(head);
    else if (LABEL + [...value].length + 2 + [...about].length <= width) lines.push(`${head}  ${dim(about)}`);
    else lines.push(head, ...wrap(about, width - LABEL).map((part) => `${' '.repeat(LABEL)}${dim(part)}`));
  }
  return `${lines.join('\n')}\n\n`;
}
