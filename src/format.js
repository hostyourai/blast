// Formatting only. Prices are shown as the server gives them; nothing here
// adds, multiplies or estimates money.

export function formatPrice(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  // Two decimals at least, up to four when the server gives them.
  const fixed = value.toFixed(4).replace(/0{1,2}$/, '');
  return fixed;
}

export function priceLine(row) {
  if (row.owned === true && row.own_key === true) {
    return 'your own provider key, billed by that provider';
  }
  if (row.owned === true && !(row.pricing && typeof row.pricing.input_per_million === 'number')) {
    return 'your own instance, billed per hour';
  }
  const pricing = row.pricing || {};
  const currency = pricing.currency || 'EUR';
  const input = formatPrice(pricing.input_per_million);
  const output = formatPrice(pricing.output_per_million);
  if (input === null) return 'no token price';
  return `${currency} ${input} in, ${output === null ? '?' : `${currency} ${output}`} out per million tokens`;
}

/** Plain left aligned columns. */
export function table(rows) {
  if (rows.length === 0) return '';
  const widths = rows[0].map((_, col) => Math.max(...rows.map((r) => String(r[col]).length)));
  return rows
    .map((r) => r.map((cell, col) => (col === r.length - 1 ? String(cell) : String(cell).padEnd(widths[col]))).join('  ').trimEnd())
    .join('\n');
}

// Text from a router (model ids and names, a route's name, an account) is printed to a terminal.
// Escape sequences in it could recolour or clear the screen, hide text, retitle the window or
// write to the clipboard (OSC 52), and bidi overrides can make text read differently than it is.
const ESCAPE_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[P^_][^\u001b]*(?:\u001b\\)?|\u001b[ -~]?|\u009b[0-?]*[ -/]*[@-~]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/** One line of router text, safe to print: escape sequences, control characters and bidi overrides dropped. */
export function terminalText(text) {
  return String(text ?? '').replace(ESCAPE_SEQUENCE, '').replace(CONTROL, '');
}

/**
 * Every string in a router answer through terminalText, the shape kept. Applied where an answer
 * comes in (router.js, account.js), so every command that prints from it is covered at once.
 */
export function cleanRouterText(value, depth = 0) {
  if (typeof value === 'string') return terminalText(value);
  if (depth > 20) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => cleanRouterText(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanRouterText(v, depth + 1)]));
}

/**
 * A model id as a person reads it. An open-weights slug carries its publisher and dashes
 * (zai-org/GLM-5.3-Flash is "GLM 5.3 Flash", the same rule as the router's own display name);
 * an API id without a publisher (gpt-6-luna) is the name people know it by and stays as it is.
 * A model's own name, never a provider's.
 */
export function readableName(id) {
  const text = String(id);
  const at = text.lastIndexOf('/');
  if (at < 0 || at === text.length - 1) return text;
  return text.slice(at + 1).replace(/[-_]+/g, ' ').trim() || text;
}

/**
 * A model name Claude Code sends to Anthropic as it is: an alias (default,
 * opus, sonnet, haiku, fable, opusplan, best, with or without [1m]) or a full
 * Claude model id, also a cloud one such as us.anthropic.claude-*. A router
 * model (deepseek-ai/DeepSeek-V4.1-Flash, hyai/auto) is none of these.
 */
export function isClaudeModel(name) {
  const m = String(name || '').trim().toLowerCase();
  if (!m) return false;
  if (/^(default|best|opus|sonnet|haiku|fable|opusplan)(\[1m\])?$/.test(m)) return true;
  return /^((us|eu|apac|global)\.)?(anthropic\.)?claude-[a-z0-9.:\-[\]@]+$/.test(m);
}
