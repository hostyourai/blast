// What the desktop apps share (ChatGPT, Claude Desktop): where the app is, a folder of its own per
// router, one window per folder, and the helpers through which the app asks for the router key.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { HYAI_BIN, shellWord } from './board.js';
import { lockFolder } from './chatgpt-lock.js';
import { UserError } from './errors.js';
import { dataDir, homeDir } from './paths.js';
import { writeAtomic } from './settings.js';

function bundleValue(bin, field) {
  const plist = path.resolve(path.dirname(bin), '..', 'Info.plist');
  const result = spawnSync('/usr/bin/plutil', ['-extract', field, 'raw', plist], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** The program inside `<name>.app`: the one `override` names, else from the Applications folders. */
export function findApp({ name, bundleId, override }, env = process.env) {
  if (process.platform !== 'darwin') return null;
  const apps = override ? [override] : [`/Applications/${name}.app`, path.join(homeDir(env), `Applications/${name}.app`)];
  for (const app of apps) {
    const bin = path.resolve(app, 'Contents', 'MacOS', name);
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      if (fs.statSync(bin).isFile() && bundleValue(bin, 'CFBundleIdentifier') === bundleId) return bin;
    } catch { /* try the other Applications folder */ }
  }
  return null;
}

// Asking the GUI for --version would launch the person's ordinary profile.
export function appVersion(bin) {
  return bundleValue(bin, 'CFBundleShortVersionString');
}

export function profileRoot(id, baseUrl, env) {
  const router = createHash('sha256').update(baseUrl).digest('hex').slice(0, 20);
  return path.resolve(dataDir(env), id, router);
}

export function lockRoot(id, name, baseUrl, env) {
  const root = profileRoot(id, baseUrl, env);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return lockFolder(root, `${name} is already open on this router: use that window, or close it first`);
}

/**
 * hyai's own command that prints the key of this launch, for the one router it is for. The name is
 * in the settings of windows that are open during an update, so it stays.
 */
export function authArgs(baseUrl) {
  return [HYAI_BIN, '_chatgpt-auth', baseUrl];
}

/** Prints the key as a bare token, or as a JSON object of headers for an MCP server. */
export function desktopAuth([baseUrl, format], { env = process.env, out = process.stdout } = {}) {
  if (out.isTTY) throw new UserError('Cannot write a router credential to a terminal.');
  const key = env.HYAI_API_KEY?.trim();
  if (!key || !baseUrl || env.HYAI_BASE_URL !== baseUrl) throw new UserError('The active router changed. Close the app and start it again with hyai run.');
  out.write((format === 'headers' ? JSON.stringify({ Authorization: `Bearer ${key}` }) : key) + '\n');
  return 0;
}

// The apps take one absolute path and quote nothing, so a path with spaces goes in a script.
export function helperScript(file, args) {
  writeAtomic(file, `#!/bin/sh\nexec ${[process.execPath, ...args].map(shellWord).join(' ')}\n`, 0o700);
  return file;
}
