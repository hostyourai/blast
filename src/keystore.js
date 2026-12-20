import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ORGANISATION, readFile, writeFile } from './settings.js';
import { authFile, configDir, configFile, homeDir } from './paths.js';
import { UserError } from './errors.js';

// Where the router key lives, in order of precedence when reading:
//   1. HYAI_API_KEY in the environment (always wins, never stored)
//   2. the macOS keychain, through the system `security` command
//   3. api_key in ~/.config/hyai/auth.json (file 0600, directory 0700)
// A key still in config.json (hyai before 0.25) moves to auth.json once, so
// config.json can go into dotfiles and auth.json into a secret store. The key is never printed.

const SECURITY_BIN = '/usr/bin/security';
const KEYCHAIN_SERVICE = 'com.hostyourai.code';
const KEYCHAIN_ACCOUNT = 'hyai';

// A key made of these characters can be handed to `security -i` on stdin
// without any quoting. Anything else is stored in the file instead.
const SAFE_KEY = /^[A-Za-z0-9._-]+$/;

export function validateKeyShape(key) {
  if (typeof key !== 'string' || key.length < 8 || /\s/.test(key)) {
    throw new UserError('That does not look like a router key. Create one on https://hostyourai.com/app/api-keys, or on the My account page of your own router (https://<your-router>/ui#/account).');
  }
}

/** Which backend stores the key on this machine: "keychain" or "file". */
export function backend(env = process.env, platform = process.platform) {
  if (env.HYAI_KEYSTORE === 'file' || env.HYAI_KEYSTORE === 'keychain') return env.HYAI_KEYSTORE;
  return platform === 'darwin' && fs.existsSync(SECURITY_BIN) ? 'keychain' : 'file';
}

/** Returns { key, source } or null. source is "env", "keychain" or "file". */
export function resolveKey(env = process.env) {
  const fromEnv = (env.HYAI_API_KEY || '').trim();
  if (fromEnv) return { key: fromEnv, source: 'env' };
  if (env[ORGANISATION]?.hideSlot) return null;

  if (backend(env) === 'keychain') {
    const key = keychainRead(env);
    if (key) return { key, source: 'keychain' };
  }
  const { key: stored, problem } = readAuthSafely(env);
  const legacy = readLegacy(env);
  if (stored) {
    if (legacy) {
      // A copy between the settings is a secret in the wrong file; a different one is stale.
      if (tidy(env, () => removeFromConfig(env)) && legacy !== stored) {
        process.stderr.write('hyai: config.json held another router key than auth.json; auth.json wins, the one in config.json was removed.\n');
      }
    }
    return { key: stored, source: 'file' };
  }
  if (legacy) {
    // The first move: auth.json first, then the removal, so a failure halfway never loses the key.
    tidy(env, () => {
      writeAuth(legacy, env);
      removeFromConfig(env);
    });
    return { key: legacy, source: 'file' };
  }
  // An auth.json that cannot be read, and no other key to fall back on: say which file to fix.
  if (problem) throw problem;
  return null;
}

/** The file that holds the stored key right now, or null: auth.json, or config.json when the move could not be made. */
export function keyFile(env = process.env) {
  if (readAuthSafely(env).key) return authFile(env);
  if (readLegacy(env)) return configFile(env);
  return null;
}

/** Stores the key and returns where it went: "keychain" or "file". */
export function storeKey(key, env = process.env) {
  validateKeyShape(key);
  refuseLink(env);
  if (backend(env) === 'keychain' && SAFE_KEY.test(key) && keychainWrite(key, env)) {
    // Do not keep an older copy in a file next to the keychain entry.
    removeFromFiles(env);
    return 'keychain';
  }
  writeAuth(key, env);
  removeFromConfig(env);
  return 'file';
}

/** Removes the key everywhere it may be stored. Returns the places it was removed from. */
export function deleteKey(env = process.env) {
  refuseLink(env);
  const removed = [];
  if (backend(env) === 'keychain' && keychainDelete(env)) removed.push('keychain');
  if (removeFromFiles(env)) removed.push('file');
  return removed;
}

/** Where a key comes from or went, in words. A file is named by its real path. */
export function describeSource(source, env = process.env) {
  if (source === 'env') return 'the HYAI_API_KEY environment variable';
  if (source === 'keychain') return 'the macOS keychain';
  let file = authFile(env);
  try {
    file = keyFile(env) || file;
  } catch { /* unreadable: the auth file is where it belongs */ }
  if (file === configFile(env)) return `your hyai settings file (${tilde(file, env)}; it could not be moved to auth.json next to it, which hyai cannot write)`;
  return `your hyai auth file (${tilde(file, env)})`;
}

function tilde(file, env) {
  const home = homeDir(env);
  return home && file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}

const keyIn = (data) => (typeof data.api_key === 'string' && data.api_key !== '' ? data.api_key : null);

/** The key in auth.json, or the reason that file cannot be read (empty, not JSON). Never throws. */
function readAuthSafely(env) {
  try {
    return { key: keyIn(readFile(env, authFile(env))), problem: null };
  } catch (problem) {
    return { key: null, problem };
  }
}

/** A change a read makes on the side. A folder made read-only stays so, and the key works where it is. */
function tidy(env, change) {
  try {
    fs.accessSync(configDir(env), fs.constants.W_OK);
    change();
    return true;
  } catch {
    return false; // done on a later read or login
  }
}

/** Behind a link hyai cannot tell whose file it changes, or keep it 0600: it only reads through one. */
function refuseLink(env) {
  const file = authFile(env);
  let link = false;
  try {
    link = fs.lstatSync(file).isSymbolicLink();
  } catch { /* no auth file */ }
  if (link) throw new UserError(`${tilde(file, env)} is a link; hyai will not write a key through it. Change the file it points at yourself, or remove the link.`);
}

/** The key of an install from before the split: api_key between the settings. */
function readLegacy(env) {
  return keyIn(readFile(env));
}

function writeAuth(key, env) {
  refuseLink(env);
  writeFile({ api_key: key }, env, authFile(env));
}

/** Removes api_key from config.json and leaves every setting. True when there was one. */
function removeFromConfig(env) {
  const data = readFile(env);
  if (!('api_key' in data)) return false;
  delete data.api_key;
  writeFile(data, env);
  return true;
}

/** Removes the key from both files. The auth file holds nothing else, so it goes as a whole. */
function removeFromFiles(env) {
  const file = authFile(env);
  const removed = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  return removeFromConfig(env) || removed;
}

// HYAI_KEYCHAIN_PATH points `security` at one specific keychain file. It exists
// for testing against a throwaway keychain; normally the default keychain is used.
function keychainArgs(env) {
  return env.HYAI_KEYCHAIN_PATH ? [env.HYAI_KEYCHAIN_PATH] : [];
}

function keychainRead(env) {
  const res = spawnSync(
    SECURITY_BIN,
    ['find-generic-password', '-a', KEYCHAIN_ACCOUNT, '-s', KEYCHAIN_SERVICE, '-w', ...keychainArgs(env)],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  );
  if (res.status !== 0 || typeof res.stdout !== 'string') return null;
  const key = res.stdout.trim();
  return key === '' ? null : key;
}

function keychainWrite(key, env) {
  // The command goes to `security -i` on stdin, so the key never shows up in
  // the process list the way a command line argument would.
  const parts = ['add-generic-password', '-U', '-a', KEYCHAIN_ACCOUNT, '-s', KEYCHAIN_SERVICE, '-w', key, ...keychainArgs(env)];
  // The line is split on spaces by `security`, so no part may contain one.
  if (parts.some((part) => /\s/.test(part))) return false;
  const res = spawnSync(SECURITY_BIN, ['-i'], {
    input: `${parts.join(' ')}\n`,
    encoding: 'utf8',
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  if (res.status !== 0) return false;
  // `security -i` can exit 0 even when the command inside failed, so read back.
  return keychainRead(env) === key;
}

function keychainDelete(env) {
  const res = spawnSync(
    SECURITY_BIN,
    ['delete-generic-password', '-a', KEYCHAIN_ACCOUNT, '-s', KEYCHAIN_SERVICE, ...keychainArgs(env)],
    { stdio: 'ignore' },
  );
  return res.status === 0;
}

// The keys of the sign-ins that are not active (profiles.js): on macOS one keychain item each,
// named after a hash of the profile so the name needs no quoting. The active key stays above.
export const fingerprint = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const parkedAccount = (name) => `profile-${fingerprint(name)}`;

/** Parks a key in the keychain. False when there is no keychain here, so the caller keeps it. */
export function parkInKeychain(name, key, env = process.env) {
  if (backend(env) !== 'keychain' || !SAFE_KEY.test(key)) return false;
  const res = spawnSync(SECURITY_BIN, ['-i'], {
    input: `add-generic-password -U -a ${parkedAccount(name)} -s ${KEYCHAIN_SERVICE} -w ${key} ${keychainArgs(env).join(' ')}\n`,
    encoding: 'utf8',
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  return res.status === 0 && parkedInKeychain(name, env) === key;
}

export function parkedInKeychain(name, env = process.env) {
  if (backend(env) !== 'keychain') return null;
  const res = spawnSync(SECURITY_BIN, ['find-generic-password', '-a', parkedAccount(name), '-s', KEYCHAIN_SERVICE, '-w', ...keychainArgs(env)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const key = res.status === 0 && typeof res.stdout === 'string' ? res.stdout.trim() : '';
  return key === '' ? null : key;
}

export function unparkFromKeychain(name, env = process.env) {
  if (backend(env) !== 'keychain') return;
  spawnSync(SECURITY_BIN, ['delete-generic-password', '-a', parkedAccount(name), '-s', KEYCHAIN_SERVICE, ...keychainArgs(env)], { stdio: 'ignore' });
}
