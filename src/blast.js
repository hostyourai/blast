import { HOSTYOURAI, routerKind } from './routers.js';
import { cleanRouterText } from './format.js';
import { VERSION } from './version.js';
import { ON_SEAT, isUsableNow } from './models.js';

// Blast seats under the ordinary key (14 Dec 2026). A seat is something the key's account has:
// the HostYourAI router runs a coding session's request on it when the request names its session
// (the header below) and the seat's tier covers the model. Anything else is pay as you go, as
// before. A launch is a session, in every harness: this file asks for the seats once, names the
// session, says what runs where, and gives the seat back at the end.
//
// Nothing here decides money or counts tokens: the router decides per request, and every figure
// printed is the one it sent.

export const SESSION_HEADER = 'x-blast-session';
/** The session's name in the child's environment, for a harness whose config file is shared by every launch (OpenCode). */
export const SESSION_ENV = 'HYAI_BLAST_SESSION';

export const PAY_AS_YOU_GO = '--pay-as-you-go';

const ME_PATH = '/blast/me';
const END_PATH = '/blast/runs/end';

function headers(key, session) {
  return {
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
    'User-Agent': `hyai-code/${VERSION}`,
    ...(session ? { [SESSION_HEADER]: session } : {}),
  };
}

/**
 * `--pay-as-you-go` among hyai's own arguments (before any `--`), taken out of what the agent
 * gets. The launch is then on the shared router, like a key without a seat: no session is named,
 * so nothing runs on a seat, the list is the router's and every model on it is paid per token.
 */
export function takePayAsYouGo(args = []) {
  const stop = args.indexOf('--');
  const at = args.indexOf(PAY_AS_YOU_GO);
  if (at < 0 || (stop >= 0 && at > stop)) return { args, payAsYouGo: false };
  return { args: [...args.slice(0, at), ...args.slice(at + 1)], payAsYouGo: true };
}

/**
 * The seats behind a key, from the body of GET /blast/me: the seats the account sits on now for
 * an ordinary key (`seats`, the router lists only those that run), the one seat for a seat key
 * unless the router says it is not active, none for any other answer.
 */
export function seatsOf(me) {
  if (!me || typeof me !== 'object') return [];
  if (me.kind === 'seat' && me.active === false) return [];
  if (me.kind === 'seat') return [{ tier: me.tier ?? null, models: Array.isArray(me.models) ? me.models : [], allowance: me.allowance ?? null }];
  return Array.isArray(me.seats) ? me.seats.filter((s) => s && typeof s === 'object') : [];
}

/**
 * The name this launch gives its coding session, or null when it has none: only on the
 * HostYourAI router (a team router has no seats to ask for) and only for a key with a seat,
 * so a launch without one sends exactly what it sent before.
 */
export function sessionFor({ baseUrl, launchId, seats }) {
  if (routerKind(baseUrl) !== HOSTYOURAI) return null;
  if (!launchId || !Array.isArray(seats) || seats.length === 0) return null;
  return String(launchId);
}

/**
 * GET {baseUrl}/blast/me: the seats of the key's account. A read, and never a reason not to
 * start: no answer, an older router or Blast switched off there all mean no seats.
 */
export async function fetchSeats(baseUrl, key, { fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
  if (routerKind(baseUrl) !== HOSTYOURAI) return [];
  try {
    const res = await fetchImpl(`${baseUrl}${ME_PATH}`, { method: 'GET', headers: headers(key, null), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return [];
    // Router text is printed to the terminal: no escape sequences (format.js).
    return seatsOf(cleanRouterText(await res.json()));
  } catch {
    return [];
  }
}

/** The launch ended: its session gives the seat back. Best effort; the router lets a silent session go by itself. */
export async function endSession(baseUrl, key, session, { fetchImpl = globalThis.fetch, timeoutMs = 3000 } = {}) {
  if (!session) return;
  try {
    await fetchImpl(`${baseUrl}${END_PATH}`, {
      method: 'POST',
      headers: { ...headers(key, session), 'Content-Type': 'application/json' },
      body: JSON.stringify({ session }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { /* the router lets a silent session go by itself */ }
}

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A token count as a person reads it: 950, 12.5K, 62.4M, 1.2B. Formatting only, the number is the router's. */
function tokens(value) {
  const n = num(value);
  if (n === null) return 'No data';
  for (const [size, suffix] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) {
    if (Math.abs(n) >= size) return `${(n / size).toLocaleString('en', { maximumFractionDigits: 1 })}${suffix}`;
  }
  return n.toLocaleString('en', { maximumFractionDigits: 0 });
}

/** "Mon 21 Dec 14:00" from `resets_at`, in the reader's time zone (or the one given), or null. */
function resetText(allowance, { timeZone } = {}) {
  if (!allowance || typeof allowance.resets_at !== 'string' || Number.isNaN(Date.parse(allowance.resets_at))) return null;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', ...(timeZone ? { timeZone } : {}) })
      .formatToParts(new Date(allowance.resets_at))
      .map((p) => [p.type, p.value]),
  );
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.hour}:${parts.minute}`;
}

function tierName(seat) {
  const t = seat && seat.tier;
  if (typeof t === 'string' && t) return t;
  if (t && typeof t === 'object') return (typeof t.name === 'string' && t.name) || (typeof t.id === 'string' && t.id) || null;
  return null;
}

function allowanceOf(seat) {
  return seat && seat.allowance && typeof seat.allowance === 'object' && !Array.isArray(seat.allowance) ? seat.allowance : null;
}

/** The router's own sentence when it gives one, else "62.4M of 100M tokens, resets Mon 21 Dec 14:00", or null without figures. */
export function allowanceText(allowance, { timeZone } = {}) {
  if (!allowance) return null;
  if (typeof allowance.display === 'string' && allowance.display) return allowance.display;
  if (num(allowance.used_tokens) === null && num(allowance.limit_tokens) === null) return null;
  const reset = resetText(allowance, { timeZone });
  return `${tokens(allowance.used_tokens)} of ${tokens(allowance.limit_tokens)} tokens${reset ? `, resets ${reset}` : ''}`;
}

/** The model ids the seats cover, each once, in the router's order. */
export function seatModelIds(seats) {
  const ids = [];
  for (const seat of Array.isArray(seats) ? seats : []) {
    for (const m of Array.isArray(seat.models) ? seat.models : []) {
      const id = typeof m === 'string' ? m : m && typeof m.id === 'string' ? m.id : null;
      if (id && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}

function sameId(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

/**
 * The rows of GET /models with the seats' models marked usable for this session (ON_SEAT). A
 * seat's model runs on the seat's own cluster, which the shared list says nothing about: it can
 * be dedicated only there, not warm, or not listed. The router named it for the seat, decides
 * per request, and never starts a machine for a seat. The facts of a row stay the router's,
 * also whether it is warm on the shared pool (withoutSeatOnly asks that); a model that is not
 * on the list at all gets its id and nothing invented.
 */
export function withSeatModels(rows, seats) {
  const ids = seatModelIds(seats);
  if (ids.length === 0 || !Array.isArray(rows)) return rows;
  const marked = rows.map((row) => (row && ids.some((id) => sameId(id, row.id)) ? { ...row, [ON_SEAT]: true } : row));
  const missing = ids.filter((id) => !rows.some((row) => row && sameId(id, row.id)));
  return [...marked, ...missing.map((id) => ({ id, supports_tools: true, [ON_SEAT]: true }))];
}

/**
 * The models that are usable without the seat. For an agent hyai cannot give this launch's
 * session (it reads a settings file that outlives the launch): a model that only the seat made
 * usable would be asked of the shared pool there, per token, and that pool may have to start a
 * machine for it.
 */
export function withoutSeatOnly(models) {
  return (Array.isArray(models) ? models : []).filter((m) => isUsableNow({ ...m, [ON_SEAT]: false }));
}

/**
 * Where a session with a seat starts. A seat is paid for already, like a machine of your own, so
 * its model comes before the shared list: otherwise a seat holder would pay per token without
 * noticing. The person's own setting wins, and so does a machine of their own (as it did).
 * The small model follows the seat too, so a seat alone, without credits, runs a whole session.
 *   plan      what planSession chose from the router's list
 *   settings  the person's own settings (`model`, `small_model`)
 * Returns { plan, note }: the same plan when nothing changes, and a line when the seat's model
 * is not on this key's list right now.
 */
export function startOnSeat(plan, seats, settings = {}) {
  const ids = seatModelIds(seats);
  if (ids.length === 0 || !plan || plan.router || !plan.main) return { plan, note: null };
  const listed = (plan.models || []).find((m) => ids.some((id) => sameId(id, m.id)));
  if (!listed) {
    return { plan, note: `Blast: the model of your seat (${ids.join(', ')}) is not on this key's model list right now, so this session starts on ${plan.main.id}, pay as you go.` };
  }
  const chosen = (plan.models || []).find((m) => sameId(m.id, plan.main.id));
  const ownSetting = Boolean(settings.model) && sameId(settings.model, plan.main.id);
  // Already the seat's model (their setting, or the best of the list): only the small model and the reason follow.
  const onSeat = ids.some((id) => sameId(id, plan.main.id));
  // A machine of their own comes first, as without a seat. A model on their own provider key
  // (own_key) is offered and never chosen for them (models.js), so it does not come before the seat.
  const ownMachine = Boolean(chosen) && chosen.owned === true && chosen.own_key !== true;
  if (!onSeat && (ownSetting || ownMachine)) return { plan, note: null };
  const main = { id: onSeat ? plan.main.id : listed.id, reason: ownSetting ? 'your setting, on your Blast seat, prepaid' : 'your Blast seat, prepaid' };
  const ownSmall = Boolean(settings.small_model) && plan.small && sameId(settings.small_model, plan.small.id);
  return { plan: { ...plan, main, small: ownSmall ? plan.small : main }, note: null };
}

/**
 * What a session on a seat lists (15 Dec 2026): the seats' models only, because that is
 * what the subscription covers; a launch on the shared router (no seat, or --pay-as-you-go) lists
 * everything. With the whole router in the picker, a person on a seat picks a model that is paid
 * per token without noticing, or one they have no credits for.
 *
 * Kept next to the seats' models: a machine of their own (paid for already, like the seat) and
 * the models the session starts on (`main`, `small`: their own setting, which still wins, or the
 * small model that goes with it). Autopilot picks from the whole list per request, so it stays
 * only when it is what they set. The router's order is kept.
 *
 * Returns { plan, only }. `plan.offSeat` is the whole list, for an agent that cannot run on the
 * seat (Pi inside T3). Nothing changes, and `only` is false, without a seat, on a team's route, or
 * when no seat's model is on this key's list (startOnSeat says so: the session is pay as you go).
 */
export function listOnSeat(plan, seats) {
  const ids = seatModelIds(seats);
  const same = { plan, only: false };
  if (ids.length === 0 || !plan || plan.router || !plan.main || !Array.isArray(plan.models)) return same;
  const onSeat = (m) => ids.some((id) => sameId(id, m.id));
  if (!plan.models.some(onSeat)) return same;
  const starts = [plan.main, plan.small].filter(Boolean).map((m) => m.id);
  const startsOn = (m) => starts.some((id) => sameId(id, m.id));
  const models = plan.models.filter((m) => onSeat(m) || (m.owned === true && m.own_key !== true) || startsOn(m));
  const autopilot = plan.autopilot && startsOn(plan.autopilot) ? plan.autopilot : null;
  return { plan: { ...plan, models, autopilot, offSeat: { models: plan.models, autopilot: plan.autopilot || null } }, only: true };
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

/**
 * What a person is told when a launch starts: which models run on a seat in this session and
 * that every other model is pay as you go. With one seat its allowance goes along; with several
 * each seat has its own, and `whoami` lists them. `inSession: false` for a check outside a
 * launch (doctor), where no session is running. `everything`: the command that lists every
 * model, for a session that lists the seats' models only (listOnSeat).
 */
export function seatNotes(seats, { timeZone, inSession = true, everything = null } = {}) {
  const list = Array.isArray(seats) ? seats : [];
  if (list.length === 0) return [];
  const tiers = unique(list.map(tierName));
  const ids = seatModelIds(list);
  const who = `${list.length === 1 ? 'seat' : `${list.length} seats`}${tiers.length > 0 ? ` (${tiers.join(', ')})` : ''}`;
  const where = inSession ? 'in this session' : 'in a coding session';
  const what = ids.length > 0 ? `${ids.join(', ')} ${ids.length === 1 ? 'runs' : 'run'} on a seat ${where}, prepaid` : `its model runs on a seat ${where}, prepaid`;
  let detail = '';
  if (list.length === 1) {
    const a = allowanceOf(list[0]);
    if (a && a.exhausted === true) {
      const reset = resetText(a, { timeZone });
      detail = `, on the slow lane${reset ? ` until ${reset}` : ''} (the fast allowance is used up: one request at a time, with a short pause between them)`;
    } else {
      const text = allowanceText(a, { timeZone });
      if (text) detail = ` (${text})`;
    }
  }
  const rest = everything
    ? `This session lists ${ids.length > 1 ? 'those models' : 'that model'} only. Every model, pay as you go from your credits: ${everything}`
    : 'Any other model is pay as you go from your credits.';
  return [`Blast: ${who}: ${what}${detail}. ${rest}`];
}

/** Aligned lines for `whoami`: every seat with its tier, model, state and allowance, as the router gave them. */
export function describeSeats(seats, { timeZone } = {}) {
  const list = Array.isArray(seats) ? seats : [];
  return list.map((seat) => {
    const a = allowanceOf(seat);
    const allowance = allowanceText(a, { timeZone });
    const parts = [
      tierName(seat) || 'seat',
      seatModelIds([seat]).join(', ') || null,
      typeof seat.status === 'string' && seat.status ? seat.status : null,
      allowance ? `${allowance}${a.exhausted === true ? ' (slow lane)' : ''}` : null,
    ].filter(Boolean);
    return `seat    = ${parts.join(' | ')}`;
  });
}
