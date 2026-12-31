import { getAdapter } from './adapters/index.js';
import { AUTOPILOT_ID, CODING_MODEL_PREFERENCE } from './preferences.js';
import { agentModels, autopilotRow, routerOf } from './models.js';
import { fetchModels } from './router.js';
import { endpointKey, endpointKeyFrom, endpointModels } from './endpoint.js';
import { BLAST_ORDER, NO_AGENT, pickAgent, runAgentSetup } from './first-run.js';
import { loadSettings, readFile, setSetting, settingsWithSources, unsetSetting, writeFile } from './settings.js';
import { seatModelIds, tierName } from './blast.js';
import { seatPlace } from './seat-first.js';

// The agent and the model of "what blast starts" (blast-use.js, 21 Dec 2026, the owner: "ask at
// the first sign-in which agent and which model you prefer"). Each is asked only when it has more
// than one answer, Enter keeps what is there, and the answer goes into the settings that were there
// already (agent, model), so blast config shows the same. Only what is installed and only what the
// key can use right now is offered: the model list is read, nothing is ever sent to a model.

/** The marker in the settings file that the questions ran (asked) or that the news was said (told). */
const INTRO = 'blast_use_intro';

/** At most this many models are offered, after "best available". */
const MODELS_OFFERED = 5;

/** CI is never a person at the keyboard, whatever the terminal says. */
function inCI(env) {
  const value = typeof env.CI === 'string' ? env.CI.trim().toLowerCase() : '';
  return value !== '' && value !== '0' && value !== 'false';
}

/** Whether a question may be asked: a person at a terminal (the caller knows), and not CI. */
export function canAsk(env, interactive) {
  return Boolean(interactive) && !inCI(env);
}

/** True once the questions ran or the news was said on this machine. An unreadable file never nags. */
export function introSeen(env) {
  try {
    return Boolean(readFile(env)[INTRO]);
  } catch {
    return true;
  }
}

/** Remembers that the questions ran ('asked') or the news was said ('told'). Never stops a command. */
export function markIntro(env, how) {
  try {
    const data = readFile(env);
    data[INTRO] = how;
    writeFile(data, env);
  } catch {
    // a settings file that cannot be written: the news may come once more, nothing worse
  }
}

/** The name of an agent as people know it, or the id for one this build does not have. */
export function agentName(id) {
  try {
    return getAdapter(id).displayName;
  } catch {
    return String(id);
  }
}

/** The agents of bare blast installed on this machine, in BLAST_ORDER (first-run.js). */
export function installedAgents(env) {
  return BLAST_ORDER.filter((id) => {
    try {
      return Boolean(getAdapter(id).findBinary(env));
    } catch {
      return false;
    }
  });
}

/** A numbered list with the current one marked, and the answer: an index, null for Enter, or false. */
async function choose({ title, rows, current, keep, write, ask }) {
  write(`${title}\n`);
  rows.forEach((row, i) => write(`${i === current ? '*' : ' '} ${i + 1}. ${row}\n`));
  const prompt = current >= 0 ? 'Number, or Enter for the one marked *: ' : `Number, or Enter to keep ${keep}: `;
  const answer = String(await ask(prompt)).trim();
  if (answer === '') return null;
  const n = /^\d+$/.test(answer) ? Number(answer) - 1 : -1;
  if (n < 0 || n >= rows.length) {
    write(`No ${answer} on the list, so it stays as it is.\n`);
    return false;
  }
  return n;
}

/**
 * The agents built for their vendor's own models. When they are all a machine has, the agent
 * question offers an open one next to them (askAgent).
 */
const VENDOR_AGENTS = ['claude', 'codex'];

/** The open agent blast can install itself: the one its installer brings (first-run.js). */
const OPEN_AGENT = 'opencode';

/** The row of the agent question that installs it. */
export const OPEN_AGENT_ROW = 'OpenCode, an open agent for any model: blast installs it now';

/** Said when that row is chosen, before the installer runs: what comes, from where, where it goes. */
export const OPEN_AGENT_INSTALL = 'Installing OpenCode: its official release, checked against its SHA-256, in ~/.hyai. Nothing runs as root.';

/**
 * The agent question: the installed agents only, in BLAST_ORDER, the one blast starts now marked.
 * None installed: the line that says how to get one. One: a line that names it. An agent the
 * organisation set, or HYAI_AGENT_BIN in the shell, is not asked. Returns the agent blast starts.
 *
 * A machine with only Claude Code and/or Codex (31 Dec 2026) gets one more row, last:
 * OpenCode, installed by `setup` (hyai's installer, as on a machine without any agent) when that
 * row is chosen, and kept as the agent blast starts. Enter keeps the agent that is there, so
 * nothing is installed without the row being chosen. Not on Windows: the installer is a shell
 * script. An install that fails says so, and blast goes on with the agent that is there.
 */
export async function askAgent({ env, write, ask, setup = runAgentSetup, platform = process.platform }) {
  const { settings, sources } = settingsWithSources(env);
  if (String(sources.agent || '').startsWith('organisation')) {
    write(`Agent: ${agentName(settings.agent)}, set by your organisation.\n`);
    return settings.agent;
  }
  const now = pickAgent(env);
  if (env.HYAI_AGENT_BIN) return now;
  const here = installedAgents(env);
  if (here.length === 0) {
    write(`${NO_AGENT}\n`);
    return now;
  }
  const offer = platform !== 'win32' && here.every((id) => VENDOR_AGENTS.includes(id));
  if (here.length === 1 && !offer) {
    write(now === here[0] ? `blast starts ${agentName(now)}, the agent on this machine.\n` : `blast starts ${agentName(now)}, your setting.\n`);
    return now;
  }
  const rows = [...here.map(agentName), ...(offer ? [OPEN_AGENT_ROW] : [])];
  const pick = await choose({ title: 'Which agent should blast start?', rows, current: here.indexOf(now), keep: agentName(now), write, ask });
  if (pick === null || pick === false) return now;
  if (pick < here.length) {
    setSetting('agent', here[pick], env);
    return here[pick];
  }
  write(`${OPEN_AGENT_INSTALL}\n`);
  const code = await setup({ env, write });
  if (code !== 0 || !getAdapter(OPEN_AGENT).findBinary(env)) {
    write(`OpenCode was not installed: the lines above say why. blast starts ${agentName(now)}.\n`);
    return now;
  }
  setSetting('agent', OPEN_AGENT, env);
  return OPEN_AGENT;
}

/** "Your Blast Pro seat runs Kimi K3": what a seat runs, in the router's words. */
export function seatRuns(seats, me = null) {
  const models = seatModels(seats);
  const place = seatPlace(seats, me);
  const many = /seats$/.test(place);
  return `Your ${place} ${many ? 'run' : 'runs'} ${models.length ? models.join(' and ') : 'the model of its plan'}`;
}

/** The models of seats in the router's words, for a line: "Kimi K3, DeepSeek V4.1 Flash". */
export function seatModels(seats) {
  return [...new Set(seats.map((s) => tierName(s) || seatModelIds([s])[0]).filter(Boolean))];
}

function sameId(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

/** The usable models in the order of the preference list, the others after them as the router sent them. */
function preferred(models) {
  const ranked = [];
  for (const entry of CODING_MODEL_PREFERENCE) {
    for (const m of models) {
      if (!ranked.includes(m) && (entry instanceof RegExp ? entry.test(m.id) : sameId(m.id, entry))) ranked.push(m);
    }
  }
  return [...ranked, ...models.filter((m) => !ranked.includes(m))];
}

/** The model as the summary line says it: the saved one, else best available. */
function modelWords(id) {
  if (!id) return 'best available';
  return sameId(id, AUTOPILOT_ID) ? 'Autopilot' : id;
}

/**
 * The model question for where blast starts. On a seat the plan decides: one line. On pay as you
 * go, a team router or an own endpoint: best available first (the setting stays unset), then at
 * most five usable models in the preference order, then Autopilot where the router offers it. A
 * team route picks per request: one line. Returns the model in words for the summary.
 */
export async function askModel({ env, starts, write, ask, fetchImpl }) {
  const start = starts[0];
  if (!start) return null;
  if (start.kind === 'seat') {
    const seats = starts.flatMap((s) => s.got.seats);
    write(`${seatRuns(seats, start.got.me)}.\n`);
    return seatModels(seats).join(', ') || null;
  }
  const opts = fetchImpl ? { fetchImpl } : {};
  const saved = loadSettings(env).model;
  let options;
  try {
    if (start.kind === 'endpoint') {
      const ids = await endpointModels(start.endpoint, endpointKeyFrom(endpointKey(start.endpoint, env)), opts);
      options = ids.slice(0, MODELS_OFFERED).map((id) => ({ id, label: id }));
    } else {
      const rows = await fetchModels(start.signIn.base_url, start.signIn.key, opts);
      const route = routerOf(rows);
      if (route) {
        write(`Your team's route (${route.name}) picks the model per request.\n`);
        return route.name;
      }
      options = preferred(agentModels(rows)).slice(0, MODELS_OFFERED).map((m) => ({ id: m.id, label: m.id }));
      if (autopilotRow(rows)) options.push({ id: AUTOPILOT_ID, label: `Autopilot (${AUTOPILOT_ID}): the router picks per request` });
    }
  } catch {
    write('Model: the model list could not be read just now, so it stays as it is.\n');
    return modelWords(saved);
  }
  if (options.length === 0) return modelWords(saved);
  const rows = ['Best available (blast picks)', ...options.map((o) => o.label)];
  const at = saved ? options.findIndex((o) => sameId(o.id, saved)) : -1;
  const current = saved ? (at >= 0 ? at + 1 : -1) : 0;
  const pick = await choose({ title: 'Which model should blast start on?', rows, current, keep: saved, write, ask });
  if (pick === null || pick === false) return modelWords(saved);
  if (pick === 0) {
    if (saved) unsetSetting('model', env);
    return modelWords(null);
  }
  setSetting('model', options[pick - 1].id, env);
  return modelWords(options[pick - 1].id);
}
