import fs from 'node:fs';
import path from 'node:path';
import { UserError } from '../errors.js';
import { appVersion, authArgs, findApp, helperScript, lockRoot, profileRoot } from '../desktop-app.js';
import { routerTools } from '../mcp-servers.js';
import { writeAtomic } from '../settings.js';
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

export function findBinary(env = process.env) {
  return findApp({ name: 'ChatGPT', bundleId: 'com.openai.codex', override: env.HYAI_CHATGPT_APP }, env);
}

export const version = appVersion;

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

function settingsFor({ config, models, telemetry, mcp, home }) {
  const args = authArgs(config.baseUrl);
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
      // Codex 0.178 takes an absolute executable path when granting the helper environment variables.
      // Its shell command form cannot reliably quote paths with spaces under that restriction.
      http_headers_helper: mcp && helperScript(path.join(home, 'mcp-headers'), [...args, 'headers']),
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

export function lockProfile(baseUrl, env) {
  return lockRoot(id, 'ChatGPT', baseUrl, env);
}

export async function prepareLaunch({ bin, config, key, args = [], env = process.env, telemetry, mcp, fetchImpl, routerUrl = config.baseUrl }) {
  if (args.some((arg) => /^--?user-data-dir(?:=|$)/i.test(arg))) {
    throw new UserError('hyai run chatgpt manages --user-data-dir to keep your chats separate.');
  }
  // On a Blast seat config.baseUrl is this launch's relay. Chats belong to the router behind it.
  const root = profileRoot(id, routerUrl, env);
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
