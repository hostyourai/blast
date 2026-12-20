// Device management for hyai itself. Claude Code's managed-settings.json is separate.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { adapterNames } from './adapters/index.js';
import { terminalText } from './format.js';
import { normaliseRouterUrl } from './routers.js';
import { copyShell, loadSettings, looksLikeCredential, ORGANISATION, validTeam } from './settings.js';
import { selectOrganisationProfile } from './profiles.js';

const keys = ['base_url', 'team', 'agent'];
const unsafe = 'Ignoring hyai.json. Only administrators may own or change the file and folder.';
const invalid = 'Ignoring invalid hyai.json. Check the router, team, agent and locks.';
const credentials = 'Ignoring hyai.json. Only base_url, team, agent and locked are allowed. Never include credentials.';

function parsePolicy(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { problem: invalid };
  const { locked = [], ...values } = data;
  for (const [key, value] of Object.entries(values)) {
    if (!keys.includes(key)) return { problem: credentials };
    if (typeof value !== 'string' || !value.trim() || terminalText(value) !== value) return { problem: invalid };
    if (looksLikeCredential(value)) return { problem: credentials };
    values[key] = value.trim();
  }
  if (!Array.isArray(locked) || locked.some((k) => !keys.includes(k) || !values[k])) return { problem: invalid };
  if (values.agent && !adapterNames().includes(values.agent)) return { problem: invalid };
  if (values.team && !validTeam(values.team)) return { problem: invalid };
  if (values.base_url) {
    if (/[@?#]/.test(values.base_url)) return { problem: credentials };
    // Check before normalisation, which can discard a path such as /ui/account.
    const address = values.base_url.replace(/^https?:\/\//i, '');
    if (!/^[^/\\]+(?:\/(?:v1|api\/v1|ui))?\/?$/.test(address)) return { problem: invalid };
    values.base_url = normaliseRouterUrl(values.base_url);
  }
  return { values, locked };
}

// Mode bits cannot verify Windows permissions. Ask Windows for the machine folder
// and check the owner and every write grant by SID, independent of display language.
function windowsFile() {
  // A cheap absence check only. Windows still resolves the trusted path below.
  const dir = process.env.ProgramData || 'C:\\ProgramData';
  if (!fs.existsSync(path.win32.join(dir, 'HostYourAI', 'hyai.json'))) return null;
  const script = `
    $ErrorActionPreference = 'Stop'
    $dir = [IO.Path]::Combine([Environment]::GetFolderPath('CommonApplicationData'), 'HostYourAI')
    $file = [IO.Path]::Combine($dir, 'hyai.json')
    if (![IO.File]::Exists($file)) { exit 2 }
    $admins = 'S-1-5-18','S-1-5-32-544'
    foreach ($p in $dir,$file) {
      if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
      $acl = Get-Acl -LiteralPath $p
      if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $admins) { exit 1 }
      foreach ($ace in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($ace.AccessControlType -eq 'Allow' -and $ace.IdentityReference.Value -notin $admins -and
          ($ace.FileSystemRights -band [Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership')) { exit 1 }
      }
    }
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    [Console]::Write($file)
  `;
  const result = spawnSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  if (result.status === 2) return null;
  return result.status === 0 && result.stdout ? result.stdout : false;
}

function adminOnly(file, stat) {
  if (stat.uid !== 0 || (stat.mode & 0o022)) return false;
  if (process.getuid() === 0) return true;
  try {
    fs.accessSync(file, fs.constants.W_OK);
    return false; // An ACL grants write access despite the mode.
  } catch (e) {
    return e.code === 'EACCES' || e.code === 'EROFS' || e.code === 'EPERM';
  }
}

function unixFile() {
  const file = process.platform === 'darwin' ? '/Library/Application Support/HostYourAI/hyai.json' : '/etc/hyai/hyai.json';
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  const dir = fs.lstatSync(path.dirname(file));
  if (!dir.isDirectory() || !adminOnly(path.dirname(file), dir)) return false;
  if (!stat.isFile() || !adminOnly(file, stat)) return false;
  return file;
}

function readOrganisation() {
  try {
    const file = process.platform === 'win32' ? windowsFile() : unixFile();
    if (file === false) return { problem: unsafe };
    if (!file) return null;
    return parsePolicy(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    // Neither a parser error nor a URL error is safe to echo.
    return { problem: e.code ? 'Cannot read hyai.json. Ask your administrator.' : invalid };
  }
}

/** Share one decision with every step, including setup's login and doctor. */
export function organisationCommand(command, args, io) {
  if (command === 'help') return io;
  const policy = readOrganisation();
  if (!policy) return io;
  if (policy.problem) {
    policy.values = {};
    policy.locked = [];
    if (!['doctor', 'setup', 'board'].includes(command)) (io.err || process.stderr).write(`${policy.problem}\n`);
  }
  const source = io.env || process.env;
  const env = copyShell(source);
  // Non-enumerable so neither a child nor profiles' raw key slot inherits it.
  Object.defineProperty(env, ORGANISATION, { value: policy });
  if (policy.locked.includes('base_url')) delete env.HYAI_BASE_URL;
  if (policy.locked.includes('agent')) delete env.HYAI_AGENT_BIN;
  // A shell credential has no profile. Never redirect it or assume its team.
  if (policy.locked.includes('team')) delete env.HYAI_API_KEY;
  if (policy.values.base_url && env.HYAI_API_KEY) {
    try {
      if (!env.HYAI_BASE_URL || normaliseRouterUrl(env.HYAI_BASE_URL) === policy.values.base_url) delete env.HYAI_API_KEY;
    } catch {
      delete env.HYAI_API_KEY;
    }
  }
  const local = command === 'config' && args.length && !(args[0] === 'get' && !args[1]);
  selectOrganisationProfile(env, command !== 'login' && !local);
  if (command === 'board' && env.HYAI_BOARD_URL !== new URL(loadSettings(env).base_url).origin) delete env.HYAI_BOARD_URL;
  return { ...io, env };
}
