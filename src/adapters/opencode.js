import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homeDir, ownDir } from '../paths.js';
import { pickerBudget } from '../budget.js';
import { AUTOPILOT_ID } from '../preferences.js';
import { autopilotLabel, routerOf } from '../models.js';
import { otlpEnv, seatHeaderEnv, seatHeaders, telemetryNotes } from '../telemetry.js';
import { opencodeExtras } from '../launch-profile.js';
import { launchFile, writeLaunchFile } from '../launch-files.js';
import { probeEnv } from '../probe-env.js';
import { GUARD } from './opencode-ask/index.js';

// Adapter for OpenCode (https://github.com/anomalyco/opencode, MIT).
//
// What this relies on, checked against OpenCode 1.18.31 and 2.0.20 and its documentation:
//   - a custom provider is declared under `provider.<id>` with
//     `npm: "@ai-sdk/openai-compatible"`, `options.baseURL` and a `models` map
//   - `{env:NAME}` in a config value is replaced by that environment variable
//   - OPENCODE_CONFIG names an extra config file that is merged AFTER the
//     user's global config and BEFORE the project's own opencode.json, so a
//     project keeps the last word
//   - `model` and `small_model` take the form `<provider>/<model id>`
//
// The router key is never written into the config. The config only holds the
// reference {env:HYAI_API_KEY}; the key itself travels in the child's environment.

export const PROVIDER_ID = 'hostyourai';
export const KEY_ENV = 'HYAI_API_KEY';

/**
 * OpenCode contacts its own hosts for an update check, its model catalogue and
 * language server downloads. Measured on 20 Sep 2026: next to the router it
 * reached one third party address. hyai turns that off, so a session only
 * talks to the router. A value the user set in the shell wins.
 */
export const QUIET_BY_DEFAULT = {
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  OPENCODE_DISABLE_MODELS_FETCH: '1',
  OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
};

const BIN_NAME = process.platform === 'win32' ? 'opencode.cmd' : 'opencode';

// OpenCode sends limit.output as max_tokens. The router reports the highest
// max_tokens a warm source accepts (max_output_tokens, measured); without it
// the budget stays at 32K. A quarter of the served context bounds it, because
// OpenCode compacts the conversation at context minus output. A thinking model
// needs the room: Kimi K3 thinks about 5,000 tokens before it writes a file.
const OUTPUT_DEFAULT = 32768;

export const id = 'opencode';
export const displayName = 'OpenCode';

/** Takes the team's MCP servers (mcp-servers.js) for one session: `mcp` in hyai's own config file. */
export const mcpGateway = true;

/** The version hyai code was last tested against end to end on the real router. */
export const testedVersion = '1.18.31';

// --allow-scripts: from npm 12 a package's install script only runs when allowed, and without
// its own OpenCode does not start (measured on npm 12.2.3, 29 Nov 2026). An npm from
// before the flag ignores it: npm 10 silently, 11.0 to 11.15 with a warning.
// The installer comes first: it needs no Node or npm and gives hyai its own OpenCode.
export const installHint = [
  'OpenCode is not installed. Install it with one of:',
  '  curl -fsSL https://hostyourai.com/cli/install.sh | sh     (hyai\'s own OpenCode, no npm needed)',
  `  npm install -g --allow-scripts=opencode-ai opencode-ai@${testedVersion}`,
  '  curl -fsSL https://opencode.ai/install | bash',
  'Then run the command again. To use a binary in another place, set HYAI_AGENT_BIN to its path.',
].join('\n');

/**
 * hyai's own OpenCode: the official release program that the one-line installer puts in place
 * when no OpenCode on the machine starts. Not on PATH; only hyai uses it.
 */
export function bundledBinary(env = process.env) {
  return path.join(ownDir(env), 'opencode', BIN_NAME);
}

/**
 * Path of the agent binary, or null. HYAI_AGENT_BIN wins, then PATH, then OpenCode's own
 * installer folder, then hyai's own OpenCode: one the user has always comes first.
 */
export function findBinary(env = process.env) {
  if (env.HYAI_AGENT_BIN) return isExecutable(env.HYAI_AGENT_BIN) ? env.HYAI_AGENT_BIN : null;
  const candidates = (env.PATH || '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, BIN_NAME));
  candidates.push(path.join(homeDir(env), '.opencode', 'bin', BIN_NAME), bundledBinary(env));
  return candidates.find(isExecutable) || null;
}

/** Version string of the binary, or null when it does not answer. */
export function version(bin) {
  const res = spawnSync(bin, ['--version'], { env: probeEnv(), encoding: 'utf8', timeout: 20000 });
  if (res.status !== 0 || !res.stdout) return null;
  // The first x.y.z anywhere in the output: a channel name or a banner around it must not hide
  // the version (without it OpenCode 2 would start without its own server).
  const m = res.stdout.match(/(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

export function modelArg(args = []) {
  let model;
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    if (args[i] === '-m' || args[i] === '--model') model = args[++i];
    else if (args[i].startsWith('--model=')) model = args[i].slice('--model='.length);
  }
  return model?.startsWith(PROVIDER_ID + '/') ? model.slice(PROVIDER_ID.length + 1) : model;
}

/** The agent's name for a router model id. */
export function modelRef(modelId) {
  return `${PROVIDER_ID}/${modelId}`;
}

/**
 * Builds the OpenCode config object.
 *   baseUrl     router base URL
 *   models      rows that are usable right now (already filtered)
 *   autopilot   the hyai/auto row, or null
 *   model       chosen main model id
 *   smallModel  chosen small model id
 */
export function buildConfig({ baseUrl, models, autopilot = null, kind = null, model, smallModel, telemetry = null, mcp = null, keyEnv = KEY_ENV }) {
  const entries = {};
  // On a team router every model takes an image: for a model that cannot see, the router has
  // it described by a vision model the team may use. Without the flag OpenCode strips the
  // image before it ever reaches the router (seen 15 Nov 2026).
  const routerSeesFor = kind === 'own';
  for (const row of models) entries[row.id] = modelEntry(row, routerSeesFor);
  if (autopilot) {
    // OpenCode strips an image from the request unless the model says it can
    // see one. Autopilot can: a request with an image only lands on a model
    // that sees images (RequestModality on the router).
    entries[AUTOPILOT_ID] = {
      name: routerOf([autopilot]) ? autopilotLabel(autopilot) : `${autopilotLabel(autopilot)} (the router picks the model per request)`,
      tool_call: true,
      attachment: true,
      modalities: { input: ['text', 'image'], output: ['text'] },
    };
    // The window a request to Autopilot can get, as the router states it on the row.
    // Without it OpenCode sized the session by a default and compacted early or late.
    const limit = modelEntry(autopilot).limit;
    if (limit) entries[AUTOPILOT_ID].limit = limit;
  }

  const config = {
    $schema: 'https://opencode.ai/config.json',
    model: modelRef(model),
    small_model: modelRef(smallModel),
    // Only this provider is loaded, so a session cannot quietly run on a model
    // outside the router. A project's own opencode.json can widen this, except on a seat (seatPin).
    enabled_providers: [PROVIDER_ID],
    // Shared sessions are uploaded to a third party. Off unless the project turns it on.
    share: 'disabled',
    // What the agent did, to the router it talks to: OpenCode's OTel SDK reads
    // the standard OTEL_* variables that prepareLaunch sets (telemetry.js).
    ...(telemetry && telemetry.on ? { experimental: { openTelemetry: true } } : {}),
    provider: {
      [PROVIDER_ID]: {
        npm: '@ai-sdk/openai-compatible',
        // The picker groups models under this name: the router a key follows, else whose router it is.
        // On a route the one model already carries the router's name, and OpenCode shows
        // "<model> <provider>" under the prompt: "Acme Router", not "Acme Acme".
        name: routerOf([autopilot]) ? 'Router' : autopilot && autopilot.router && autopilot.router.name ? autopilot.router.name : kind === 'own' ? 'Your router' : kind === 'endpoint' ? 'Your endpoint' : 'HostYourAI',
        options: {
          baseURL: baseUrl,
          // `keyEnv`: an own endpoint's key has a variable of its own (code.js, launchEndpoint).
          apiKey: `{env:${keyEnv}}`,
          // A launch on a Blast seat names its coding session on every model request (blast.js).
          // By reference, like the key: this file is one per user, the name is one per launch.
          // With it this install's id (seatHeaders, telemetry.js), by reference too.
          ...(seatHeaders(telemetry).length > 0 ? { headers: Object.fromEntries(seatHeaders(telemetry).map(([name]) => [name, `{env:${seatHeaderEnv(name)}}`])) } : {}),
        },
        models: entries,
      },
    },
  };
  // The team's MCP servers: one remote server, its key read from the environment
  // like the provider's, so the file holds no key (checked on OpenCode 1.18.31: `opencode mcp
  // list` with this file connects to it).
  if (mcp && mcp.url) config.mcp = { hyai: { type: 'remote', url: mcp.url, enabled: true, headers: { Authorization: `Bearer {env:${keyEnv}}` } } };
  return config;
}

/** The session's name for the child's environment, which the config above refers to; empty without one. */
export function sessionEnv(telemetry) {
  return Object.fromEntries(seatHeaders(telemetry).map(([name, value]) => [seatHeaderEnv(name), String(value)]));
}

/** OpenCode's names for a thinking level, lowest first; the router's values use the same words. */
const THINKING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The variants of a model that thinks, or null for a model the router names no
 * thinking level for: bare models get nothing of ours. A variant is what OpenCode's variant
 * switch (and `--variant`) picks from; `reasoningEffort` is the option its OpenAI-compatible
 * client sends as `reasoning_effort`. Without an entry OpenCode sent no level at all, whatever
 * the person picked (measured on a seat, 1 Jan 2027). A level the source refuses is switched
 * off, so OpenCode's own low, medium and high never offer one that ends the turn with a 400.
 */
export function variantsFor(row) {
  if (!row || !Array.isArray(row.reasoning_effort_values)) return null;
  const takes = new Set(row.reasoning_effort_values.map((v) => String(v).toLowerCase()));
  if (!THINKING_LEVELS.some((level) => level !== 'none' && takes.has(level))) return null;
  return Object.fromEntries(THINKING_LEVELS.map((level) => [level, takes.has(level) ? { reasoningEffort: level } : { disabled: true }]));
}

function modelEntry(row, routerSeesFor = false) {
  const entry = { name: pickerName(row), tool_call: true };
  const variants = variantsFor(row);
  if (variants) {
    entry.reasoning = true;
    entry.variants = variants;
  }
  if (routerSeesFor || seesImages(row)) {
    entry.attachment = true;
    entry.modalities = { input: ['text', 'image'], output: ['text'] };
  }
  const context = positiveInt(row.served_context_length) || positiveInt(row.context_length);
  if (context) {
    const ceiling = positiveInt(row.max_output_tokens) || OUTPUT_DEFAULT;
    entry.limit = { context, output: Math.max(1024, Math.min(ceiling, Math.floor(context / 4))) };
  }
  return entry;
}

/** The name in the model picker, with the measured writing speed when known. */
function pickerName(row) {
  const name = row.display_name || row.id;
  const speed = positiveInt(row.output_tokens_per_second);
  return speed ? `${name} · ${speed} tok/s` : name;
}

/** Only an affirmative catalog modality ("text+image->text") counts. */
function seesImages(row) {
  if (row.supports_images === true) return true;
  if (typeof row.modality !== 'string') return false;
  const [input] = row.modality.split('->');
  return /image/i.test(input || '');
}

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Writes the config into the per-user cache and returns how to start the agent.
 * Nothing is written into the current project.
 */
/**
 * What a seat session pins above everything a project may say (18 Dec 2026): OpenCode reads
 * OPENCODE_CONFIG after the global config but before the project's opencode.json and .opencode/,
 * and OPENCODE_CONFIG_CONTENT after all of them (checked on OpenCode 1.18.31 with `opencode
 * debug config`). So the provider list, the models and the provider's address and key come from
 * blast on a seat; everything else of the project (instructions, agents, MCP, permissions) stays.
 * The person's own inline config is kept under it.
 */
export function seatPin(config, current = undefined) {
  const own = inlineConfig(current);
  const provider = config.provider[PROVIDER_ID];
  const ownProviders = own.provider && typeof own.provider === 'object' ? own.provider : {};
  const ownOurs = ownProviders[PROVIDER_ID] && typeof ownProviders[PROVIDER_ID] === 'object' ? ownProviders[PROVIDER_ID] : {};
  return JSON.stringify({
    ...own,
    enabled_providers: [PROVIDER_ID],
    model: config.model,
    small_model: config.small_model,
    provider: {
      ...ownProviders,
      [PROVIDER_ID]: { ...ownOurs, npm: provider.npm, options: { ...(ownOurs.options || {}), baseURL: provider.options.baseURL, apiKey: provider.options.apiKey } },
    },
  });
}

/**
 * `opencode acp`: the app on the other side decides about commands and file changes, so OpenCode
 * asks (opencode-ask/index.js, with why). The guard denies every tool until that plugin takes it
 * away. It goes last, after the person's own inline rules, where nothing in a project reaches it.
 */
function askFirst(inline) {
  const { [GUARD]: _theirs, ...own } = typeof inline.permission === 'string' ? { '*': inline.permission } : inline.permission || {};
  return { ...inline, permission: { ...own, [GUARD]: 'deny' } };
}

/** The inline config of the person's own, or {}. */
function inlineConfig(text) {
  try {
    const parsed = text ? JSON.parse(text) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {}; // not JSON: OpenCode would not read it either
  }
}

export function prepareLaunch({ bin, config, key, args = [], env = process.env, cacheDir, versionOf = version, telemetry = null, toolBudget = false, keyEnv = KEY_ENV, strict = false, budgets }) {
  if (budgets) {
    for (const [id, row] of Object.entries(config.provider[PROVIDER_ID].models)) row.name += pickerBudget(budgets, id);
  }
  const dir = path.join(cacheDir, 'opencode');
  // A file of this launch's own (launch-files.js): another launch never rewrites it before OpenCode reads it.
  const file = launchFile(dir, 'opencode.json');
  const agentVersion = versionOf(bin);
  // The quick wins of OpenCode 2 (launch-profile.js): the tool output budget, and on a seat the
  // compaction in the foreground. Nothing the person set in their global config is overridden.
  const extras = opencodeExtras({ version: agentVersion, seat: Boolean(telemetry && telemetry.session), toolBudget, env });
  const acp = args[0] === 'acp';
  const ask = acp ? { plugin: [pathToFileURL(settledCopy(ASK_DIR, dir, 'ask')).href] } : {};
  writeLaunchFile(file, `${JSON.stringify({ ...config, ...extras.config, ...ask }, null, 2)}\n`);

  // The HostYourAI look (logo and theme), unless the user points OpenCode at a tui config of their own.
  const tui = env.OPENCODE_TUI_CONFIG ? null : launchFile(dir, 'tui.json');
  if (tui) {
    // OpenCode (1.19.6) silently skips a TUI plugin on a path under node_modules, which is where an
    // installed hyai lives: hand it a copy next to the config. Timestamps kept, so OpenCode sees the
    // same plugin on every start.
    const brand = copyOf(BRAND_DIR, dir, 'brand');
    writeLaunchFile(tui, `${JSON.stringify(tuiConfig(env, brand), null, 2)}\n`);
  }

  const notes = [];
  if (env.OPENCODE_CONFIG && env.OPENCODE_CONFIG !== file) {
    notes.push(`OPENCODE_CONFIG was set to ${env.OPENCODE_CONFIG}. For this session it points at the hyai config instead.`);
  }
  for (const note of telemetryNotes(telemetry)) notes.push(note);
  notes.push(...extras.notes);
  // `strict`: a seat session, where the project's config cannot widen the provider or the models.
  let inline = strict ? seatPin(config, env.OPENCODE_CONFIG_CONTENT) : env.OPENCODE_CONFIG_CONTENT;
  if (acp) inline = JSON.stringify(askFirst(inlineConfig(inline)));
  const pinned = strict || acp ? { OPENCODE_CONFIG_CONTENT: inline } : {};
  return {
    command: bin,
    args: withOwnServer(args, agentVersion),
    env: { ...QUIET_BY_DEFAULT, ...env, [keyEnv]: key, OPENCODE_CONFIG: file, ...pinned, ...(tui ? { OPENCODE_TUI_CONFIG: tui } : {}), ...otlpEnv(telemetry, { key, agent: id }), ...sessionEnv(telemetry) },
    configFile: file,
    notes,
  };
}

const BRAND_DIR = fileURLToPath(new URL('./opencode-brand', import.meta.url));
const ASK_DIR = fileURLToPath(new URL('./opencode-ask', import.meta.url));

/** A copy of one of our plugin folders in blast's cache, for an OpenCode that reads none under node_modules. */
function copyOf(source, dir, name) {
  const copy = path.join(dir, name);
  fs.cpSync(source, copy, { recursive: true, preserveTimestamps: true });
  return copy;
}

/**
 * A copy that is never written again, in a folder named after what is in it: an app starts several
 * sessions at once, and one that read a half-written plugin would keep the guard and run no tool.
 */
function settledCopy(source, dir, name) {
  const hash = createHash('sha256');
  for (const file of fs.readdirSync(source).sort()) hash.update(`${file}\0`).update(fs.readFileSync(path.join(source, file)));
  const copy = path.join(dir, `${name}-${hash.digest('hex').slice(0, 12)}`);
  if (fs.existsSync(copy)) return copy;
  const making = path.join(dir, `.${name}-${process.pid}-${randomBytes(4).toString('hex')}`);
  fs.cpSync(source, making, { recursive: true });
  try {
    fs.renameSync(making, copy);
  } catch (error) {
    // Another start was first: its copy is the same.
    fs.rmSync(making, { recursive: true, force: true });
    if (!fs.existsSync(copy)) throw error;
  }
  return copy;
}

/**
 * OpenCode's TUI settings for a hyai session: our logo (a TUI plugin, the copy of opencode-brand/ in `brand`) and our theme.
 * OpenCode merges this file after the user's global tui.json and a theme set there beats the one a
 * user picks with /themes, so the theme is only set when the user's global tui.json sets none.
 */
function tuiConfig(env, brand) {
  const base = path.join(env.XDG_CONFIG_HOME || path.join(homeDir(env), '.config'), 'opencode');
  // shortcut: a "theme" key anywhere in the file counts, comments included; parse JSONC if that misfires.
  const own = ['tui.json', 'tui.jsonc'].some((name) => {
    try { return /"theme"\s*:/.test(fs.readFileSync(path.join(base, name), 'utf8')); } catch { return false; }
  });
  return {
    $schema: 'https://opencode.ai/tui.json',
    ...(own ? {} : { theme: 'hostyourai' }),
    plugin: [pathToFileURL(brand).href],
  };
}

/**
 * OpenCode 2 runs every window on one shared background service that read its
 * config when it started. A service already running from an earlier plain
 * `opencode` never sees OPENCODE_CONFIG, so the router's models were missing
 * from the picker (seen 8 Oct 2026, OpenCode 2.0.25). `--standalone` gives
 * this session its own server, started with our environment. OpenCode 1 does
 * not know the flag. A user who names a server or standalone keeps the choice.
 */
// OpenCode 2 subcommands that take --standalone (checked against 2.0.25); the others (serve,
// service, upgrade, plugin, debug, acp, pair...) reject an unknown flag.
const STANDALONE_COMMANDS = new Set(['run', 'models', 'stats', 'mini', 'session', 'auth', 'mcp', 'reload', 'api']);

export function withOwnServer(args, agentVersion) {
  const major = parseInt(String(agentVersion || '').replace(/^v/, ''), 10);
  if (!(major >= 2)) return [...args];
  if (args.some((a) => a === '--standalone' || a === '--server' || a.startsWith('--server='))) return [...args];
  const first = args.find((a) => !a.startsWith('-'));
  const isDirectory = first !== undefined && (first.includes('/') || first === '.' || first === '..');
  if (first !== undefined && !isDirectory && !STANDALONE_COMMANDS.has(first)) return [...args];
  const end = args.indexOf('--');
  return end === -1 ? [...args, '--standalone'] : [...args.slice(0, end), '--standalone', ...args.slice(end)];
}

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
