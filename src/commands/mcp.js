import { loadSettings } from '../settings.js';
import { requireKey, assertKeyFits } from '../session.js';
import { OWN, routerKind } from '../routers.js';
import { UserError } from '../errors.js';

/** What stands where the key goes, unless --key asks for the real one. */
export const KEY_PLACEHOLDER = '<your-router-key>';

/** The MCP endpoint of a router of your own: Control, with the rights of the key you connect with. */
export function mcpUrl(baseUrl) {
  return `${new URL(baseUrl).origin}/api/mcp`;
}

/** The generic block most MCP clients read (Claude Code's .mcp.json, Cursor, and others). */
export function mcpServersBlock(url, key) {
  return { mcpServers: { control: { type: 'http', url, headers: { Authorization: `Bearer ${key}` } } } };
}

/** The Claude Code command that adds the same server. */
export function claudeCommand(url, key) {
  return `claude mcp add --transport http control ${url} --header "Authorization: Bearer ${key}"`;
}

/**
 * hyai mcp [--key] [--json]: the ready-made config to set up your router (teams, models, keys,
 * users) from Claude Code or any other MCP client. Prints only; the key is a placeholder unless
 * --key is given, and it is never written to a file from here.
 */
export async function mcp(args, { env = process.env, out = process.stdout } = {}) {
  const unknown = args.find((a) => a !== '--key' && a !== '--json');
  if (unknown) throw new UserError(`Unknown option "${unknown}". Usage: hyai mcp [--key] [--json]`, 2);
  const settings = loadSettings(env);
  if (routerKind(settings.base_url) !== OWN) {
    throw new UserError('Control over MCP belongs to a router of your own. Point hyai at it first: hyai login --router https://<your-router>');
  }
  let key = KEY_PLACEHOLDER;
  if (args.includes('--key')) {
    key = requireKey(env).key;
    assertKeyFits(key, settings, env);
  }
  const url = mcpUrl(settings.base_url);
  const block = JSON.stringify(mcpServersBlock(url, key), null, 2);
  if (args.includes('--json')) {
    out.write(`${block}\n`);
    return 0;
  }
  out.write(`Control over MCP: set up teams, models, keys and users on your router from Claude Code,
Loes or any other MCP client. Every call runs with the rights of the key you connect with.

Endpoint
  ${url}

Claude Code
  ${claudeCommand(url, key)}

Any MCP client (mcpServers)
${block.replace(/^/gm, '  ')}
${key === KEY_PLACEHOLDER ? `
Put your router key where it says ${KEY_PLACEHOLDER}, or run "hyai mcp --key" to print it in.
` : `
This output holds your router key. Keep it out of files you share or commit.
`}`);
  return 0;
}
