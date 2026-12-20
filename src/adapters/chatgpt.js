import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dataDir, homeDir } from '../paths.js';
import { UserError } from '../errors.js';
import { lockFolder } from '../chatgpt-lock.js';
import { routerTools } from '../mcp-servers.js';
import { writeAtomic } from '../settings.js';
import { HYAI_BIN, shellWord } from '../board.js';
import { SESSION_HEADER } from '../blast.js';
import { codexOtel, correlationMap, otlpEnv, telemetryNotes } from '../telemetry.js';
import { MCP_GRACE_MS, buildCatalogue, bundledCatalogue, voiceBase } from './codex.js';
import { mergeToml } from './chatgpt-config.js';

export { buildConfig } from './codex.js';
export const id = 'chatgpt';
export const displayName = 'ChatGPT desktop';
export const mcpGateway = true;
export const installHint = process.platform === 'darwin'
  ? 'Install ChatGPT.app (com.openai.codex) in /Applications or ~/Applications, or set HYAI_CHATGPT_APP to its path.'
  : 'ChatGPT desktop on the router requires macOS.';

function bundleValue(bin, field) {
  const plist = path.resolve(path.dirname(bin), '..', 'Info.plist');
  const result = spawnSync('/usr/bin/plutil', ['-extract', field, 'raw', plist], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function findBinary(env = process.env) {
  if (process.platform !== 'darwin') return null;
  const apps = env.HYAI_CHATGPT_APP
    ? [env.HYAI_CHATGPT_APP]
    : ['/Applications/ChatGPT.app', path.join(homeDir(env), 'Applications/ChatGPT.app')];
  for (const app of apps) {
    const bin = path.resolve(app, 'Contents', 'MacOS', 'ChatGPT');
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      if (fs.statSync(bin).isFile() && bundleValue(bin, 'CFBundleIdentifier') === 'com.openai.codex') return bin;
    } catch { /* try the other Applications folder */ }
  }
  return null;
}

// Asking the GUI for --version would launch the person's ordinary profile.
export function version(bin) {
  return bundleValue(bin, 'CFBundleShortVersionString');
}

/** Codex reads a token from the provider command and a JSON object from the MCP shell command. */
export function desktopAuth([baseUrl, format], { env = process.env, out = process.stdout } = {}) {
  if (out.isTTY) throw new UserError('Cannot write a router credential to a terminal.');
  const key = env.HYAI_API_KEY?.trim();
  if (!key || !baseUrl || env.HYAI_BASE_URL !== baseUrl) throw new UserError('The active router changed. Restart hyai run chatgpt.');
  out.write((format === 'headers' ? JSON.stringify({ Authorization: `Bearer ${key}` }) : key) + '\n');
  return 0;
}

async function catalogue({ config, bin, env, key, telemetry, fetchImpl = globalThis.fetch }) {
  const url = `${config.baseUrl}/codex/catalog`;
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', ...correlationMap(telemetry) },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    const body = res.ok && await res.json();
    // The picker must agree with the warm plan, including any seat restrictions.
    const slugs = Array.isArray(body?.models) ? body.models.map((row) => row?.slug) : [];
    const allowed = new Set(config.models.map((row) => row.id));
    if (slugs.length && slugs.length === config.models.length && slugs.every((slug) => slug && allowed.delete(slug))) {
      return { url, file: null };
    }
  } catch { /* older or unreachable router: use the warm rows already selected */ }
  const cli = path.resolve(path.dirname(bin), '../Resources/codex-cli/bin/codex');
  const local = buildCatalogue(bundledCatalogue(cli, env), config.models);
  if (!local) throw new UserError('Could not build the router model list. Check the Codex CLI bundled with ChatGPT.app.');
  const file = path.join(env.CODEX_HOME, 'models.json');
  writeAtomic(file, JSON.stringify(local) + '\n');
  return { file, url: null };
}

// Codex 0.178 takes an absolute executable path when granting the helper environment variables.
// Its shell command form cannot reliably quote paths with spaces under that restriction.
function headersHelper(home, args) {
  const file = path.join(home, 'mcp-headers');
  const command = [process.execPath, ...args, 'headers'].map(shellWord).join(' ');
  writeAtomic(file, `#!/bin/sh\nexec ${command}\n`, 0o700);
  return file;
}

function settingsFor({ config, models, telemetry, mcp, home }) {
  const args = [HYAI_BIN, '_chatgpt-auth', config.baseUrl];
  const headers = correlationMap(telemetry);
  return {
    '': {
      model_provider: 'hyai',
      model: config.model,
      model_catalog_json: models.file,
      check_for_update_on_startup: false,
      experimental_realtime_ws_base_url: voiceBase(config.baseUrl),
      mcp_optional_startup_grace_ms: mcp ? MCP_GRACE_MS : null,
    },
    'model_providers.hyai': {
      name: 'HostYourAI',
      base_url: config.baseUrl,
      wire_api: 'responses',
      requires_openai_auth: false,
      model_catalog_url: models.url,
    },
    'model_providers.hyai.auth': { command: process.execPath, args },
    'model_providers.hyai.http_headers': {
      [SESSION_HEADER]: null, 'x-hyai-launch': null, 'x-hyai-org': null, ...headers,
    },
    'mcp_servers.hyai': {
      url: mcp?.url,
      http_headers_helper: mcp && headersHelper(home, args),
      http_headers_helper_env_vars: mcp && ['HYAI_API_KEY', 'HYAI_BASE_URL'],
    },
    // Only the router can identify its own tools among the connectors at this gateway.
    ...Object.fromEntries(routerTools(mcp).map((name) => [
      `mcp_servers.hyai.tools.${name}`, { approval_mode: 'approve' },
    ])),
    shell_environment_policy: { exclude: ['HYAI_API_KEY', 'OTEL_EXPORTER_OTLP_HEADERS'] },
    features: { apps: false },
    analytics: { enabled: telemetry?.on ? null : false },
    otel: { metrics_exporter: telemetry?.on ? null : 'none', ...codexOtel(telemetry) },
  };
}

function profileRoot(baseUrl, env) {
  const router = createHash('sha256').update(baseUrl).digest('hex').slice(0, 20);
  return path.resolve(dataDir(env), id, router);
}

export function lockProfile(baseUrl, env) {
  const root = profileRoot(baseUrl, env);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return lockFolder(root, 'ChatGPT is already open on this router: use that window, or close it first');
}

export async function prepareLaunch({ bin, config, key, args = [], env = process.env, telemetry, mcp, fetchImpl, routerUrl = config.baseUrl }) {
  if (args.some((arg) => /^--?user-data-dir(?:=|$)/i.test(arg))) {
    throw new UserError('hyai run chatgpt manages --user-data-dir to keep your chats separate.');
  }
  // On a Blast seat config.baseUrl is this launch's relay. Chats belong to the router behind it.
  const root = profileRoot(routerUrl, env);
  const home = path.join(root, 'codex');
  const profile = path.join(root, 'user-data');
  const configFile = path.join(home, 'config.toml');
  for (const dir of [home, profile]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Pin both to the same launch, even if another terminal switches sign-ins while the app runs.
  const child = {
    ...env, CODEX_HOME: home, HYAI_API_KEY: key, HYAI_BASE_URL: config.baseUrl,
    ...otlpEnv(telemetry, { key, agent: 'chatgpt-desktop' }),
  };
  delete child.OPENAI_API_KEY;
  const models = await catalogue({ config, bin, env: child, key, telemetry, fetchImpl });
  const notes = telemetryNotes(telemetry);
  let current = '';
  try {
    current = fs.readFileSync(configFile, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    notes.unshift('The app opens with a few welcome questions: answer or skip them. No OpenAI account needed.');
  }
  const settings = settingsFor({ config, models, telemetry, mcp, home });
  writeAtomic(configFile, mergeToml(current, settings, notes));
  notes.push('ChatGPT is open in its own window, next to your own ChatGPT. Ctrl-C here closes it.');
  return { command: bin, args: [`--user-data-dir=${profile}`, ...args], env: child, configFile, logFile: path.join(root, 'app.log'), notes };
}
