import test from 'node:test';
import assert from 'node:assert/strict';
import { routerOf, autopilotLabel } from '../src/models.js';
import { chooseForSession, planSession } from '../src/session.js';
import { buildConfig } from '../src/adapters/opencode.js';
import { loadSettings } from '../src/settings.js';

// 22 Oct 2026: a broad key lists every model, a key of a team with a router
// gets one row (hyai/auto with `router`) and always runs on that router.

const routerRows = [{ id: 'hyai/auto', available: true, autopilot: true, display_name: 'Acme', router: { id: 'rtr_1', name: 'Acme' } }];
const broadRows = [
  { id: 'hyai/auto', available: true },
  { id: 'zai-org/GLM-5.3', available: true, supports_tools: true, pricing: { input_per_million: 1 } },
];

test('a team router key starts on its router, whatever model is set', () => {
  assert.deepEqual(routerOf(routerRows), { id: 'rtr_1', name: 'Acme', available: true, reason: null });
  const plan = chooseForSession(routerRows, { model: 'zai-org/GLM-5.3', small_model: null });
  assert.equal(plan.main.id, 'hyai/auto');
  assert.equal(plan.small.id, 'hyai/auto');
  assert.match(plan.main.reason, /route \(Acme\)/);
});

test('a broad key has no router and picks from every model', () => {
  assert.equal(routerOf(broadRows), null);
  const plan = chooseForSession(broadRows, { model: null, small_model: null });
  assert.equal(plan.router, null);
  assert.equal(plan.main.id, 'zai-org/GLM-5.3');
  assert.equal(autopilotLabel(broadRows[0]), 'Autopilot');
});

test('the picker names the router, not HostYourAI or Autopilot, and the prompt line does not say it twice', () => {
  const config = buildConfig({ baseUrl: 'https://acme.route.example/v1', models: [], autopilot: routerRows[0], kind: 'own', model: 'hyai/auto', smallModel: 'hyai/auto' });
  const provider = config.provider.hostyourai;
  // OpenCode shows "<model> <provider>" under the prompt: "Acme Router", not "Acme Acme".
  assert.equal(provider.name, 'Router');
  assert.equal(provider.models['hyai/auto'].name, 'Acme');
  const own = buildConfig({ baseUrl: 'https://x.example/v1', models: [], autopilot: broadRows[0], kind: 'own', model: 'hyai/auto', smallModel: 'hyai/auto' });
  assert.equal(own.provider.hostyourai.name, 'Your router');
});

test('a plan made with the sign-in a launch read uses that read, and reads no key itself', async () => {
  const asked = [];
  const fetchImpl = async (url, init) => { asked.push({ url: String(url), auth: init.headers.Authorization || init.headers.authorization }); return { ok: true, status: 200, json: async () => ({ data: broadRows }) }; };
  // No key anywhere in this environment: a read of its own would stop with "not signed in".
  const env = { HOME: '/nonexistent-hyai-test', XDG_CONFIG_HOME: '/nonexistent-hyai-test', HYAI_KEYSTORE: 'file' };
  await assert.rejects(planSession({ env, fetchImpl }));
  const signIn = { settings: { ...loadSettings(env), base_url: 'https://hostyourai.com/api/v1' }, key: 'hyai-rt-abcdefghijkl', source: 'env' };
  const plan = await planSession({ env, fetchImpl, signIn });
  assert.equal(plan.key, signIn.key);
  assert.equal(plan.keySource, 'env');
  assert.equal(plan.settings, signIn.settings);
  assert.deepEqual(asked, [{ url: 'https://hostyourai.com/api/v1/models', auth: `Bearer ${signIn.key}` }]);
});

test('hyai code never sends a key to the other kind of router', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, status: 200, json: async () => ({ data: broadRows }) }; };
  const base = { HOME: '/nonexistent-hyai-test', XDG_CONFIG_HOME: '/nonexistent-hyai-test', HYAI_KEYSTORE: 'file' };
  await assert.rejects(planSession({ env: { ...base, HYAI_API_KEY: 'hyr-abcdefghijklmnop' }, fetchImpl }), /own router \(hyr-\)/);
  await assert.rejects(planSession({ env: { ...base, HYAI_API_KEY: 'hyai-rt-abcdefghijkl', HYAI_BASE_URL: 'https://acme.route.example' }, fetchImpl }), /HostYourAI key/);
  assert.equal(calls, 0);
});

test('a router that cannot serve the key stops hyai code with the reason', async () => {
  const down = [{ ...routerRows[0], available: false, unavailable_reason: 'router Acme has no step this key can use; ask its admin to fix the route' }];
  const plan = chooseForSession(down, { model: null, small_model: null });
  assert.equal(plan.router.name, 'Acme');
  assert.equal(plan.main, null);
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ data: down }) });
  const env = { HOME: '/nonexistent', HYAI_CONFIG_DIR: '/nonexistent/hyai', HYAI_API_KEY: 'hyr-abcdefghijklmnop', HYAI_BASE_URL: 'https://acme.route.example' };
  await assert.rejects(planSession({ env, fetchImpl }), /Router Acme cannot answer for this key right now: no step of its route is usable with this key\. Nothing was sent/);
});

test('hyai login on a router key names the router, not a model count', async () => {
  const { login } = await import('../src/commands/login.js');
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hyai-login-'));
  const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), HYAI_KEYSTORE: 'file' };
  let text = '';
  const out = { write: (s) => { text += s; } };
  const fetchImpl = async () => new Response(JSON.stringify({ data: routerRows }), { status: 200 });
  try {
    assert.equal(await login(['--router', 'https://acme.route.example'], { env, out, ask: async () => 'hyr-abcdefghijklmnop', fetchImpl, interactive: false }), 0);
    assert.match(text, /This key follows its team's route \(Acme\)\. Start with: hyai code/);
    assert.doesNotMatch(text, /models are usable/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('on a model list the Autopilot entry is called Autopilot, not the list name', () => {
  assert.equal(autopilotLabel({ id: 'hyai/auto', router: { id: 'r1', name: 'Team models', mode: 'list' } }), 'Autopilot');
  assert.equal(autopilotLabel({ id: 'hyai/auto', router: { id: 'r1', name: 'Team route', mode: 'route' } }), 'Team route');
  // On a list the models are the team's own picks, so the picker groups them under the list's name.
  const list = buildConfig({ baseUrl: 'https://x.example/v1', models: [], autopilot: { id: 'hyai/auto', router: { id: 'r1', name: 'Team models', mode: 'list' } }, kind: 'own', model: 'hyai/auto', smallModel: 'hyai/auto' });
  assert.equal(list.provider.hostyourai.name, 'Team models');
});
