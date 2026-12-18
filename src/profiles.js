import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { configDir } from './paths.js';
import { routerRoot } from './routers.js';
import { DEFAULT_BASE_URL, readFile, writeFile } from './settings.js';
import { deleteKey, parkInKeychain, parkedInKeychain, resolveKey, storeKey, unparkFromKeychain } from './keystore.js';
import { UserError } from './errors.js';

// Sign-ins on this machine, one per router and team ("profiles"). The active one is what every
// command uses: its key sits in the normal key slot (keystore.js) and its address in base_url, so
// agents, telemetry and headers follow it without knowing profiles exist. The others are parked:
// in the macOS keychain, else in profiles.json (0600) next to the settings.

export function profilesFile(env = process.env) {
  return path.join(configDir(env), 'profiles.json');
}

/** The router (host and path prefix) for a personal key, plus `/<team>` for a team's key. */
export function profileName(baseUrl, team) {
  const where = routerRoot(baseUrl).replace(/^[a-z]+:\/\//i, '');
  return team ? `${where}/${team}` : where;
}

function read(env) {
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(profilesFile(env), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new UserError(`${profilesFile(env)} cannot be read. Fix it or remove it and sign in again with hyai login.`);
  }
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  return { active: typeof data.active === 'string' ? data.active : null, profiles: obj(data.profiles), keys: obj(data.keys) };
}

/** Written like the settings: directory 0700, a fresh 0600 file renamed into place. */
function write(data, env) {
  const file = profilesFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
}

/** The stored key, never the one HYAI_API_KEY gives this shell. */
function slotKey(env) {
  const found = resolveKey({ ...env, HYAI_API_KEY: '' });
  return found ? found.key : null;
}

/** Writes the router address of the active sign-in. The HostYourAI default is not written down. */
export function storeBaseUrl(baseUrl, env) {
  const data = readFile(env);
  if (baseUrl === DEFAULT_BASE_URL) delete data.base_url;
  else data.base_url = baseUrl;
  writeFile(data, env);
}

/**
 * The active sign-in's name. An install from before profiles has a key and an address but no
 * profiles.json: that is the active sign-in, named after its router.
 */
function activeIn(data, env) {
  if (data.active) return data.active;
  if (!slotKey(env)) return null;
  const base = readFile(env).base_url || DEFAULT_BASE_URL;
  const name = profileName(base, null);
  data.profiles[name] = data.profiles[name] || { base_url: base };
  return name;
}

function park(data, name, env) {
  const key = slotKey(env);
  if (!key) return;
  if (parkInKeychain(name, key, env)) delete data.keys[name];
  else data.keys[name] = key;
}

function parked(data, name, env) {
  return data.keys[name] || parkedInKeychain(name, env);
}

function unpark(data, name, env) {
  delete data.keys[name];
  unparkFromKeychain(name, env);
}

/** Empties the key slot, after the parked copy is on disk. A locked keychain that keeps the
 * old key would pair it with the next router's address: stop instead. */
function emptySlot(data, env) {
  write(data, env);
  deleteKey(env);
  if (slotKey(env)) throw new UserError('The current key could not be removed (is the keychain locked?). Nothing was switched.');
}

/**
 * Makes room for a new sign-in before its key is stored: the active one is parked, the slot is
 * emptied and the new router address written first, so a key is never left next to the address
 * of another router, even when hyai stops half way. The caller then stores the key.
 */
export function prepareSignIn(name, meta, env) {
  const data = read(env);
  const current = activeIn(data, env);
  if (current && current !== name) park(data, current, env);
  emptySlot(data, env);
  storeBaseUrl(meta.base_url, env);
  unpark(data, name, env);
  // A new sign-in goes to the end of the list; signing in again keeps its place.
  data.profiles[name] = { ...meta };
  data.active = name;
  write(data, env);
}

/** Every sign-in, numbered in the order they were made: [{ n, name, active, ...meta }]. */
export function listProfiles(env = process.env) {
  const data = read(env);
  const active = activeIn(data, env);
  return Object.entries(data.profiles).map(([name, meta], i) => ({ n: i + 1, name, active: name === active, ...meta }));
}

/** Switches to another sign-in by number or name. Returns its entry. */
export function useProfile(which, env = process.env) {
  const data = read(env);
  const current = activeIn(data, env);
  const all = Object.keys(data.profiles);
  const name = /^\d+$/.test(which) ? all[Number(which) - 1] : all.find((n) => n === which);
  if (!name) throw new UserError(`No sign-in named "${which}". Signed in: ${all.length ? all.map((n, i) => `${i + 1}. ${n}`).join(', ') : 'none'}.`);
  if (name === current && slotKey(env)) return { name, ...data.profiles[name] };
  const key = parked(data, name, env);
  if (!key) throw new UserError(`The key of "${name}" is no longer stored here. Sign in again: hyai login --router ${data.profiles[name].base_url}`);
  if (current) park(data, current, env);
  // Same order as a new sign-in: the slot is empty while the address changes.
  emptySlot(data, env);
  storeBaseUrl(data.profiles[name].base_url, env);
  storeKey(key, env);
  unpark(data, name, env);
  data.active = name;
  write(data, env);
  return { name, ...data.profiles[name] };
}

/** After hyai logout: the active sign-in is forgotten, the others stay. Returns their names. */
export function forgetActive(env = process.env) {
  const data = read(env);
  const current = activeIn(data, env);
  if (current) {
    delete data.profiles[current];
    unpark(data, current, env);
  }
  data.active = null;
  if (Object.keys(data.profiles).length === 0) fs.rmSync(profilesFile(env), { force: true });
  else write(data, env);
  return Object.keys(data.profiles);
}
