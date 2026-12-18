import {
  AUTOPILOT_ID,
  CODING_MODEL_PREFERENCE,
  LEFT_OUT_OF_AGENT,
  LOOPS_IN_AGENT,
  NOT_CHAT_ID,
  SMALL_MODEL_PREFERENCE,
} from './preferences.js';

// Pure functions over the rows of GET /models. No network, no files.

/**
 * The mark of a model on the caller's Blast seat. Only blast.js sets it, from the router's own
 * answer about the seat (GET /blast/me). A symbol, so no row of GET /models can carry it: a list
 * cannot make its own cold model usable.
 */
export const ON_SEAT = Symbol('on a Blast seat');

/**
 * Usable right now means: warm, billed per token (or running on the caller's
 * own instance), not a variant of another row. A row that fails this is never
 * selected, because a request to a cold model can make the platform rent a GPU.
 */
export function isUsableNow(row) {
  if (!row || typeof row.id !== 'string' || row.id === '') return false;
  if (row.id === AUTOPILOT_ID) return false;
  // A model of the caller's Blast seat: prepaid, served by the seat's cluster, which never starts
  // a machine for it, whatever the row says about the shared pool. Only where the launch names
  // its session on the request (blast.js).
  if (row[ON_SEAT] === true) return true;
  if (row.available !== true) return false;
  // A model on the caller's own running dedicated instance: the router marks it
  // `owned`. It is paid per hour, has no token price and may be a model that
  // only exists as dedicated. It cannot start a GPU, it is already running.
  if (row.owned === true) return true;
  if (row.dedicated_only === true) return false;
  if (row.variant_of) return false;
  const price = row.pricing ? row.pricing.input_per_million : null;
  const perToken = typeof price === 'number' && Number.isFinite(price);
  // A model on the caller's own running instance has no token price: it is
  // paid per hour and the router marks it `owned`.
  return perToken || row.owned === true;
}

export function isChatModel(row) {
  if (typeof row.modality === 'string' && row.modality !== '') {
    const [input, output] = row.modality.split('->');
    return /text/.test(input || '') && (output || '').trim() === 'text';
  }
  return !NOT_CHAT_ID.test(row.id);
}

/** Chat models usable right now, in the order the router gave them. */
export function usableModels(rows) {
  return (Array.isArray(rows) ? rows : []).filter((row) => isUsableNow(row) && isChatModel(row));
}

/**
 * The subset that can drive a coding agent: it has to be able to call tools.
 * Only an affirmative flag counts. A missing flag is not a pass.
 */
export function agentModels(rows) {
  return usableModels(rows).filter(
    (row) => row.supports_tools === true && !LEFT_OUT_OF_AGENT.test(row.id) && !LOOPS_IN_AGENT.test(row.id),
  );
}

/**
 * The router this key follows, or null for a broad key. A key of a team with
 * a router gets one row from GET /models: hyai/auto carrying `router`
 * ({ id, name }). Such a key runs on that router, never on a model picked here.
 */
export function routerOf(rows) {
  const row = (Array.isArray(rows) ? rows : []).find((r) => r && r.id === AUTOPILOT_ID);
  const router = row && row.router;
  if (!router || typeof router.name !== 'string' || router.name.trim() === '') return null;
  // A team on a model list is not a route: its keys see the list and pick a model themselves.
  if (router.mode === 'list') return null;
  return { id: router.id ?? null, name: router.name.trim(), available: row.available === true, reason: row.unavailable_reason || null };
}

/** Why a key's router cannot answer, in words for the user. */
export function routerDownMessage(router) {
  return `Router ${router.name} cannot answer for this key right now: no step of its route is usable with this key. `
    + 'Nothing was sent. Ask the router\'s admin to check the route and the models on this key.';
}

/**
 * The picker label of the hyai/auto row: the route's name for a key on a route
 * (that one entry IS the route), and Autopilot on a broad key or a model list,
 * where it is one of the models to pick (12 Nov 2026).
 */
export function autopilotLabel(row) {
  const router = row && row.router && typeof row.router.name === 'string' ? row.router.name.trim() : '';
  if (row && row.router && row.router.mode === 'list') return 'Autopilot';
  return router || 'Autopilot';
}

/** The Autopilot row when the router offers it, else null. */
export function autopilotRow(rows) {
  const row = (Array.isArray(rows) ? rows : []).find((r) => r && r.id === AUTOPILOT_ID);
  return row && row.available === true ? row : null;
}

function sameId(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

function firstPreferred(models, preference) {
  for (const entry of preference) {
    const hit = models.find((m) => (entry instanceof RegExp ? entry.test(m.id) : sameId(m.id, entry)));
    if (hit) return hit;
  }
  return null;
}

/**
 * Chooses the main model. Returns { id, reason } or null when nothing is usable.
 *   models      rows from agentModels()
 *   wanted      the user's own setting, or null
 *   autopilot   true when the router offers hyai/auto
 */
export function chooseModel(models, { wanted = null, autopilot = false, preference = CODING_MODEL_PREFERENCE } = {}) {
  if (wanted) {
    if (sameId(wanted, AUTOPILOT_ID) && autopilot) {
      return { id: AUTOPILOT_ID, reason: 'your setting: Autopilot, the router picks the model per request' };
    }
    const own = models.find((m) => sameId(m.id, wanted));
    if (own) return { id: own.id, reason: 'your setting' };
  }
  const missed = wanted ? `your setting ${wanted} is not usable right now, ` : '';
  if (models.length === 0) return null;

  // Your own dedicated instance comes before the shared list: it is yours
  // alone, already paid per hour, and its tokens cost nothing on top.
  // A model on your own provider key (`own_key`) is yours too, but it is a
  // closed model under your own contract: it is offered, never chosen for you.
  const owned = models.filter((m) => m.owned === true && m.own_key !== true);
  if (owned.length > 0) {
    const pick = firstPreferred(owned, preference) || owned[0];
    return { id: pick.id, reason: `${missed}running on your own dedicated instance` };
  }

  const preferred = firstPreferred(models, preference);
  if (preferred) return { id: preferred.id, reason: `${missed}best available from the preference list` };
  return { id: models[0].id, reason: `${missed}no preferred model is warm, so the first usable one` };
}

/** Chooses the small model the same way. Falls back to the main model. */
export function chooseSmallModel(models, { wanted = null, mainId = null, preference = SMALL_MODEL_PREFERENCE } = {}) {
  if (wanted) {
    const own = models.find((m) => sameId(m.id, wanted));
    if (own) return { id: own.id, reason: 'your setting' };
  }
  const missed = wanted ? `your setting ${wanted} is not usable right now, ` : '';
  const preferred = firstPreferred(models, preference);
  if (preferred) return { id: preferred.id, reason: `${missed}best available from the small model list` };
  // Autopilot is never a silent choice, so it is not a fallback either.
  const main = mainId && mainId !== AUTOPILOT_ID ? models.find((m) => m.id === mainId) : null;
  const fallback = main || models[0] || null;
  if (!fallback) return null;
  return { id: fallback.id, reason: `${missed}no small model is warm, so the ${main ? 'main' : 'first usable'} model` };
}

/** Below this measured speed a model counts as slow for a coding session. */
export const SLOW_TOKENS_PER_SECOND = 80;

/**
 * A warning line when the chosen model writes slowly, naming the fastest
 * agent model instead. Null when the speed is unknown or fine.
 *   models  rows from agentModels()
 */
export function slowModelNote(models, chosenId) {
  const chosen = models.find((m) => sameId(m.id, chosenId));
  const speed = chosen ? chosen.output_tokens_per_second : null;
  if (!Number.isFinite(speed) || speed >= SLOW_TOKENS_PER_SECOND) return null;
  const fastest = models
    .filter((m) => Number.isFinite(m.output_tokens_per_second) && !sameId(m.id, chosenId))
    .sort((a, b) => b.output_tokens_per_second - a.output_tokens_per_second)[0];
  const name = chosen.display_name || chosen.id;
  const hint = fastest ? ` ${fastest.display_name || fastest.id} writes ${fastest.output_tokens_per_second} per second.` : '';
  return `${name} is slow here: about ${speed} output tokens per second, measured over the last 3 days.${hint}`;
}
