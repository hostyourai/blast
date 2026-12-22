import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { executable, homeDir } from '../paths.js';
import { correlationMap } from '../telemetry.js';
import { VERSION } from '../version.js';
import { probeEnv } from '../probe-env.js';
import { UserError } from '../errors.js';
import * as pi from './pi.js';

// Adapter for omp (oh-my-pi, https://github.com/can1357/oh-my-pi, @oh-my-pi/pi-coding-agent, MIT),
// a coding agent forked from Pi that has moved far from it. It runs on Bun, the binary
// is `omp`, and its agent directory is ~/.omp/agent.
//
// What this relies on, read in omp's source and docs (19.8.9, 22 Dec 2026):
//   - `omp -e <file>` loads an extension for this process only, next to the user's own, and
//     `pi.registerProvider(name, config)` in it adds a provider (the same shape as Pi's); the
//     provider takes `baseUrl`, `api: "openai-completions"`, `apiKey` (a literal or a bare
//     environment variable name; "$NAME" is sent as it is), `headers` and `models`
//   - a model row is `{ id, name, reasoning, thinking, input, cost, contextWindow, maxTokens }`; omp
//     has no Pi `thinkingLevelMap`: `thinking: { mode: "effort", efforts, effortMap }` lists the
//     levels the source takes and the value it is sent as (`reasoning_effort`)
//   - `--model <provider>/<id>` picks the start model for this run without saving it
//   - `--version` prints `omp/<version>`
//   - omp's own subcommands (cli-commands.ts) start no session
//
// This is the launch off a seat: omp on the user's own setup (config, models, extensions, MCP
// servers, logins, sessions), the router added for the session by an extension file hyai writes in its
// own cache and removes when omp ends. Nothing is written into ~/.omp. The key is in no file: the
// extension reads it from omp's environment. A Blast seat is not carried yet:
// `carriesSeat = false` stops that launch with one line that points at --pay-as-you-go.

export const id = 'omp';
export const displayName = 'omp';

/** hyai code stops a Blast seat launch for omp until a seat launch closes omp as far as its own settings go. */
export const carriesSeat = false;

/**
 * The version hyai code was last tested against end to end: 19.8.9 answered a real turn on a local
 * stand-in for the router (22 Dec 2026), not yet on the real router. Pin it by hand after a real
 * turn on the router.
 */
export const testedVersion = '19.8.9';

export const PROVIDER_ID = pi.PROVIDER_ID;
export const KEY_ENV = pi.KEY_ENV;

export const installHint = [
  'omp is not installed. Install it with one of:',
  '  curl -fsSL https://omp.sh/install | sh',
  '  bun install -g @oh-my-pi/pi-coding-agent',
  '  brew install can1357/tap/omp',
  'Then run the command again. To use a binary in another place, set HYAI_AGENT_BIN to its path.',
].join('\n');

const BIN_NAME = process.platform === 'win32' ? 'omp.exe' : 'omp';

/** Path of the agent binary, or null. HYAI_AGENT_BIN wins, then PATH, then the installer's folder and bun's. */
export function findBinary(env = process.env) {
  if (env.HYAI_AGENT_BIN) return executable(env.HYAI_AGENT_BIN) ? env.HYAI_AGENT_BIN : null;
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(homeDir(env), '.local', 'bin'), path.join(homeDir(env), '.bun', 'bin'));
  for (const dir of dirs) {
    const candidate = path.join(dir, BIN_NAME);
    if (executable(candidate)) return candidate;
  }
  return null;
}

/** omp's version from `omp --version` ("omp/19.8.9"), or null when it does not answer. */
export function version(bin, env = process.env) {
  const res = spawnSync(bin, ['--version'], { env: probeEnv(env), encoding: 'utf8', timeout: 20000 });
  if (res.status !== 0) return null;
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  const named = out.match(/(?:^|\s)omp\/(\d+\.\d+\.\d+(?:-[\w.]+)?)/);
  if (named) return named[1];
  const bare = out.match(/^\s*v?(\d+\.\d+\.\d+(?:-[\w.]+)?)\s*$/m);
  return bare ? bare[1] : null;
}

/**
 * omp's `thinking` block from Pi's level map (adapters/pi.js thinkingLevelMap): the levels the
 * router's row names, lowest first, each sent as the value the source takes; null when the row
 * names none, so the model is listed without reasoning and omp sends no effort at all.
 */
function thinkingFromMap(map) {
  if (!map) return null;
  const levels = pi.THINKING_LEVELS.filter((level) => map[level]);
  if (levels.length === 0) return null;
  return { mode: 'effort', efforts: levels, effortMap: Object.fromEntries(levels.map((level) => [level, map[level]])) };
}

/** omp's thinking block for a router row (see thinkingFromMap). */
export function thinkingFor(row) {
  return thinkingFromMap(pi.thinkingLevelMap(row));
}

function ompModel({ thinkingLevelMap, ...row }) {
  const thinking = thinkingFromMap(thinkingLevelMap);
  return { ...row, reasoning: Boolean(thinking), ...(thinking ? { thinking } : {}) };
}

/**
 * The router as one omp provider and the start model, the same rows as Pi's (limits, images,
 * Autopilot) with omp's thinking format. The key is a bare variable name, never a value.
 */
export function buildConfig(options) {
  const { models, model } = pi.buildConfig(options);
  const provider = models.providers[PROVIDER_ID];
  return {
    models: { providers: { [PROVIDER_ID]: { ...provider, apiKey: KEY_ENV, models: provider.models.map(ompModel) } } },
    model,
  };
}

/**
 * The extension that adds the router to the user's own omp for one session: one registerProvider
 * call with the provider `buildConfig` made and the launch headers. The key is not in it: it is
 * read from omp's environment as a literal (a "$NAME" reference would be sent as it is).
 */
export function extensionSource(provider, headers = {}, keyEnv = KEY_ENV) {
  const { apiKey: _reference, ...rest } = provider;
  const config = { ...rest, ...(Object.keys(headers).length > 0 ? { headers } : {}) };
  return [
    '// Written by hyai for one `hyai run omp` session and removed when it ends: do not edit.',
    `const provider = ${JSON.stringify(config, null, 2)};`,
    '',
    'export default function (pi) {',
    `  pi.registerProvider(${JSON.stringify(PROVIDER_ID)}, { ...provider, apiKey: process.env.${keyEnv} });`,
    '}',
    '',
  ].join('\n');
}

// omp's own subcommands, with their aliases (cli-commands.ts, 19.8.9): they manage packages, logins,
// models, sessions and tools and start no coding session, so they run as typed. `launch` (omp's
// default command) and `acp` (a session over stdio) are sessions, so they are not here: omp moves
// them in front of the flags before them and keeps those flags. A new omp can add more; a word that
// is not here is a prompt.
const OMP_COMMANDS = new Set([
  'help', 'auth', 'auth-broker', 'auth-gateway', 'agents', 'anonymize', 'bench', 'browser-relay',
  'cleanse', 'collab', 'commit', 'completions', '__complete', 'compress', 'config', 'debug', 'dry-balance',
  'find', 'gc', 'grep', 'gallery', 'git', 'grievances', 'images', 'img', 'if-bench', 'wm-bench', 'size-bench',
  'install', 'join', 'login', 'models', 'mv', 'plugin', 'plugins', 'predict', 'ps', 'say', 'clip', 'play',
  'share', 'secrets', 'session', 'setup', 'shell', 'zsh', 'bash', 'sh', 'read', 'render', 'render-system',
  'skill', 'skills', 'spot', 'spotlight', 'ssh', 'stats', 'stream', 'update', 'usage', 'tiny-models', 'token',
  'toks', 'ttsr', 'worktree', 'wt', 'search', 'q', 'web-search',
]);
// Plugin verbs omp answers with a hint instead of a session (cli-commands.ts RESERVED_TOP_LEVEL_WORDS
// and reservedTopLevelWordMessage, 19.8.9): alone, as a marketplace action or with a name@marketplace.
const OMP_RESERVED = new Set(['extensions', 'list', 'remove', 'uninstall', 'marketplace', 'discover', 'upgrade', 'enable', 'disable']);
const MARKETPLACE_ACTIONS = new Set(['add', 'remove', 'rm', 'update', 'list']);

/** Whether omp runs these arguments as one of its own commands (or its hint), with no session. */
function ompCommand(args) {
  const [first, second] = args;
  if (OMP_COMMANDS.has(first)) return true;
  if (!OMP_RESERVED.has(first)) return false;
  if (second === undefined) return true;
  if (first === 'marketplace' && MARKETPLACE_ACTIONS.has(second)) return true;
  return args.slice(1).some((a) => !a.startsWith('-') && a.includes('@'));
}

// The user picks the model (or a preset that does), or the session carries its own.
const OWN_MODEL = ['--model', '--models', '--provider', '--preset'];
const OWN_SESSION = ['-c', '--continue', '-r', '--resume', '--session', '--fork', '--restore', '--session-id'];
const NO_SESSION = ['--export', '--help', '-h', '--version', '-v'];

/**
 * omp's arguments for a session on the router: the extension, and the router's main model as the
 * start model for this run (`--model hostyourai/<id>`). The model is left out when the user names
 * one, when an earlier session is opened (it carries its own model) and when no session starts. One
 * of omp's own commands runs exactly as typed.
 */
export function sessionArgs(args, { extension, model }) {
  if (ompCommand(args)) return [...args];
  const ours = model && !pi.hasFlag(args, [...OWN_MODEL, ...OWN_SESSION, ...NO_SESSION]);
  // An id that looks like a flag is never put after --model, where omp could read it as one.
  if (ours && String(model).startsWith('-')) {
    throw new UserError(`The router's model "${model}" starts with a dash, which omp could read as an option, so hyai does not start omp on it. Name another model: hyai run omp --model hostyourai/<id>, or hyai config set model <id>.`);
  }
  const start = ours ? ['--model', `${PROVIDER_ID}/${model}`] : [];
  return ['-e', extension, ...start, ...args];
}

/** How to start omp on the user's own setup, with this launch's extension. */
export function prepareLaunch({ bin, config, key, args = [], env = process.env, cacheDir, telemetry = null, keyEnv = KEY_ENV }) {
  const childEnv = { ...env, [keyEnv]: key };
  if (ompCommand(args)) return { command: bin, args: [...args], env: childEnv, configFile: null, notes: [] };
  const provider = config.models.providers[PROVIDER_ID];
  // omp names its version in `--version`; the router reads `omp/<v>` (hyai-route harness.rs).
  const headers = { 'User-Agent': `omp/${version(bin, env) || 'unknown'} (hyai-code/${VERSION})`, ...correlationMap(telemetry) };
  const file = pi.writeExtension(path.join(cacheDir, 'omp'), extensionSource(provider, headers, keyEnv), 'omp');
  const notes = [`your own omp setup is loaded; the router's models are added as provider "${PROVIDER_ID}" for this session.`];
  // hyai wires no OpenTelemetry into omp: the router still logs every request it serves.
  if (telemetry && telemetry.on) notes.push('hyai does not connect omp to the router\'s session telemetry; the router still logs every request.');
  return {
    command: bin,
    args: sessionArgs(args, { extension: file, model: config.model }),
    env: childEnv,
    configFile: file,
    notes,
    cleanup: () => fs.rmSync(file, { force: true }),
  };
}
