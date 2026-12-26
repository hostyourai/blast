import { VERSION } from '../version.js';
import { describeSettings } from './config.js';
import { PINK, accent, colorDepth, logoFor, sgr, wantsColor } from '../blast-logo.js';
import { adapterNames, getAdapter } from '../adapters/index.js';

export const HELP = `hyai ${VERSION}, by HostYourAI
A coding agent in your terminal on the models your HostYourAI router serves.

Start
  hyai setup            first run: store your key, check the setup, show what to type
  hyai                  start the coding agent in this folder
  hyai -c               continue the last session

Other agents
  hyai run claude       the same in Claude Code
  hyai run codex        the same in Codex
  hyai run chatgpt      the ChatGPT app (Mac), next to your own; old chats: hyai chatgpt import <export.zip>
  hyai run claude-desktop   the Claude app (Mac), next to your own, on your team's Claude models
  hyai run opencode     the same in OpenCode
  hyai run pi           the same in Pi (and in omp: hyai run omp)
  hyai run hermes       the same in Hermes Agent, with your own Hermes config
  hyai run agy          the same in Antigravity CLI
  hyai run deepseek     DeepSeek Harness in the browser or headless
  hyai run conductor    Conductor on macOS with Claude Code and Codex
  hyai run t3           T3 Code with Claude Code, Codex, OpenCode and Pi, or your own subscription
  hyai run claude --resume <id>   come back to a session; hyai prints this line on exit

Models, key and router
  hyai models           the models your key can use, with prices (--json for scripts)
  hyai last             the model that answered your last requests, and why
  hyai budget           what is left per model and when it resets
  hyai capacity         load and speed of your own GPU box now (--help for all)
  hyai login            sign in in the browser (-r <url>: your own router, --key pastes a key, --use <n> switches)
  hyai logout           remove the stored key (keychain and auth.json)

Settings and checks
  hyai config           your team, route and key from the router, then every setting
  hyai whoami           your account, team, route and key, and your other sign-ins
  hyai doctor           check the setup
  hyai update           install the newest hyai (--check: only look; hyai --version: the one you have)
  hyai mcp              the config that connects Claude Code to Control on your router

Every setting with examples: hyai help settings   Questions: info@hostyourai.com
`;

/** The long reference that used to be the whole help: every setting, examples, environment. */
export const SETTINGS_HELP = `Settings:
${describeSettings()}
Examples:
  hyai config set model hyai/auto                         let the router pick the model
  hyai config set base_url https://acme.route.hostyourai.com
                                                          use another router (endpoint)
  hyai config unset base_url                              back to hostyourai.com
  HYAI_BASE_URL=https://acme.route.hostyourai.com hyai    another router, this session only

Environment: HYAI_API_KEY (wins over the stored key), HYAI_BASE_URL (wins over
             base_url), HYAI_AGENT_BIN (path of the agent binary),
             HYAI_CHATGPT_APP and HYAI_CLAUDE_APP (path to the app on macOS)

Files: settings in ~/.config/hyai/config.json (no secret in it), the key in
       ~/.config/hyai/auth.json (mode 0600), or in the keychain on macOS

Every agent hyai starts reports what it did to the router (sessions, tools, tokens,
never prompts). Off with: hyai config set telemetry off

The default agent is OpenCode (MIT licence, https://github.com/anomalyco/opencode).
hyai configures the agent you pick for the router and starts it. The agents are
independent projects and are installed by you.
`;

// Blast's own page: what Blast says. The one command is blast, signing in
// is the browser, and a key is for Advanced. The same commands as hyai's page, in the order a
// person with a Blast seat needs them; every agent the program can start gets its row, so a new
// adapter is on the page without anyone writing it here. hyai's page above stays as it is.
const FIRST_AGENTS = ['claude', 'codex', 'opencode', 'pi', 'hermes', 't3'];
const COLUMN = 22;

function blastSections() {
  const agents = [...FIRST_AGENTS.filter((id) => adapterNames().includes(id)), ...adapterNames().filter((id) => !FIRST_AGENTS.includes(id))];
  return [
    { title: 'Start', rows: [
      ['blast', 'start the coding agent in this folder'],
      ['blast -c', 'continue the last session'],
      ['blast login', 'sign in in the browser, once'],
      ['blast use', 'choose the seat, agent and model blast starts'],
    ] },
    { title: 'Agents', rows: [
      ...agents.map((id) => [`blast run ${id}`, `the same in ${getAdapter(id).displayName}`]),
      // Fix my setup on the Blast page opens this one (19 Dec 2026).
      ['blast fix <agent>', "check and repair an agent's setup, with an agent's help"],
    ],
    // What a person types after the agent's name is the agent's (26 Dec 2026).
    notes: ["The agent's own options go after it: blast run claude --permission-mode plan"] },
    { title: 'Account', rows: [
      ['blast whoami', 'your account and your Blast seats'],
      ['blast models', 'the models you can use, with prices'],
      ['blast budget', 'what is left per model and when it resets'],
      ['blast last', 'the model that answered your last requests, and why'],
      ['blast update', 'install the newest version'],
    ] },
    { title: 'Advanced', rows: [
      ['blast login --key', 'paste a key instead of the browser sign-in'],
      ['blast login -r <url>', 'sign in at a router of your own'],
      ['blast login -e <url>', 'your own endpoint, for example a local Ollama'],
      ['blast logout', 'remove the stored key'],
      ['blast setup', 'sign in, check the setup, show what to type'],
      ['blast doctor', 'check the setup'],
      ['blast config', 'your settings (blast help settings: with examples)'],
      ['blast capacity', 'load and speed of your own GPU box now'],
      ['blast mcp', 'connects Claude Code to Control on your router'],
      ['blast link off', 'Fix my setup on the Blast page stops opening blast here'],
    ],
    // Pay as you go is the way around the seat, on purpose (17 Dec 2026): advanced, like a key.
    // The own Claude login next to the seat is an opt-in too (18 Dec 2026), and so is the team
    // router of a sign-in hyai uses when the seat comes first (21 Dec 2026, seat-first.js).
    notes: [
      'Add --pay-as-you-go: every model, from your credits, not your seat.',
      'Add --team-router: your team\'s router (a hyai sign-in), not your seat.',
      'BLAST_OWN_LOGIN=1 blast run claude: your own Claude login next to your seat.',
    ] },
  ];
}

/**
 * The Blast page, plain or with colour: the title, the line under it, then the sections, every
 * description in one column. With colour the text is the same, character for character; only the
 * accent (the title's name, the headings) and dim (everything secondary) are added.
 */
export function blastHelp({ color = false, depth = 'truecolor' } = {}) {
  const dim = (text) => (color ? `\x1b[2m${text}\x1b[0m` : text);
  const pink = (text) => (color ? `${sgr(PINK, depth)}${text}\x1b[0m` : text);
  const lines = [
    `${accent('blast', color, depth)}${dim(` ${VERSION}, by HostYourAI`)}`,
    'Your coding agent, on open models in Europe.',
  ];
  for (const { title, rows, notes = [] } of blastSections()) {
    lines.push('', pink(title));
    for (const [command, what] of rows) lines.push(`  ${command.padEnd(COLUMN - 2)}  ${dim(what)}`);
    for (const note of notes) lines.push(dim(`  ${note}`));
  }
  return `${lines.join('\n')}\n`;
}

export async function help(args = [], { out = process.stdout, program = 'hyai', env = process.env } = {}) {
  const all = args[0] === 'settings' || args[0] === '--all';
  if (program === 'blast') {
    // Under its second name: the logo on a terminal (blast-logo.js), then Blast's page, lit on a
    // terminal that takes colour, plain for a pipe, NO_COLOR and TERM=dumb.
    out.write(logoFor(out, env));
    out.write(blastHelp({ color: wantsColor(out, env), depth: colorDepth(env) }));
    if (all) out.write(`\n${SETTINGS_HELP}`);
    return 0;
  }
  // hyai help settings (or --all): the long reference.
  out.write(all ? `${HELP}\n${SETTINGS_HELP}` : HELP);
  return 0;
}
