import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

import { codexChoices } from '../subagents.js';
import { pickerBudget } from '../budget.js';
import { AUTOPILOT_ID } from '../preferences.js';
import { autopilotLabel } from '../models.js';
import { codexOverrides, otlpEnv, seatHeaders, telemetryNotes } from '../telemetry.js';
import { codexBudget } from '../launch-profile.js';
import { launchFile, writeLaunchFile } from '../launch-files.js';
import { probeEnv } from '../probe-env.js';
import { UserError } from '../errors.js';

// Adapter for the Codex CLI (https://github.com/openai/codex, Apache 2.0).
//
// Checked against codex-cli 0.154.0 on the real router, 20 Sep 2026:
//   - a custom provider can be given completely on the command line with
//     `-c model_providers.<id>.<field>=...`, so no file of the user is touched
//   - `env_key` names the environment variable that holds the key; with it the
//     agent asks for no login of its own
//   - `wire_api = "responses"` talks to POST /v1/responses, which the router
//     serves
//   - root level `-c` overrides also reach subcommands such as `codex exec`
//   - seat mode (own ChatGPT login through the router): see prepareSeatLaunch
//   - voice (/voice): its control socket goes through the router, see voiceBase
//
//   - `model_catalog_json` names a file that replaces the bundled model list,
//     which is what the /model picker shows
//
// Nothing of ours is written to ~/.codex. The key travels in the child's environment. The one
// write there is ownModelKeeper: the default model Codex's own /model saved during the session
// goes back to what the person had, so plain `codex` starts as before.

export const PROVIDER_ID = 'hostyourai';
export const KEY_ENV = 'HYAI_API_KEY';

export const id = 'codex';
export const displayName = 'Codex CLI';

/** Takes the team's MCP servers (mcp-servers.js) for one session: `-c mcp_servers.hyai.*`. */
export const mcpGateway = true;

/** The version hyai code was last tested against end to end on the real router. */
export const testedVersion = '0.154.0';

export const installHint = [
  'Codex CLI is not installed. Install it with:',
  '  npm install -g @openai/codex',
  'Then run this command again. Or point HYAI_AGENT_BIN at the binary.',
].join('\n');

const BIN_NAME = process.platform === 'win32' ? 'codex.cmd' : 'codex';

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Path of the agent binary, or null. HYAI_AGENT_BIN wins, then PATH. */
export function findBinary(env = process.env) {
  if (env.HYAI_AGENT_BIN) return isExecutable(env.HYAI_AGENT_BIN) ? env.HYAI_AGENT_BIN : null;
  for (const dir of (env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, BIN_NAME);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** Version string of the binary, or null when it does not answer. */
export function version(bin) {
  const res = spawnSync(bin, ['--version'], { env: probeEnv(), encoding: 'utf8', timeout: 20000 });
  if (res.status !== 0 || !res.stdout) return null;
  return res.stdout.trim().split('\n').pop().replace(/^codex-cli\s+/i, '').trim() || null;
}

/** A TOML string literal for a `-c key=value` override. */
function toml(value) {
  return JSON.stringify(String(value));
}

/**
 * How long the first question of a chat waits for the team's tools. Codex waits 1 second and then
 * leaves them out of that question; the gateway asks every server of the team first, and one slow
 * server takes longer than that (20 Dec 2026, ChatGPT 26.1212 with a server of 3 seconds).
 */
export const MCP_GRACE_MS = 10000;

/**
 * The team's MCP servers for this session: a streamable HTTP server whose Bearer
 * token Codex reads from KEY_ENV, the variable that already holds the key (checked on codex-cli
 * 0.169.0: `codex -c ... mcp list` shows it with "Bearer token").
 */
function mcpOverrides(mcp) {
  if (!mcp || !mcp.url) return [];
  return [`mcp_optional_startup_grace_ms=${MCP_GRACE_MS}`, `mcp_servers.hyai.url=${toml(mcp.url)}`, `mcp_servers.hyai.bearer_token_env_var=${toml(KEY_ENV)}`];
}

/** Codex takes one model per session; the small model is not used. */
export function buildConfig({ baseUrl, models = [], autopilot = null, model }) {
  // Autopilot goes in the picker like in the other agents: after the real
  // models, chosen explicitly, never as a silent default.
  return { baseUrl, model, models: autopilot ? [...models, autopilot] : models };
}

/** The agent's own bundled catalogue, or null. It is only read for its shape. */
export function bundledCatalogue(bin, env = process.env) {
  const res = spawnSync(bin, ['debug', 'models', '--bundled'], { env: probeEnv(env), encoding: 'utf8', timeout: 20000, maxBuffer: 32 * 1024 * 1024 });
  if (res.status !== 0 || !res.stdout) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    return Array.isArray(parsed.models) ? parsed.models : null;
  } catch {
    return null;
  }
}

/**
 * The /model picker of Codex comes from a catalogue file (`model_catalog_json`).
 * Without one it lists OpenAI's own models, which the router does not serve.
 * The entries have many fields that change per version, so hyai ships none of
 * them: it takes the most conservative entry of the installed agent as the
 * shape (plain tool mode, the regular Responses API) and fills in the router's
 * models. No such entry, or no answer: no catalogue, and the picker stays as it
 * is. Checked on the real router with codex-cli 0.154.0, 20 Sep 2026.
 */
/**
 * The reasoning levels a source takes when the router has not measured the model: the
 * Responses API's own levels. Codex's `xhigh` is OpenAI's; the source behind GLM 5.3 refused it
 * (14 Nov 2026), and the router fits it the same way.
 */
export const STANDARD_EFFORTS = ['minimal', 'low', 'medium', 'high'];

/** The efforts a router row takes: what the router measured, else the standard levels. */
export function acceptedEfforts(row) {
  if (!row) return null;
  return Array.isArray(row.reasoning_effort_values) ? row.reasoning_effort_values : STANDARD_EFFORTS;
}

/**
 * The reasoning levels of one catalogue entry: only the ones the model takes, so
 * /model, a model switch inside Codex and a host such as T3 Code never offer a value
 * the model refuses (`acceptedEfforts`).
 */
function reasoningLevels(shape, accepted) {
  if (!Array.isArray(accepted) || !Array.isArray(shape.supported_reasoning_levels)) return {};
  const ok = accepted.map((v) => String(v).toLowerCase());
  const levels = (Array.isArray(shape.supported_reasoning_levels) ? shape.supported_reasoning_levels : []).filter((l) => l && ok.includes(l.effort));
  const base = shape.default_reasoning_level || 'medium';
  const fitted = ok.includes(base) ? base : fitEffort(base, ok);
  return { supported_reasoning_levels: levels, default_reasoning_level: fitted && levels.some((l) => l.effort === fitted) ? fitted : (levels[0] ? levels[levels.length - 1].effort : null) };
}

/** The entry of the bundled catalogue every router model is shaped after, or null. */
export function catalogueShape(bundled) {
  if (!Array.isArray(bundled)) return null;
  return bundled.find((m) => m && (m.tool_mode === null || m.tool_mode === undefined) && m.use_responses_lite === false) || null;
}

export function buildCatalogue(bundled, models) {
  if (!Array.isArray(bundled)) return null;
  const shape = catalogueShape(bundled);
  if (!shape) return null;
  return {
    models: models.map((row, index) => {
      // Codex needs a window to run; when the router gives none (an own contract's list names
      // none) the bundled one stands in, but the picker never shows it as the model's.
      const given = Number(row.served_context_length || row.context_length) || null;
      const context = given || shape.context_window;
      const autopilot = row.id === AUTOPILOT_ID;
      const source = row.owned === true ? (row.own_key === true ? 'Your own provider key' : 'Your own dedicated instance') : 'HostYourAI router';
      return {
        ...shape,
        slug: row.id,
        display_name: autopilot ? autopilotLabel(row) : row.display_name || row.id,
        description: autopilot
          ? `${autopilotLabel(row)}, picks the model per request`
          : given ? `${source}, ${Math.round(given / 1000)}k context` : source,
        priority: index + 1,
        visibility: 'list',
        upgrade: null,
        availability_nux: null,
        context_window: context,
        max_context_window: context,
        additional_speed_tiers: [],
        service_tiers: [],
        supports_search_tool: false,
        experimental_supported_tools: [],
        include_apps_usage_instructions: false,
        include_plugin_usage_instructions: false,
        // No freeform (custom) apply_patch tool: open models and the routers' Responses
        // translation only handle function tools, so Codex edits through its shell instead.
        // (codex 0.154 accepts only "freeform" or null here; "function" breaks the catalogue.)
        apply_patch_tool_type: null,
        base_instructions: String(shape.base_instructions || '').replace(/based on GPT-[0-9.]+/g, 'running on an open weights model served by HostYourAI'),
        ...reasoningLevels(shape, acceptedEfforts(row)),
      };
    }),
  };
}

/**
 * Own login mode (hyai run codex on a team that allows it): Codex keeps the user's own OpenAI login
 * (a ChatGPT sign-in, or their own OpenAI API key) and the router sits in
 * between, the way it works for Claude Code. Checked against the Codex
 * 0.165.0 source, 29 Oct 2026:
 *   - the built-in "openai" provider cannot be overridden or given extra
 *     headers, so a provider of our own carries the router address
 *   - named "OpenAI", with requires_openai_auth and a base URL ending in
 *     /backend-api/codex (we use <router>/v1/codex/backend-api/codex), Codex treats it as its own ChatGPT backend: the
 *     ChatGPT token and account id travel, and compaction, web search and the
 *     model list keep working (ModelProviderInfo::is_openai and
 *     supports_codex_backend_routes)
 *   - env_http_headers adds x-hyai-key from the environment, so the router key
 *     is never the credential and never written to a file
 *   - websockets stay off (the provider's default), so every request is plain
 *     HTTP the router can see
 * No model override: the user's own Codex model and settings stay, except a
 * router model left behind by an earlier `hyai run codex` (see seatModel).
 *
 * Workspace routing discovery (checked on Codex 0.165.0, 0.177.4, 0.178.0 and the
 * desktop app's 0.178.0-alpha.5, 17 Dec 2026, with tools/codex-seat-capture): before a turn Codex
 * asks `<chatgpt_base_url>/wham/accounts/check` for the account's workspace origin. It moves a
 * provider named "OpenAI" to that origin (same path, same headers, x-hyai-key included) only when
 * the provider is bound to the workspace: its base URL is chatgpt.com's own Codex backend, its
 * origin is chatgpt_base_url's, or the discovered origin is its own. With chatgpt_base_url on
 * chatgpt.com (Codex's default) none of that holds for the router, so the model list, every turn,
 * compaction and image input reach the router, and the name keeps Codex's own-backend extras
 * (remote compaction, x-codex-routing-hint, zstd). With chatgpt_base_url on the router's origin
 * every turn went past the router with the router key, so the launch refuses that (discoveryBypass).
 */
export const SEAT_PROVIDER_ID = 'hyai-seat';

/** A `-c key=value` value as Codex reads it: TOML, else the bare text. Only strings matter here. */
function configValue(raw) {
  const v = String(raw).trim();
  const quoted = v.match(/^"((?:[^"\\]|\\.)*)"$/) || v.match(/^'([^']*)'$/);
  if (quoted) {
    try {
      return v.startsWith('"') ? JSON.parse(v) : quoted[1];
    } catch {
      return quoted[1];
    }
  }
  return v;
}

/** What Codex's own flags say, up to `--` (after it comes the prompt): each `-c` pair and the last `-p`. */
function codexFlags(args = []) {
  const pairs = [];
  let profile = null;
  const end = args.indexOf('--');
  const own = (end < 0 ? args : args.slice(0, end)).map(String);
  for (let i = 0; i < own.length; i += 1) {
    const m = own[i].match(/^(?:(-c|--config)|(-p|--profile))$/);
    if (m) {
      i += 1;
      if (own[i] === undefined) break;
      if (m[1]) pairs.push(own[i]);
      else profile = own[i];
      continue;
    }
    const joined = own[i].match(/^(?:--config=|-c=?)([^]*)$/);
    if (joined) pairs.push(joined[1]);
    const named = own[i].match(/^(?:--profile=|-p=?)([^]*)$/);
    if (named) profile = named[1];
  }
  return { pairs, profile };
}

// The key as TOML takes it: bare, or in either kind of quotes.
const CHATGPT_BASE = /^\s*(?:chatgpt_base_url|"chatgpt_base_url"|'chatgpt_base_url')\s*=\s*/;

/** `chatgpt_base_url` at the top level of one Codex config file, or null. */
function chatgptBaseIn(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  for (const line of text.split(/^\s*\[/m)[0].split(/\r?\n/)) {
    const value = CHATGPT_BASE.test(line) && line.replace(CHATGPT_BASE, '').match(/^("(?:[^"\\]|\\.)*"|'[^']*')/);
    if (value) return { url: configValue(value[1]), from: file };
  }
  return null;
}

/**
 * Where Codex's `chatgpt_base_url` comes from for this launch: { url, from }, or null for Codex's
 * default. In Codex's own order: the command line, the profile it is started with (a file of its
 * own, `<name>.config.toml`, laid over the other), config.toml.
 */
function chatgptBaseSetting({ args = [], env = process.env }) {
  const { pairs, profile } = codexFlags(args);
  const last = pairs.filter((p) => CHATGPT_BASE.test(p)).pop();
  if (last !== undefined) return { url: configValue(last.replace(CHATGPT_BASE, '')), from: '-c chatgpt_base_url on the command line' };
  const dir = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
  return (profile && chatgptBaseIn(path.join(dir, `${profile}.config.toml`))) || chatgptBaseIn(path.join(dir, 'config.toml'));
}

/** Codex's `chatgpt_base_url` for this launch (command line, profile, then the top of config.toml), or null. */
export function chatgptBaseUrl({ args = [], env = process.env } = {}) {
  const setting = chatgptBaseSetting({ args, env });
  return setting ? setting.url : null;
}

/**
 * The ChatGPT backend that would bind the seat provider to the account's discovered workspace
 * origin, and so send its turns past the router: one on the router's own origin (scheme, host and
 * port, as Codex compares them). Null when the seat stays on the router.
 */
export function discoveryBypass({ baseUrl, chatgptBase }) {
  if (!chatgptBase) return null;
  try {
    return new URL(chatgptBase).origin === new URL(baseUrl).origin ? chatgptBase : null;
  } catch {
    return null;
  }
}

/** The top-level `model` in the user's Codex config.toml, or null. */
export function savedModel(env = process.env) {
  try {
    const text = fs.readFileSync(path.join(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'), 'config.toml'), 'utf8');
    const top = text.split(/^\s*\[/m)[0];
    const m = top.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    return m ? m[1].trim() || null : null;
  } catch {
    return null;
  }
}

/** True for a model name OpenAI's own backend serves (gpt-*, o3, codex-*), never a router slug. */
export function isOpenAiModel(name, bundled = null) {
  const m = String(name || '').trim();
  // OpenAI's open models carry its name, and run on the router, never on a ChatGPT login.
  if (!m || m.includes('/') || /^gpt-oss/i.test(m)) return false;
  if (Array.isArray(bundled) && bundled.some((row) => row && row.slug === m)) return true;
  return /^(gpt-|chatgpt-|codex-|o[0-9])/i.test(m);
}

/**
 * Whether Codex has a login of its own on this machine: `codex login` writes auth.json in
 * CODEX_HOME (~/.codex), or an OpenAI key in the shell (never a router key). False only when
 * neither is there.
 */
export function hasOwnLogin({ env = process.env } = {}) {
  if (env.OPENAI_API_KEY && !/^(hyr-|hyai-)/.test(env.OPENAI_API_KEY)) return true;
  const dir = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
  return fs.existsSync(path.join(dir, 'auth.json'));
}

// The person's own default model and effort: the `model` and `model_reasoning_effort` lines of
// config.toml above its first table. A line of the same name inside a table is another setting.
const OWN_MODEL_LINE = /^[ \t]*model[ \t]*=[ \t]*(?:"([^"\n]*)"|'([^'\n]*)')[^\n]*(?:\r?\n|$)/m;
const OWN_EFFORT_LINE = /^[ \t]*model_reasoning_effort[ \t]*=[^\n]*(?:\r?\n|$)/m;
const OWN_PROVIDER_LINE = /^[ \t]*model_provider[ \t]*=/m;

function ownSettingsFile(env) {
  return path.join(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'), 'config.toml');
}

/** The person's own default as the file has it now; a missing file is an empty one. Null: unreadable. */
function ownDefault(env) {
  let text = '';
  try {
    text = fs.readFileSync(ownSettingsFile(env), 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') return null;
  }
  const top = text.split(/^[ \t]*\[/m)[0];
  const model = OWN_MODEL_LINE.exec(top);
  const effort = OWN_EFFORT_LINE.exec(top);
  return {
    text,
    top,
    model: model ? model[0] : null,
    value: model ? (model[1] ?? model[2]).trim() || null : null,
    effort: effort ? effort[0] : null,
    provider: OWN_PROVIDER_LINE.test(top),
  };
}

/** `top` with the line `re` finds put back to `line` as it was; null: the line was not there. */
function putLine(top, re, line) {
  const now = re.exec(top);
  if (line === null) return now ? top.slice(0, now.index) + top.slice(now.index + now[0].length) : top;
  const bare = line.replace(/\r?\n$/, '');
  if (!now) return `${bare}\n${top}`;
  const end = /\r?\n$/.exec(now[0]);
  return top.slice(0, now.index) + bare + (end ? end[0] : '') + top.slice(now.index + now[0].length);
}

/** Whether `value` is a model only a session on the router has: one of this session's, never an OpenAI name. */
function routerOnly(value, ids) {
  return Boolean(value) && ids.has(value) && !isOpenAiModel(value);
}

/**
 * Keeps the person's own default model. Codex saves a /model choice (Enter in its picker) as
 * `model`, with the effort picked there, in the person's own config.toml. In a session on the
 * router that is a router model, which plain `codex` on the own login does not have: it then
 * fails on every request (seen on 12 Nov 2026, and asked by a customer on 24 Dec 2026: "does
 * this break my Codex, can I go back to normal?"; walked on Codex CLI 0.180.0, 25 Dec 2026).
 *
 * Reads the two lines before the agent starts and returns the step for after it: when the
 * default is then a model of this session that it was not before, the two lines go back exactly
 * as they were, in place, and one line says so. Everything else in the file is Codex's and the
 * person's and stays byte for byte. Nothing happens when the person runs a provider of their own
 * there (a router model is then theirs to name), when the model is one the own login has too, or
 * when the file cannot be read or written: the session's end never fails on it.
 */
export function ownModelKeeper({ env = process.env, models = [], model = null } = {}) {
  const before = ownDefault(env);
  const ids = new Set([model, ...(Array.isArray(models) ? models : []).map((m) => m && m.id)].filter(Boolean));
  return (err = null) => {
    try {
      const now = ownDefault(env);
      if (!before || !now || now.value === before.value || before.provider || now.provider || !routerOnly(now.value, ids)) return;
      const top = putLine(putLine(now.top, OWN_MODEL_LINE, before.model), OWN_EFFORT_LINE, before.effort);
      // Through a link (settings kept in dotfiles) to the file itself, which keeps its rights.
      const real = fs.realpathSync(ownSettingsFile(env));
      const tmp = `${real}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, top + now.text.slice(now.top.length), { flag: 'wx', mode: fs.statSync(real).mode & 0o777 });
      try {
        fs.renameSync(tmp, real);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      err?.write?.(`hyai code: Codex's /model saved ${now.value} as the default in your own Codex settings, and only a session started here has that model. It is back to ${before.value || "Codex's own default"}, so plain codex starts as before.\n`);
    } catch { /* the file stays as Codex left it; the next start says how to change it (leftModelNote) */ }
  };
}

/**
 * A router model that an earlier session's /model left as the person's own default, before
 * ownModelKeeper put it back: the line that says how to get plain `codex` going again. Only
 * for someone who has a login of their own; without one plain `codex` is not in use.
 */
export function leftModelNote({ env = process.env, models = [], model = null } = {}) {
  const own = ownDefault(env);
  const ids = new Set([model, ...(Array.isArray(models) ? models : []).map((m) => m && m.id)].filter(Boolean));
  if (!own || own.provider || !routerOnly(own.value, ids) || !hasOwnLogin({ env })) return null;
  const home = env.HOME || os.homedir();
  const file = ownSettingsFile(env);
  const shown = home && file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
  return `Your own Codex settings name ${own.value} as the default model: /model in an earlier session here saved it. Plain codex does not have that model on your own login. Start it once with codex -m <a model of your own> and choose that in /model, or take the model line out of ${shown}.`;
}

/** The model named on the command line (-m, --model, -c model=...), or null. */
export function modelArg(args = []) {
  let found = null;
  args.forEach((a, i) => {
    const v = String(a);
    if ((v === '-m' || v === '--model') && args[i + 1] !== undefined) found = String(args[i + 1]);
    else if (v.startsWith('--model=')) found = v.slice('--model='.length);
    else if (args[i - 1] === '-c') {
      const m = v.match(/^\s*model\s*=\s*["']?([^"']+)["']?\s*$/);
      if (m) found = m[1];
    }
  });
  return found;
}

/** True when the command line sets the reasoning effort itself (-c model_reasoning_effort=...). */
function hasEffortArg(args = []) {
  return args.some((a, i) => args[i - 1] === '-c' && /^\s*model_reasoning_effort\s*=/.test(String(a)));
}

/** True when the user names a model on the command line themselves. */
function hasModelArg(args) {
  return args.some((a, i) => a === '-m' || a === '--model' || String(a).startsWith('--model=') || (args[i - 1] === '-c' && /^\s*model\s*=/.test(String(a))));
}

/**
 * The model a seat launch has to name, or null to leave the user's own. Codex
 * saves a /model choice as `model` in ~/.codex/config.toml, so after `hyai run
 * codex` that can be a router model, which the user's own ChatGPT login does not
 * have: every request broke (12 Nov 2026). The file is never changed; this launch
 * alone starts on Codex's own first model from its bundled list.
 */
export function seatModel({ bin, args = [], env = process.env, readBundled = bundledCatalogue }) {
  if (hasModelArg(args)) return null;
  const saved = savedModel(env);
  if (!saved || isOpenAiModel(saved)) return null;
  const bundled = readBundled(bin);
  if (isOpenAiModel(saved, bundled)) return null;
  const listed = (Array.isArray(bundled) ? bundled : []).filter((row) => row && row.slug && row.visibility === 'list' && isOpenAiModel(row.slug, bundled));
  listed.sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0));
  return { saved, model: listed[0] ? listed[0].slug : null };
}

/**
 * The router address as Codex's own backend. Codex needs the base URL to end in
 * /backend-api/codex; the router serves it under /v1, the only API prefix a
 * customer router's ingress passes.
 */
export function seatBase(baseUrl) {
  return `${String(baseUrl).replace(/\/+$/, '').replace(/\/v1$/i, '')}/v1/codex/backend-api/codex`;
}

/**
 * The seat's /model catalogue: Codex's own OpenAI models as the installed agent lists them, then
 * the team's rows (13 Nov 2026). The router serves a team row on the team's models and an OpenAI
 * model on the own login. Null when there are no team rows or no usable shape: Codex keeps its own.
 */
export function seatCatalogue(bundled, models) {
  if (!Array.isArray(bundled) || !Array.isArray(models) || models.length === 0) return null;
  const team = buildCatalogue(bundled, models);
  if (!team) return null;
  const own = bundled.filter((row) => row && isOpenAiModel(row.slug, bundled));
  const top = own.reduce((n, row) => Math.max(n, Number(row.priority) || 0), 0);
  return { models: [...own, ...team.models.map((row, i) => ({ ...row, priority: top + i + 1 }))] };
}

function writeCatalogue(cacheDir, name, catalogue, budgets, overrides) {
  describeBudgets(catalogue, budgets);
  // A file of this launch's own (launch-files.js): two launches never share their model list.
  const file = writeLaunchFile(launchFile(path.join(cacheDir, 'codex'), name), `${JSON.stringify(catalogue)}\n`);
  overrides.push(`model_catalog_json=${toml(file)}`);
  return file;
}

function describeBudgets(catalogue, budgets) {
  if (!budgets) return;
  for (const row of catalogue.models) {
    const suffix = pickerBudget(budgets, row.slug);
    if (suffix) row.description = (row.description || '') + suffix;
  }
}

/**
 * Where Codex opens the control WebSocket of a voice call (`/voice`), on both launches. Checked
 * against the Codex 0.166.0 and 0.169.0 source and a real Codex 0.169.0, 14 Nov 2026: Codex
 * creates the call at `<provider>/realtime/calls` and then opens that socket at
 * `https://api.openai.com/v1` with ALL of the provider's headers. On the own-login launch that
 * sent `x-hyai-key` (the router key) to OpenAI; on the router launch the router key would be its
 * Bearer token there. `experimental_realtime_ws_base_url` sends the socket to the router instead,
 * which relays it to OpenAI on the user's own login without the router key, and
 * refuses it on the team's models.
 */
export function voiceBase(baseUrl) {
  return `${String(baseUrl).replace(/\/+$/, '').replace(/\/v1$/i, '')}/v1/codex/realtime`;
}

export function prepareSeatLaunch({ bin, baseUrl, key, args = [], env = process.env, telemetry = null, readBundled = bundledCatalogue, models = [], cacheDir = null, budgets, keepModel = false, mcp = null }) {
  const backend = chatgptBaseSetting({ args, env });
  if (backend && discoveryBypass({ baseUrl: seatBase(baseUrl), chatgptBase: backend.url })) {
    throw new UserError([
      `Codex's chatgpt_base_url (${backend.url}, from ${backend.from}) is on the router's own address.`,
      'With it Codex sends your turns to the workspace address ChatGPT names for your account, past the router, with your router key.',
      'Remove chatgpt_base_url there and start again: Codex\'s own default (chatgpt.com) is what hyai run codex needs.',
    ].join('\n'));
  }
  const notes = [];
  const rest = { ...env };
  // A router key in OpenAI's own variable would be sent to OpenAI as the
  // credential; the router refuses that, so it is left out here already.
  if (rest.OPENAI_API_KEY && /^(hyr-|hyai-)/.test(rest.OPENAI_API_KEY)) {
    delete rest.OPENAI_API_KEY;
    notes.push('OPENAI_API_KEY held a router key; it is left out so your own OpenAI login is used.');
  }
  const overrides = [
    `model_providers.${SEAT_PROVIDER_ID}.name=${toml('OpenAI')}`,
    `model_providers.${SEAT_PROVIDER_ID}.base_url=${toml(seatBase(baseUrl))}`,
    `model_providers.${SEAT_PROVIDER_ID}.requires_openai_auth=true`,
    `model_providers.${SEAT_PROVIDER_ID}.wire_api=${toml('responses')}`,
    `model_providers.${SEAT_PROVIDER_ID}.env_http_headers.x-hyai-key=${toml(KEY_ENV)}`,
    // The launch id joins the session's requests to its card on the team board and to its
    // telemetry. Not a secret, and the router drops every x-hyai header before OpenAI.
    ...(telemetry && telemetry.launchId ? [`model_providers.${SEAT_PROVIDER_ID}.http_headers.x-hyai-launch=${toml(telemetry.launchId)}`] : []),
    `model_provider=${toml(SEAT_PROVIDER_ID)}`,
    // Voice (/voice): its control socket through the router, so the router key stays off it.
    `experimental_realtime_ws_base_url=${toml(voiceBase(baseUrl))}`,
    ...codexOverrides(telemetry),
    ...mcpOverrides(mcp),
  ];
  let bundled;
  const ownList = () => (bundled === undefined ? (bundled = readBundled(bin)) : bundled);
  let configFile = null;
  const catalogue = cacheDir && models.length > 0 ? seatCatalogue(ownList(), models) : null;
  if (catalogue) {
    configFile = writeCatalogue(cacheDir, 'seat-models.json', catalogue, budgets, overrides);
    notes.push(`/model shows your OpenAI models and ${models.length} of the team's; a team model runs on the team's models.`);
  }
  // A saved team row still on the team's list works on the seat (the router serves it).
  const savedTeamRow = models.some((m) => m && m.id === savedModel(env));
  // keepModel: a host that names the model on every turn itself (T3 Code) needs no reset.
  const reset = savedTeamRow || keepModel ? null : seatModel({ bin, args, env, readBundled: ownList });
  if (reset && reset.model) {
    overrides.push(`model=${toml(reset.model)}`);
    notes.push(`Codex last saved ${reset.saved}, a router model; this session starts on ${reset.model}. /model picks another.`);
  } else if (reset) {
    notes.push(`Codex last saved ${reset.saved}, a router model your own login does not have. Start with: hyai run codex -m <model>`);
  }
  for (const note of telemetryNotes(telemetry)) notes.push(note);
  return {
    command: bin,
    args: [...overrides.flatMap((o) => ['-c', o]), ...args],
    env: { ...rest, [KEY_ENV]: key, ...otlpEnv(telemetry, { key, agent: id }) },
    configFile,
    notes,
  };
}

/** `hyai -c` in Codex's words: its -c is --config, the last session is "resume --last". */
export const CONTINUE_ARGS = ['resume', '--last'];

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];

/** The reasoning effort Codex would send: the user's own config, or Codex's default. */
export function userEffort(env = process.env) {
  try {
    const text = fs.readFileSync(path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml'), 'utf8');
    const top = text.split(/^\s*\[/m)[0];
    const m = top.match(/^\s*model_reasoning_effort\s*=\s*"([a-z]+)"/m);
    if (m) return m[1];
  } catch { /* no config: the default */ }
  return 'medium';
}

/**
 * The effort to start on when the model does not take the one Codex would send
 * (the router refuses such a request with 400, 12 Nov 2026: DeepSeek V4.1 Flash
 * takes high, low and none, and Codex sends medium). The nearest accepted value,
 * the higher one first. Null: nothing to change, or the router does not say.
 */
export function fitEffort(wanted, accepted) {
  if (!Array.isArray(accepted) || accepted.length === 0) return null;
  const ok = accepted.map((v) => String(v).toLowerCase());
  if (ok.includes(wanted)) return null;
  const at = EFFORTS.indexOf(wanted);
  if (at < 0) return null;
  for (let d = 1; d < EFFORTS.length; d += 1) {
    for (const i of [at + d, at - d]) if (EFFORTS[i] && ok.includes(EFFORTS[i])) return EFFORTS[i];
  }
  return null;
}

/**
 * `voice` (when the voice relay runs, see codex-voice-relay.js): { base }. Codex's `/voice` call
 * and its sideband socket then go to the relay on 127.0.0.1, which carries them and the call's
 * media to the router; the router transcribes on the team's EU speech model.
 */
export function prepareLaunch({ bin, config, key, args = [], env = process.env, cacheDir, readBundled = bundledCatalogue, telemetry = null, voice = null, mcp = null, toolBudget = false, keyEnv = KEY_ENV, budgets, targets, modelOrder, subagentModels = false }) {
  const notes = [];
  const overrides = [
    // The name Codex shows for the provider: HostYourAI, or the person's own endpoint (endpoint.js).
    `model_providers.${PROVIDER_ID}.name=${toml(config.providerName || 'HostYourAI')}`,
    `model_providers.${PROVIDER_ID}.base_url=${toml(config.baseUrl)}`,
    // `keyEnv`: an own endpoint's key has a variable of its own (code.js, launchEndpoint).
    `model_providers.${PROVIDER_ID}.env_key=${toml(keyEnv)}`,
    `model_providers.${PROVIDER_ID}.wire_api=${toml('responses')}`,
    `model_provider=${toml(PROVIDER_ID)}`,
    `model=${toml(config.model)}`,
    // The agent's own update check calls home; a session only talks to the router.
    'check_for_update_on_startup=false',
    // The ChatGPT apps (the codex_apps MCP server: search_service, sites, chatgpt_space, ...)
    // call OpenAI on the user's own ChatGPT login, outside the router and its trace, and their
    // tools tripled the prompt. Off on the team's models; the own login keeps them.
    // Checked on codex-cli 0.169.0: `codex -c features.apps=false features list` says false.
    'features.apps=false',
    // Voice (/voice): through the relay to the router's WebRTC peer and EU speech model. Without
    // the relay its control socket goes to the router, which says why, instead of to OpenAI with
    // the router key as the credential.
    ...(voice && voice.base
      ? [`experimental_realtime_webrtc_call_base_url=${toml(voice.base)}`, `experimental_realtime_ws_base_url=${toml(voice.base)}`]
      : [`experimental_realtime_ws_base_url=${toml(voiceBase(config.baseUrl))}`]),
    // What the agent did, to the same router with the same key (telemetry.js). With telemetry
    // off Codex reports to nobody: its default metrics exporter is OpenAI's own analytics (a
    // statsig exporter to ab.chatgpt.com in codex-cli 0.169.0), and `analytics.enabled` is its
    // switch for that. Both overrides checked on codex-cli 0.169.0, which refuses unknown values.
    ...(telemetry && telemetry.on ? codexOverrides(telemetry) : ['otel.metrics_exporter="none"', 'analytics.enabled=false']),
    // A launch on a Blast seat names its coding session on every model request (blast.js).
    // With it this install's id (seatHeaders, telemetry.js).
    ...seatHeaders(telemetry).map(([name, value]) => `model_providers.${PROVIDER_ID}.http_headers.${name}=${toml(String(value).replace(/[\r\n]/g, ' '))}`),
    ...mcpOverrides(mcp),
  ];
  for (const note of telemetryNotes(telemetry)) notes.push(note);

  // The model the session starts on: the one named on the command line (-m), else the plan's.
  const startModel = modelArg(args) || config.model;
  const row = Array.isArray(config.models) ? config.models.find((m) => m && m.id === startModel) : null;
  const wanted = userEffort(env);
  const effort = hasEffortArg(args) ? null : fitEffort(wanted, acceptedEfforts(row));
  if (effort) {
    overrides.push(`model_reasoning_effort=${toml(effort)}`);
    notes.push(`${startModel} does not take reasoning effort "${wanted}", so this session uses "${effort}".`);
  }

  let configFile = null;
  const bundled = cacheDir && Array.isArray(config.models) && config.models.length > 0 ? readBundled(bin) : null;
  const catalogue = bundled ? buildCatalogue(bundled, config.models) : null;
  // The tool output budget (launch-profile.js): below what the entry Codex runs on allows already.
  const budget = toolBudget ? codexBudget({ shape: catalogueShape(bundled), args, env }) : null;
  if (budget) {
    overrides.push(budget.override);
    notes.push(budget.note);
  }
  if (catalogue) {
    configFile = writeCatalogue(cacheDir, 'models.json', catalogue, budgets, overrides);
  } else {
    notes.push('The model list of this Codex version could not be replaced, so /model still shows its own models. Use "hyai config set model <id>" to change the model.');
  }

  const left = leftModelNote({ env, models: config.models, model: startModel });
  if (left) notes.push(left);
  const choices = subagentModels ? codexChoices(config.models, cacheDir, overrides, targets, budgets, modelOrder) : null;
  // After the agent: the subagent files go, and the person's own default model is as it was.
  const keep = ownModelKeeper({ env, models: config.models, model: startModel });
  const cleanup = (err) => {
    try {
      choices?.();
    } finally {
      keep(err);
    }
  };
  return {
    cleanup,
    command: bin,
    args: [...overrides.flatMap((o) => ['-c', o]), ...args],
    env: { ...env, [keyEnv]: key, ...otlpEnv(telemetry, { key, agent: id }) },
    configFile,
    notes,
  };
}
