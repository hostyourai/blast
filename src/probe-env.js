// The environment of a probe of an agent (its version, its bundled model list): the shell's, without
// a key of ours. A probe runs the agent's own binary before any launch is prepared, so it gets
// nothing the launch would keep from it (second read of 18 Dec 2026: an exported HYAI_API_KEY
// reached the agent through its version probe before the seat launch took it away).

const OURS = ['HYAI_API_KEY', 'HYAI_ENDPOINT_KEY', 'HYAI_MCP_KEY'];

/** `env` without our keys, under their own names or held in any other variable. */
export function probeEnv(env = process.env) {
  const secrets = OURS.map((name) => env[name]).filter((v) => typeof v === 'string' && v.length >= 8);
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (OURS.includes(name)) continue;
    if (typeof value === 'string' && secrets.some((s) => value.includes(s))) continue;
    out[name] = value;
  }
  return out;
}
