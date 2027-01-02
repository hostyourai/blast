import crypto from 'node:crypto';
import fs from 'node:fs';
import { UserError } from '../errors.js';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { dataDir, executable, homeDir } from '../paths.js';
import { AUTOPILOT_ID } from '../preferences.js';
import { autopilotLabel, routerOf } from '../models.js';
import { correlationMap } from '../telemetry.js';
import { VERSION } from '../version.js';
import { probeEnv } from '../probe-env.js';

// Adapter for Pi (https://pi.dev, @earendil-works/pi-coding-agent, MIT), a minimal terminal coding
// agent. T3 Code drives it too, through its own Pi driver (`pi --mode rpc`).
//
// What this relies on, checked against pi 1.1.0 (16 Nov 2026, a real request on a team router) and
// pi 1.7.0 (29 Nov 2026, a real request on a local stand-in for the router), and Pi's own
// documentation (docs/models.md, models-configuration.md, cli.md, custom-provider.md,
// configuration.md, environment-variables.md):
//   - `pi -e <file>` loads an extension for this process only, next to the user's own extensions,
//     and `pi.registerProvider(name, config)` in it adds a provider before the start model is picked
//   - a provider with `api: "openai-completions"`, `baseUrl` (the /v1 address) and a `models` list
//     speaks to any OpenAI-compatible endpoint; the same fields work in `<agent dir>/models.json`
//   - `apiKey: "$NAME"` reads that environment variable at request time (from Pi 0.77)
//   - `headers` on a provider are sent on every request
//   - `--provider <name> --model <id>` picks the start model for this run without saving it
//   - a model's `thinkingLevelMap` maps Pi's levels to the values the source takes; null marks a
//     level the model does not take. Pi sends the mapped value as `reasoning_effort`
//   - `off` is a key of that map too: with a string there, Pi sends it as the effort at off (read
//     in Pi 1.12.0's docs/models.md and measured on a seat, 1 Jan 2027); left out, off sends none
//   - PI_CODING_AGENT_DIR replaces Pi's agent directory (~/.pi/agent): settings, models.json,
//     auth.json, mcp.json, extensions and the sessions folder
//
// `hyai run pi` starts Pi on the user's own agent directory (since 29 Nov 2026): their
// settings, extensions, MCP servers, logins and sessions, exactly as a plain `pi` has them. The
// router comes on top as one provider, registered by an extension file hyai writes in its own
// cache per launch and names with `-e`. Nothing is written into ~/.pi/agent. The router key is in
// no file: the extension reads it from Pi's environment. Pi inside T3 Code still runs on an agent
// directory of hyai's own (`writeAgentDir`): T3 starts Pi itself and takes no arguments for it.

export const id = 'pi';
export const displayName = 'Pi';

/** The version hyai code was last tested against end to end on the real router. */
export const testedVersion = '1.1.0';

export const PROVIDER_ID = 'hostyourai';
export const KEY_ENV = 'HYAI_API_KEY';

/**
 * Pi asks pi.dev for a newer version and a newer model catalogue at startup. On hyai's own agent
 * directory (Pi inside T3 Code) that is off, so a session only talks to the router; a value the
 * user set in the shell wins. `hyai run pi` is the user's own Pi and leaves both alone.
 */
export const QUIET_BY_DEFAULT = {
  PI_OFFLINE: '1',
  PI_SKIP_VERSION_CHECK: '1',
};

export const installHint = [
  'Pi is not installed. Install it with one of:',
  '  npm install -g --ignore-scripts @earendil-works/pi-coding-agent',
  '  curl -fsSL https://pi.dev/install.sh | sh',
  'Then run the command again. To use a binary in another place, set HYAI_AGENT_BIN to its path.',
].join('\n');

// The output budget the same way as for OpenCode: the router's measured max_output_tokens, else
// 32K, never more than a quarter of the context (Pi compacts at context minus output).
const OUTPUT_DEFAULT = 32768;
const CONTEXT_DEFAULT = 131072;

/** Pi's thinking levels, lowest first (pi-ai ThinkingLevel). */
export const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const BIN_NAME = process.platform === 'win32' ? 'pi.cmd' : 'pi';

/** Path of the agent binary, or null. HYAI_AGENT_BIN wins, then PATH, then the installer's own folder. */
export function findBinary(env = process.env) {
  if (env.HYAI_AGENT_BIN) return executable(env.HYAI_AGENT_BIN) ? env.HYAI_AGENT_BIN : null;
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(homeDir(env), '.pi', 'agent', 'bin'));
  for (const dir of dirs) {
    const candidate = path.join(dir, BIN_NAME);
    if (executable(candidate)) return candidate;
  }
  return null;
}

/** Version string of the binary, or null when it does not answer. */
export function version(bin) {
  const res = spawnSync(bin, ['--version'], { env: probeEnv(), encoding: 'utf8', timeout: 20000 });
  if (res.status !== 0) return null;
  const m = `${res.stdout || ''}\n${res.stderr || ''}`.match(/(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

/** Pi's name for a router model ("provider/id"), the way T3 Code names Pi's models too. */
export function modelRef(modelId) {
  return `${PROVIDER_ID}/${modelId}`;
}

/**
 * The agent directory hyai gives Pi for one router: `<data dir>/pi/<router host and path>`.
 * One per router, so a key never meets another router's address in a shared models.json.
 * `name` is the agent's own folder under the data dir (omp keeps its seat directory beside Pi's).
 */
export function agentDir(baseUrl, env = process.env, name = 'pi') {
  let slug = 'router';
  try {
    const url = new URL(baseUrl);
    slug = `${url.host}${url.pathname}`.replace(/\/+$/, '').replace(/[^A-Za-z0-9.-]+/g, '_') || slug;
  } catch {
    // keep the plain name
  }
  return path.join(dataDir(env), name, slug);
}

function positiveInt(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

/** Only an affirmative catalog modality ("text+image->text") counts. */
function seesImages(row) {
  if (row.supports_images === true) return true;
  if (typeof row.modality !== 'string') return false;
  const [input] = row.modality.split('->');
  return /image/i.test(input || '');
}

/**
 * Pi's thinking levels for a router row, or null when the router names no efforts for it: then
 * the model is listed without reasoning and Pi sends no effort at all (bare models get what the
 * user sends, nothing of ours). A level the source does not take is null, so Pi never offers it.
 *
 * `off`: Pi sends no effort at off, and a source that thinks when no level is named
 * then thinks on (a Blast seat, 1 Jan 2027: 1,100 to 2,000 thinking tokens a turn at
 * `--thinking off`). A source that takes `none` gets that word at off, so the person's off is
 * off. Where the router does not list `none`, off sends nothing, as before.
 */
export function thinkingLevelMap(row) {
  if (!row || !Array.isArray(row.reasoning_effort_values) || row.reasoning_effort_values.length === 0) return null;
  const accepted = new Set(row.reasoning_effort_values.map((v) => String(v).toLowerCase()));
  const map = {};
  for (const level of THINKING_LEVELS) map[level] = accepted.has(level) ? level : null;
  if (!Object.values(map).some(Boolean)) return null;
  return accepted.has('none') ? { off: 'none', ...map } : map;
}

function modelEntry(row, routerSeesFor) {
  const context = positiveInt(row.served_context_length) || positiveInt(row.context_length) || CONTEXT_DEFAULT;
  const ceiling = positiveInt(row.max_output_tokens) || OUTPUT_DEFAULT;
  const levels = thinkingLevelMap(row);
  const speed = positiveInt(row.output_tokens_per_second);
  const name = row.display_name || row.id;
  return {
    id: row.id,
    name: speed ? `${name} · ${speed} tok/s` : name,
    reasoning: Boolean(levels),
    ...(levels ? { thinkingLevelMap: levels } : {}),
    input: routerSeesFor || seesImages(row) ? ['text', 'image'] : ['text'],
    contextWindow: context,
    maxTokens: Math.max(1024, Math.min(ceiling, Math.floor(context / 4))),
    // Prices are the router's business: the router bills in euros, Pi would show them as dollars.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

/**
 * Builds Pi's models.json and the start model.
 *   baseUrl     router base URL (with /v1)
 *   models      rows that are usable right now (already filtered)
 *   autopilot   the hyai/auto row, or null
 *   model       chosen main model id
 */
export function buildConfig({ baseUrl, models = [], autopilot = null, kind = null, model }) {
  // On a team router every model takes an image (the router has it described for a model that
  // cannot see); Autopilot routes an image to a model that sees (RequestModality).
  const routerSeesFor = kind === 'own';
  const entries = models.filter((r) => r && r.id && r.id !== AUTOPILOT_ID).map((r) => modelEntry(r, routerSeesFor));
  if (autopilot) {
    const label = autopilotLabel(autopilot);
    entries.push({
      ...modelEntry({ ...autopilot, display_name: routerOf([autopilot]) ? label : `${label} (the router picks the model per request)` }, true),
      reasoning: false,
    });
    delete entries[entries.length - 1].thinkingLevelMap;
  }
  return {
    models: {
      providers: {
        [PROVIDER_ID]: {
          baseUrl,
          api: 'openai-completions',
          apiKey: `$${KEY_ENV}`,
          models: entries,
        },
      },
    },
    model: model || (entries[0] && entries[0].id) || null,
  };
}

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/**
 * Pi's settings.json in hyai's agent directory: the start model is the router's main model unless
 * the user picked another of the router's models there (Ctrl+S in /model); everything else the
 * user changed stays. Pi's install telemetry and provider attribution headers stay off.
 */
export function mergePiSettings(current, { model, modelIds = [] }) {
  const out = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
  const ownPick = out.defaultProvider === PROVIDER_ID && modelIds.includes(out.defaultModel);
  if (model && !ownPick) {
    out.defaultProvider = PROVIDER_ID;
    out.defaultModel = model;
  } else if (!model && out.defaultProvider === PROVIDER_ID && !ownPick) {
    // No start model to give, and the stored one of ours is no longer on the list: Pi picks.
    delete out.defaultProvider;
    delete out.defaultModel;
  }
  if (typeof out.enableInstallTelemetry !== 'boolean') out.enableInstallTelemetry = false;
  return out;
}

/**
 * Writes models.json and settings.json into hyai's agent directory for this router and returns
 * the directory. Files only this user can read; the key is not in them.
 */
export function writeAgentDir({ baseUrl, config, env = process.env, dir = null }) {
  const target = dir || agentDir(baseUrl, env);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(target, 'models.json'), `${JSON.stringify(config.models, null, 2)}\n`, { mode: 0o600 });
  const settingsFile = path.join(target, 'settings.json');
  const modelIds = config.models.providers[PROVIDER_ID].models.map((m) => m.id);
  const merged = mergePiSettings(readJson(settingsFile), { model: config.model, modelIds });
  fs.writeFileSync(settingsFile, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  return target;
}

/** The environment of Pi on hyai's own agent directory (Pi inside T3 Code): the directory and the key, quiet unless the user says otherwise. */
export function launchEnv({ dir, key, env = process.env }) {
  return { ...QUIET_BY_DEFAULT, ...env, [KEY_ENV]: key, PI_CODING_AGENT_DIR: dir };
}

/**
 * The extension that adds the router to the user's own Pi for one session: one registerProvider
 * call with the provider `buildConfig` made and the launch headers. The key is not in it: it is
 * read from Pi's environment as a literal, which every Pi takes (0.73 sends "$HYAI_API_KEY" as
 * it is, 1.7 sends a bare name as it is).
 */
export function extensionSource(provider, headers = {}, keyEnv = KEY_ENV, seat = null, budgetFile = null) {
  const { apiKey: _reference, ...rest } = provider;
  const config = { ...rest, ...(Object.keys(headers).length > 0 ? { headers } : {}) };
  return [
    '// Written by hyai for one `hyai run pi` session and removed when it ends: do not edit.',
    `const provider = ${JSON.stringify(config, null, 2)};`,
    '',
    ...(budgetFile ? [`import { readFileSync, utimesSync } from 'node:fs';`, piBudget.toString()] : []),
    'export default function (pi) {',
    `  pi.registerProvider(${JSON.stringify(PROVIDER_ID)}, { ...provider, apiKey: process.env.${keyEnv} });`,
    ...(seat ? seatGuard(seat) : []),
    ...(budgetFile ? [`  piBudget(pi, readFileSync, utimesSync, ${JSON.stringify(budgetFile)}, ${JSON.stringify(PROVIDER_ID)});`] : []),
    '}',
    '',
  ].join('\n');
}

/**
 * On a Blast seat (second read of 18 Dec 2026): Pi stays on the seat's model. `--continue`
 * restores the earlier session's model, which can be another provider's, and /model offers the
 * person's own providers: a start or a pick off the seat moves back to the seat's model, and a
 * request that would still go elsewhere is stopped before it is sent.
 */
function seatGuard({ models, start }) {
  const ids = models.map((m) => String(m).toLowerCase());
  const line = `That model is not your Blast seat: this session stays on ${start}. Another provider or model, pay as you go: blast run pi --pay-as-you-go`;
  return [
    `  const seat = ${JSON.stringify(ids)};`,
    `  const line = ${JSON.stringify(line)};`,
    `  const onSeat = (m) => Boolean(m) && m.provider === ${JSON.stringify(PROVIDER_ID)} && seat.includes(String(m.id).toLowerCase());`,
    '  const back = async (ctx) => {',
    `    const target = ctx.modelRegistry && ctx.modelRegistry.find(${JSON.stringify(PROVIDER_ID)}, ${JSON.stringify(start)});`,
    '    if (target) await pi.setModel(target);',
    "    if (ctx.ui) ctx.ui.notify(line, 'warning');",
    '  };',
    '  pi.on(\'session_start\', async (_event, ctx) => { if (!onSeat(ctx.model)) await back(ctx); });',
    '  pi.on(\'model_select\', async (event, ctx) => { if (!onSeat(event.model)) await back(ctx); });',
    '  pi.on(\'before_provider_request\', (_event, ctx) => {',
    '    if (onSeat(ctx.model)) return undefined;',
    '    ctx.abort();',
    '    throw new Error(line);',
    '  });',
  ];
}

// Included in the one-session extension. Never wait for a router in a Pi event.
function piBudget(pi, read, touch, file, providerId) {
  if (typeof pi.on !== 'function') return;
  let timer;
  function show(model, ctx) {
    clearInterval(timer);
    if (!ctx.hasUI) return;
    const update = () => {
      let line;
      try {
        const { until, lines } = JSON.parse(read(file, 'utf8'));
        if (Date.now() < until && model?.provider === providerId) line = new Map(lines).get(model.id);
      } catch { /* clear a missing snapshot */ }
      ctx.ui.setStatus('hyai-budget', line);
    };
    update();
    if (model?.provider !== providerId) return;
    const now = new Date();
    try { touch(file + '.seen', now, now); } catch { /* session ended */ }
    timer = setInterval(update, 1000);
    timer.unref();
  }
  pi.on('session_start', (_, ctx) => show(ctx.model, ctx));
  pi.on('model_select', (event, ctx) => show(event.model, ctx));
  pi.on('turn_end', (_, ctx) => show(ctx.model, ctx));
  pi.on('session_shutdown', () => clearInterval(timer));
}

// Pi's own commands (cli.md): they manage packages, logins and MCP servers and start no session.
const PI_COMMANDS = new Set(['install', 'remove', 'uninstall', 'update', 'list', 'config', 'auth', 'mcp']);
// The user picks the model, or the session carries its own.
const OWN_MODEL = ['--model', '--models', '--provider'];
const OWN_SESSION = ['-c', '--continue', '-r', '--resume', '--session', '--fork'];
const NO_SESSION = ['--list-models', '--export', '--help', '-h', '--version', '-v'];

/** The arguments before `--`: after it everything is the prompt. */
export function flagsOf(args) {
  const end = args.indexOf('--');
  return end === -1 ? args : args.slice(0, end);
}

export function hasFlag(args, names) {
  return flagsOf(args).some((a) => names.some((n) => a === n || a.startsWith(`${n}=`)));
}

/**
 * Pi's arguments for a session on the router: the extension, and the router's main model as the
 * start model for this run. The model is left out when the user names one, when an earlier
 * session is opened (it carries its own model) and when no session starts. One of Pi's own
 * commands runs exactly as typed.
 */
export function sessionArgs(args, { extension, model }) {
  if (PI_COMMANDS.has(args[0])) return [...args];
  const ours = model && !hasFlag(args, [...OWN_MODEL, ...OWN_SESSION, ...NO_SESSION]);
  // Pi has no --model=<id> form (1.7.0, dist/cli/args.js: it would be an unknown flag), so an id
  // that looks like a flag is never put after --model, where another Pi version could read it as one.
  if (ours && String(model).startsWith('-')) {
    throw new UserError(`The router's model "${model}" starts with a dash, which Pi could read as an option, so hyai does not start Pi on it. Name another model: hyai run pi --model <id>, or hyai config set model <id>.`);
  }
  const start = ours ? ['--provider', PROVIDER_ID, '--model', model] : [];
  return ['-e', extension, ...start, ...args];
}

/**
 * Writes this launch's extension into hyai's cache: a new file of its own (the agent runs it as
 * code), in a directory only this user may write, and never through a link. `agent` names the
 * agent in the refusal line (omp loads the same kind of file).
 */
export function writeExtension(dir, text, agent = 'Pi') {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(dir).isSymbolicLink()) {
    throw new UserError(`${dir} is a link to another place, so hyai does not write ${agent}'s extension there. Remove it and run the command again.`);
  }
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, `hyai-router-${process.pid}-${crypto.randomBytes(6).toString('hex')}.js`);
  fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  return file;
}

/** How to start Pi on the user's own agent directory, with this launch's extension. */
export function prepareLaunch({ bin, config, key, args = [], env = process.env, cacheDir, telemetry = null, keyEnv = KEY_ENV, strict = false, budgetFile = null }) {
  const provider = config.models.providers[PROVIDER_ID];
  // Pi 0.73 names only the OpenAI SDK; a fixed `pi/` name lets the router tell every Pi version (no version spawn).
  const headers = { 'User-Agent': `pi/unknown (hyai-code/${VERSION})`, ...correlationMap(telemetry) };
  // `strict`: a seat session, where Pi stays on the seat's models (seatGuard).
  const seat = strict && config.model ? { models: provider.models.map((m) => m.id), start: config.model } : null;
  // `keyEnv`: an own endpoint's key has a variable of its own (code.js, launchEndpoint).
  const file = writeExtension(path.join(cacheDir, 'pi'), extensionSource(provider, headers, keyEnv, seat, budgetFile));
  const notes = [`your own Pi setup is loaded; the router's models are added as provider "${PROVIDER_ID}" for this session.`];
  // Before 29 Nov 2026 hyai kept Pi's sessions in a directory of its own; -c and --resume now look in the user's.
  const earlier = path.join(agentDir(provider.baseUrl, env), 'sessions');
  if (hasFlag(args, OWN_SESSION) && fs.existsSync(earlier)) notes.push(`older hyai run pi sessions: hyai run pi --session-dir ${earlier} --resume`);
  // Pi has no OpenTelemetry export: the router still sees every request it serves.
  if (telemetry && telemetry.on) notes.push('Pi does not report sessions or tools to the router (no OpenTelemetry in Pi); the router still logs every request.');
  return {
    command: bin,
    args: sessionArgs(args, { extension: file, model: config.model }),
    env: { ...env, [keyEnv]: key },
    configFile: file,
    notes,
    cleanup: () => fs.rmSync(file, { force: true }),
  };
}
