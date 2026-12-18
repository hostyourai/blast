import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { homeDir } from '../paths.js';
import { correlationMap } from '../telemetry.js';
import { startPassthroughRelay } from '../router-relay.js';
import { probeEnv } from '../probe-env.js';

// Adapter for Antigravity CLI (agy).
//
// Endpoint contracts:
//   - Personal Google Account passthrough mode (default when allowed by launch-mode and no
//     non-Gemini router model is requested via --model):
//       * startSession runs a loopback relay forwarding to <router>/v1/agy with x-hyai-key
//         while preserving agy's Authorization: Bearer <oauth> header
//       * CLOUD_CODE_URL points at http://127.0.0.1:<port>
//       * no --settings '{"modelProvider":"gemini"}', no GOOGLE_GEMINI_BASE_URL, no GEMINI_API_KEY
//   - Router-model mode (when own-account mode is off/eu_only or --model <router-model>):
//       * GOOGLE_GEMINI_BASE_URL points at <router>/v1/gemini so agy appends /v1beta/models/...
//       * GEMINI_API_KEY holds the router key, which agy sends as x-goog-api-key
//       * --settings '{"modelProvider":"gemini"}' switches agy to API key mode for this session only
//
// In both modes, ~/.gemini/antigravity-cli/settings.json is never mutated.

export const id = 'agy';
export const displayName = 'Antigravity CLI';
export const KEY_ENV = 'GEMINI_API_KEY';
// A Blast seat needs its session's name on every request (blast.js); agy on the router has no
// relay that adds it, so a launch with a seat stops unless pay as you go is wanted (code.js).
export const carriesSeat = false;

export const installHint = [
  'Antigravity CLI (agy) is not installed. Install it and ensure `agy` is on your PATH.',
  'Then run this command again. To use a binary in another place, set HYAI_AGENT_BIN to its path.',
].join('\n');

const BIN_NAME = process.platform === 'win32' ? 'agy.cmd' : 'agy';

const AGY_COMMANDS = new Set([
  'acp', 'agent', 'agents', 'changelog', 'conversations', 'help', 'install',
  'login', 'logout', 'mcp', 'mic-serve', 'models', 'plugin', 'plugins',
  'remote-control', 'update', 'usage',
]);

const OWN_MODEL = ['--model'];
const OWN_SETTINGS = ['--settings'];
const OWN_SESSION = ['-c', '--continue', '-r', '--conversation', '--resume'];
const NO_SESSION = ['--help', '-h', '--version', '-v'];
const GEMINI_SESSION_SETTINGS = '{"modelProvider":"gemini"}';

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Path of the agy binary, or null. HYAI_AGENT_BIN wins, then PATH. */
export function findBinary(env = process.env) {
  if (env.HYAI_AGENT_BIN) return isExecutable(env.HYAI_AGENT_BIN) ? env.HYAI_AGENT_BIN : null;
  for (const dir of (env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, BIN_NAME);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** Parses a version string from `agy --version` output, or null. */
export function parseVersion(text) {
  const first = String(text || '').split('\n').map((line) => line.trim()).find(Boolean) || '';
  if (!first) return null;
  const match = first.match(/(\d+\.\d+\.\d+(?:[-+][^\s]+)?)/);
  return match ? match[1] : first;
}

/** Version string of the binary, or null when it does not answer. */
export function version(bin) {
  const res = spawnSync(bin, ['--version'], { env: probeEnv(), encoding: 'utf8', timeout: 20000 });
  if (res.status !== 0) return null;
  return parseVersion(`${res.stdout || ''}\n${res.stderr || ''}`);
}

/** The router's Gemini-protocol base URL (<origin>/v1/gemini or <prefix>/v1/gemini). */
export function geminiBase(baseUrl) {
  return `${String(baseUrl).replace(/\/+$/, '').replace(/\/v1(\/(gemini|agy))?$/i, '')}/v1/gemini`;
}

/** The router's agy passthrough base URL (<origin>/v1/agy or <prefix>/v1/agy). */
export function agyBase(baseUrl) {
  return `${String(baseUrl).replace(/\/+$/, '').replace(/\/v1(\/(gemini|agy))?$/i, '')}/v1/agy`;
}

/** Computes the Gemini endpoint and default model for this launch. */
export function buildConfig({ baseUrl, models = [], autopilot = null, model, smallModel }) {
  const chosen = model || (models[0] && models[0].id) || (autopilot && autopilot.id) || null;
  return {
    baseUrl: geminiBase(baseUrl),
    model: chosen,
    smallModel: smallModel || chosen,
  };
}

/** Reads ~/.gemini/antigravity-cli/settings.json without modifying it, or returns null. */
export function readSettings(env = process.env) {
  const file = path.join(homeDir(env), '.gemini', 'antigravity-cli', 'settings.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function flagsOf(args) {
  const end = args.indexOf('--');
  return end === -1 ? args : args.slice(0, end);
}

function hasFlag(args, names) {
  return flagsOf(args).some((a) => names.some((n) => a === n || String(a).startsWith(`${n}=`)));
}

function isNonSession(args = []) {
  return (args.length > 0 && AGY_COMMANDS.has(args[0])) || hasFlag(args, NO_SESSION);
}

/** The model named on the command line (--model <m> or --model=<m> before --), or null. */
export function modelArg(args = []) {
  let found = null;
  const flags = flagsOf(args);
  for (let i = 0; i < flags.length; i += 1) {
    const a = String(flags[i]);
    if (a === '--model') {
      found = flags[i + 1] != null ? String(flags[i + 1]) : null;
      i += 1;
    } else if (a.startsWith('--model=')) {
      found = a.slice('--model='.length);
    }
  }
  return found;
}

/** True for a Google Gemini model id served by a personal Google account. */
export function isGeminiModel(name) {
  const m = String(name || '').trim().toLowerCase();
  if (!m) return false;
  return /^(models\/)?gemini-[a-z0-9._-]+$/.test(m);
}

/** True when the user explicitly requested a non-Gemini router model via --model. */
export function wantsRouterMode(args = []) {
  const m = modelArg(args);
  return Boolean(m) && !isGeminiModel(m);
}

/** Arguments for agy in router-model mode: prepends session-only --settings and --model. */
export function sessionArgs(args = [], { model = null } = {}) {
  if (isNonSession(args)) return [...args];
  const prefix = [];
  if (!hasFlag(args, OWN_SETTINGS)) prefix.push('--settings', GEMINI_SESSION_SETTINGS);
  const needsModel = Boolean(model) && !String(model).startsWith('-') && !hasFlag(args, [...OWN_MODEL, ...OWN_SESSION]);
  if (needsModel) prefix.push('--model', model);
  return [...prefix, ...args];
}

/** Starts the loopback passthrough relay in personal-account mode; returns null in router mode. */
export async function startSession({ baseUrl, config, key, args = [], telemetry = null, mode = 'seat', relayImpl = startPassthroughRelay }) {
  if (mode === 'router' || isNonSession(args)) return null;
  return relayImpl({
    baseUrl: agyBase(baseUrl || (config && config.baseUrl)),
    key,
    headers: correlationMap(telemetry),
  });
}

/** Prepares agy in personal Google Account passthrough mode using CLOUD_CODE_URL. */
export function prepareSeatLaunch({ bin, args = [], env = process.env, relay = null }) {
  const notes = [];
  const rest = { ...env };
  if (rest.GOOGLE_GEMINI_BASE_URL) delete rest.GOOGLE_GEMINI_BASE_URL;
  if (rest.GEMINI_API_KEY && /^(hyr-|hyai-)/.test(rest.GEMINI_API_KEY)) {
    delete rest.GEMINI_API_KEY;
    notes.push('GEMINI_API_KEY held a router key; it is left out so your own Google account login is used.');
  }
  return {
    command: bin,
    args: [...args],
    env: {
      ...rest,
      ...(relay && relay.base ? { CLOUD_CODE_URL: relay.base } : {}),
    },
    configFile: null,
    notes,
  };
}

/** Prepares the agy launch environment and arguments without mutating user settings. */
export function prepareLaunch({ bin, config, key, args = [], env = process.env, relay = null }) {
  if (relay && relay.base) return prepareSeatLaunch({ bin, args, env, relay });
  return {
    command: bin,
    args: sessionArgs(args, { model: config.model }),
    env: {
      ...env,
      GOOGLE_GEMINI_BASE_URL: config.baseUrl,
      [KEY_ENV]: key,
    },
    configFile: null,
    notes: [],
  };
}
