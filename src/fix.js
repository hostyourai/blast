import fs from 'node:fs';
import path from 'node:path';
import { getAdapter } from './adapters/index.js';
import { FIX_HARNESSES } from './link.js';

// blast fix <agent> (19 Dec 2026): the pure half. Which agent helps, how it is handed its task,
// how the setup is verified, what the task says, and what a launch hands an agent. The checks
// themselves (the network and the files) are in commands/fix.js.

export { FIX_HARNESSES };

/**
 * The agents that can help: each takes a first message when it starts interactively, so the task
 * is there and the person watches and approves every step. Claude Code first. Hermes's chat takes
 * a question only for one answer (-q), T3 Code is a server with an app: neither takes a task.
 */
export const FIXERS = ['claude', 'codex', 'opencode', 'pi'];

const FIRST_MESSAGE = {
  claude: (task) => [task],
  codex: (task) => [task],
  opencode: (task) => ['--prompt', task],
  pi: (task) => [task],
};

/** The arguments that start `agent` interactively with `task` as its first message. */
export function promptArgs(agent, task) {
  const make = FIRST_MESSAGE[agent];
  if (!make) throw new Error(`${agent} takes no first message`);
  return make(task);
}

const CHECK = 'Reply with the word OK.';
// One request, the way the daily harness certification runs each agent through blast
// (tools/harness-matrix/manifest.json, the one_shot scenario), in the readable form.
const VERIFY = {
  claude: ['-p', CHECK],
  codex: ['exec', '--skip-git-repo-check', CHECK],
  opencode: ['run', CHECK],
  pi: ['-p', CHECK],
  hermes: ['-q', CHECK, '--oneshot'],
  t3: null,
};

/** What follows `blast run <id>` to verify the setup with one request; null for T3 Code (open it). */
export function verifyArgs(id) {
  return VERIFY[id] ? [...VERIFY[id]] : null;
}

// Where each agent keeps settings of its own that can get in the way of what blast hands it for a
// session: a provider, base URL, model or key of its own, a profile, an MDM's settings.
const OWN_SETTINGS = {
  claude: [
    '~/.claude/settings.json (env, model, apiKeyHelper)',
    '.claude/settings.json and .claude/settings.local.json in the project',
    'the managed settings of a company (macOS: /Library/Application Support/ClaudeCode/managed-settings.json, Linux: /etc/claude-code/managed-settings.json)',
    'the environment: ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_MODEL, CLAUDE_CONFIG_DIR',
  ],
  codex: [
    '~/.codex/config.toml (model, model_provider, model_providers, profiles)',
    '.codex/config.toml in the project',
    'the environment: OPENAI_BASE_URL, OPENAI_API_KEY, CODEX_HOME',
  ],
  opencode: [
    '~/.config/opencode/opencode.json (or opencode.jsonc)',
    'opencode.json in the project, which wins over the rest',
    'the environment: OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT',
  ],
  pi: [
    '~/.pi/agent/settings.json and ~/.pi/agent/models.json',
    '.pi/settings.json in the project',
    'the environment: PI_CODING_AGENT_DIR',
  ],
  hermes: [
    '~/.hermes/config.yaml and ~/.hermes/.env',
    'the environment: OPENAI_BASE_URL, OPENAI_API_KEY, HERMES_HOME',
  ],
  t3: [
    '~/.t3/userdata/settings.json (the T3 Code app: its providers)',
    'the Claude Code and Codex settings T3 Code starts them with (~/.claude/settings.json, ~/.codex/config.toml)',
  ],
};

/** Where `id` keeps settings of its own, for the task. */
export function ownSettings(id) {
  return [...(OWN_SETTINGS[id] || [])];
}

/**
 * The agent that helps fix `target`: the one asked for (`wanted`), else `target` itself when it
 * takes a task and can start (`usable`), else the first agent in FIXERS that can, else null.
 */
export function chooseFixer({ target, usable, wanted = null }) {
  if (wanted) return wanted;
  if (FIXERS.includes(target) && usable(target)) return target;
  return FIXERS.find((id) => id !== target && usable(id)) || null;
}

const LABEL = { pass: 'pass ', fail: 'FAIL ', warn: 'warn ', fixed: 'fixed', skip: 'skip ' };

/** A result as the line blast prints for it (the same words go into the task). */
export function resultLine(r) {
  return `${LABEL[r.kind] || 'note '} ${r.text}`;
}

function shellWord(word) {
  return /^[A-Za-z0-9_./:@=-]+$/.test(word) ? word : `"${String(word).replace(/(["\\$`])/g, '\\$1')}"`;
}

/**
 * The task for the agent that helps: what blast found (its lines, never a key or a file's
 * contents), where the agent keeps its own settings, how blast runs it, how to verify with one
 * request, and the rules. `program` is the name the person typed (blast or hyai), so the commands
 * in it work as written; `cwd` the folder they ran it in, when they typed it themselves.
 */
export function taskPrompt({ harness, results = [], program = 'blast', cwd = null, fromPage = false }) {
  const name = getAdapter(harness).displayName;
  const failed = results.some((r) => r.kind === 'fail' || r.kind === 'warn');
  const verify = verifyArgs(harness);
  const verifyLine = verify
    ? `${program} run ${harness} ${verify.map(shellWord).join(' ')}`
    : `${program} run ${harness} (it opens T3 Code; send one message in a new thread with Claude Code and one with Codex)`;
  return [
    `Help me get ${name} working with my Blast seat: it does not quite work with ${program}. ${fromPage ? 'I opened this from Fix my setup on the Blast page.' : `I ran ${program} fix ${harness}.`} You are running on my seat yourself, through ${program}.`,
    '',
    `What ${program} checked just now (${program} fix ${harness}):`,
    ...results.map(resultLine),
    ...(failed ? [] : ['', 'Every check passed. Ask me first what goes wrong when I use it, then look into that.']),
    '',
    `How ${program} runs ${name}: \`${program} run ${harness}\` starts it with settings of its own for that one session (the router address, the seat's model and its context window), with the key in an environment variable, never in a file. Settings of ${name}'s own can still get in the way: a provider, base URL, model or key set there, a profile, a version that is too old or too new.`,
    '',
    `${name} keeps settings of its own in:`,
    ...ownSettings(harness).map((s) => `- ${s}`),
    ...(cwd ? [`I ran this in ${cwd}: settings of a project there count too.`] : []),
    '',
    'Your task:',
    '1. Start with the FAIL and warn lines above.',
    `2. Read those settings (only the parts about providers, base URLs, models and keys) and tell me what in them would stop ${name} from running on my seat.`,
    '3. Propose the smallest change. Make a backup copy of a file before you change it, and change it only after I agree. Install, update or remove software only after I agree.',
    `4. Verify with one request: ${verifyLine}`,
    '5. End with a short summary: what was wrong, what you changed, and how to undo it.',
    '',
    'Rules:',
    '- Never print, copy or move an API key or token, and never write one into a file. Name it by its variable or file only.',
    `- Leave ${program}'s own files alone (~/.config/hyai, ~/.cache/hyai): ${program} manages them. To sign in again: ${program} login. To check ${program} itself: ${program} doctor.`,
    '- Answer in the language the person writes in.',
  ].join('\n');
}

/**
 * What a launch hands its agent (adapter.prepareLaunch, in a scratch folder): its arguments, its
 * environment and every file they point at. Says whether the router address, the model and the
 * window are in it, and whether the key (`token`) is in a file or an argument instead of only the
 * environment.
 */
export function inspectLaunch(launch, { base, token, model, window = null }) {
  const args = (launch.args || []).map(String);
  const values = Object.values(launch.env || {}).map(String);
  const files = new Set(launch.configFile ? [launch.configFile] : []);
  for (const v of [...args, ...values]) {
    for (const part of v.split(/[\s=]+/)) {
      const file = part.replace(/^["']|["']$/g, '');
      if (path.isAbsolute(file)) {
        try {
          if (fs.statSync(file).isFile()) files.add(file);
        } catch { /* not a file */ }
      }
    }
  }
  const fileText = [...files].map((f) => {
    try {
      return fs.readFileSync(f, 'utf8');
    } catch {
      return '';
    }
  }).join('\n');
  const all = [args.join('\n'), values.join('\n'), fileText].join('\n');
  const origin = (() => {
    try {
      return new URL(base).origin;
    } catch {
      return base;
    }
  })();
  return {
    router: all.includes(base) || all.includes(origin),
    model: all.includes(model),
    window: window ? new RegExp(`(^|[^0-9])${window}([^0-9]|$)`).test(all) : null,
    keyInFile: Boolean(token) && fileText.includes(token),
    keyInArgs: Boolean(token) && args.some((a) => a.includes(token)),
  };
}

/** `blast fix` arguments: the agent, --with <agent>, --from-page. Throws a plain message otherwise. */
export function parseFixArgs(args = []) {
  const out = { harness: null, wanted: null, fromPage: false };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--from-page') out.fromPage = true;
    else if (a === '--with') {
      out.wanted = args[i + 1] || '';
      i += 1;
    } else if (a.startsWith('--with=')) out.wanted = a.slice('--with='.length);
    else if (!a.startsWith('-') && out.harness === null) out.harness = a;
    else return { ...out, problem: `Unknown option "${a}". Usage: hyai fix <agent> [--with <agent>]` };
  }
  return out;
}
