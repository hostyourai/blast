import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from '../errors.js';
import { executable, homeDir } from '../paths.js';
import { correlationMap } from '../telemetry.js';
import * as claude from './claude.js';
import * as codex from './codex.js';

export const id = 'conductor';
export const displayName = 'Conductor';
export const platform = 'darwin';
// One line for a Mac without the app and for another system: true in both places.
export const installHint = 'Conductor.app is not in /Applications or ~/Applications. Install it there; Conductor is a macOS app.';

export function findBinary(env = process.env) {
  if (process.platform !== platform) return null;
  if (env.HYAI_AGENT_BIN) return executable(env.HYAI_AGENT_BIN) ? env.HYAI_AGENT_BIN : null;
  for (const dir of ['/Applications', path.join(homeDir(env), 'Applications')]) {
    for (const name of ['Conductor', 'conductor']) {
      const bin = path.join(dir, 'Conductor.app', 'Contents', 'MacOS', name);
      if (executable(bin)) return bin;
    }
  }
  return null;
}

// Asking the app for --version would start it without the router.
export function version(bin) {
  const plist = path.resolve(path.dirname(bin), '..', 'Info.plist');
  const result = spawnSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', plist], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function buildConfig(options) {
  return { claude: claude.buildConfig(options), codex: codex.buildConfig(options) };
}

// Conductor starts Codex itself. The environment selects a private config instead of CLI -c flags.
function codexSettings({ model, baseUrl }, headers) {
  return [
    `model_provider = "${codex.PROVIDER_ID}"`,
    `model = ${JSON.stringify(model)}`,
    'check_for_update_on_startup = false',
    'features.apps = false',
    'shell_environment_policy.exclude = ["HYAI_CODEX_KEY", "ANTHROPIC_AUTH_TOKEN", "OTEL_EXPORTER_OTLP_HEADERS"]',
    'analytics.enabled = false',
    'otel.metrics_exporter = "none"',
    `experimental_realtime_ws_base_url = ${JSON.stringify(codex.voiceBase(baseUrl))}`,
    `[model_providers.${codex.PROVIDER_ID}]`,
    'name = "HostYourAI"',
    `base_url = ${JSON.stringify(baseUrl)}`,
    'env_key = "HYAI_CODEX_KEY"',
    'wire_api = "responses"',
    `[model_providers.${codex.PROVIDER_ID}.http_headers]`,
    ...Object.entries(headers).map(([name, value]) => `"${name}" = ${JSON.stringify(value)}`),
    '',
  ].join('\n');
}

function openLog(logFile) {
  // Open without truncating, including on relaunch. Check the descriptor we pass to the app.
  const { O_WRONLY, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(logFile, O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new UserError('Expected a private regular file for app.log.');
    fs.fchmodSync(fd, 0o600);
    fs.ftruncateSync(fd);
    return fd;
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    throw error;
  }
}

export function prepareLaunch({ bin, config, key, args = [], env = process.env, cacheDir, keepDir = cacheDir, telemetry }) {
  // A second instance hands off to the first, which keeps its original environment.
  const check = spawnSync('/usr/bin/pgrep', ['-ix', '-u', String(process.getuid()), 'Conductor'], { stdio: 'ignore' });
  if (check.status === 0) throw new UserError('Quit Conductor first, then run hyai run conductor again.');
  if (check.status !== 1) throw new UserError('Could not check whether Conductor is running.');

  // The app can open several repositories. No request should carry an app-wide Board id.
  telemetry = { ...telemetry, launchId: null };
  const launch = claude.prepareLaunch({ bin, config: config.claude, key, env, cacheDir: null, telemetry, oneModel: false });
  const child = launch.env;
  for (const name of [
    'HYAI_AGENT_BIN', 'HYAI_API_KEY', 'CODEX_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'OPENAI_API_KEY', 'AI_GATEWAY_API_KEY',
    // Signal-specific endpoints would receive the router's shared telemetry credential.
    'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  ]) delete child[name];
  const custom = (child.ANTHROPIC_CUSTOM_HEADERS || '').split('\n').filter((s) => s && !/^\s*(authorization|x-api-key)\s*:/i.test(s));
  child.ANTHROPIC_CUSTOM_HEADERS = [...custom, 'x-hyai-client: conductor'].join('\n');
  child.OPENAI_BASE_URL = config.codex.baseUrl;
  // Only the provider with a fixed base_url reads this variable.
  child.HYAI_CODEX_KEY = key;

  // The log stays when the app has closed, so never in the folder of one launch (budget.js).
  const root = path.join(keepDir, id);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(root).isSymbolicLink()) throw new UserError('The Conductor cache must be a private folder.');
  fs.chmodSync(root, 0o700);
  const home = fs.mkdtempSync(path.join(root, 'codex-'));
  child.CODEX_HOME = home;
  const configFile = path.join(home, 'config.toml');
  const headers = { ...correlationMap(telemetry), 'x-hyai-client': id };
  let fd;
  const cleanup = () => {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(home, { recursive: true, force: true });
  };
  try {
    fs.writeFileSync(configFile, codexSettings(config.codex, headers), { flag: 'wx', mode: 0o600 });
    fd = openLog(path.join(root, 'app.log'));
  } catch (error) {
    cleanup();
    throw error;
  }
  launch.notes.push('In Conductor, choose API key mode for Codex and clear conflicting keys in Settings → Environment.');
  return { ...launch, args, configFile, multiFolder: true, stdio: ['ignore', fd, fd], cleanup };
}
