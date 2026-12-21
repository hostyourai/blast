import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { configDir } from './paths.js';
import { mismatch, routerRoot } from './routers.js';
import { checkLock, DEFAULT_BASE_URL, loadSettings, normaliseBaseUrl, ORGANISATION, readFile, writeFile } from './settings.js';
import { deleteKey, fingerprint, parkInKeychain, parkedInKeychain, resolveKey, storeKey, unparkFromKeychain } from './keystore.js';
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
  if (baseUrl === DEFAULT_BASE_URL && !env[ORGANISATION]?.values.base_url) delete data.base_url;
  else data.base_url = baseUrl;
  writeFile(data, env);
}

/**
 * The active sign-in's name. An install from before profiles has a key and an address but no
 * profiles.json: that is the active sign-in, named after its router.
 */
function activeIn(data, env, key) {
  if (data.active) return data.active;
  // After logout there may be parked profiles and a stale key in another backend.
  if (Object.keys(data.profiles).length || (!key && !slotKey(env))) return null;
  const base = readFile(env).base_url || DEFAULT_BASE_URL;
  const name = profileName(base, null);
  data.profiles[name] = data.profiles[name] || { base_url: base };
  return name;
}

// The one point where a stored key is paired with its destination. Profile
// selection alone cannot tell which key the current storage backend returned.
export function keyForRouter(baseUrl, env) {
  const found = resolveKey(env);
  if (found?.source === 'env') return found;
  const wrong = () => new UserError(`The stored key does not match. Nothing was sent. Run hyai login --router ${baseUrl}`);
  if (env[ORGANISATION]?.hideSlot) throw wrong();
  if (!found) return null;

  const data = read(env);
  const name = activeIn(data, env, found.key);
  const profile = data.profiles[name];
  const hash = fingerprint(found.key);
  // Compared without a slash at the end: an address typed by hand can carry one.
  if (!profile || normaliseBaseUrl(profile.base_url) !== baseUrl || (profile.fingerprint !== undefined && profile.fingerprint !== hash)) throw wrong();
  checkProfile(env, profile);
  // An older sign-in is upgraded only at its recorded address. A key of
  // the wrong kind still gets the existing, more specific diagnostic.
  if (profile.fingerprint === undefined && !mismatch(found.key, baseUrl)) {
    if (Object.values(data.profiles).some((p) => p.fingerprint === hash && p.base_url !== baseUrl)) throw wrong();
    // Another terminal may have signed in since we read the profile.
    const latest = read(env);
    if (!data.active) {
      if (latest.active || activeIn(latest, env, found.key) !== name) return found;
      latest.active = name;
    }
    if (!isDeepStrictEqual(latest.profiles[name], profile)) return found;
    latest.profiles[name].fingerprint = hash;
    try {
      write(latest, env);
    } catch (err) {
      // Reading a matching sign-in still works in a read-only folder.
      if (!['EACCES', 'EPERM', 'EROFS'].includes(err.code)) throw err;
    }
  }
  return found;
}

function park(data, name, env) {
  const key = slotKey(env);
  if (!key) return;
  // An interrupted switch can leave the next key in the slot.
  const expected = data.profiles[name]?.fingerprint;
  if (expected !== undefined && expected !== fingerprint(key)) return;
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

function matchesTeam(profile, team) {
  return profile.team === team || profile.team_id === team;
}

function checkProfile(env, profile) {
  checkLock(env, 'base_url', profile.base_url);
  if (!matchesTeam(profile, env[ORGANISATION]?.values.team)) checkLock(env, 'team', profile.team);
}

/** A policy can change the destination without a login. Never pair that URL
 * with the previous router's key, even if the two keys have the same prefix. */
export function selectOrganisationProfile(env, activate) {
  const policy = env[ORGANISATION];
  const routerLock = policy.locked.includes('base_url');
  const teamLock = policy.locked.includes('team');
  if (!policy.problem && !policy.values.base_url && !teamLock) return;
  const data = read(env);
  const active = activate ? activeIn(data, env) : data.active;
  const current = data.profiles[active];
  // A sign-in at the built-in address normally has no base_url in config.
  if (!routerLock && current?.base_url === DEFAULT_BASE_URL && !readFile(env).base_url) {
    policy.profileBase = DEFAULT_BASE_URL;
  }
  if (!activate) return;
  const settings = loadSettings(env);
  const fits = (p) => normaliseBaseUrl(p.base_url) === settings.base_url && (!teamLock || matchesTeam(p, settings.team));
  if (current && fits(current)) return;
  const choices = Object.keys(data.profiles).filter((name) => fits(data.profiles[name]));
  const next = choices.find((name) => matchesTeam(data.profiles[name], settings.team)) || choices[0];
  if (next && (routerLock || teamLock)) useProfile(next, env);
  else if (active) policy.hideSlot = true;
}

/**
 * Makes room for a new sign-in before its key is stored: the active one is parked, the slot is
 * emptied and the new router address written first, so a key is never left next to the address
 * of another router, even when hyai stops half way. The caller then stores the key.
 */
export function prepareSignIn(name, meta, key, env) {
  checkProfile(env, meta);
  const data = read(env);
  const current = activeIn(data, env);
  if (current && current !== name) park(data, current, env);
  emptySlot(data, env);
  storeBaseUrl(meta.base_url, env);
  unpark(data, name, env);
  // A new sign-in goes to the end of the list; signing in again keeps its place.
  if (env[ORGANISATION]) {
    env[ORGANISATION].hideSlot = false;
    delete env[ORGANISATION].profileBase;
  }
  data.profiles[name] = { ...meta, fingerprint: fingerprint(key) };
  if (!env[ORGANISATION]) delete data.profiles[name].team_id;
  data.active = name;
  write(data, env);
}

/** Every sign-in, numbered in the order they were made: [{ n, name, active, ...meta }]. */
export function listProfiles(env = process.env) {
  const data = read(env);
  const active = env[ORGANISATION]?.hideSlot ? null : activeIn(data, env);
  return Object.entries(data.profiles).map(([name, meta], i) => ({ n: i + 1, name, active: name === active, ...meta }));
}

/**
 * Every sign-in on this machine whose key is still stored here, each with that key, in the order
 * they were made: [{ name, base_url, key, source, active, team }]. The active one's key is the
 * stored one, never the one HYAI_API_KEY gives this shell. A key whose fingerprint is not the one
 * recorded at sign-in, or a key of the other kind of router, is left out: never paired with an
 * address it was not made for. Nothing is switched: the active sign-in stays what every command uses.
 */
export function storedSignIns(env = process.env) {
  const data = read(env);
  const active = env[ORGANISATION]?.hideSlot ? null : activeIn(data, env);
  const found = [];
  for (const [name, meta] of Object.entries(data.profiles)) {
    if (!meta || typeof meta.base_url !== 'string') continue;
    const slot = name === active ? resolveKey({ ...env, HYAI_API_KEY: '' }) : null;
    const key = name === active ? slot && slot.key : parked(data, name, env);
    if (!key || (meta.fingerprint !== undefined && meta.fingerprint !== fingerprint(key))) continue;
    let base;
    try {
      base = normaliseBaseUrl(meta.base_url);
    } catch {
      continue;
    }
    if (mismatch(key, base)) continue;
    found.push({ name, base_url: base, key, source: slot ? slot.source : 'profile', active: name === active, team: typeof meta.team === 'string' && meta.team ? meta.team : null });
  }
  return found;
}

/** The sign-ins that are not the active one, each with its stored key: [{ name, base_url, key, source: 'profile' }]. */
export function parkedSignIns(env = process.env) {
  return storedSignIns(env).filter((s) => !s.active).map(({ name, base_url, key }) => ({ name, base_url, key, source: 'profile' }));
}

/** Switches to another sign-in by number or name. Returns its entry. */
export function useProfile(which, env = process.env) {
  const data = read(env);
  const current = activeIn(data, env);
  const all = Object.keys(data.profiles);
  const name = /^\d+$/.test(which) ? all[Number(which) - 1] : all.find((n) => n === which);
  if (!name) throw new UserError(`No sign-in named "${which}". Signed in: ${all.length ? all.map((n, i) => `${i + 1}. ${n}`).join(', ') : 'none'}.`);
  checkProfile(env, data.profiles[name]);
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
