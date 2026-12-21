import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSettings } from '../settings.js';
import {
  BLAST_INSTALLER,
  INSTALLER,
  MANUAL_UPDATE,
  blastNameTaken,
  announcedBaseUrl,
  blastOrigin,
  compareVersions,
  downloadRelease,
  fetchBlastInstaller,
  fetchLatest,
  isBlastInstall,
  isGlobalNpmInstall,
  isOwnInstall,
  linkSecondName,
  packageRoot,
  releaseProblem,
  replaceOwnInstall,
  runInstaller,
  runNpm,
} from '../update.js';
import { blastHome } from '../paths.js';
import { UserError } from '../errors.js';
import { VERSION } from '../version.js';

export const UPDATE_HELP = `Usage:
  hyai update            install the newest hyai, if there is one
  hyai update --check    only say whether a newer version is out

The release comes from https://hostyourai.com/cli/latest.json. hyai downloads
the tarball named there, checks its SHA-256 and installs it with npm install -g,
or, when the installer gave hyai a Node of its own, puts it in ~/.hyai itself.
It never uses sudo. By hand: ${MANUAL_UPDATE}
or the installer again: ${INSTALLER}

Installed by the Blast installer (in ~/.blast), it runs that installer again: from
https://hostyourai.com/cli/blast, checked against its SHA-256, which says the version it
brings and the Node it runs on. A newer Node alone is reason enough. By hand: ${BLAST_INSTALLER}
`;

export async function update(args, {
  env = process.env,
  out = process.stdout,
  fetchImpl,
  npm = runNpm,
  root = packageRoot(),
  runScript = runInstaller,
  // The Node this copy runs on: in a Blast install, the Node of its own that the installer pinned.
  nodeVersion = process.version,
} = {}) {
  let check = false;
  for (const arg of args) {
    if (arg === '--check') check = true;
    else if (arg === '--help' || arg === '-h' || arg === 'help') {
      out.write(UPDATE_HELP);
      return 0;
    } else throw new UserError(`Unknown option "${arg}".\n\n${UPDATE_HELP}`, 2);
  }

  if (isBlastInstall(root, env)) return updateBlastInstall({ check, env, out, fetchImpl, runScript, nodeVersion });

  const baseUrl = announcedBaseUrl(loadSettings(env).base_url);
  const latest = await fetchLatest(baseUrl, fetchImpl ? { fetchImpl } : {});
  if (!latest) {
    throw new UserError(`Could not read which version is the newest (this is ${VERSION}). Try again later, or by hand:\n  ${MANUAL_UPDATE}`);
  }
  const order = compareVersions(latest.version, VERSION);
  if (order === 0) {
    out.write(`hyai ${VERSION} is the latest version.\n`);
    return 0;
  }
  if (order < 0) {
    out.write(`hyai ${VERSION} is newer than the latest release (${latest.version}); nothing to update.\n`);
    return 0;
  }

  const changelog = typeof latest.changelog === 'string' ? latest.changelog : 'https://hostyourai.com/code/changelog';
  out.write(`hyai ${latest.version} is available, this is ${VERSION}.\nWhat changed: ${changelog}\n`);
  if (check) {
    out.write('Install it with: hyai update\n');
    return 0;
  }

  // A hyai the installer put in ~/.hyai (on a Node of its own) is replaced without npm.
  const own = isOwnInstall(root, env);
  const byHand = own ? INSTALLER : MANUAL_UPDATE;
  const problem = releaseProblem(latest, baseUrl);
  if (problem) throw new UserError(`Cannot update: ${problem}. Nothing was installed. By hand:\n  ${byHand}`);

  // Otherwise only a copy in npm's global folder can be replaced with npm install -g.
  const globalRoot = own ? null : npm(['root', '-g'], { capture: true });
  const where = globalRoot && globalRoot.status === 0 ? globalRoot.stdout.trim() : '';
  if (!own && !isGlobalNpmInstall(root, where)) {
    const hint = fs.existsSync(path.join(root, '..', '.git'))
      ? 'This hyai runs from a checkout; update it with git pull.'
      : `This hyai is not installed in npm's global folder${where ? ` (${where})` : ''}, so it cannot replace itself.`;
    throw new UserError(`${hint}\nhyai runs from ${root}. Install the release by hand with:\n  ${MANUAL_UPDATE}`);
  }

  let file;
  try {
    file = await downloadRelease(latest, fetchImpl ? { fetchImpl } : {});
  } catch (e) {
    throw new UserError(`${e.message}\nBy hand: ${byHand}`);
  }

  if (own) {
    try {
      out.write(`Installing hyai ${latest.version} in ${root}...\n`);
      replaceOwnInstall(file, root);
      // The second name's launcher is a convenience: never a reason to call the update failed.
      try {
        linkSecondName(root, env);
      } catch { /* the installer writes it on its next run */ }
    } catch (e) {
      throw new UserError(`${e.message}\nhyai ${VERSION} is still in place. By hand: ${INSTALLER}`);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
    out.write(`Updated hyai ${VERSION} to ${latest.version}. Check the setup with: hyai doctor\n`);
    return 0;
  }

  try {
    out.write(`Installing hyai ${latest.version}...\n`);
    if (blastNameTaken(root, where)) {
      try {
        replaceOwnInstall(file, root);
        for (const name of ['hyai.js', 'blast.js']) {
          const bin = path.join(root, 'bin', name);
          if (fs.existsSync(bin)) fs.chmodSync(bin, 0o755);
        }
      } catch (e) {
        throw new UserError(`${e.message}\nhyai ${VERSION} is still in place.`);
      }
      out.write(`Updated hyai ${VERSION} to ${latest.version}. The blast next to it has its own installer and stays as it is; update it with: blast update\n`);
      return 0;
    }
    const res = npm(['install', '-g', file]);
    if (res.status !== 0) {
      throw new UserError([
        'npm install -g did not finish; hyai was not updated.',
        `If npm has no write access to its global folder (${where}), fix the owner of that folder`,
        'or point npm at a folder of your own (npm config set prefix ~/.npm-global). hyai never uses sudo.',
        `By hand: ${MANUAL_UPDATE}`,
      ].join('\n'));
    }
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }

  out.write(`Updated hyai ${VERSION} to ${latest.version}. Check the setup with: hyai doctor\n`);
  return 0;
}

/**
 * An install by the Blast installer (~/.blast, public/cli/blast/install.sh) is brought up to date
 * by that installer, as the first time: its own Node, the package from the same origin checked
 * against its .sha256, the launcher. The installer itself is checked whole before it runs, and
 * it pins the version it brings, so that is the version compared, not latest.json. It also pins
 * the Node it runs on: an installer of the same version with a newer Node (a Node security
 * release, 21 Dec 2026: CVE-2026-143945 in JSON.parse) runs too, so that Node does not wait for
 * the next release of hyai.
 */
async function updateBlastInstall({ check, env, out, fetchImpl, runScript, nodeVersion }) {
  const origin = blastOrigin(env);
  const byHand = `curl -fsSL ${origin}/install.sh | sh`;
  let installer;
  try {
    installer = await fetchBlastInstaller(origin, fetchImpl ? { fetchImpl } : {});
  } catch (e) {
    throw new UserError(`${e.message}\nBy hand: ${byHand}`);
  }
  if (!installer) throw new UserError(`Could not reach ${origin} (this is ${VERSION}). Try again later, or by hand:\n  ${byHand}`);

  const order = compareVersions(installer.version, VERSION);
  const running = typeof nodeVersion === 'string' && /^v\d+\.\d+\.\d+$/.test(nodeVersion) ? nodeVersion : null;
  const newNode = order === 0 && installer.node && running && compareVersions(installer.node.slice(1), running.slice(1)) > 0 ? installer.node : null;
  if (order === 0 && !newNode) {
    out.write(`hyai ${VERSION} is the latest version.\n`);
    return 0;
  }
  if (order < 0) {
    out.write(`hyai ${VERSION} is newer than the latest release (${installer.version}); nothing to update.\n`);
    return 0;
  }
  if (newNode) out.write(`A newer Node for hyai ${VERSION}: its own Node ${running} is replaced by ${newNode}, the one the installer pins now.\n`);
  else out.write(`hyai ${installer.version} is available, this is ${VERSION}.\nWhat changed: https://hostyourai.com/code/changelog\n`);
  if (check) {
    out.write('Install it with: hyai update\n');
    return 0;
  }

  const home = blastHome(env);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-blast-update-'));
  const file = path.join(dir, 'install.sh');
  let status;
  try {
    fs.writeFileSync(file, installer.text, { mode: 0o700 });
    out.write(`Installing hyai ${installer.version}${newNode ? ` on Node ${newNode}` : ''} in ${home} (installer checked against its SHA-256)...\n`);
    // The release comes from the origin the installer was checked against; a local source or
    // package named in this shell never takes its place.
    const { BLAST_SOURCE: _source, BLAST_PACKAGE: _package, BLAST_INSTALL_ORIGIN: _origin, ...base } = env;
    status = runScript(file, { ...base, BLAST_HOME: home, BLAST_INSTALL_ORIGIN: origin });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (status !== 0) {
    throw new UserError(`The installer did not finish${status === null ? '' : ` (exit ${status})`}; its output is above. By hand:\n  ${byHand}`);
  }
  out.write(newNode ? `Updated hyai ${VERSION} to Node ${newNode}.\n` : `Updated hyai ${VERSION} to ${installer.version}.\n`);
  return 0;
}
