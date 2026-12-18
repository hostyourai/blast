import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { adapterNames, getAdapter } from '../adapters/index.js';
import { cacheDir, dataDir, homeDir } from '../paths.js';
import { askLine } from '../prompt.js';
import { assertKeyFits, planSession, readSignIn, requireKey } from '../session.js';
import { loadSettings } from '../settings.js';
import { agentModels, autopilotRow, slowModelNote } from '../models.js';
import { UserError } from '../errors.js';
import { HOSTYOURAI, OWN, routerKind } from '../routers.js';
import { accessFrom, fetchLaunchToken, fetchMe, fetchModels } from '../router.js';
import { resolveKey } from '../keystore.js';
import { currentNotice, showNotice } from '../session-notice.js';
import { chooseLaunch } from '../launch-mode.js';
import { boardLevel, isSession, offBoard as keepOffBoard, onBoard, takePrivate } from '../board.js';
import { correlationMap, newLaunchId, telemetryConfig } from '../telemetry.js';
import { ownLane, startLaneRelay } from '../lane-relay.js';
import { logoFor, wantsColor } from '../blast-logo.js';
import { sessionBlock } from '../blast-look.js';
import { makeCertificates, startVoiceBridge, writeCaFile } from '../voice-bridge.js';
import { startCodexVoiceRelay } from '../codex-voice-relay.js';
import { launchSession, resumeHint } from '../resume-hint.js';
import { launchNote, readManaged as readManagedFile } from '../managed-settings.js';
import { mcpFrom, mcpLine, mcpNote } from '../mcp-servers.js';
import { updateNote } from '../update.js';
import { PAY_AS_YOU_GO, endSession, fetchSeats, listOnSeat, seatModelIds, seatNotes, sessionFor, startOnSeat, takePayAsYouGo } from '../blast.js';

/**
 * hyai code [args...]: every argument after "code" goes to the agent untouched.
 * The agent is the one from the settings (OpenCode unless changed).
 */
export async function code(args, io = {}) {
  return launchAgent(null, args, io);
}

/**
 * hyai run <agent> [args...]: the same session, in the agent named on the
 * command line. The model choice, the key and the warm-only rule are the same
 * for every agent; only the adapter differs.
 */
export async function run(args, io = {}) {
  const [name, ...rest] = args;
  if (!name) throw new UserError(`Which agent? Usage: hyai run <agent> [args...]. Available: ${adapterNames().join(', ')}.`, 2);
  return launchAgent(name, rest, io);
}

async function launchAgent(name, givenArgs, {
  env = process.env,
  err = process.stderr,
  fetchImpl,
  spawnImpl = spawn,
  bridgeImpl = startVoiceBridge,
  relayImpl = startCodexVoiceRelay,
  desktopImpl,
  input = process.stdin,
  appRunImpl,
  gitImpl,
  cwd,
  readManaged = readManagedFile,
  program = 'hyai',
  laneRelayImpl = startLaneRelay,
} = {}) {
  // Under its second name, on a terminal: the Blast logo before the session (blast-logo.js), and on
  // a colour terminal the start in aligned lines instead of the sentence (blast-look.js).
  if (program === 'blast' && isSession(givenArgs)) err.write(logoFor(err, env));
  const styled = program === 'blast' && wantsColor(err, env);
  // --private is hyai's own word: the session stays off the team board, the agent never sees it.
  const { args: sessionArgs, private: offBoard } = takePrivate(givenArgs);
  // --pay-as-you-go is hyai's own word too (blast.js): this launch is on the shared router, not on a Blast seat.
  const { args, payAsYouGo } = takePayAsYouGo(sessionArgs);
  const settings = loadSettings(env);
  const chosen = getAdapter(name || settings.agent);
  const kind = routerKind(settings.base_url);
  // A team router says what this key gives each agent, and the notice its team or company wants
  // shown before every session (one GET /api/me). The notice comes first, before anything starts.
  const found = kind === OWN ? resolveKey(env) : null;
  const me = found ? await fetchMe(settings.base_url, found.key, fetchImpl ? { fetchImpl } : {}) : null;
  if (found) await showNotice(currentNotice({ me, baseUrl: settings.base_url, key: found.key, env }), { agent: chosen.displayName, err, input });
  // A newer hyai (update.js): said to a person at a terminal, never to a script or a pipe.
  if (err.isTTY && isSession(args)) err.write(await updateNote({ baseUrl: settings.base_url, env, fetchImpl }) || '');
  // The team board (board.js): only on a team router whose team switched it on.
  const boardOn = Boolean(found) && boardLevel(me) !== 'off' && isSession(args);
  if (boardOn && offBoard) err.write('hyai code: private: this session is not on the team board.\n');
  const board = !boardOn ? null : offBoard
    ? (launch) => keepOffBoard(launch, { agent: chosen.id, baseUrl: settings.base_url, key: found.key, fetchImpl })
    : (launch, telemetry, ownLogin = false) => onBoard(launch, { agent: chosen.id, baseUrl: settings.base_url, key: found.key, telemetry, err, fetchImpl, gitImpl, cwd, ownLogin, input });
  // The team's MCP servers (mcp-servers.js): one address on the router, handed to every agent
  // that takes an MCP server for one session.
  const mcp = found ? mcpFrom(me, settings.base_url) : null;
  if (typeof chosen.prepareCompositeLaunch === 'function') return launchComposite(chosen, settings, args, { env, err, spawnImpl, fetchImpl, desktopImpl, input, appRunImpl, me, mcp, payAsYouGo });
  const seatCapable = typeof chosen.prepareSeatLaunch === 'function';
  // An agent with a login of its own on a team router: read the route before the start.
  let access = null;
  if (seatCapable && kind === OWN) {
    requireKey(env);
    access = accessFrom(me);
  }
  const signedIn = seatCapable && typeof chosen.hasOwnLogin === 'function' ? chosen.hasOwnLogin({ env }) : null;
  const forceRouter = typeof chosen.wantsRouterMode === 'function' && chosen.wantsRouterMode(args);
  const choice = forceRouter ? { mode: 'router', note: null } : chooseLaunch({ agent: chosen.id, seatCapable, kind, access, signedIn });
  if (choice.note) err.write(`hyai code: ${choice.note}\n`);
  // Seat: the agent on the user's own vendor login, with the router in
  // between. No model plan: the team's route order decides per request.
  if (choice.mode === 'seat') return launchSeat(chosen, settings, args, { env, err, spawnImpl, fetchImpl, board, cwd, readManaged, mcp });

  // Blast seats under this key (blast.js): the launch is the coding session, in every agent. The
  // seats' models are usable in it, and it starts on one unless the person chose a model.
  // The sign-in is read once, here, where the plan read it before: the seats, the plan and the
  // telemetry settings are all of this one read, whatever another terminal switches meanwhile.
  const signIn = readSignIn(env);
  const { telemetry, seats } = await withBlastSession(telemetryFor({ settings: signIn.settings, env, baseUrl: signIn.settings.base_url }), { ...signIn, fetchImpl, payAsYouGo });
  const listed = await planSession({ env, fetchImpl, seats, signIn });
  const adapter = getAdapter(name || listed.settings.agent);

  const bin = adapter.findBinary(env);
  if (!bin) throw new UserError(adapter.installHint, 127);

  const started = telemetry.session ? startOnSeat(listed, seats, listed.settings) : { plan: listed, note: null };
  const seatNote = started.note;
  // On a seat the agent lists the seat's models only; on the shared router, everything (blast.js, listOnSeat).
  const { plan, only: seatOnly } = telemetry.session ? listOnSeat(started.plan, seats) : { plan: started.plan, only: false };

  // Both lanes (lane-relay.js, 16 Dec 2026): Claude Code on the person's own Claude login with the
  // seat next to it, and the seat's fast lane when the Claude limit is reached.
  const ownLogin = typeof adapter.hasOwnLogin === 'function' ? adapter.hasOwnLogin({ env }) : null;
  if (ownLane({ agent: adapter.id, kind: routerKind(plan.settings.base_url), session: telemetry.session, payAsYouGo, signedIn: ownLogin, env })) {
    return launchLanes(adapter, { bin, plan, seats, telemetry, args, env, err, spawnImpl, fetchImpl, cwd, laneRelayImpl, styled });
  }

  const config = adapter.buildConfig({
    baseUrl: plan.settings.base_url,
    models: plan.models,
    autopilot: plan.autopilot,
    kind: routerKind(plan.settings.base_url),
    model: plan.main.id,
    smallModel: plan.small.id,
    telemetry,
    mcp: adapter.mcpGateway ? mcp : null,
  });
  const voice = adapter.id === 'claude'
    ? await claudeVoice({ adapter, baseUrl: plan.settings.base_url, key: plan.key, env, telemetry, fetchImpl, bridgeImpl })
    : adapter.id === 'codex' ? await codexVoice({ baseUrl: plan.settings.base_url, key: plan.key, env, relayImpl }) : null;
  // Claude Code is told its session id, so the line at the end names this session and no other.
  const session = launchSession(adapter.id, args);
  // An agent whose model requests come from another process (Hermes's gateway) gets a relay to
  // the router, open from here until the agent exits or the launch fails.
  const relay = typeof adapter.startSession === 'function' ? await adapter.startSession({ bin, config, key: plan.key, args: session.args, env, telemetry, mode: 'router' }) : null;
  try {
    const launch = adapter.prepareLaunch({ bin, config, key: plan.key, args: session.args, env, cacheDir: cacheDir(env), telemetry, voice: voice && voice.voice, relay, mcp: adapter.mcpGateway ? mcp : null });
    if (voice && voice.note) launch.notes.push(voice.note);
    if (mcp) launch.notes.push(adapter.mcpGateway ? mcpLine(mcp) : mcpNote(adapter.displayName, mcp.url));
    if (voice && voice.close) launch.cleanup = voice.close;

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
    if (telemetry.session) for (const note of [...seatNotes(seats, seatOnly ? { everything: everyModel(adapter.id) } : {}), ...(seatNote ? [seatNote] : [])]) err.write(`hyai code: ${note}\n`);
    if (payAsYouGo && routerKind(plan.settings.base_url) === HOSTYOURAI) err.write(`hyai code: ${PAY_AS_YOU_GO_NOTE}\n`);
    if (adapter.id === 'claude') managedNote(readManaged, [...plan.models.map((m) => m.id), ...(plan.autopilot ? [plan.autopilot.id] : [])], err);
    const slow = slowModelNote(plan.models, plan.main.id);
    if (slow) err.write(`hyai code: ${slow}\n`);

    return await runSession(spawnImpl, board ? await board(launch, telemetry) : launch, { agent: adapter.id, adapter, args, env, err, cwd, sessionId: session.id });
  } finally {
    if (relay) await relay.close();
    // The session's seat goes back when the agent is gone, however it went.
    await endSession(plan.settings.base_url, plan.key, telemetry.session, fetchImpl ? { fetchImpl } : {});
  }
}

/**
 * The both-lanes launch (lane-relay.js): the relay on 127.0.0.1 between Claude Code and the two
 * places it talks to, open until Claude Code exits. The seat goes back at the end, as always.
 */
async function launchLanes(adapter, { bin, plan, seats, telemetry, args, env, err, spawnImpl, fetchImpl, cwd, laneRelayImpl, styled = false }) {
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
  });
  const session = launchSession(adapter.id, args);
  try {
    // One window for every row Claude Code does not know: the smallest, so none overflows.
    const windows = picker.map((o) => (config.contexts instanceof Map ? config.contexts.get(o.model) : null)).filter((n) => Number(n) > 0);
    const context = windows.length > 0 ? Math.min(...windows) : null;
    const launch = adapter.prepareLaneLaunch({ bin, relay, picker, seatModel: fallback, context, args: session.args, env, cacheDir: cacheDir(env), cwd });
    if (styled) {
      err.write(sessionBlock([
        ['agent', adapter.displayName, 'on your own Claude account, with your Blast seat next to it'],
        ['seat', fallback, `in /model${picker.length === 1 ? '' : ` with ${picker.length - 1} more`}; it takes over at your Claude limit`],
      ], err.columns));
    } else err.write(`hyai code: ${adapter.displayName} on your own Claude account, with your Blast seat next to it: /model lists your Claude models and ${picker.length === 1 ? 'your seat\'s model' : `${picker.length} of your seat's`}. When your Claude limit is reached, it goes on on your seat's fast lane (${fallback}) until the limit resets.\n`);
    err.write('hyai code: only your seat: pick it in /model, or start with BLAST_OWN_LOGIN=0.\n');
    for (const note of launch.notes) err.write(`hyai code: ${note}\n`);
    for (const note of seatNotes(seats)) err.write(`hyai code: ${note}\n`);
    return await runSession(spawnImpl, launch, { agent: adapter.id, adapter, args, env, err, cwd, sessionId: session.id });
  } finally {
    await relay.close();
    try { fs.unlinkSync(stateFile); } catch { /* already gone */ }
    await endSession(plan.settings.base_url, plan.key, telemetry.session, fetchImpl ? { fetchImpl } : {});
  }
}

/** The command that starts this agent on the shared router, with every model on its list. */
function everyModel(agent) {
  return `hyai run ${agent} ${PAY_AS_YOU_GO}`;
}

const PAY_AS_YOU_GO_NOTE = 'pay as you go: nothing in this session runs on a Blast seat; every model is paid per token from your credits.';

/**
 * The launch's telemetry, with the name of its coding session when the key's account has a Blast
 * seat (blast.js). One read of the router; no seat, no answer or a team router leaves the launch
 * exactly as it was.
 */
async function withBlastSession(telemetry, { settings, key, fetchImpl, payAsYouGo = false }) {
  // --pay-as-you-go: a launch on the shared router. The seats are not asked for and no session is named.
  if (payAsYouGo) return { telemetry, seats: [] };
  const seats = await fetchSeats(settings.base_url, key, fetchImpl ? { fetchImpl } : {});
  const session = sessionFor({ baseUrl: settings.base_url, launchId: telemetry.launchId, seats });
  // A seat's model is only ever offered together with the session that puts the request on the seat.
  return session ? { telemetry: { ...telemetry, session }, seats } : { telemetry, seats: [] };
}

/** The launch without its seats: no session to name, no seat model to offer. */
function withoutSeats(telemetry) {
  const { session: _session, ...plain } = telemetry;
  return plain;
}

/**
 * Whether a plan is for the sign-in the seats were read with. The plan reads the sign-in again,
 * and another terminal may have switched it in between (hyai login --use): a seat belongs to the
 * key it was read with, never to the one that came after.
 */
export function sameSignIn(plan, key, settings) {
  return plan.key === key && plan.settings.base_url === settings.base_url;
}

/**
 * A launch with seats whose plan turns out to be for another sign-in does not start. For T3 Code,
 * which starts on the key it read first and plans with a later read; the plain launch has one read.
 */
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
async function runSession(spawnImpl, launch, { agent, adapter = null, args, env, err, cwd, sessionId = null }) {
  const status = await runChild(spawnImpl, launch);
  let hint = null;
  try {
    hint = resumeHint({ agent, adapter, args, env, cwd: cwd || process.cwd(), sessionId });
  } catch { /* a hint is never a reason to fail a session that already ended */ }
  if (hint) err.write(`hyai code: ${hint}\n`);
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
async function launchSeat(adapter, settings, args, { env, err, spawnImpl, fetchImpl, board = null, cwd, readManaged = readManagedFile, mcp = null }) {
  const { key } = requireKey(env);
  assertKeyFits(key, settings, env);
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
    const launch = adapter.prepareSeatLaunch({ bin, baseUrl: settings.base_url, key, launchToken, args: session.args, env, telemetry, models: team, cacheDir: cacheDir(env), mcp: adapter.mcpGateway ? mcp : null, relay });
    if (note) launch.notes.push(note);
    if (mcp) launch.notes.push(adapter.mcpGateway ? mcpLine(mcp) : mcpNote(adapter.displayName, mcp.url));
    if (adapter.id === 'codex') err.write(`hyai code: ${adapter.displayName} on your own ChatGPT account (sign-in or API key), through the router at ${settings.base_url}; your key only names you. Not signed in to Codex yet? Run: codex login\n`);
    else if (adapter.id === 'agy') err.write(`hyai code: ${adapter.displayName} on your own Google account, through the router at ${settings.base_url}; your key only names you.\n`);
    else err.write(`hyai code: ${adapter.displayName} on your own Claude account (subscription or API key), through the router at ${settings.base_url}; your key only names you.\n`);
    for (const n of launch.notes) err.write(`hyai code: ${n}\n`);
    if (adapter.id === 'claude') managedNote(readManaged, team.map((m) => m.id), err);
    return await runSession(spawnImpl, board ? await board(launch, telemetry, true) : launch, { agent: adapter.id, args, env, err, cwd, sessionId: session.id });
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
async function launchComposite(adapter, settings, args, { env, err, spawnImpl, fetchImpl, desktopImpl, input, appRunImpl, me = null, mcp = null, payAsYouGo = false }) {
  const { key } = requireKey(env);
  assertKeyFits(key, settings, env);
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
  const { telemetry, seats } = await withBlastSession(telemetryFor({ settings, env, baseUrl: settings.base_url }), { settings, key, fetchImpl, payAsYouGo });
  // A plain `hyai run t3` on a Mac with the T3 Code app: HostYourAI as a provider in the app's own
  // settings when the user says yes; otherwise the server runs here without a browser tab and the
  // app shows it (adapters/t3.js, openInDesktopApp).
  const app = typeof adapter.findDesktopApp === 'function' ? adapter.findDesktopApp(env) : null;
  const inApp = typeof adapter.opensInApp === 'function' && adapter.opensInApp(args, app);
  const offer = (plan, t) => offerAppProviders(adapter, { app, plan, key, baseUrl: settings.base_url, env, err, telemetry: t, input, runImpl: appRunImpl });
  if (inApp && seats.length > 0) {
    // The app keeps the providers hyai adds, long after this launch: there is no session to name
    // there, so they get what is usable per token and nothing of the seat.
    const perToken = await planSession({ env, fetchImpl }).catch(() => null);
    if (perToken) sameSignInOrStop(perToken, key, settings);
    const installed = perToken ? await offer(perToken, withoutSeats(telemetry)) : null;
    if (installed !== null) {
      err.write('hyai code: Blast: T3 Code keeps these providers after this session, so they do not run on your seat: models there are pay as you go. T3 on your seat: hyai run t3 serve\n');
      return installed;
    }
  }
  const planWith = (given) => {
    const made = planSession({ env, fetchImpl, seats: given });
    return needsPlan ? made : made.catch(() => null);
  };
  let plan = await planWith(seats);
  if (plan && seats.length > 0) sameSignInOrStop(plan, key, settings);
  const team = needsPlan ? [] : await seatTeamModels(settings.base_url, key, fetchImpl);
  const onSeat = telemetry.session && plan ? startOnSeat(plan, seats, settings) : { plan, note: null };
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
  const launch = adapter.prepareCompositeLaunch({
    bin, baseUrl: settings.base_url, kind, key, args: serverArgs, env, cacheDir: cacheDir(env), dataDir: dataDir(env), telemetry, modes, plan, teamModels: team, launchToken, mcp,
  });
  if (tokenNote) launch.notes.push(tokenNote);
  // T3 starts Claude Code itself with environment only, which takes no MCP server.
  if (mcp) launch.notes.push(`${mcpLine(mcp)} Codex and OpenCode inside T3 have them. Claude Code inside T3 takes no MCP server for one session: add ${mcp.url} to its own MCP config, with your router key as the Bearer token.`);
  const own = { claude: 'your own Claude account', codex: 'your own ChatGPT account' };
  const ways = adapter.seatAgents.map((a) => `${getAdapter(a).displayName} on ${modes[a] === 'seat' ? own[a] : plan && plan.router ? `router ${plan.router.name}` : `the team's models (${plan.main.id})`}`);
  err.write(`hyai code: ${adapter.displayName} through the router at ${settings.base_url}: ${ways.join(', ')}${plan ? ', OpenCode on the team\'s models' : ''}.\n`);
  for (const note of launch.notes) err.write(`hyai code: ${note}\n`);
  if (telemetry.session) for (const note of [...seatNotes(seats, seatList.only ? { everything: everyModel(adapter.id) } : {}), ...(onSeat.note ? [onSeat.note] : [])]) err.write(`hyai code: ${note}\n`);
  if (payAsYouGo && kind === HOSTYOURAI) err.write(`hyai code: ${PAY_AS_YOU_GO_NOTE}\n`);
  if (inApp) {
    const appName = path.basename(app, '.app');
    const t3HomeDir = launch.env.T3CODE_HOME || adapter.t3Home({ env, args: serverArgs, dataDir: dataDir(env) }).home;
    launch.afterStart = (alive) => (desktopImpl || adapter.openInDesktopApp)({ bin, home: t3HomeDir, app, env, alive }).then((ok) => {
      if (ok) err.write(`hyai code: handed to ${appName}: confirm "Add the backend" there, and it shows as an environment next to your own. Ctrl-C here stops this T3 server.\n`);
      else if (alive()) err.write(`hyai code: could not hand this T3 server to ${appName}; the server keeps running. Pair by hand: t3 pair --base-dir ${t3HomeDir}\n`);
    });
  }
  try {
    return await runChild(spawnImpl, launch);
  } finally {
    await endSession(settings.base_url, key, telemetry.session, fetchImpl ? { fetchImpl } : {});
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

function runChild(spawnImpl, launch) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(launch.command, launch.args, { stdio: 'inherit', env: launch.env });
    let running = true;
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

    const done = () => {
      if (typeof launch.cleanup === 'function') launch.cleanup();
    };
    child.on('error', (e) => {
      running = false;
      cleanup();
      done();
      reject(new UserError(`Could not start ${launch.command}: ${e.message}`));
    });
    child.on('exit', (status, signal) => {
      running = false;
      cleanup();
      done();
      // What the launch still has to say to the router (the team board's card) goes out first.
      const settled = typeof launch.settled === 'function' ? Promise.resolve().then(() => launch.settled()).catch(() => {}) : Promise.resolve();
      settled.then(() => resolve(signal ? 1 : status ?? 0));
    });
  });
}
