import fs from 'node:fs';
import path from 'node:path';
import { configDir } from './paths.js';
import { ORGANISATION, loadSettings, readFile, writeAtomic } from './settings.js';
import { HOSTYOURAI, OWN, normaliseEndpoint, routerKind } from './routers.js';
import { storedSignIns } from './profiles.js';
import { activeEndpoint } from './endpoint.js';
import { fallbackOn, lookupSeats } from './blast.js';
import { SEAT_ONE_MACHINE, routerLine } from './seat-signals.js';
import { CHANGE, seatLabel, seatName, seatPlace, seatsLabel } from './seat-first.js';
import { machineId } from './machine.js';
import { terminalText } from './format.js';
import { askLine } from './prompt.js';
import { UserError } from './errors.js';
import { resolveKey } from './keystore.js';
import { readSignIn } from './session.js';
import { pickAgent } from './first-run.js';
import { agentName, askAgent, askModel, canAsk, introSeen, markIntro, seatModels } from './blast-questions.js';

// blast use (21 Dec 2026, the owner: "you should be able to choose your seat in blast, so which one
// you want to use when you have several logins, several seats and routers"). One numbered list of
// every way this machine can start blast: each seat on a sign-in at HostYourAI with the model it
// runs today (GET /blast/me lists every seat the account sits on, its own and the ones given to
// it), pay as you go there, each team router sign-in, and an own endpoint. The choice is blast's
// and this machine's, in a file of its own with no key in it: hyai keeps its own sign-in, and
// `hyai login --use` never changes it. While nothing is chosen the rule of 0.35.1 holds
// (seat-first.js) and the start line says where to choose. HYAI_BASE_URL, HYAI_API_KEY and IT's
// settings still win.
//
// Since the same day it is the one place for what blast starts (the owner: "ask at the first
// sign-in which agent and which model you prefer"): where, which agent and which model, the last
// two in the settings that were there already (agent, model; blast-questions.js). On a terminal
// `blast use` walks the three questions. The first sign-in on this machine (blast login, blast
// setup, a bare blast without a key) asks them once (firstSignIn); a machine signed in before gets
// one line once instead (introLine). Only what has more than one answer is asked.

export { seatLabel };

/** Where blast's choice is kept: next to hyai's settings, 0600, never a key in it. */
export function useFile(env = process.env) {
  return path.join(configDir(env), 'blast-use.json');
}

const KINDS = ['seat', 'payg', 'router', 'endpoint'];

/** The start chosen with blast use, or null. A file that cannot be read is no choice: a start never stops on it. */
export function readUse(env = process.env) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(useFile(env), 'utf8'));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || !KINDS.includes(data.kind) || typeof data.label !== 'string') return null;
  if (data.kind === 'endpoint' ? typeof data.endpoint !== 'string' : typeof data.sign_in !== 'string') return null;
  if (data.kind === 'seat' && typeof data.seat !== 'string') return null;
  return { ...data, label: terminalText(data.label) };
}

function writeUse(start, env) {
  const choice = { kind: start.kind, label: start.label };
  if (start.sign_in) choice.sign_in = start.sign_in;
  if (start.seat !== undefined) choice.seat = start.seat;
  if (start.endpoint) choice.endpoint = start.endpoint;
  fs.mkdirSync(configDir(env), { recursive: true, mode: 0o700 });
  writeAtomic(useFile(env), `${JSON.stringify(choice, null, 2)}\n`);
}

function forgetUse(env) {
  fs.rmSync(useFile(env), { force: true });
}

/** What decides where blast starts whatever was chosen here, as words for a sentence, or null. */
export function whoWins(env = process.env) {
  if (env.HYAI_BASE_URL) return 'HYAI_BASE_URL in this shell';
  if (env.HYAI_API_KEY) return 'HYAI_API_KEY in this shell';
  const policy = env[ORGANISATION];
  if (policy && (policy.values?.base_url || policy.locked?.includes('base_url'))) return "your organisation's settings";
  return null;
}

const wins = (winner) => `${winner} ${/settings$/.test(winner) ? 'win' : 'wins'}`;
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const lower = (text) => text.charAt(0).toLowerCase() + text.slice(1);

function hostOf(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return String(baseUrl);
  }
}

/** HostYourAI, with its host when this machine is signed in at more than one (staging next to production). */
function placeOf(baseUrl, many) {
  return many ? `HostYourAI (${hostOf(baseUrl)})` : 'HostYourAI';
}

/**
 * The plan a seat is one start of, kept as the choice: its plan's id, else its tier's, else its
 * model. The router puts a request of a session on any free seat of the account that runs the
 * model (AccountSeats::forModel), so two seats of one plan are one start, never two lines.
 */
function planKey(seat) {
  if (typeof seat.plan === 'string' && seat.plan) return `plan:${seat.plan}`;
  const tier = seat.tier && typeof seat.tier === 'object' ? seat.tier.id : seat.tier;
  if (typeof tier === 'string' && tier) return `tier:${tier}`;
  const model = Array.isArray(seat.models) ? seat.models.map((m) => (typeof m === 'string' ? m : m && m.id)).find(Boolean) : null;
  return model ? `model:${model}` : 'seat';
}

/**
 * The seats this account may start on, one start per plan, and how many are handed out: a seat
 * with an open invitation to another person (`handed_out`, once the router sends it) is theirs to
 * take, one person per seat, so it is no start here.
 */
function seatPlans(seats) {
  const plans = new Map();
  let away = 0;
  for (const seat of seats) {
    if (seat.handed_out === true) {
      away += 1;
      continue;
    }
    const key = planKey(seat);
    if (!plans.has(key)) plans.set(key, []);
    plans.get(key).push(seat);
  }
  return { plans, away };
}

/** The own endpoints this machine knows: the one sessions start on (login --endpoint) and the one blast chose. */
function endpointsHere(env) {
  const found = [];
  for (const given of [readFile(env).endpoint, readUse(env)?.endpoint]) {
    if (typeof given !== 'string' || given === '') continue;
    try {
      const url = normaliseEndpoint(given);
      if (!found.includes(url)) found.push(url);
    } catch { /* an address that is no address is no start */ }
  }
  return found;
}

/**
 * One seat lookup per sign-in for a whole command (GET /blast/me, blast.js), named with this
 * install's id like a launch's, so a sign-in at HostYourAI is never asked twice.
 */
export function seatLookup({ env = process.env, fetchImpl, sleep } = {}) {
  const asked = new Map();
  let machine;
  return (baseUrl, key) => {
    const id = `${baseUrl}\n${key}`;
    if (!asked.has(id)) {
      if (machine === undefined) machine = machineId(env);
      asked.set(id, lookupSeats(baseUrl, key, { ...(fetchImpl ? { fetchImpl } : {}), ...(sleep ? { sleep } : {}), machine }));
    }
    return asked.get(id);
  };
}

/**
 * Every way this machine can start blast, in a fixed order: per sign-in in the order they were
 * made, a HostYourAI sign-in's seats (one lookup there) and its pay as you go, a team router's
 * sign-in; then the own endpoint. Each start: { kind, label, sign_in, seat, endpoint, signIn, got }.
 * `notes`: a sign-in whose seats could not be read, one line each.
 */
export async function listStarts(env, { lookup }) {
  const signIns = storedSignIns(env);
  const many = signIns.filter((s) => routerKind(s.base_url) === HOSTYOURAI).length > 1;
  const starts = [];
  const notes = [];
  for (const s of signIns) {
    const kind = routerKind(s.base_url);
    if (kind === HOSTYOURAI) {
      const where = placeOf(s.base_url, many);
      const got = await lookup(s.base_url, s.key);
      if (got.ok) {
        const { plans, away } = seatPlans(got.seats);
        for (const [key, seats] of plans) {
          starts.push({ kind: 'seat', sign_in: s.name, seat: key, label: `Your ${seatsLabel(seats, got.me)} at ${where}`, where, signIn: s, got: { ...got, seats } });
        }
        if (away > 0) notes.push(`${away} Blast ${away === 1 ? 'seat is' : 'seats are'} handed out to your team.`);
      } else if (got.stop) {
        notes.push(`Your seat at ${where}: ${got.stop.kind === SEAT_ONE_MACHINE ? 'at work on another machine' : routerLine(got.stop.message, 'it has ended')}`);
      } else {
        notes.push(`Your seats at ${where} could not be looked up (${got.reason}).`);
      }
      starts.push({ kind: 'payg', sign_in: s.name, label: `Pay as you go at ${where}, from your credits`, where, signIn: s });
    } else if (kind === OWN) {
      starts.push({ kind: 'router', sign_in: s.name, label: `Your team's router at ${hostOf(s.base_url)}${s.team ? ` (team ${s.team})` : ''}`, signIn: s });
    }
  }
  for (const url of endpointsHere(env)) starts.push({ kind: 'endpoint', endpoint: url, label: `Your own endpoint at ${url}` });
  return { starts, notes };
}

function same(choice, start) {
  if (!choice || choice.kind !== start.kind) return false;
  if (start.kind === 'endpoint') return choice.endpoint === start.endpoint;
  return choice.sign_in === start.sign_in && (start.kind !== 'seat' || choice.seat === start.seat);
}

/**
 * Where blast starts while nothing is chosen (seat-first.js, 0.35.1): the own endpoint sessions
 * start on; else the seats of the active sign-in at HostYourAI; else, on a team router, the
 * seats of a sign-in at HostYourAI, or that router. Several when a sign-in has several seats.
 */
function defaultStarts(starts, env) {
  const configured = activeEndpoint(env);
  if (configured) return starts.filter((s) => s.kind === 'endpoint' && s.endpoint === configured);
  const active = starts.find((s) => s.signIn && s.signIn.active);
  if (!active) return [];
  const seats = starts.filter((s) => s.kind === 'seat');
  if (routerKind(active.signIn.base_url) === HOSTYOURAI) {
    // Without a seat blast starts there only with the stored opt-in (pay_as_you_go_fallback).
    const own = seats.filter((s) => s.sign_in === active.sign_in);
    if (own.length > 0 || !fallbackOn(loadSettings(env))) return own;
    return starts.filter((s) => s.kind === 'payg' && s.sign_in === active.sign_in);
  }
  const home = seats.length > 0 ? seats[0].sign_in : null;
  return home ? seats.filter((s) => s.sign_in === home) : starts.filter((s) => s.kind === 'router' && s.sign_in === active.sign_in);
}

function normalised(url) {
  try {
    return normaliseEndpoint(url);
  } catch {
    return null;
  }
}

/**
 * The numbered list with exactly one start marked (the first of `marked`), then what is not a
 * start (seats handed out, a lookup that failed) and what wins over the list.
 */
function writeList(write, { starts, notes }, marked, winner) {
  write('How blast starts on this machine (* = where it starts now; hyai keeps its own sign-in):\n');
  starts.forEach((s, i) => write(`${s === marked[0] ? '*' : ' '} ${i + 1}. ${s.label}\n`));
  for (const note of notes) write(`  ${note}\n`);
  if (winner) write(`${capital(wins(winner))} over this list while it is set.\n`);
}

/** The start a person chose, as it is on this machine now, or null when it is gone. Asks HostYourAI only for a chosen seat. */
async function chosenStart(choice, env, { lookup }) {
  if (choice.kind === 'endpoint') {
    const url = normalised(choice.endpoint);
    return url ? { ...choice, endpoint: url } : null;
  }
  const signIns = storedSignIns(env);
  const s = signIns.find((x) => x.name === choice.sign_in);
  if (!s) return null;
  const kind = routerKind(s.base_url);
  if (choice.kind === 'router') return kind === OWN ? { ...choice, signIn: s } : null;
  if (kind !== HOSTYOURAI) return null;
  const where = placeOf(s.base_url, signIns.filter((x) => routerKind(x.base_url) === HOSTYOURAI).length > 1);
  if (choice.kind === 'payg') return { ...choice, label: `Pay as you go at ${where}, from your credits`, where, signIn: s };
  const got = await lookup(s.base_url, s.key);
  // The seat runs on another machine, or it ended: the launch says so in the router's words.
  if (got.stop) return { ...choice, where, signIn: s, got };
  if (!got.ok) throw new UserError(`Could not look up your Blast seat at HostYourAI (${got.reason}). Nothing started. Try again in a moment, or choose another start: blast use`);
  const seats = seatPlans(got.seats).plans.get(choice.seat);
  return seats ? { ...choice, label: `Your ${seatsLabel(seats, got.me)} at ${where}`, where, signIn: s, got: { ...got, seats } } : null;
}

/** What a launch takes from a start: { endpoint } or { signIn, payAsYouGo, looked }, and its line. */
function startOf(start, env, { payAsYouGo, why }) {
  const line = `On ${lower(start.label)}, ${why} · ${CHANGE}`;
  if (start.kind === 'endpoint') return payAsYouGo ? null : { endpoint: start.endpoint, line };
  if (payAsYouGo && start.kind === 'router') return null;
  const signIn = { settings: { ...loadSettings(env), base_url: start.signIn.base_url }, key: start.signIn.key, source: start.signIn.source };
  if (payAsYouGo) return { signIn, payAsYouGo: true, line: `On pay as you go at ${start.where}, from your credits, as asked (--pay-as-you-go) · ${CHANGE}` };
  if (start.kind === 'payg') return { signIn, payAsYouGo: true, line };
  if (start.kind === 'seat') return { signIn, looked: start.got, line };
  return { signIn, line };
}

/**
 * Where a blast launch starts, before anything is signed in: { start, quiet }. `start` is
 * { endpoint } or { signIn, payAsYouGo, looked } for the launch, or null for the rule of 0.35.1
 * (seat-first.js). `quiet`: the shell or IT win and `say` said so, so seat-first.js says nothing
 * more. --team-router keeps 0.35.1's way; --pay-as-you-go runs on the chosen sign-in at HostYourAI.
 * Nothing is asked here: the questions belong to blast use and to the first sign-in.
 */
export async function startForLaunch({ env, say, payAsYouGo = false, teamRouter = false, seatOnly = false, lookup }) {
  const chosen = readUse(env);
  // --seat-only (seat-first.js): a choice for something else is left aside, and kept.
  const choice = seatOnly && chosen && chosen.kind !== 'seat' ? null : chosen;
  const winner = whoWins(env);
  if (winner) {
    if (choice) say(`${capital(wins(winner))} over your choice in blast use (${lower(choice.label)}) while it is set.`);
    return { start: null, quiet: Boolean(choice) };
  }
  if (teamRouter) return { start: null, quiet: false };
  if (choice) {
    const found = await chosenStart(choice, env, { lookup });
    if (found) {
      const start = startOf(found, env, { payAsYouGo, why: 'your choice' });
      if (start) say(start.line);
      return { start, quiet: false };
    }
    forgetUse(env);
    say(`Your choice in blast use (${lower(choice.label)}) is no longer on this machine, so blast starts by the default rule. Choose again: blast use`);
  }
  return { start: null, quiet: false };
}

/** A machine with no sign-in, no key and no endpoint yet: its next sign-in is its first. */
export function freshMachine(env = process.env) {
  return !resolveKey(env) && storedSignIns(env).length === 0 && !activeEndpoint(env) && !readUse(env);
}

/** Where blast starts while the shell or IT decide (whoWins): the sign-in they name, as a start. */
async function shellStarts(env, lookup) {
  let signIn;
  try {
    signIn = readSignIn(env);
  } catch {
    return [];
  }
  const base = signIn.settings.base_url;
  const s = { base_url: base, key: signIn.key };
  if (routerKind(base) === OWN) return [{ kind: 'router', label: `Your team's router at ${hostOf(base)}`, signIn: s }];
  const got = await lookup(base, signIn.key);
  if (got.ok && got.seats.length > 0) return [{ kind: 'seat', label: `Your ${seatName(got.seats, got.me)} at HostYourAI`, where: 'HostYourAI', signIn: s, got }];
  return [{ kind: 'payg', label: 'Pay as you go at HostYourAI, from your credits', where: 'HostYourAI', signIn: s }];
}

/** "on your Blast Pro seat at HostYourAI": where the summary line says blast starts. */
function placeWords(starts) {
  const start = starts[0];
  if (start.kind === 'seat') return `your ${seatPlace(starts.flatMap((s) => s.got.seats), start.got.me)} at ${start.where}`;
  if (start.kind === 'payg') return `pay as you go at ${start.where}`;
  return lower(start.label);
}

/**
 * The one line that ends the questions: what blast starts, where, on which model, and where to
 * change it. `payg`: no start yet, but pay as you go is there to choose (a sign-in without a seat).
 */
export function summaryLine(agent, starts, model, { payg = false } = {}) {
  if (starts.length === 0 && payg) return `blast starts ${agent ? agentName(agent) : 'your agent'} on a Blast seat once you have one, or on pay as you go when you choose it. Change: blast use`;
  const where = starts.length > 0 ? ` on ${placeWords(starts)}` : '';
  const which = model ? ` (${model})` : '';
  if (!agent) return `blast starts${where}${which} once an agent is installed. Change: blast use`;
  return `blast starts ${agentName(agent)}${where}${which}. Change: blast use`;
}

/**
 * The questions of what blast starts: where, which agent, which model, each only when it has more
 * than one answer, Enter keeping what is there, then the summary line. `first`: the first sign-in
 * or blast setup, where pay as you go next to a seat is no second way (it is a choice on purpose,
 * in blast use), the list shows only when it is asked, and the shell or IT deciding is one line.
 */
export async function walk({ env, write, ask, fetchImpl, sleep, lookup = seatLookup({ env, fetchImpl, sleep }), first = false, agentSetup }) {
  const winner = whoWins(env);
  const list = await listStarts(env, { lookup });
  const choice = readUse(env);
  const chosen = choice ? list.starts.filter((s) => same(choice, s)) : [];
  let starts = chosen.length > 0 ? chosen : defaultStarts(list.starts, env);
  const ways = first ? list.starts.filter((s) => s.kind !== 'payg') : list.starts;
  const asking = ways.length >= 2 && !(first && winner);
  if (asking || (!first && list.starts.length > 0)) writeList(write, list, starts, winner);
  if (asking) {
    const prompt = starts.length > 0 ? 'Where should blast start? Number, or Enter for the one marked *: ' : 'Where should blast start? Number, or Enter to keep it as it is: ';
    const answer = String(await ask(prompt)).trim();
    const pick = /^\d+$/.test(answer) ? list.starts[Number(answer) - 1] : null;
    if (pick) {
      writeUse(pick, env);
      starts = [pick];
    } else if (answer !== '') write(`No ${answer} on the list, so it stays as it is.\n`);
  }
  if (winner) {
    if (first) write(`Where: set by ${winner}.\n`);
    starts = await shellStarts(env, lookup);
  }
  // `agentSetup`: what installs OpenCode when its row is chosen (blast-questions.js); unset, hyai's installer.
  const agent = await askAgent({ env, write, ask, ...(agentSetup ? { setup: agentSetup } : {}) });
  const model = await askModel({ env, starts, write, ask, fetchImpl });
  write(`${summaryLine(agent, starts, model, { payg: !winner && list.starts.some((s) => s.kind === 'payg') })}\n`);
}

/**
 * The first sign-in on this machine, by whichever command (blast login, blast setup, a bare blast
 * without a key): the questions of blast use, once. `fresh`: the machine had no sign-in before it
 * (freshMachine, read before the sign-in). Not under hyai, not without a person at a terminal, not
 * in CI, never twice (the marker in the settings file). Returns true when it asked.
 */
export async function firstSignIn({ env, program, fresh, interactive, write, ask, fetchImpl, sleep, agentSetup }) {
  if (program !== 'blast' || !fresh || introSeen(env) || !canAsk(env, interactive)) return false;
  await walk({ env, write, ask, fetchImpl, sleep, first: true, agentSetup });
  markIntro(env, 'asked');
  return true;
}

/**
 * For a machine signed in before 0.36.0, at its next blast on a terminal: no question, this line
 * once. Null when it was said, the questions ran, or nobody is at a terminal.
 */
export function introLine(env, interactive) {
  if (introSeen(env) || !canAsk(env, interactive)) return null;
  markIntro(env, 'told');
  return 'New: blast use chooses the seat, agent and model blast starts.';
}

/** One line for whoami: where blast starts and why. */
export async function startLine(env, { lookup }) {
  const choice = readUse(env);
  const winner = whoWins(env);
  const list = await listStarts(env, { lookup });
  if (winner) return `start   = where ${winner} says, while it is set${choice ? `; your choice in blast use: ${lower(choice.label)}` : ''}`;
  if (choice) {
    const found = list.starts.find((s) => same(choice, s));
    return found
      ? `start   = ${found.label}, your choice · ${CHANGE}`
      : `start   = the default rule: your choice in blast use (${lower(choice.label)}) is no longer on this machine · choose again with blast use`;
  }
  const marked = defaultStarts(list.starts, env);
  if (marked.length === 0) return 'start   = nowhere yet: blast login';
  const label = marked.length > 1 ? `Your ${seatName(marked.flatMap((s) => s.got.seats), marked[0].got.me)} at ${marked[0].where}` : marked[0].label;
  return `start   = ${label}, nothing chosen yet · choose with blast use`;
}

/**
 * `blast use [<number>]`: what blast starts on this machine. On a terminal without a number it
 * walks the questions (where, which agent, which model; Enter keeps each as it is). Without one it
 * shows the list with the current start marked; a number chooses a start for blast here.
 */
export async function use(args, {
  env = process.env,
  out = process.stdout,
  fetchImpl,
  sleep,
  interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  ask = (question) => askLine(question, { output: out }),
  agentSetup,
} = {}) {
  const [given, ...rest] = args;
  if (rest.length > 0 || (given !== undefined && !/^\d+$/.test(given))) throw new UserError('Usage: blast use [<number>]', 2);
  const lookup = seatLookup({ env, fetchImpl, sleep });
  const list = await listStarts(env, { lookup });
  if (list.starts.length === 0) {
    out.write('Nothing to choose from on this machine yet. Sign in: blast login (a team router: blast login -r <url>; your own endpoint: blast login -e <url>)\n');
    return 1;
  }
  const choice = readUse(env);
  const winner = whoWins(env);
  if (given === undefined) {
    if (canAsk(env, interactive)) {
      await walk({ env, write: (text) => out.write(text), ask, fetchImpl, lookup, agentSetup });
      markIntro(env, 'asked');
      return 0;
    }
    const chosen = choice ? list.starts.filter((s) => same(choice, s)) : [];
    const marked = choice ? chosen : defaultStarts(list.starts, env);
    writeList((text) => out.write(text), list, marked, winner);
    if (choice && chosen.length === 0) out.write(`Your choice (${lower(choice.label)}) is no longer on this machine: blast starts by the default rule.\n`);
    const agent = pickAgent(env);
    // On a seat the plan decides the model; elsewhere the model setting, else best available.
    const onSeat = !winner && marked.length > 0 && marked[0].kind === 'seat';
    const model = onSeat ? `${seatModels(marked.flatMap((s) => s.got.seats)).join(', ')}, the seat's` : loadSettings(env).model || 'best available';
    out.write(`Agent: ${agent ? agentName(agent) : 'none installed yet'}. Model: ${model}. On a terminal blast use asks for both.\n`);
    out.write('Choose with: blast use <number>\n');
    return 0;
  }
  const start = list.starts[Number(given) - 1];
  if (!start) throw new UserError(`No start numbered ${given}. See them all: blast use`, 2);
  writeUse(start, env);
  out.write(`blast starts on ${lower(start.label)} from now on. hyai keeps its own sign-in.\n`);
  if (winner) out.write(`For now ${wins(winner)} over it, while it is set.\n`);
  return 0;
}
