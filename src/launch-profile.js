import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { homeDir } from './paths.js';

// Three quick wins of the Blast optimisation study (section 4, 17 Dec 2026). Each one keeps a
// value the person set (in the shell, or in the agent's own settings) and says what it did in one
// launch note.
//   1. Claude Code's launch profile on our router: gateway hint headers on (the router tells main
//      work from background, subagents and compaction) and the attribution header off (it changes
//      per request and so breaks the router's prompt cache). On both lanes the hints only: the
//      person's own Claude traffic keeps what its vendor sends.
//   2. Tool output budgets (Claude Code, Codex, OpenCode 2). The study asks for its benchmark
//      before this is a default, so it sits behind tool_budget, which is on by itself only for a
//      Blast seat session, and the note says so.
//   3. A busy seat that does not drop turns: Claude Code's retry watchdog waits up to 15 minutes,
//      OpenCode 2 compacts in the foreground. Seat sessions only.

export const BASH_CHARS = 12000;
export const MCP_TOKENS = 8000;
export const CODEX_TOKENS = 4000;
export const OPENCODE_LINES = 1000;
export const OPENCODE_BYTES = 16384;
export const WATCHDOG_MS = 900000;

/** Whether this launch gets the tool output budgets: the person's tool_budget, else only on a seat. */
export function toolBudgetOn(settings, seat) {
  const set = String((settings && settings.tool_budget) || '').toLowerCase();
  if (set === 'on') return true;
  if (set === 'off') return false;
  return Boolean(seat);
}

/** The launch note for a budget, `what` naming the agent's limits. */
export function budgetNote(what) {
  return `tool output budget: ${what} (tool_budget: on by default for Blast seat sessions while it is measured; hyai config set tool_budget off).`;
}

const has = (env, name) => env[name] !== undefined && env[name] !== '';

/** Whether one of Claude Code's settings files (local, project, user) sets `field`. */
function claudeSets(field, { env, cwd }) {
  const userDir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
  const files = [path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '.claude', 'settings.json'), path.join(userDir, 'settings.json')];
  return files.some((file) => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Boolean(parsed) && Object.prototype.hasOwnProperty.call(parsed, field);
    } catch {
      return false;
    }
  });
}

/**
 * Claude Code's part: { env, settings, notes }. `env` is the shell the launch starts from (what
 * the person set wins), `router` true on our router (the attribution header goes off there),
 * `seat` true on a Blast seat (the watchdog), `toolBudget` from toolBudgetOn.
 */
export function claudeProfile({ env = process.env, cwd = process.cwd(), router = true, seat = false, toolBudget = false }) {
  const out = {};
  const settings = {};
  const notes = [];
  const set = [];
  if (!has(env, 'CLAUDE_CODE_GATEWAY_HINT_HEADERS')) {
    out.CLAUDE_CODE_GATEWAY_HINT_HEADERS = '1';
    set.push('gateway hint headers on');
  }
  if (router && !has(env, 'CLAUDE_CODE_ATTRIBUTION_HEADER')) {
    out.CLAUDE_CODE_ATTRIBUTION_HEADER = '0';
    set.push('the attribution header off');
  }
  if (set.length > 0) notes.push(`launch profile: ${set.join(' and ')}, so the router can tell the kinds of work apart${router && out.CLAUDE_CODE_ATTRIBUTION_HEADER ? ' and cache your prompt' : ''} (a value in your shell wins).`);
  if (seat && !has(env, 'CLAUDE_CODE_RETRY_WATCHDOG')) {
    out.CLAUDE_CODE_RETRY_WATCHDOG = '1';
    if (!has(env, 'CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS')) out.CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS = String(WATCHDOG_MS);
    notes.push('busy seat: Claude Code waits up to 15 minutes for an answer instead of dropping the turn (a value in your shell wins).');
  }
  if (toolBudget) {
    const what = [];
    // With bashOutputMaxChars set Claude Code ignores BASH_MAX_OUTPUT_LENGTH: theirs stays theirs.
    if (!has(env, 'BASH_MAX_OUTPUT_LENGTH') && !claudeSets('bashOutputMaxChars', { env, cwd })) {
      settings.bashOutputMaxChars = BASH_CHARS;
      what.push(`Bash output up to ${BASH_CHARS} characters`);
    }
    if (!has(env, 'MAX_MCP_OUTPUT_TOKENS')) {
      out.MAX_MCP_OUTPUT_TOKENS = String(MCP_TOKENS);
      what.push(`MCP output up to ${MCP_TOKENS} tokens`);
    }
    if (what.length > 0) notes.push(budgetNote(what.join(', ')));
  }
  return { env: out, settings, notes };
}

/** The limit a Codex catalogue entry sets on tool output, in tokens (bytes counted 4 to a token), or null. */
function policyTokens(shape) {
  const policy = shape && shape.truncation_policy;
  if (!policy || typeof policy !== 'object') return null;
  const limit = Number(policy.limit);
  if (!(limit > 0)) return null;
  if (policy.mode === 'tokens') return limit;
  if (policy.mode === 'bytes') return Math.floor(limit / 4);
  return null;
}

/**
 * Whether the person may have set Codex's tool_output_token_limit: on the command line or anywhere
 * in config.toml. Read by name, not by table (review of 17 Dec 2026): a quoted key or a profile's
 * limit counts as theirs, and so, to be safe, does any other mention of it.
 */
function codexSets(args, env) {
  if (args.some((a) => String(a).includes('tool_output_token_limit'))) return true;
  try {
    const text = fs.readFileSync(path.join(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'), 'config.toml'), 'utf8');
    return text.includes('tool_output_token_limit');
  } catch {
    return false;
  }
}

/**
 * Codex's part: the -c override and its note, or null. Only lower than what the catalogue entry
 * Codex runs on allows already, and never over the person's own value.
 */
export function codexBudget({ shape, args = [], env = process.env }) {
  const inherited = policyTokens(shape);
  if (inherited === null || inherited <= CODEX_TOKENS || codexSets(args, env)) return null;
  return { override: `tool_output_token_limit=${CODEX_TOKENS}`, note: budgetNote(`tool output up to ${CODEX_TOKENS} tokens`) };
}

/** One OpenCode config file, parsed with its comments taken out; null when it is not there. */
function opencodeFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    return JSON.parse(text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str || '').replace(/,(\s*[}\]])/g, '$1')) || {};
  } catch {
    // Not readable as JSON: a key that is there by name counts as theirs.
    return { tool_output: /"tool_output"\s*:/.test(text) ? true : undefined, compaction: /"background"\s*:/.test(text) ? { background: true } : undefined };
  }
}

/**
 * What OpenCode's global config sets: { tool_output, background }, each undefined when no file
 * sets it. OpenCode merges config.json, opencode.json and opencode.jsonc (review of 17 Dec 2026:
 * the first file found is not all of it), so a value in any of them is the person's.
 */
function opencodeGlobal(env) {
  const dir = path.join(env.XDG_CONFIG_HOME || path.join(homeDir(env), '.config'), 'opencode');
  const found = { tool_output: undefined, background: undefined };
  for (const name of ['config.json', 'opencode.json', 'opencode.jsonc']) {
    const parsed = opencodeFile(path.join(dir, name));
    if (!parsed || typeof parsed !== 'object') continue;
    if (parsed.tool_output !== undefined) found.tool_output = parsed.tool_output;
    if (parsed.compaction && typeof parsed.compaction === 'object' && parsed.compaction.background !== undefined) found.background = parsed.compaction.background;
  }
  return found;
}

/**
 * OpenCode's part: { config, notes } to merge into the session's config. Only OpenCode 2 has
 * these settings; OPENCODE_CONFIG is merged after the person's global config, so a value there
 * would be overridden: with one set there, nothing is added.
 */
export function opencodeExtras({ version, seat = false, toolBudget = false, env = process.env }) {
  const major = parseInt(String(version || '').replace(/^v/, ''), 10);
  if (!(major >= 2)) return { config: {}, notes: [] };
  const theirs = opencodeGlobal(env);
  const config = {};
  const notes = [];
  if (toolBudget && theirs.tool_output === undefined) {
    config.tool_output = { max_lines: OPENCODE_LINES, max_bytes: OPENCODE_BYTES };
    notes.push(budgetNote(`tool output up to ${OPENCODE_LINES} lines or ${OPENCODE_BYTES / 1024} KB`));
  }
  if (seat && theirs.background === undefined) {
    config.compaction = { background: false };
    notes.push('busy seat: OpenCode compacts before the next turn instead of next to it, so a turn is not dropped while the seat waits (your own compaction setting wins).');
  }
  return { config, notes };
}
