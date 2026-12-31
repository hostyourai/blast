import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { lastPhrase, readSession } from '../src/commands/last.js';
import { main } from '../src/cli.js';
import { withBudgets } from '../src/budget.js';
import { isClaudeModel } from '../src/adapters/claude.js';
import { cleanup, sink, tempEnv } from './helpers.js';

// 12 Nov 2026: the status line showed the key's last request, from another session
// (an Opus 429), instead of the model Autopilot chose in this session.
test('the status line names the model Autopilot chose', () => {
  assert.equal(lastPhrase({ model: 'mistral-small-4-119b', status: 200, chosen_by: 'autopilot' }), 'Autopilot → mistral-small-4-119b');
  assert.equal(lastPhrase({ model: 'glm', status: 200, chosen_by: 'route', step: 2 }), 'glm · route step 2');
  assert.equal(lastPhrase({ model: null, status: 429 }), 'no answer (429)');
});

test('the session comes from the JSON Claude Code hands the status line', async () => {
  assert.equal(await readSession(Readable.from(['{"session_id":"d51f8e3f-f249-4bff-9c10-7838863a21b9","model":{}}'])), 'd51f8e3f-f249-4bff-9c10-7838863a21b9');
  assert.equal(await readSession(Readable.from(['not json'])), null);
  assert.equal(await readSession(Readable.from(['{"session_id":"a b/../c"}'])), null);
  assert.equal(await readSession({ isTTY: true }), null);
});

test('the status line reads Claude limits from the snapshot in the local time zone, without a request', async (t) => {
  // Signed in, so a line that asked the router would be seen here.
  const env = tempEnv({ HYAI_API_KEY: 'placeholder', HYAI_BASE_URL: 'https://example.invalid/v1' });
  t.after(() => cleanup(env));
  const now = Date.UTC(2026, 11, 18, 10, 0);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const reading = {
    week: { used_pct: 68, passed_pct: 40, resets_ms: Date.UTC(2026, 11, 21, 9, 0), read_ms: now - 60000 },
    session: { used_pct: 12, passed_pct: 5, resets_ms: Date.UTC(2026, 11, 18, 14, 0), read_ms: now - 60000 },
    limit: null,
  };
  async function lineFor(limits) {
    const account = { model_budgets: [], claude_limits: limits };
    const launch = await withBudgets({ agent: 'claude', main: 'claude-opus-5-6', models: [], me: account, err: sink(),
      readAt: now, cacheDir: env.HOME, baseUrl: 'https://example.invalid/v1',
      fetchImpl: async () => { throw new Error('redraw must not fetch'); }, ownModel: isClaudeModel }, () => ({ env: {} }));
    const out = sink();
    let fetched = 0;
    const code = await main(['last', '--line'], {
      env: { ...env, HYAI_BUDGET_FILE: launch.env.HYAI_BUDGET_FILE, TZ: 'Europe/Amsterdam' },
      out,
      now: () => now,
      fetchImpl: async () => { fetched += 1; throw new Error('no request'); },
      stdin: Readable.from([JSON.stringify({ model: { id: 'claude-opus-5-6' } })]),
    });
    launch.cleanup?.();
    assert.equal(code, 0);
    assert.equal(fetched, 0);
    return out.text();
  }
  assert.equal(await lineFor(null), '\n');
  assert.equal(await lineFor(reading), 'Claude week 68% used, resets Mon 10:00\n');
  assert.equal(await lineFor({ ...reading, session: { ...reading.session, used_pct: 91 } }), 'Claude session 91% used, resets 15:00\n');
  assert.equal(await lineFor({ week: null, session: null, limit: { until_ms: Date.UTC(2026, 11, 21, 9, 0), to: 'zai-org/GLM-5.3', model: null } }),
    'Claude limit reached, now on GLM 5.3, Claude back Mon 10:00\n');
});
