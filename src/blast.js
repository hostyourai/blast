import { HOSTYOURAI, routerKind } from './routers.js';
import { cleanRouterText } from './format.js';
import { limitNumber, perMinuteText, seatRateNote, signalOf } from './seat-signals.js';
import { atOnce, atOnceText } from './busy.js';
import { VERSION } from './version.js';
import { ON_SEAT, isUsableNow } from './models.js';
import { readOmpArgs } from './omp-args.js';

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

/** The seat's binding to this install (machine.js): goes with the session's name, never without it. */
export const MACHINE_HEADER = 'x-blast-machine';
/** Its name in the child's environment, for OpenCode's shared config file, like SESSION_ENV. */
export const MACHINE_ENV = 'HYAI_BLAST_MACHINE';

/** The stored opt-in that lets a launch go on pay as you go when its seat cannot carry it. */
export const FALLBACK_SETTING = 'pay_as_you_go_fallback';

/** Whether the person chose, once and stored, to go on pay as you go when the seat cannot carry a launch. */
export function fallbackOn(settings) {
  return Boolean(settings) && String(settings[FALLBACK_SETTING] || '').toLowerCase() === 'on';
}

/** The command that starts this launch pay as you go on purpose. */
export function payAsYouGoCommand(agent = null) {
  return `hyai${agent ? ` run ${agent}` : ''} ${PAY_AS_YOU_GO}`;
}

const ME_PATH = '/blast/me';
const END_PATH = '/blast/runs/end';

function headers(key, session, machine = null) {
  return {
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
    'User-Agent': `hyai-code/${VERSION}`,
    ...(session ? { [SESSION_HEADER]: session } : {}),
    // The install goes with or without a session: the seat lookup names it too, so the router picks
    // the seat this machine already holds (review of 17 Dec 2026).
    ...(machine ? { [MACHINE_HEADER]: machine } : {}),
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

/** The fields of GET /blast/me that say a seat's limits. */
const SEAT_LIMITS = ['requests_at_once', 'requests_per_minute'];

/**
 * The seats behind a key, from the body of GET /blast/me: the seats the account sits on now for
 * an ordinary key (`seats`, the router lists only those that run), the one seat for a seat key
 * unless the router says it is not active, none for any other answer.
 */
export function seatsOf(me) {
  if (!me || typeof me !== 'object') return [];
  if (me.kind === 'seat' && me.active === false) return [];
  // The seat's limits, when the router says them: `requests_per_minute`, the one limit a seat has
  // since 25 Dec 2026 (seat-signals.js), and `requests_at_once` (busy.js), null from then on. The
  // router sends them on the seat entry or for the key; the key's number goes along on each seat
  // that names none, where the lines about a seat read it. Without one (no limit, an older
  // platform) the seats are as they came. Not `agents_at_once`: that counts the sessions of a tier.
  const ofKey = SEAT_LIMITS.map((field) => [field, limitNumber(me[field])]).filter(([, n]) => n !== null);
  const withLimits = (seat) => ofKey.reduce((s, [field, n]) => (limitNumber(s[field]) === null ? { ...s, [field]: n } : s), seat);
  if (me.kind === 'seat') return [withLimits({ tier: me.tier ?? null, models: Array.isArray(me.models) ? me.models : [], allowance: me.allowance ?? null })];
  return Array.isArray(me.seats) ? me.seats.filter((s) => s && typeof s === 'object').map(withLimits) : [];
}

/** The number the seats name for a limit when they all name the same one, else null: nothing is said for a mix. */
function sameLimit(seats, field) {
  const all = seats.map((s) => limitNumber(s && s[field]));
  return all.length > 0 && all.every((n) => n !== null && n === all[0]) ? all[0] : null;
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
 * Whether a 200 of /blast/me is an answer the CLI knows (review of 17 Dec 2026): a seat key, or an
 * account that pays per token with a list of seats or none. Anything else (null, an error object,
 * seats that are no list) is no answer: taken as "no seat" it would start a paid session unasked.
 */
export function isSeatAnswer(me) {
  if (!me || typeof me !== 'object' || Array.isArray(me)) return false;
  if (me.kind === 'seat') return me.models === undefined || Array.isArray(me.models);
  if (me.kind === 'payg') return me.seats === undefined || (Array.isArray(me.seats) && me.seats.every((s) => s && typeof s === 'object' && !Array.isArray(s)));
  return false;
}

/**
 * GET {baseUrl}/blast/me for a launch: { ok: true, me, seats } when the router answered, and
 * { ok: false, reason } when it could not be asked. A lookup that fails is never "no seat"
 * (review of 17 Dec 2026): a seat holder whose launch went on without the seat
 * would pay per token without asking for it. Answers that do mean no seat: a 200 the CLI knows
 * (isSeatAnswer), and a key the router does not take (401: the model list then says why). Blast
 * not on there (404, 405) is `absent`: no seat for hyai, which pays per token anyway, and a stop
 * for blast (code.js). Anything else (a 403, a 5xx, no network, a timeout, no JSON, a 200 the CLI
 * does not know) is asked once more.
 */
export async function lookupSeats(baseUrl, key, { fetchImpl = globalThis.fetch, timeoutMs = 4000, attempts = 2, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), retryMs = 500, machine = null } = {}) {
  if (routerKind(baseUrl) !== HOSTYOURAI) return { ok: true, me: null, seats: [] };
  let reason = 'no answer';
  for (let i = 0; i < attempts; i += 1) {
    if (i > 0) await sleep(retryMs);
    let res;
    try {
      res = await fetchImpl(`${baseUrl}${ME_PATH}`, { method: 'GET', headers: headers(key, null, machine), signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      reason = err && err.name === 'TimeoutError' ? 'no answer in time' : (err && err.cause && err.cause.code) || 'no network';
      continue;
    }
    if (res.status === 401) return { ok: true, me: null, seats: [] };
    if (res.status === 404 || res.status === 405) return { ok: true, me: null, seats: [], absent: true };
    // The seat runs on another machine (409), or it ended (402): an answer about the seat, never a
    // failure to retry, and never a reason to go on pay as you go (seat-signals.js).
    if (res.status === 402 || res.status === 409) {
      const signal = signalOf(res.status, await res.json().then(cleanRouterText).catch(() => null));
      if (signal) return { ok: false, stop: signal, reason: `HTTP ${res.status}` };
    }
    if (!res.ok) {
      reason = `HTTP ${res.status}`;
      continue;
    }
    let me;
    try {
      // Router text is printed to the terminal: no escape sequences (format.js).
      me = cleanRouterText(await res.json());
    } catch {
      reason = 'an answer that is not JSON';
      continue;
    }
    if (!isSeatAnswer(me)) {
      reason = 'an answer that names no seat and no account';
      continue;
    }
    return { ok: true, me, seats: seatsOf(me) };
  }
  return { ok: false, reason };
}

/**
 * The seats for a read outside a launch (whoami, doctor, models, config): one try, and no
 * answer is no seats there, because nothing is started or paid on it.
 */
export async function fetchSeats(baseUrl, key, { fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
  const got = await lookupSeats(baseUrl, key, { fetchImpl, timeoutMs, attempts: 1 });
  return got.ok ? got.seats : [];
}

/** The launch ended: its session gives the seat back. Best effort; the router lets a silent session go by itself. */
export async function endSession(baseUrl, key, session, { fetchImpl = globalThis.fetch, timeoutMs = 3000, machine = null } = {}) {
  if (!session) return;
  try {
    await fetchImpl(`${baseUrl}${END_PATH}`, {
      method: 'POST',
      headers: { ...headers(key, session, machine), 'Content-Type': 'application/json' },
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

export function tierName(seat) {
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
 * Where a session with a seat starts. A seat is paid for already, so its model comes before the
 * shared list. Since 18 Dec 2026 a seat session is strict: every request runs on the seat's
 * model (the seat relay, seat-relay.js, sends nothing else), so the session starts on it too.
 *   plan      what planSession chose from the router's list
 *   settings  the person's own settings (`model`, `small_model`)
 * Returns { plan, note }: the plan on the seat's model. `stop` says why a seat session cannot
 * start: the seat names no model or its model is not on this key's list right now (`retry`), or
 * the person saved a model or small model outside the seat. A machine of their own or the stored
 * opt-in no longer mix a seat session with other models: pay as you go is --pay-as-you-go, a
 * launch without the seat.
 */
export function startOnSeat(plan, seats, settings = {}) {
  const ids = seatModelIds(seats);
  if (!plan || plan.router || !plan.main) return { plan, note: null };
  const strict = 'on a seat every request runs on the seat\'s model.';
  // A seat that names no model (review of 17 Dec 2026): nothing could run on it.
  if (ids.length === 0) {
    if (!Array.isArray(seats) || seats.length === 0) return { plan, note: null };
    return { plan, note: null, stop: `Your Blast seat names no model right now, so nothing started: ${strict}`, retry: true };
  }
  const listed = (plan.models || []).find((m) => ids.some((id) => sameId(id, m.id)));
  if (!listed) {
    return { plan, note: null, stop: `Your Blast seat's model (${ids.join(', ')}) is not on this key's model list right now, so nothing started: ${strict}`, retry: true };
  }
  const covered = (id) => ids.some((s) => sameId(s, id));
  const ownSetting = Boolean(settings.model) && sameId(settings.model, plan.main.id);
  const ownSmall = Boolean(settings.small_model) && plan.small && sameId(settings.small_model, plan.small.id);
  // Their own small model outside the seat: it would run titles and summaries all session.
  if (ownSmall && !covered(plan.small.id)) {
    return { plan, note: null, stop: `Your saved small model (${plan.small.id}) is not on your Blast seat (${ids.join(', ')}), so nothing started: ${strict} On the seat: hyai config unset small_model.` };
  }
  // Their own setting outside the seat (a machine of their own too): saved before the seat.
  if (ownSetting && !covered(plan.main.id)) {
    return { plan, note: null, stop: `Your saved model (${plan.main.id}) is not on your Blast seat (${ids.join(', ')}), so nothing started: ${strict} On the seat: hyai config unset model.` };
  }
  const onSeat = covered(plan.main.id);
  const main = { id: onSeat ? plan.main.id : listed.id, reason: ownSetting ? 'your setting, on your Blast seat, prepaid' : 'your Blast seat, prepaid' };
  return { plan: { ...plan, main, small: ownSmall ? plan.small : main }, note: null };
}

// Claude Code's own names for a model, which a hyai launch points at the session's own models
// (ANTHROPIC_DEFAULT_*_MODEL, adapters/claude.js): they never name a model outside the plan.
const CLAUDE_ALIASES = new Set(['default', 'sonnet', 'opus', 'haiku', 'opusplan', 'sonnet[1m]', 'opus[1m]']);
const MODEL_FLAGS = new Set(['--model', '-m', '--fallback-model', '--models', '--provider']);
const CODEX_CONFIG = /^\s*(?:profiles\.[^=]+\.)?(?:model|review_model)\s*=\s*(.+)$/;
// omp takes a thinking level after the model (`--model hostyourai/<id>:high`); it is not part of the id.
const OMP_THINKING = /:(?:off|minimal|low|medium|high|xhigh|max|persistent|auto)$/i;
// omp's ways off the seat: roles and presets that name models of any provider, a key, another
// config or profile, and code that runs inside omp (extensions, hooks, plugins). `-e` also as `-e<file>`.
const OMP_ESCAPE_FLAGS = new Set(['--smol', '--slow', '--plan', '--prewalk-into', '--plan-yolo-into', '--preset', '--api-key', '--config', '--profile', '--alias', '--extension', '-e', '--trusted-extension', '--hook', '--plugin-dir']);

/**
 * The models an agent's own arguments ask the router for (review of 17 Dec 2026): --model, -m,
 * --fallback-model and Pi's --models, Codex's -c model=..., and Claude Code's subagent model from
 * the shell. OpenCode, Pi and omp name a provider (omp also a thinking level after the id): a model
 * of another provider of the person's own never comes to the router, so it is not listed. Nothing
 * after "--".
 */
export function modelsNamed(agent, args = [], env = {}) {
  const list = (Array.isArray(args) ? args : []).map(String);
  const found = [];
  let provider = null;
  // omp's arguments are read by omp's own rules (omp-args.js): a `--` can be the value of a flag.
  for (const { flag, value } of agent === 'omp' ? readOmpArgs(list).flags : []) {
    if (value === undefined) continue;
    if (flag === '--provider') provider = value;
    else if (flag === '--model' || flag === '--models') found.push(...value.split(','));
  }
  for (let i = 0; i < list.length && agent !== 'omp'; i += 1) {
    const a = list[i];
    if (a === '--') break;
    const eq = /^(--[a-z-]+)=([\s\S]*)$/.exec(a);
    const flag = eq ? eq[1] : a;
    const config = agent === 'codex' && (flag === '-c' || flag === '--config');
    if (!MODEL_FLAGS.has(flag) && !config) continue;
    const value = eq ? eq[2] : list[i + 1];
    if (!eq) i += 1;
    if (value === undefined) break;
    if (flag === '--provider') provider = value;
    else if (config) {
      const hit = CODEX_CONFIG.exec(value);
      if (hit) found.push(hit[1].trim().replace(/^["']|["']$/g, ''));
    } else found.push(...(flag === '--models' ? value.split(',') : [value]));
  }
  if (agent === 'claude' && typeof env.CLAUDE_CODE_SUBAGENT_MODEL === 'string') found.push(env.CLAUDE_CODE_SUBAGENT_MODEL);
  const ours = [];
  for (const raw of found.map((v) => v.trim()).filter(Boolean)) {
    if (agent === 'opencode' || agent === 'pi' || agent === 'omp') {
      if (provider && provider !== 'hostyourai') continue;
      const id = agent === 'omp' ? raw.replace(OMP_THINKING, '') : raw;
      if (id.startsWith('hostyourai/')) ours.push(id.slice('hostyourai/'.length));
      else if (agent !== 'opencode') ours.push(id);
    } else ours.push(raw);
  }
  return [...new Set(ours)];
}

/**
 * The models named for a session on a seat that the seat does not cover: not the seat's, not one
 * of Claude Code's own names (which a launch points at the seat's model). The seat relay would
 * refuse every request for them, so the launch stops instead.
 */
export function namedOffSeat(agent, args, env, { seats }) {
  const ids = seatModelIds(seats);
  const covered = (id) => ids.some((c) => sameId(c, id)) || (agent === 'claude' && CLAUDE_ALIASES.has(id.toLowerCase()));
  return modelsNamed(agent, args, env).filter((id) => !covered(id));
}

// Codex settings that point it at another provider than the one blast gives it: the provider, a
// provider's table or all of them, or a profile's provider, a whole profile or all of them
// (second read of 18 Dec 2026: whole tables). A profile's other settings stay the person's.
const CODEX_PROVIDER = /^\s*(?:(?:profiles\.[^.=]+\.)?(?:model_provider|oss_provider)|model_providers(?:\.[^=]+)?|profiles(?:\.[^.=]+)?)\s*=/;
// OpenCode on a server it attaches to: that server read its own config, never this seat's.
const OPENCODE_ELSEWHERE = new Set(['--server', '--attach']);

/** omp's arguments that leave the seat, as typed; `-e<file>` is no flag of omp's but is named here too. */
function ompEscapes(list) {
  return readOmpArgs(list).flags
    .filter(({ flag, value }) => OMP_ESCAPE_FLAGS.has(flag) || /^-e[^-]/.test(flag) || (flag === '--provider' && value !== 'hostyourai'))
    .map(({ typed }) => typed);
}

/**
 * The arguments that send an agent to another provider than its seat (18 Dec 2026): Codex's
 * -c model_provider=, -c model_providers.<id>.<field>= (also as -c<setting>) and --oss; Pi's
 * --provider other than HostYourAI; an OpenCode model of another provider (`openai/x`), and
 * OpenCode on a server of its own (--server, --attach, attach); omp's --provider other than
 * HostYourAI, its role and preset flags (--smol, --slow, --plan, --preset, --prewalk-into,
 * --plan-yolo-into), --api-key, another --config or --profile and the flags that load code
 * (-e, --extension, --trusted-extension, --hook, --plugin-dir). Each as it was typed.
 */
export function providerEscapes(agent, args = []) {
  const list = (Array.isArray(args) ? args : []).map(String);
  if (agent === 'omp') return ompEscapes(list);
  const found = [];
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    if (a === '--') break;
    const eq = /^(--?[A-Za-z-]+)=([\s\S]*)$/.exec(a);
    const flag = eq ? eq[1] : a;
    const value = eq ? eq[2] : list[i + 1];
    const typed = eq ? a : `${a} ${value ?? ''}`.trim();
    if (agent === 'codex' && /^-c[^=-]/.test(a)) {
      // The attached short form, -c<setting>=<value>.
      if (CODEX_PROVIDER.test(a.slice(2))) found.push(a);
    } else if (agent === 'codex') {
      if (flag === '--oss' || flag === '--local-provider') {
        found.push(flag === '--oss' ? a : typed);
        if (flag === '--local-provider' && !eq) i += 1;
      } else if (flag === '-c' || flag === '--config') {
        if (!eq) i += 1;
        if (value !== undefined && CODEX_PROVIDER.test(value)) found.push(typed);
      }
    } else if (agent === 'opencode' && (OPENCODE_ELSEWHERE.has(flag) || (a === 'attach' && list.slice(0, i).every((x) => x.startsWith('-'))))) {
      found.push(a === 'attach' ? a : typed);
      if (!eq && a !== 'attach') i += 1;
    } else if (agent === 'pi' || agent === 'opencode') {
      if (!MODEL_FLAGS.has(flag)) continue;
      if (!eq) i += 1;
      if (value === undefined) break;
      if (flag === '--provider') {
        if (value !== 'hostyourai') found.push(typed);
      } else if (agent === 'opencode' && flag !== '--fallback-model') {
        // OpenCode names the provider before the slash; Pi's ids are the router's (namedOffSeat).
        if (String(value).split(',').some((v) => v.trim().includes('/') && !v.trim().startsWith('hostyourai/'))) found.push(typed);
      }
    }
  }
  return found;
}

/**
 * What a session on a seat lists (15 Dec 2026): the seats' models only, because that is
 * what the subscription covers; a launch on the shared router (no seat, or --pay-as-you-go) lists
 * everything. With the whole router in the picker, a person on a seat picks a model that is paid
 * per token without noticing, or one they have no credits for.
 *
 * Nothing else is kept since 18 Dec 2026: on a seat every request runs on the seat's model, so a
 * machine of their own and Autopilot (which picks from the whole list) are left out. The
 * router's order is kept.
 *
 * Returns { plan, only }. `plan.offSeat` is the whole list, for an agent that cannot run on the
 * seat (Pi inside T3). Nothing changes, and `only` is false, without a seat, on a team's route, or
 * when no seat's model is on this key's list (startOnSeat stops such a launch).
 */
export function listOnSeat(plan, seats) {
  const ids = seatModelIds(seats);
  const same = { plan, only: false };
  if (ids.length === 0 || !plan || plan.router || !plan.main || !Array.isArray(plan.models)) return same;
  const onSeat = (m) => ids.some((id) => sameId(id, m.id));
  if (!plan.models.some(onSeat)) return same;
  // Strict since 18 Dec 2026: the seat's models and nothing else, not Autopilot (it picks from
  // the whole list) and not a machine of their own. The seat relay refuses every other model.
  const models = plan.models.filter(onSeat);
  return { plan: { ...plan, models, autopilot: null, offSeat: { models: plan.models, autopilot: plan.autopilot || null } }, only: true };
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
  // The router's figures when it sends them. The slow lane of the weekly allowance is no text of
  // its own any more (Blast unlimited, 17 Dec 2026): a busy box is one line, busy.js.
  let detail = '';
  if (list.length === 1) {
    const text = allowanceText(allowanceOf(list[0]), { timeZone });
    if (text) detail = ` (${text})`;
  }
  const rest = everything
    ? `This session lists ${ids.length > 1 ? 'those models' : 'that model'} only. Every model, pay as you go from your credits: ${everything}`
    : 'Any other model is pay as you go from your credits.';
  // The seat's limits, in the router's numbers; nothing without one. Requests a minute is a short
  // line of its own (seat-signals.js); requests at once stays a sentence in the seat's line (busy.js).
  const n = sameLimit(list, 'requests_at_once');
  const limit = n === null ? '' : ` ${atOnceText(n)}.`;
  const perMinute = sameLimit(list, 'requests_per_minute');
  return [`Blast: ${who}: ${what}${detail}.${limit} ${rest}`, ...(perMinute === null ? [] : [seatRateNote(perMinute)])];
}

const lowerFirst = (text) => text.charAt(0).toLowerCase() + text.slice(1);

/** Aligned lines for `whoami`: every seat with its tier, model, state, allowance and its limits (requests a minute, requests at once), as the router gave them. */
export function describeSeats(seats, { timeZone } = {}) {
  const list = Array.isArray(seats) ? seats : [];
  return list.map((seat) => {
    const a = allowanceOf(seat);
    const allowance = allowanceText(a, { timeZone });
    const parts = [
      tierName(seat) || 'seat',
      seatModelIds([seat]).join(', ') || null,
      typeof seat.status === 'string' && seat.status ? seat.status : null,
      allowance,
      limitNumber(seat.requests_per_minute) === null ? null : lowerFirst(perMinuteText(seat.requests_per_minute)),
      atOnce(seat.requests_at_once) === null ? null : lowerFirst(atOnceText(seat.requests_at_once)),
    ].filter(Boolean);
    return `seat    = ${parts.join(' | ')}`;
  });
}
