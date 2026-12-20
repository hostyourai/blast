import fs from 'node:fs';
import path from 'node:path';
import { readableName, table, terminalText } from './format.js';
import { fetchMe } from './router.js';
import { OWN, routerKind } from './routers.js';
import { readSignIn } from './session.js';
import { loadSettings } from './settings.js';

const MINUTE = 60_000;
const periods = new Map([['1d', ' today'], ['7d', ' this week'], ['30d', ' this month'], ['month', ' this month']]);

// Only the projection for this credential. /me can also contain other keys.
function rowsOf(me) {
  if (!Array.isArray(me?.model_budgets)) return [];
  return me.model_budgets.filter((r) =>
    typeof r?.model === 'string' && r.model && typeof r.closed === 'boolean'
    && ['key', 'person', 'team', 'model', 'own provider', 'company'].includes(r.reason)
    && (r.resets_ms === null || (Number.isSafeInteger(r.resets_ms) && Number.isFinite(new Date(r.resets_ms).getTime())))
    && (r.restricted === true || r.closed || [r.left, r.limit, r.spent].every(Number.isFinite)));
}

// Only how it reads: cents, and two digits for an amount below one cent.
function money(value) {
  if (!Number.isFinite(value)) return '-';
  return value === 0 || Math.abs(value) >= 0.01 ? value.toFixed(2) : String(Number(value.toPrecision(2)));
}

// The team can map even a served id. Keep the requested id for the picker and
// the request. Only the displayed amount follows the router's effective target.
// A desktop app runs on the table of the agent inside it, as on the router.
const TABLE = { chatgpt: 'codex', 'claude-desktop': 'claude' };

function targetsFor(me, agent) {
  return { ...me?.budget_targets?.default, ...me?.budget_targets?.[TABLE[agent] || agent] };
}

function forAgent(me, { agent, ownModel } = {}) {
  const rows = rowsOf(me);
  const targets = targetsFor(me, agent);
  const result = rows.filter((r) => !Object.hasOwn(targets, r.model));
  for (const [model, target] of Object.entries(targets)) {
    const row = rows.find((r) => r.model === target);
    if (row) result.push({ ...row, model: terminalText(model), target });
  }
  if (!ownModel) return result;
  // The router also accepts the bare Codex name on a personal login.
  return result.filter(({ model }) => !ownModel(model) && !(agent === 'codex' && /^codex$/i.test(model)));
}

function reset(row) {
  if (retryTime(row)) return '-';
  return row.resets_ms === null ? 'never' : new Date(row.resets_ms).toISOString().slice(0, 10);
}

function retryTime(row) {
  if (!row.closed || !Number.isSafeInteger(row.retry_ms)) return '';
  const date = new Date(row.retry_ms);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 16).replace('T', ' ') : '';
}

function closure(row) {
  if (!row.closed) return '';
  const retry = retryTime(row);
  if (retry) return `closed (next retry at ${retry} UTC)`;
  const until = row.resets_ms === null ? ' (no automatic reset)' : ` until ${reset(row)} UTC`;
  return (row.skipped ? 'route skips this model' : 'closed') + until;
}

function amount(row) {
  if (!Number.isFinite(row.left) || !Number.isFinite(row.limit)) return '';
  return `EUR ${money(row.left)} of ${money(row.limit)} left${periods.get(row.period) || ''}`;
}

function phrase(row) {
  return [row.target, amount(row), `${row.reason} budget`, closure(row)].filter(Boolean).join(' · ');
}

export function pickerBudget(rows, id) {
  const row = rows?.find((r) => r.model === id);
  return row ? ` · ${phrase(row)} (at start)` : '';
}

export async function budget(_args, { env = process.env, out = process.stdout, fetchImpl } = {}) {
  const settings = loadSettings(env);
  if (routerKind(settings.base_url) !== OWN) {
    out.write('See your balance at https://hostyourai.com/app/settings?tab=billing\n');
    return 0;
  }
  const { key } = readSignIn(env, settings);
  const me = await fetchMe(settings.base_url, key, { fetchImpl });
  if (!me) return 1;
  const rows = forAgent(me);
  if (!rows.length) {
    out.write('No model budgets reported.\n');
    return 0;
  }
  const lines = rows.map((r) => [r.model, money(r.spent), money(r.limit),
    money(r.left), reset(r), [r.target, r.reason, closure(r)].filter(Boolean).join(' · ')]);
  out.write(`${table([['Model', 'Spent (EUR)', 'Limit', 'Left', 'Resets (UTC)', 'Budget'], ...lines])}\n`);
  return 0;
}

// A fresh status command runs on every redraw. Only its parent polls, even with multiple
// readers. Store just the lines in this launch's private directory, never /me or a credential.
function watch(file, options, initial) {
  const { baseUrl, key, fetchImpl, session, models, readAt } = options;
  let stopped = false;
  const line = (r) => {
    const label = models.find((m) => m.id === r.model)?.display_name || readableName(r.model);
    return `${label} · ${phrase(r)}`;
  };
  const publish = (rows, me, at = Date.now()) => {
    const lines = rows.map((r) => [r.model, line(r)]);
    // The router already resolved this id. Only picker names follow mappings.
    const id = typeof me?.last_model === 'string' ? me.last_model : null;
    const actual = id && !options.ownModel?.(id) && rowsOf(me).find((r) => r.model === id);
    const last = actual ? line(actual) : id;
    try {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ until: at + MINUTE, last, lines }), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch { /* unreadable or expired means no line */ }
  };
  publish(initial, null, readAt);
  // Readers touch a separate file, even for an expired snapshot. Publishing never
  // counts as a redraw. An idle session checks only this local timestamp.
  const seen = file + '.seen';
  fs.writeFileSync(seen, '', { mode: 0o600 });
  fs.utimesSync(seen, 0, 0);
  let timer;
  function schedule(delay) {
    timer = setTimeout(async () => {
      try {
        if (Date.now() - fs.statSync(seen).mtimeMs >= MINUTE) return schedule(5000);
      } catch { return; }
      const me = await fetchMe(baseUrl, key, { fetchImpl, session, timeoutMs: 3000 });
      if (stopped) return;
      const rows = forAgent(me, options);
      publish(rows, me);
      if (!Array.isArray(me?.model_budgets) || me.model_budgets.length) schedule(MINUTE);
    }, delay + Math.floor(Math.random() * 5000));
    timer.unref();
  }
  schedule(Math.max(0, readAt + MINUTE - Date.now()));
  return () => { stopped = true; clearTimeout(timer); };
}

export function statusBudget(file, selected, now) {
  try {
    if (fs.existsSync(file + '.seen')) fs.utimesSync(file + '.seen', now / 1000, now / 1000);
    const { until, last, lines } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (now >= until) return '';
    if (!selected || selected === 'hyai/auto') return terminalText(last || selected);
    return terminalText(new Map(lines).get(selected) || selected);
  } catch { return ''; }
}

/** Keep picker snapshots separate between concurrent launches, including two sign-ins. */
export async function withBudgets(options, prepare) {
  const { agent, cacheDir, me, err, main } = options;
  const budgets = Date.now() < options.readAt + MINUTE ? forAgent(me, options) : [];
  const choices = { targets: targetsFor(me, agent), modelOrder: me?.model_order };
  const live = agent === 'claude' || agent === 'pi';
  const waiting = live && me && !Array.isArray(me.model_budgets);
  if (!budgets.length && !waiting) return prepare({ cacheDir, budgets, ...choices });
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(cacheDir, 'session-'));
  const budgetFile = live ? path.join(dir, 'budget.json') : null;
  let stop;
  // An unhandled Ctrl-C skips exit. Once the agent starts it owns Ctrl-C.
  const interrupt = () => {
    if (!process.listenerCount('SIGINT')) process.exit(130);
  };
  const close = () => {
    process.off('exit', close);
    process.off('SIGINT', interrupt);
    stop?.();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  process.once('exit', close);
  process.once('SIGINT', interrupt);
  try {
    // Picker files without amounts keep their usual lifetime.
    const launch = await prepare({ cacheDir: waiting ? cacheDir : dir, keepDir: cacheDir, budgets, budgetFile, ...choices });
    const row = budgets.find((r) => r.model === main);
    if (!live || launch.customStatus || !row) {
      if (row) err.write(`hyai code: ${row.model} · ${phrase(row)}\n`);
      else if (budgets.length && (!main || main === 'hyai/auto')) {
        for (const r of budgets.slice(0, 2)) err.write(`hyai code: ${r.model} · ${phrase(r)}\n`);
        if (budgets.length > 2) err.write('For all models, run hyai budget.\n');
      }
    }
    if (live && !launch.customStatus) {
      stop = watch(budgetFile, options, budgets);
      launch.env.HYAI_BUDGET_FILE = budgetFile;
    }
    const before = launch.cleanup;
    launch.cleanup = () => { try { before?.(); } finally { close(); } };
    return launch;
  } catch (e) {
    close();
    throw e;
  }
}
