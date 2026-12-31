import { loadSettings, ORGANISATION, readFile } from '../settings.js';
import { keyForRouter } from '../profiles.js';
import { askLine } from '../prompt.js';
import { walk } from '../blast-use.js';
import { canAsk, markIntro } from '../blast-questions.js';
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

// Under blast, one more row: the one place to change what bare blast starts (blast-use.js).
const NEXT_BLAST = NEXT.replace('  hyai models ', '  hyai use            the seat, agent and model blast starts\n  hyai models ');

/**
 * `hyai setup`: the first run in one command. Stores a key when there is none
 * (or when a router is named), checks the setup, and says what to type next.
 * Under blast it also asks what blast starts: the sign-in does on a new machine
 * (login.js), and setup itself on a machine that is signed in already.
 */
export async function setup(args, io = {}) {
  const env = io.env || process.env;
  const out = io.out || process.stdout;
  const program = io.program || 'hyai';
  const { router } = parseLoginArgs(args);
  const baseUrl = router === null ? loadSettings(env).base_url : null;
  const before = readFile(env).blast_use_intro;
  if (!baseUrl || env[ORGANISATION]?.hideSlot || !keyForRouter(baseUrl, env)) {
    const code = await login(args, io);
    if (code) return code;
  } else {
    out.write(`A key for ${baseUrl} is stored already. Another key or router: hyai login\n`);
  }
  const askedNow = before !== 'asked' && readFile(env).blast_use_intro === 'asked';
  const interactive = io.interactive ?? Boolean(process.stdin.isTTY);
  if (program === 'blast' && !askedNow && canAsk(env, interactive && Boolean(out.isTTY))) {
    out.write('\n');
    await walk({ env, write: (text) => out.write(text), ask: io.choose || ((question) => askLine(question, { output: out })), fetchImpl: io.fetchImpl, first: true, agentSetup: io.agentSetup });
    markIntro(env, 'asked');
  }
  out.write('\n');
  const code = await doctor([], io);
  if (code) return code;
  out.write(program === 'blast' ? NEXT_BLAST : NEXT);
  return 0;
}
