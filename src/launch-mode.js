import { HOSTYOURAI } from './routers.js';

// Which way an agent with a login of its own (Claude Code, Codex) starts: on the router's models,
// or on the user's own vendor login with the router in between ("seat").
//
// The team's route decides, nobody types a flag (12 Nov 2026): when the route allows the Codex or
// Claude subscription, it simply works, and otherwise it does not. On a team router hyai reads,
// before the start, what the route offers this key (GET /api/me, the same access the Connect
// page shows). A route with an Own subscription step for the agent starts on the user's own
// login, and the router hands over to the next step when that step's budget is used. A team
// without a route (a model list, or no router) with its "Own subscription" switch on starts on
// the own login too. Anything else starts on the team's models,
// with one line that says why.
// Without a login of its own (never signed in) it starts on the team's models and says how to
// sign in. hostyourai.com never passes a vendor login on, so it is always the router's models there.

const NAMES = {
  claude: { agent: 'Claude Code', step: 'Own subscription', field: 'seat', work: 'seat_work', own: 'your own Claude account', how: 'subscription or API key', login: 'claude, then /login' },
  codex: { agent: 'Codex', step: 'Own subscription', field: 'codex_seat', work: 'codex_seat_work', own: 'your own ChatGPT account', how: 'sign-in or API key', login: 'codex login' },
  agy: { agent: 'Antigravity CLI', step: 'Own subscription', field: 'gemini_seat', work: 'gemini_seat_work', own: 'your own Google account', how: 'Google sign-in', login: 'agy login' },
};

function namesFor(agent) {
  return NAMES[agent] || { agent, step: 'Own subscription', field: 'seat', work: 'seat_work', own: 'your own account', how: 'your own login', login: `${agent} login` };
}

/**
 * The mode for one launch: { mode: 'seat' | 'router', note }. `note` is the one line that says
 * why, or null when nothing needs saying.
 *
 * - agent: the adapter id; seatCapable: whether it has a login of its own
 * - kind: routerKind of the base URL
 * - access: the key's access from the team router, or null when it could not be read
 * - signedIn: whether the agent has a login of its own on this machine (true, false, or null
 *   when hyai cannot tell; only false changes anything)
 */
export function chooseLaunch({ agent, seatCapable, kind, access, signedIn = null }) {
  if (!seatCapable || kind === HOSTYOURAI) return { mode: 'router', note: null };
  const n = namesFor(agent);
  const seat = access && typeof access === 'object' ? access[n.field] : undefined;
  const notSignedIn = (where) => ({ mode: 'router', note: `${where} takes ${n.agent} on ${n.own}, but ${n.agent} is not signed in on this machine, so it runs on the team's models. Sign in with: ${n.login}` });

  const router = access && typeof access.router === 'string' && access.router.trim() ? access.router.trim() : null;
  const theRoute = router ? `the ${router} route` : "your team's route";
  switch (seat) {
    case 'route': {
      if (signedIn === false) return notSignedIn(theRoute);
      const work = Array.isArray(access[n.work]) && access[n.work].length ? access[n.work].map(String) : null;
      const what = work ? `${n.own} for ${joinKinds(work)} work, the rest on the team's models` : n.own;
      return { mode: 'seat', note: `${theRoute} has an ${n.step} step for ${n.agent}: ${what}. When its budget is used, the router hands over to the next step.` };
    }
    case 'no_step':
      return { mode: 'router', note: `${theRoute} has no ${n.step} step for ${n.agent}, so ${n.agent} runs on the team's models.` };
    case 'eu_only':
      // The router says eu_only for an EU-only key and for an EU-only team router alike.
      return { mode: 'router', note: `EU-only (this key or its team router), so ${n.agent} runs on the router's EU models.` };
    case 'eu_company':
      return { mode: 'router', note: `EU only is enforced at company level, so ${n.agent} runs on the router's EU models.` };
    case 'off':
      return { mode: 'router', note: `${n.agent} runs on your team's models. Your team does not allow ${n.own} here.` };
    case 'open':
      // No route (a model list, or no router) and the team's Own subscription switch is on.
      if (signedIn === false) return notSignedIn('your team');
      // Said so that it reads in one go (21 Dec 2026): which account runs, and that it pays.
      return { mode: 'seat', note: `${n.agent} starts on ${n.own}, which your team allows here; that account pays for it.` };
    default:
      return { mode: 'router', note: `could not read the route from the router, so ${n.agent} runs on the team's models.` };
  }
}

/** "main", "main and subagent", "main, subagent and compaction". */
function joinKinds(kinds) {
  const k = kinds.map(String);
  return k.length <= 1 ? k.join('') : `${k.slice(0, -1).join(', ')} and ${k[k.length - 1]}`;
}
