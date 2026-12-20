import { loadSettings, ORGANISATION } from '../settings.js';
import { keyForRouter } from '../profiles.js';
import { login, parseLoginArgs } from './login.js';
import { doctor } from './doctor.js';

const NEXT = `
Next:
  hyai models         the models your key can use
  hyai                start the coding agent in this folder
  hyai run claude     the same in Claude Code
  hyai run codex      the same in Codex
  hyai run chatgpt    ChatGPT desktop on macOS
  hyai last           the model that answered, and why
  hyai help           every command
`;

/**
 * `hyai setup`: the first run in one command. Stores a key when there is none
 * (or when a router is named), checks the setup, and says what to type next.
 */
export async function setup(args, io = {}) {
  const env = io.env || process.env;
  const out = io.out || process.stdout;
  const { router } = parseLoginArgs(args);
  const baseUrl = router === null ? loadSettings(env).base_url : null;
  if (!baseUrl || env[ORGANISATION]?.hideSlot || !keyForRouter(baseUrl, env)) {
    const code = await login(args, io);
    if (code) return code;
  } else {
    out.write(`A key for ${baseUrl} is stored already. Another key or router: hyai login\n`);
  }
  out.write('\n');
  const code = await doctor([], io);
  if (code) return code;
  out.write(NEXT);
  return 0;
}
