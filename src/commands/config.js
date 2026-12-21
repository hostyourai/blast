import { SETTING_HELP, SETTING_KEYS, getSetting, setSetting, unsetSetting, assertSettingKey, loadSettings, settingsWithSources, sourceLabel, checkLock, explicitAgent } from '../settings.js';
import { adapterNames, getAdapter } from '../adapters/index.js';
import { BLAST_ORDER, pickAgent } from '../first-run.js';
import { terminalText } from '../format.js';
import { UserError } from '../errors.js';
import { keyForRouter } from '../profiles.js';
import { OWN, mismatch, routerKind } from '../routers.js';
import { fetchModels } from '../router.js';
import { chooseWithSeats } from '../session.js';
import { fetchSeats } from '../blast.js';
import { fetchAccount, describeAccount } from '../account.js';

export const CONFIG_HELP = `Usage:
  hyai config                   what your router says (account, team, route, key),
                                then every setting on this computer with what it does
  hyai config get [key]         the same, or one value on its own (for scripts)
  hyai config set <key> <value> change a setting
  hyai config unset <key>       back to the default

Settings:
${describeSettings()}
Examples:
  hyai config set model hyai/auto
  hyai config set base_url https://acme.route.hostyourai.com
  hyai config set agent claude
  hyai config unset base_url
`;

/**
 * The agent under blast when none is set: bare blast starts the first installed one (first-run.js),
 * not hyai's default, so that is what blast config shows. Under hyai the setting as it is.
 */
function blastAgent(env) {
  const set = explicitAgent(env);
  if (set) return { value: set, words: set };
  const picked = pickAgent(env);
  return picked
    ? { value: picked, words: `(not set: blast starts ${getAdapter(picked).displayName}, the first installed)`, unset: `blast starts the first installed agent, here ${getAdapter(picked).displayName}.` }
    : { value: null, words: '(not set: no agent installed yet)', unset: 'blast starts the first installed agent; none is installed yet.' };
}

/** Every agent by name, the ones bare blast looks for first. */
function agentList() {
  return [...BLAST_ORDER.filter((id) => adapterNames().includes(id)), ...adapterNames().filter((id) => !BLAST_ORDER.includes(id))].join(', ');
}

export async function config(args, { env = process.env, out = process.stdout, fetchImpl, program = 'hyai' } = {}) {
  const blast = program === 'blast';
  const [action, key, ...rest] = args;

  if (action === 'help' || action === '--help' || action === '-h') {
    out.write(CONFIG_HELP);
    return 0;
  }

  // Bare `hyai config` shows the settings, the same as `hyai config get`.
  if (action === undefined || action === 'get') {
    if (!key) {
      const { modelNote } = await routerFacts({ env, out, fetchImpl });
      out.write('Settings on this computer\n');
      const { settings, sources } = settingsWithSources(env);
      for (const k of SETTING_KEYS) {
        if (k === 'team' && !settings.team) continue;
        const value = blast && k === 'agent' && !sources.agent ? blastAgent(env).words : show(settings[k]);
        out.write(`${k} = ${value}${sourceLabel(env, sources, k)}\n`);
        if (k === 'model' && modelNote) out.write(`    Not used now: ${modelNote}\n`);
        out.write(`${indent(SETTING_HELP[k], 4)}\n`);
      }
      out.write('\nChange one with: hyai config set <key> <value>   More: hyai config --help\n');
      return 0;
    }
    if (blast && key === 'agent') {
      out.write(`${show(blastAgent(env).value)}\n`);
      return 0;
    }
    out.write(`${show(getSetting(key, env))}\n`);
    return 0;
  }

  if (action === 'set') {
    if (!key) throw new UserError(`Which setting? hyai config set <key> <value>\n\nSettings:\n${describeSettings()}`);
    assertSettingKey(key);
    const value = rest.join(' ');
    if (key === 'agent') {
      checkLock(env, key);
      if (!adapterNames().includes(value.trim())) throw new UserError(`Unknown agent "${terminalText(value.trim())}". Agents: ${agentList()}.`);
    }
    const stored = setSetting(key, value, env);
    out.write(`${key} = ${stored}\n`);
    if (blast && key === 'agent') out.write(`Bare blast and blast -c start ${getAdapter(stored).displayName} from now on; blast run <agent> starts another one for a session. Also: blast use.\n`);
    if (key === 'model' || key === 'small_model') {
      out.write('It is used as long as the router reports it warm. Otherwise hyai code falls back and says so.\n');
    }
    if (key === 'base_url') out.write('Check the router and your key with: hyai doctor\n');
    return 0;
  }

  if (action === 'unset') {
    if (!key) throw new UserError(`Which setting? hyai config unset <key>. Settings are: ${SETTING_KEYS.join(', ')}.`);
    unsetSetting(key, env);
    if (blast && key === 'agent' && !explicitAgent(env)) {
      out.write(`agent is back to its default: ${blastAgent(env).unset}\n`);
      return 0;
    }
    out.write(`${key} is back to its default: ${show(getSetting(key, env))}\n`);
    return 0;
  }

  throw new UserError(`Unknown config action "${action}".\n\n${CONFIG_HELP}`, 2);
}

/**
 * The part of the setup the router decides, above the local settings: who the key belongs to
 * (account, team, role, route, key) and whether the local `model` is what actually starts.
 * Read only; a missing key, a key for the other kind of router or no answer is one plain line,
 * never a failure, and the key is never sent where it does not belong.
 */
async function routerFacts({ env, out, fetchImpl }) {
  const opts = fetchImpl ? { fetchImpl } : {};
  let settings;
  let found = null;
  try {
    settings = loadSettings(env);
    found = keyForRouter(settings.base_url, env);
  } catch (e) {
    out.write(`${e.message}\n\n`);
    return {};
  }
  if (!found) {
    out.write('Not signed in: hyai login\n\n');
    return {};
  }
  if (mismatch(found.key, settings.base_url, { fromEnv: Boolean(env.HYAI_BASE_URL) })) {
    out.write('The stored key does not belong to base_url, so the router was not asked. See: hyai doctor\n\n');
    return {};
  }

  const host = new URL(settings.base_url).host;
  if (routerKind(settings.base_url) === OWN) {
    const account = await fetchAccount(settings.base_url, found.key, opts);
    out.write(`From your router (${host})\n`);
    out.write(account ? `${describeAccount(account)}\n\n` : 'The router did not say who this key belongs to. Check it with: hyai doctor\n\n');
  } else {
    out.write(`From your router (${host})\nThe HostYourAI router has no teams; your account is on https://hostyourai.com/app\n\n`);
  }

  if (!settings.model) return {};
  let rows;
  try {
    rows = await fetchModels(settings.base_url, found.key, opts);
  } catch {
    return {};
  }
  // With a Blast seat a session starts on the seat's model when the setting is not usable (blast.js).
  const seats = await fetchSeats(settings.base_url, found.key, opts);
  return { modelNote: modelNote(rows, settings, seats) };
}

/** Why the `model` setting is not what starts, or null when it is. */
function modelNote(rows, settings, seats = []) {
  const { router, main } = chooseWithSeats(rows, settings, seats);
  if (router) return `this key follows its team's route (${router.name}), which picks the model per request.`;
  if (!main || same(main.id, settings.model)) return null;
  const known = rows.some((r) => r && same(r.id, settings.model));
  const why = known ? 'it is not usable right now' : 'this router does not serve it';
  return `${why}. hyai starts on ${main.id}. Clear it: hyai config unset model`;
}

function same(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

/** Every setting with its explanation, as used in the help texts. */
export function describeSettings() {
  return SETTING_KEYS.map((k) => `  ${k}\n${indent(SETTING_HELP[k], 4)}\n`).join('');
}

function indent(lines, spaces) {
  return lines.map((l) => `${' '.repeat(spaces)}${l}`).join('\n');
}

function show(value) {
  return value === null || value === undefined ? '(not set)' : value;
}
