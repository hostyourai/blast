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
// that says what runs and why.

/** blast's own word for a launch on the team router's sign-in, not on a Blast seat. */
export const TEAM_ROUTER = '--team-router';

/** `--team-router` among blast's own arguments (before any `--`), taken out of what the agent gets. */
export function takeTeamRouter(args = []) {
  const stop = args.indexOf('--');
  const at = args.indexOf(TEAM_ROUTER);
  if (at < 0 || (stop >= 0 && at > stop)) return { args, teamRouter: false };
  return { args: [...args.slice(0, at), ...args.slice(at + 1)], teamRouter: true };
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

/** "Blast Pro seat (Kimi K3)": the plan and its model as the router named them. */
export function seatName(seats) {
  const seat = Array.isArray(seats) ? seats[0] : null;
  if (!seat) return 'Blast seat';
  const plan = seat.plan && typeof seat.plan === 'object' && typeof seat.plan.name === 'string' && seat.plan.name ? seat.plan : null;
  const model = (plan && typeof plan.model_label === 'string' && plan.model_label) || tierName(seat) || seatModelIds([seat])[0] || null;
  return `${plan ? plan.name : 'Blast'} seat${model ? ` (${model})` : ''}`;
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
export async function seatFirst({ env, signIn, teamRouter = false, payAsYouGo = false, agent = null, fetchImpl, sleep }) {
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
  const machine = machineId(env);
  let failed = null;
  let ended = null;
  for (const home of homes) {
    const got = await lookupSeats(home.base_url, home.key, { ...(fetchImpl ? { fetchImpl } : {}), ...(sleep ? { sleep } : {}), machine });
    // A seat, or a seat that runs on another machine (the launch then says so and stops).
    if ((got.ok && got.seats.length > 0) || (got.stop && got.stop.kind === SEAT_ONE_MACHINE)) {
      const line = got.ok ? `On your ${seatName(got.seats)} at HostYourAI, not on your team's router at ${hostOf(base)}. There instead: ${teamRouterCommand(agent)}` : null;
      return { signIn: { settings: { ...signIn.settings, base_url: home.base_url }, key: home.key, source: home.source }, looked: got, line };
    }
    if (got.stop) ended = ended || got.stop;
    else if (!got.ok) failed = failed || got.reason;
  }
  if (failed) {
    throw new UserError(`Could not look up your Blast seat at HostYourAI (${failed}). Nothing started. Try again in a moment, or start on your team's router on purpose: ${teamRouterCommand(agent)}`);
  }
  if (ended) return { line: `${at}: ${routerLine(ended.message, 'Your Blast seat has ended.')}` };
  return { line: `${at}: your sign-in at HostYourAI has no Blast seat.` };
}
