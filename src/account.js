import { VERSION } from './version.js';
import { OWN, routerKind, routerRoot } from './routers.js';
import { cleanRouterText } from './format.js';

/**
 * Who the router says you are: the account, team, role, route and key behind the stored key,
 * from GET /api/me on a router of your own (the same facts its Connect page shows).
 * A team key is a team credential there, so the answer holds that one team and that one key; a
 * personal key gets all its owner's keys back and follows no team route.
 *
 * Returns null when the router cannot say: the HostYourAI router (it has no teams, and the key
 * is not sent there for this), an older router without /api/me, a refused key or no answer.
 * Never throws and never sends a model request.
 */
export async function fetchAccount(baseUrl, key, { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  if (routerKind(baseUrl) !== OWN) return null;
  try {
    const res = await fetchImpl(`${routerRoot(baseUrl)}/api/me`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': `hyai-code/${VERSION}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = cleanRouterText(await res.json());
    if (!body || typeof body !== 'object') return null;
    const keys = Array.isArray(body.keys) ? body.keys : [];
    const teams = Array.isArray(body.teams) ? body.teams : [];
    // A service account has no person and reports only its own team.
    if (!body.user) {
      const team = body.user === null && teams.length === 1 ? teams[0] : null;
      if (typeof team?.name !== 'string' || typeof team.id !== 'string') return null;
      return { user: null, team: team.name, team_id: team.id, role: null, route: null, eu_only: false, key: null };
    }
    const own = keys.length === 1 ? keys[0] : null;
    const teamName = own && own.access && typeof own.access.team === 'string' ? own.access.team : null;
    const team = teamName ? teams.find((t) => t && t.name === teamName) || { name: teamName } : null;
    return {
      user: typeof body.user.name === 'string' ? body.user.name : null,
      team: team ? team.name : null,
      team_id: typeof team?.id === 'string' ? team.id : null,
      role: team && typeof team.role === 'string' ? team.role : null,
      route: team && typeof team.router === 'string' ? team.router : null,
      eu_only: Boolean(team && team.eu_only),
      key: own ? { name: own.name || null, prefix: own.prefix || null } : null,
    };
  } catch {
    return null;
  }
}

/** The facts as aligned `name = value` lines, the same shape as the settings below them. */
export function describeAccount(a) {
  const lines = [];
  lines.push(`account = ${a.user || '(no name)'}`);
  if (a.team) lines.push(`team    = ${a.team}${a.role ? ` (${a.role})` : ''}`);
  else lines.push('team    = none (a personal key, it follows no team route)');
  if (a.team) lines.push(`route   = ${a.route || '(none, the router\'s models)'}${a.eu_only ? ', EU only' : ''}`);
  if (a.key) lines.push(`key     = ${a.key.name || '(no name)'}${a.key.prefix ? ` (${a.key.prefix}...)` : ''}`);
  return lines.join('\n');
}

/** One line for hyai doctor, or null without a team. */
export function accountLine(a) {
  if (!a || !a.team) return null;
  const parts = [`Team: ${a.team}${a.role ? ` (${a.role})` : ''}`];
  if (a.key && a.key.name) parts.push(`key ${a.key.name}`);
  if (a.route) parts.push(`route ${a.route}`);
  return parts.join(', ');
}
