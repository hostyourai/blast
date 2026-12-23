import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from '../errors.js';
import { cleanRouterText } from '../format.js';
import { probeEnv } from '../probe-env.js';
import { isKeyName, isOmpName } from './omp-env.js';
import { writeExtension } from './pi.js';

// Which providers the installed omp has, and the variables it reads their keys from: asked of omp
// itself, before a seat session starts. omp can only switch providers off by name (disabledProviders
// has no "all but"), and a list written here would be a list of one version of omp.
//
// omp has no command that prints this, so blast starts it with an extension that reads omp's own
// catalogue (its package pi-catalog, 19.8.9; the npm package and the standalone binary both resolve
// it for an extension), writes one line and ends the process before a session exists. Under half a
// second, in a folder of blast's own: no project files, no setup of the person, no keys.

const MARK = 'BLAST-OMP-CATALOG ';

const SOURCE = `// Written by blast to ask omp which providers it has, and removed after the answer: do not edit.
import { writeSync } from 'node:fs';
export default async function () {
  try {
    const [rules, auth, models] = await Promise.all([
      import('@oh-my-pi/pi-catalog/compat/providers'),
      import('@oh-my-pi/pi-catalog/compat/auth'),
      import('@oh-my-pi/pi-catalog/models'),
    ]);
    const entries = rules.providerEntries();
    const logins = auth.authProviders();
    const providers = [...Object.keys(entries), ...logins.map((l) => l.id), ...models.getBundledProviders()];
    const vars = [
      ...Object.values(entries).flatMap((e) => e.envVars || []),
      ...logins.flatMap((l) => (l.env && l.env.vars) || []),
      ...Object.keys(entries).map((name) => rules.providerBaseUrlEnv(name)).filter(Boolean),
    ];
    writeSync(1, ${JSON.stringify(`\n${MARK}`)} + JSON.stringify({ providers, vars }) + '\\n');
  } finally {
    // omp refuses process.exit() while it loads an extension, and nothing after this may run.
    process.kill(process.pid, 'SIGKILL');
  }
}
`;

const names = (value) => (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string' && v) ? [...new Set(value)].sort() : null);

function answerIn(stdout) {
  const line = String(stdout || '').split('\n').find((l) => l.startsWith(MARK));
  if (!line) return null;
  try {
    const { providers, vars } = JSON.parse(line.slice(MARK.length));
    return names(providers) && names(vars) ? { providers: names(providers), vars: names(vars) } : null;
  } catch {
    return null;
  }
}

/** { providers, vars } of the omp at `bin`; stops the launch when omp does not say. */
export function ompCatalog({ bin, env, cacheDir }) {
  const dir = path.join(cacheDir, 'omp', 'ask');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = writeExtension(path.join(cacheDir, 'omp'), SOURCE, 'omp');
  const clean = Object.fromEntries(Object.entries(probeEnv(env)).filter(([name]) => !isKeyName(name) && !isOmpName(name)));
  let said = '';
  try {
    // The model exists nowhere: should the extension not load, omp stops there and asks nobody.
    const res = spawnSync(bin, ['launch', '--no-extensions', '-e', file, '--offline', '--no-session', '--model', 'blast/none', '-p', 'x'], {
      cwd: dir,
      env: { ...clean, OMP_PROFILE: 'default', PI_CONFIG_DIR: '.omp', PI_CODING_AGENT_DIR: dir },
      encoding: 'utf8',
      timeout: 20000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const found = answerIn(res.stdout);
    if (found) return found;
    said = cleanRouterText(String(res.stderr || '').split('\n').map((l) => l.trim()).find((l) => /^error\b/i.test(l)) || '').slice(0, 200);
  } finally {
    fs.rmSync(file, { force: true });
  }
  throw new UserError(`This omp does not tell blast which providers it has, so blast cannot switch the others off for your Blast seat and nothing started. ${said ? `omp said: ${said}` : 'Update omp (omp update) and try again'}, or pay as you go: blast run omp --pay-as-you-go`);
}
