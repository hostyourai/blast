import fs from 'node:fs';
import path from 'node:path';
import { askLine } from './prompt.js';
import { linkCommand } from './link.js';
import { SEAT_ONLY } from './seat-first.js';
import * as opencode from './adapters/opencode.js';

// A Blast seat as a provider in the person's own T3 Code app (22 Dec 2026).
//
// Until now `blast run t3` on a seat started a T3 server of its own and paired it with the app as a
// separate environment: a provider written into the app stays there after the launch, and one with
// the router key in it would then be paid per token. T3 Code can also run a command of the
// person's as a provider, over the Agent Client Protocol on stdio (driver `acpRegistry`, source
// `local`). So the provider here is blast itself, with OpenCode, which speaks that protocol: every
// time T3 starts it, blast reads its own sign-in, looks up the seat and opens its own relay. The
// app's settings hold a command and no key, nothing keeps running in between, and --seat-only
// makes sure it never runs on anything but a seat.
//
// Weighed: a relay that stays running with its token in the settings (a process to look after, and
// a fixed port), and the Claude and Codex drivers pointed at that relay. Checked against T3 Code
// 0.1.18 (nightly), Blast 0.36.2 and OpenCode 2.6.6; T3 Code 0.1.16 has the provider type too.

/** The provider instance of the seat in the app's settings. Apart from the paid ones (adapters/t3.js, APP_INSTANCES). */
export const SEAT_INSTANCE = 'hostyourai-blast';
/** Its name in T3's model menu: not "HostYourAI", which is the provider that is paid per token. */
export const SEAT_NAME = 'HostYourAI Blast';
/**
 * The Blast pink (blast-logo.js): T3 puts the name's initials on a tag in this colour, in the model
 * menu, the sidebar and the settings.
 */
const SEAT_COLOR = '#ff2e97';
/**
 * The Blast icon. T3 Code 0.1.18 does not know this field yet for a command of the person's own: its
 * open change https://github.com/pingdotgg/t3code/pull/60676 reads it, and until that is in the app
 * nothing shows it. A PNG, because T3's phone apps draw the same address.
 */
export const SEAT_ICON = 'https://hostyourai.com/img/blast/blast-icon.png';

/** What the app's own program has to contain to run a command as a provider: the driver and its setting. */
const NEEDS = ['acpRegistry', 'commandArgs'];

/**
 * Whether this T3 Code app can run a command as a provider, read from the app itself: a version
 * number would need a table of its stable and nightly releases. The archive is some 170 MB and is
 * read in pieces, up to where both words were seen.
 */
export function appRunsCommands(app, { chunk = 8 * 1024 * 1024 } = {}) {
  let fd;
  try {
    fd = fs.openSync(path.join(app, 'Contents', 'Resources', 'app.asar'), 'r');
  } catch {
    return false;
  }
  try {
    const missing = new Set(NEEDS);
    // The end of the piece before goes in front of the next, for a word that crosses them.
    const keep = Math.max(...NEEDS.map((w) => w.length)) - 1;
    const buffer = Buffer.alloc(keep + chunk);
    let kept = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, kept, chunk, null);
      if (read === 0) return false;
      const seen = buffer.subarray(0, kept + read);
      for (const word of missing) if (seen.includes(word)) missing.delete(word);
      if (missing.size === 0) return true;
      kept = Math.min(keep, seen.length);
      seen.copy(buffer, 0, seen.length - kept);
    }
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * The app's settings with the seat's provider in them and everything else as it was. `command` is
 * how blast is started on this machine (link.js, linkCommand). What the person changed on the
 * provider in T3 (its name, its colour, an icon of their own, switched off) stays; the command
 * follows this blast.
 */
export function mergeSeatProvider(current, command) {
  const instances = isObject(current.providerInstances) ? current.providerInstances : {};
  const existing = isObject(instances[SEAT_INSTANCE]) ? instances[SEAT_INSTANCE] : { displayName: SEAT_NAME, accentColor: SEAT_COLOR, enabled: true };
  const [commandPath, ...before] = command;
  return {
    ...current,
    providerInstances: {
      ...instances,
      [SEAT_INSTANCE]: {
        ...existing,
        // Also on a provider of an earlier day: a T3 that does not know the field drops it when it saves.
        iconUrl: existing.iconUrl || SEAT_ICON,
        driver: 'acpRegistry',
        config: { ...existing.config, source: 'local', commandPath, commandArgs: [...before, 'run', 'opencode', SEAT_ONLY, 'acp'] },
      },
    },
  };
}

/** The app's settings: {} when there are none yet, null when they are not what T3 writes. */
function readSettings(file) {
  if (!fs.existsSync(file)) return {};
  try {
    const got = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isObject(got) && (got.providerInstances === undefined || isObject(got.providerInstances)) ? got : null;
  } catch {
    return null;
  }
}

/** Why the seat's provider cannot go into this app, as the start of a sentence, or null. */
function inTheWay({ app, env, appName }) {
  // T3 starts blast later without this shell: a sign-in that only lives here is not there then.
  const shell = ['HYAI_API_KEY', 'HYAI_BASE_URL'].find((name) => env[name]);
  if (shell) return `${shell} in this shell names your sign-in, which ${appName} does not have (blast login stores one)`;
  if (!appRunsCommands(app)) return `this ${appName} cannot run Blast as a provider yet (update T3 Code)`;
  const { HYAI_AGENT_BIN: _t3, ...agentEnv } = env;
  if (!opencode.findBinary(agentEnv)) return `HostYourAI as a provider in ${appName} runs on OpenCode. ${opencode.installHint.split('\n').slice(0, 2).join(' ').replace(/\s+/g, ' ')}. It is missing`;
  return null;
}

/**
 * `blast run t3` on a seat with the T3 Code app here: the seat as a provider in the app's own
 * settings, after a yes the first time; later runs only bring its command up to date. Returns 0
 * when the app has it, or null to run the separate environment, after one line that says why.
 * `adapter` is adapters/t3.js, which knows the app's settings file and how the app is opened.
 */
export async function offerSeatProvider({ adapter, app, env, err, input, runImpl }) {
  const appName = path.basename(app, '.app');
  const say = (line) => err.write(`hyai code: ${line}\n`);
  const separately = (why) => {
    say(`Blast: ${why}, so this session runs on your seat as a separate environment in ${appName}.`);
    return null;
  };
  const why = inTheWay({ app, env, appName });
  if (why) return separately(why);
  const file = adapter.appSettingsFile(env);
  const current = readSettings(file);
  if (!current) return separately(`could not read ${file}`);
  if (!current.providerInstances?.[SEAT_INSTANCE]) {
    if (!input || !input.isTTY) return separately(`${SEAT_NAME} is not a provider in ${appName} yet (to add it, run blast run t3 in a terminal)`);
    say(`your Blast seat can be a provider in ${appName}, next to your own Claude and Codex: ${SEAT_NAME}, with OpenCode as the agent.`);
    say(`${appName} then starts blast itself for a thread. It only runs on your seat, never pay as you go, and no key goes into ${appName}'s settings.`);
    const answer = await askLine(`Add ${SEAT_NAME} to ${appName}? [Y/n] `, { input, output: err });
    if (/^n/i.test(answer)) return separately('not added');
  }
  adapter.writeSettingsAtomically(file, mergeSeatProvider(current, linkCommand(env)));
  const opened = await adapter.openApp(app, { env, ...(runImpl ? { runImpl } : {}) });
  say(`${SEAT_NAME} is a provider in ${appName} (Settings, Providers): pick it in a thread's model menu.${opened ? '' : ` Open ${appName} to use it.`}`);
  // Added on an earlier day, before the seat: theirs to keep, but not to mistake for the seat.
  const paid = Object.entries(adapter.APP_INSTANCES).filter(([, id]) => current.providerInstances?.[id] && current.providerInstances[id].enabled !== false).map(([agent]) => adapter.APP_NAMES[agent]);
  if (paid.length > 0) {
    const one = paid.length === 1;
    say(`${paid.join(' and ')} in ${appName} ${one ? 'is' : 'are'} not on your seat: ${one ? 'it is' : 'they are'} paid per token, from your credits. Switch ${one ? 'it' : 'them'} off in Settings, Providers when you only want the seat.`);
  }
  return 0;
}
