import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { claudeChoices } from '../subagents.js';
import { pickerBudget } from '../budget.js';
import { readableName } from '../format.js';
import { autopilotLabel } from '../models.js';
import { claudeEnv, correlationHeaders, telemetryNotes } from '../telemetry.js';
import { HOSTYOURAI, routerKind } from '../routers.js';
import { MCP_KEY_ENV, MCP_NAME } from '../mcp-servers.js';
import { SEAT_STATUS, claudeProfile } from '../launch-profile.js';
import { launchFile, writeLaunchFile } from '../launch-files.js';
import { probeEnv } from '../probe-env.js';

// Adapter for Claude Code (https://claude.com/claude-code), Anthropic's terminal
// agent. It is proprietary software that you install and accept the terms of
// yourself; hyai only starts it with another endpoint.
//
// Checked against Claude Code 2.1.278 on the real router, 20 Sep 2026:
//   - ANTHROPIC_BASE_URL is the address WITHOUT the /v1 part; the agent adds
//     /v1/messages itself, which the router serves
//   - ANTHROPIC_AUTH_TOKEN is sent as a Bearer token and asks for no login
//   - ANTHROPIC_MODEL names the main model; the background model (titles,
//     summaries) comes from ANTHROPIC_DEFAULT_HAIKU_MODEL, with the older
//     ANTHROPIC_SMALL_FAST_MODEL set next to it for older versions
//   - ANTHROPIC_DEFAULT_SONNET_MODEL and ANTHROPIC_DEFAULT_OPUS_MODEL are what the
//     aliases sonnet and opus (subagents, custom agents, the Default row) become
//     (checked on Claude Code 2.1.325, 15 Nov 2026)
//   - CLAUDE_CODE_MAX_CONTEXT_TOKENS tells the agent the real context window of
//     a model it does not know, taken from the router's served context
//   - CLAUDE_CODE_DISABLE_1M_CONTEXT keeps a model with a smaller window from being shown and
//     sized as a [1m] variant ("Default (currently gpt-6-luna[1m])", measured on 2.1.330,
//     23 Nov 2026); set only when the window is known, under a million, and no row is a
//     Claude model
//   - CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC turns off update checks, error
//     reports and Claude Code's own event logging to api.anthropic.com; the
//     OTel export to the router keeps running (measured on 2.1.328, 19 Nov 2026)
//
// Nothing is written to ~/.claude. The key travels in the child's environment.

export const KEY_ENV = 'ANTHROPIC_AUTH_TOKEN';

export const id = 'claude';
export const displayName = 'Claude Code';

/** Takes the team's MCP servers (mcp-servers.js) for one session: --mcp-config. */
export const mcpGateway = true;

/**
 * The team's MCP servers for this session: one http server in --mcp-config, its
 * Authorization from MCP_KEY_ENV, which Claude Code expands itself, so the key is in no argument
 * and no file (checked on Claude Code 2.1.345, 11 Dec 2026).
 */
function mcpArgs(mcp) {
  if (!mcp || !mcp.url) return [];
  return ['--mcp-config', JSON.stringify({ mcpServers: { [MCP_NAME]: { type: 'http', url: mcp.url, headers: { Authorization: `Bearer \${${MCP_KEY_ENV}}` } } } })];
}


/** The version hyai code was last tested against end to end on the real router. */
export const testedVersion = '2.1.278';

export const installHint = [
  'Claude Code is not installed. Install it with:',
  // --allow-scripts: npm 12 does not run Claude Code's install script otherwise, and it then
  // does not start (measured on npm 12.2.3, 29 Nov 2026). An older npm ignores the flag.
  '  npm install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code',
  'Then run this command again. Or point HYAI_AGENT_BIN at the binary.',
].join('\n');

const BIN_NAME = process.platform === 'win32' ? 'claude.cmd' : 'claude';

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
  return res.stdout.trim().split('\n').pop().replace(/\s*\(Claude Code\)\s*$/i, '').trim() || null;
}

/** The router address as this agent wants it: without the trailing /v1. */
export function anthropicBase(baseUrl) {
  return String(baseUrl).replace(/\/+$/, '').replace(/\/v1$/i, '');
}

/** The window a warm machine really serves for this row, or null when the router gave none. */
function windowOf(row) {
  return Number(row.served_context_length || row.context_length) || null;
}

/** 200000 is "200k", 1048576 is "1M": the size as a person says it. */
function windowText(tokens) {
  if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`;
  return `${Math.round(tokens / 1000)}k`;
}

/**
 * One row of the agent's /model picker for a router model: a name to read, then the id when the
 * name hides it (it is what --model takes), where it runs and the window. Where it runs is only
 * what the router said: on a team's own router a model may run on the team's own provider key,
 * so "HostYourAI router" is said on HostYourAI's router alone.
 */
function pickerRow(row, kind) {
  const context = windowOf(row);
  const label = row.display_name || readableName(row.id);
  let source = kind === HOSTYOURAI ? 'HostYourAI router' : kind === 'endpoint' ? 'your endpoint' : "your team's router";
  if (row.owned === true) source = row.own_key === true ? 'your own provider key' : 'your own dedicated instance';
  const parts = [];
  if (!label.toLowerCase().includes(String(row.id).toLowerCase())) parts.push(row.id);
  parts.push(source);
  if (context) parts.push(`${windowText(context)} context`);
  return { model: row.id, label, description: parts.join(', ') };
}

export function buildConfig({ baseUrl, models = [], autopilot = null, kind = routerKind(baseUrl), model, smallModel }) {
  // The agent does not know our model names and would assume its own context
  // window. The router says what a warm machine really serves.
  // A session on Autopilot takes the window the router states on that row: the longest request
  // its models take. It is not among `models`, it has a row of its own.
  const row = models.find((m) => m.id === model) || (autopilot && autopilot.id === model ? autopilot : null);
  const context = row ? windowOf(row) : null;

  // The /model picker: the router's usable models instead of Anthropic's own
  // rows, which the router does not serve. The shape was read from Claude
  // Code 2.1.278 itself, because the public docs describe another one:
  // modelPicker = { options: [{ model, label?, description?, behavesAs? }],
  // replaceBuiltInOptions }. Without replaceBuiltInOptions the rows are ADDED.
  // Every model once: Autopilot has a row of its own under the models.
  const picker = [];
  // A Map: a model may be named like a property every object has (__proto__, constructor).
  const contexts = new Map();
  for (const m of models) {
    if (!m || !m.id || (autopilot && m.id === autopilot.id) || picker.some((o) => o.model === m.id)) continue;
    picker.push(pickerRow(m, kind));
    contexts.set(m.id, windowOf(m));
  }
  if (autopilot) {
    picker.push({ model: autopilot.id, label: autopilotLabel(autopilot), description: 'the router picks the model per request' });
  }
  return { baseUrl: anthropicBase(baseUrl), model, smallModel: smallModel || model, context, picker, contexts };
}

/**
 * A model name Claude Code sends to Anthropic as it is: an alias (default,
 * opus, sonnet, haiku, fable, opusplan, best, with or without [1m]) or a full
 * Claude model id, also a cloud one such as us.anthropic.claude-*. A router
 * model (deepseek-ai/DeepSeek-V4.1-Flash, hyai/auto) is none of these.
 */
export function isClaudeModel(name) {
  const m = String(name || '').trim().toLowerCase();
  if (!m) return false;
  if (/^(default|best|opus|sonnet|haiku|fable|opusplan)(\[1m\])?$/.test(m)) return true;
  return /^((us|eu|apac|global)\.)?(anthropic\.)?claude-[a-z0-9.:\-[\]@]+$/.test(m);
}

function hasStatusLine(env, cwd, args) {
  if (args.some((a) => a === '--settings' || a.startsWith('--settings='))) return true;
  const dir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.claude');
  return [path.join(dir, 'settings.json'), ...['settings.json', 'settings.local.json'].map((f) => path.join(cwd, '.claude', f))]
    .some((file) => {
      try { return /"statusLine"\s*:/.test(fs.readFileSync(file, 'utf8')); }
      catch (e) { return e.code !== 'ENOENT'; }
    });
}

function shellPath(value) {
  return process.platform === 'win32' ? `"${value}"` : "'" + value.replaceAll("'", "'\\''") + "'";
}

function statusLine(custom, laneFile) {
  if (custom) return {};
  const self = process.argv[1] && fs.existsSync(process.argv[1]) ? [process.execPath, process.argv[1]].map(shellPath).join(' ') : 'hyai';
  const suffix = laneFile ? ` --lane ${shellPath(laneFile)}` : '';
  return { statusLine: { type: 'command', command: `${self} last --line${suffix}` } };
}

function writePicker(cacheDir, file, options, replaceBuiltInOptions, status, more = {}) {
  if (!cacheDir || (!options.length && !Object.keys(more).length)) return null;
  const lineup = options.length ? { modelPicker: { options, replaceBuiltInOptions }, ...status } : {};
  // A file of this launch's own (launch-files.js): two launches never share their settings.
  return writeLaunchFile(launchFile(path.join(cacheDir, 'claude'), file), `${JSON.stringify({ ...lineup, ...more }, null, 2)}\n`);
}

/** A picker row of a Blast seat: the label says it is the seat, the description that it is prepaid. */
function seatRow(row) {
  const label = String(row.label || row.model);
  return {
    ...row,
    label: label.startsWith('Blast seat: ') ? label : `Blast seat: ${label}`,
    description: String(row.description || '').replace(/HostYourAI router|your team's router/, 'your Blast seat (prepaid)'),
  };
}

function withBudget(row, budgets) {
  return { ...row, description: row.description + pickerBudget(budgets, row.model) };
}

/** The `model` Claude Code would start on from its own settings files, or null. */
export function savedModel({ env = process.env, cwd = process.cwd() } = {}) {
  const userDir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
  // Highest first, the order Claude Code itself applies: local, project, user.
  const files = [path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '.claude', 'settings.json'), path.join(userDir, 'settings.json')];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed.model === 'string' && parsed.model.trim()) return parsed.model.trim();
    } catch { /* missing or unreadable: the next one */ }
  }
  return null;
}

/**
 * Whether Claude Code has a login of its own on this machine: an Anthropic key or token in the
 * shell (never a router key), an apiKeyHelper, or a claude.ai sign-in (Claude Code keeps the
 * account as `oauthAccount` in ~/.claude.json, on every platform). False only when hyai can see
 * Claude Code has never been signed in; any doubt counts as signed in, the router then decides.
 */
export function hasOwnLogin({ env = process.env } = {}) {
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    if (env[name] && !/^(hyr-|hyai-)/.test(env[name])) return true;
  }
  if (env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX) return true;
  const home = env.HOME || os.homedir();
  const dir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  if (fs.existsSync(path.join(dir, '.credentials.json'))) return true;
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    if (settings && settings.apiKeyHelper) return true;
  } catch {
    // no settings file: nothing to learn from it
  }
  const file = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(home, '.claude.json');
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Boolean(state && (state.oauthAccount || state.primaryApiKey));
  } catch (e) {
    return e && e.code === 'ENOENT' ? false : null;
  }
}

/**
 * Whether the user switched Claude Code's voice dictation on (`voiceEnabled` in
 * ~/.claude/settings.json, written by /voice).
 *
 * Voice needs a claude.ai OAuth token. Measured on Claude Code 2.1.325, 14 Nov 2026: with
 * ANTHROPIC_AUTH_TOKEN (or ANTHROPIC_API_KEY, or an apiKeyHelper) set, Claude Code turns its
 * claude.ai sign-in off and does not register /voice. With CLAUDE_CODE_OAUTH_TOKEN set it does,
 * whatever the token's value, and the dictation socket goes to
 * wss://api.anthropic.com/api/ws/speech_to_text/voice_stream through HTTPS_PROXY. That is what
 * the router launch uses (see voice-bridge.js and `prepareLaunch`).
 */
export function voiceEnabled({ env = process.env } = {}) {
  const dir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).voiceEnabled === true;
  } catch {
    return false;
  }
}

/** The line a router launch prints when voice is on and dictation runs on the team's speech model. */
export const VOICE_ON_NOTE = "voice dictation (/voice) runs on your team's speech model through the router; nothing you say goes to Anthropic.";

/** The line a router launch prints when voice is on but this session cannot carry it, with why. */
export function voiceOffNote(why) {
  return `voice dictation (/voice) is left out of this session: ${why}.`;
}

/**
 * Claude Code's options that take the next argument as their value, whatever it looks like
 * (read from `claude --help` of 2.1.330, plus the -file and prompt-tool forms it names in
 * passing). An option with an optional value ([value]) is not here: it leaves an argument that
 * starts with a dash alone.
 */
const TAKES_VALUE = new Set([
  '--add-dir', '--agent', '--agents', '--allowedTools', '--allowed-tools', '--append-system-prompt',
  '--append-system-prompt-file', '--autocompact', '--betas', '--debug-file', '--disallowedTools',
  '--disallowed-tools', '--effort', '--environment', '--fallback-model', '--file', '--input-format',
  '--json-schema', '--max-budget-usd', '--max-turns', '--mcp-config', '-n', '--name', '--output-format',
  '--permission-mode', '--permission-prompt-tool', '--permission-prompts', '--plugin-dir', '--plugin-url',
  '--remote-control-session-name-prefix', '--session-id', '--setting-sources', '--settings',
  '--system-prompt', '--system-prompt-file', '--system-prompt-snapshot', '--tools',
]);

/**
 * The model the user names on the command line themselves, or null: read the way Claude Code
 * reads it (measured on 2.1.330, 23 Nov 2026). The last --model wins; the value of another
 * option is a value, also when it reads `--model=x` (a prompt may say anything); everything
 * after `--` is the prompt.
 */
export function modelArg(args = []) {
  let found = null;
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i]);
    if (a === '--') break;
    if (a === '--model') {
      found = args[i + 1] != null ? String(args[i + 1]) : null;
      i += 1;
    } else if (a.startsWith('--model=')) {
      found = a.slice('--model='.length);
    } else if (TAKES_VALUE.has(a)) {
      i += 1;
    }
  }
  return found;
}

/**
 * Whether Claude Code would know this id as a Claude model, with a window of its own: an alias,
 * a Claude id, or an id that carries one (anthropic/claude-opus-4-8, my-gateway/claude-opus-5-5).
 * Wider than `isClaudeModel` on purpose: a doubt keeps the model's own window.
 */
function carriesClaude(name) {
  return isClaudeModel(name) || /claude-/i.test(String(name || ''));
}

/** True when the user names a model on the command line themselves. */
function hasModelArg(args) {
  return modelArg(args) !== null;
}

/**
 * The rows the user put in /model themselves: `modelPicker.options` in their own
 * ~/.claude/settings.json and ANTHROPIC_CUSTOM_MODEL_OPTION in the shell. Our lineup replaces
 * the built-in one, and Claude Code takes the whole lineup from the highest settings source that
 * has one (ours, passed with --settings), so without this their rows would be gone. The file is
 * read, never written.
 */
export function ownPickerRows({ env = process.env } = {}) {
  const rows = [];
  const dir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
  try {
    const options = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).modelPicker.options;
    for (const o of Array.isArray(options) ? options : []) {
      if (!o || typeof o.model !== 'string' || !o.model.trim()) continue;
      const row = { model: o.model };
      for (const field of ['label', 'description', 'behavesAs']) if (typeof o[field] === 'string' && o[field]) row[field] = o[field];
      rows.push(row);
    }
  } catch { /* no file, no lineup of their own: nothing to keep */ }
  const custom = typeof env.ANTHROPIC_CUSTOM_MODEL_OPTION === 'string' ? env.ANTHROPIC_CUSTOM_MODEL_OPTION.trim() : '';
  if (custom) {
    rows.push({
      model: custom,
      label: env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME || custom,
      description: env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION || 'your own setting (ANTHROPIC_CUSTOM_MODEL_OPTION)',
    });
  }
  return rows;
}

/**
 * Own login mode (hyai run claude on a team that allows it): the user keeps their own Anthropic login
 * (claude.ai subscription or API key) and the router watches and routes per
 * kind of work. The router key travels ONLY in the x-hyai-key header, never as
 * the credential; the gateway hint headers carry the kind of work, which the
 * team's route order uses to decide what stays on the seat and what runs on
 * the router's own models. /model shows the user's own Claude models plus the team's rows.
 *
 * One exception: a router model left behind by an earlier `hyai run claude`.
 * Claude Code saves a /model choice as `model` in ~/.claude/settings.json, and
 * on the seat that router model went to the user's own login and every request
 * broke (12 Nov 2026). The file is never changed; this launch alone starts on
 * the account's default Claude model with `--model default`. A Claude model
 * saved there, or a --model the user passes, stays as it is.

 * Telemetry is the same as for every launch (`prepareLaunch`): to the same
 * router with the same key, whatever the login.
 */
/**
 * The own-login launch. `launchToken` (from POST /v1/route/launch, see router.js) goes in
 * x-hyai-key instead of the router key: Claude Code sends every ANTHROPIC_CUSTOM_HEADERS line on
 * its own startup call to https://api.anthropic.com/api/claude_cli/bootstrap as well, which never
 * passes the router (measured on Claude Code 2.1.325, 14 Nov 2026). A launch token is worth
 * nothing outside the router and stops after a week; the router key stays out of the session.
 * The launch id and organisation are sealed into the token, so no other x-hyai-* header is sent.
 * Without a token (a router older than 14 Nov 2026) the key goes as before.
 */
export function prepareSeatLaunch({ bin, baseUrl, key, launchToken = null, args = [], env = process.env, telemetry = null, cwd = process.cwd(), models = [], cacheDir = null, budgets, budgetFile, keepModel = false, mcp = null }) {
  const notes = [];
  const rest = { ...env };
  // Model variables from the shell that name a router model would send it to
  // the user's own login; Claude models in them stay.
  for (const name of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL']) {
    if (rest[name] && !isClaudeModel(rest[name])) {
      notes.push(`${name} named ${rest[name]}, a model your own Claude login does not have; it is left out of this session.`);
      delete rest[name];
    }
  }
  const modelArgs = [];
  // keepModel: a host that names the model on every turn itself (T3 Code) needs no reset.
  if (!keepModel && !hasModelArg(args) && !rest.ANTHROPIC_MODEL) {
    const saved = savedModel({ env, cwd });
    // A saved team row still on the team's list works on the seat (the router serves it).
    if (saved && !isClaudeModel(saved) && !models.some((m) => m && m.id === saved)) {
      modelArgs.push('--model', 'default');
      notes.push(`Claude Code last saved ${saved}, a router model; this session starts on your account's default Claude model. /model picks another.`);
    }
  }
  // A router key in a credential variable would be refused by the router's
  // leak guard; the user's own sk-ant credentials stay untouched.
  for (const name of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
    if (rest[name] && /^(hyr-|hyai-)/.test(rest[name])) {
      delete rest[name];
      notes.push(`${name} held a router key; it is left out so your own Anthropic login is used.`);
    }
  }
  const credential = launchToken || key;
  const otel = claudeEnv(telemetry, { key: credential });
  for (const note of telemetryNotes(telemetry)) notes.push(note);
  // The launch id is what joins the agent's spans to the requests they billed,
  // so it travels on the same header lines as the key.
  const ours = launchToken ? `x-hyai-key: ${launchToken}` : [`x-hyai-key: ${key}`, correlationHeaders(telemetry)].filter(Boolean).join('\n');
  // /model keeps Claude's own models and adds the team's rows under them: the router serves a
  // team row on the team's models, a Claude model on the own login (13 Nov 2026).
  const picker = buildConfig({ baseUrl, models: models.filter((m) => m && m.id !== 'hyai/auto'), autopilot: models.find((m) => m && m.id === 'hyai/auto') || null }).picker;
  const customStatus = hasStatusLine(env, cwd, args);
  const configFile = writePicker(cacheDir, 'seat-settings.json', picker.map((r) => withBudget(r, budgets)), false,
    budgetFile || budgets?.length ? statusLine(customStatus) : {});
  const settingsArgs = configFile ? ['--settings', configFile] : [];
  if (configFile) notes.push(`/model shows your Claude models and ${picker.length} of the team's; a team model runs on the team's models.`);
  return {
    command: bin,
    args: [...settingsArgs, ...mcpArgs(mcp), ...modelArgs, ...args],
    env: {
      ...rest,
      // The gateway takes the launch token like the key: the router key stays out of the session.
      ...(mcp && mcp.url ? { [MCP_KEY_ENV]: credential } : {}),
      ANTHROPIC_BASE_URL: anthropicBase(baseUrl),
      // Headers merge with any the user set themselves, one per line.
      ANTHROPIC_CUSTOM_HEADERS: joinHeaders(rest.ANTHROPIC_CUSTOM_HEADERS, ours),
      // Off by default behind a custom base URL; the router's route order
      // reads these to tell main work from background, subagents, compaction.
      CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1',
      ...otel,
    },
    configFile,
    customStatus,
    notes,
  };
}

/**
 * Both lanes on a Blast seat (16 Dec 2026): someone with a seat and a Claude login of their own
 * sees both in one session, and the seat's fast lane takes over when that login's limit is
 * reached. Claude Code runs on the person's own Claude login, with the lane relay
 * (lane-relay.js) as its address. /model keeps Claude's own models and adds the seat's rows
 * under them; a seat row runs on the seat, a Claude model on the own login, and when that
 * login's limit is reached the relay goes on on the seat.
 *
 * The router key is nowhere in Claude Code's launch: the relay adds it, only to a request for the
 * seat. What Claude Code sends the relay is its own login and the relay header (no secret: it only
 * keeps other programs off the relay, with the check on the user at the other end).
 *
 * `relay`: { base, token, stateFile }; `picker`: the seat's rows; `seatModel`: the seat's main model;
 * `context`: the seat's served window. CLAUDE_CODE_MAX_CONTEXT_TOKENS sizes an id Claude Code does
 * not know and leaves a Claude model's own window alone (code.claude.com/docs/en/model-config,
 * 16 Dec 2026), so a switch to the seat compacts in time and Claude keeps its 1M.
 */
export function prepareLaneLaunch({ bin, relay, picker = [], seatModel = null, context = null, args = [], env = process.env, cacheDir = null, cwd = process.cwd(), mcp = null, toolBudget = false }) {
  const notes = [];
  // The quick wins (launch-profile.js): hint headers for the seat, never the attribution of the
  // person's own Claude traffic; the watchdog, since every lane launch is on a seat.
  const profile = claudeProfile({ env, cwd, router: false, seat: true, toolBudget });
  const rest = { ...env };
  // The router key stays with hyai and the relay: Claude Code here runs on the own login.
  delete rest.HYAI_API_KEY;
  // A router key in a credential variable would win over the own login; an Anthropic one stays.
  for (const name of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
    if (rest[name] && /^(hyr-|hyai-)/.test(rest[name])) delete rest[name];
  }
  const seatIds = picker.map((o) => o.model);
  const usable = (m) => isClaudeModel(m) || seatIds.includes(m);
  // Model variables that name a model neither lane has would send it nowhere.
  for (const name of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) {
    if (rest[name] && !usable(rest[name])) {
      notes.push(`${name} named ${rest[name]}, a model neither your Claude login nor your seat has; it is left out of this session.`);
      delete rest[name];
    }
  }
  const modelArgs = [];
  if (!hasModelArg(args) && !rest.ANTHROPIC_MODEL) {
    const saved = savedModel({ env, cwd });
    if (saved && !usable(saved)) {
      modelArgs.push('--model', 'default');
      notes.push(`Claude Code last saved ${saved}, a router model; this session starts on your Claude account's default model. /model picks another.`);
    }
  }
  let settingsArgs = [];
  if (cacheDir) {
    const file = launchFile(path.join(cacheDir, 'claude'), 'lane-settings.json');
    // The status line says which lane the session is on: your Claude, or the seat's fast lane until the reset.
    const settings = {
      modelPicker: { options: picker, replaceBuiltInOptions: false },
      ...(relay.stateFile ? statusLine(hasStatusLine(env, cwd, args), relay.stateFile) : {}),
      ...profile.settings,
    };
    writeLaunchFile(file, `${JSON.stringify(settings, null, 2)}\n`);
    settingsArgs = ['--settings', file];
  }
  const headers = joinHeaders(rest.ANTHROPIC_CUSTOM_HEADERS, `x-hyai-relay: ${relay.token}`);
  notes.push(...profile.notes);
  return {
    command: bin,
    args: [...settingsArgs, ...mcpArgs(mcp), ...modelArgs, ...args],
    env: {
      ...rest,
      ...profile.env,
      ANTHROPIC_BASE_URL: relay.base,
      ANTHROPIC_CUSTOM_HEADERS: headers,
      ...(context && rest.CLAUDE_CODE_MAX_CONTEXT_TOKENS === undefined ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(context) } : {}),
    },
    notes,
    seatModel,
  };
}

/**
 * The router launch: Claude Code on the team's models with the router key.
 *
 * `voice` (when the voice bridge runs, see voice-bridge.js): { proxyUrl, caFile, token, routerHost }.
 * Then the session's credential is the launch token as CLAUDE_CODE_OAUTH_TOKEN instead of the key
 * as ANTHROPIC_AUTH_TOKEN, which is what makes Claude Code offer /voice; it still sends every
 * request to ANTHROPIC_BASE_URL, the router, which takes the token like the key. HTTPS_PROXY
 * points at the bridge, which keeps all of api.anthropic.com on this machine and hands the
 * dictation socket to the router; NO_PROXY keeps the router itself off the bridge.
 *
 * `oneModel` is false for a host that names the model per thread itself (T3 Code).
 */
export function prepareLaunch({ bin, config, key, args = [], env = process.env, cacheDir, telemetry = null, voice = null, oneModel = true, mcp = null, toolBudget = false, cwd = process.cwd(), budgets, budgetFile, modelOrder, subagentModels = false, models = [], targets = {}, platform = process.platform }) {
  const notes = [];
  // The quick wins (launch-profile.js): the launch profile on the router, the watchdog on a seat,
  // the tool output budgets when tool_budget says so.
  const profile = claudeProfile({ env, cwd, router: true, seat: Boolean(telemetry && telemetry.session), toolBudget, args, platform });
  // An Anthropic key in the shell would win over the token and send the
  // session to the wrong place with the wrong credential.
  const { ANTHROPIC_API_KEY: dropped, ...rest } = env;
  if (dropped) notes.push('ANTHROPIC_API_KEY was set in this shell. It is left out of this session so the router key is used.');
  if (voice) {
    // Any of these would switch the OAuth sign-in, and /voice with it, off again.
    delete rest.ANTHROPIC_AUTH_TOKEN;
    delete rest.CLAUDE_CODE_OAUTH_TOKEN;
  }

  // The picker goes in a settings file of our own, in the hyai cache, passed
  // with --settings. The user's ~/.claude is not touched, and it holds no key.
  const team = Array.isArray(config.picker) ? config.picker : [];
  // The team's rows first, then the rows the user configured themselves, every model once.
  const own = cacheDir || oneModel ? ownPickerRows({ env }) : [];
  // On a seat (24 Dec 2026) the row says so: Claude Code's header shows the row's label followed by
  // "API Usage Billing", which nothing turns off, so the label tells it is the prepaid seat.
  const onSeat = Boolean(telemetry && telemetry.session);
  const picker = team.map((r) => withBudget(onSeat ? seatRow(r) : r, budgets));
  for (const row of team.length > 0 ? own : []) {
    if (!picker.some((o) => o.model === row.model)) picker.push(row);
  }

  // --model with a team model: the session is on that model, so its window, the sonnet and
  // opus slots (subagents, the Default row) and the subagent model follow it. Any other name
  // (an alias, a typo) is Claude Code's to resolve and changes nothing here.
  const named = modelArg(args);
  const asked = named && team.some((o) => o.model === named) ? named : null;
  const main = asked || config.model;
  // A host where every thread picks its own model (T3 Code, `oneModel: false`) gets no window
  // and no 1M switch: one model's window refused the first prompt on a smaller pick (measured).
  const windows = config.contexts instanceof Map ? config.contexts : new Map();
  const context = !oneModel ? null : asked ? windows.get(asked) || null : config.context;
  // An id Claude Code does not know is shown and sized as a [1m] variant on the Default row,
  // and a [1m] id ignores a smaller CLAUDE_CODE_MAX_CONTEXT_TOKENS. The switch stops both. It
  // also cuts a real Claude model with a 1M window to 200k, so it stays off whenever the
  // session can reach one: the --model given, a team row, a row of the user's own.
  const claudeInReach = [named, main, ...team.map((o) => o.model), ...own.map((o) => o.model)].some(carriesClaude);
  const small1m = Boolean(context) && context < 1_000_000 && !claudeInReach;

  const customStatus = hasStatusLine(env, cwd, args);
  // Written on every launch that has something to say in it: the picker, or a tool budget.
  // An uncapped launch has no local snapshot. Calling last on each redraw would poll the router.
  const status = statusLine(customStatus || (!budgetFile && budgets?.length === 0));
  // A seat session with no line of its own and none for a budget says it is prepaid (24 Dec 2026:
  // Claude Code's header says "API Usage Billing" for every sign-in that is not a claude.ai
  // subscription, and nothing turns that off).
  // (writePicker keeps the budget's line only next to a picker).
  const seatStatus = !customStatus && !(status.statusLine && picker.length) && telemetry && telemetry.session ? SEAT_STATUS : {};
  const configFile = writePicker(cacheDir, 'settings.json', picker, true, status, { ...profile.settings, ...seatStatus });
  const settingsArgs = configFile ? ['--settings', configFile] : [];
  notes.push(...profile.notes);

  // Telemetry goes to the router the session talks to, so it is exactly the
  // traffic that router is there for. Claude Code's own traffic is not: with
  // telemetry on and nothing else set, Claude Code 2.1.328 still called
  // api.anthropic.com (GET /api/directory/server-urls and POST
  // /api/event_logging/v2/batch) next to the router. With
  // CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC it called nobody else, and the
  // router still got its traces, metrics and logs (measured 19 Nov 2026), so it
  // is set on every router launch. With voice the bridge answers
  // api.anthropic.com on this machine already, and the switch stays as it was
  // so it cannot take /voice with it. A value in the shell wins.
  const otel = claudeEnv(telemetry, { key });
  const quiet = !voice || !(telemetry && telemetry.on);
  const headers = correlationHeaders(telemetry);
  for (const note of telemetryNotes(telemetry)) notes.push(note);
  const customHeaders = joinHeaders(rest.ANTHROPIC_CUSTOM_HEADERS, headers);
  delete rest.ANTHROPIC_CUSTOM_HEADERS;

  const choices = subagentModels && !rest.CLAUDE_CODE_SUBAGENT_MODEL
    ? claudeChoices(models, args, targets, budgets, modelOrder) : [];
  return {
    command: bin,
    args: [...settingsArgs, ...mcpArgs(mcp), ...choices, ...args],
    env: {
      ...(quiet ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } : {}),
      ...rest,
      ...profile.env,
      ...(mcp && mcp.url ? { [MCP_KEY_ENV]: key } : {}),
      ANTHROPIC_BASE_URL: config.baseUrl,
      ...(voice ? voiceEnv(rest, voice, config) : { [KEY_ENV]: key }),
      ...(customHeaders ? { ANTHROPIC_CUSTOM_HEADERS: customHeaders } : {}),
      ANTHROPIC_MODEL: main,
      ANTHROPIC_SMALL_FAST_MODEL: config.smallModel,
      ANTHROPIC_DEFAULT_OPUS_MODEL: main,
      ANTHROPIC_DEFAULT_SONNET_MODEL: main,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: config.smallModel,
      ...(!subagentModels && !rest.CLAUDE_CODE_SUBAGENT_MODEL ? { CLAUDE_CODE_SUBAGENT_MODEL: main } : {}),
      // A window or a 1M switch the user set in the shell themselves is kept.
      ...(context && rest.CLAUDE_CODE_MAX_CONTEXT_TOKENS === undefined ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(context) } : {}),
      ...(small1m && rest.CLAUDE_CODE_DISABLE_1M_CONTEXT === undefined ? { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' } : {}),
      ...otel,
    },
    configFile,
    customStatus,
    notes,
  };
}

/**
 * The variables that carry a router session with voice: the token, the bridge, its CA. On the
 * OAuth token Claude Code's auto mode first asks for Sonnet 5 as its permission classifier, which
 * the router does not serve (a 404 row per session, measured 14 Nov 2026), so it is pointed at the
 * session's model unless the user chose one.
 */
function voiceEnv(env, voice, config) {
  const noProxy = [env.NO_PROXY || env.no_proxy, voice.routerHost, 'localhost', '127.0.0.1'].filter(Boolean).join(',');
  return {
    CLAUDE_CODE_OAUTH_TOKEN: voice.token,
    HTTPS_PROXY: voice.proxyUrl,
    https_proxy: voice.proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NODE_EXTRA_CA_CERTS: voice.caFile,
    ...(env.CLAUDE_CODE_AUTO_MODE_MODEL ? {} : { CLAUDE_CODE_AUTO_MODE_MODEL: config.model }),
  };
}

/**
 * The user's own custom headers are kept and ours added under them. x-hyai-* lines from the shell
 * are an outer hyai session's (its launch token), never meant for this router, and so are its
 * x-blast-session and x-blast-machine (its Blast session, never this one's). Any other header is the user's and stays.
 */
function joinHeaders(existing, ours) {
  const theirs = String(existing || '').split('\n').filter((l) => l.trim() && !/^\s*(x-hyai-|x-blast-(session|machine)\s*:)/i.test(l));
  return [...theirs, ...(ours ? [ours] : [])].join('\n') || null;
}
