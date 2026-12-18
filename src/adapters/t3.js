import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { homeDir } from '../paths.js';
import { AUTOPILOT_ID } from '../preferences.js';
import { ON_SEAT, autopilotLabel } from '../models.js';
import { modelsNamed, providerEscapes, withoutSeatOnly } from '../blast.js';
import { UserError } from '../errors.js';
import * as claude from './claude.js';
import * as codex from './codex.js';
import * as opencode from './opencode.js';
import * as pi from './pi.js';
import { telemetryNotes } from '../telemetry.js';
import { probeEnv } from '../probe-env.js';

// Adapter for T3 Code (https://github.com/pingdotgg/t3code, MIT), the open-source control plane
// for coding agents from T3 Tools. T3 Code is a server (`t3`) with a web, desktop and phone
// interface; it runs the agents that are installed on the machine, Claude Code, Codex, OpenCode
// and more, and drives them for you. It has no model access of its own, so hyai does not wrap T3:
// it starts T3 with each agent underneath set up for the router the way `hyai run claude`,
// `hyai run codex` and `hyai` set it up, and T3 keeps everything it does itself.
//
// Checked against t3 0.1.7 (source at 0.1.9), with Claude Code 2.1.325 and codex-cli 0.166.0,
// in a real session on 14 Nov 2026:
//   - every agent process T3 starts inherits the T3 server's environment; a provider instance's
//     own environment variables go on top (provider-core mergeProviderInstanceEnvironment). So
//     ANTHROPIC_BASE_URL and friends reach Claude Code, OPENCODE_CONFIG reaches OpenCode
//   - T3CODE_CODEX_LAUNCH_ARGS replaces the Codex instance's launch arguments; T3 starts
//     `codex app-server -c thread_unload_delay_secs=0 <launch arguments>`, so the same `-c`
//     overrides as `hyai run codex` reach every Codex session, title and commit-message job
//   - T3 names the model on every turn, from its own picker. The router's rows are given to T3
//     as `customModels` of the Claude and Codex instances in T3's settings.json; T3 merges a
//     custom model with a built-in one of the same slug
//   - T3 sends itself as Claude Code's entrypoint (User-Agent "claude-cli/x (external, t3-code,
//     agent-sdk/y)") and as Codex's originator ("T3 Code"), which the router reads as the harness
//
// T3 runs on a data directory of its own here (T3CODE_HOME): a desktop app or background
// service on the default ~/.t3 keeps its own server, and would otherwise answer instead of the
// session hyai sets up. The router key is never written to a file: it travels in the server's
// environment only, which T3 passes on to the agents.

export const id = 't3';
export const displayName = 'T3 Code';

/** The version hyai code was last tested against end to end. */
export const testedVersion = '0.1.7';

/** The agents T3 drives that can run on the user's own login (seat), each decided on its own. */
export const seatAgents = ['claude', 'codex'];

/** T3's own ids for the built-in instances of those agents. */
export const INSTANCES = { claude: 'claudeAgent', codex: 'codex' };

export const installHint = [
  'T3 Code is not installed. Install it with one of:',
  '  curl -fsSL https://t3.codes/install.sh | sh',
  '  brew install --cask t3-code',
  'Then run this command again. To use a binary in another place, set HYAI_AGENT_BIN to its path.',
  'T3 Code runs the agents you have installed: install Claude Code or Codex too.',
].join('\n');

const BIN_NAME = process.platform === 'win32' ? 't3.cmd' : 't3';

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Path of the t3 launcher, or null. HYAI_AGENT_BIN wins, then PATH, then the installer's folder. */
export function findBinary(env = process.env) {
  if (env.HYAI_AGENT_BIN) return isExecutable(env.HYAI_AGENT_BIN) ? env.HYAI_AGENT_BIN : null;
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(homeDir(env), '.local', 'bin'));
  for (const dir of dirs) {
    const candidate = path.join(dir, BIN_NAME);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** Version string of the launcher ("t3 v0.1.7" gives 0.1.7), or null. */
export function version(bin) {
  const res = spawnSync(bin, ['--version'], { env: probeEnv(), encoding: 'utf8', timeout: 20000 });
  if (res.status !== 0 || !res.stdout) return null;
  const m = res.stdout.match(/(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

/**
 * The file of T3's own ChatGPT connection (Settings, Providers, Codex, "Connect ChatGPT"), which
 * Codex in T3 uses instead of a `codex login`. T3 keeps it as a secret named after a hash of the
 * driver and the instance (t3code ProviderCredentialStore: sha256 of "13:codex-chatgpt" plus the
 * instance id) in its state directory. Only its presence is read, never its content.
 */
export function chatGptConnectionFile(home, instanceId = INSTANCES.codex) {
  const driver = 'codex-chatgpt';
  const hash = crypto.createHash('sha256').update(`${driver.length}:${driver}${instanceId}`).digest('hex');
  return path.join(home, 'userdata', 'secrets', `provider-auth-${hash}.bin`);
}

/**
 * Whether one agent T3 drives has a login of its own: the agent's own (`claude login`,
 * `codex login`), or for Codex also T3's ChatGPT connection in the data directory T3 runs on.
 */
export function innerSignedIn(agent, { env = process.env, home = null } = {}) {
  const own = agent === 'claude' ? claude.hasOwnLogin({ env }) : codex.hasOwnLogin({ env });
  if (own === true) return true;
  if (agent === 'codex' && home && fs.existsSync(chatGptConnectionFile(home))) return true;
  return own;
}

/** Whether T3 has at least one agent with a login of its own (Claude Code or Codex). */
export function hasOwnLogin({ env = process.env, home = null } = {}) {
  const found = seatAgents.map((a) => innerSignedIn(a, { env, home }));
  if (found.includes(true)) return true;
  return found.includes(null) ? null : false;
}

/** The --base-dir the user gave T3, or null. */
function baseDirArg(args) {
  let found = null;
  args.forEach((a, i) => {
    const v = String(a);
    if (v === '--base-dir' && args[i + 1] !== undefined) found = String(args[i + 1]);
    else if (v.startsWith('--base-dir=')) found = v.slice('--base-dir='.length);
  });
  return found;
}

/** The data directory T3 runs on for hyai, unless the user named one (T3CODE_HOME or --base-dir). */
export function t3Home({ env = process.env, args = [], dataDir }) {
  if (args.some((a) => a === '--base-dir' || String(a).startsWith('--base-dir='))) return { home: baseDirArg(args), own: false };
  if (env.T3CODE_HOME) return { home: env.T3CODE_HOME, own: false };
  return { home: path.join(dataDir, 't3'), own: true };
}

/** One argument for T3's launch-argument tokenizer (shell-like): single quoted. */
export function quoteArg(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

/** An argument list as one launch-argument string, the way T3 reads it back. */
export function joinArgs(args) {
  return args.map(quoteArg).join(' ');
}

/**
 * A launch-argument string split the way a shell would (T3's tokenizer is shell-like): spaces
 * apart, single and double quotes kept together, a backslash escapes the next character.
 */
export function splitArgs(text) {
  const out = [];
  let cur = '';
  let quote = null;
  let started = false;
  const s = String(text || '');
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < s.length) cur += s[++i];
      else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === '\\' && i + 1 < s.length) {
      cur += s[++i];
      started = true;
    } else if (/\s/.test(c)) {
      if (started) out.push(cur);
      cur = '';
      started = false;
    } else {
      cur += c;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

/**
 * Why the person's own Codex launch arguments (T3's settings, T3CODE_CODEX_LAUNCH_ARGS) cannot
 * run on a seat, or null (18 Dec 2026): they come after blast's and win, so one that sends Codex
 * to another provider, or names a model the seat does not run, would leave the seat.
 */
export function seatArgsProblem(sources, seatModels = []) {
  for (const [where, text] of sources) {
    const tokens = splitArgs(text);
    const away = providerEscapes('codex', tokens);
    if (away.length > 0) return `${where} (${away.join(', ')}) ${away.length === 1 ? 'sends' : 'send'} Codex inside T3 to another provider, not your Blast seat, so nothing started: on a seat every request goes to the seat. On the seat: take ${away.length === 1 ? 'it' : 'them'} out.`;
    const off = modelsNamed('codex', tokens).filter((m) => !seatModels.some((id) => id.toLowerCase() === m.toLowerCase()));
    if (off.length > 0) return `${off.join(', ')} ${off.length === 1 ? 'is' : 'are'} not on your Blast seat (${seatModels.join(', ')}), named in ${where}, so nothing started: on a seat every request runs on the seat's model. On the seat: take the model out.`;
  }
  return null;
}

/** The router's rows as T3 custom models: { slug, name }. Autopilot last, with its label. */
export function customModels(models = [], autopilot = null) {
  const rows = models.filter((m) => m && m.id && m.id !== AUTOPILOT_ID).map((m) => ({ slug: m.id, name: m.display_name || m.id }));
  if (autopilot) rows.push({ slug: autopilot.id, name: autopilotLabel(autopilot) });
  return rows;
}

/**
 * T3's built-in models of the Claude and Codex instances as of t3 0.1.7 (its model manifest of
 * 12 Nov 2026). On the router they would ask for a vendor model the team does not serve; the
 * manifest T3 keeps in its data directory and its provider caches add whatever T3 learns later.
 */
export const KNOWN_BUILT_IN = {
  claudeAgent: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-5-5', 'claude-haiku-4-5'],
  codex: ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-luna', 'gpt-6-sol', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-mini', 'gpt-5.3-codex-spark'],
};

/**
 * The built-in model slugs T3 knows for one instance: the list above, the model manifest T3
 * saved (`userdata/model-manifest.json`, here and in the default ~/.t3), and the models of its
 * last provider check (`caches/<instance>.json`) that are not custom.
 */
export function builtInModels(instanceId, homes = []) {
  const out = new Set(KNOWN_BUILT_IN[instanceId] || []);
  for (const home of homes.filter(Boolean)) {
    const manifest = readJson(path.join(home, 'userdata', 'model-manifest.json'));
    const rows = manifest && manifest.manifest && manifest.manifest.providers && manifest.manifest.providers[instanceId];
    for (const m of (rows && Array.isArray(rows.models) ? rows.models : [])) if (m && typeof m.slug === 'string') out.add(m.slug);
    const cache = readJson(path.join(home, 'caches', `${instanceId}.json`));
    for (const m of (Array.isArray(cache.models) ? cache.models : [])) if (m && typeof m.slug === 'string' && m.isCustom !== true) out.add(m.slug);
  }
  return [...out];
}

/**
 * What hyai hides in T3's picker, per instance: `ours` is what hyai hides this launch (kept for
 * the next one to take back), `lists` the instances' new hiddenModels (the user's own plus ours).
 * An instance hyai never touched and hides nothing in is left out.
 */
export function hiddenPlan(current, { modes, rows = [], builtIn = {}, hiddenBefore = {} }) {
  const prefs = current && typeof current === 'object' ? current : {};
  const onTeam = new Set(rows.map((r) => r.slug));
  const ours = {};
  const lists = {};
  for (const agent of seatAgents) {
    const instanceId = INSTANCES[agent];
    const cur = prefs[instanceId] && typeof prefs[instanceId] === 'object' ? prefs[instanceId] : {};
    const before = new Set(Array.isArray(hiddenBefore[instanceId]) ? hiddenBefore[instanceId] : []);
    const userHidden = (Array.isArray(cur.hiddenModels) ? cur.hiddenModels : []).filter((m) => !before.has(m));
    ours[instanceId] = modes[agent] === 'router' ? (builtIn[instanceId] || []).filter((m) => !onTeam.has(m) && !userHidden.includes(m)) : [];
    if (prefs[instanceId] || ours[instanceId].length > 0) lists[instanceId] = [...userHidden, ...ours[instanceId]];
  }
  return { ours, lists };
}

/**
 * T3's settings.json, with the parts hyai manages updated and everything else as it was:
 *   - the Claude and Codex instances carry the router's rows as custom models (router mode: the
 *     team's models; seat mode: the team's rows next to the agent's own models)
 *   - a default model and the text-generation model (titles, commit messages, branch names) that
 *     would name a model the router does not serve for that instance move to a router model
 *   - on the router, T3's built-in models of that instance are hidden in the picker (`builtIn`)
 *   - OpenCode and Pi are turned on (`opencode`, `pi`) unless the user turned them on or off in T3
 *     already
 * `modes` is { claude: 'seat' | 'router', codex: 'seat' | 'router' }.
 */
export function mergeSettings(current, { modes, models = [], autopilot = null, main = null, small = null, builtIn = {}, hiddenBefore = {}, opencode = false, pi: piOn = false, prepaid = [] }) {
  const out = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
  const instances = { ...(out.providerInstances && typeof out.providerInstances === 'object' ? out.providerInstances : {}) };
  const rows = customModels(models, autopilot);
  for (const agent of seatAgents) {
    const instanceId = INSTANCES[agent];
    const existing = instances[instanceId] && typeof instances[instanceId] === 'object' ? instances[instanceId] : {};
    const config = existing.config && typeof existing.config === 'object' ? existing.config : {};
    instances[instanceId] = { ...existing, driver: existing.driver || instanceId, config: { ...config, customModels: rows } };
  }
  // OpenCode and Pi are off in a fresh T3; they run on the team's models, so hyai turns them on.
  // A choice the user made in T3 (enabled true or false) stays.
  for (const [instanceId, on] of [['opencode', opencode], ['pi', piOn]]) {
    if (!on) continue;
    const existing = instances[instanceId] && typeof instances[instanceId] === 'object' ? instances[instanceId] : {};
    const config = existing.config && typeof existing.config === 'object' ? existing.config : {};
    const decided = typeof existing.enabled === 'boolean' || typeof config.enabled === 'boolean';
    if (!decided) instances[instanceId] = { ...existing, driver: existing.driver || instanceId, enabled: true };
  }
  out.providerInstances = instances;

  // On the router an instance offers the team's models only: T3's built-in vendor models are
  // hidden in its picker (providerModelPreferences.hiddenModels, which never hides a custom
  // model). On the own login they show again: hyai takes back only what it hid itself
  // (`hiddenBefore`, see hiddenPlan), so a model the user hid stays hidden.
  const plan = hiddenPlan(out.providerModelPreferences, { modes, rows, builtIn, hiddenBefore });
  const prefs = { ...(out.providerModelPreferences && typeof out.providerModelPreferences === 'object' ? out.providerModelPreferences : {}) };
  for (const [instanceId, list] of Object.entries(plan.lists)) {
    const cur = prefs[instanceId] && typeof prefs[instanceId] === 'object' ? prefs[instanceId] : {};
    prefs[instanceId] = { ...cur, hiddenModels: list, modelOrder: Array.isArray(cur.modelOrder) ? cur.modelOrder : [] };
  }
  out.providerModelPreferences = prefs;

  const onList = new Set(rows.map((r) => r.slug));
  const routerInstance = seatAgents.map((a) => (modes[a] === 'router' ? INSTANCES[a] : null)).find(Boolean) || null;
  // A selection is fine when its instance runs on the own login, or names a model on the list.
  const fits = (sel) => {
    if (!sel || typeof sel !== 'object') return false;
    const inst = sel.instanceId || sel.provider;
    const agent = seatAgents.find((a) => INSTANCES[a] === inst);
    if (!agent) return true;
    return modes[agent] === 'seat' || onList.has(sel.model);
  };
  // With a Blast seat the session starts on the seat's model (blast.js, startOnSeat): `main` is
  // then one of `prepaid`. A default on a router instance that names another model was written
  // before the seat, or is a pick in T3; hyai's own `model` setting is the durable way to keep
  // another model, and then `main` is that one. Otherwise T3 starts on the seat, like every agent.
  // OpenCode inside T3 names the session like Claude Code and Codex on the router; Pi does not.
  // Pi never carries the seat; without hyai's Pi in this launch (`piOn` false) a Pi selection moves too.
  const offSeat = (sel, target) => prepaid.includes(target) && Boolean(sel) && typeof sel === 'object' && !prepaid.includes(sel.model)
    && ((sel.instanceId || sel.provider) === 'opencode' || (!piOn && (sel.instanceId || sel.provider) === 'pi') || seatAgents.some((a) => INSTANCES[a] === (sel.instanceId || sel.provider) && modes[a] === 'router'));
  if (routerInstance && main && (!out.defaultModelSelection || !fits(out.defaultModelSelection) || offSeat(out.defaultModelSelection, main))) {
    out.defaultModelSelection = { instanceId: routerInstance, model: main };
  }
  // T3's own default text-generation model is Codex's (gpt-6-luna), which only a ChatGPT login has.
  const textGen = out.textGenerationModelSelection || { instanceId: INSTANCES.codex, model: 'gpt-6-luna' };
  if (routerInstance && (small || main) && (!fits(textGen) || offSeat(textGen, small || main))) {
    out.textGenerationModelSelection = { instanceId: routerInstance, model: small || main };
  }
  return out;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/** The Codex launch arguments the user gave T3 themselves (settings.json), kept after ours. */
function ownCodexArgs(settings) {
  const inst = settings && settings.providerInstances && settings.providerInstances[INSTANCES.codex];
  const value = inst && inst.config && typeof inst.config.launchArgs === 'string' ? inst.config.launchArgs.trim() : '';
  return value;
}

/** Whether the user set up T3 Code's own telemetry (or its switch) in this shell. */
function ownT3Telemetry(env) {
  return Object.keys(env).some((k) => k === 'T3CODE_OTEL_SDK_DISABLED' || k.startsWith('T3CODE_OTLP_'));
}

/** A shell variable list without the ones the Claude launch decided to leave out. */
function pick(env, names) {
  const out = {};
  for (const name of names) if (env[name] !== undefined) out[name] = env[name];
  return out;
}

/**
 * How to start T3 for this session.
 *   modes       { claude, codex }: 'seat' (own login, the router in between) or 'router'
 *   plan        the router plan (models, autopilot, main, small) or null when no model is usable
 *   teamModels  the team's rows for a seat's model picker
 *   dataDir     where T3's data directory goes when the user names none
 */
export function prepareCompositeLaunch({ bin, baseUrl, kind = null, key, args = [], env = process.env, cacheDir, dataDir, telemetry = null, modes, plan = null, teamModels = [], launchToken = null, findAgent = (a, e) => a.findBinary(e), readBundled = undefined, mcp = null, payPerToken = false, seatModels = [], hint = null }) {
  const notes = [];
  // On a seat the person's own Codex launch arguments are read before anything is written: one
  // that would take Codex off the seat stops the launch (seatArgsProblem).
  if (plan && telemetry && telemetry.session) {
    // A data directory the person named is read too (second read of 18 Dec 2026), never written.
    const where = t3Home({ env, args, dataDir });
    const saved = where.home ? ownCodexArgs(readJson(path.join(where.home, 'userdata', 'settings.json'))) : '';
    const problem = seatArgsProblem([['T3 Code\'s Codex launch arguments', saved], ['T3CODE_CODEX_LAUNCH_ARGS', env.T3CODE_CODEX_LAUNCH_ARGS || '']], seatModels);
    if (problem) throw new UserError(`${problem}${hint ? ` ${hint}` : ''}`);
  }
  // Files of this launch (Codex's model list, the OpenCode config) stay apart from the plain agents' ones.
  const ownCache = cacheDir ? path.join(cacheDir, 't3') : null;
  // The inner agents are found on PATH, never through HYAI_AGENT_BIN (that names t3 here).
  const { HYAI_AGENT_BIN: _t3, ...agentEnv } = env;
  // The team's rows, Autopilot last: from the plan when there is one, else what the seat read.
  const rows = plan ? [...plan.models, ...(plan.autopilot ? [plan.autopilot] : [])] : teamModels.filter(Boolean);
  const models = rows.filter((m) => m.id !== AUTOPILOT_ID);
  const autopilot = rows.find((m) => m.id === AUTOPILOT_ID) || null;

  // Claude Code: the whole session's environment is built the way `hyai run claude` builds it.
  let claudeEnv;
  if (modes.claude === 'seat') {
    claudeEnv = claude.prepareSeatLaunch({ bin: 'claude', baseUrl, key, launchToken, env: agentEnv, telemetry, models: [], cacheDir: null, keepModel: true }).env;
  } else {
    const config = claude.buildConfig({ baseUrl, models: plan.models, autopilot: plan.autopilot, model: plan.main.id, smallModel: plan.small.id });
    // One context window for every model is wrong in T3, where each thread picks its own model:
    // the main model's window made Claude Code refuse its first prompt on a smaller pick (measured).
    claudeEnv = claude.prepareLaunch({ bin: 'claude', config, key, env: agentEnv, cacheDir: null, telemetry, oneModel: false }).env;
  }

  // Codex: the same -c overrides as `hyai run codex`, as T3's launch arguments.
  const codexBin = findAgent(codex, agentEnv);
  let codexArgs;
  if (modes.codex === 'seat') {
    codexArgs = codex.prepareSeatLaunch({ bin: codexBin || 'codex', baseUrl, key, env: agentEnv, telemetry, models: codexBin ? rows : [], cacheDir: ownCache, keepModel: true, mcp, ...(readBundled ? { readBundled } : {}) }).args;
  } else {
    const config = codex.buildConfig({ baseUrl, models: plan.models, autopilot: plan.autopilot, model: plan.main.id });
    const launch = codex.prepareLaunch({ bin: codexBin || 'codex', config, key, env: agentEnv, cacheDir: codexBin ? ownCache : null, telemetry, mcp, ...(readBundled ? { readBundled } : {}) });
    codexArgs = launch.args;
  }

  // OpenCode only runs on the router's models; without a usable model it keeps its own setup.
  let opencodeEnv = {};
  if (plan) {
    const config = opencode.buildConfig({ baseUrl, models: plan.models, autopilot: plan.autopilot, kind, model: plan.main.id, smallModel: plan.small.id, telemetry, mcp });
    const strict = Boolean(telemetry && telemetry.session);
    const launch = opencode.prepareLaunch({ bin: 'opencode', config, key, env: agentEnv, cacheDir: ownCache, versionOf: () => null, telemetry: null, strict });
    opencodeEnv = { ...pick(launch.env, ['OPENCODE_CONFIG', ...(strict ? ['OPENCODE_CONFIG_CONTENT'] : []), ...Object.keys(opencode.QUIET_BY_DEFAULT)]), ...opencode.sessionEnv(telemetry) };
    // T3 starts `opencode` by name. One hyai found off PATH (its own from the installer, or
    // OpenCode's own ~/.opencode/bin) gets its folder on T3's PATH, so T3 can start it.
    const found = findAgent(opencode, agentEnv);
    const dirs = (agentEnv.PATH || '').split(path.delimiter);
    if (found && !dirs.includes(path.dirname(found))) {
      opencodeEnv.PATH = [path.dirname(found), agentEnv.PATH].filter(Boolean).join(path.delimiter);
    }
  }

  // Pi, like OpenCode, only runs on the router's models: T3's Pi instance starts `pi --mode rpc`
  // with the server's environment, so PI_CODING_AGENT_DIR points it at hyai's agent directory.
  // A Blast session cannot be named there: that directory's settings outlive the launch. So on a
  // seat Pi would run pay as you go: only with the stored opt-in (`payPerToken`, review of 17 Dec
  // 2026), and then on what is usable per token, never a model that only the seat made usable.
  // Without it Pi gets no router key in this launch at all.
  let piEnv = {};
  let piOffDir = null;
  const onSeat = Boolean(plan && telemetry && telemetry.session);
  const piOff = onSeat && !payPerToken;
  const piFound = plan ? findAgent(pi, agentEnv) : null;
  const piBin = piOff ? null : piFound;
  if (plan && !piOff) {
    // A session that lists the seat's models only (blast.js, listOnSeat) keeps the whole list
    // for Pi, which pays per token either way.
    const whole = plan.offSeat || plan;
    const piModels = onSeat ? withoutSeatOnly(whole.models) : whole.models;
    // Pi starts where the session starts (Autopilot included), except on a model that is left out here.
    const leftOut = whole.models.some((m) => m.id === plan.main.id) && !piModels.some((m) => m.id === plan.main.id);
    const piMain = leftOut ? null : plan.main.id;
    const config = pi.buildConfig({ baseUrl, models: piModels, autopilot: whole.autopilot, kind, model: piMain });
    const dir = pi.writeAgentDir({ baseUrl, config, env: agentEnv });
    piEnv = pick(pi.launchEnv({ dir, key, env: agentEnv }), ['PI_CODING_AGENT_DIR', ...Object.keys(pi.QUIET_BY_DEFAULT)]);
  } else if (piOff) {
    // A Pi instance switched on in T3 before still starts: in this session it gets an empty agent
    // directory, so no provider of the person's own and no login (second read of 18 Dec 2026).
    // The choice in T3's settings stays theirs for a later launch.
    const empty = path.join(ownCache || path.join(os.tmpdir(), 'hyai-t3'), `pi-off-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(empty, { recursive: true, mode: 0o700 });
    piEnv = { PI_CODING_AGENT_DIR: empty };
    piOffDir = empty;
  }

  // T3's data directory: hyai's own unless the user named one; only hyai's own is written to.
  const { home, own } = t3Home({ env, args, dataDir });
  let configFile = null;
  let userCodexArgs = '';
  let hiddenCount = 0;
  if (own) {
    const userdata = path.join(home, 'userdata');
    fs.mkdirSync(userdata, { recursive: true, mode: 0o700 });
    configFile = path.join(userdata, 'settings.json');
    const current = readJson(configFile);
    userCodexArgs = ownCodexArgs(current);
    // What hyai hid at the last launch, so a switch to the own login shows those models again.
    const hiddenFile = path.join(userdata, 'hyai-hidden-models.json');
    const hiddenBefore = readJson(hiddenFile);
    const homes = [home, path.join(homeDir(env), '.t3')];
    const builtIn = Object.fromEntries(seatAgents.map((a) => [INSTANCES[a], builtInModels(INSTANCES[a], homes)]));
    const opencodeOn = Boolean(plan) && Boolean(findAgent(opencode, agentEnv));
    const prepaid = onSeat ? plan.models.filter((m) => m[ON_SEAT] === true).map((m) => m.id) : [];
    const options = { modes, models, autopilot, main: plan ? plan.main.id : null, small: plan ? plan.small.id : null, builtIn, hiddenBefore, opencode: opencodeOn, pi: Boolean(piBin), prepaid };
    const merged = mergeSettings(current, options);
    const { ours } = hiddenPlan(current.providerModelPreferences, { modes, rows: customModels(models, autopilot), builtIn, hiddenBefore });
    hiddenCount = Object.values(ours).reduce((n, list) => n + list.length, 0);
    fs.writeFileSync(configFile, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
    fs.writeFileSync(hiddenFile, `${JSON.stringify(ours, null, 2)}\n`, { mode: 0o600 });
  } else {
    notes.push(`T3 runs on the data directory you named (${home || '--base-dir'}); hyai leaves its settings alone, so add the router's models there under Settings, Providers, Models.`);
  }

  // The user's own launch arguments come after ours, so their -c has the last word.
  const launchArgs = [joinArgs(codexArgs), userCodexArgs, (env.T3CODE_CODEX_LAUNCH_ARGS || '').trim()].filter(Boolean).join(' ');
  if (!codexBin) notes.push('Codex is not on this machine; to use it in T3, install it (npm install -g @openai/codex) and start again.');
  if (onSeat && piBin) notes.push('Pi inside T3 does not run on your Blast seat (its settings outlive this session): its models are pay as you go. Pi on your seat: hyai run pi');
  if (piOff && piFound) notes.push('Pi inside T3 is off in this session: it cannot carry your Blast seat (its settings outlive this session), so it would run pay as you go. Pi on your seat: hyai run pi. Pi inside T3, pay as you go: hyai run t3 --pay-as-you-go');
  for (const note of telemetryNotes(telemetry)) notes.push(note);
  if (models.length) notes.push(`T3's model picker shows ${models.length + (autopilot ? 1 : 0)} of the team's models under Claude and Codex${hiddenCount ? '; its own vendor models are hidden there while they run on the team\'s models' : ''}.`);

  return {
    command: bin,
    args: [...args],
    env: {
      ...claudeEnv,
      ...opencodeEnv,
      ...piEnv,
      HYAI_API_KEY: key,
      T3CODE_CODEX_LAUNCH_ARGS: launchArgs,
      // T3 reads the standard OTEL_* variables for its own server traces too (packages/shared
      // otelEnvironment.ts); those are set for the agents, so T3's own export stays off unless
      // the user set up T3's telemetry themselves.
      ...(ownT3Telemetry(env) ? {} : { T3CODE_OTEL_SDK_DISABLED: 'true' }),
      ...(own ? { T3CODE_HOME: home } : {}),
    },
    configFile,
    notes,
    // The empty Pi directory goes with the session.
    ...(piOffDir ? { cleanup: () => fs.rmSync(piOffDir, { recursive: true, force: true }) } : {}),
  };
}

// The T3 Code desktop app (macOS), 16 Nov 2026. A plain `hyai run t3` opens hyai's T3 server in
// the desktop app instead of a browser tab. The app holds one instance per user (its lock lives
// in ~/Library/Application Support/t3code-v2, whatever T3CODE_HOME says), so starting the app with
// hyai's environment would only bring an open window to the front and lose that environment.
// hyai therefore keeps running T3's server itself (`t3 --no-browser`, environment as above) and
// hands it to the app the way T3 does for its own servers: `t3 pair` mints a one-time pairing
// link, and the app opens `t3code://pair?pairingUrl=...` as an extra environment next to the
// user's own. Checked with T3 Code (Beta) and t3 0.1.9: the app asks "Add the backend at
// http://localhost:<port>?" once, then saves it and the server lists the session as
// "hyai run t3 | desktop | macOS | Electron".

/** Values of HYAI_T3_APP that keep the browser (T3's own behaviour). */
const BROWSER_VALUES = new Set(['browser', 'off', '0', 'no', 'false']);

/**
 * The T3 Code app to open, or null. HYAI_T3_APP names an .app (or "browser" to keep the browser
 * tab); otherwise the first "T3 Code*.app" in /Applications or ~/Applications, on macOS only.
 */
export function findDesktopApp(env = process.env, { platform = process.platform, listDir = (d) => fs.readdirSync(d), exists = fs.existsSync } = {}) {
  const wanted = env.HYAI_T3_APP;
  if (wanted !== undefined && BROWSER_VALUES.has(String(wanted).trim().toLowerCase())) return null;
  if (wanted) return exists(wanted) ? wanted : null;
  if (platform !== 'darwin') return null;
  for (const dir of ['/Applications', path.join(homeDir(env), 'Applications')]) {
    let names = [];
    try {
      names = listDir(dir);
    } catch {
      continue;
    }
    // The stable app first, then a beta or other channel.
    const apps = names.filter((n) => /^T3 Code.*\.app$/.test(n)).sort((a, b) => (a === 'T3 Code.app' ? -1 : b === 'T3 Code.app' ? 1 : a.localeCompare(b)));
    if (apps.length) return path.join(dir, apps[0]);
  }
  return null;
}

/** Whether this launch goes to the desktop app: an app is there and the user gave T3 no arguments. */
export function opensInApp(args, app) {
  return Boolean(app) && args.length === 0;
}

/** The arguments T3's server gets when the app shows it: the default command, no browser tab. */
export const APP_SERVER_ARGS = ['--no-browser'];

/** The `t3code://pair?...` link from `t3 pair` output, or null. */
export function appLinkFrom(output) {
  const m = String(output || '').match(/^App link:\s*(t3code:\/\/pair\?\S+)\s*$/m);
  return m ? m[1] : null;
}

/** A command's status and stdout, as a promise; never throws. */
function runCaptured(command, args, env) {
  return new Promise((resolve) => {
    let stdout = '';
    let child;
    try {
      child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve({ status: 1, stdout: '' });
      return;
    }
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('error', () => resolve({ status: 1, stdout }));
    child.on('exit', (status) => resolve({ status: status ?? 1, stdout }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Pairs the T3 server on `home` with the desktop app, once the server answers: `t3 pair` is tried
 * until it prints an app link (the server takes a few seconds to start), then the app opens it.
 * `alive()` stops the attempt when the server already exited. Resolves true when the app got it.
 */
export async function openInDesktopApp({ bin, home, app, env = process.env, alive = () => true, runImpl = runCaptured, tries = 60, delayMs = 500 }) {
  // The pairing command needs no key; it only reads the server's state in the data directory.
  const { HYAI_API_KEY: _k, ANTHROPIC_AUTH_TOKEN: _a, ...pairEnv } = env;
  for (let i = 0; i < tries; i++) {
    if (!alive()) return false;
    const res = await runImpl(bin, ['pair', '--base-dir', home, '--label', 'hyai run t3'], pairEnv);
    const link = res.status === 0 ? appLinkFrom(res.stdout) : null;
    if (link) {
      if (!alive()) return false;
      const opened = await runImpl('open', ['-a', app, link], pairEnv);
      return opened.status === 0;
    }
    await sleep(delayMs);
  }
  return false;
}

// HostYourAI as a provider in the user's own T3 Code app (16 Nov 2026). Instead of a second T3
// server, `hyai run t3` can add two provider instances to the app's own settings
// (~/.t3/userdata/settings.json, which T3 watches and reloads live): "HostYourAI" on the Claude
// driver and "HostYourAI (Codex)" on the Codex driver, each with the environment and launch
// arguments `hyai run claude` / `hyai run codex` use, and the team's models as custom models.
// T3 only moves a key typed into its own Settings form into its secret store; a key in the file
// stays in the file (checked with t3 0.1.9), so hyai asks first and says so.
// When Pi is installed, a third instance "HostYourAI (Pi)" on T3's Pi driver runs Pi on hyai's
// agent directory for the router (adapters/pi.js); T3 lists its models from Pi itself.

/** The provider instance ids hyai owns in the app's settings. */
export const APP_INSTANCES = { claude: 'hostyourai', codex: 'hostyourai-codex', pi: 'hostyourai-pi' };
export const APP_NAMES = { claude: 'HostYourAI', codex: 'HostYourAI (Codex)', pi: 'HostYourAI (Pi)' };

/** The app's own settings file (the desktop app runs on ~/.t3 unless started otherwise). */
export function appSettingsFile(env = process.env) {
  return path.join(homeDir(env), '.t3', 'userdata', 'settings.json');
}

/** Whether hyai added its providers to the app before. */
export function appHasProviders(settings) {
  const inst = settings && settings.providerInstances;
  return Boolean(inst && Object.values(APP_INSTANCES).some((id) => inst[id]));
}

const SENSITIVE = /(KEY|TOKEN|SECRET|PASSWORD|AUTH|HEADERS)/i;
const AGENT_VARS = /^(ANTHROPIC|OPENAI|CLAUDE|CODEX)_/;

/**
 * What a launch changes in the environment, as T3 provider environment entries: every variable
 * the launch sets or changes, and an agent variable it leaves out (a shell ANTHROPIC_API_KEY that
 * would win over the router key) as an empty value. Keys and headers are marked sensitive.
 */
export function envEntries(launchEnv, baseEnv = {}, always = []) {
  const out = [];
  for (const [name, value] of Object.entries(launchEnv)) {
    // `always`: the router key's variable, which the app's own environment may not have.
    if (baseEnv[name] === value && !always.includes(name)) continue;
    out.push({ name, value: String(value), sensitive: SENSITIVE.test(name) });
  }
  for (const name of Object.keys(baseEnv)) {
    if (!(name in launchEnv) && AGENT_VARS.test(name)) out.push({ name, value: '', sensitive: false });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// The launch profile (launch-profile.js): defaults a person may set otherwise in the app.
const PROFILE_VARS = new Set(['CLAUDE_CODE_ATTRIBUTION_HEADER', 'CLAUDE_CODE_GATEWAY_HINT_HEADERS', 'CLAUDE_CODE_RETRY_WATCHDOG', 'CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS', 'MAX_MCP_OUTPUT_TOKENS', 'BASH_MAX_OUTPUT_LENGTH']);
// Names hyai writes for an agent: an old one the launch no longer sets is stale, not the person's.
const MANAGED_VARS = /^(ANTHROPIC_|OPENAI_|CLAUDE_|CODEX_|HYAI_|OTEL_|PI_)/;

/**
 * The environment of one of hyai's instances in the app, merged by name (review of 17 Dec 2026):
 * hyai's names follow the launch, a launch profile value the person set there stays, an entry of
 * their own (another name) stays, and a name of hyai's that the launch no longer sets goes.
 */
export function mergeEnvironment(existing, entries) {
  const before = new Map();
  for (const e of Array.isArray(existing) ? existing : []) {
    if (e && typeof e === 'object' && typeof e.name === 'string' && e.name) before.set(e.name, e);
  }
  const out = new Map();
  for (const e of entries) {
    const theirs = before.get(e.name);
    out.set(e.name, PROFILE_VARS.has(e.name) && theirs && typeof theirs.value === 'string' && theirs.value !== '' ? theirs : e);
  }
  for (const [name, e] of before) {
    if (out.has(name)) continue;
    if (PROFILE_VARS.has(name) || !MANAGED_VARS.test(name)) out.set(name, e);
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The app's settings with hyai's two provider instances set (everything else as it was):
 *   claudeEnv / codexEnv   provider environment entries (envEntries)
 *   codexArgs              Codex launch arguments, one string
 *   rows                   the team's models as { slug, name }
 *   builtIn                { claudeAgent: [...], codex: [...] } vendor models, hidden in hyai's instances
 *   piEnv                  provider environment entries for Pi, or null when Pi is not installed
 * A binary path the user set on their own Claude, Codex or Pi instance is used for hyai's too.
 */
export function mergeAppProviders(current, { claudeEnv = [], codexEnv = [], codexArgs = '', rows = [], builtIn = {}, piEnv = null }) {
  const out = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
  const instances = { ...(out.providerInstances && typeof out.providerInstances === 'object' ? out.providerInstances : {}) };
  const prefs = { ...(out.providerModelPreferences && typeof out.providerModelPreferences === 'object' ? out.providerModelPreferences : {}) };
  const own = (id) => (instances[id] && instances[id].config && typeof instances[id].config === 'object' ? instances[id].config : {});
  const binary = (id) => (typeof own(id).binaryPath === 'string' && own(id).binaryPath ? { binaryPath: own(id).binaryPath } : {});
  const plan = [
    { agent: 'claude', driver: INSTANCES.claude, environment: claudeEnv, config: { ...binary(INSTANCES.claude), customModels: rows } },
    { agent: 'codex', driver: INSTANCES.codex, environment: codexEnv, config: { ...binary(INSTANCES.codex), customModels: rows, ...(codexArgs ? { launchArgs: codexArgs } : {}) } },
  ];
  // Pi lists the router's models itself (models.json in its agent directory), named
  // "hostyourai/<id>", so it needs no custom models. T3's Pi driver is off unless enabled; once the
  // user switched hyai's Pi instance on or off in T3, that choice stays.
  if (piEnv) plan.push({ agent: 'pi', driver: 'pi', environment: piEnv, config: { ...binary('pi') }, enabled: true });
  for (const p of plan) {
    const id = APP_INSTANCES[p.agent];
    const existing = instances[id] && typeof instances[id] === 'object' ? instances[id] : {};
    instances[id] = { ...existing, driver: p.driver, displayName: APP_NAMES[p.agent], ...(p.enabled && typeof existing.enabled !== 'boolean' ? { enabled: true } : {}), environment: mergeEnvironment(existing.environment, p.environment), config: { ...(existing.config || {}), ...p.config } };
    const cur = prefs[id] && typeof prefs[id] === 'object' ? prefs[id] : {};
    const onTeam = new Set(rows.map((r) => r.slug));
    prefs[id] = { ...cur, hiddenModels: (builtIn[p.driver] || []).filter((m) => !onTeam.has(m)), modelOrder: Array.isArray(cur.modelOrder) ? cur.modelOrder : [] };
  }
  out.providerInstances = instances;
  out.providerModelPreferences = prefs;
  return out;
}

/** Writes a settings file the way T3 does: whole file at once, only for this user. */
export function writeSettingsAtomically(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.hyai-${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Opens the app (macOS `open -a`). Resolves true when it opened. */
export function openApp(app, { runImpl = runCaptured, env = process.env } = {}) {
  return runImpl('open', ['-a', app], env).then((r) => r.status === 0);
}
