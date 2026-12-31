import { DEFAULT_BASE_URL, settingsWithSources, ORGANISATION } from '../settings.js';
import { deleteKey, describeSource, resolveKey, storeKey, validateKeyShape } from '../keystore.js';
import { fetchModels } from '../router.js';
import { routerDownMessage, routerOf, usableModels } from '../models.js';
import { askHidden, askLine } from '../prompt.js';
import { UserError, redactArgs } from '../errors.js';
import { HOSTYOURAI, OWN, describeKind, keyKind, keyPageUrl, mismatch, normaliseRouterUrl, rejectedKeyMessage, routerKind } from '../routers.js';
import { fetchAccount } from '../account.js';
import { browserLogin } from '../device-login.js';
import { forgetActive, listProfiles, prepareSignIn, profileName, storeBaseUrl, useProfile } from '../profiles.js';
import { forgetEndpoint, leaveEndpoint, loginEndpoint } from '../endpoint.js';
import { firstSignIn, freshMachine } from '../blast-use.js';

const USAGE = 'Usage: hyai login [--router <url>] [--key] [--use <number or name>] [--endpoint <url>]';

/** Reads --router <url> (-r, --router=), --key, --use <which> and --endpoint <url> (-e). Anything else is an error. */
export function parseLoginArgs(args = []) {
  let router = null;
  let key = false;
  let use = null;
  let endpoint = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--key') {
      key = true;
      // A key typed after --key would end up in the shell history and in this error: never echo it.
      if (args[i + 1] !== undefined && !args[i + 1].startsWith('-')) throw new UserError('--key takes no value: paste the key at the prompt, or pipe it in.', 2);
    } else if (arg === '--use') {
      const value = args[i + 1];
      use = value === undefined || value.startsWith('-') ? '' : value;
      if (use !== '') i += 1;
    } else if (arg === '--router' || arg === '-r') {
      const value = args[i + 1];
      if (value === undefined || value.startsWith('-')) throw new UserError(`${arg} needs an address. ${USAGE}`, 2);
      router = value;
      i += 1;
    } else if (arg.startsWith('--router=')) {
      router = arg.slice('--router='.length);
    } else if (arg === '--endpoint' || arg === '-e') {
      // An OpenAI-compatible endpoint of your own (endpoint.js): a third kind, not a router of ours.
      const value = args[i + 1];
      if (value === undefined || value.startsWith('-')) throw new UserError(`${arg} needs an address, for example http://localhost:11434. ${USAGE}`, 2);
      endpoint = value;
      i += 1;
    } else if (arg.startsWith('--endpoint=')) {
      endpoint = arg.slice('--endpoint='.length);
    } else {
      // --key=<value> or another credential: named, never repeated (review of 17 Dec 2026).
      if (arg.startsWith('--key=')) throw new UserError('--key takes no value: paste the key at the prompt, or pipe it in.', 2);
      throw new UserError(`Unknown option "${redactArgs([arg])[0]}". ${USAGE}`, 2);
    }
  }
  if (endpoint !== null && (router !== null || use !== null)) throw new UserError(`--endpoint goes alone: it is not a router of HostYourAI. ${USAGE}`, 2);
  return { router, key, use, endpoint };
}

/** Where a sign-in goes and for which team: what was given, the organisation's, then the default. */
export function loginTarget(env, router, program) {
  const policy = env[ORGANISATION];
  // Without a managed address Blast still signs in at home by default.
  const home = program === 'blast' && !env.HYAI_BASE_URL && !policy?.values.base_url;
  const { settings, sources } = settingsWithSources(env, router ?? (home ? DEFAULT_BASE_URL : null));
  const baseUrl = settings.base_url;
  const fixed = router !== null || home || policy?.locked.includes('base_url');
  // Do not disclose a team from the organisation to a different router.
  const elsewhere = sources.team !== 'personal' && policy?.values.base_url && baseUrl !== policy.values.base_url;
  const team = routerKind(baseUrl) === OWN && !elsewhere ? settings.team : undefined;
  return { baseUrl, team, fixed };
}

/**
 * `hyai login`: a sign-in at a router or an endpoint, or another sign-in made the active one
 * (--use). Under blast the first sign-in on this machine then asks once what blast starts
 * (blast-use.js firstSignIn), on a terminal: `choose` asks those questions.
 */
export async function login(args, io = {}) {
  const { env = process.env, out = process.stdout, program = 'hyai', interactive = Boolean(process.stdin.isTTY), fetchImpl, sleep } = io;
  const fresh = program === 'blast' && freshMachine(env);
  const code = await signIn(args, io);
  if (code === 0 && fresh) {
    const choose = io.choose || ((question) => askLine(question, { output: out }));
    await firstSignIn({ env, program, fresh, interactive: interactive && Boolean(out.isTTY), write: (text) => out.write(text), ask: choose, fetchImpl, sleep, agentSetup: io.agentSetup });
  }
  return code;
}

async function signIn(args, {
  env = process.env,
  out = process.stdout,
  ask = askHidden,
  askAddress = askLine,
  interactive = Boolean(process.stdin.isTTY),
  fetchImpl,
  openUrl,
  sleep,
  hostname,
  program = 'hyai',
} = {}) {
  const { router, key: pasteOnly, use, endpoint } = parseLoginArgs(args);
  if (endpoint !== null) return loginEndpoint(endpoint, { env, out, ask, fetchImpl });
  if (use !== null) return switchProfile(use, { env, out, askAddress, interactive });
  const { baseUrl: initial, team, fixed } = loginTarget(env, router, program);
  let baseUrl = initial;
  const fromEnv = router === null && Boolean(env.HYAI_BASE_URL);

  // On a terminal the browser signs in; a pipe, CI or --key pastes a key as before.
  if (interactive && !pasteOnly) {
    const got = await browserLogin(baseUrl, { out, team, fetchImpl, openUrl, sleep, hostname, program });
    if (got) return finishBrowserLogin(got, baseUrl, { env, out, fetchImpl });
    out.write(`The router at ${baseUrl} has no browser sign-in yet (an older router). Paste a key instead; hyai login --key skips this step.\n`);
  }

  if (routerKind(baseUrl) === OWN) {
    // Also without --router: a stored address of your own router decides where the key comes from.
    out.write(`Router: your own router at ${baseUrl}.\n`);
    out.write(`Your key (it starts with hyr-) is on its My account page: ${keyPageUrl(baseUrl)}\n`);
    out.write('Create one there, or ask your router admin when the page has no create button.\n');
    if (router === null) out.write('For HostYourAI itself, run: hyai login --router https://hostyourai.com\n');
  } else {
    out.write(`Create a router key on ${keyPageUrl(baseUrl)} (tick "EU only" if your traffic has to stay with EU providers).\n`);
    if (router === null) {
      out.write('On a router of your own (for example https://acme.route.hostyourai.com) the key is on its My account page, https://<your-router>/ui#/account. Then run: hyai login --router https://<your-router>\n');
    }
  }

  const key = await ask('Router key (input stays hidden): ');
  if (!key) throw new UserError('No key given.');
  validateKeyShape(key);

  let chosen = fixed;
  const kind = keyKind(key);
  if (kind === OWN && !chosen && routerKind(baseUrl) === HOSTYOURAI) {
    // A hyr- key never works on hostyourai.com, so do not even try it there.
    if (fromEnv || !interactive) {
      const m = mismatch(key, baseUrl, { fromEnv });
      throw new UserError(`This is a key for your own router; run hyai login --router https://<your-router>${fromEnv ? `\n${m.fix}` : ''}`);
    }
    const answer = await askAddress('Address of your router (for example https://acme.route.hostyourai.com): ');
    if (!answer) throw new UserError('No router address given. Run: hyai login --router https://<your-router>');
    baseUrl = normaliseRouterUrl(answer);
    chosen = true;
  }

  // A key never goes to the other kind of router: stop before any request.
  const m = mismatch(key, baseUrl, { fromEnv });
  if (m) throw new UserError(`${m.problem}. Nothing was sent or stored.\n${m.fix}`);

  // Check the key before storing anything. This only reads the model list.
  let rows;
  try {
    rows = await fetchModels(baseUrl, key, fetchImpl ? { fetchImpl } : {});
  } catch (e) {
    if (e.kind === 'unauthorized') throw new UserError(rejectedKeyMessage(key, baseUrl));
    throw e;
  }
  const account = await fetchAccount(baseUrl, key, fetchImpl ? { fetchImpl } : {});
  prepareSignIn(profileName(baseUrl, account?.team), { base_url: baseUrl, team: account?.team || null, team_id: account?.team_id, user: account?.user || null }, key, env);

  const where = storeKey(key, env);
  if (chosen) storeBaseUrl(baseUrl, env);
  leaveEndpoint(env, out);

  out.write(`Key accepted by ${describeKind(routerKind(baseUrl))} at ${baseUrl} and stored in ${describeSource(where, env)}.\n`);
  const follows = routerOf(rows);
  if (follows && follows.available) out.write(`This key follows its team's route (${follows.name}). Start with: hyai code\n`);
  else if (follows) out.write(`${routerDownMessage(follows)}\n`);
  else out.write(`${usableModels(rows).length} models are usable right now. Start with: hyai code\n`);
  if (env.HYAI_API_KEY && env.HYAI_API_KEY.trim() !== key) {
    out.write('Note: HYAI_API_KEY is set in this shell and wins over the stored key.\n');
  }
  if (chosen && env.HYAI_BASE_URL && env.HYAI_BASE_URL.replace(/\/+$/, '') !== baseUrl) {
    out.write('Note: HYAI_BASE_URL is set in this shell and wins over the stored router address.\n');
  }
  return 0;
}

/** The key from the browser: checked like a pasted one, then stored as the active sign-in. */
async function finishBrowserLogin(got, baseUrl, { env, out, fetchImpl }) {
  await storeBrowserSignIn(got, baseUrl, { env, out, fetchImpl });
  out.write('Start with: hyai code\n');
  return 0;
}

/**
 * Checks the key the browser handed out and stores it as the active sign-in, with one line that
 * says so. Also the first step of bare `blast` without a key (first-run.js), which goes on to
 * the session instead of saying how to start one.
 */
export async function storeBrowserSignIn(got, baseUrl, { env, out, fetchImpl }) {
  try {
    await fetchModels(baseUrl, got.key, fetchImpl ? { fetchImpl } : {});
  } catch (e) {
    if (e.kind === 'unauthorized') throw new UserError('The router made a key that it then refused. Nothing was stored; run hyai login again.');
    throw e;
  }
  const name = profileName(baseUrl, got.team);
  prepareSignIn(name, { base_url: baseUrl, team: got.team, team_id: got.team_id, user: got.user }, got.key, env);
  const where = storeKey(got.key, env);
  leaveEndpoint(env, out);
  out.write(`Signed in${got.user ? ` as ${got.user}` : ''}${got.team ? ` in ${got.team}` : ''} at ${baseUrl}: key "${got.keyName || 'hyai'}" stored in ${describeSource(where, env)}.\n`);
  const others = listProfiles(env).filter((p) => !p.active).length;
  if (others) out.write(`${others} other sign-in${others === 1 ? '' : 's'} on this machine: hyai whoami lists them, hyai login --use <number> switches.\n`);
}

/** hyai login --use <number or name>: makes another sign-in the active one. */
async function switchProfile(which, { env, out, askAddress, interactive }) {
  let pick = which;
  if (pick === '') {
    const all = listProfiles(env);
    if (!all.length) throw new UserError('No sign-ins on this machine yet: hyai login');
    for (const p of all) out.write(`${p.active ? '*' : ' '} ${p.n}. ${p.name}\n`);
    if (!interactive) throw new UserError('Name one: hyai login --use <number or name>');
    pick = await askAddress('Which one (number): ');
  }
  const p = useProfile(String(pick).trim(), env);
  out.write(`Now using ${p.name} (${p.base_url}).\n`);
  // A sign-in is where sessions start: never an endpoint chosen before (review of 17 Dec 2026),
  // also when this sign-in was the active one already.
  leaveEndpoint(env, out);
  return 0;
}

export async function logout(_args, { env = process.env, out = process.stdout } = {}) {
  // On an endpoint, logout signs out there (review of 17 Dec 2026): its key goes from the keychain
  // and the file, sessions start at the router sign-in again, and that sign-in stays.
  const left = forgetEndpoint(env, (line) => out.write(line));
  if (left) {
    out.write(`Signed out of your endpoint at ${left}: its key is removed from this machine, and sessions start at your router sign-in again. hyai logout once more signs out there.\n`);
    return 0;
  }
  if (env[ORGANISATION]?.hideSlot) {
    out.write('No sign-in for these settings.\n');
    return 0;
  }
  const removed = deleteKey(env);
  if (removed.length === 0) out.write('No stored key found.\n');
  else out.write(`Key removed from ${removed.map((place) => describeSource(place, env)).join(' and ')}.\n`);
  const still = resolveKey(env);
  if (still && still.source === 'env') {
    out.write('HYAI_API_KEY is still set in this shell. Unset it to be fully logged out.\n');
  }
  const others = forgetActive(env);
  if (others.length) out.write(`Still signed in on this machine: ${others.join(', ')}. Switch with: hyai login --use <number or name>\n`);
  return 0;
}
