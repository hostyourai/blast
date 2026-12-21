import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { configDir, configFile } from './paths.js';
import { terminalText } from './format.js';
import { UserError } from './errors.js';
import { normaliseEndpoint, normaliseRouterUrl } from './routers.js';
import { collectorUrlProblem } from './telemetry.js';

export const DEFAULT_BASE_URL = 'https://hostyourai.com/api/v1';
export const DEFAULT_AGENT = 'opencode';

// One trusted snapshot per command. No shell variable can supply it.
export const ORGANISATION = Symbol('organisation');

/** A copy of the shell. Windows can list Path but answer PATH; a plain copy would lose it. */
export function copyShell(source) {
  const env = { ...source };
  if (source.PATH !== undefined) env.PATH = source.PATH;
  return env;
}

export function looksLikeCredential(value) {
  // The router's board and MCP credential prefixes, plus device and setup tokens.
  return /\b(?:(?:hyai-rt|hy[rdstl]|hyst|[spr]k|glpat|gldt|glrt|xox[abprs]|xapp)-|(?:gh[pousr]|github_pat|[spr]k_live)_|Bearer\s+)/i.test(value)
    || /\b(?:AKIA|ASIA|AIza|ya29\.|eyJ)[\w.-]+/.test(value);
}

export function validTeam(value) {
  return terminalText(value) === value && [...value].length <= 100 && !looksLikeCredential(value);
}

export function checkLock(env, key, value) {
  const policy = env[ORGANISATION];
  if (policy?.locked.includes(key) && value !== policy.values[key]) {
    throw new UserError(`Your organisation manages ${key}.`);
  }
}

// The keys a user may read and write with `hyai config`. The stored router key
// is deliberately not one of them: it never travels through this path.
//
// Telemetry is on for every agent hyai starts; the telemetry_* keys are how an
// organisation shapes it for a fleet (a settings file beats asking 300
// engineers to remember anything). telemetry_content is deliberately a
// separate key and defaults to off, so reporting never carries prompts by
// accident. The seat_* names of 0.10 and 0.11 are still read as aliases.
export const SETTING_KEYS = [
  'model',
  'small_model',
  'subagent_models',
  'base_url',
  'team',
  'agent',
  'telemetry',
  'telemetry_content',
  'org',
  'environment',
  'telemetry_url',
  'pay_as_you_go_fallback',
  'endpoint',
  'tool_budget',
];

/** The settings that are a switch: on or off, nothing else. */
const ON_OFF = ['pay_as_you_go_fallback', 'tool_budget'];

/** Old names (0.10, 0.11) and what they mean now; read, never written. */
export const SETTING_ALIASES = {
  seat: 'telemetry',
  seat_content: 'telemetry_content',
  seat_org: 'org',
  seat_environment: 'environment',
  seat_telemetry_url: 'telemetry_url',
};

// What each setting does, shown by `hyai config` and `hyai help`.
export const SETTING_HELP = {
  model: [
    'The model hyai code starts on, for example zai-org/GLM-5.3, or hyai/auto',
    'to let the router pick per request. Not set: the best warm model.',
    'The models you can use: hyai models',
  ],
  subagent_models: ['Let Claude Code and Codex subagents choose a team model (on or off, default off).'],
  small_model: [
    'The model the agent uses for small jobs such as session titles.',
    'Not set: a fast model from the small model list.',
  ],
  base_url: [
    'The router address (endpoint) hyai and the agent talk to; your key is',
    `sent here. Default ${DEFAULT_BASE_URL}. For a router of your own`,
    'give its address; its root or /ui page works too. HYAI_BASE_URL wins.',
  ],
  team: ['The team name or ID to request at the next browser sign-in.'],
  agent: [
    'The agent hyai starts: opencode (default), codex, chatgpt (macOS), claude, claude-desktop (macOS), pi, hermes, agy, deepseek, conductor (macOS) or t3 (T3 Code).',
    'Bare blast and blast -c start it too; not set, blast starts the first installed of',
    'claude, codex, opencode, pi, hermes and t3. A run <agent> wins for that session.',
    'You install the agent yourself.',
  ],
  telemetry: [
    'Every agent hyai starts reports what it did (sessions, tools, tokens,',
    'no prompts) to the router it talks to, with the same key, so it all ends',
    'up in one export the router normalises. Default on; off switches it off.',
  ],
  telemetry_content: [
    'What the telemetry carries of the conversation itself: off (default),',
    'prompts, tools or full. Deliberately separate from telemetry: reporting',
    'never carries prompts unless this says so, and the router drops them.',
  ],
  org: [
    'The organisation these sessions belong to. The agent cannot know it, so',
    'it is added here and travels as an attribute and a request header.',
  ],
  environment: [
    'Which environment this runs in, for example laptop or ci. Not set:',
    'absent from the export.',
  ],
  telemetry_url: [
    'Where the telemetry goes, if not the router at base_url. Only for a',
    'collector of your own, over https; your router key is not sent there.',
    'The signal path (/v1/traces) is added for you.',
  ],
  pay_as_you_go_fallback: [
    'Under blast without a Blast seat: on lets a session start pay as you go',
    'from your credits. Never for a seat holder or a seat that cannot be looked up.',
    'Off (default): the session stops and says why. --pay-as-you-go does it once.',
  ],
  tool_budget: [
    'Caps on what a tool hands back to the model (Bash output, MCP output, a',
    'file read): on or off. Unset it is on for Blast seat sessions only, while',
    'its effect on cost and solved tasks is measured.',
  ],
  endpoint: [
    'An OpenAI-compatible endpoint of your own (a local Ollama, for example):',
    'sessions start there, with its own key or none on this machine, no seat',
    'and no telemetry. Set it with hyai login --endpoint <url>; hyai login undoes it.',
  ],
};

const DEFAULTS = {
  model: null,
  small_model: null,
  subagent_models: 'off',
  base_url: DEFAULT_BASE_URL,
  agent: DEFAULT_AGENT,
  telemetry: 'on',
  telemetry_content: 'off',
  org: null,
  environment: null,
  telemetry_url: null,
  pay_as_you_go_fallback: 'off',
  endpoint: null,
  tool_budget: null,
};

/** Reads a whole per-user file (the settings unless another is named). A missing file is an empty object. */
export function readFile(env = process.env, file = configFile(env)) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new UserError(`Cannot read ${file}: ${err.message}`);
  }
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    throw new UserError(`${file} is not valid JSON. Fix it or remove it and run "hyai login" again.`);
  }
}

/**
 * Writes a whole per-user file (the settings unless another is named): directory 0700, file
 * 0600, through a temporary file that is newly made (never one somebody put there) and renamed.
 * A config.json that is a link (dotfiles) stays a link: the file behind it is written.
 */
export function writeFile(data, env = process.env, file = configFile(env)) {
  const dir = configDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  writeAtomic(linkTarget(file), `${JSON.stringify(data, null, 2)}\n`);
}

/** Replace a private file in an existing directory without exposing a partial write. */
export function writeAtomic(target, text, mode = 0o600) {
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, text);
      fs.fchmodSync(fd, mode);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** The file a link points at, or the path itself when it is no link. */
function linkTarget(file) {
  try {
    if (!fs.lstatSync(file).isSymbolicLink()) return file;
  } catch {
    return file;
  }
  try {
    return fs.realpathSync(file);
  } catch {
    // a link to a file that is not there yet
    return path.resolve(path.dirname(file), fs.readlinkSync(file));
  }
}

/** The current name of a setting: an old name (0.10, 0.11) maps to its new one. */
export function resolveSettingKey(key) {
  return SETTING_ALIASES[key] || key;
}

export function assertSettingKey(key) {
  if (!SETTING_KEYS.includes(resolveSettingKey(key))) {
    throw new UserError(`Unknown setting "${key}". Settings are: ${SETTING_KEYS.join(', ')}.`);
  }
}

/**
 * The agent the person or the organisation chose, or null. loadSettings fills in the default
 * (opencode) for everyone; that is no choice, and blast picks an installed agent then.
 */
export function explicitAgent(env = process.env) {
  const { settings, sources } = settingsWithSources(env);
  return sources.agent ? settings.agent.trim() || null : null;
}

export function loadSettings(env = process.env) {
  return settingsWithSources(env).settings;
}

export function settingsWithSources(env, router = null) {
  const stored = readFile(env);
  const policy = env[ORGANISATION];
  const settings = { ...DEFAULTS, ...policy?.values };
  const sources = {};
  for (const key of Object.keys(policy?.values || {})) sources[key] = 'organisation';
  // A file written by 0.10 or 0.11 still has the seat_* names; they count
  // unless the new name is set next to them.
  for (const [old, now] of Object.entries(SETTING_ALIASES)) {
    if (typeof stored[old] === 'string' && stored[old] !== '' && !(typeof stored[now] === 'string' && stored[now] !== '')) settings[now] = stored[old];
  }
  for (const key of SETTING_KEYS) {
    if (typeof stored[key] === 'string' && stored[key] !== '') {
      if (key === 'team' && !validTeam(stored[key])) continue;
      settings[key] = stored[key];
      sources[key] = key === 'base_url' && stored[key] === policy?.values[key] ? 'personal, also organisation default' : 'personal';
    }
  }
  if (policy?.profileBase) {
    settings.base_url = policy.profileBase;
    sources.base_url = 'personal';
  }
  if (router !== null) {
    settings.base_url = normaliseRouterUrl(router);
    checkLock(env, 'base_url', settings.base_url);
    sources.base_url = '--router';
  } else if (env.HYAI_BASE_URL) {
    sources.base_url = 'HYAI_BASE_URL';
    // The same address forms as hyai login --router: the root or /ui of a router works too.
    try {
      settings.base_url = normaliseRouterUrl(env.HYAI_BASE_URL);
    } catch {
      settings.base_url = env.HYAI_BASE_URL;
    }
  }
  for (const key of policy?.locked || []) {
    settings[key] = policy.values[key];
    sources[key] = 'organisation, locked';
  }
  settings.base_url = normaliseBaseUrl(settings.base_url);
  return { settings, sources };
}

export function sourceLabel(env, sources, key) {
  return env[ORGANISATION]?.values[key] ? ` (${sources[key]})` : '';
}

export function reportOrganisation(env, write) {
  const policy = env[ORGANISATION];
  if (!policy || policy.problem) return;
  const { settings, sources } = settingsWithSources(env);
  for (const key of Object.keys(policy.values)) {
    write(`${key} = ${settings[key]}${sourceLabel(env, sources, key)}`);
  }
}

export function getSetting(key, env = process.env) {
  assertSettingKey(key);
  return loadSettings(env)[resolveSettingKey(key)];
}

export function setSetting(key, value, env = process.env) {
  assertSettingKey(key);
  key = resolveSettingKey(key);
  checkLock(env, key);
  if (typeof value !== 'string' || value.trim() === '') {
    throw new UserError(`Give a value: hyai config set ${key} <value>`);
  }
  let clean = value.trim();
  if (key === 'team' && !validTeam(clean)) throw new UserError('Give a team name or ID without credentials.');
  if (key === 'subagent_models' && !['on', 'off'].includes(clean)) throw new UserError('Set subagent_models to on or off.');
  // The same address forms as hyai login --router: the root or /ui of a router works too.
  if (key === 'base_url') clean = normaliseRouterUrl(clean);
  if (key === 'endpoint') clean = normaliseEndpoint(clean);
  if (ON_OFF.includes(key) && !['on', 'off'].includes(clean.toLowerCase())) {
    throw new UserError(`${key} is on or off.`);
  }
  if (ON_OFF.includes(key)) clean = clean.toLowerCase();
  if (key === 'telemetry_url') {
    const problem = collectorUrlProblem(clean);
    if (problem) throw new UserError(`${problem}.`);
  }
  const data = readFile(env);
  data[key] = clean;
  writeFile(data, env);
  return clean;
}

export function unsetSetting(key, env = process.env) {
  assertSettingKey(key);
  key = resolveSettingKey(key);
  checkLock(env, key);
  const data = readFile(env);
  // Unsetting the new name also clears the old one, or the alias would come back.
  for (const [old, now] of Object.entries(SETTING_ALIASES)) if (now === key) delete data[old];
  delete data[key];
  writeFile(data, env);
}

/**
 * The router key is sent to this address, so it has to be a real URL, and
 * plain http is only accepted for a local address (tests, a local proxy).
 */
export function normaliseBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    // Never the value itself (review of 17 Dec 2026): it can hold a password.
    throw new UserError('base_url is not a valid URL. For example: https://hostyourai.com/api/v1');
  }
  if (url.username || url.password) throw new UserError('base_url holds no user or password: the key is stored on its own (hyai login).');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new UserError('base_url must start with https:// (http:// is only accepted for localhost).');
  }
  return value.replace(/\/+$/, '');
}
