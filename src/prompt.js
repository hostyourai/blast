import { UserError } from './errors.js';

/**
 * Asks for a secret without echoing it. On a terminal the input stays hidden;
 * when stdin is a pipe the first line is read, so a password manager can feed it.
 */
export function askHidden(question, { input = process.stdin, output = process.stderr } = {}) {
  if (!input.isTTY) return readFirstLine(input);

  return new Promise((resolve, reject) => {
    let value = '';
    output.write(question);
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');

    const finish = (err) => {
      input.setRawMode(false);
      input.pause();
      input.removeListener('data', onData);
      output.write('\n');
      if (err) reject(err);
      else resolve(value.trim());
    };

    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\u0003' || ch === '\u0004') return finish(new UserError('Cancelled.', 130));
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
      return undefined;
    };
    input.on('data', onData);
  });
}

/**
 * Asks for one visible line, such as an address. Resolves to the trimmed answer. `whenClosed`:
 * the answer when the input ends before anything was typed (Ctrl-D on an empty line), for a
 * question where that must not read as Enter; by default it is the empty answer, as before.
 */
export function askLine(question, { input = process.stdin, output = process.stderr, whenClosed = '' } = {}) {
  return new Promise((resolve, reject) => {
    output.write(question);
    let text = '';
    const done = () => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      input.pause();
    };
    function onData(chunk) {
      text += chunk;
      const end = text.indexOf('\n');
      if (end === -1) return;
      done();
      resolve(text.slice(0, end).trim());
    }
    function onEnd() {
      done();
      resolve(text.trim() === '' ? whenClosed : text.trim());
    }
    function onError(err) {
      done();
      reject(err);
    }
    input.setEncoding('utf8');
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
    input.resume();
  });
}

function readFirstLine(input) {
  return new Promise((resolve, reject) => {
    let text = '';
    input.setEncoding('utf8');
    input.on('data', (chunk) => {
      text += chunk;
    });
    input.on('end', () => resolve(text.split('\n')[0].trim()));
    input.on('error', reject);
  });
}
