import { HOSTYOURAI, OWN, routerKind } from './routers.js';
import { ORGANISATION } from './settings.js';
import { parkedSignIns } from './profiles.js';
import { lookupSeats, seatModelIds, tierName } from './blast.js';
import { SEAT_ONE_MACHINE, routerLine } from './seat-signals.js';
import { machineId } from './machine.js';
import { UserError } from './errors.js';

// Under blast a Blast seat comes before a team router (21 Dec 2026, a customer report). blast
// shares its sign-ins with hyai (profiles.js): on a machine where hyai is signed in to a company's
// own router, that sign-in is the active one, and blast started there, on the team's models or on
// the person's own Claude login, while their Blast seat sat unused on their sign-in at HostYourAI.
//
// So a blast launch whose active sign-in is a team router looks for a sign-in at HostYourAI among
// the others on this machine, asks it for seats once, and with a seat runs this launch on that
// sign-in. Nothing is switched: hyai, and every other command, stay on the active sign-in. The
// team router is one word away (--team-router), and a choice made for this shell or by the
// organisation (HYAI_BASE_URL, HYAI_API_KEY, the managed file) is kept. Every outcome is one line
// that says what runs and why. Since 0.36.0 this is the rule while nothing is chosen with
// `blast use` (blast-use.js), and the line says where to choose. The launch puts the agent's name
// in front of the first such line (commands/code.js).

/** blast's own word for a launch on the team router's sign-in, not on a Blast seat. */
export const TEAM_ROUTER = '--team-router';

/** `--team-router` among blast's own arguments (before any `--`), taken out of what the agent gets. */
export function takeTeamRouter(args = []) {
  const stop = args.indexOf('--');
  const at = args.indexOf(TEAM_ROUTER);
  if (at < 0 || (stop >= 0 && at > stop)) return { args, teamRouter: false };
  return { args: [...args.slice(0, at), ...args.slice(at + 1)], teamRouter: true };
}

/**
 * The word for a start that may only run on a Blast seat (22 Dec 2026): what T3 Code's provider
 * starts (t3-seat.js), long after the person said yes to it. A choice in blast use for something
 * else is left aside, and without a seat nothing starts, also with the stored pay as you go opt-in.
 */
export const SEAT_ONLY = '--seat-only';

/** `--seat-only` among blast's own arguments (before any `--`), taken out of what the agent gets. */
export function takeSeatOnly(args = []) {
  const stop = args.indexOf('--');
  const at = args.indexOf(SEAT_ONLY);
  if (at < 0 || (stop >= 0 && at > stop)) return { args, seatOnly: false };
  return { args: [...args.slice(0, at), ...args.slice(at + 1)], seatOnly: true };
}

/** The command that starts this launch on the team router. */
export function teamRouterCommand(agent = null) {
  return `blast${agent ? ` run ${agent}` : ''} ${TEAM_ROUTER}`;
}

function hostOf(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return String(baseUrl);
  }
}

/** How a start line says where to choose another start (blast-use.js). */
export const CHANGE = 'change with blast use';

/**
 * The name of a seat's plan in the router's own words, or null: the seat's `plan_name`, a plan
 * given as { name }, or the account's `plan_name` for the plan the seat names. GET /blast/me sends
 * a plan's id per seat and its name once, for the seat this machine lands on (Blast unlimited).
 */
function planName(seat, me) {
  if (typeof seat.plan_name === 'string' && seat.plan_name) return seat.plan_name;
  if (seat.plan && typeof seat.plan === 'object' && typeof seat.plan.name === 'string' && seat.plan.name) return seat.plan.name;
  if (me && typeof me === 'object' && typeof me.plan_name === 'string' && me.plan_name && typeof seat.plan === 'string' && seat.plan === me.plan) return me.plan_name;
  return null;
}

/** "Blast Pro seat (Kimi K3)": one seat, its plan and the model it runs today, as the router named them. */
export function seatLabel(seat, me = null) {
  const model = tierName(seat) || seatModelIds([seat])[0] || null;
  return `${planName(seat, me) || 'Blast'} seat${model ? ` (${model})` : ''}`;
}

/**
 * Several seats of one plan, as one start (blast-use.js): "Blast seats (2 free, DeepSeek V4.1
 * Flash)". The count only when every seat says whether it is handed out (`handed_out`), so the
 * router said how many are free; one seat is seatLabel's.
 */
export function seatsLabel(seats, me = null) {
  if (seats.length === 1) return seatLabel(seats[0], me);
  const model = tierName(seats[0]) || seatModelIds([seats[0]])[0] || null;
  const counted = seats.every((s) => typeof s.handed_out === 'boolean');
  const inside = [counted ? `${seats.length} free` : null, model].filter(Boolean).join(', ');
  return `${planName(seats[0], me) || 'Blast'} seats${inside ? ` (${inside})` : ''}`;
}

/**
 * Where seats are, without their model, for the line of what blast starts (blast-use.js): "Blast
 * Pro seat", "Blast seats" for several of one plan, "2 Blast seats" for several plans.
 */
export function seatPlace(seats, me = null) {
  const list = Array.isArray(seats) ? seats.filter((s) => s && typeof s === 'object') : [];
  if (list.length <= 1) return `${(list[0] && planName(list[0], me)) || 'Blast'} seat`;
  const plans = new Set(list.map((s) => planName(s, me) || 'Blast'));
  return plans.size === 1 ? `${[...plans][0]} seats` : `${list.length} Blast seats`;
}

/** The seats of a launch in a few words: one seat as seatLabel says it, several as "2 Blast seats (Kimi K3, DeepSeek V4.1 Flash)". */
export function seatName(seats, me = null) {
  const list = Array.isArray(seats) ? seats.filter((s) => s && typeof s === 'object') : [];
  if (list.length === 0) return 'Blast seat';
  if (list.length === 1) return seatLabel(list[0], me);
  const models = [...new Set(list.map((s) => tierName(s) || seatModelIds([s])[0]).filter(Boolean))];
  return `${list.length} Blast seats${models.length ? ` (${models.join(', ')})` : ''}`;
}

/**
 * Which sign-in a blast launch runs on when the active one is a team router, or null when there is
 * nothing to choose (the active sign-in is HostYourAI's, or --pay-as-you-go). Otherwise:
 *   signIn  the sign-in at HostYourAI to run on instead, or absent to stay on the team router
 *   looked  that sign-in's seat lookup, which the launch uses instead of asking again
 *   line    one line: what runs and why
 * A seat lookup that fails starts nothing (a UserError): a seat holder would otherwise run on the
 * team router without having asked for it.
 */
export async function seatFirst({ env, signIn, teamRouter = false, payAsYouGo = false, agent = null, fetchImpl, sleep, lookup = null }) {
  const base = signIn.settings.base_url;
  if (routerKind(base) !== OWN || payAsYouGo) return null;
  const at = `On your team's router at ${hostOf(base)}`;
  const elsewhere = 'Without it, blast starts on your Blast seat when you have one.';
  if (teamRouter) return { line: `${at}, as asked (${TEAM_ROUTER}).` };
  if (env.HYAI_BASE_URL) return { line: `${at}: HYAI_BASE_URL in this shell names it. ${elsewhere}` };
  if (env.HYAI_API_KEY) return { line: `${at}: HYAI_API_KEY in this shell holds its key. ${elsewhere}` };
  const policy = env[ORGANISATION];
  if (policy && (policy.values?.base_url || policy.locked?.includes('base_url'))) return { line: `${at}: your organisation's settings name it.` };

  const homes = parkedSignIns(env).filter((p) => routerKind(p.base_url) === HOSTYOURAI);
  if (homes.length === 0) {
    return { line: `${at}: this machine has no sign-in at HostYourAI, so no Blast seat. For your Blast seat, sign in there once: blast login` };
  }
  // `lookup`: the launch's one lookup per sign-in (blast-use.js), so no sign-in is asked twice.
  const machine = lookup ? null : machineId(env);
  const ask = lookup || ((b, k) => lookupSeats(b, k, { ...(fetchImpl ? { fetchImpl } : {}), ...(sleep ? { sleep } : {}), machine }));
  let failed = null;
  let ended = null;
  for (const home of homes) {
    const got = await ask(home.base_url, home.key);
    // A seat, or a seat that runs on another machine (the launch then says so and stops).
    if ((got.ok && got.seats.length > 0) || (got.stop && got.stop.kind === SEAT_ONE_MACHINE)) {
      const line = got.ok ? `On your ${seatName(got.seats, got.me)} at HostYourAI, not on your team's router at ${hostOf(base)} · ${CHANGE}` : null;
      return { signIn: { settings: { ...signIn.settings, base_url: home.base_url }, key: home.key, source: home.source }, looked: got, line };
    }
    if (got.stop) ended = ended || got.stop;
    else if (!got.ok) failed = failed || got.reason;
  }
  if (failed) {
    throw new UserError(`Could not look up your Blast seat at HostYourAI (${failed}). Nothing started. Try again in a moment, or start on your team's router on purpose: ${teamRouterCommand(agent)}`);
  }
  if (ended) return { line: `${at}: ${routerLine(ended.message, 'Your Blast seat has ended.')}` };
  return { line: `${at}: your sign-in at HostYourAI has no Blast seat · ${CHANGE}` };
}
