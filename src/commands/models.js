import { loadSettings } from '../settings.js';
import { fetchModels } from '../router.js';
import { agentModels, autopilotRow, routerOf, routerDownMessage, usableModels } from '../models.js';
import { AUTOPILOT_ID } from '../preferences.js';
import { assertKeyFits, requireKey } from '../session.js';
import { priceLine, table } from '../format.js';
import { fetchSeats, seatModelIds } from '../blast.js';

export async function models(args, { env = process.env, out = process.stdout, fetchImpl } = {}) {
  const settings = loadSettings(env);
  const { key } = requireKey(env);
  assertKeyFits(key, settings, env);
  const rows = await fetchModels(settings.base_url, key, fetchImpl ? { fetchImpl } : {});
  const router = routerOf(rows);
  const usable = usableModels(rows);

  if (router) {
    if (args.includes('--json')) {
      out.write(`${JSON.stringify([{ id: AUTOPILOT_ID, router }], null, 2)}\n`);
      return router.available ? 0 : 1;
    }
    if (!router.available) {
      out.write(`${routerDownMessage(router)}\n`);
      return 1;
    }
    out.write(`This key follows its team's route (${router.name}): the router picks the model per request, so hyai code always starts there.\n`);
    out.write('A key without a team router lists every model.\n');
    return 0;
  }

  if (args.includes('--json')) {
    const auto = autopilotRow(rows);
    const all = auto && !usable.some((r) => r.id === auto.id) ? [auto, ...usable] : usable;
    out.write(`${JSON.stringify(all.map((r) => ({ id: r.id, display_name: r.display_name, pricing: r.pricing || null })), null, 2)}\n`);
    return 0;
  }

  // The Blast seats of the key (blast.js): their models run on the seat in a coding session.
  const onSeat = seatModelIds(await fetchSeats(settings.base_url, key, fetchImpl ? { fetchImpl } : {}));
  const seatLine = onSeat.length > 0 ? `On your Blast seat, prepaid in a coding session (hyai run <agent>): ${onSeat.join(', ')}\n` : '';

  if (usable.length === 0) {
    out.write(seatLine);
    out.write(`No model is usable ${seatLine ? 'per token ' : ''}right now for this key.\n`
      + 'On a team with a model list this means none of the listed models passes the team\'s limits, for example EU only with models that are not EU. Ask the team\'s admin to check the list in Control.\n');
    return 0;
  }

  const inAgent = new Set(agentModels(rows).map((r) => r.id));
  const lines = usable.map((r) => [r.display_name || r.id, r.id, priceLine(r) + (inAgent.has(r.id) ? '' : '  (not offered in hyai code)')]);
  // Autopilot is a model like the others in the list: first row, so nobody has to look for it.
  const auto = autopilotRow(rows);
  if (auto) lines.unshift(['Autopilot', auto.id, 'the chosen model\'s price; the router picks per request']);
  out.write(`Usable right now (warm, billed per token):\n\n${table([['NAME', 'ID', 'PRICE'], ...lines])}\n`);

  if (auto) out.write('\nAutopilot is never chosen for you. To start on it: hyai config set model hyai/auto\n');
  out.write('\nPrices come from the router as shown. Set a default with: hyai config set model <id>\n');
  if (seatLine) out.write(`\n${seatLine}`);
  return 0;
}
