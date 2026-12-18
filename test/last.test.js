import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { lastPhrase, readSession } from '../src/commands/last.js';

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
