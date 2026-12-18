// Claude Code's managed settings: the file a company's MDM (Jamf, Intune, Kandji) puts on the
// machine. They outrank everything else, also the --settings file hyai run claude passes, so a
// managed value can hide the team's models in /model or point Claude Code elsewhere. hyai reads
// the file, names what conflicts and prints what an admin adds.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Where Claude Code reads managed settings on each platform. */
export function managedPaths(platform = process.platform) {
  if (platform === 'darwin') return ['/Library/Application Support/ClaudeCode/managed-settings.json'];
  if (platform === 'win32') return ['C:\\Program Files\\ClaudeCode\\managed-settings.json'];
  return ['/etc/claude-code/managed-settings.json'];
}

/**
 * Where Claude Code keeps the settings its organisation delivers from the claude.ai admin console
 * (server-managed settings): a cache it reads at every start. Claude Code's docs name the file
 * (code.claude.com/docs/en/server-managed-settings, read 29 Nov 2026).
 */
export function remoteCachePath(env = process.env) {
  const dir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.claude');
  return path.join(dir, 'remote-settings.json');
}

function parse(path, { exists, read }) {
  let text;
  try {
    if (!exists(path)) return null;
    text = read(path);
  } catch (e) {
    return { path, error: `could not be read (${e.code || e.message})` };
  }
  try {
    const settings = JSON.parse(text);
    return { path, settings: settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {} };
  } catch {
    return { path, error: 'is not valid JSON' };
  }
}

/**
 * The managed settings Claude Code applies on this machine: null when there are none, else the
 * path, where they come from ("server": the admin console, "file": the MDM's file) and the
 * settings (or why they could not be read).
 *
 * Claude Code does not merge the two: it takes the first source that delivers anything, the
 * admin console first. So with settings from the console, the file on the machine is not read
 * (`ignored`), which is how a fix in that file stops working after a restart (reported 29 Nov 2026).
 */
export function readManaged({ platform = process.platform, exists = fs.existsSync, read = (p) => fs.readFileSync(p, 'utf8'), env = process.env } = {}) {
  let file = null;
  for (const candidate of managedPaths(platform)) {
    file = parse(candidate, { exists, read });
    if (file) break;
  }
  const cache = parse(remoteCachePath(env), { exists, read });
  if (cache && !cache.error) {
    // The cache may hold the settings as they are or wrapped with facts about the fetch.
    const inner = cache.settings.settings;
    const settings = inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : cache.settings;
    if (Object.keys(settings).length > 0) return { path: cache.path, source: 'server', settings, ...(file ? { ignored: file.path } : {}) };
  }
  return file ? { ...file, source: 'file' } : null;
}

const isClaude = (id) => /^(claude|sonnet|opus|haiku|fable|mythos|default|best|opusplan)/i.test(String(id || ''));

const some = (ids, max = 5) => `${ids.slice(0, max).join(', ')}${ids.length > max ? ` and ${ids.length - max} more` : ''}`;

/** The router's models an allowlist leaves out: null when there is no list, or the router's models are not known. */
function notAllowed(s, teamModels) {
  if (!Array.isArray(s.availableModels) || !teamModels) return null;
  return teamModels.filter((m) => !s.availableModels.includes(m));
}

/** The router's models a managed picker that replaces every other one does not list; null when it does not replace. */
function notListed(s, teamModels) {
  if (!s.modelPicker || s.modelPicker.replaceBuiltInOptions !== true || !teamModels) return null;
  const listed = (Array.isArray(s.modelPicker.options) ? s.modelPicker.options : []).map((o) => o && o.model);
  return teamModels.filter((m) => !listed.includes(m));
}

/**
 * What in these managed settings works against hyai run claude, one sentence each. `teamModels`
 * are the ids the router serves this key; with them the sentence says which are kept out.
 */
export function conflicts(settings, { teamModels = null } = {}) {
  const out = [];
  const s = settings || {};
  const unlisted = notListed(s, teamModels);
  if (s.modelPicker && s.modelPicker.replaceBuiltInOptions === true && (!unlisted || unlisted.length)) {
    out.push(unlisted
      ? `modelPicker.replaceBuiltInOptions is true and modelPicker.options leaves out ${unlisted.length} of the router's models (${some(unlisted)}): the managed picker replaces the one hyai passes, so they are missing from /model.`
      : 'modelPicker.replaceBuiltInOptions is true: the managed picker replaces the one hyai passes, so a router model that is not in its options is missing from /model.');
  }
  if (Array.isArray(s.availableModels)) {
    const missing = notAllowed(s, teamModels);
    const enforced = s.enforceAvailableModels === true ? ' (enforceAvailableModels is true, so the Default row follows the list too)' : '';
    const effect = 'Claude Code hides them in /model and refuses them for --model and when a session is resumed, so the session runs on a model from the list instead.';
    if (s.availableModels.length === 0) {
      out.push(`availableModels is an empty list: Claude Code accepts no model by name, so none of the router's models can be picked in /model, with --model or when a session is resumed.`);
    } else if (missing ? missing.length : !s.availableModels.some((m) => !isClaude(m))) {
      out.push(`availableModels allows only ${s.availableModels.join(', ')}${enforced}: ${missing ? `${missing.length} of the router's models are not on it (${some(missing)})` : 'the router\'s models are not on it'}. ${effect}`);
    }
  }
  if (s.apiKeyHelper) out.push('apiKeyHelper is set: Claude Code takes its key from that script instead of your router key.');
  for (const name of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_MODEL']) {
    if (s.env && s.env[name] != null) out.push(`env.${name} is set: it overrides what hyai run claude sets per launch, so requests may not reach the router.`);
  }
  if (s.forceLoginMethod === 'console') out.push('forceLoginMethod is "console": Claude Code signs in with an API key, not your Claude (Team or Enterprise) subscription. The team snippet uses "claudeai".');
  if (typeof s.model === 'string' && s.model) out.push(`model is "${s.model}": every session starts on it, whatever you pick with hyai.`);
  return out;
}

/**
 * What an admin adds to the managed settings so Claude Code accepts the router's models: only
 * the keys that change, each with what is there already plus what is missing. Null when nothing
 * keeps a model out, or the router's models are not known.
 */
export function managedSnippet(settings, teamModels) {
  const s = settings || {};
  const snippet = {};
  const missing = notAllowed(s, teamModels);
  if (missing && missing.length) snippet.availableModels = [...s.availableModels, ...missing];
  const unlisted = notListed(s, teamModels);
  if (unlisted && unlisted.length) {
    const options = Array.isArray(s.modelPicker.options) ? s.modelPicker.options : [];
    snippet.modelPicker = { ...s.modelPicker, options: [...options, ...unlisted.map((model) => ({ model }))] };
  }
  return Object.keys(snippet).length ? snippet : null;
}

/** Where the snippet has to go, in the words of the place the settings come from. */
function whereToAdd(found) {
  if (found.source === 'server') {
    return `These settings come from your organisation's claude.ai admin console (Organization settings, Claude Code, Managed settings), and that is where an Owner adds it.${found.ignored ? ` ${found.ignored} is not read while the console delivers settings, so a change there does not help.` : ''}`;
  }
  return `Your IT admin adds it to ${found.path} through the MDM that installed it. If your organisation also delivers settings from the claude.ai admin console, it has to go there: Claude Code then does not read the file.`;
}

/** The snippet as lines to print under the conflicts, or none. hyai reads the managed settings and never writes them. */
export function snippetLines(found, { teamModels = null } = {}) {
  if (!found || found.error) return [];
  const snippet = managedSnippet(found.settings, teamModels);
  if (!snippet) return [];
  return [
    'What has to be in the managed settings (the lists as they are now, plus the router\'s models). hyai never writes managed settings:',
    ...JSON.stringify(snippet, null, 2).split('\n').map((l) => `  ${l}`),
    whereToAdd(found),
  ];
}

/**
 * One line for the start of hyai run claude when the managed settings keep the router's models
 * out of /model, or null: the place where somebody notices ("only Anthropic's models"), with
 * where the fix is printed.
 */
export function launchNote(found, teamModels) {
  if (!found || found.error || !teamModels || !teamModels.length) return null;
  const s = found.settings || {};
  const missing = notAllowed(s, teamModels) || [];
  const unlisted = notListed(s, teamModels) || [];
  if (!missing.length && !unlisted.length) return null;
  const setting = missing.length ? 'availableModels' : 'modelPicker.replaceBuiltInOptions';
  const count = missing.length || unlisted.length;
  return `Claude Code's managed settings (${setting} in ${found.path}) keep ${count} of the router's models out of /model, so this session may run on another model than hyai picked. hyai doctor prints what your admin has to add.`;
}

/** The lines hyai whoami and hyai doctor print about the managed settings; none when there are none. */
export function managedReport(found, opts = {}) {
  if (!found) return [];
  if (found.error) return [`Claude Code managed settings at ${found.path} ${found.error}; Claude Code may refuse to start. Ask your IT admin.`];
  const list = conflicts(found.settings, opts);
  if (!list.length) return [`Claude Code managed settings at ${found.path}: no conflict with hyai run claude.`];
  const snippet = snippetLines(found, opts);
  return [
    `Claude Code managed settings at ${found.path} win over hyai run claude, and ${list.length === 1 ? 'one conflicts' : `${list.length} conflict`}:`,
    ...list.map((l) => `  - ${l}`),
    ...snippet,
    ...(snippet.length ? [] : ['For the exact lines to add, run hyai doctor: it compares these settings with the models your key can use.']),
  ];
}
