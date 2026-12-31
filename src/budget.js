import fs from 'node:fs';
import path from 'node:path';
import { isClaudeModel, readableName, table, terminalText } from './format.js';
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

// The Claude meter is for Claude Code on the person's own login, on a router that has it.
function claudeLimitsOn(options) {
  const { agent, ownModel, me } = options;
  return agent === 'claude' && typeof ownModel === 'function' && Boolean(me)
    && typeof me === 'object' && Object.hasOwn(me, 'claude_limits');
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function moment(value) {
  return finite(value) && !Number.isNaN(new Date(value).getTime());
}

function windowPart(raw, at) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { used_pct: used, passed_pct: passed, resets_ms: resets, read_ms: read } = raw;
  if (![used, passed, resets, read].every(finite) || !moment(resets) || resets <= at) return null;
  return { used_pct: used, passed_pct: passed, resets_ms: resets, read_ms: read };
}

function textOrNull(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return undefined;
  return terminalText(value) || null;
}

function limitPart(raw, at) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const until = raw.until_ms;
  if (!moment(until) || until <= at) return null;
  const to = textOrNull(raw.to);
  const model = textOrNull(raw.model);
  if (to === undefined || model === undefined) return null;
  return { until_ms: until, to, model };
}

// The router's answer is untrusted: finite numbers, clean text, and a malformed
// part is left out. A part whose reset has passed is gone.
function claudeLimitsOf(raw, at) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const week = windowPart(raw.week, at);
  const session = windowPart(raw.session, at);
  const limit = limitPart(raw.limit, at);
  if (!week && !session && !limit) return null;
  return { week, session, limit };
}

function validZone(zone) {
  if (typeof zone !== 'string' || !zone.trim()) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch { return undefined; }
}

function resetText(ms, now, zone) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: validZone(zone), weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const read = (at) => Object.fromEntries(format.formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  const at = read(ms);
  const here = read(now);
  const time = `${at.hour}:${at.minute}`;
  return ['year', 'month', 'day'].every((p) => at[p] === here[p]) ? time : `${at.weekday} ${time}`;
}

// Claude Code writes [1m] behind a model on its long window; the router names it without.
const plainModel = (name) => String(name || '').toLowerCase().replace(/\[1m\]$/, '');

function claudeLine(limits, selected, now, zone) {
  if (!limits) return '';
  const { week, session, limit } = limits;
  if (limit && (limit.model === null || plainModel(limit.model) === plainModel(selected))) {
    const nowOn = limit.to ? `, now on ${readableName(limit.to)}` : '';
    return `Claude limit reached${nowOn}, Claude back ${resetText(limit.until_ms, now, zone)}`;
  }
  const fuller = session && (!week || session.used_pct > week.used_pct) ? session : week;
  if (!fuller) return '';
  const kind = fuller === session ? 'session' : 'week';
  return `Claude ${kind} ${Math.trunc(fuller.used_pct)}% used, resets ${resetText(fuller.resets_ms, now, zone)}`;
}

function budgetLine(row, options) {
  const label = options.models.find((m) => m.id === row.model)?.display_name || readableName(row.model);
  return `${label} · ${phrase(row)}`;
}

function snapshotOf(options, rows, me, at) {
  const lines = rows.map((r) => [r.model, budgetLine(r, options)]);
  // The router already resolved this id. Only picker names follow mappings.
  const id = typeof me?.last_model === 'string' ? me.last_model : null;
  const actual = id && !options.ownModel?.(id) && rowsOf(me).find((r) => r.model === id);
  const last = actual ? budgetLine(actual, options) : id;
  if (!claudeLimitsOn(options)) return { until: at + MINUTE, last, lines };
  const limits = claudeLimitsOf(me?.claude_limits, at);
  // This session's own last answer says it best; the router's `to` is of the person's last fallback.
  if (limits?.limit && id && !isClaudeModel(id)) limits.limit.to = terminalText(id);
  const resets = [limits?.week?.resets_ms, limits?.session?.resets_ms, limits?.limit?.until_ms]
    .filter((t) => finite(t) && t > at);
  return { until: Math.min(at + MINUTE, ...resets), last, lines, limitsOn: true, limits };
}

// A fresh status command runs on every redraw. Only its parent polls, even with multiple
// readers. Store just the lines and the cleaned limits in this launch's private directory,
// never /me itself or a credential.
function watch(file, options, initial) {
  const { baseUrl, key, fetchImpl, session, readAt } = options;
  const limits = claudeLimitsOn(options);
  let stopped = false;
  const publish = (rows, me, at = Date.now()) => {
    try {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(snapshotOf(options, rows, me, at)), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch { /* unreadable or expired means no line */ }
  };
  publish(initial, limits ? options.me : null, readAt);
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
      if (limits || !Array.isArray(me?.model_budgets) || me.model_budgets.length) schedule(MINUTE);
    }, delay + Math.floor(Math.random() * 5000));
    timer.unref();
  }
  schedule(Math.max(0, readAt + MINUTE - Date.now()));
  return () => { stopped = true; clearTimeout(timer); };
}

export function statusBudget(file, selected, now, timeZone) {
  try {
    if (fs.existsSync(file + '.seen')) fs.utimesSync(file + '.seen', now / 1000, now / 1000);
    const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (now >= snapshot.until) return '';
    const { last, lines } = snapshot;
    if (snapshot.limitsOn && isClaudeModel(selected)) {
      return terminalText(claudeLine(snapshot.limits, selected, now, timeZone));
    }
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
  const limits = claudeLimitsOn(options);
  if (!budgets.length && !waiting && !limits) return prepare({ cacheDir, budgets, ...choices });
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
    const launch = await prepare({ cacheDir: waiting ? cacheDir : dir, keepDir: cacheDir, budgets, budgetFile, limits, ...choices });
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
