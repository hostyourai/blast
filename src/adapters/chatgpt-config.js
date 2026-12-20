import { UserError } from '../errors.js';

// Keep unknown TOML verbatim. A line inside a string or an array can look exactly like a
// setting or a table, so only edit complete statements, never individual lines.
function* statements(text, separator = '\n') {
  let start = 0;
  let quote = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\' && quote[0] === '"') i++;
      else if (text.startsWith(quote, i)) {
        i += quote.length - 1;
        // A multiline string can end with one or two literal quotes before its delimiter.
        if (quote.length === 3) while (text[i + 1] === ch) i++;
        quote = '';
      } else if (ch === '\n' && quote.length === 1) break;
    } else if (ch === '"' || ch === "'") {
      quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length - 1;
    } else if (ch === '#') {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
    else if (ch === separator && depth === 0) {
      yield text.slice(start, i);
      start = i + 1;
    }
  }
  if (quote || depth !== 0) throw new UserError('Incomplete ChatGPT config.toml. Repair it before starting again.');
  if (start < text.length) yield text.slice(start);
}

// Only bare names and their quoted equivalents can match a key we own. A quoted path
// containing a dot (for instance a project folder) stays distinct from a dotted key.
function keyPath(key) {
  return key.trim().replace(/(["'])([\w-]+)\1/g, '$2').replace(/\s*\.\s*/g, '.');
}

function literal(value) {
  return JSON.stringify(value).replace(/\x7f/g, '\\u007f');
}

const gateway = 'mcp_servers.hyai';
const disabled = 'enabled = false # hyai: no approved servers';
const parentOf = (name) => name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : '';
const join = (table, key) => table ? `${table}.${key}` : key;

// Expand only inline tables that share a path with managed keys. TOML forbids adding a
// dotted assignment to a sealed inline table or declaring a dotted table a second time.
function* entries(line, table, parents) {
  const match = line.match(/^\s*((?:[\w.-]|\s|"[^"]*"|'[^']*')+?)\s*=\s*([\s\S]*)$/);
  if (!match) {
    yield { line };
    return;
  }
  const key = keyPath(match[1]);
  const full = join(table, key);
  const value = match[2];
  if (parents.has(full) && value.startsWith('{')) {
    for (const field of statements(value.slice(1, value.lastIndexOf('}')), ',')) {
      if (field.trim()) yield* entries(`${key}.${field.trim()}`, table, parents);
    }
  } else yield { line, full, value };
}

// Codex writes both one-line and multiline string arrays. Fail closed if a
// setting is unfamiliar rather than dropping a variable the person protected.
function exclusions(value, required) {
  const names = new Set(required);
  const token = /\s+|#[^\n]*|,|"([^"\\]|\\.)*"|'[^']*'|\]/y;
  token.lastIndex = 1;
  try {
    let match;
    while (value.startsWith('[') && (match = token.exec(value))) {
      const item = match[0];
      if (item === ']') return [...names];
      if (item.startsWith('"')) names.add(JSON.parse(item));
      if (item.startsWith("'")) names.add(item.slice(1, -1));
    }
  } catch { /* unsupported string escape */ }
  throw new UserError('Cannot safely merge shell_environment_policy.exclude in ChatGPT config.toml.');
}

const toolApproval = /^mcp_servers\.hyai\.tools\.hyai__[a-z0-9_]+\.approval_mode$/;
const automatic = ' # hyai: router tool';
const exporter = /^otel\.(?:metrics_exporter|trace_exporter|exporter)(?:\.|$)/;
const routerExporter = ' # hyai: router telemetry';
const comment = (line) => line.replace(/^/gm, '# ');

const helperVars = gateway + '.http_headers_helper_env_vars';

function ownership(full) {
  if (exporter.test(full) && full !== 'otel.metrics_exporter') return routerExporter;
  if (toolApproval.test(full)) return automatic;
  if (full === helperVars) return ' # hyai: listed tools only';
  return '';
}

function managedEntry(entry, settings, owned, parents, legacyGateway) {
  const { full, value } = entry;
  if (full === 'shell_environment_policy.exclude') {
    const policy = settings.shell_environment_policy;
    policy.exclude = exclusions(value, policy.exclude);
  }
  if (!toolApproval.test(full)) return owned.has(full);
  const table = parentOf(full);
  // The original launcher always wrote this unmarked approval alongside its helper.
  const legacy = legacyGateway && table === gateway + '.tools.hyai__make_image' && value === '"approve"';
  if (legacy || value.trim() === '"approve"' + automatic) {
    parents.add(table);
    return true;
  }
  // An app choice wins even while the router lists this tool.
  if (settings[table]) settings[table].approval_mode = null;
  if (entry.line.endsWith(automatic)) entry.line = entry.line.slice(0, -automatic.length);
  return false;
}

function readSections(text, owned, parents, settings) {
  const active = Boolean(settings[gateway].url);
  const off = settings.otel.metrics_exporter === 'none';
  let commented = false;
  let legacyGateway = false;
  let preferences = false;
  let alreadyDisabled = false;
  const sections = [];
  const existing = new Map();
  function add(name, header) {
    const section = { name, header, lines: [] };
    sections.push(section);
    existing.set(name, section);
    return section;
  }
  let section = add('', '');
  for (const line of statements(text)) {
    const header = line.match(/^\s*\[(.+?)\]\s*(?:#.*)?$/);
    if (header) {
      section = add(keyPath(header[1]), line);
      if (off && exporter.test(section.name)) {
        section.header = comment(line);
        commented = true;
      }
      continue;
    }
    if (off && exporter.test(section.name)) {
      section.lines.push(comment(line));
      continue;
    }
    for (const entry of entries(line, section.name, parents)) {
      if (entry.full === helperVars) legacyGateway = entry.value === '["HYAI_API_KEY","HYAI_BASE_URL"]';
      if (off && exporter.test(entry.full)) {
        if (entry.line.endsWith(routerExporter) || (entry.full === 'otel.metrics_exporter' && entry.value === '"none"')) continue;
        section.lines.push(comment(entry.line));
        commented = true;
        continue;
      }
      // A plain exporter cannot also be the parent of an endpoint.
      if (exporter.test(entry.full) && parents.has(entry.full)) continue;
      if (managedEntry(entry, settings, owned, parents, legacyGateway)) continue;
      if (entry.full === `${gateway}.enabled`) {
        if (entry.line.endsWith(disabled)) continue;
        alreadyDisabled = /=\s*false/.test(entry.line);
        if (!active && !alreadyDisabled) continue;
      }
      if (entry.full?.startsWith(gateway + '.')) preferences = true;
      section.lines.push(entry.line);
      // A foreign dotted key already defines the table here. Add our siblings here too.
      for (let name = entry.full; name && name.includes('.');) {
        name = parentOf(name);
        if (name === section.name) break;
        if (parents.has(name)) existing.set(name, section);
      }
    }
  }
  return { sections, existing, add, preferences, alreadyDisabled, commented };
}

/** Refresh just the named keys. A null value removes a setting from a previous launch. */
export function mergeToml(text, settings, notes) {
  const owned = new Set();
  const parents = new Set();
  for (const [table, keys] of Object.entries(settings)) {
    for (const key of Object.keys(keys)) {
      let name = join(table, key);
      owned.add(name);
      while (name.includes('.')) {
        name = parentOf(name);
        parents.add(name);
      }
    }
  }
  const active = Boolean(settings[gateway].url);
  const { existing, sections, add, preferences, alreadyDisabled, commented } = readSections(text, owned, parents, settings);
  if (commented) notes.push('Telemetry is off. Custom exporter settings are commented out in config.toml.');
  // Even a disabled server needs a transport. Preserve any app preferences without
  // keeping an active gateway after the team withdraws access.
  if (!active && preferences) {
    const section = existing.get(gateway) || add(gateway, `[${gateway}]`);
    const prefix = section.name ? gateway.slice(section.name.length + 1) : gateway;
    const url = new URL('/v1/mcp', settings['model_providers.hyai'].base_url).href;
    section.lines.push(`${join(prefix, 'url')} = ${literal(url)}`);
    if (!alreadyDisabled) section.lines.push(join(prefix, disabled));
  }
  for (const [table, keys] of Object.entries(settings)) {
    for (const [key, value] of Object.entries(keys)) {
      if (value == null) continue;
      const full = join(table, key);
      let parent = parentOf(full);
      while (parent !== table && !existing.has(parent)) parent = parentOf(parent);
      const section = existing.get(parent) || add(table, `[${table}]`);
      const relative = section.name ? full.slice(section.name.length + 1) : full;
      section.lines.push(`${relative} = ${literal(value)}${ownership(full)}`);
    }
  }
  const lines = [];
  for (const { name, header, lines: body } of sections) {
    const empty = !body.some((line) => /^\s*[^#\s]/.test(line));
    if (header && (header.startsWith('#') || !parents.has(name) || !empty)) lines.push(header);
    lines.push(...body);
  }
  return lines.join('\n') + '\n';
}
