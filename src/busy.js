import { limitNumber, noticeIn, requestsText, signalOf } from './seat-signals.js';

// Blast is unlimited (17 Dec 2026): no weekly allowance, no slow lane, no
// pause. When a box is full the week's heaviest seats wait in line: the router answers 429 with
// the error code in_line and a Retry-After, and the agent waits and asks again. The person reads
// one sentence for it: at the start of a session when GET /blast/me says in_line, and from a relay
// (lane-relay.js, router-relay.js) when such a 429 passes, at most once a minute.
//
// A seat also runs a fixed number of requests at once (25 Dec 2026). One more waits the same way:
// the same 429 with the code in_line, so a blast released before this keeps waiting, plus the
// reason seat_limit and the number in requests_at_once. For that wait the sentence names the
// number. It is built here from the number alone: the router's own message is never printed, and
// the CLI holds no number of its own. The field is requests_at_once and nothing else:
// agents_at_once, which the router also sends, counts the sessions of a tier and is never read
// for this.

export const BUSY_LINE = 'Busy right now, you are in line.';
export const IN_LINE = 'in_line';
export const SEAT_LIMIT = 'seat_limit';

/** The most requests a seat runs at once as the router gave it: a whole number of 1 or more, else null (no limit, or not said). */
export function atOnce(value) {
  return limitNumber(value);
}

/** What a person reads while a request waits for the seat's own limit. */
export function seatLimitLine(n) {
  return `Your seat runs ${requestsText(n)} at once. The next one starts when ${n === 1 ? 'it is' : 'one of them is'} done.`;
}

/** With the seat where blast shows it: "Up to 3 requests at once". */
export function atOnceText(n) {
  return `Up to ${requestsText(n)} at once`;
}

/**
 * The seat's number from an in_line answer that waits for the seat's own limit (reason
 * seat_limit), or null: the busy case, another reason, or no usable number. Null is the busy line.
 */
export function seatLimitOf(body) {
  if (!body || typeof body !== 'object') return null;
  const error = body.error && typeof body.error === 'object' ? body.error : {};
  if ((error.reason ?? body.reason) !== SEAT_LIMIT) return null;
  return atOnce(error.requests_at_once ?? body.requests_at_once);
}

/** Whether an answer is the router's "wait in line": a 429 with the code in_line (Anthropic or OpenAI error shape). */
export function isInLine(status, body) {
  if (status !== 429 || !body || typeof body !== 'object') return false;
  const error = body.error && typeof body.error === 'object' ? body.error : {};
  return error.code === IN_LINE || error.type === IN_LINE || body.code === IN_LINE;
}

/**
 * A function that says why a request waits through `say`, at most once per `every` ms: the seat's
 * own limit when it is called with the seat's number (seatLimitOf), else the busy line. One line
 * a minute whichever it is, so a session that waits for both reads no more than before.
 */
export function busyNotice(say, { every = 60_000, now = Date.now } = {}) {
  let last = null;
  return (limit = null) => {
    const t = now();
    if (last !== null && t - last < every) return false;
    last = t;
    const n = atOnce(limit);
    say(n === null ? BUSY_LINE : seatLimitLine(n));
    return true;
  };
}

const MAX_429 = 64 * 1024;

/**
 * For a relay: a 429 from the router, read for in_line and still sent on exactly as it came.
 * `onBusy` gets the seat's number when the wait is for the seat's own limit, else null.
 * Resolves to null for anything else (the relay streams it as before), and to { body, complete }
 * for a 429: `complete` when the whole answer is in `body`. Only what is read for in_line is
 * limited (64 KiB, review of 17 Dec 2026): past that, `body` is what was read so far and the
 * rest of `got` is still to come, for the relay to stream after it; nothing is cut off. An answer
 * that breaks off before its end rejects, so the relay can end the agent's request.
 */
export function busyAnswer(got, onBusy, { max = MAX_429, onSeat = null } = {}) {
  // A seat's 402 or 409 is read the same way for what it says of the seat (seat-signals.js), and
  // a 429 for a full minute (seat_rate): that one is no wait in line and goes on as it came.
  const forSeat = (got.statusCode === 402 || got.statusCode === 409 || got.statusCode === 429) && typeof onSeat === 'function';
  if (!forSeat && (got.statusCode !== 429 || typeof onBusy !== 'function')) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (then) => {
      if (done) return;
      done = true;
      got.off('data', onData);
      got.off('end', onEnd);
      got.off('error', onError);
      got.off('aborted', onBroken);
      got.off('close', onClose);
      then();
    };
    function onData(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > max) {
        finish(() => {
          got.pause();
          resolve({ body: Buffer.concat(chunks), complete: false });
        });
      }
    }
    function onEnd() {
      finish(() => {
        const body = Buffer.concat(chunks);
        try {
          const parsed = JSON.parse(body.toString('utf8'));
          if (typeof onBusy === 'function' && isInLine(got.statusCode, parsed)) onBusy(seatLimitOf(parsed));
          const signal = forSeat ? signalOf(got.statusCode, parsed) : null;
          if (signal) onSeat(signal);
        } catch { /* not JSON: not ours to read */ }
        resolve({ body, complete: true });
      });
    }
    function onError(err) {
      finish(() => reject(err || new Error('the answer broke off')));
    }
    function onBroken() {
      onError(new Error('the answer broke off'));
    }
    function onClose() {
      if (!got.complete) onBroken();
    }
    got.on('data', onData);
    got.on('end', onEnd);
    got.on('error', onError);
    got.on('aborted', onBroken);
    got.on('close', onClose);
  });
}

/**
 * Sends a 429 read by busyAnswer on to the agent: whole with its length when it was read whole,
 * else what was read and then the rest as it comes (the router's own length still holds).
 */
export function sendBusyAnswer(read, got, res, headers) {
  if (read.complete) {
    const { 'content-length': _length, ...rest } = headers;
    res.writeHead(got.statusCode, { ...rest, 'content-length': String(read.body.length) });
    res.end(read.body);
    return;
  }
  res.writeHead(got.statusCode, headers);
  res.write(read.body);
  got.on('error', () => res.destroy());
  got.pipe(res);
}

/** Tells `onSeat` when an answer the relay passes on carries the one-machine notice (seat-signals.js). */
export function noticeFrom(got, onSeat) {
  if (typeof onSeat === 'function' && got && got.statusCode < 400 && noticeIn(got.headers)) onSeat({ kind: 'notice' });
}
