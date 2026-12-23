// OpenCode plugin of blast for `opencode acp` (22 Dec 2026): OpenCode asks before every
// command and every file change, and the app that runs it (T3 Code) answers by its own mode.
//
// Over the Agent Client Protocol the app can only decide about what the agent asks, and OpenCode
// allows everything unless told otherwise: T3 Code's supervised mode ran commands without a word.
// In its full access mode T3 Code answers by itself, so nobody is asked more there.
//
// Only "allow" becomes "ask". What a person or a project denies stays denied, and so does the
// plan agent's rule that it edits nothing: the last matching rule wins in OpenCode, so asking
// may not simply be added at the end. That is why this is a plugin and not a line of config.
//
// It fails closed. blast pins the GUARD rule, which denies every tool, and only this plugin takes
// it away. An OpenCode that does not load the plugin runs nothing, instead of everything.

/** Every tool, written in a way nobody else writes it. Also in adapters/opencode.js (askFirst). */
export const GUARD = '**';

const matches = (pattern, action) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(action);

/** OpenCode 2: an agent's rules in order, { action, resource, effect }. */
const GATED = ['shell', 'edit', 'external_directory'];

export function askRules(rules) {
  return rules.filter((r) => r.action !== GUARD).flatMap((r) => {
    if (r.effect !== 'allow') return [r];
    if (GATED.includes(r.action)) return [{ ...r, effect: 'ask' }];
    return [r, ...GATED.filter((action) => matches(r.action, action)).map((action) => ({ ...r, action, effect: 'ask' }))];
  });
}

/** OpenCode 1: the `permission` of a config, { tool: "allow" | { pattern: "allow" } } or one word for all. */
const GATED_1 = ['bash', 'edit'];
const asked = (rule) => (typeof rule === 'string' ? (rule === 'allow' ? 'ask' : rule) : Object.fromEntries(Object.entries(rule).map(([k, v]) => [k, v === 'allow' ? 'ask' : v])));

export function askPermission(permission) {
  const given = typeof permission === 'string' ? { '*': permission } : permission || {};
  const out = {};
  for (const [tool, rule] of Object.entries(given)) {
    if (tool === GUARD) continue;
    if (GATED_1.includes(tool)) {
      // Taken out and put back, so it comes after a wider rule that was written before it.
      delete out[tool];
      out[tool] = asked(rule);
      continue;
    }
    out[tool] = rule;
    for (const gated of GATED_1.filter((g) => matches(tool, g))) {
      delete out[gated];
      out[gated] = asked(rule);
    }
  }
  return out;
}

/** The agents of OpenCode 1 that may not edit: a rule for everybody would come after their own. */
const PLANS = '.opencode/plans/*.md';

export function askConfig(config) {
  const theirs = askPermission(config.permission);
  // Without a rule of theirs OpenCode allows both.
  config.permission = { ...Object.fromEntries(GATED_1.filter((g) => !(g in theirs)).map((g) => [g, 'ask'])), ...theirs };
  config.agent = { ...config.agent };
  for (const [name, own] of Object.entries(config.agent)) if (own && own.permission) config.agent[name] = { ...own, permission: askPermission(own.permission) };
  const readOnly = { plan: { '*': 'deny', [PLANS]: 'ask' }, explore: 'deny' };
  for (const [name, edit] of Object.entries(readOnly)) {
    const own = config.agent[name] || {};
    config.agent[name] = { ...own, permission: { edit, ...own.permission } };
  }
}

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

/**
 * OpenCode 2 puts the config's rules on an agent after every plugin's own step, so a step taken in
 * setup sees neither the guard nor what a project denies. The step is taken once the guard shows in
 * the resolved rules, some ten milliseconds later, and again when OpenCode has read the config anew.
 */
async function keepAsking(agent, every, tries) {
  let step = null;
  // One read that fails says nothing; `tries` in a row and OpenCode has closed this folder.
  for (let failed = 0; failed < tries;) {
    try {
      const got = await agent.list();
      const agents = Array.isArray(got) ? got : got.data;
      if (agents.some((a) => a.permissions.some((r) => r.action === GUARD))) {
        await step?.dispose();
        step = await agent.transform((draft) => {
          for (const { id } of draft.list()) draft.update(id, (a) => { a.permissions = askRules(a.permissions); });
        });
      }
      failed = 0;
    } catch {
      failed += 1;
    }
    await wait(step ? every : 10);
  }
}

export default {
  id: 'hostyourai-ask',
  // OpenCode 2. Not awaited: OpenCode reads the config after this. When it fails the guard stays on.
  setup: async (context, { every = 500, tries = 60 } = {}) => {
    keepAsking(context.agent, every, tries);
  },
  // OpenCode 1
  server: async () => ({ config: async (config) => askConfig(config) }),
};
