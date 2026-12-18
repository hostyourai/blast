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
// A stop never goes on pay as you go: the agent is stopped, and the line is said once it is gone,
// so the person reads it on a terminal the agent no longer draws on.

export const ONE_MACHINE_NOTICE = 'This seat is in use on another machine. One seat runs on one machine; the other machine stops in a day.';
export const NOTICE_HEADER = 'x-blast-notice';
export const ONE_MACHINE = 'one_machine';
export const SEAT_ONE_MACHINE = 'seat_one_machine';
export const SEAT_ENDED = 'seat_ended';
export const SEAT_CONFLICT = 'seat_conflict';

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

/** The signal a relay passes on for an answer it read whole, or null. */
export function signalOf(status, body) {
  const code = errorCode(body);
  if (status === 409 && code === SEAT_ONE_MACHINE) return { kind: SEAT_ONE_MACHINE, message: errorMessage(body) };
  if (status === 402 && code === SEAT_ENDED) return { kind: SEAT_ENDED, message: errorMessage(body) };
  return null;
}

/** Whether an answer's headers carry the one-machine notice. */
export function noticeIn(headers) {
  const value = headers && headers[NOTICE_HEADER];
  return String(Array.isArray(value) ? value[0] : value || '').trim().toLowerCase() === ONE_MACHINE;
}

/**
 * The seat signals of one launch. `say` writes a line now (the notice); `bind(stop)` hands over
 * how to stop the agent; `onSeat(signal)` is what the relays and the start call; `stopLine()` is
 * the line for after the agent is gone, or null when the seat did not stop the session.
 */
export function seatSignals(say, { appUrl = 'https://hostyourai.com/blast' } = {}) {
  let noticed = false;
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
