import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Per-user locations. Nothing here ever points into a project directory.

export function configDir(env = process.env) {
  const base = env.XDG_CONFIG_HOME || path.join(homeDir(env), '.config');
  return path.join(base, 'hyai');
}

export function configFile(env = process.env) {
  return path.join(configDir(env), 'config.json');
}

/** The router key, in a file of its own next to the settings, so config.json holds no secret. */
export function authFile(env = process.env) {
  return path.join(configDir(env), 'auth.json');
}

export function cacheDir(env = process.env) {
  const base = env.XDG_CACHE_HOME || path.join(homeDir(env), '.cache');
  return path.join(base, 'hyai');
}

/** Per-user data that has to outlive a cache clean, such as T3 Code's threads under hyai. */
export function dataDir(env = process.env) {
  const base = env.XDG_DATA_HOME || path.join(homeDir(env), '.local', 'share');
  return path.join(base, 'hyai');
}

/**
 * hyai's own folder, made by the one-line installer (public/cli/install.sh): its launcher, its
 * Node when the machine has no usable one, and its OpenCode. Fixed, so every hyai finds it.
 */
export function ownDir(env = process.env) {
  return path.join(homeDir(env), '.hyai');
}

/**
 * The Blast installer's folder (public/cli/blast/install.sh): its launcher, its Node and this
 * program under its name blast. BLAST_HOME moves it; the installer's launcher always sets it.
 */
export function blastHome(env = process.env) {
  return env.BLAST_HOME || path.join(homeDir(env), '.blast');
}

export function homeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

export function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
