import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { getAdapter } from '../adapters/index.js';
import { UserError } from '../errors.js';
import { askLine } from '../prompt.js';
import { loadSettings, unsetSetting } from '../settings.js';
import { describeSource, keyFile, resolveKey } from '../keystore.js';
import { HOSTYOURAI, mismatch, routerKind } from '../routers.js';
import { fetchModels } from '../router.js';
import { activeEndpoint } from '../endpoint.js';
import { endSession, listOnSeat, lookupSeats, seatModelIds, startOnSeat, withSeatModels } from '../blast.js';
import { getSeatLine } from '../first-run.js';
import { browserLogin } from '../device-login.js';
import { storeBrowserSignIn } from './login.js';
import { chooseForSession } from '../session.js';
import { machineId } from '../machine.js';
import { newLaunchId, seatHeaders } from '../telemetry.js';
import { traceContext } from '../seat-relay.js';
import { SEAT_ONE_MACHINE, blastPage, errorMessage, oneMachineLine, routerLine } from '../seat-signals.js';
import { conflicts, readManaged as readManagedFile } from '../managed-settings.js';
import { terminalText } from '../format.js';
import { VERSION } from '../version.js';
import { FIXERS, chooseFixer, inspectLaunch, parseFixArgs, promptArgs, resultLine, taskPrompt } from '../fix.js';
import { FIX_HARNESSES, ensureLink } from '../link.js';
import { run as runAgent } from './code.js';

// blast fix <agent> (19 Dec 2026). The Fix my setup button on the Blast page opens it (link.js);
// it can be typed too. It checks that agent for the seat, repairs what blast itself owns (its key
// file, its own settings, the sign-in), and then opens a coding agent on the seat, the same agent
// when it can start and take a task, with a task that holds the results: that agent looks at the
// agent's own settings, fixes them with the person, and verifies with one request. Nothing of
// this goes to HostYourAI beyond what a seat session sends anyway: the checks read the model list
// and the seat, the test request is one short request on the seat, and the agent runs on the seat
// like any session (it shows in the seat's requests on the Blast tab).

const LIST = 'claude, codex, opencode, pi, hermes or t3';
// The agents whose launch names the seat model's context window (Hermes takes none for a session).
const WINDOWED = new Set(['claude', 'codex', 'opencode', 'pi']);

export async function fix(args, io = {}) {
  const {
    env = process.env,
    out = process.stdout,
    err = process.stderr,
    input = process.stdin,
    program = 'hyai',
    interactive = Boolean(input && input.isTTY && out && out.isTTY && err && err.isTTY),
    ask = (question) => askLine(question, { input, output: err }),
    linkImpl = ensureLink,
    cwd = null,
  } = io;
  const parsed = parseFixArgs(args);
  if (parsed.problem) throw new UserError(parsed.problem, 2);
  if (!parsed.harness) throw new UserError(`Which agent? hyai fix ${LIST}.`, 2);
  if (!FIX_HARNESSES.includes(parsed.harness)) throw new UserError(`hyai fix takes ${LIST}; "${terminalText(parsed.harness)}" is not one of them.`, 2);
  if (parsed.wanted !== null && !FIXERS.includes(parsed.wanted)) throw new UserError('--with takes claude, codex, opencode or pi: the agents that start with a task.', 2);
  const harness = parsed.harness;
  const adapter = getAdapter(harness);

  // From the page (a link any web page can open): nothing is checked, changed or started before a yes.
  if (parsed.fromPage) {
    if (!interactive) throw new UserError(`Fix my setup needs a terminal. Run it in one: hyai fix ${harness}`);
    const answer = await ask(`The Blast page asks to check ${adapter.displayName} on this computer and open an agent to finish the setup. Go on? [Y/n] `);
    if (/^n/i.test(String(answer || '').trim())) {
      out.write('Nothing was checked or changed.\n');
      return 0;
    }
  }
  // The button opens this here from now on (link.js), when blast was typed.
  if (program === 'blast') linkImpl({ env, err });

  out.write(`Checking ${adapter.displayName} for your Blast seat.\n\n`);
  const found = await checkHarness(harness, { ...io, env, out, err, interactive, program });
  const failures = found.results.filter((r) => r.kind === 'fail').length;

  if (!interactive) {
    out.write(`\n${failures ? 'Something needs attention, see the FAIL lines above.' : 'No failures.'} Run hyai fix ${harness} in a terminal to let an agent finish the setup with you.\n`);
    return failures ? 1 : 0;
  }
  // The agent that helps runs on the seat: without a sign-in and a seat there is nothing to run it on.
  if (!found.seat) {
    out.write(`\nAn agent that helps runs on your Blast seat, so it cannot open before the FAIL lines above are solved. The Blast page: ${blastPage(loadSettings(env).base_url)}\n`);
    return 1;
  }

  const usable = (id) => (id === harness ? found.canStart : Boolean(getAdapter(id).findBinary(env)));
  if (parsed.wanted && !usable(parsed.wanted)) {
    throw new UserError(`${getAdapter(parsed.wanted).displayName} cannot start here${parsed.wanted === harness ? ' (see the lines above)' : ': it is not installed'}. Leave --with out, or name another agent.`);
  }
  const fixer = chooseFixer({ target: harness, usable, wanted: parsed.wanted });
  const task = taskPrompt({ harness, results: found.results, program, cwd: parsed.fromPage ? null : (cwd || process.cwd()), fromPage: parsed.fromPage });
  if (!fixer) {
    out.write(`\nNo agent on this computer can take this task: Claude Code, Codex, OpenCode or Pi can. Install one (for Claude Code: npm install -g @anthropic-ai/claude-code) and run hyai fix ${harness} again, or give this task to any coding agent:\n\n${task}\n`);
    return 1;
  }
  const helper = getAdapter(fixer).displayName;
  out.write(fixer === harness
    ? `\nOpening ${helper} to finish the setup with you. It runs on your Blast seat; approve its steps as usual.\n\n`
    : `\nOpening ${helper} to finish setting up ${adapter.displayName} with you. It runs on your Blast seat; approve its steps as usual.\n\n`);
  return runAgent([fixer, ...promptArgs(fixer, task)], { ...io, env, out, err, input, program, interactive });
}

/**
 * Every check of `harness` for the seat, each printed as it is done, with what blast repaired.
 * Returns { results, canStart, seat }: canStart when the agent is installed, answers and gets a
 * config from blast; seat when the sign-in and the seat work.
 */
export async function checkHarness(harness, io = {}) {
  const { env = process.env, out = process.stdout, err = process.stderr, fetchImpl, interactive = false, program = 'hyai', readManaged = readManagedFile, seatLookupSleep } = io;
  const adapter = getAdapter(harness);
  const name = adapter.displayName;
  const f = fetchImpl ? { fetchImpl } : {};
  const results = [];
  const say = (kind, text, extra = []) => {
    const r = { kind, text };
    results.push(r);
    out.write(`${resultLine(r)}\n`);
    for (const line of extra) out.write(`      ${line}\n`);
  };

  // 1. The agent: installed, and answers with its version.
  const bin = adapter.findBinary(env);
  let version = null;
  if (!bin) say('fail', `${name} is not installed`, adapter.installHint.split('\n'));
  else {
    version = adapter.version(bin);
    if (!version) say('fail', `${name} at ${bin} does not answer --version`);
    else {
      say('pass', `${name} ${version} at ${bin}`);
      if (adapter.testedVersion && !String(version).includes(adapter.testedVersion)) say('warn', `Tested with ${name} ${adapter.testedVersion}; this is ${version}, which can behave differently`);
    }
  }

  // 2. Signed in at HostYourAI, with a key it takes. The key file and a refused sign-in are blast's own to repair.
  let settings = loadSettings(env);
  const signIn = io.signInImpl || (() => signInAgain(settings.base_url, { env, err, fetchImpl, io }));
  let key = null;
  let rows = null;
  const endpoint = activeEndpoint(env);
  if (endpoint) say('fail', `Sessions on this computer go to your own endpoint at ${endpoint}, not to your Blast seat. Back to HostYourAI: hyai login`);
  else if (routerKind(settings.base_url) !== HOSTYOURAI) say('fail', `This computer is signed in at ${settings.base_url}, a router of your own. Blast seats are at HostYourAI: hyai login`);
  else {
    let found = currentKey(env);
    if (!found && interactive) {
      const again = await trySignIn(signIn);
      found = currentKey(env);
      if (found) say('fixed', 'Not signed in yet: signed in in the browser');
      else say('fail', `Not signed in, and the browser sign-in did not work${again ? ` (${again})` : ''}. Sign in: hyai login`);
    } else if (!found) say('fail', 'Not signed in. Sign in: hyai login');
    if (found && found.source === 'file' && process.platform !== 'win32') {
      const file = keyFile(env);
      try {
        const mode = fs.statSync(file).mode & 0o777;
        if (mode & 0o077) {
          fs.chmodSync(file, 0o600);
          say('fixed', `Your key file ${file} could be read by other users on this machine; now only you can (chmod 600)`);
        }
      } catch { /* gone since it was read */ }
    }
    const m = found ? mismatch(found.key, settings.base_url, { fromEnv: Boolean(env.HYAI_BASE_URL) }) : null;
    if (m) say('fail', m.problem, [m.fix]);
    else if (found) {
      try {
        rows = await fetchModels(settings.base_url, found.key, f);
        key = found.key;
        say('pass', `Signed in at HostYourAI (key from ${describeSource(found.source, env)})`);
      } catch (e) {
        if (e.kind !== 'unauthorized') say('fail', e.message);
        else if (found.source === 'env') say('fail', 'HYAI_API_KEY in this shell holds a key HostYourAI does not accept, and it wins over your sign-in. Remove it from your shell (or put a working key in it), then run this again.');
        else if (!interactive) say('fail', 'HostYourAI did not accept the key on this computer. Sign in again: hyai login');
        else {
          const why = await trySignIn(signIn);
          const fresh = currentKey(env);
          try {
            if (why || !fresh) throw new Error(why || 'no key');
            rows = await fetchModels(settings.base_url, fresh.key, f);
            key = fresh.key;
            say('fixed', 'HostYourAI did not accept the key on this computer: signed in again in the browser');
          } catch (again) {
            say('fail', `HostYourAI did not accept the key on this computer, and signing in again did not work (${terminalText(again.message)}). Sign in: hyai login`);
          }
        }
      }
    }
  }

  // 3. The seat: one, with its model, on this machine.
  let seats = [];
  let machine = null;
  if (key) {
    machine = machineId(env);
    const got = await lookupSeats(settings.base_url, key, { ...f, machine, ...(seatLookupSleep ? { sleep: seatLookupSleep } : {}) });
    if (got.stop) {
      say('fail', got.stop.kind === SEAT_ONE_MACHINE
        ? oneMachineLine(blastPage(settings.base_url), { started: false })
        : routerLine(got.stop.message, 'Your Blast seat has ended. Renew it in the HostYourAI app under Blast.'));
    } else if (!got.ok) say('fail', `Could not look up your Blast seat at HostYourAI (${got.reason}). Try again in a moment.`);
    else if (got.seats.length === 0) say('fail', getSeatLine(got.me) || (got.absent ? 'Blast does not answer for this key here.' : `This key has no Blast seat. Get one on the Blast page: ${blastPage(settings.base_url)}`));
    else if (seatModelIds(got.seats).length === 0) say('fail', 'Your Blast seat names no model right now. Try again in a moment.');
    else {
      seats = got.seats;
      say('pass', `Blast seat: ${seatModelIds(seats).join(', ')}`);
    }
  }

  // 4. blast's own settings: a saved model outside the seat stops every session on it.
  let plan = null;
  if (seats.length > 0) {
    const ids = seatModelIds(seats).map((id) => id.toLowerCase());
    for (const setting of ['model', 'small_model']) {
      const value = settings[setting];
      if (value && !ids.includes(String(value).toLowerCase())) {
        unsetSetting(setting, env);
        say('fixed', `Your saved ${setting === 'model' ? 'model' : 'small model'} ${value} is not on your seat, so ${program} removed it: on a seat every request runs on the seat's model. To set it again: hyai config set ${setting} <id>`);
      }
    }
    settings = loadSettings(env);
    const chosen = chooseForSession(withSeatModels(rows, seats), settings);
    const started = startOnSeat({ ...chosen, settings }, seats, settings);
    if (started.stop) say('fail', started.stop);
    else if (!started.plan || !started.plan.main) say('fail', 'No model is usable on your seat right now. Try again in a moment.');
    else plan = listOnSeat(started.plan, seats).plan;
  }

  // 5. What blast hands the agent for a session, built in a scratch folder and read back.
  let configFailed = false;
  if (harness === 't3') say('skip', 'T3 Code writes its settings when it starts: the agent that helps looks at them');
  else if (!bin || !version) say('skip', `The config ${program} hands ${name} is checked once ${name} is installed and answers`);
  else if (!plan) say('skip', `The config ${program} hands ${name} is checked once the sign-in and the seat work`);
  else {
    const got = dryRun(adapter, { bin, plan, env });
    const what = `The config ${program} hands ${name}`;
    if (!got.ok) {
      configFailed = true;
      say('fail', `${program} could not build the config for ${name} (${terminalText(got.why)})`);
    } else if (got.seen.keyInFile || got.seen.keyInArgs) {
      configFailed = true;
      say('fail', `${what} puts the key in ${got.seen.keyInFile ? 'a file' : 'its arguments'}, where it does not belong`);
    } else if (!got.seen.router || !got.seen.model) {
      configFailed = true;
      say('fail', `${what} does not name ${[!got.seen.router ? 'the router' : null, !got.seen.model ? `the seat's model (${plan.main.id})` : null].filter(Boolean).join(' or ')}`);
    } else if (got.seen.window === false && WINDOWED.has(harness)) {
      say('warn', `${what} names the router and the seat's model, but not its context window (${got.window} tokens): a long session can overflow it`);
    } else {
      say('pass', `${what} names the router, the seat's model${got.seen.window ? ' and its context window' : ''}, and holds no key`);
    }
  }

  // 6. Claude Code (also inside T3 Code): a company's managed settings win over what blast hands it.
  if (harness === 'claude' || harness === 't3') {
    let managed = null;
    try {
      managed = readManaged();
    } catch { /* unreadable: nothing to say */ }
    if (managed && managed.error) say('warn', `Claude Code managed settings at ${managed.path} ${managed.error}`);
    else if (managed) for (const line of conflicts(managed.settings, { teamModels: seatModelIds(seats) })) say('warn', `Claude Code managed setting: ${line}`);
  }

  // 7. One short request on the seat, on its model: does the seat answer this machine?
  if (key && plan) {
    const r = await seatRequest({ baseUrl: settings.base_url, key, model: plan.main.id, machine, fetchImpl });
    say(r.kind, r.text);
  }

  return { results, canStart: Boolean(bin && version) && !configFailed, seat: Boolean(key && plan) };
}

function currentKey(env) {
  try {
    return resolveKey(env);
  } catch {
    return null;
  }
}

/** Runs a sign-in; the reason it failed, or null. */
async function trySignIn(signIn) {
  try {
    await signIn();
    return null;
  } catch (e) {
    return terminalText(String((e && e.message) || e));
  }
}

/** The browser sign-in again, at the router this computer uses: blast's own way to repair a refused key. */
async function signInAgain(baseUrl, { env, err, fetchImpl, io }) {
  const got = await browserLogin(baseUrl, { out: err, fetchImpl: fetchImpl || globalThis.fetch, openUrl: io.openUrl, sleep: io.sleep, hostname: io.hostname || os.hostname(), program: 'blast' });
  if (!got) throw new Error('this router has no browser sign-in');
  await storeBrowserSignIn(got, baseUrl, { env, out: err, fetchImpl });
}

/**
 * The launch blast would hand `adapter` on the seat, made in a scratch folder with a stand-in
 * address and key (never the real key in a file), then read back by inspectLaunch.
 */
function dryRun(adapter, { bin, plan, env }) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'blast-fix-'));
  const base = 'http://127.0.0.1:9/v1';
  const token = `blast-fix-check-${randomBytes(8).toString('hex')}`;
  const telemetry = { on: false, session: 'blast-fix-check', machine: 'blast-fix-check', launchId: 'blast-fix-check' };
  try {
    const small = plan.small || plan.main;
    const config = adapter.buildConfig({ baseUrl: base, models: plan.models, autopilot: plan.autopilot, kind: HOSTYOURAI, model: plan.main.id, smallModel: small.id, telemetry, mcp: null });
    const relay = typeof adapter.startSession === 'function' ? { base, token, close: () => {} } : null;
    const launch = adapter.prepareLaunch({ bin, config, key: token, args: [], env: { ...env }, cacheDir: scratch, telemetry, relay, mcp: null, toolBudget: false, strict: true, cwd: scratch });
    const row = plan.models.find((m) => m.id === plan.main.id) || {};
    const window = Number(row.served_context_length || row.context_length) || null;
    return { ok: true, seen: inspectLaunch(launch, { base, token, model: plan.main.id, window }), window };
  } catch (e) {
    return { ok: false, why: (e && e.message) || String(e) };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * One request on the seat, as a session on it sends one: the session's name and this install,
 * a W3C traceparent, the launcher in the User-Agent (so the seat's requests on the Blast tab name
 * it). The seat goes back right after. Pass with how long it took; busy is a warning, any other
 * answer a failure with the router's own words.
 */
async function seatRequest({ baseUrl, key, model, machine, fetchImpl = globalThis.fetch, timeoutMs = 60000 }) {
  const session = newLaunchId();
  const headers = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': `hyai-code/${VERSION} (blast fix)`,
    ...Object.fromEntries(seatHeaders({ session, machine })),
    ...traceContext(),
  };
  const started = Date.now();
  try {
    const res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with the word OK.' }], max_tokens: 16, stream: false }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Date.now() - started;
    const body = await res.json().catch(() => null);
    if (res.ok) return { kind: 'pass', text: `Your seat answered a test request in ${ms} ms` };
    const said = routerLine(errorMessage(body), '');
    if (res.status === 429) return { kind: 'warn', text: `Your seat is busy right now and requests wait in line (HTTP 429${said ? `: ${said}` : ''})` };
    return { kind: 'fail', text: `Your seat did not answer a test request (HTTP ${res.status}${said ? `: ${said}` : ''})` };
  } catch (e) {
    const why = e && e.name === 'TimeoutError' ? 'no answer within a minute' : (e && e.cause && e.cause.code) || (e && e.message) || 'no network';
    return { kind: 'fail', text: `Your seat did not answer a test request (${terminalText(String(why))})` };
  } finally {
    await endSession(baseUrl, key, session, { machine, ...(fetchImpl ? { fetchImpl } : {}) });
  }
}
