import { terminalText } from './format.js';

// One seat, one machine, and a seat that ends (review of 17 Dec 2026). What the router
// says about the seat during a launch, from GET /blast/me and from the answers a relay passes on
// (lane-relay.js, router-relay.js, busy.js):
//   notice            `x-blast-notice: one_machine` (or `notice` on /blast/me): another machine is
//                     at work on this seat. One calm line, once per launch; the session goes on.
//   seat_one_machine  a 409: the seat runs on another machine and this one is refused. The session
//                     stops, with one line on how to move the seat.
//   seat_ended        a 402: the seat ended during the session. The session stops, with the
//                     router's own message.
//   seat_conflict     a 409 the seat relay asked again and that did not resolve (another agent
//                     already runs on the seat, `agent_already_running`): the session stops,
//                     with the router's own message (seat-relay.js, 18 Dec 2026).
//   seat_rate         a 429 with the reason seat_rate: the seat sent its requests for this minute
//                     (25 Dec 2026, the one limit a seat has). It is the router's ordinary 429 for
//                     a full minute (code rate_limit_exceeded); the reason and the number are
//                     there for a seat key only, so the reason is what says it. No wait in line:
//                     the relays pass it on as it came and the agent waits and asks again by
//                     itself. One line with the router's number, once per launch; the session
//                     goes on.
// A stop never goes on pay as you go: the agent is stopped, and the line is said once it is gone,
// so the person reads it on a terminal the agent no longer draws on.

export const ONE_MACHINE_NOTICE = 'This seat is in use on another machine. One seat runs on one machine; the other machine stops in a day.';
export const NOTICE_HEADER = 'x-blast-notice';
export const ONE_MACHINE = 'one_machine';
export const SEAT_ONE_MACHINE = 'seat_one_machine';
export const SEAT_ENDED = 'seat_ended';
export const SEAT_CONFLICT = 'seat_conflict';
export const SEAT_RATE = 'seat_rate';
// The code of a wait in line (busy.js): never a full minute, whatever else the answer says.
const IN_LINE = 'in_line';

/** A limit of the seat as the router gave it: a whole number of 1 or more, else null (no limit, or not said). */
export function limitNumber(value) {
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/** "600 requests", "1 request". */
export function requestsText(n) {
  return `${n} ${n === 1 ? 'request' : 'requests'}`;
}

/** With the seat where blast shows it (whoami): "Up to 600 requests a minute". */
export function perMinuteText(n) {
  return `Up to ${requestsText(n)} a minute`;
}

/** At the start of a session, and in doctor. */
export function seatRateNote(n) {
  return `Your seat sends up to ${requestsText(n)} a minute.`;
}

/** What a person reads, once per launch, when a request met a full minute. Built from the number alone: the router's message is never printed. */
export function seatRateLine(n) {
  return `Your seat sends ${requestsText(n)} a minute. The next one goes on when the minute has room.`;
}

/** Where a seat is added: the app's Blast page on the router's own site. */
export function blastPage(baseUrl) {
  try {
    return `${new URL(baseUrl).origin}/blast`;
  } catch {
    return 'https://hostyourai.com/blast';
  }
}

/** The line for a seat that runs on another machine; `started` false when the launch stopped before the agent started. */
export function oneMachineLine(appUrl, { started = true } = {}) {
  return `Your Blast seat runs on another machine, so ${started ? 'this session stopped here' : 'nothing started here'}. To move it: stop the session on the other machine, then run hyai code here again; or add a seat at ${appUrl}.`;
}

/** The router's message, on one line and without escape sequences. */
export function routerLine(message, fallback) {
  const text = typeof message === 'string' ? terminalText(message.replace(/[\r\n\t]+/g, ' ')).replace(/\s+/g, ' ').trim() : '';
  return (text || fallback).slice(0, 400);
}

/** The error code of a router answer (Anthropic or OpenAI shape), or null. */
export function errorCode(body) {
  if (!body || typeof body !== 'object') return null;
  const error = body.error && typeof body.error === 'object' ? body.error : {};
  const code = error.code || error.type || body.code;
  return typeof code === 'string' ? code : null;
}

/** The error message of a router answer, or null. */
export function errorMessage(body) {
  if (!body || typeof body !== 'object') return null;
  const error = body.error && typeof body.error === 'object' ? body.error : {};
  return typeof error.message === 'string' ? error.message : typeof body.message === 'string' ? body.message : null;
}

/**
 * The seat's number from an answer that says its minute is full: a 429 with the reason seat_rate
 * and requests_per_minute. The reason decides, not the code: a key that is no seat key gets the
 * same code (rate_limit_exceeded) without the reason and the number. Null for anything else: such
 * a key, a wait in line, or no usable number, where there is nothing to say.
 */
export function seatRateOf(status, body) {
  if (status !== 429 || !body || typeof body !== 'object' || errorCode(body) === IN_LINE) return null;
  const error = body.error && typeof body.error === 'object' ? body.error : {};
  if ((error.reason ?? body.reason) !== SEAT_RATE) return null;
  return limitNumber(error.requests_per_minute ?? body.requests_per_minute);
}

/** The signal a relay passes on for an answer it read whole, or null. */
export function signalOf(status, body) {
  const code = errorCode(body);
  if (status === 409 && code === SEAT_ONE_MACHINE) return { kind: SEAT_ONE_MACHINE, message: errorMessage(body) };
  if (status === 402 && code === SEAT_ENDED) return { kind: SEAT_ENDED, message: errorMessage(body) };
  const perMinute = seatRateOf(status, body);
  if (perMinute !== null) return { kind: SEAT_RATE, perMinute };
  return null;
}

/** Whether an answer's headers carry the one-machine notice. */
export function noticeIn(headers) {
  const value = headers && headers[NOTICE_HEADER];
  return String(Array.isArray(value) ? value[0] : value || '').trim().toLowerCase() === ONE_MACHINE;
}

/**
 * The seat signals of one launch. `say` writes a line now (the notice, a full minute); `bind(stop)` hands over
 * how to stop the agent; `onSeat(signal)` is what the relays and the start call; `stopLine()` is
 * the line for after the agent is gone, or null when the seat did not stop the session.
 */
export function seatSignals(say, { appUrl = 'https://hostyourai.com/blast' } = {}) {
  let noticed = false;
  let rated = false;
  let stop = null;
  let line = null;
  let stopped = false;
  const end = (text) => {
    if (line === null) line = text;
    if (!stopped && stop) {
      stopped = true;
      stop('SIGTERM');
    }
  };
  return {
    bind(fn) {
      stop = fn;
      if (line !== null && !stopped) {
        stopped = true;
        stop('SIGTERM');
      }
    },
    onSeat(signal) {
      if (!signal || typeof signal !== 'object') return;
      if (signal.kind === 'notice') {
        if (noticed) return;
        noticed = true;
        say(ONE_MACHINE_NOTICE);
      } else if (signal.kind === SEAT_RATE) {
        // A full minute: one line with the router's number, once per launch. The session goes on.
        const n = limitNumber(signal.perMinute);
        if (rated || n === null) return;
        rated = true;
        say(seatRateLine(n));
      } else if (signal.kind === SEAT_ONE_MACHINE) {
        end(oneMachineLine(appUrl));
      } else if (signal.kind === SEAT_ENDED) {
        end(routerLine(signal.message, 'Your Blast seat has ended, so this session stopped. Renew it in the HostYourAI app under Blast.'));
      } else if (signal.kind === SEAT_CONFLICT) {
        end(routerLine(signal.message, 'Your Blast seat kept refusing this session (it is busy with another run), so it stopped here. Try again when that run has ended.'));
      }
    },
    stopLine() {
      return line;
    },
  };
}
