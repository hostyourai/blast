import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { executable, homeDir } from '../paths.js';
import { correlationMap } from '../telemetry.js';
import { VERSION } from '../version.js';
import { probeEnv } from '../probe-env.js';
import { UserError } from '../errors.js';
import * as pi from './pi.js';
import { asSession, ompCommand, readOmpArgs } from '../omp-args.js';
import { ompCatalog } from './omp-catalog.js';
import { refuseBunfig } from './omp-bunfig.js';
import { refuseMovingEnvFiles, seatEnv } from './omp-env.js';
import { makeSeatDir, projectFolders, refuseSeatArgs, savedStart, seatDir, seatNotes, seatOverlay, writeOverlay } from './omp-seat.js';

export { SEAT_ROLES, savedStart, seatDir, seatOverlay } from './omp-seat.js';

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
// extension reads it from omp's environment.
//
// On a Blast seat (adapters/omp-seat.js) omp runs in an agent directory of blast's own, with the
// provider at the seat relay and its own settings closed as far as they go.

export const id = 'omp';
export const displayName = 'omp';

/** omp runs on a Blast seat (omp-seat.js): the provider is the seat relay, its own settings are closed as far as they go. */
export const carriesSeat = true;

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
export function extensionSource(provider, headers = {}, keyEnv = KEY_ENV, seat = null) {
  const { apiKey: _reference, ...rest } = provider;
  const config = { ...rest, ...(Object.keys(headers).length > 0 ? { headers } : {}) };
  return [
    '// Written by hyai for one `hyai run omp` session and removed when it ends: do not edit.',
    `const provider = ${JSON.stringify(config, null, 2)};`,
    '',
    'export default function (pi) {',
    `  pi.registerProvider(${JSON.stringify(PROVIDER_ID)}, { ...provider, apiKey: process.env.${keyEnv} });`,
    ...(seat ? seatNotice(seat) : []),
    '}',
    '',
  ].join('\n');
}

/**
 * On a Blast seat omp stays on the seat's model. `-c` restores the earlier session's model, which
 * can be another provider's, and /model offers what omp has: a session that starts or turns off the
 * seat moves back to the seat's model with the seat line. omp has no model_select event, so a switch
 * is seen at the next turn. A request of the session's model that is still off the seat is aborted
 * and throws: with omp 19.8.9 an abort before the first request sends nothing (checked against a
 * stand-in router: no request arrived), although the throw alone does not stop it (extensions/runner.ts
 * catches it). Side calls (titles, memory, web search) are not shown to reach this hook: what stops
 * HostYourAI traffic is the seat relay, and the rest is the overlay in omp-seat.js.
 */
function seatNotice({ models, start }) {
  const ids = models.map((m) => String(m).toLowerCase());
  const line = `That model is not your Blast seat: this session stays on ${start}. Another provider or model, pay as you go: blast run omp --pay-as-you-go`;
  return [
    `  const seat = ${JSON.stringify(ids)};`,
    `  const line = ${JSON.stringify(line)};`,
    `  const onSeat = (m) => Boolean(m) && m.provider === ${JSON.stringify(PROVIDER_ID)} && seat.includes(String(m.id).toLowerCase());`,
    '  const back = async (ctx) => {',
    `    const target = ctx.modelRegistry && ctx.modelRegistry.find(${JSON.stringify(PROVIDER_ID)}, ${JSON.stringify(start)});`,
    '    if (target) await pi.setModel(target);',
    "    if (ctx.ui) ctx.ui.notify(line, 'warning');",
    '  };',
    "  for (const event of ['session_start', 'turn_start']) pi.on(event, async (_event, ctx) => { if (!onSeat(ctx.model)) await back(ctx); });",
    "  pi.on('before_provider_request', (_event, ctx) => {",
    '    if (onSeat(ctx.model)) return undefined;',
    '    ctx.abort();',
    '    throw new Error(line);',
    '  });',
  ];
}

// The user picks the model (or a preset that does), or the session carries its own.
const OWN_MODEL = ['--model', '--models', '--provider', '--preset'];
const OWN_SESSION = ['-c', '--continue', '-r', '--resume', '--session', '--fork', '--restore', '--session-id'];
const ANSWERS = ['--help', '-h', '--version', '-v'];
const NO_SESSION = ['--export', ...ANSWERS];

const has = (args, names) => readOmpArgs(args).flags.some((f) => names.includes(f.flag));

/**
 * omp's arguments for a session on the router: the extension, and the router's main model as the
 * start model for this run (`--model hostyourai/<id>`). The model is left out when the user names
 * one, when an earlier session is opened (it carries its own model) and when no session starts. One
 * of omp's own commands runs exactly as typed.
 */
export function sessionArgs(args, { extension, model }) {
  if (ompCommand(args)) return [...args];
  const ours = model && !has(args, [...OWN_MODEL, ...OWN_SESSION, ...NO_SESSION]);
  // An id that looks like a flag is never put after --model, where omp could read it as one.
  if (ours && String(model).startsWith('-')) {
    throw new UserError(`The router's model "${model}" starts with a dash, which omp could read as an option, so hyai does not start omp on it. Name another model: hyai run omp --model hostyourai/<id>, or hyai config set model <id>.`);
  }
  const start = ours ? ['--model', `${PROVIDER_ID}/${model}`] : [];
  return ['-e', extension, ...start, ...args];
}

/**
 * How to start omp on a Blast seat: blast's own agent directory, the relay as the provider, the
 * overlay and --offline above any project config, no other extensions (omp-seat.js).
 */
function prepareSeatLaunch({ bin, config, key, args, env, cacheDir, telemetry, keyEnv, routerUrl, cwd = process.cwd() }) {
  refuseSeatArgs(args, env, cwd);
  const folders = projectFolders(args, cwd);
  refuseBunfig(folders); // also before a --version: what Bun loads runs then too
  const provider = config.models.providers[PROVIDER_ID];
  const models = provider.models.map((m) => m.id);
  const dir = makeSeatDir(seatDir(routerUrl || provider.baseUrl, env));
  const start = savedStart(dir, models) || config.model;
  if (!start) throw new UserError('Your Blast seat names no model omp can start on, so nothing started.');
  const answer = readOmpArgs(args).flags.find((f) => ANSWERS.includes(f.flag));
  if (answer) {
    // Only the question goes to omp, so nothing typed next to it can start a session.
    const { env: plain } = seatEnv(env, { dir, start, keyEnv, key, vars: [] });
    return { command: bin, args: [answer.flag], env: plain, configFile: null, notes: [] };
  }
  refuseMovingEnvFiles({ dir, folders, env });
  const { command, rest } = asSession(args);
  const { providers, vars } = ompCatalog({ bin, env, cacheDir });
  const { env: childEnv, removed } = seatEnv(env, { dir, start, keyEnv, key, vars });
  const headers = { 'User-Agent': `omp/${version(bin, env) || 'unknown'} (hyai-code/${VERSION})`, ...correlationMap(telemetry) };
  const file = pi.writeExtension(path.join(cacheDir, 'omp'), extensionSource(provider, headers, keyEnv, { models, start }), 'omp');
  const overlay = writeOverlay(cacheDir, seatOverlay({ models, start, providers }));
  const notes = seatNotes({ dir, start, removed: removed.length });
  if (telemetry && telemetry.on) notes.push('hyai does not connect omp to the router\'s session telemetry; the router still logs every request.');
  return {
    command: bin,
    args: [command, '--no-extensions', '--config', overlay, '--offline', ...sessionArgs(rest, { extension: file, model: start })],
    env: childEnv,
    configFile: file,
    notes,
    cleanup: () => {
      fs.rmSync(file, { force: true });
      fs.rmSync(overlay, { force: true });
    },
  };
}

/** How to start omp on the user's own setup, with this launch's extension (on a seat: prepareSeatLaunch). */
export function prepareLaunch({ bin, config, key, args = [], env = process.env, cacheDir, telemetry = null, keyEnv = KEY_ENV, strict = false, routerUrl = null, cwd }) {
  if (strict) return prepareSeatLaunch({ bin, config, key, args, env, cacheDir, telemetry, keyEnv, routerUrl, cwd });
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
