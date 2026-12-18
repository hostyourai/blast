// After a session started by `hyai run claude`, Claude Code itself says "claude --resume <id>".
// Resumed that way the session runs without the router and its model cannot be restored
// ("Session model ... could not be restored, using sonnet instead", seen 29 Nov 2026).
// hyai prints the command that does work when the agent exits.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { run } from '../src/commands/code.js';
import { claudeProjectDir, launchSession, resumeHint } from '../src/resume-hint.js';
import * as claude from '../src/adapters/claude.js';
import { FAKE_KEY, cleanup, mockRouter, sink, tempEnv } from './helpers.js';

const ID = '0b0e5f0e-52a3-4c58-9d0f-1f6a3f0a9c11';
const OTHER = '7c1d2a44-9d0e-4b6f-8a3e-5b2c7d8e9f00';

function claudeSession(env, cwd, id, { mtime = new Date() } = {}) {
  const dir = claudeProjectDir(cwd, env);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, '{}\n');
  fs.utimesSync(file, mtime, mtime);
  return file;
}

test('Claude Code keeps a folder\'s sessions under its config dir, named after the folder', () => {
  assert.equal(claudeProjectDir('/Users/ada/my project_1', { HOME: '/Users/ada' }), '/Users/ada/.claude/projects/-Users-ada-my-project-1');
  assert.equal(claudeProjectDir('/work/app', { HOME: '/Users/ada', CLAUDE_CONFIG_DIR: '/cfg' }), '/cfg/projects/-work-app');
});

test('Claude Code: the session hyai gave its id is the one to resume, through hyai', () => {
  const env = tempEnv();
  try {
    const cwd = path.join(env.HOME, 'project');
    claudeSession(env, cwd, OTHER); // another terminal in the same folder
    claudeSession(env, cwd, ID);
    const hint = resumeHint({ agent: 'claude', args: [], env, cwd, sessionId: ID });
    assert.match(hint, new RegExp(`hyai run claude --resume ${ID} `));
    assert.match(hint, /claude --resume/, 'it says why not the command Claude Code prints');
    assert.doesNotMatch(hint, /[\u2013\u2014]/, 'no dashes in copy');
  } finally {
    cleanup(env);
  }
});

test('Claude Code: nothing to say when no session was written, or when it only printed an answer', () => {
  const env = tempEnv();
  try {
    const cwd = path.join(env.HOME, 'project');
    assert.equal(resumeHint({ agent: 'claude', args: [], env, cwd, sessionId: ID }), null, 'opened and left: no session file');
    claudeSession(env, cwd, ID);
    assert.equal(resumeHint({ agent: 'claude', args: ['-p', 'say hi'], env, cwd }), null, 'print mode is a script, not a session to come back to');
    assert.equal(resumeHint({ agent: 'claude', args: ['--print', 'say hi'], env, cwd }), null);
    assert.equal(resumeHint({ agent: 'claude', args: ['--version'], env, cwd }), null);
    assert.equal(resumeHint({ agent: 'claude', args: ['mcp', 'list'], env, cwd }), null, 'a subcommand, no id: nothing to name');
  } finally {
    cleanup(env);
  }
});

// Review of !1876 (29 Nov 2026): the Codex line named the newest rollout of the day, which can
// be another terminal's session. Codex's own picker always shows the right one.
test('Codex: the line names Codex\'s own picker through hyai, never an id it could get wrong', () => {
  const env = tempEnv();
  try {
    const day = path.join(env.HOME, '.codex', 'sessions', '2026', '11', '29');
    fs.mkdirSync(day, { recursive: true });
    fs.writeFileSync(path.join(day, `rollout-2026-11-29T09-00-00-${OTHER}.jsonl`), '{}\n');
    const line = resumeHint({ agent: 'codex', args: [], env, cwd: env.HOME });
    assert.match(line, /hyai run codex resume {3}\(pick it from the list; a plain "codex resume" starts without the router\)$/);
    assert.ok(!line.includes(OTHER));
    assert.equal(resumeHint({ agent: 'codex', args: ['exec', 'fix it'], env, cwd: env.HOME }), null, 'codex exec is a script');
    assert.equal(resumeHint({ agent: 'codex', args: ['login'], env, cwd: env.HOME }), null);
    assert.equal(resumeHint({ agent: 'codex', args: ['--version'], env, cwd: env.HOME }), null);
  } finally {
    cleanup(env);
  }
});

test('an agent hyai has no resume line for gets none', () => {
  const env = tempEnv();
  try {
    assert.equal(resumeHint({ agent: 'opencode', args: [], env, cwd: env.HOME, startedAt: Date.now() }), null);
    assert.equal(resumeHint({ agent: 't3', args: [], env, cwd: env.HOME, startedAt: Date.now() }), null);
  } finally {
    cleanup(env);
  }
});

function fakeClaude(env) {
  const bin = path.join(env.HOME, 'bin', 'claude');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
  return bin;
}

/** A spawn stand-in for Claude Code: it writes its session file, as the real one does, and exits. */
function claudeThatWrites(env, cwd, id) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      const at = args.indexOf('--session-id');
      const written = id === true ? args[at + 1] : id;
      if (written) claudeSession(env, cwd, written, { mtime: new Date(Date.now() + 2000) });
      child.emit('exit', 0, null);
    });
    return child;
  };
  return { calls, spawnImpl };
}

test('hyai run claude prints its own resume line when Claude Code exits', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeClaude(env);
    const cwd = path.join(env.HOME, 'project');
    const { spawnImpl } = claudeThatWrites(env, cwd, true);
    const err = sink();
    assert.equal(await run(['claude'], { env, err, spawnImpl, cwd }), 0);
    const lines = err.text().trim().split('\n');
    assert.match(lines[lines.length - 1], /^hyai code: .*hyai run claude --resume [0-9a-f-]{36} /, 'the last thing on the screen');

    // Left without a session: nothing more to say.
    const quiet = sink();
    assert.equal(await run(['claude'], { env, err: quiet, spawnImpl: claudeThatWrites(env, path.join(env.HOME, 'other'), null).spawnImpl, cwd: path.join(env.HOME, 'other') }), 0);
    assert.doesNotMatch(quiet.text(), /--resume/);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('hyai run claude --resume <id> and --continue reach Claude Code as typed, on the router', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeClaude(env);
    const cwd = path.join(env.HOME, 'project');
    for (const typed of [['--resume', ID], ['-r', ID], ['--continue'], ['-c'], ['--resume', ID, '--fork-session']]) {
      const { calls, spawnImpl } = claudeThatWrites(env, cwd, ID);
      await run(['claude', ...typed], { env, err: sink(), spawnImpl, cwd });
      const { args, options } = calls[0];
      assert.deepEqual(args.slice(-typed.length), typed, `${typed.join(' ')} is passed through`);
      assert.equal(args[0], '--settings', 'with the router\'s models in /model, so the session model can be restored');
      assert.equal(options.env.ANTHROPIC_AUTH_TOKEN, FAKE_KEY);
      assert.ok(options.env.ANTHROPIC_BASE_URL.startsWith('http://127.0.0.1'));
    }
    // The session id is a value, never mistaken for a model or an option of hyai's own.
    assert.equal(claude.modelArg(['--resume', ID]), null);
  } finally {
    cleanup(env);
    await router.close();
  }
});

// Review of !1876 (29 Nov 2026): the line named the newest session file written since the
// launch. With two Claude Code sessions open in one folder that is the other terminal's
// session as often as not, and for Codex the folder was not looked at at all.
//
// Measured on Claude Code 2.1.332 against a stand-in router: `--session-id <uuid>` names the
// session file; `--resume <id>` keeps writing to that same file; `--session-id` together with
// `--resume` or `--continue` is refused ("also needs --fork-session").
test('a fresh Claude Code launch is given its session id by hyai, and nothing else is', () => {
  const made = () => ID;
  assert.deepEqual(launchSession('claude', [], made), { args: ['--session-id', ID], id: ID });
  assert.deepEqual(launchSession('claude', ['--model', 'a/b'], made), { args: ['--session-id', ID, '--model', 'a/b'], id: ID });
  // Claude Code refuses a session id next to these, or they are no session at all
  for (const typed of [['--resume', OTHER], ['-r'], ['--continue'], ['-c'], ['--fork-session'], ['-p', 'hi'], ['--print', 'hi'], ['--version'], ['--help']]) {
    assert.deepEqual(launchSession('claude', typed, made).args, typed, typed.join(' '));
  }
  // a first word that is not an option may be a subcommand (claude mcp list): left alone
  assert.deepEqual(launchSession('claude', ['mcp', 'list'], made), { args: ['mcp', 'list'], id: null });
  assert.deepEqual(launchSession('claude', ['fix the test'], made), { args: ['fix the test'], id: null });
  // an id the person gave is theirs, and is the one to print
  assert.deepEqual(launchSession('claude', ['--session-id', OTHER], made), { args: ['--session-id', OTHER], id: OTHER });
  assert.deepEqual(launchSession('claude', [`--session-id=${OTHER}`], made), { args: [`--session-id=${OTHER}`], id: OTHER });
  // other agents get nothing
  assert.deepEqual(launchSession('codex', [], made), { args: [], id: null });
  assert.deepEqual(launchSession('opencode', [], made), { args: [], id: null });
});

test('two Claude Code sessions in one folder: the line names this launch\'s session, not the newest file', () => {
  const env = tempEnv();
  try {
    const cwd = path.join(env.HOME, 'project');
    claudeSession(env, cwd, ID);
    claudeSession(env, cwd, OTHER); // the other terminal, still writing
    assert.match(resumeHint({ agent: 'claude', args: [], env, cwd, sessionId: ID }), new RegExp(`hyai run claude --resume ${ID} `));

    // resumed by id: Claude Code keeps writing to that session
    assert.match(resumeHint({ agent: 'claude', args: ['--resume', ID], env, cwd }), new RegExp(`hyai run claude --resume ${ID} `));
    assert.match(resumeHint({ agent: 'claude', args: ['-r', ID], env, cwd }), new RegExp(`hyai run claude --resume ${ID} `));

    // no id to go on (--continue, a copy with --fork-session): Claude Code's picker, no id
    for (const typed of [['--continue'], ['--resume', ID, '--fork-session']]) {
      const line = resumeHint({ agent: 'claude', args: typed, env, cwd });
      assert.match(line, /hyai run claude --resume {3}\(pick it from the list/, typed.join(' '));
      assert.ok(!line.includes(ID) && !line.includes(OTHER), 'no id is better than the wrong id');
    }
  } finally {
    cleanup(env);
  }
});

test('hyai run claude starts Claude Code with a session id of its own and prints that one, whatever else is written meanwhile', async () => {
  const router = await mockRouter();
  const env = tempEnv({ HYAI_BASE_URL: router.baseUrl, HYAI_API_KEY: FAKE_KEY });
  try {
    env.HYAI_AGENT_BIN = fakeClaude(env);
    const cwd = path.join(env.HOME, 'project');
    const { calls, spawnImpl } = claudeThatWrites(env, cwd, true);
    claudeSession(env, cwd, OTHER, { mtime: new Date(Date.now() + 60_000) }); // another terminal, newer
    const err = sink();
    assert.equal(await run(['claude'], { env, err, spawnImpl, cwd }), 0);
    const at = calls[0].args.indexOf('--session-id');
    assert.ok(at >= 0, calls[0].args.join(' '));
    const given = calls[0].args[at + 1];
    assert.match(given, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const lines = err.text().trim().split('\n');
    assert.match(lines[lines.length - 1], new RegExp(`hyai run claude --resume ${given} `));
    assert.doesNotMatch(err.text(), new RegExp(OTHER));
  } finally {
    cleanup(env);
    await router.close();
  }
});

// 29 Nov 2026: Hermes printed its own resume line, which starts without the router. An
// agent's adapter may say its own line; hyai prints it like the others.
test('an adapter that says how to resume its agent gets its line printed', () => {
  const env = tempEnv();
  try {
    const adapter = { resumeHint: ({ args }) => (args.includes('--version') ? null : 'to come back to this session on the router, run: hyai run hermes --resume latest') };
    assert.equal(resumeHint({ agent: 'hermes', adapter, args: [], env, cwd: env.HOME }), 'to come back to this session on the router, run: hyai run hermes --resume latest');
    assert.equal(resumeHint({ agent: 'hermes', adapter, args: ['--version'], env, cwd: env.HOME }), null);
    assert.equal(resumeHint({ agent: 'opencode', adapter: {}, args: [], env, cwd: env.HOME }), null, 'an adapter without one: no line');
  } finally {
    cleanup(env);
  }
});
