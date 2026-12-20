// The approved MCP servers of a team router (11 Dec 2026): every server the
// key may use is at one address on the router, /v1/mcp, with the person's own credential as the
// Bearer token. `hyai run` hands that address to the agent it starts, in the agent's own setting
// for one session (an adapter with `mcpGateway`), and writes nothing into the user's own config.
// An agent that takes no MCP server for one session gets a line saying what to add.

/** The variable that carries the credential for the gateway where an agent reads it by name. */
export const MCP_KEY_ENV = 'HYAI_MCP_KEY';

/** The server's name in the agent: its tools show as mcp__hyai__<server>__<tool> in Claude Code. */
export const MCP_NAME = 'hyai';

export function routerTools(mcp) {
  if (!Array.isArray(mcp?.router_tools)) return [];
  return mcp.router_tools.filter((name) => typeof name === 'string' && /^hyai__[a-z0-9_]+$/.test(name));
}

/**
 * The gateway for this key, from GET /api/me, or null. The address is always the router's own
 * origin: the key never goes to another address, whatever an answer names.
 */
export function mcpFrom(me, baseUrl) {
  const m = me && typeof me === 'object' ? me.mcp : null;
  if (!m || typeof m !== 'object') return null;
  const servers = Number.isInteger(m.servers) ? m.servers : 0;
  if (servers < 1) return null;
  try {
    const gateway = { url: `${new URL(baseUrl).origin}/v1/mcp`, servers };
    if (Array.isArray(m.router_tools)) gateway.router_tools = m.router_tools;
    return gateway;
  } catch {
    return null;
  }
}

/** What hyai says at the start of a session that has the gateway. */
export function mcpLine(mcp) {
  return `${mcp.servers === 1 ? 'the MCP server' : `${mcp.servers} MCP servers`} of your team ${mcp.servers === 1 ? 'is' : 'are'} in this session (${MCP_NAME}).`;
}

/** For an agent that takes no MCP server for one session: what to add to its own config. */
export function mcpNote(agentName, url) {
  return `your team's MCP servers are at ${url}, with your router key as the Bearer token. ${agentName} takes no MCP server for one session, so add it to its own MCP config to use them.`;
}
