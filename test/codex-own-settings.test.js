import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as codex from '../src/adapters/codex.js';

// 25 Dec 2026, walked on Codex CLI 0.180.0: in a session started here, /model and Enter makes
// Codex save the router's model (and the effort picked with it) as the default in the person's
// own config.toml. Plain `codex` on the own login does not have that model, so it fails on every
// request until the line is changed back. A customer asked exactly that on 24 Dec: "does this
// break my Codex, can I go back to normal?". The session leaves those two lines as it found them.

const SEAT = 'deepseek-ai/DeepSeek-V4.1-Flash-1214';
const BASE = 'http://127.0.0.1:1/v1';
const REST = '\n[projects."/work/app"]\ntrust_level = "trusted"\n';

function home(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-own-'));
  const codexHome = path.join(dir, '.codex');
  fs.mkdirSync(codexHome);
  const file = path.join(codexHome, 'config.toml');
  if (text !== null) fs.writeFileSync(file, text, { mode: 0o600 });
  return { dir, file, env: { HOME: dir, CODEX_HOME: codexHome } };
}

function launch(env, extra = {}) {
  return codex.prepareLaunch({
    bin: '/bin/codex', key: 'relay-token', env, readBundled: () => null,
    config: { baseUrl: BASE, model: SEAT, models: [{ id: SEAT }] }, ...extra,
  });
}

const said = () => {
  const lines = [];
  return { lines, write: (text) => lines.push(String(text)) };
};

test('a model saved by /model in the session goes back to what the person had', () => {
  const before = `model = "gpt-6.3-astra"\nmodel_reasoning_effort = "medium"\n${REST}`;
  const h = home(before);
  try {
    const l = launch(h.env);
    assert.equal(typeof l.cleanup, 'function', 'the launch has a step for after the agent');
    // What Codex 0.180.0 wrote on /model, Enter: both lines changed in place, a table of its own added.
    fs.writeFileSync(h.file, `model = "${SEAT}"\nmodel_reasoning_effort = "high"\n${REST}\n[tui]\nscreen_reader_detection_done = true\n`);
    const err = said();
    l.cleanup(err);
    assert.equal(fs.readFileSync(h.file, 'utf8'), `${before}\n[tui]\nscreen_reader_detection_done = true\n`, 'only the two lines go back, the rest is Codex\'s');
    assert.equal(err.lines.length, 1);
    assert.match(err.lines[0], /^hyai code: /);
    assert.ok(err.lines[0].includes(SEAT) && err.lines[0].includes('gpt-6.3-astra'), err.lines[0]);
    assert.match(err.lines[0], /plain codex starts as before/);
    assert.equal(fs.statSync(h.file).mode & 0o777, 0o600, 'the file stays the person\'s alone');
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('no model line before: the lines Codex added are taken out again', () => {
  const before = `approvals_reviewer = "user"\n${REST}`;
  const h = home(before);
  try {
    const l = launch(h.env);
    fs.writeFileSync(h.file, `model = "${SEAT}"\nmodel_reasoning_effort = "high"\napprovals_reviewer = "user"\n${REST}`);
    const err = said();
    l.cleanup(err);
    assert.equal(fs.readFileSync(h.file, 'utf8'), before);
    assert.match(err.lines[0], /Codex's own default/);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('no settings file before: the model does not stay in the one Codex made', () => {
  const h = home(null);
  try {
    const l = launch(h.env);
    fs.writeFileSync(h.file, `model = "${SEAT}"\nmodel_reasoning_effort = "low"\n${REST}`);
    l.cleanup(said());
    assert.equal(fs.readFileSync(h.file, 'utf8'), REST);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('nothing saved in the session: the file is not written at all', () => {
  const before = `model = "gpt-6.3-astra"\nmodel_reasoning_effort = "xhigh"\n${REST}`;
  const h = home(before);
  try {
    const l = launch(h.env);
    const at = fs.statSync(h.file).mtimeMs;
    const err = said();
    l.cleanup(err);
    assert.equal(fs.readFileSync(h.file, 'utf8'), before);
    assert.equal(fs.statSync(h.file).mtimeMs, at);
    assert.deepEqual(err.lines, []);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('a model of the person\'s own login chosen meanwhile stays', () => {
  const h = home(`model = "gpt-6.3-astra"\n${REST}`);
  try {
    const l = launch(h.env);
    const theirs = `model = "gpt-6.2-sol"\nmodel_reasoning_effort = "low"\n${REST}`;
    fs.writeFileSync(h.file, theirs);
    const err = said();
    l.cleanup(err);
    assert.equal(fs.readFileSync(h.file, 'utf8'), theirs);
    assert.deepEqual(err.lines, []);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('a provider of the person\'s own in the settings: the router model there is theirs, it stays', () => {
  // A seat used in the person's own Codex without a session started here (README, own client).
  const own = `model = "${SEAT}"\nmodel_provider = "hostyourai"\n\n[model_providers.hostyourai]\nbase_url = "https://hostyourai.com/api/v1"\n`;
  const h = home(own);
  try {
    const l = launch(h.env);
    const err = said();
    l.cleanup(err);
    assert.equal(fs.readFileSync(h.file, 'utf8'), own);
    assert.deepEqual(err.lines, []);
    assert.ok(!l.notes.some((n) => /Plain codex/.test(n)), 'and no line about plain codex: it runs on that provider');
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('a model line inside a table is not the default and is never touched', () => {
  const before = `model = "gpt-6.3-astra"\n\n[profiles.fast]\nmodel = "${SEAT}"\nmodel_reasoning_effort = "low"\n`;
  const h = home(before);
  try {
    const l = launch(h.env);
    l.cleanup(said());
    assert.equal(fs.readFileSync(h.file, 'utf8'), before);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('settings kept as a link (dotfiles): the link stays a link, its target gets the lines back', () => {
  const before = `model = "gpt-6.3-astra"\n${REST}`;
  const h = home(null);
  try {
    const target = path.join(h.dir, 'dotfiles-codex.toml');
    fs.writeFileSync(target, before);
    fs.symlinkSync(target, h.file);
    const l = launch(h.env);
    fs.writeFileSync(target, `model = "${SEAT}"\nmodel_reasoning_effort = "high"\n${REST}`);
    l.cleanup(said());
    assert.ok(fs.lstatSync(h.file).isSymbolicLink());
    assert.equal(fs.readFileSync(target, 'utf8'), before);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('a settings file that is gone or unreadable afterwards never stops the launch from ending', () => {
  const h = home(`model = "gpt-6.3-astra"\n`);
  try {
    const l = launch(h.env);
    fs.rmSync(h.file);
    assert.doesNotThrow(() => l.cleanup(said()));
    assert.doesNotThrow(() => l.cleanup());
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('a model left behind by an earlier session, with an own login: one line says how to get plain codex back', () => {
  const h = home(`model = "${SEAT}"\nmodel_reasoning_effort = "high"\n${REST}`);
  try {
    assert.ok(!launch(h.env).notes.some((n) => /Plain codex/.test(n)), 'without an own login plain codex is not in use: no line');
    fs.writeFileSync(path.join(h.env.CODEX_HOME, 'auth.json'), '{}');
    const note = launch(h.env).notes.find((n) => /Plain codex/.test(n));
    assert.ok(note, 'the line is there');
    assert.ok(note.includes(SEAT) && note.includes('codex -m'), note);
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});

test('the step that takes the subagent files away still runs', () => {
  const h = home(`model = "gpt-6.3-astra"\n`);
  try {
    const cache = path.join(h.dir, 'cache');
    const l = launch(h.env, { cacheDir: cache, subagentModels: true });
    assert.equal(typeof l.cleanup, 'function');
    assert.doesNotThrow(() => l.cleanup(said()));
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true });
  }
});
