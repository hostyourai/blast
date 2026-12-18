import { test } from 'node:test';
import assert from 'node:assert/strict';
import { terminalText, cleanRouterText } from '../src/format.js';
import { fetchAccess, fetchModels } from '../src/router.js';
import { fetchAccount } from '../src/account.js';
import { models } from '../src/commands/models.js';
import { FAKE_KEY, cleanup, fixtureRows, mockRouter, sink, tempEnv } from './helpers.js';

// Text from a router ends up in a terminal: model ids and names, a route's name, an account's
// name. A router (or a team admin naming a route) must not be able to send escape sequences that
// recolour the screen, hide text, retitle the window or write to the clipboard (OSC 52).

const ESC = '\u001b';
const OSC52 = `${ESC}]52;c;ZWNobyBoaQ==\u0007`;
const CLEAR = `${ESC}[2J${ESC}[H`;
const BIDI = '‮';

const hasControl = (text) => /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/.test(text);

test('terminalText drops escape sequences, control characters and bidi overrides', () => {
  assert.equal(terminalText(`GLM${OSC52} 5.3`), 'GLM 5.3');
  assert.equal(terminalText(`${CLEAR}Kimi`), 'Kimi');
  assert.equal(terminalText(`evil${BIDI}txt.js`), 'eviltxt.js');
  assert.equal(terminalText(`a\r\nb\tc`), 'abc');
  assert.equal(terminalText('Qwen3.5 397B · 120 tok/s'), 'Qwen3.5 397B · 120 tok/s');
  assert.equal(terminalText(null), '');
});

test('cleanRouterText cleans every string in a router answer, keeps the shape', () => {
  const body = { data: [{ id: `a${ESC}[31m/b`, n: 3, ok: true, tags: [`x${BIDI}`], router: { name: `R${OSC52}` } }] };
  assert.deepEqual(cleanRouterText(body), { data: [{ id: 'a/b', n: 3, ok: true, tags: ['x'], router: { name: 'R' } }] });
});

test('fetchModels hands back router rows without escape sequences', async () => {
  const rows = fixtureRows().map((r) => ({ ...r, display_name: `${r.display_name || r.id}${OSC52}${CLEAR}` }));
  const router = await mockRouter({ rows });
  try {
    const got = await fetchModels(router.baseUrl, FAKE_KEY);
    assert.ok(got.length > 0);
    for (const row of got) assert.equal(hasControl(row.display_name), false, row.id);
  } finally {
    await router.close();
  }
});

test('hyai models prints no escape sequence a router sent', async () => {
  const rows = fixtureRows().map((r) => ({ ...r, display_name: `${r.display_name || r.id}${OSC52}` }));
  const router = await mockRouter({ rows });
  const env = tempEnv({ HYAI_API_KEY: FAKE_KEY, HYAI_BASE_URL: router.baseUrl });
  try {
    const out = sink();
    await models([], { env, out });
    assert.ok(out.text().includes('Usable right now'));
    assert.equal(out.text().includes(ESC), false);
  } finally {
    cleanup(env);
    await router.close();
  }
});

test('the route name and the account a team router reports are cleaned too', async () => {
  const key = 'hyr-test-not-a-real-key-0000000000';
  const me = {
    user: { name: `Ada${CLEAR}` },
    teams: [{ name: 'Eng', role: 'owner', router: `Route${OSC52}` }],
    keys: [{ name: `laptop${BIDI}`, prefix: 'hyr-Ab', access: { team: 'Eng', router: `Route${OSC52}`, seat: 'route' } }],
  };
  const router = await mockRouter({ prefix: '/v1', acceptKey: key, me });
  try {
    const access = await fetchAccess(router.baseUrl, key);
    assert.equal(access.router, 'Route');
    const account = await fetchAccount(router.baseUrl, key);
    assert.equal(account.user, 'Ada');
    assert.equal(account.route, 'Route');
    assert.equal(account.key.name, 'laptop');
  } finally {
    await router.close();
  }
});
