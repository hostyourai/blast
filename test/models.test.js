import test from 'node:test';
import assert from 'node:assert/strict';
import { agentModels, autopilotRow, chooseModel, chooseSmallModel, isUsableNow, usableModels, slowModelNote } from '../src/models.js';
import { CODING_MODEL_PREFERENCE } from '../src/preferences.js';
import { fixtureRows } from './helpers.js';

const ids = (rows) => rows.map((r) => r.id);

test('usable means warm, per token, not a variant, not dedicated only, and a chat model', () => {
  assert.deepEqual(ids(usableModels(fixtureRows())), [
    'deepseek-ai/DeepSeek-V4.1-Flash',
    'Qwen/Qwen3.8-27B',
    'mistral-small-3.2-24b-instruct-2506',
    'hyai/loes-large',
    'gemma-3-27b-it',
    'acme/custom-coder-7b',
  ]);
});

test('a cold model is never usable, whatever else the row says', () => {
  const row = { id: 'zai-org/GLM-5.3', available: false, pricing: { input_per_million: 1 } };
  assert.equal(isUsableNow(row), false);
  assert.equal(isUsableNow({ ...row, available: 'true' }), false, 'only the boolean true counts');
  assert.equal(isUsableNow({ ...row, available: true }), true);
});

test('a row without a numeric token price is not usable, unless it is the caller\'s own instance', () => {
  const base = { id: 'x/y', available: true };
  assert.equal(isUsableNow({ ...base, pricing: { input_per_million: null } }), false);
  assert.equal(isUsableNow({ ...base, pricing: { input_per_million: '1.10' } }), false);
  assert.equal(isUsableNow({ ...base }), false);
  assert.equal(isUsableNow({ ...base, owned: true, pricing: { input_per_million: null } }), true);
});

test('a modality field wins over the id when the router sends one', () => {
  const row = { id: 'some/model', available: true, pricing: { input_per_million: 1 } };
  assert.equal(usableModels([{ ...row, modality: 'audio->text' }]).length, 0);
  assert.equal(usableModels([{ ...row, modality: 'text->embedding' }]).length, 0);
  assert.equal(usableModels([{ ...row, modality: 'text+image->text' }]).length, 1);
});

test('the agent only gets models that can call tools, without the consumer chat models', () => {
  assert.deepEqual(ids(agentModels(fixtureRows())), [
    'deepseek-ai/DeepSeek-V4.1-Flash',
    'Qwen/Qwen3.8-27B',
    'mistral-small-3.2-24b-instruct-2506',
    'acme/custom-coder-7b',
  ]);
});

test('Autopilot is never in the usable list and is only reported when the router offers it', () => {
  assert.ok(!ids(usableModels(fixtureRows())).includes('hyai/auto'));
  assert.equal(autopilotRow(fixtureRows()).id, 'hyai/auto');
  assert.equal(autopilotRow([{ id: 'hyai/auto', available: false }]), null);
  assert.equal(autopilotRow([]), null);
});

/** The fixture without the caller's own dedicated instance: the shared list only. */
const sharedRows = () => fixtureRows().filter((row) => row.owned !== true);

test('the fixture has an own dedicated instance, and it is chosen before the shared list', () => {
  const choice = chooseModel(agentModels(fixtureRows()));
  assert.equal(choice.id, 'acme/custom-coder-7b');
  assert.match(choice.reason, /own dedicated instance/);
});

test('default: the first preferred model that is warm, skipping a preferred one that is cold', () => {
  // GLM-5.3 heads the preference list but is cold in the fixture.
  assert.equal(CODING_MODEL_PREFERENCE[0], 'zai-org/GLM-5.3');
  const choice = chooseModel(agentModels(sharedRows()));
  assert.equal(choice.id, 'deepseek-ai/DeepSeek-V4.1-Flash');
  assert.match(choice.reason, /preference list/);
});

test('default: the user setting wins while it is usable', () => {
  const choice = chooseModel(agentModels(fixtureRows()), { wanted: 'qwen/qwen3.8-27b' });
  assert.deepEqual(choice, { id: 'Qwen/Qwen3.8-27B', reason: 'your setting' });
});

test('default: a user setting that is not warm is not used, and the reason says so', () => {
  const choice = chooseModel(agentModels(sharedRows()), { wanted: 'zai-org/GLM-5.3' });
  assert.equal(choice.id, 'deepseek-ai/DeepSeek-V4.1-Flash');
  assert.match(choice.reason, /zai-org\/GLM-5\.3 is not usable right now/);
});

test('default: no preferred model warm means the first usable one, with that reason', () => {
  const rows = [{ id: 'someone/new-model', available: true, supports_tools: true, pricing: { input_per_million: 0.5 } }];
  const choice = chooseModel(agentModels(rows));
  assert.equal(choice.id, 'someone/new-model');
  assert.match(choice.reason, /first usable/);
});

test('default: nothing usable gives null, never a cold model', () => {
  const rows = fixtureRows().map((r) => ({ ...r, available: false }));
  assert.equal(chooseModel(agentModels(rows)), null);
  assert.equal(chooseModel(agentModels(rows), { wanted: 'zai-org/GLM-5.3' }), null);
  assert.equal(chooseSmallModel(agentModels(rows)), null);
});

test('Autopilot is chosen only when the user asked for it and the router offers it', () => {
  const models = agentModels(fixtureRows());
  assert.equal(chooseModel(models, { wanted: 'hyai/auto', autopilot: true }).id, 'hyai/auto');
  assert.notEqual(chooseModel(models, { wanted: 'hyai/auto', autopilot: false }).id, 'hyai/auto');
  assert.notEqual(chooseModel(models, { autopilot: true }).id, 'hyai/auto');
});

test('a regular expression in the preference list matches coder variants', () => {
  const rows = [
    { id: 'Qwen/Qwen3.8-27B', available: true, supports_tools: true, pricing: { input_per_million: 0.2 } },
    { id: 'Qwen/Qwen3-Coder-30B-A3B-Instruct', available: true, supports_tools: true, pricing: { input_per_million: 0.2 } },
  ];
  assert.equal(chooseModel(agentModels(rows)).id, 'Qwen/Qwen3-Coder-30B-A3B-Instruct');
});

test('small model: preference list, then the main model, never Autopilot', () => {
  const models = agentModels(fixtureRows());
  assert.equal(chooseSmallModel(models, { mainId: 'deepseek-ai/DeepSeek-V4.1-Flash' }).id, 'mistral-small-3.2-24b-instruct-2506');

  const only = [{ id: 'someone/new-model', available: true, supports_tools: true, pricing: { input_per_million: 0.5 } }, { id: 'someone/other', available: true, supports_tools: true, pricing: { input_per_million: 0.5 } }];
  assert.equal(chooseSmallModel(agentModels(only), { mainId: 'someone/other' }).id, 'someone/other');
  assert.equal(chooseSmallModel(agentModels(only), { mainId: 'hyai/auto' }).id, 'someone/new-model');
  assert.equal(chooseSmallModel(models, { wanted: 'Qwen/Qwen3.8-27B' }).reason, 'your setting');
});

test('a model that calls tools but loops in an agent is listed, not offered to the agent', () => {
  const row = { id: 'llama-3.3-70b-instruct', available: true, supports_tools: true, pricing: { input_per_million: 1.04 } };
  assert.equal(usableModels([row]).length, 1);
  assert.equal(agentModels([row]).length, 0);
});
test('the model that loops is left out under its publisher name too', () => {
  // The platform lists it twice: bare and as meta-llama/Llama-3.3-70B-Instruct. The harness
  // matrix of 22 Nov 2026 ran the second one in Codex: it described the file it never wrote.
  const row = { id: 'meta-llama/Llama-3.3-70B-Instruct', available: true, supports_tools: true, pricing: { input_per_million: 1.04 } };
  assert.equal(usableModels([row]).length, 1, 'still a chat model');
  assert.equal(agentModels([row]).length, 0, 'not offered to a coding agent');
});


test('a row without a tools flag is not offered to the agent: missing is not a pass', () => {
  const row = { id: 'someone/unflagged', available: true, pricing: { input_per_million: 0.5 } };
  assert.equal(usableModels([row]).length, 1);
  assert.equal(agentModels([row]).length, 0);
});

test('a model on your own dedicated instance is usable, also when it only exists as dedicated, and it is chosen first', () => {
  const rows = [
    { id: 'zai-org/GLM-5.3', available: true, supports_tools: true, pricing: { input_per_million: 2.01 } },
    { id: 'someone/big-dedicated-only', available: true, owned: true, dedicated_only: true, supports_tools: true, pricing: { input_per_million: null } },
  ];
  assert.equal(usableModels(rows).length, 2);
  const choice = chooseModel(agentModels(rows));
  assert.equal(choice.id, 'someone/big-dedicated-only');
  assert.match(choice.reason, /own dedicated instance/);
  // Your own setting still wins over your own box.
  assert.equal(chooseModel(agentModels(rows), { wanted: 'zai-org/GLM-5.3' }).id, 'zai-org/GLM-5.3');
  // A dedicated only model that is NOT yours stays out.
  assert.equal(isUsableNow({ id: 'x/y', available: true, dedicated_only: true, pricing: { input_per_million: null } }), false);
});

test('a model on your own provider key is offered to the agent but never chosen for you', () => {
  const rows = [
    { id: 'zai-org/GLM-5.3', available: true, supports_tools: true, pricing: { input_per_million: 2.01 } },
    { id: 'claude-opus-5', available: true, owned: true, own_key: true, supports_tools: true, pricing: { input_per_million: null } },
  ];
  const models = agentModels(rows);
  assert.deepEqual(models.map((m) => m.id), ['zai-org/GLM-5.3', 'claude-opus-5']);
  const choice = chooseModel(models);
  assert.equal(choice.id, 'zai-org/GLM-5.3');
  assert.match(choice.reason, /preference list/);
  // Asking for it by name works.
  assert.equal(chooseModel(models, { wanted: 'claude-opus-5' }).id, 'claude-opus-5');
});

test('a slow chosen model gets a warning that names the fastest one', () => {
  const rows = [
    { id: 'moonshotai/Kimi-K3', display_name: 'Kimi K3', output_tokens_per_second: 47 },
    { id: 'zai-org/GLM-5.3', display_name: 'GLM 5.3', output_tokens_per_second: 193 },
    { id: 'x/unknown' },
  ];
  const note = slowModelNote(rows, 'moonshotai/Kimi-K3');
  assert.match(note, /Kimi K3 is slow here: about 47/);
  assert.match(note, /GLM 5\.3 writes 193 per second/);
  assert.equal(slowModelNote(rows, 'zai-org/GLM-5.3'), null);
  assert.equal(slowModelNote(rows, 'x/unknown'), null, 'an unknown speed is no warning');
});

test('HYAI_BASE_URL takes the same address forms as hyai login --router', async () => {
  const { loadSettings } = await import('../src/settings.js');
  const env = { HOME: '/nonexistent-hyai-home', XDG_CONFIG_HOME: '/nonexistent-hyai-home/c' };
  assert.equal(loadSettings({ ...env, HYAI_BASE_URL: 'https://acme.route.hostyourai.com' }).base_url, 'https://acme.route.hostyourai.com/v1');
  assert.equal(loadSettings({ ...env, HYAI_BASE_URL: 'http://127.0.0.1:4000/v1/' }).base_url, 'http://127.0.0.1:4000/v1');
});
