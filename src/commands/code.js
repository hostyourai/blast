import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { adapterNames, getAdapter } from '../adapters/index.js';
import { cacheDir, dataDir, homeDir } from '../paths.js';
import { askLine } from '../prompt.js';
import { planSession, readSignIn } from '../session.js';
import { checkLock, copyShell, loadSettings, ORGANISATION, readFile } from '../settings.js';
import { withBudgets } from '../budget.js';
import { agentModels, autopilotRow, slowModelNote } from '../models.js';
import { UserError } from '../errors.js';
import { terminalText } from '../format.js';
import { ENDPOINT, HOSTYOURAI, OWN, isLoopback, routerKind } from '../routers.js';
import { accessFrom, fetchLaunchToken, fetchMe, fetchModels } from '../router.js';
import { currentNotice, showNotice } from '../session-notice.js';
import { chooseLaunch } from '../launch-mode.js';
import { PRIVATE, boardLevel, isSession, offBoard as keepOffBoard, onBoard, takePrivate } from '../board.js';
import { correlationMap, newLaunchId, telemetryConfig, telemetryEndpoint } from '../telemetry.js';
import { startSeatRelay } from '../seat-relay.js';
import { ownLane, startLaneRelay } from '../lane-relay.js';
import { logoFor, wantsColor } from '../blast-logo.js';
import { sessionBlock } from '../blast-look.js';
import { makeCertificates, startVoiceBridge, writeCaFile } from '../voice-bridge.js';
import { startCodexVoiceRelay } from '../codex-voice-relay.js';
import { launchSession, resumeHint } from '../resume-hint.js';
import { launchNote, readManaged as readManagedFile } from '../managed-settings.js';
import { mcpFrom, mcpLine, mcpNote } from '../mcp-servers.js';
import { updateNote } from '../update.js';
import { machineId } from '../machine.js';
import { SEAT_ONE_MACHINE, blastPage, oneMachineLine, routerLine, seatSignals } from '../seat-signals.js';
import { busyNotice } from '../busy.js';
import { modelSwitchFor } from '../model-switch.js';
import { NO_AGENT, getSeatLine, offerAgent, pickAgent, signInFirst } from '../first-run.js';
import { ENDPOINT_KEY_ENV, NO_KEY, activeEndpoint, endpointEnv, endpointKey, endpointKeyFrom, endpointModels } from '../endpoint.js';
import { toolBudgetOn } from '../launch-profile.js';
import { ensureLink } from '../link.js';
import { CHANGE, SEAT_ONLY, TEAM_ROUTER, seatFirst, seatName, takeSeatOnly, takeTeamRouter } from '../seat-first.js';
import { offerSeatProvider } from '../t3-seat.js';
import { firstSignIn, freshMachine, introLine, seatLookup, startForLaunch } from '../blast-use.js';
import { agentName as nameOfAgent } from '../blast-questions.js';
import { chooseInference } from '../blast-router.js';

// The person's own name for the Blast router, for one launch (blast-router.js, chooseInference).
const ROUTER_VARIABLE = 'BLAST_INFERENCE_ENDPOINT';
import { PAY_AS_YOU_GO, endSession, fallbackOn, listOnSeat, lookupSeats, namedOffSeat, payAsYouGoCommand, providerEscapes, seatModelIds, seatNotes, sessionFor, startOnSeat, takePayAsYouGo } from '../blast.js';

/**
 * hyai code [args...]: every argument after "code" goes to the agent untouched.
 * The agent is the one from the settings (OpenCode unless changed).
 */
export async function code(args, io = {}) {
  return launchAgent(null, args, io);
}

// hyai's own words for one launch (26 Dec 2026). Their place is before the agent's
// name: `hyai run --pay-as-you-go claude`. After the name they keep working, before any `--`
// (takePayAsYouGo and the three next to it): hyai's own lines and the docs have named them there
// since 0.29, and T3 Code's provider is written with `--seat-only` in that place. Every other
// word after the agent's name is the agent's, as typed.
const OWN_WORDS = new Set([PAY_AS_YOU_GO, TEAM_ROUTER, SEAT_ONLY, PRIVATE]);

/** What `run` takes, and in one line where the agent's own options go. */
export const RUN_EXAMPLE = "Everything after the agent's name goes to the agent as typed: hyai run claude --permission-mode plan";

/**
 * hyai run <agent> [args...]: the same session, in the agent named on the
 * command line. The model choice, the key and the warm-only rule are the same
 * for every agent; only the adapter differs.
 */
export async function run(args, io = {}) {
  let first = 0;
  while (first < args.length && OWN_WORDS.has(args[first])) first += 1;
  const own = args.slice(0, first);
  const [name, ...typed] = args.slice(first);
  const rest = [...own, ...typed];
  const env = io.env || process.env;
  const usage = `Usage: hyai run <agent> [args...]. Available: ${adapterNames().join(', ')}.`;
  // Asked what run takes: the usage. --help after an agent's name is that agent's own.
  if (name === '--help' || name === '-h') {
    (io.out || process.stdout).write(`${usage}\n${RUN_EXAMPLE}\n`);
    return 0;
  }
  if (!name && !env[ORGANISATION]?.values.agent) throw new UserError(`Which agent? ${usage}`, 2);
  // A name typed here that is no agent: the usage. Advice about the agent setting (getAdapter)
  // is for a setting that names none.
  if (name && !adapterNames().includes(name)) throw new UserError(`Unknown agent "${terminalText(name)}". ${usage}`, 2);
  if (name) checkLock(env, 'agent', name);
  return launchAgent(name, rest, io);
}

/**
 * The shell without the budget file of a session around this one (a nested launch has its own
 * sign-in), and without BLAST_INFERENCE_ENDPOINT: that names a router for this launch
 * (blast-router.js) and is nothing for the agent, or a launch inside it, to inherit.
 */
function ownShell(env) {
  const named = Object.keys(env).filter((name) => name.toUpperCase() === ROUTER_VARIABLE);
  if (!env.HYAI_BUDGET_FILE && named.length === 0) return env;
  const own = Object.create(Object.prototype, Object.getOwnPropertyDescriptors(env));
  delete own.HYAI_BUDGET_FILE;
  for (const name of named) delete own[name];
  // Windows can list Path but answer PATH; a plain copy would lose it.
  if (env.PATH !== undefined) own.PATH = env.PATH;
  return own;
}

// Check the app before sign-in. The browser can change which router to lock.
async function launchAgent(name, args, io) {
  const shell = io.env || process.env;
  // Read here, from the environment this process was started with, and nowhere else: no file
  // of a project or of the home folder can name a router. The agent gets the shell without it.
  const routerNamed = shell[ROUTER_VARIABLE];
  const env = ownShell(shell);
  // On your own endpoint the launch itself says which agents run there.
  const chosen = getAdapter(name || loadSettings(env).agent);
  if (!chosen.lockProfile || activeEndpoint(env)) return startAgent(name, args, { ...io, env, routerNamed });
  const bin = chosen.findBinary(env);
  if (!bin) throw new UserError(chosen.installHint, 127);
  let unlock;
  const reserveDesktop = (settings) => {
    unlock = chosen.lockProfile(settings.base_url, env);
    return { bin, signIn: readSignIn(env, settings) };
  };
  const spawnImpl = (...params) => {
    const child = (io.spawnImpl || spawn)(...params);
    if (child.pid) unlock.track(child.pid);
    return child;
  };
  try {
    return await startAgent(chosen.id, args, { ...io, env, spawnImpl, routerNamed }, reserveDesktop);
  } finally {
    unlock?.();
  }
}

async function startAgent(name, givenArgs, {
  env = process.env,
  err = process.stderr,
  fetchImpl,
  spawnImpl = spawn,
  bridgeImpl = startVoiceBridge,
  relayImpl = startCodexVoiceRelay,
  desktopImpl,
  input = process.stdin,
  out = process.stdout,
  appRunImpl,
  gitImpl,
  cwd,
  readManaged = readManagedFile,
  program = 'hyai',
  laneRelayImpl = startLaneRelay,
  // The seat relay (seat-relay.js): every model request of a seat session goes through it.
  seatRelayImpl = startSeatRelay,
  seatLookupSleep,
  // `hyai -c` / `hyai --continue` (cli.js): continue the last session, in the agent's own words.
  continueLast = null,
  // A person at the keyboard and at both screens: `blast | cat` is a pipe too (review of 17 Dec 2026).
  interactive = Boolean(input && input.isTTY && err && err.isTTY && out && out.isTTY),
  openUrl,
  sleep,
  hostname,
  // The blast:// link for Fix my setup on the Blast page (link.js): set up once, at a person's start.
  linkImpl = ensureLink,
  // The questions of what blast starts, at the first sign-in on this machine (blast-use.js).
  choose = (question, opts) => askLine(question, { ...opts, input, output: err }),
  // The person's own BLAST_INFERENCE_ENDPOINT, as launchAgent read it from the process environment.
  routerNamed = undefined,
  // What installs a coding agent on a machine without one (first-run.js): hyai's installer.
  agentSetup,
}, reserveDesktop = null) {
  // Under its second name, on a terminal: the Blast logo before the session (blast-logo.js), and on
  // a colour terminal the start in aligned lines instead of the sentence (blast-look.js).
  if (program === 'blast' && isSession(givenArgs)) err.write(logoFor(err, env));
  const styled = program === 'blast' && wantsColor(err, env);
  // --private is hyai's own word: the session stays off the team board, the agent never sees it.
  const { args: sessionArgs, private: offBoard } = takePrivate(givenArgs);
  // --pay-as-you-go is hyai's own word too (blast.js): this launch is on the shared router, not on a Blast seat.
  const { args: paidArgs, payAsYouGo: payAsYouGoTyped } = takePayAsYouGo(sessionArgs);
  let payAsYouGo = payAsYouGoTyped;
  // --team-router is blast's own word (seat-first.js): this launch on the team router's sign-in, not on a Blast seat.
  const { args: routedArgs, teamRouter } = takeTeamRouter(paidArgs);
  // --seat-only too (seat-first.js): this launch runs on a Blast seat or not at all.
  const { args: typedArgs, seatOnly: seatNeeded } = takeSeatOnly(routedArgs);
  let args = typedArgs;
  // Keep the child's shell overrides fixed too. Managed commands already have a copy.
  if (!env[ORGANISATION]) env = copyShell(env);
  // Bare blast uses the chosen agent or the first installed one.
  const blastStart = program === 'blast' && isSession(args);
  let agentName = name || (blastStart ? pickAgent(env) : null);
  // A machine without a coding agent: at a terminal blast offers to install one and goes on
  // (first-run.js); a pipe or a script gets the line that says how.
  if (blastStart && !agentName) agentName = await offerAgent({ env, interactive, write: (text) => err.write(text), ask: choose, setup: agentSetup });
  // The first sign-in on this machine (blast-use.js): the browser, then once the questions of what
  // blast starts, before anything below reads the agent, the start or the model. Not when this
  // launch names its agent or gives the agent arguments: those win for the run and store nothing.
  let signedNow = false;
  if (blastStart && !reserveDesktop && freshMachine(env)) {
    signedNow = await signInFirst({ env, err, interactive, fetchImpl, openUrl, sleep, hostname });
    const plain = !name && args.length === 0 && !continueLast && !payAsYouGo && !teamRouter;
    await firstSignIn({ env, program, fresh: signedNow, interactive: interactive && plain, write: (text) => err.write(text), ask: choose, fetchImpl, sleep: seatLookupSleep, agentSetup });
    agentName = name || pickAgent(env);
    if (!agentName) throw new UserError(NO_AGENT, 127);
  }
  // A machine signed in before 0.36.0: no question, one line once (blast-use.js).
  const news = blastStart && !signedNow ? introLine(env, interactive) : null;
  if (news) err.write(`hyai code: ${news}\n`);
  // Under blast the first line that says where the session starts names the agent too (21 Dec 2026).
  let named = false;
  const sayStart = (line) => {
    const text = !named && agentName && /^On /.test(line) ? `${nameOfAgent(agentName)} on ${line.slice(3)}` : line;
    if (text !== line) named = true;
    err.write(`hyai code: ${text}\n`);
  };
  // One seat lookup per sign-in for this whole launch (blast-use.js): asked at most once each.
  const lookup = seatLookup({ env, fetchImpl, sleep: seatLookupSleep });
  // blast use (blast-use.js): the start chosen for blast on this machine. hyai never reads it; a
  // desktop app keeps its own sign-in.
  const use = blastStart && !reserveDesktop ? await startForLaunch({ env, payAsYouGo, teamRouter, seatOnly: seatNeeded, lookup, say: sayStart }) : null;
  const picked = use && use.start;
  if (picked && picked.payAsYouGo) payAsYouGo = true;
  // Your own endpoint (endpoint.js): no sign-in, no seat, no telemetry, and no HostYourAI key.
  const endpoint = picked ? picked.endpoint || null : seatNeeded ? null : activeEndpoint(env);
  if (endpoint) {
    if (blastStart && !picked) sayStart(`On your own endpoint at ${endpoint} · ${CHANGE}`);
    const adapter = getAdapter(agentName || loadSettings(env).agent);
    return launchEndpoint(endpoint, adapter, continueIn(adapter, continueLast, args), { env, err, spawnImpl, fetchImpl, cwd, styled });
  }
  if (blastStart && !picked) await signInFirst({ env, err, interactive, fetchImpl, openUrl, sleep, hostname });
  if (blastStart && interactive) linkImpl({ env, err });
  let settings = loadSettings(env);
  const desktop = reserveDesktop?.(settings);
  const chosen = getAdapter(agentName || settings.agent);
  args = continueIn(chosen, continueLast, args);
  if (chosen.platform && chosen.platform !== process.platform) throw new UserError(chosen.installHint, 127);
  let signIn = (picked && picked.signIn) || desktop?.signIn || readSignIn(env, settings);
  if (picked && picked.signIn) settings = signIn.settings;
  // Nothing chosen with blast use: a Blast seat comes before a team router (seat-first.js, 21 Dec
  // 2026). With the active sign-in on a team router and a seat on the sign-in at HostYourAI, this
  // launch runs on that one. hyai, and a desktop app that holds its own profile, keep the active sign-in.
  const first = blastStart && !desktop && !picked ? await seatFirst({ env, signIn, teamRouter, payAsYouGo, agent: name, lookup }) : null;
  if (first && first.signIn) {
    signIn = first.signIn;
    settings = signIn.settings;
  }
  if (first && first.line && !use?.quiet) sayStart(first.line);
  const kind = routerKind(settings.base_url);
  if (seatNeeded && kind !== HOSTYOURAI) throw offSeat();
  // A team router says what this key gives each agent, and the notice its team or company wants
  // shown before every session (one GET /api/me). The notice comes first, before anything starts.
  const found = kind === OWN ? signIn : null;
  const me = found ? await fetchMe(settings.base_url, found.key, {
    ...(fetchImpl ? { fetchImpl } : {}),
    onTrouble: () => err.write('hyai code: your router did not answer about your team, so any MCP servers of your team are missing in this session. Start again to get them.\n'),
  }) : null;
  const readAt = Date.now();
  if (found) await showNotice(currentNotice({ me, baseUrl: settings.base_url, key: found.key, env }), { agent: chosen.displayName, err, input });
  // A newer hyai (update.js): said to a person at a terminal, never to a script or a pipe.
  if (err.isTTY && isSession(args)) {
    err.write(await updateNote({ baseUrl: settings.base_url, env, fetchImpl }) || '');
    // Honour an opt-out during the update check without reloading the sign-in.
    if (readFile(env).telemetry === 'off') settings.telemetry = 'off';
  }
  const verify = offBoard && (chosen.id === 'deepseek' || chosen.id === 'conductor');
  // A router that did not answer, or a service account: --private asks the Board itself.
  const unsaid = offBoard && !Array.isArray(me?.keys);
  const boardOn = Boolean(found) && (verify ? me?.keys?.[0]?.board !== 'off' : (unsaid || boardLevel(me) !== 'off') && isSession(args));
  const board = !boardOn ? null : offBoard
    ? (launch) => keepOffBoard(launch, { verify, err, agent: chosen.id, baseUrl: settings.base_url, key: found.key, fetchImpl })
    : (launch, telemetry, ownLogin = false) => onBoard(launch, { agent: chosen.id, baseUrl: settings.base_url, key: found.key, telemetry, err, fetchImpl, gitImpl, cwd, ownLogin, input });
  // The team gateway belongs to the sign-in that supplied /api/me.
  const mcp = found ? mcpFrom(me, settings.base_url) : null;
  if (typeof chosen.prepareCompositeLaunch === 'function') return launchComposite(chosen, signIn, args, { env, err, spawnImpl, fetchImpl, desktopImpl, input, appRunImpl, me, mcp, payAsYouGo, seatNeeded, agent: name, seatLookupSleep, program, seatRelayImpl, routerNamed });
  const seatCapable = typeof chosen.prepareSeatLaunch === 'function';
  // An agent with a login of its own on a team router: read the route before the start.
  const access = seatCapable && kind === OWN ? accessFrom(me) : null;
  const signedIn = seatCapable && typeof chosen.hasOwnLogin === 'function' ? chosen.hasOwnLogin({ env }) : null;
  const forceRouter = typeof chosen.wantsRouterMode === 'function' && chosen.wantsRouterMode(args);
  const choice = forceRouter ? { mode: 'router', note: null } : chooseLaunch({ agent: chosen.id, seatCapable, kind, access, signedIn });
  if (choice.note) err.write(`hyai code: ${choice.note}\n`);
  // Seat: the agent on the user's own vendor login, with the router in
  // between. No model plan: the team's route order decides per request.
  if (choice.mode === 'seat') return launchSeat(chosen, signIn, args, { env, err, spawnImpl, fetchImpl, board, cwd, readManaged, mcp, me, readAt });

  // Blast seats under this key (blast.js): the launch is the coding session, in every agent. The
  // seats' models are usable in it, and it starts on one unless the person chose a model.
  const blast = await withBlastSession(telemetryFor({ settings: signIn.settings, env, baseUrl: signIn.settings.base_url }), { ...signIn, fetchImpl, payAsYouGo, agent: name, sleep: seatLookupSleep, env, looked: (picked && picked.looked) || (first && first.looked) || null, lookup, routerNamed, say: (line) => err.write(`hyai code: ${line}\n`) });
  const { me: blastMe, note: lookupNote } = blast;
  // An agent that cannot carry the seat (agy: no session header in its requests) runs pay as you go.
  const { telemetry, seats } = withoutSeatFor(chosen, blast, signIn.settings, name);
  // Under blast every start says what runs and where to change it: here the seats of the active
  // sign-in at HostYourAI, while nothing is chosen (blast use and seat-first.js said theirs).
  if (blastStart && !picked && !(first && first.line) && !use?.quiet && telemetry.session) sayStart(`On your ${seatName(seats, blastMe)} at HostYourAI · ${CHANGE}`);
  // What the router says about the seat now, said with the start; one busy line a minute for the
  // whole launch, from the start and from a relay alike (busy.js).
  const now = seatNow(blastMe, telemetry, env);
  const busy = busyFrom(err);
  // And what the router says of the seat (seat-signals.js): another machine, a seat that ended.
  const signals = signalsFrom(err, signIn.settings.base_url);
  const listed = await planSession({ env, fetchImpl, seats, signIn });
  // Under blast a session without a seat is pay as you go: only on purpose (after the model list,
  // so a key the router does not take hears why from it).
  if (seatNeeded && !telemetry.session) throw offSeat();
  if (program === 'blast' && !payAsYouGo) stopWithoutSeat(blast, signIn.settings, name);
  const adapter = chosen;

  const bin = desktop?.bin || adapter.findBinary(env);
  if (!bin) throw new UserError(adapter.installHint, 127);

  const started = telemetry.session ? startOnSeat(listed, seats, listed.settings) : { plan: listed, note: null };
  if (started.stop) throw new UserError(`${started.stop} ${started.retry ? goOnPayAsYouGo(name) : onPurpose(name)}`);
  const seatNote = started.note;
  // On a seat the agent lists the seat's models only; on the shared router, everything (blast.js, listOnSeat).
  const { plan: offered, only: seatOnly } = telemetry.session ? listOnSeat(started.plan, seats) : { plan: started.plan, only: false };
  const plan = adapter.choosePlan ? adapter.choosePlan(offered, accessFrom(me)) : offered;

  // Both lanes (lane-relay.js, 16 Dec 2026): Claude Code on the person's own Claude login with the
  // seat next to it, and the seat's fast lane when the Claude limit is reached. Only on the
  // person's opt-in, BLAST_OWN_LOGIN=1 (18 Dec 2026): a login on the machine alone is no reason.
  const ownLogin = typeof adapter.hasOwnLogin === 'function' ? adapter.hasOwnLogin({ env }) : null;
  if (ownLane({ agent: adapter.id, kind: routerKind(plan.settings.base_url), session: telemetry.session, payAsYouGo, signedIn: ownLogin, env })) {
    return launchLanes(adapter, { bin, plan, seats, telemetry, args, env, err, spawnImpl, fetchImpl, cwd, laneRelayImpl, styled, now, busy, signals, inference: await blast.route() });
  }
  // On a seat every request runs on the seat's model (18 Dec 2026). A model the agent is told to
  // use outside it (--model, -c model=, a subagent model), or an argument that sends the agent to
  // another provider, would never reach the seat: the launch stops, also with the stored opt-in.
  const hint = onPurpose(name || adapter.id);
  if (telemetry.session) {
    const off = namedOffSeat(adapter.id, args, env, { seats });
    if (off.length > 0) {
      throw new UserError(`${off.join(', ')} ${off.length === 1 ? 'is' : 'are'} not on your Blast seat (${seatModelIds(seats).join(', ')}), so nothing started: on a seat every request runs on the seat's model. On the seat: leave the model out. ${hint}`);
    }
    const away = providerEscapes(adapter.id, args);
    if (away.length > 0) {
      throw new UserError(`${away.join(', ')} ${away.length === 1 ? 'sends' : 'send'} ${adapter.displayName} to another provider, not your Blast seat, so nothing started: on a seat every request goes to the seat. On the seat: leave ${away.length === 1 ? 'it' : 'them'} out. ${hint}`);
    }
  }

  const voice = adapter.id === 'claude'
    ? await claudeVoice({ adapter, baseUrl: plan.settings.base_url, key: plan.key, env, telemetry, fetchImpl, bridgeImpl })
    : adapter.id === 'codex' ? await codexVoice({ baseUrl: plan.settings.base_url, key: plan.key, env, relayImpl }) : null;
  // The seat relay (seat-relay.js) on a seat: the agent's address and key are the relay's, which
  // holds the router key and the seat's headers and sends only the seat's models. An agent with a
  // relay of its own (Hermes) gets the seat relay as that relay.
  const seatModels = seatModelIds(seats);
  const ownRelay = typeof adapter.startSession === 'function';
  // Where the seat's model requests go: the Blast router, or null for the platform (blast-router.js).
  // Asked here, after every stop above: a launch that does not start asks the router nothing.
  const inference = await blast.route();
  const seatOpts = { headers: correlationMap(telemetry), seatModels, hint, onBusy: busy, onSeat: signals.onSeat, inference };
  const seatRelay = telemetry.session && !ownRelay
    ? await seatRelayImpl({ baseUrl: plan.settings.base_url, key: plan.key, ...seatOpts, tokens: voice && voice.voice && voice.voice.token ? [voice.voice.token] : [] })
    : null;
  const via = seatRelay ? { baseUrl: seatRelay.base, key: seatRelay.token, telemetry: throughRelay(telemetry, seatRelay) } : { baseUrl: plan.settings.base_url, key: plan.key, telemetry };
  // Claude Code is told its session id, so the line at the end names this session and no other.
  const session = launchSession(adapter.id, args);
  let relay = null;
  let cleanup;
  try {
    const config = adapter.buildConfig({
      baseUrl: via.baseUrl,
      models: plan.models,
      autopilot: plan.autopilot,
      kind: routerKind(plan.settings.base_url),
      model: plan.main.id,
      smallModel: plan.small.id,
      telemetry: via.telemetry,
      mcp: adapter.mcpGateway ? mcp : null,
    });
    // An agent whose model requests come from another process (Hermes's gateway) gets a relay to
    // the router, open from here until the agent exits or the launch fails.
    relay = ownRelay ? await adapter.startSession({ bin, config, key: plan.key, args: session.args, env, telemetry, mode: 'router', ...(telemetry.session ? { onBusy: busy, onSeat: signals.onSeat, relayImpl: (o) => seatRelayImpl({ ...o, ...seatOpts, headers: { ...o.headers, ...seatOpts.headers } }) } : {}) }) : null;
    const subagentModels = settings.subagent_models === 'on' && kind === OWN && !plan.router;
    let launch = await withBudgets({ agent: adapter.id, cacheDir: cacheDir(env), me, readAt, err, models: plan.models,
      main: adapter.modelArg?.(args) || plan.main.id, baseUrl: settings.base_url, key: plan.key, fetchImpl, session: session.id },
      (opts) => adapter.prepareLaunch({ ...opts, bin, config, fetchImpl, routerUrl: plan.settings.base_url, key: via.key, args: session.args, env, telemetry: via.telemetry,
        voice: voice && voice.voice, relay, mcp: adapter.mcpGateway ? mcp : null, toolBudget: toolBudgetOn(plan.settings, Boolean(telemetry.session)),
        strict: Boolean(telemetry.session), subagentModels, models: plan.models, ...(cwd ? { cwd } : {}) }));
    // On a seat the router key is the relay's alone: a variable of the shell that holds it
    // (HYAI_API_KEY, OPENAI_API_KEY, a header line) reaches the agent with the relay's token in its
    // place, so no config can send it elsewhere. Hermes too, behind its own relay (second read).
    if (telemetry.session) launch.env = withoutKey(launch.env, plan.key, seatRelay ? via.key : (relay && relay.token) || '');
    if (voice && voice.note) launch.notes.push(voice.note);
    if (mcp) launch.notes.push(adapter.mcpGateway ? mcpLine(mcp) : mcpNote(adapter.displayName, mcp.url));
    cleanup = launch.cleanup;
    delete launch.cleanup;
    if (board && offBoard) launch = await board(launch);
    const source = routerKind(plan.settings.base_url) === OWN ? `your router at ${plan.settings.base_url}` : 'the HostYourAI router';
    if (styled) {
      const count = `${plan.models.length} usable ${plan.models.length === 1 ? 'model' : 'models'}`;
      err.write(sessionBlock([
        ['agent', adapter.displayName],
        plan.router ? ['route', plan.router.name, 'the router picks the model per request'] : ['model', plan.main.id, plan.main.reason],
        ['router', routerKind(plan.settings.base_url) === OWN ? plan.settings.base_url : 'HostYourAI', plan.router ? '' : count],
      ], err.columns));
    } else if (plan.router) err.write(`hyai code: ${adapter.displayName} on router ${plan.router.name} (${source}); the router picks the model per request.\n`);
    else err.write(`hyai code: ${adapter.displayName} on model ${plan.main.id} (${plan.main.reason}); ${plan.models.length} usable ${plan.models.length === 1 ? 'model' : 'models'} from ${source}.\n`);
    for (const note of launch.notes) err.write(`hyai code: ${note}\n`);
    if (seatRelay && adapter.id === 'claude' && ownLogin === true) err.write('hyai code: your own Claude login stays out of a seat session; BLAST_OWN_LOGIN=1 adds it.\n');
    if (telemetry.session) for (const note of [...seatNotes(seats, seatOnly ? { everything: everyModel(adapter.id) } : {}), ...(seatNote ? [seatNote] : [])]) err.write(`hyai code: ${note}\n`);
    if (payAsYouGo && routerKind(plan.settings.base_url) === HOSTYOURAI) err.write(`hyai code: ${PAY_AS_YOU_GO_NOTE}\n`);
    if (lookupNote) err.write(`hyai code: ${lookupNote}\n`);
    sayNow(now, err, busy, signals);
    if (adapter.id === 'claude') managedNote(readManaged, [...plan.models.map((m) => m.id), ...(plan.autopilot ? [plan.autopilot.id] : [])], err);
    const slow = slowModelNote(plan.models, plan.main.id);
    if (slow) err.write(`hyai code: ${slow}\n`);
    if (board && !offBoard) launch = await board(launch, telemetry);
    return await runSession(spawnImpl, launch, { agent: adapter.id, adapter, args, env, err, cwd, sessionId: session.id, signals: telemetry.session ? signals : null });
  } finally {
    // A file that cannot be removed never keeps the relay open or the seat taken.
    // `err`: a step that changed something of the person's says so (Codex, ownModelKeeper).
    try { cleanup?.(err); } catch { /* the next launch makes its own */ }
    try { voice?.close?.(); } catch { /* as above */ }
    if (relay) await relay.close();
    if (seatRelay) await seatRelay.close();
    // The session's seat goes back when the agent is gone, however it went.
    await endSession(plan.settings.base_url, plan.key, telemetry.session, { machine: telemetry.machine, ...(fetchImpl ? { fetchImpl } : {}) });
  }
}

/**
 * A session on the person's own endpoint (endpoint.js): the agent pointed at it with its model
 * list (the standard GET /models), its own key or none on this machine. Nothing of HostYourAI's:
 * no sign-in, no seat, no telemetry, no update check, and the HostYourAI key is not read at all,
 * so it cannot be sent there. The agent starts from the shell without anything of a router
 * (endpointEnv: also a launch inside a router launch), and the endpoint's key goes in a variable
 * of its own, never in HYAI_API_KEY. T3 Code, agy and Conductor are hosts of their own, and
 * DeepSeek Harness takes only the router's route: none of them is pointed at an endpoint.
 */
async function launchEndpoint(endpoint, adapter, args, { env, err, spawnImpl, fetchImpl, cwd, styled = false }) {
  if (typeof adapter.prepareCompositeLaunch === 'function' || ['agy', 'chatgpt', 'claude-desktop', 'deepseek', 'conductor'].includes(adapter.id)) {
    throw new UserError(`${adapter.displayName} does not run on your own endpoint. On it: claude, codex, opencode, pi, omp or hermes. Back to HostYourAI: hyai login`);
  }
  const bin = adapter.findBinary(env);
  if (!bin) throw new UserError(adapter.installHint, 127);
  // A stored key is checked like a typed one: a header value is the key after "Bearer", one of ours never goes.
  const stored = endpointKeyFrom(endpointKey(endpoint, env));
  if (!stored && !isLoopback(endpoint)) throw new UserError(`No key for your endpoint at ${endpoint}. Give it once: hyai login --endpoint ${endpoint}`);
  const ids = await endpointModels(endpoint, stored, fetchImpl ? { fetchImpl } : {});
  const settings = loadSettings(env);
  const main = ids.includes(settings.model) ? settings.model : ids[0];
  const rows = ids.map((id) => ({ id, name: id, available: true, supports_tools: true }));
  const key = stored || NO_KEY;
  const childEnv = endpointEnv(env);
  const telemetry = telemetryConfig({ settings: { telemetry: 'off' }, env: {}, baseUrl: endpoint, launchId: newLaunchId() });
  const config = { ...adapter.buildConfig({ baseUrl: endpoint, models: rows, autopilot: null, kind: ENDPOINT, model: main, smallModel: main, telemetry, keyEnv: ENDPOINT_KEY_ENV }), providerName: 'Your endpoint' };
  const session = launchSession(adapter.id, args);
  const relay = typeof adapter.startSession === 'function' ? await adapter.startSession({ bin, config, key, args: session.args, env: childEnv, telemetry, mode: 'router' }) : null;
  try {
    // Hermes's model requests go through the relay, as on the router.
    const launch = adapter.prepareLaunch({ bin, config, key, args: session.args, env: childEnv, cacheDir: cacheDir(env), telemetry, relay, keyEnv: ENDPOINT_KEY_ENV, toolBudget: toolBudgetOn(settings, false), ...(cwd ? { cwd } : {}) });
    if (styled) {
      err.write(sessionBlock([['agent', adapter.displayName], ['model', main], ['endpoint', endpoint, 'yours: no seat, no telemetry']], err.columns));
    } else {
      err.write(`hyai code: ${adapter.displayName} on model ${main} from your endpoint at ${endpoint}: no seat and no telemetry, nothing goes to HostYourAI.\n`);
    }
    // What the agent speaks has to be served there too: an endpoint that is OpenAI chat only
    // cannot carry Claude Code or Codex.
    if (adapter.id === 'claude') launch.notes.push('Claude Code speaks the Anthropic Messages API: your endpoint needs /v1/messages as well (Ollama has it).');
    if (adapter.id === 'codex') launch.notes.push('Codex speaks the Responses API: your endpoint needs /v1/responses as well (Ollama has it).');
    for (const note of launch.notes) err.write(`hyai code: ${note}\n`);
    return await runSession(spawnImpl, launch, { agent: adapter.id, adapter, args, env: childEnv, err, cwd, sessionId: session.id });
  } finally {
    if (relay) await relay.close();
  }
}

/**
 * The both-lanes launch (lane-relay.js): the relay on 127.0.0.1 between Claude Code and the two
 * places it talks to, open until Claude Code exits. The seat goes back at the end, as always.
 */
async function launchLanes(adapter, { bin, plan, seats, telemetry, args, env, err, spawnImpl, fetchImpl, cwd, laneRelayImpl, styled = false, now = null, busy = busyFrom(err), signals = signalsFrom(err, plan.settings.base_url), inference = null }) {
  const config = adapter.buildConfig({ baseUrl: plan.settings.base_url, models: plan.models, autopilot: plan.autopilot, kind: HOSTYOURAI, model: plan.main.id, smallModel: plan.small.id });
  const rows = config.picker;
  const picker = rows.map((o) => ({ ...o, description: String(o.description || '').replace('HostYourAI router', 'your Blast seat') }));
  // At the Claude limit the session goes on on the seat's own model: the one the subscription
  // covers, not a team model or a pay-as-you-go start model that is also listed.
  const fallback = picker.map((o) => o.model).find((m) => seatModelIds(seats).some((id) => id.toLowerCase() === String(m).toLowerCase())) || plan.main.id;
  const stateFile = path.join(cacheDir(env), 'claude', `lane-${process.pid}.json`);
  const relay = await laneRelayImpl({
    seatBase: adapter.anthropicBase(plan.settings.base_url),
    key: plan.key,
    seatModels: picker.map((o) => o.model),
    fallback,
    headers: correlationMap(telemetry),
    token: crypto.randomBytes(18).toString('base64url'),
    stateFile,
    onBusy: busy,
    onSeat: signals.onSeat,
    inference,
  });
  const session = launchSession(adapter.id, args);
  try {
    // One window for every row Claude Code does not know: the smallest, so none overflows.
    const windows = picker.map((o) => (config.contexts instanceof Map ? config.contexts.get(o.model) : null)).filter((n) => Number(n) > 0);
    const context = windows.length > 0 ? Math.min(...windows) : null;
    const launch = adapter.prepareLaneLaunch({ bin, relay, picker, seatModel: fallback, context, args: session.args, env, cacheDir: cacheDir(env), cwd, toolBudget: toolBudgetOn(plan.settings, true) });
    // The router key is the lane relay's alone, under any name in the shell (second read of 18 Dec 2026).
    launch.env = withoutKey(launch.env, plan.key, '');
    if (styled) {
      err.write(sessionBlock([
        ['agent', adapter.displayName, 'on your own Claude account, with your Blast seat next to it'],
        ['seat', fallback, `in /model${picker.length === 1 ? '' : ` with ${picker.length - 1} more`}; it takes over at your Claude limit`],
      ], err.columns));
    } else err.write(`hyai code: ${adapter.displayName} on your own Claude account, with your Blast seat next to it: /model lists your Claude models and ${picker.length === 1 ? 'your seat\'s model' : `${picker.length} of your seat's`}. When your Claude limit is reached, it goes on on your seat's fast lane (${fallback}) until the limit resets.\n`);
    err.write('hyai code: your own Claude login is on (BLAST_OWN_LOGIN=1); without it, only the seat.\n');
    for (const note of launch.notes) err.write(`hyai code: ${note}\n`);
    for (const note of seatNotes(seats)) err.write(`hyai code: ${note}\n`);
    sayNow(now, err, busy, signals);
    return await runSession(spawnImpl, launch, { agent: adapter.id, adapter, args, env, err, cwd, sessionId: session.id, signals });
  } finally {
    await relay.close();
    try { fs.unlinkSync(stateFile); } catch { /* already gone */ }
    await endSession(plan.settings.base_url, plan.key, telemetry.session, { machine: telemetry.machine, ...(fetchImpl ? { fetchImpl } : {}) });
  }
}

/**
 * The launch's telemetry for an agent behind the seat relay: telemetry to the router goes through
 * the relay too (it has the key, the agent has the relay's token). A collector of the person's
 * own gets no key and stays as it was.
 */
function throughRelay(telemetry, relay) {
  if (!telemetry || !telemetry.on || telemetry.sendsKey === false) return telemetry;
  return { ...telemetry, endpoint: telemetryEndpoint(relay.base) };
}

/**
 * An agent's environment with the router key replaced by `instead` wherever it is: a variable that
 * is the key, or one that holds it inside (a header line, a JSON value).
 */
function withoutKey(env, key, instead) {
  if (typeof key !== 'string' || key === '') return env;
  return Object.fromEntries(Object.entries(env || {}).map(([name, value]) => [name, typeof value === 'string' && value.includes(key) ? value.split(key).join(instead) : value]));
}

/** The command that starts this agent on the shared router, with every model on its list. */
function everyModel(agent) {
  return `hyai run ${agent} ${PAY_AS_YOU_GO}`;
}

const PAY_AS_YOU_GO_NOTE = 'pay as you go: nothing in this session runs on a Blast seat; every model is paid per token from your credits.';

/**
 * The launch's telemetry, with the name of its coding session when the key's account has a Blast
 * seat (blast.js). One read of the router, asked again once when it does not answer; no seat or a
 * team router leaves the launch exactly as it was. A lookup that fails (a 5xx, no network, no
 * answer in time) stops the launch: a seat holder would otherwise run pay as you go without
 * asking for it. Without a confirmed answer --pay-as-you-go is the one way on; the stored opt-in
 * (pay_as_you_go_fallback) is not, since 18 Dec 2026: it was given for "no seat", not for "no answer".
 */
async function withBlastSession(telemetry, { settings, key, fetchImpl, payAsYouGo = false, agent = null, sleep, env = process.env, looked = null, lookup = null, say = () => {}, routerNamed = undefined }) {
  // Without a seat session nothing goes through the Blast router, and it is not asked.
  const route = async () => null;
  // --pay-as-you-go: a launch on the shared router. The seats are not asked for and no session is named.
  if (payAsYouGo) return { telemetry, seats: [], me: null, note: null, payAsYouGo: true, route };
  // This install's id (machine.js) is made before the lookup and named on it, so the router picks
  // the seat this machine already holds (review of 17 Dec 2026). Only at HostYourAI.
  const machine = routerKind(settings.base_url) === HOSTYOURAI ? machineId(env) : null;
  // Asked once per launch: blast use or seat-first.js may have asked already, for this same sign-in.
  const got = looked || await (lookup && machine ? lookup(settings.base_url, key) : lookupSeats(settings.base_url, key, { ...(fetchImpl ? { fetchImpl } : {}), ...(sleep ? { sleep } : {}), machine }));
  // The seat runs on another machine, or it ended: a stop, also with the pay as you go opt-in.
  if (got.stop) {
    throw new UserError(got.stop.kind === SEAT_ONE_MACHINE
      ? oneMachineLine(blastPage(settings.base_url), { started: false })
      : routerLine(got.stop.message, 'Your Blast seat has ended, so nothing started. Renew it in the HostYourAI app under Blast.'));
  }
  if (!got.ok) {
    throw new UserError(`Could not look up your Blast seat at HostYourAI (${got.reason}). Nothing started, so nothing ran pay as you go by accident. ${goOnPayAsYouGo(agent)}`);
  }
  const { seats, me } = got;
  const absent = got.absent === true;
  const session = sessionFor({ baseUrl: settings.base_url, launchId: telemetry.launchId, seats });
  // A seat's model is only ever offered together with the session that puts the request on the seat.
  // This install's id goes next to the session's name (machine.js): one seat, one sign-in.
  if (!session) return { telemetry, seats: [], me, note: null, absent, route };
  // Where the seat's model requests go (blast-router.js): through the Blast router when the
  // platform names one and it answers a test request right, else to the platform as before.
  // One decision for every agent: each relay a launch starts is handed what `route()` answers.
  // It is asked by the launch itself, once it knows the agent starts: a launch that stops (an
  // agent that cannot carry the seat, a model that is not on it) sends the router nothing.
  let chosen = null;
  const onSeat = () => {
    chosen = chosen || chooseInference({ baseUrl: settings.base_url, key, me, seats, ...(fetchImpl ? { fetchImpl } : {}), say, override: routerNamed });
    return chosen;
  };
  return { telemetry: { ...telemetry, session, machine: machine || machineId(env) }, seats, me, note: null, absent, route: onSeat };
}

/**
 * What the router says about the seat right now, for the start of a session: a line when the
 * plan runs another model than last time (model-switch.js), and whether the seat waits in line
 * (busy.js). Only for a launch on a seat. Nothing is remembered until sayNow says it.
 */
function seatNow(me, telemetry, env = process.env) {
  if (!telemetry.session || !me || typeof me !== 'object') return null;
  return { ...modelSwitchFor(me, env), inLine: me.in_line === true, oneMachine: me.notice === 'one_machine' };
}

/**
 * Says what seatNow found, with the start: the switch line (then remembered), the busy line
 * through the launch's one notice, and the one-machine line through the launch's signals.
 */
function sayNow(now, err, busy, signals = null) {
  if (!now) return;
  if (now.line) err.write(`hyai code: ${now.line}\n`);
  now.remember();
  if (now.inLine) busy();
  if (now.oneMachine && signals) signals.onSeat({ kind: 'notice' });
}

/** The seat signals of a launch (seat-signals.js), said on the terminal with the session's prefix. */
function signalsFrom(err, baseUrl) {
  return seatSignals((line) => err.write(`hyai code: ${line}\n`), { appUrl: blastPage(baseUrl) });
}

/** The words for "continue the last session" in this agent, before what else was typed; -c where the agent has no own words. */
function continueIn(adapter, flag, args) {
  if (!flag) return args;
  return [...(Array.isArray(adapter.CONTINUE_ARGS) ? adapter.CONTINUE_ARGS : [flag]), ...args];
}

/** The busy line from a relay, said on the terminal at most once a minute (busy.js). */
function busyFrom(err) {
  return busyNotice((line) => err.write(`hyai code: ${line}\n`));
}

/**
 * Under blast on HostYourAI, a launch without a seat (review of 17 Dec 2026): it would be paid
 * per token, so it starts only on purpose (--pay-as-you-go, or the stored opt-in). An account
 * with no credit gets the server's own line (get_seat) instead, where the session would fail on
 * its first request. A team router has no seats and no credits of ours: it starts as under hyai.
 */
function stopWithoutSeat({ seats, me, absent = false, payAsYouGo = false }, settings, agent) {
  // The stored opt-in covers "no seat", never "no answer" (second read of 18 Dec 2026): a lookup
  // that says Blast is not there (404, 405) is no seat answer, so it stops like a failed one.
  if (payAsYouGo || seats.length > 0 || routerKind(settings.base_url) !== HOSTYOURAI || (fallbackOn(settings) && !absent)) return;
  const line = getSeatLine(me);
  if (line) throw new UserError(line);
  const why = absent ? 'Blast does not answer for this key here' : 'This key has no Blast seat';
  throw new UserError(`${why}, so nothing started: a session would be pay as you go from your credits. ${onPurpose(agent)}`);
}

/** The stop of a --seat-only start that has no seat to run on (seat-first.js). */
function offSeat() {
  return new UserError(`This start is for a Blast seat only (${SEAT_ONLY}), and this sign-in has none, so nothing started. Your sign-in and seats: blast whoami`);
}

/** The end of a line that stops a launch which would be paid per token: how to start it so on purpose. */
function onPurpose(agent) {
  return `Pay as you go on purpose: ${payAsYouGoCommand(agent)}`;
}

/**
 * The seat of a launch whose agent cannot carry it (agy: hyai cannot add the session's header to
 * its requests): nothing starts, also with the stored opt-in (second read of 18 Dec 2026: the
 * opt-in is for no seat, and this person has one). --pay-as-you-go never gets here: it reads no seat.
 */
function withoutSeatFor(adapter, blast, settings, agent) {
  if (!blast.telemetry.session || adapter.carriesSeat !== false) return blast;
  throw new UserError(`${adapter.displayName} (${adapter.id}) cannot carry your Blast seat yet, so nothing started: it would run pay as you go. ${onPurpose(agent || adapter.id)}`);
}

/** How to go on without the seat, on purpose: the end of every line that stops a launch for it. */
function goOnPayAsYouGo(agent) {
  return `Try again in a moment, or start pay as you go on purpose: ${payAsYouGoCommand(agent)}`;
}

/** A seat belongs to the sign-in it was read with. */
export function sameSignIn(plan, key, settings) {
  return plan.key === key && plan.settings.base_url === settings.base_url;
}

function sameSignInOrStop(plan, key, settings) {
  if (!sameSignIn(plan, key, settings)) throw new UserError('The sign-in on this computer changed while this session was starting. Start it again.');
}

/**
 * Claude Code's managed settings (a company's MDM or admin console) win over what hyai passes.
 * When they keep the router's models out of /model, say so once before the session starts;
 * hyai doctor has the lines to add. Reading them is never a reason not to start.
 */
function managedNote(readManaged, ids, err) {
  try {
    const note = launchNote(readManaged(), [...new Set(ids)].filter((id) => id && !/^claude/i.test(id)));
    if (note) err.write(`hyai code: ${note}\n`);
  } catch { /* unreadable: hyai doctor reports that */ }
}

/**
 * Runs the agent and, when it leaves a session behind, says how to come back to it through
 * hyai (resume-hint.js): the command the agent prints itself starts without the router.
 */
async function runSession(spawnImpl, launch, { board, telemetry, ownLogin, agent, adapter = null, args, env, err, cwd, sessionId = null, signals = null }) {
  try {
    if (board) launch = await board(launch, telemetry, ownLogin);
  } catch (error) {
    launch.cleanup?.();
    throw error;
  }
  // The seat can stop the session (seat-signals.js): the agent is stopped, its line comes last.
  const status = await runChild(spawnImpl, launch, signals ? signals.bind : null);
  let hint = null;
  try {
    hint = resumeHint({ agent, adapter, args, env, cwd: cwd || process.cwd(), sessionId });
  } catch { /* a hint is never a reason to fail a session that already ended */ }
  if (hint) err.write(`hyai code: ${hint}\n`);
  const stopped = signals ? signals.stopLine() : null;
  if (stopped) {
    err.write(`hyai code: ${stopped}\n`);
    return 1;
  }
  return status;
}

/**
 * Seat mode: the user's own Anthropic login does the talking; the router key
 * only names them (x-hyai-key) so the team's route order can decide per kind
 * of work what stays on the seat and what runs on the router's own models.
 * Needs no model list, so a key whose router serves no rows works here too.
 */
/** The telemetry for one launch, the same for both launch paths. */
function telemetryFor({ settings, env, baseUrl }) {
  return telemetryConfig({ settings, env, baseUrl, launchId: newLaunchId() });
}

/** Seat mode, once chooseLaunch picked it: only on a team router, only for an agent with a login. */
async function launchSeat(adapter, { key, settings }, args, { env, err, spawnImpl, fetchImpl, board = null, cwd, readManaged = readManagedFile, mcp = null, me, readAt }) {
  const bin = adapter.findBinary(env);
  if (!bin) throw new UserError(adapter.installHint, 127);
  const telemetry = telemetryFor({ settings, env, baseUrl: settings.base_url });
  // The team's rows go into /model next to the agent's own models (13 Nov 2026): the router
  // serves a team row on the team's models and the agent's own models on the own login.
  // No answer from the router: the agent's own list only, the session still starts.
  const team = await seatTeamModels(settings.base_url, key, fetchImpl);
  const { launchToken = null, note = null } = adapter.id === 'claude' ? await seatLaunchToken(settings.base_url, key, telemetry, fetchImpl) : {};
  const session = launchSession(adapter.id, args);
  const relay = typeof adapter.startSession === 'function'
    ? await adapter.startSession({ bin, baseUrl: settings.base_url, key, args: session.args, env, telemetry, mode: 'seat' })
    : null;
  try {
    const launch = await withBudgets({ agent: adapter.id, cacheDir: cacheDir(env), me, readAt, err, models: team,
      main: adapter.modelArg?.(args), baseUrl: settings.base_url, key, fetchImpl, session: session.id,
      ownModel: adapter.isClaudeModel || adapter.isOpenAiModel },
      (opts) => adapter.prepareSeatLaunch({ ...opts, bin, baseUrl: settings.base_url, key, launchToken,
        args: session.args, env, cwd, telemetry, models: team, mcp: adapter.mcpGateway ? mcp : null, relay }));
    if (note) launch.notes.push(note);
    if (mcp) launch.notes.push(adapter.mcpGateway ? mcpLine(mcp) : mcpNote(adapter.displayName, mcp.url));
    if (adapter.id === 'codex') err.write(`hyai code: ${adapter.displayName} on your own ChatGPT account (sign-in or API key), through the router at ${settings.base_url}; your key only names you. Not signed in to Codex yet? Run: codex login\n`);
    else if (adapter.id === 'agy') err.write(`hyai code: ${adapter.displayName} on your own Google account, through the router at ${settings.base_url}; your key only names you.\n`);
    else err.write(`hyai code: ${adapter.displayName} on your own Claude account (subscription or API key), through the router at ${settings.base_url}; your key only names you.\n`);
    for (const n of launch.notes) err.write(`hyai code: ${n}\n`);
    if (adapter.id === 'claude') managedNote(readManaged, team.map((m) => m.id), err);
    return await runSession(spawnImpl, launch, { board, telemetry, ownLogin: true, agent: adapter.id, args, env, err, cwd, sessionId: session.id });
  } finally {
    if (relay) await relay.close();
  }
}

/**
 * The launch token for Claude Code on the own login (see claude.prepareSeatLaunch): the router
 * key itself would also reach Anthropic on Claude Code's startup call. Without one the session
 * still starts on the key, and says why once.
 */
export async function seatLaunchToken(baseUrl, key, telemetry, fetchImpl) {
  const got = await fetchLaunchToken(baseUrl, key, { launch: telemetry && telemetry.launchId, org: telemetry && telemetry.organization, ...(fetchImpl ? { fetchImpl } : {}) });
  if (got && got.token) return { launchToken: got.token, note: null };
  const why = got && got.missing ? 'this router is older than 14 Nov 2026 and has no launch tokens' : 'the router did not hand out a launch token';
  return { launchToken: null, note: `${why}, so your router key also goes along on Claude Code's own startup call to Anthropic. Updating the router keeps it off.` };
}

/**
 * Voice for Claude Code on the team's models (14 Nov 2026): when the user switched /voice on
 * (or HYAI_VOICE=1), and the router transcribes voice (its launch answer names the path), hyai
 * starts the voice bridge (voice-bridge.js) and the session runs on the launch token. Any reason
 * it cannot is said once and the session starts as before, on the router key.
 * Returns { voice, note, close } or null when voice is not wanted.
 */
export async function claudeVoice({ adapter, baseUrl, key, env, telemetry, fetchImpl, bridgeImpl = startVoiceBridge }) {
  const wanted = env.HYAI_VOICE === '1' || (env.HYAI_VOICE !== '0' && adapter.voiceEnabled({ env }));
  if (!wanted) return null;
  if (env.HTTPS_PROXY || env.https_proxy) {
    return { voice: null, note: adapter.voiceOffNote('this shell sends HTTPS through a proxy of its own (HTTPS_PROXY), and hyai does not put its voice bridge in front of it') };
  }
  const got = await fetchLaunchToken(baseUrl, key, { launch: telemetry && telemetry.launchId, org: telemetry && telemetry.organization, ...(fetchImpl ? { fetchImpl } : {}) });
  if (!got || !got.token || !got.voice) {
    return { voice: null, note: adapter.voiceOffNote('this router does not transcribe voice yet; updating the router turns it on') };
  }
  const routerUrl = new URL(baseUrl);
  const voiceUrl = new URL(got.voice, routerUrl.origin).toString();
  try {
    const certs = makeCertificates();
    const caFile = writeCaFile(path.join(cacheDir(env), 'claude'), certs.caPem, env);
    const bridge = await bridgeImpl({ voiceUrl, token: got.token, certs });
    const close = () => {
      bridge.close();
      try {
        fs.unlinkSync(caFile);
      } catch { /* already gone */ }
    };
    return { voice: { proxyUrl: bridge.proxyUrl, caFile, token: got.token, routerHost: routerUrl.hostname }, note: adapter.VOICE_ON_NOTE, close };
  } catch {
    return { voice: null, note: adapter.voiceOffNote('the voice bridge on this machine did not start') };
  }
}

/**
 * Voice for Codex on the team's models: the relay (codex-voice-relay.js) carries
 * Codex's WebRTC voice call to the router, which transcribes it on the team's EU speech model.
 * It only listens on 127.0.0.1 and costs nothing until /voice is used, so it runs for every
 * router launch unless HYAI_VOICE=0. Returns { voice, note, close } or null.
 */
export async function codexVoice({ baseUrl, key, env, relayImpl = startCodexVoiceRelay }) {
  if (env.HYAI_VOICE === '0') return null;
  try {
    const relay = await relayImpl({ baseUrl, key });
    return { voice: { base: relay.base }, note: null, close: relay.close };
  } catch {
    return { voice: null, note: 'voice (/voice) is left out of this session: the voice relay on this machine did not start.' };
  }
}

/**
 * A host of other agents (T3 Code): every agent underneath is decided on its own, with the same
 * rule as `hyai run claude` and `hyai run codex` (the team's route, the sign-in on this machine),
 * so Claude Code can run on the own login while Codex runs on the team's models. OpenCode only
 * runs on the router's models. The router plan is needed when one of them runs on the router;
 * with every agent on its own login a router without usable rows still starts.
 */
async function launchComposite(adapter, signIn, args, { env, err, spawnImpl, fetchImpl, desktopImpl, input, appRunImpl, me = null, mcp = null, payAsYouGo = false, seatNeeded = false, agent = null, seatLookupSleep, program = 'hyai', seatRelayImpl = startSeatRelay, routerNamed = undefined }) {
  const { key, settings } = signIn;
  const bin = adapter.findBinary(env);
  if (!bin) throw new UserError(adapter.installHint, 127);
  const kind = routerKind(settings.base_url);
  const access = kind === OWN ? accessFrom(me) : null;
  const modes = {};
  // T3 can hold a login of its own for an agent (its ChatGPT connection for Codex).
  const { home } = adapter.t3Home({ env, args, dataDir: dataDir(env) });
  for (const inner of adapter.seatAgents) {
    const signedIn = adapter.innerSignedIn(inner, { env, home });
    const choice = chooseLaunch({ agent: inner, seatCapable: true, kind, access, signedIn });
    modes[inner] = choice.mode;
    if (choice.note) err.write(`hyai code: ${choice.note}\n`);
  }
  const needsPlan = Object.values(modes).includes('router');
  // Blast seats under this key (blast.js): the agents T3 starts are this launch's coding session.
  // The seats' models are usable in it, and it starts on one unless the person chose a model.
  // Read with the key and the router this launch runs on (read at the top), never a later one.
  const blast = await withBlastSession(telemetryFor({ settings, env, baseUrl: settings.base_url }), { settings, key, fetchImpl, payAsYouGo, agent: agent || adapter.id, sleep: seatLookupSleep, env, routerNamed, say: (line) => err.write(`hyai code: ${line}\n`) });
  const { telemetry, seats, me: blastMe, note: lookupNote } = blast;
  if (seatNeeded && !telemetry.session) throw offSeat();
  if (program === 'blast' && !payAsYouGo) stopWithoutSeat(blast, settings, agent || adapter.id);
  // A plain `hyai run t3` on a Mac with the T3 Code app: HostYourAI as a provider in the app's own
  // settings when the user says yes; otherwise the server runs here without a browser tab and the
  // app shows it (adapters/t3.js, openInDesktopApp).
  const app = typeof adapter.findDesktopApp === 'function' ? adapter.findDesktopApp(env) : null;
  const inApp = typeof adapter.opensInApp === 'function' && adapter.opensInApp(args, app);
  const offer = (plan, t) => offerAppProviders(adapter, { app, plan, key, baseUrl: settings.base_url, env, err, telemetry: t, input, runImpl: appRunImpl });
  // On a seat the app gets a provider that starts blast itself (t3-seat.js): it holds no key and
  // runs on nothing but the seat. The providers with the router key in them (offerAppProviders)
  // stay in the app and would be paid per token, so a seat holder gets those only with
  // --pay-as-you-go, never through the stored opt-in (second read of 18 Dec 2026).
  if (inApp && seats.length > 0) {
    const added = await offerSeatProvider({ adapter, app, env, err, input, runImpl: appRunImpl });
    if (added !== null) return added;
  }
  const planWith = (given) => {
    const made = planSession({ env, fetchImpl, seats: given, signIn });
    return needsPlan ? made : made.catch(() => null);
  };
  let plan = await planWith(seats);
  if (plan && seats.length > 0) sameSignInOrStop(plan, key, settings);
  const team = needsPlan ? [] : await seatTeamModels(settings.base_url, key, fetchImpl);
  const onSeat = telemetry.session && plan ? startOnSeat(plan, seats, settings) : { plan, note: null };
  if (onSeat.stop) throw new UserError(`${onSeat.stop} ${onSeat.retry ? goOnPayAsYouGo(agent || adapter.id) : onPurpose(agent || adapter.id)}`);
  // On a seat the agents that name the session list the seat's models only (blast.js, listOnSeat).
  const seatList = telemetry.session && onSeat.plan ? listOnSeat(onSeat.plan, seats) : { plan: onSeat.plan, only: false };
  plan = seatList.plan;
  if (inApp && plan && seats.length === 0) {
    const installed = await offer(plan, telemetry);
    if (installed !== null) return installed;
  }
  // Claude Code on the own login carries a launch token, not the router key (see seatLaunchToken).
  const { launchToken = null, note: tokenNote = null } = modes.claude === 'seat' ? await seatLaunchToken(settings.base_url, key, telemetry, fetchImpl) : {};
  const serverArgs = inApp ? adapter.APP_SERVER_ARGS : args;
  // On a seat the agents T3 starts talk to the seat relay (seat-relay.js), like a plain launch:
  // the T3 server and its agents get the relay's address and token, never the router key.
  const onSeatNow = Boolean(telemetry.session && plan);
  const hint = onPurpose(agent || adapter.id);
  const seatModels = seatModelIds(seats);
  const signals = signalsFrom(err, settings.base_url);
  const busy = busyFrom(err);
  let launch;
  let seatRelay = null;
  try {
    seatRelay = onSeatNow ? await seatRelayImpl({ baseUrl: settings.base_url, key, headers: correlationMap(telemetry), seatModels, hint, onBusy: busy, onSeat: signals.onSeat, inference: await blast.route() }) : null;
    launch = adapter.prepareCompositeLaunch({
      bin, baseUrl: seatRelay ? seatRelay.base : settings.base_url, kind, key: seatRelay ? seatRelay.token : key, args: serverArgs, env, cacheDir: cacheDir(env), dataDir: dataDir(env), telemetry: seatRelay ? throughRelay(telemetry, seatRelay) : telemetry, modes, plan, teamModels: team, launchToken, mcp,
      // Pi inside T3 cannot carry the seat: it runs only without one, with the stored opt-in.
      payPerToken: fallbackOn(settings) && !telemetry.session,
      seatModels,
      hint,
    });
    if (seatRelay) launch.env = withoutKey(launch.env, key, seatRelay.token);
  } catch (e) {
    if (seatRelay) await seatRelay.close();
    throw e;
  }
  if (tokenNote) launch.notes.push(tokenNote);
  // T3 starts Claude Code itself with environment only, which takes no MCP server.
  if (mcp) launch.notes.push(`${mcpLine(mcp)} Codex and OpenCode inside T3 have them. Claude Code inside T3 takes no MCP server for one session: add ${mcp.url} to its own MCP config, with your router key as the Bearer token.`);
  const own = { claude: 'your own Claude account', codex: 'your own ChatGPT account' };
  const ways = adapter.seatAgents.map((a) => `${getAdapter(a).displayName} on ${modes[a] === 'seat' ? own[a] : plan && plan.router ? `router ${plan.router.name}` : `the team's models (${plan.main.id})`}`);
  err.write(`hyai code: ${adapter.displayName} through the router at ${settings.base_url}: ${ways.join(', ')}${plan ? ', OpenCode on the team\'s models' : ''}.\n`);
  for (const note of launch.notes) err.write(`hyai code: ${note}\n`);
  if (telemetry.session) for (const note of [...seatNotes(seats, seatList.only ? { everything: everyModel(adapter.id) } : {}), ...(onSeat.note ? [onSeat.note] : [])]) err.write(`hyai code: ${note}\n`);
  if (payAsYouGo && kind === HOSTYOURAI) err.write(`hyai code: ${PAY_AS_YOU_GO_NOTE}\n`);
  if (lookupNote) err.write(`hyai code: ${lookupNote}\n`);
  sayNow(seatNow(blastMe, telemetry, env), err, busy, signals);
  if (inApp) {
    const appName = path.basename(app, '.app');
    const t3HomeDir = launch.env.T3CODE_HOME || adapter.t3Home({ env, args: serverArgs, dataDir: dataDir(env) }).home;
    launch.afterStart = (alive) => (desktopImpl || adapter.openInDesktopApp)({ bin, home: t3HomeDir, app, env, alive }).then((ok) => {
      if (ok) err.write(`hyai code: handed to ${appName}: confirm "Add the backend" there, and it shows as an environment next to your own. Ctrl-C here stops this T3 server.\n`);
      else if (alive()) err.write(`hyai code: could not hand this T3 server to ${appName}; the server keeps running. Pair by hand: t3 pair --base-dir ${t3HomeDir}\n`);
    });
  }
  try {
    // The seat can stop the session (seat-signals.js): the T3 server is stopped, its line comes last.
    const status = await runChild(spawnImpl, launch, telemetry.session ? signals.bind : null);
    const stopped = telemetry.session ? signals.stopLine() : null;
    if (stopped) {
      err.write(`hyai code: ${stopped}\n`);
      return 1;
    }
    return status;
  } finally {
    if (seatRelay) await seatRelay.close();
    await endSession(settings.base_url, key, telemetry.session, { machine: telemetry.machine, ...(fetchImpl ? { fetchImpl } : {}) });
  }
}

/**
 * Adds HostYourAI to the user's own T3 Code app (adapters/t3.js, mergeAppProviders), after a yes
 * on the terminal the first time: the key ends up in the app's settings file, and T3 keeps it
 * there. Later runs refresh the models and the key without asking. Returns the exit status, or
 * null to go on with the pairing launch (no terminal to ask, a no, or unreadable settings).
 */
async function offerAppProviders(adapter, { app, plan, key, baseUrl, env, err, telemetry, input, runImpl }) {
  const appName = path.basename(app, '.app');
  const file = adapter.appSettingsFile(env);
  let current = {};
  if (fs.existsSync(file)) {
    try {
      current = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      err.write(`hyai code: could not read ${file}, so HostYourAI is not added to ${appName}; opening it next to your own instead.\n`);
      return null;
    }
  }
  if (!adapter.appHasProviders(current)) {
    if (!input || !input.isTTY) return null;
    err.write(`hyai code: hyai can add HostYourAI to ${appName} as a provider next to your own Claude and Codex${getAdapter('pi').findBinary(env) ? ' (and Pi)' : ''}, with the team's models.\n`);
    err.write(`hyai code: your router key is then stored in ${file} (readable only by you); T3 keeps it there.\n`);
    const answer = await askLine(`Add HostYourAI to ${appName}? [Y/n] `, { input, output: err });
    if (/^n/i.test(answer)) {
      err.write(`hyai code: not added. Opening this session in ${appName} as a separate environment instead.\n`);
      return null;
    }
  }

  // Each agent's environment exactly as `hyai run claude` and `hyai run codex` build it.
  const { HYAI_AGENT_BIN: _t3, ...agentEnv } = env;
  const claude = getAdapter('claude');
  const codex = getAdapter('codex');
  const cConfig = claude.buildConfig({ baseUrl, models: plan.models, autopilot: plan.autopilot, model: plan.main.id, smallModel: plan.small.id });
  // T3 picks the model per thread; one model's context window would be wrong for the others.
  const cEnv = claude.prepareLaunch({ bin: 'claude', config: cConfig, key, env: agentEnv, cacheDir: null, telemetry, oneModel: false }).env;
  const codexBin = codex.findBinary(agentEnv);
  const xConfig = codex.buildConfig({ baseUrl, models: plan.models, autopilot: plan.autopilot, model: plan.main.id });
  const xLaunch = codex.prepareLaunch({ bin: codexBin || 'codex', config: xConfig, key, env: agentEnv, cacheDir: codexBin ? path.join(cacheDir(env), 't3-app') : null, telemetry });

  // Pi, when installed: its own agent directory for this router (adapters/pi.js), named in the
  // instance's environment; the key goes there as HYAI_API_KEY like Codex's.
  const pi = getAdapter('pi');
  const piBin = pi.findBinary(agentEnv);
  let piEnv = null;
  if (piBin) {
    const pConfig = pi.buildConfig({ baseUrl, models: plan.models, autopilot: plan.autopilot, kind: routerKind(baseUrl), model: plan.main.id });
    const dir = pi.writeAgentDir({ baseUrl, config: pConfig, env: agentEnv });
    piEnv = adapter.envEntries(pi.launchEnv({ dir, key, env: agentEnv }), agentEnv, [pi.KEY_ENV, 'PI_CODING_AGENT_DIR']);
  }

  const rows = adapter.customModels(plan.models, plan.autopilot);
  const t3Default = path.join(homeDir(env), '.t3');
  const builtIn = Object.fromEntries(Object.values(adapter.INSTANCES).map((id) => [id, adapter.builtInModels(id, [t3Default])]));
  const merged = adapter.mergeAppProviders(current, {
    claudeEnv: adapter.envEntries(cEnv, agentEnv, [claude.KEY_ENV, 'ANTHROPIC_BASE_URL']),
    codexEnv: adapter.envEntries(xLaunch.env, agentEnv, [codex.KEY_ENV]),
    codexArgs: adapter.joinArgs(xLaunch.args),
    rows,
    builtIn,
    piEnv,
  });
  adapter.writeSettingsAtomically(file, merged);
  const opened = await adapter.openApp(app, { env: agentEnv, ...(runImpl ? { runImpl } : {}) });
  const names = [adapter.APP_NAMES.claude, adapter.APP_NAMES.codex, ...(piEnv ? [adapter.APP_NAMES.pi] : [])];
  err.write(`hyai code: ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} are in ${appName} (Settings, Providers) with ${rows.length} of the team's models; pick one in a thread's model menu.${opened ? '' : ` Open ${appName} to use them.`} Run hyai run t3 again to refresh the models.\n`);
  return 0;
}

/** The team's usable rows (Autopilot or the route last) for the seat's /model, or [] when the router does not answer. */
export async function seatTeamModels(baseUrl, key, fetchImpl) {
  try {
    const rows = await fetchModels(baseUrl, key, fetchImpl ? { fetchImpl } : {});
    const auto = autopilotRow(rows);
    const models = agentModels(rows).filter((r) => r.id !== auto?.id);
    return [...models, ...(auto ? [auto] : [])];
  } catch {
    return [];
  }
}

function spawnAgent(spawnImpl, launch) {
  const { command, args, env, logFile } = launch;
  if (!logFile) return spawnImpl(command, args, { stdio: launch.stdio || 'inherit', env });
  // Open without truncating, including on relaunch. Check the descriptor we pass to the app.
  const { O_WRONLY, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(logFile, O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new UserError('Expected a private regular file for app.log.');
    fs.fchmodSync(fd, 0o600);
    fs.ftruncateSync(fd);
    return spawnImpl(command, args, { stdio: ['ignore', fd, fd], env });
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// How long an agent the seat stopped gets to end on its own before it is ended (second read of
// 18 Dec 2026): one that ignores SIGTERM would keep the session open on answers that only stop it.
const STOP_GRACE_MS = 10_000;

export function runChild(spawnImpl, launch, onChild = null, { graceMs = STOP_GRACE_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnAgent(spawnImpl, launch);
    } catch (error) {
      launch.cleanup?.();
      throw error;
    }
    let running = true;
    let grace = null;
    // Who may stop the agent while it runs: the seat (seat-signals.js), never after it is gone.
    if (typeof onChild === 'function') {
      onChild((signal) => {
        if (!running) return;
        child.kill(signal);
        if (grace === null) {
          grace = setTimeout(() => { if (running) child.kill('SIGKILL'); }, graceMs);
          if (typeof grace.unref === 'function') grace.unref();
        }
      });
    }
    if (typeof launch.afterStart === 'function') {
      Promise.resolve().then(() => launch.afterStart(() => running)).catch(() => {});
    }

    // The agent owns the terminal. Ctrl-C reaches it directly through the
    // process group, so the wrapper only has to stay alive until it exits.
    const ignore = () => {};
    const forward = (signal) => () => child.kill(signal);
    const onTerm = forward('SIGTERM');
    const onHup = forward('SIGHUP');
    process.on('SIGINT', ignore);
    process.on('SIGTERM', onTerm);
    process.on('SIGHUP', onHup);
    const cleanup = () => {
      process.removeListener('SIGINT', ignore);
      process.removeListener('SIGTERM', onTerm);
      process.removeListener('SIGHUP', onHup);
    };

    child.on('error', (e) => {
      running = false;
      if (grace !== null) clearTimeout(grace);
      cleanup();
      reject(new UserError(`Could not start ${launch.command}: ${e.message}`));
    });
    child.on('exit', (status, signal) => {
      running = false;
      if (grace !== null) clearTimeout(grace);
      cleanup();
      resolve(signal ? 1 : status ?? 0);
    });
  }).finally(async () => {
    // The board card can already be open when starting the child throws.
    launch.cleanup?.();
    try { await launch.settled?.(); } catch { /* best effort */ }
  });
}
