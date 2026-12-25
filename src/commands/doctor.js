import fs from 'node:fs';
import { loadSettings, ORGANISATION, reportOrganisation } from '../settings.js';
import { describeKind, mismatch, routerKind } from '../routers.js';
import { describeSource, keyFile } from '../keystore.js';
import { keyForRouter } from '../profiles.js';
import { fetchModels } from '../router.js';
import { accountLine, fetchAccount } from '../account.js';
import { routerDownMessage } from '../models.js';
import { chooseWithSeats } from '../session.js';
import { fetchSeats, seatNotes } from '../blast.js';
import { getAdapter } from '../adapters/index.js';
import { NO_AGENT, pickAgent } from '../first-run.js';
import { announcedBaseUrl, compareVersions, fetchLatest } from '../update.js';
import { VERSION } from '../version.js';
import { conflicts, readManaged as readManagedFile, snippetLines } from '../managed-settings.js';
import { linkCommand, linkState } from '../link.js';

const MIN_NODE_MAJOR = 20;

export async function doctor(_args, { env = process.env, out = process.stdout, fetchImpl, nodeVersion = process.versions.node, readManaged = readManagedFile, program = 'hyai', platform = process.platform, linkCommand: command = linkCommand(env) } = {}) {
  let failed = false;
  const pass = (text) => out.write(`pass  ${text}\n`);
  const fail = (text) => {
    failed = true;
    out.write(`FAIL  ${text}\n`);
  };
  const skip = (text) => out.write(`skip  ${text}\n`);
  let warnings = 0;
  const warn = (text) => {
    warnings += 1;
    out.write(`warn  ${text}\n`);
  };

  const major = Number(String(nodeVersion).split('.')[0]);
  if (major >= MIN_NODE_MAJOR) pass(`Node ${nodeVersion}`);
  else fail(`Node ${nodeVersion} is too old, version ${MIN_NODE_MAJOR} or newer is needed`);

  if (env[ORGANISATION]?.problem) warn(env[ORGANISATION].problem);
  let settings = null;
  try {
    settings = loadSettings(env);
    reportOrganisation(env, pass);
    const via = env.HYAI_BASE_URL ? ', from HYAI_BASE_URL' : '';
    pass(`Router: ${describeKind(routerKind(settings.base_url))} at ${settings.base_url}${via}`);
  } catch (e) {
    fail(e.message);
  }

  let found = null;
  try {
    if (settings) found = keyForRouter(settings.base_url, env);
    if (found) pass(`Router key present (from ${describeSource(found.source, env)})`);
    else if (settings) fail('No router key. Run "hyai login" or set HYAI_API_KEY');
  } catch (e) {
    fail(e.message);
  }
  // hyai writes the key file 0600, but a copy, a restore or a provisioning script may not.
  if (found && found.source === 'file' && process.platform !== 'win32') {
    const file = keyFile(env);
    try {
      const mode = fs.statSync(file).mode & 0o777;
      if (mode & 0o077) fail(`Your router key is in ${file}, which other users on this machine can read (mode ${mode.toString(8)}). Fix it: chmod 600 ${file}`);
    } catch { /* gone since it was read: nothing to check */ }
  }

  // A hyr- key belongs to a router of your own, a hyai-rt- key to HostYourAI.
  // The key is never sent to the other kind of router, so a mismatch also
  // skips the router check below.
  let mismatched = false;
  if (settings && found) {
    const m = mismatch(found.key, settings.base_url, { fromEnv: Boolean(env.HYAI_BASE_URL) });
    if (m) {
      mismatched = true;
      fail(`${m.problem}. ${m.fix}`);
    }
  }

  // 3. Router reachable, key valid, something usable
  let rows = null;
  // The ids hyai run claude puts in /model for this key, for the managed settings check below.
  let pickerModels = null;
  if (mismatched) {
    skip('Router check skipped: the key is not sent to a router it does not belong to');
  } else if (settings && found) {
    try {
      rows = await fetchModels(settings.base_url, found.key, fetchImpl ? { fetchImpl } : {});
      pass('Router reachable and key accepted');
    } catch (e) {
      if (e.kind === 'unauthorized') {
        pass('Router reachable');
        fail('Router key was not accepted');
      } else {
        fail(e.message);
      }
    }
  } else {
    skip('Router check needs a key and a valid address');
  }

  if (rows) {
    // The Blast seats of the key (blast.js): their models are usable and a session starts on one.
    const seats = await fetchSeats(settings.base_url, found.key, fetchImpl ? { fetchImpl } : {});
    const { models, router, main: choice, autopilot } = chooseWithSeats(rows, settings, seats);
    pickerModels = [...models.map((m) => m.id), ...(autopilot && !models.some((m) => m.id === autopilot.id) ? [autopilot.id] : [])];
    if (router && !router.available) fail(routerDownMessage(router));
    else if (router) pass(`This key follows its team's route (${router.name}); hyai code starts there and the router picks the model`);
    else if (choice) pass(`${models.length} usable models, hyai code would start on ${choice.id} (${choice.reason})`);
    else fail('No usable model right now (nothing warm, billed per token and able to call tools)');
    for (const note of seatNotes(seats, { inSession: false })) pass(note);
    // Which team the router puts this key in; an own router only, and never a failure.
    const line = accountLine(await fetchAccount(settings.base_url, found.key, fetchImpl ? { fetchImpl } : {}));
    if (line) pass(line);
  } else {
    skip('Model check needs a working router connection');
  }

  // 4. Agent
  if (settings) {
    try {
      // Under blast the agent bare blast starts (first-run.js), not hyai's default. With none
      // installed: bare blast's own line, not the install step of an agent nobody asked for.
      const picked = program === 'blast' ? pickAgent(env) : settings.agent;
      const adapter = getAdapter(picked || 'claude');
      const bin = adapter.findBinary(env);
      if (program === 'blast' && !picked) {
        fail(NO_AGENT);
      } else if (!bin) {
        fail(`${adapter.displayName} is not installed`);
        out.write(`${adapter.installHint.split('\n').map((l) => `      ${l}`).join('\n')}\n`);
      } else {
        const v = adapter.version(bin);
        if (v && adapter.testedVersion && !String(v).includes(adapter.testedVersion)) {
          pass(`${adapter.displayName} ${v} at ${bin} (hyai code was tested with ${adapter.testedVersion}; if something breaks, install that version)`);
        } else if (v) pass(`${adapter.displayName} ${v} at ${bin}`);
        else fail(`${adapter.displayName} found at ${bin} but it does not answer --version`);
      }
    } catch (e) {
      fail(e.message);
    }
  }

  // 4a. Fix my setup on the Blast page (link.js): whether its blast:// link opens blast here. Never a failure.
  if (program === 'blast') {
    const state = linkState({ env, platform, command });
    if (state === 'on') pass('Fix my setup on the Blast page opens hyai fix here (a blast:// link)');
    else if (state === 'off') skip('Fix my setup on the Blast page does not open blast here (switched off). On: hyai link on');
    else if (state !== 'unsupported') out.write('note  Fix my setup on the Blast page does not open blast here yet. Set it up: hyai link on\n');
  }

  // 4b. Claude Code's managed settings (a company's MDM): they win over what hyai passes. A
  // conflict is a warning, never a failure: hyai still starts, the person and IT decide.
  const managed = readManaged();
  if (managed && managed.error) warn(`Claude Code managed settings at ${managed.path} ${managed.error}`);
  else if (managed) {
    const teamModels = pickerModels && pickerModels.length ? pickerModels.filter((id) => id && !/^claude/i.test(id)) : null;
    const list = conflicts(managed.settings, { teamModels });
    if (!list.length) pass(`Claude Code managed settings at ${managed.path} leave hyai run claude alone`);
    for (const l of list) warn(`Managed setting ${l}`);
    for (const l of snippetLines(managed, { teamModels })) out.write(`      ${l}\n`);
  }

  // 5. hyai itself. A newer version is a note, never a failure, and no
  // answer (offline, a self-hosted base URL) is simply skipped. Releases are
  // announced on hostyourai.com, also for people on a router of their own.
  if (settings) {
    const latest = await fetchLatest(announcedBaseUrl(settings.base_url), fetchImpl ? { fetchImpl } : {});
    if (!latest) skip(`Could not check for a newer hyai (this is ${VERSION})`);
    else if (compareVersions(latest.version, VERSION) > 0) {
      out.write(`note  hyai ${latest.version} is available, this is ${VERSION}. Update: hyai update\n`);
      out.write('      What changed: https://hostyourai.com/code/changelog\n');
    } else pass(`hyai ${VERSION} is the latest version`);
  }

  const many = warnings === 1 ? '1 warning: see the warn line above' : `${warnings} warnings: see the warn lines above`;
  out.write(failed ? '\nSomething needs attention, see the FAIL lines above.\n' : warnings ? `\nNo failures, ${many}.\n` : '\nAll good.\n');
  return failed ? 1 : 0;
}
