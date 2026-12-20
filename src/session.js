import { loadSettings } from './settings.js';
import { keyForRouter } from './profiles.js';
import { fetchModels } from './router.js';
import { agentModels, autopilotRow, chooseModel, chooseSmallModel, routerOf, routerDownMessage } from './models.js';
import { mismatch } from './routers.js';
import { UserError } from './errors.js';
import { startOnSeat, withSeatModels } from './blast.js';

/**
 * The models a session offers and the two it starts on. A key that follows a
 * router starts on that router; a broad key on the best warm model.
 */
export function chooseForSession(rows, settings) {
  const models = agentModels(rows);
  const autopilot = autopilotRow(rows);
  const router = routerOf(rows);
  if (router && !router.available) return { models, autopilot, router, main: null, small: null };
  if (router) {
    const pick = { id: autopilot.id, reason: `this key follows its team's route (${router.name}), which picks the model per request` };
    return { models, autopilot, router, main: pick, small: pick };
  }
  const main = chooseModel(models, { wanted: settings.model, autopilot: Boolean(autopilot) });
  const small = main ? chooseSmallModel(models, { wanted: settings.small_model, mainId: main.id }) || main : null;
  return { models, autopilot, router: null, main, small };
}

/**
 * chooseForSession for a key whose account has Blast seats (blast.js): the seats' models are
 * usable and a session starts on one. The one answer for doctor, config and a launch; without
 * seats it is chooseForSession.
 */
export function chooseWithSeats(rows, settings, seats) {
  const plan = chooseForSession(withSeatModels(rows, seats), settings);
  return Array.isArray(seats) && seats.length > 0 ? startOnSeat(plan, seats, settings).plan : plan;
}

// Capture the pair before any request, including the first account lookup.
export function readSignIn(env = process.env, settings = loadSettings(env)) {
  const found = keyForRouter(settings.base_url, env);
  if (!found) throw new UserError('No router key found. Run "hyai login", or set HYAI_API_KEY.');
  const m = mismatch(found.key, settings.base_url, { fromEnv: Boolean(env.HYAI_BASE_URL) });
  if (m) throw new UserError(`${m.problem}. Nothing was sent.\n${m.fix}`);
  return { settings, ...found };
}

export async function planSession({ env = process.env, fetchImpl, seats = null, signIn = null } = {}) {
  // `signIn`: what the launch read already (readSignIn), so its seats and its plan are for one sign-in.
  const { settings, key, source } = signIn || readSignIn(env);
  // `seats`: the Blast seats of the key's account, whose models are usable in this session (blast.js).
  const rows = withSeatModels(await fetchModels(settings.base_url, key, fetchImpl ? { fetchImpl } : {}), seats);

  const { models, autopilot, router, main, small } = chooseForSession(rows, settings);
  if (router && !router.available) throw new UserError(routerDownMessage(router));
  if (!main) {
    throw new UserError(
      'No model is usable right now for this key: nothing in the list is warm, billed per token and able to call tools. '
        + 'hyai never picks a cold model, because that can start a rented GPU. '
        + 'Run "hyai models" to see the list, or check the status on https://hostyourai.com/models.',
    );
  }
  return { settings, key, keySource: source, rows, models, autopilot, router, main, small };
}
