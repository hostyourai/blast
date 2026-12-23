import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { main } from '../src/cli.js';
import { FAKE_KEY, cleanup, mockRouter, sink, tempEnv } from './helpers.js';

// A seat launch of omp with everything around it faked: the router, the seat relay, omp itself and
// the spawn. Used by omp-seat.test.js, omp-args.test.js and omp-env.test.js.

export const FLASH = 'deepseek-ai/DeepSeek-V4.1-Flash';
export const QWEN = 'Qwen/Qwen3.8-27B';
export const SEAT = { id: 8, plan: 'blast', status: 'active', models: [FLASH], allowance: null };
export const RELAY = { base: 'http://127.0.0.1:5998/v1', token: 'blast-relay-test-token' };

function fakeSeatRelay() {
  const started = [];
  const impl = async (opts) => {
    started.push(opts);
    return { ...RELAY, port: 5998, preferred: true, close: async () => {} };
  };
  return { impl, started };
}

// What the stand-in omp says it has: not a copy of a list in src/, which holds none. The real omp's
// own answer is checked in omp-seat.test.js (HYAI_TEST_OMP_BIN).
const CATALOG = { providers: ['openai', 'anthropic', 'openai-codex', 'a-provider-of-next-year', 'hostyourai'], vars: ['OPENAI_API_KEY', 'NEXT_YEAR_PAT', 'GITLAB_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK'] };

/** A stand-in omp that answers --version and the question for its providers the way omp does. */
function ompBin(env, catalog = CATALOG) {
  const dir = path.join(env.HOME, 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'omp');
  const answer = catalog ? `BLAST-OMP-CATALOG ${JSON.stringify(catalog)}` : 'No default model selected.';
  fs.writeFileSync(bin, `#!/bin/sh\n[ "$1" = "--version" ] && { echo "omp/19.8.9"; exit 0; }\npwd > "${dir}/asked-in"\nenv > "${dir}/asked-env"\necho '${answer}'\n${catalog ? '' : 'echo "error: Bun runtime must be >= 1.4.0 (found v1.2.6)" >&2\n'}exit 1\n`, { mode: 0o755 });
  return bin;
}

/** Spawns record the launch files as omp would read them at start (the extension goes when omp exits). */
function recordingSpawn() {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const file = (flag) => { const at = args.indexOf(flag); return at >= 0 ? args[at + 1] : null; };
    const read = (f) => (f && fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null);
    calls.push({ command, args, options, extension: read(file('-e')), extensionFile: file('-e'), overlay: read(file('--config')), overlayFile: file('--config') });
    const child = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => child.emit('exit', 0, null));
    return child;
  };
  return { calls, spawnImpl };
}

/** `blast run omp ...args` on a seat with the seat relay faked; resolves to what happened. */
export async function seated(args = [], { setup = () => {}, seat = SEAT, again = false, home = false, catalog = CATALOG, cwd = null } = {}) {
  const router = await mockRouter({ blast: { kind: 'payg', seats: [seat] } });
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY, HYAI_TELEMETRY: 'off' });
  const relay = fakeSeatRelay();
  try {
    env.HYAI_AGENT_BIN = ompBin(env, catalog);
    setup(env);
    const typed = home ? args.map((a) => a.replace('PROFILE', path.join(env.HOME, '.omp', 'profiles', 'work', 'agent', 'sessions', 'a.jsonl'))) : args;
    const rec = recordingSpawn();
    const err = sink();
    const run = async () => {
      let status = null;
      let error = null;
      try {
        status = await main(['run', 'omp', ...typed], { program: 'blast', env, err, out: sink(), spawnImpl: rec.spawnImpl, seatRelayImpl: relay.impl, seatLookupSleep: async () => {}, ...(cwd ? { cwd: cwd(env) } : {}) });
      } catch (e) {
        error = e;
      }
      return { status, error };
    };
    const first = await run();
    const second = again ? await run() : null;
    const dir = rec.calls[0] && rec.calls[0].options.env.PI_CODING_AGENT_DIR;
    const files = {};
    if (dir && fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) files[name] = fs.readFileSync(path.join(dir, name), 'utf8');
    const askedFile = path.join(env.HOME, 'agents', 'asked-env');
    const asked = fs.existsSync(askedFile) ? fs.readFileSync(askedFile, 'utf8') : '';
    return { ...first, second, asked, calls: rec.calls, text: err.text(), relay, env, dir, files, routerUrl: router.baseUrl, seen: router.seen };
  } finally {
    cleanup(env);
    await router.close();
  }
}
