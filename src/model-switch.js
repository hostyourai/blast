import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { configDir } from './paths.js';
import { terminalText } from './format.js';

// Blast runs the best model of the moment (17 Dec 2026): a person sets one model per
// plan on the server, GET /blast/me names it (`plan`, `model`), and the CLI remembers the last one
// it saw per plan in a small state file next to the settings. When the server names another one,
// the start of the session says so in one line, once. The first sight only remembers.

export const CHANGELOG_URL = 'hostyourai.com/blast/changelog';

/** Where the last model per plan is kept. */
export function stateFile(env = process.env) {
  return path.join(configDir(env), 'blast-state.json');
}

/** A plan or a model as the router names it: a string id, or { id, name }. */
function named(value) {
  if (typeof value === 'string' && value.trim()) return { id: value.trim(), name: null };
  if (value && typeof value === 'object' && typeof value.id === 'string' && value.id.trim()) {
    return { id: value.id.trim(), name: typeof value.name === 'string' && value.name.trim() ? value.name.trim() : null };
  }
  return null;
}

/** Router text on one line, without escape sequences (format.js). */
function plain(text) {
  return terminalText(String(text).replace(/[\r\n\t]+/g, ' ')).trim();
}

function readState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    return state && typeof state === 'object' && state.models && typeof state.models === 'object' ? state : { models: {} };
  } catch {
    return { models: {} };
  }
}

function writeState(file, state) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * What the start of a session says about the plan's model: { line, remember }. `line` is the
 * sentence when the model changed since the last launch, or null; `remember()` keeps what was
 * seen. A launch calls remember() when it says the line (review of 17 Dec 2026): a launch that
 * stops before its start leaves the line for the next one. A state file that cannot be read or
 * written never stops a launch.
 */
export function modelSwitchFor(me, env = process.env) {
  const none = { line: null, remember: () => {} };
  if (!me || typeof me !== 'object') return none;
  const plan = named(me.plan);
  const model = named(me.model);
  if (!plan || !model) return none;
  const file = stateFile(env);
  const state = readState(file);
  const last = named(state.models[plan.id]);
  const label = (m) => plain(m.name || m.id);
  const remember = () => {
    try {
      if (!last || last.id !== model.id || (model.name && last.name !== model.name)) {
        const now = readState(file);
        now.models[plan.id] = { id: model.id, ...(model.name ? { name: model.name } : {}) };
        writeState(file, now);
      }
    } catch {
      // Not written: the line may come again next time, which is better than no launch.
    }
  };
  if (!last || last.id === model.id) return { line: null, remember };
  return { line: `Blast now runs ${label(model)} (was ${label(last)}). What changed: ${CHANGELOG_URL}`, remember };
}

/** The line for the start of a session when the plan's model changed since the last launch, or null; remembered at once. */
export function modelSwitch(me, env = process.env) {
  const found = modelSwitchFor(me, env);
  found.remember();
  return found.line;
}
