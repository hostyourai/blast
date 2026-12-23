import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from '../errors.js';
import { OMP_OPENS, ompCommand, readOmpArgs } from '../omp-args.js';
import { homeDir } from '../paths.js';
import * as pi from './pi.js';

// What a Blast seat session of omp adds to the launch of omp.js (19.8.9, read in omp's source,
// 22 Dec 2026).
//
// HostYourAI traffic stays on the seat because omp's provider is the seat relay, which holds the
// router key and sends only the seat's models. The rest rests on omp's own settings, and blast
// closes them as far as they go:
//   - an agent directory of blast's own (PI_CODING_AGENT_DIR, keyed on the router's address, so
//     -c and --resume find the sessions of earlier seat runs; the relay's port changes every launch)
//   - a --config overlay and --offline, which outrank a project's .omp/config.yml (omp merges
//     global, project, overlay, then runtime flags): every role on the seat's start model,
//     enabledModels the seat's models, disabledProviders every provider the installed omp says it
//     has (omp-catalog.js), no server named in a setting, startup.checkUpdate off
//   - "native" among the disabledProviders: omp then leaves the project's .omp/ out altogether
//     (config/settings.ts #resolveProjectRead), so no setting of a project counts, known or not
//   - --no-extensions, then the one-session extension (-e): project and installed extensions are off
//   - the arguments read the way omp reads them (omp-args.js), a flag nobody looked at refused, and
//     `launch` in front, so no word among them runs a command of omp's own
//   - an environment that omp's .env files cannot change (omp-env.js), and no bunfig.toml that puts
//     code or values in omp before it starts (omp-bunfig.js)
// What omp cannot be told: it reads provider keys from .env files itself. One start line says so.

/** The omp roles that call a chat model: every one of them runs on the seat's model. */
export const SEAT_ROLES = ['default', 'smol', 'slow', 'vision', 'plan', 'commit', 'tiny', 'memory', 'task', 'advisor', 'widget', 'judge'];

// Settings that name a server omp talks to without a provider or a role, so --offline and the roles
// do not cover them. Empty is off. A project cannot set them (see "native" above); this is for the
// config.yml in blast's own directory.
const NO_SERVER = {
  auth: ['broker.url'],
  compaction: ['remoteEndpoint'],
  hindsight: ['apiUrl'],
  live: ['endpoint'],
  mnemopi: ['embeddingApiUrl', 'llmBaseUrl'],
};
/** omp's name for the settings, commands, hooks and tools of its own .omp/ folders. */
const OMP_OWN_SETUP = 'native';

/** The directory omp runs in on a seat: one per router, never the user's ~/.omp. */
export function seatDir(routerUrl, env = process.env) {
  return pi.agentDir(routerUrl, env, 'omp');
}

// omp stores a thinking level after a model (`provider/id:high`).
const THINKING = /:(?:off|minimal|low|medium|high|xhigh|max|persistent|auto)$/i;

/**
 * The model the person last picked for omp's default role in blast's own directory (omp writes it to
 * config.yml), when it is one of the seat's models; else null. A pick off the seat is not kept: the
 * launch's overlay puts every role back on the seat.
 */
export function savedStart(dir, models) {
  let text;
  try {
    text = fs.readFileSync(path.join(dir, 'config.yml'), 'utf8');
  } catch {
    return null;
  }
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((line) => /^modelRoles:\s*(?:#.*)?$/.test(line));
  if (at < 0) return null;
  for (const line of lines.slice(at + 1)) {
    if (/^\S/.test(line)) break;
    const hit = /^\s+default:\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/.exec(line);
    if (!hit) continue;
    const value = (hit[1] ?? hit[2] ?? hit[3]).replace(THINKING, '');
    if (!value.toLowerCase().startsWith(`${pi.PROVIDER_ID}/`)) return null;
    const id = value.slice(pi.PROVIDER_ID.length + 1).toLowerCase();
    return models.find((m) => String(m).toLowerCase() === id) || null;
  }
  return null;
}

const quoted = (value) => JSON.stringify(String(value));

/** The overlay (omp reads YAML; JSON strings are YAML strings): the seat's start model in every role, and nothing else on. */
export function seatOverlay({ models, start, providers }) {
  const ref = (id) => `${pi.PROVIDER_ID}/${id}`;
  const off = [OMP_OWN_SETUP, ...providers.filter((name) => name !== pi.PROVIDER_ID)];
  return [
    '# Written by blast for one seat session of omp and removed when it ends: do not edit.',
    'startup:',
    '  checkUpdate: false',
    'modelRoles:',
    ...SEAT_ROLES.map((role) => `  ${role}: ${quoted(ref(start))}`),
    'enabledModels:',
    ...models.map((id) => `  - ${quoted(ref(id))}`),
    'disabledProviders:',
    ...off.map((name) => `  - ${quoted(name)}`),
    ...Object.entries(NO_SERVER).flatMap(([group, settings]) => [`${group}:`, ...settings.map((name) => `  ${name.replace('.', ':\n    ')}: ""`)]),
    'telemetry:',
    '  otlpExportEnabled: false',
    '',
  ].join('\n');
}

/** Writes the overlay as a file of its own in blast's cache, private to this user. */
export function writeOverlay(cacheDir, text) {
  const dir = path.join(cacheDir, 'omp');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(dir).isSymbolicLink()) throw new UserError(`${dir} is a link to another place, so blast does not write omp's seat settings there. Remove it and run the command again.`);
  const file = path.join(dir, `seat-${process.pid}-${crypto.randomBytes(6).toString('hex')}.yml`);
  fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  return file;
}

/** Makes blast's own agent directory (only this user may read it: it holds omp's sessions and logins). */
export function makeSeatDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

/** Stops the launch on arguments that leave the seat or that omp cannot take next to blast's own (blast.js, providerEscapes, has stopped those that name another provider). */
export function refuseSeatArgs(args, env, cwd) {
  const command = ompCommand(args);
  if (command) throw new UserError(`omp ${command} is one of omp's own commands, which would run outside your Blast seat, so nothing started. Run it as plain omp.`);
  const { flags } = readOmpArgs(args);
  const unknown = flags.find((f) => !f.known);
  if (unknown) throw new UserError(`blast does not know what ${unknown.flag} does in omp, and on a Blast seat it lets through only what it knows, so nothing started. Leave it out, or pay as you go: blast run omp --pay-as-you-go`);
  if (flags.some((f) => f.flag === '--no-tools')) throw new UserError("--no-tools does not go with blast's own extension, which puts omp on your Blast seat (omp takes no extension with it), so nothing started. Leave it out.");
  // omp's own rule (cli.ts, profileOwningPath): a session file under a profile picks that profile,
  // whatever the environment says.
  const profiles = path.join(homeDir(env), '.omp', 'profiles');
  const owned = flags.find((f) => OMP_OPENS.includes(f.flag) && f.value && isIn(profiles, path.resolve(cwd, f.value)));
  if (owned) throw new UserError(`${owned.value} belongs to an omp profile of your own, and omp would run in that profile instead of on your Blast seat, so nothing started. Open it as plain omp.`);
}

function isIn(folder, file) {
  const inside = path.relative(folder, file);
  return inside !== '' && !inside.startsWith('..') && !path.isAbsolute(inside);
}

/** The folders whose .env files and bunfig.toml reach omp: where it starts, and where --cwd sends it (a restart of omp begins there). */
export function projectFolders(args, cwd) {
  const to = readOmpArgs(args).flags.filter((f) => f.flag === '--cwd' && f.value).map((f) => path.resolve(cwd, f.value));
  return [cwd, ...to];
}

/** The start lines of a seat session. `removed` is how many key variables of the shell were taken out. */
export function seatNotes({ dir, start, removed }) {
  return [
    `omp runs in blast's own setup on your seat (${dir}), not in your own ~/.omp: every role on ${start}, other providers off, a project's .omp folder and extensions not read.`,
    ...(removed > 0 ? [`${removed} provider key ${removed === 1 ? 'variable' : 'variables'} of your shell ${removed === 1 ? 'is' : 'are'} removed from omp's environment.`] : []),
    "omp still reads keys from its own .env files (the project's, ~/.omp and ~/.env), which blast cannot switch off: keep other providers' keys out of them. HostYourAI traffic stays on your seat either way.",
  ];
}
