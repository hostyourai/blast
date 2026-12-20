// Claude Desktop on the router, in a window of its own next to the person's own Claude. The app runs
// on another address in its gateway mode, whose settings it reads from configLibrary in its data
// folder: https://claude.com/docs/third-party/claude-desktop/configuration
//
// The app is for Claude models: it refuses another maker's name, and asks that a gateway names a
// model after the model behind it. So only the Claude models the router has a key for go in here,
// never one of the team's own models under a Claude name.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserError } from '../errors.js';
import { appVersion, authArgs, findApp, helperScript, lockRoot, profileRoot } from '../desktop-app.js';
import { SESSION_HEADER } from '../blast.js';
import { writeAtomic } from '../settings.js';
import { correlationMap } from '../telemetry.js';

export { buildConfig } from './codex.js';
export const id = 'claude-desktop';
export const displayName = 'Claude Desktop';
export const mcpGateway = true;
// A Blast seat has no Claude model.
export const carriesSeat = false;
export const installHint = process.platform === 'darwin'
  ? 'Install Claude.app (https://claude.com/download) in /Applications or ~/Applications, or set HYAI_CLAUDE_APP to its path.'
  : 'Claude Desktop on the router requires macOS.';

const DOMAIN = 'com.anthropic.claudefordesktop';
// The app wants a UUID for a saved configuration. One fixed id, so every start finds its own.
const CONFIG_ID = '7f1c2c0e-5d0b-4d43-9a55-6879616931aa';
const CONFIG_NAME = 'HostYourAI router';
// The names the app takes for a Claude model in gateway mode.
const CLAUDE_NAME = /claude|^(?:sonnet|opus|haiku|fable|mythos)(?:-[\d.]+)?$/i;

export function findBinary(env = process.env) {
  return findApp({ name: 'Claude', bundleId: DOMAIN, override: env.HYAI_CLAUDE_APP }, env);
}

export const version = appVersion;

export function lockProfile(baseUrl, env) {
  return lockRoot(id, displayName, baseUrl, env);
}

/** The plan on Claude models only. `access` is the router's word on which it holds a key for. */
export function choosePlan(plan, access) {
  if (plan.router) {
    throw new UserError(`Your team's route (${plan.router.name}) picks the model per request, so another model could answer while Claude Desktop says Claude. Nothing started. `
      + 'Use hyai run chatgpt, or ask your router admin for a key on a model list with Claude in it.');
  }
  const named = plan.models.filter((row) => CLAUDE_NAME.test(row.id));
  if (named.length && !Array.isArray(access?.claude_models)) {
    throw new UserError('Your router did not say which Claude models your key has, so nothing started. Try again. '
      + 'If it stays like this, use the key of your team, or ask your router admin for an update of the router.');
  }
  const real = new Set(named.length ? access.claude_models.map((name) => String(name).toLowerCase()) : []);
  const models = named.filter((row) => real.has(row.id.toLowerCase()));
  if (!models.length) {
    throw new UserError('Claude Desktop only runs Claude models, and your key has none, so nothing started. '
      + "A router admin can add your team's Anthropic key to the router. For the models you have now: hyai run chatgpt");
  }
  const chosen = plan.main.reason === 'your setting' && models.some((row) => row.id === plan.main.id);
  const main = chosen ? plan.main : { id: models[0].id, reason: 'the first Claude model on your key' };
  return { ...plan, models, autopilot: null, main, small: main };
}

/** The profiles of a company's device management, which the app puts before its own settings. */
function managedProfiles() {
  const root = '/Library/Managed Preferences';
  return [path.join(root, `${DOMAIN}.plist`), path.join(root, os.userInfo().username, `${DOMAIN}.plist`)];
}

function settingsFor({ config, telemetry, mcp, root }) {
  const auth = authArgs(config.baseUrl);
  const headers = { ...correlationMap(telemetry) };
  delete headers[SESSION_HEADER];
  const quiet = telemetry && !telemetry.on ? true : undefined;
  return {
    inferenceProvider: 'gateway',
    // The app adds /v1 itself.
    inferenceGatewayBaseUrl: config.baseUrl.replace(/\/v1$/, ''),
    inferenceGatewayAuthScheme: 'bearer',
    inferenceCredentialKind: 'helper-script',
    inferenceCredentialHelper: helperScript(path.join(root, 'router-key'), auth),
    inferenceCustomHeaders: Object.keys(headers).length ? headers : undefined,
    inferenceModels: [config.model, ...config.models.map((row) => row.id).filter((name) => name !== config.model)],
    modelDiscoveryEnabled: false,
    // This window stays on the router. Signing in to Claude.ai is for the person's own window.
    disableDeploymentModeChooser: true,
    // The person's own Claude keeps the app up to date, for both windows.
    disableAutoUpdates: true,
    disableNonessentialTelemetry: quiet,
    disableEssentialTelemetry: quiet,
    managedMcpServers: mcp ? [{
      name: 'hyai', transport: 'http', url: mcp.url, headersHelper: helperScript(path.join(root, 'mcp-headers'), [...auth, 'headers']),
    }] : undefined,
  };
}

export async function prepareLaunch({ bin, config, key, args = [], env = process.env, telemetry, mcp, routerUrl = config.baseUrl, managed = managedProfiles() }) {
  if (args.some((arg) => /^--?user-data-dir(?:=|$)/i.test(arg))) {
    throw new UserError('hyai run claude-desktop manages --user-data-dir to keep this window apart from your own Claude.');
  }
  if (managed.some((file) => fs.existsSync(file))) {
    throw new UserError('Claude Desktop on this Mac is set up by your company, and that setup comes before the router. Nothing started. Ask the people who manage your Mac to put the router in it.');
  }
  const root = profileRoot(id, routerUrl, env);
  // In gateway mode the app reads `<data folder>-3p`, or the folder itself when it ends with that.
  const profile = path.join(root, 'window-3p');
  const library = path.join(profile, 'configLibrary');
  const configFile = path.join(library, `${CONFIG_ID}.json`);
  const metaFile = path.join(library, '_meta.json');
  const notes = [];
  if (!fs.existsSync(configFile)) notes.push('This window has its own chats and settings. No Claude.ai account needed.');
  fs.mkdirSync(library, { recursive: true, mode: 0o700 });
  // New on every start, never merged: a setting left here could send the window, or the key, to
  // another address (an otlpEndpoint can take the same credential). Chats and looks are elsewhere.
  writeAtomic(configFile, JSON.stringify(settingsFor({ config, telemetry, mcp, root }), null, 2) + '\n');
  writeAtomic(metaFile, JSON.stringify({ appliedId: CONFIG_ID, entries: [{ id: CONFIG_ID, name: CONFIG_NAME }] }, null, 2) + '\n');
  // A provider, key or folder of the shell must not reach the Claude Code inside the app.
  const child = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(ANTHROPIC_|CLAUDE)/.test(name)));
  Object.assign(child, { HYAI_API_KEY: key, HYAI_BASE_URL: config.baseUrl });
  notes.push('Claude Desktop is open in its own window, next to your own Claude. Ctrl-C here closes it.');
  return { command: bin, args: [`--user-data-dir=${profile}`, ...args], env: child, configFile, logFile: path.join(root, 'app.log'), notes };
}
