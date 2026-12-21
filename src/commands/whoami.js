import { loadSettings, reportOrganisation } from '../settings.js';
import { OWN, mismatch, routerKind } from '../routers.js';
import { fetchAccount, describeAccount } from '../account.js';
import { managedReport, readManaged as readManagedFile } from '../managed-settings.js';
import { keyForRouter, listProfiles } from '../profiles.js';
import { describeSeats, fetchSeats } from '../blast.js';
import { seatLookup, startLine } from '../blast-use.js';

/** The sign-ins on this machine, numbered for hyai login --use, when there is more than one. */
function profileLines(out, env) {
  const all = listProfiles(env);
  const active = all.find((p) => p.active);
  if (active) out.write(`profile = ${active.name}\n`);
  if (all.length < 2) return;
  out.write('\nSigned in on this machine (switch with hyai login --use <number or name>):\n');
  for (const p of all) out.write(`${p.active ? '*' : ' '} ${p.n}. ${p.name}\n`);
}

/**
 * `hyai whoami`: the account, team, route and key the router puts this computer in. Under blast
 * also where blast starts and why (blast-use.js): its own choice, which hyai's sign-in is not.
 */
export async function whoami(args, io = {}) {
  const status = await whoamiHere(args, io);
  if (io.program === 'blast') {
    const env = io.env || process.env;
    (io.out || process.stdout).write(`${await startLine(env, { lookup: seatLookup({ env, fetchImpl: io.fetchImpl }) })}\n`);
  }
  return status;
}

async function whoamiHere(_args, { env = process.env, out = process.stdout, fetchImpl, readManaged = readManagedFile } = {}) {
  const settings = loadSettings(env);
  reportOrganisation(env, (line) => out.write(`${line}\n`));
  let found;
  try {
    found = keyForRouter(settings.base_url, env);
  } catch (e) {
    out.write(`${e.message}\n`);
    return 1;
  }
  if (!found) {
    out.write('Not signed in: hyai login\n');
    profileLines(out, env);
    return 1;
  }
  if (mismatch(found.key, settings.base_url, { fromEnv: Boolean(env.HYAI_BASE_URL) })) {
    out.write('This key does not belong to this router, so it was not sent. Check it with: hyai doctor\n');
    return 1;
  }
  if (routerKind(settings.base_url) !== OWN) {
    out.write(`The HostYourAI router does not report a team; your account is on https://hostyourai.com/app.\nrouter  = ${settings.base_url}\n`);
    // The Blast seats of this key's account (blast.js): one read, every figure as the router gave it.
    const seats = await fetchSeats(settings.base_url, found.key, fetchImpl ? { fetchImpl } : {});
    for (const line of describeSeats(seats)) out.write(`${line}\n`);
    if (seats.length > 0) out.write('These models run on a seat in a coding session (hyai run <agent>), prepaid; any other model is pay as you go from your credits.\n');
    profileLines(out, env);
    // Without seats this router has nothing to say about the key (status 1, as it was).
    return seats.length > 0 ? 0 : 1;
  }
  const account = await fetchAccount(settings.base_url, found.key, fetchImpl ? { fetchImpl } : {});
  if (!account) {
    out.write(`The router at ${settings.base_url} did not say who this key belongs to (unreachable, an older router, or the key was refused). Check it with: hyai doctor\n`);
    return 1;
  }
  out.write(`${describeAccount(account)}\nrouter  = ${settings.base_url}\n`);
  profileLines(out, env);
  // Managed settings outrank what hyai passes to Claude Code: say when they get in the way.
  for (const line of managedReport(readManaged())) out.write(`${line}\n`);
  return 0;
}
