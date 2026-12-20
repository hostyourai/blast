import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { launchFile, writeLaunchFile } from '../launch-files.js';
import { executable, homeDir } from '../paths.js';
import { correlationMap } from '../telemetry.js';
import * as pi from './pi.js';

export const id = 'deepseek';
export const displayName = 'DeepSeek Harness';
export const testedVersion = '0.3.0-rc.4';
export const installHint = `Install DeepSeek Harness with npm install -g @deepseek-ai/dsh@${testedVersion}`;

export function findBinary(env = process.env) {
  if (env.HYAI_AGENT_BIN) return executable(env.HYAI_AGENT_BIN) ? env.HYAI_AGENT_BIN : null;
  const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  dirs.push(path.join(homeDir(env), '.local', 'bin'));
  return dirs.map((dir) => path.join(dir, process.platform === 'win32' ? 'dsh.cmd' : 'dsh')).find(executable) || null;
}

// A nested launch can inherit credentials from any of the other adapters, including
// a bearer header for the outer session's telemetry. Even --version runs third-party code.
const outerCredentials = new Set([
  'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY',
]);

function cleanEnv(env) {
  const child = { ...env };
  for (const name of Object.keys(child)) {
    if (/^OTEL_|^HYAI_.*_KEY$/i.test(name) || outerCredentials.has(name.toUpperCase())) delete child[name];
  }
  child.DSH_TELEMETRY_DISABLED = '1';
  return child;
}

export function version(bin, env = process.env) {
  const result = spawnSync(bin, ['--version'], { env: cleanEnv(env), encoding: 'utf8', timeout: 10000 });
  if (result.status !== 0) return null;
  return result.stdout.trim().match(/^(?:dsh v?)?(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/)?.[1] || null;
}

// dsh uses pi-ai. Chat Completions carries tools, image parts and reasoning_effort directly.
// Pi uses null for an unavailable level. dsh rejects it except for the special level "off".
export function buildConfig(options) {
  const { models, model } = pi.buildConfig(options);
  const provider = models.providers[pi.PROVIDER_ID];
  const rows = provider.models.map(({ id, name, input, contextWindow, maxTokens, thinkingLevelMap }) => {
    const levels = Object.entries(thinkingLevelMap || {}).filter(([, value]) => value);
    return { id, name, input, contextWindow, maxTokens, reasoningEfforts: levels.length ? Object.fromEntries(levels) : false };
  });
  return { baseURL: provider.baseUrl, api: provider.api, models: rows, model };
}

// The launcher stops parsing options at the first app argument (including a headless task).
function sessionArgs(args) {
  if (args[0] === '--profile') return [args.slice(0, 2), args.slice(2)];
  if (!args.length || (args[0].startsWith('-') && !args[0].startsWith('--profile='))) return [['web'], args];
  return [args.slice(0, 1), args.slice(1)];
}

export function prepareLaunch({ bin, config, key, args = [], env = process.env, cacheDir, telemetry }) {
  const child = cleanEnv(env);
  const [profile, rest] = sessionArgs(args);
  // Plugin scripts inherit the environment. A default dump rejects every overlay.
  if (args[0] === 'plugin' || rest[0] === '--dump-default-config') {
    return { command: bin, args: [...profile, ...rest], env: child, configFile: null, notes: [], multiFolder: true };
  }
  const installed = version(bin, env);
  const web = ['web', '--profile=web'].includes(profile.at(-1));
  const notes = web ? ['Older conversations keep the model and provider they started with.'] : [];
  const headers = correlationMap(telemetry);
  if (web) delete headers['x-hyai-launch'];
  if (installed && installed.split('.', 2).join('.') !== testedVersion.split('.', 2).join('.')) {
    notes.push(`DeepSeek Harness ${installed} is a preview. This launch was tested with ${testedVersion}.`);
  }

  // A stored credential outranks the environment. A fresh reference cannot collide with one,
  // and dsh-subprocess scrubs KEY names before starting commands for the model.
  const nonce = randomBytes(12).toString('hex');
  const apiKeyEnv = `HYAI_DSH_${nonce}_KEY`;
  const { model, ...route } = config;
  const provider = pi.PROVIDER_ID;
  const row = {
    id: 'llm-pi-ai-hostyourai',
    name: '@deepseek-ai/dsh-llm-pi-ai/provider',
    config: { provider, displayName: 'HostYourAI', apiKeyEnv, ...route, headers },
  };
  // An insert adds one route. Overriding llm-pi-ai.config would replace all the user's providers.
  const patch = [{ insert: [row] }, { id: 'agent-default-model', config: { provider, model } }];
  const file = writeLaunchFile(launchFile(cacheDir, 'dsh.yml'), JSON.stringify(patch) + '\n');
  return {
    command: bin, args: [...profile, '--patch', file, ...rest], env: { ...child, [apiKeyEnv]: key },
    configFile: file, notes, multiFolder: web, cleanup: () => fs.rmSync(file, { force: true }),
  };
}
