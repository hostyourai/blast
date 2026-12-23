import fs from 'node:fs';
import path from 'node:path';
import { UserError } from '../errors.js';
import { homeDir } from '../paths.js';
import { PROVIDER_ID } from './pi.js';

// The environment of omp on a Blast seat, and the .env files that would change it.
//
// omp runs on Bun, which loads the project's .env files into the environment before omp starts, and
// omp then reads four .env files itself (the project's, its agent directory's, ~/.omp and ~/.env).
// Neither can be told not to, and both only fill a variable that is missing or empty (19.8.9,
// packages/utils/src/env.ts). So removing a variable is not enough:
//   - what must have one value is set to it (`pinned`);
//   - every other OMP_ and PI_ variable, but for a few of taste, is taken out of the shell's
//     environment, and a .env file that holds one stops the launch: by prefix, so also one that a
//     newer omp adds.
// Provider keys in a .env file are the one thing left. They do not stop the launch: the start line
// names them, the providers they are for are switched off.

// By name, next to the variables omp itself says it reads keys from (omp-catalog.js).
const KEY_NAME = /(?:_API_KEY|_API_TOKEN|_OAUTH_TOKEN|_ACCESS_TOKEN|_AUTH_TOKEN|_SUBSCRIPTION_KEY|_PROXY_TOKEN)$/;
// Read in omp's code, not named by its catalogue: a local model server, web search, a memory server.
const ALSO_OMPS = new Set(['LLAMA_CPP_BASE_URL', 'SEARXNG_TOKEN', 'HINDSIGHT_API_URL', 'HINDSIGHT_API_TOKEN']);
// Forge credentials stay for the person's own tools, also where omp has a provider that reads them.
const STAYS = new Set(['GITHUB_TOKEN', 'GH_TOKEN', 'GITLAB_TOKEN']);
const OMP_NAME = /^(?:OMP|PI)_/i;
const TASTE = new Set(['NO_PTY', 'NO_TITLE', 'NOTIFICATIONS', 'TIMING', 'DEBUG_STARTUP', 'FORCE_IMAGE_PROTOCOL', 'BASH_NO_CI', 'LOG_LEVEL', 'NO_WEBP', 'SKIP_SETUP']);
// Where omp's memory server is (this variable outranks the overlay's setting), and the two with which
// Bun loads a file first: too late for this omp, in time for the omp processes it starts itself.
const MOVES = new Set(['HINDSIGHT_API_URL', 'BUN_OPTIONS', 'BUN_INSPECT_PRELOAD']);

const bare = (name) => name.replace(OMP_NAME, '').toUpperCase();
export const isKeyName = (name) => KEY_NAME.test(name);
/** A variable of omp's own that is not a matter of taste. */
export const isOmpName = (name) => OMP_NAME.test(name) && !TASTE.has(bare(name));

/** What omp gets whatever the shell or a .env file says: no profile (one makes omp leave blast's directory), the seat's model for the roles omp also reads from the environment. */
function pinned({ dir, start }) {
  const model = `${PROVIDER_ID}/${start}`;
  return {
    OMP_PROFILE: 'default',
    PI_PROFILE: 'default',
    PI_CONFIG_DIR: '.omp',
    PI_CODING_AGENT_DIR: dir,
    PI_SMOL_MODEL: model,
    PI_SLOW_MODEL: model,
    PI_PLAN_MODEL: model,
  };
}
// Outranks a .env file, but for the profile: omp deletes OMP_PROFILE and PI_PROFILE once it has read
// them (utils/src/dirs.ts setProfile), a .env file then fills them again, and the omp processes that
// omp starts itself would run in that profile. So a .env file that names one stops the launch.
const OUTRANKS = new Set(Object.keys(pinned({ dir: '', start: '' })).map(bare).filter((name) => name !== 'PROFILE'));

/** omp's environment on a seat; `vars` are the key variables omp names itself. */
export function seatEnv(env, { dir, start, keyEnv, key, vars }) {
  const removed = [];
  const kept = {};
  const keys = new Set(vars);
  for (const [name, value] of Object.entries(env)) {
    const isKey = name !== keyEnv && !STAYS.has(name) && (keys.has(name) || isKeyName(name) || ALSO_OMPS.has(name));
    if (isKey) removed.push(name);
    else if (!isOmpName(name) && !/^no_proxy$/i.test(name)) kept[name] = value;
  }
  // The relay listens on loopback. Without this, an HTTP_PROXY in a project's .env gets its requests.
  const direct = [env.NO_PROXY || env.no_proxy, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
  return { env: { ...kept, ...pinned({ dir, start }), NO_PROXY: direct, no_proxy: direct, [keyEnv]: key }, removed };
}

// Every file Bun can load, whatever NODE_ENV is.
const BUN_FILES = ['', '.development', '.production', '.test'].flatMap((mode) => [`.env${mode}`, `.env${mode}.local`]);

/** The variable names a .env file sets. Read wide (also `NAME: value` and names inside a longer value): a name too many asks, a name too few leaks. */
function namesIn(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return []; // no such file, or one omp cannot read either
  }
  return text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)
    .map((line) => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]/.exec(line)?.[1])
    .filter(Boolean);
}

/** Stops the launch when a .env file omp or Bun reads holds a variable that moves omp and that blast cannot outrank. */
export function refuseMovingEnvFiles({ dir, folders, env }) {
  const home = homeDir(env);
  const files = [...folders.flatMap((folder) => BUN_FILES.map((name) => path.join(folder, name))), path.join(dir, '.env'), path.join(home, '.omp', '.env'), path.join(home, '.env')];
  for (const file of new Set(files)) {
    const found = [...new Set(namesIn(file))].filter((name) => MOVES.has(name) || (isOmpName(name) && !OUTRANKS.has(bare(name))));
    if (found.length > 0) {
      throw new UserError(`${file} sets ${found.join(', ')}, which omp reads itself and which can send it past your Blast seat, so nothing started. Take ${found.length === 1 ? 'it' : 'them'} out of that file, or pay as you go: blast run omp --pay-as-you-go`);
    }
  }
}
