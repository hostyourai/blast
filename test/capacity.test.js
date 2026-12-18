import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { capacity, EXIT, describeCapacity, parseArgs, pollTimeoutMs, USAGE } from '../src/commands/capacity.js';
import { HELP } from '../src/commands/help.js';
import { main } from '../src/cli.js';
import { UserError } from '../src/errors.js';
import { cleanup, sink, tempEnv } from './helpers.js';

const OWN_KEY = 'hyr-REPLACE_ME_PLACEHOLDER';

/** One box of `GET /api/usage/capacity/now` (hyai-route), as the router answers it. */
function box(verdict, over = {}) {
  return {
    machine: 'box:hyai:1234',
    models: ['nvidia/GLM-5.3-NVFP4'],
    verdict,
    reason: '2 running, nothing waiting, KV cache 18% in use.',
    in_overall: true,
    live: { state: 'read', reason: null, engine: 'sglang', running: 2, waiting: 0, cache_use: 0.18, at_ms: 1 },
    ...over,
  };
}
const answer = (verdict, boxes = [box(verdict)], extra = {}) => ({ at_ms: 1, verdict, boxes, trace_id: '0af7651916cd43dd8448eb211c80319c', ...extra });
const noMatch = () => answer('unknown', [], { reason_code: 'no_match', reason: 'No own GPU box matches this model or machine: check the id. Do not take this as room.' });

/** A router that answers the capacity question with the next body in `replies` (the last one repeats). */
async function capacityRouter(replies, prefix = '') {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization || null });
    res.setHeader('content-type', 'application/json');
    const next = replies.length > 1 ? replies.shift() : replies[0];
    res.writeHead(next.status || 200);
    res.end(JSON.stringify(next.body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { baseUrl: `http://127.0.0.1:${port}${prefix}/v1`, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function run(args, replies, extra = {}, prefix = '') {
  const router = await capacityRouter(replies, prefix);
  const env = tempEnv({ HYAI_API_KEY: OWN_KEY, HYAI_BASE_URL: router.baseUrl });
  const out = sink();
  const err = sink();
  const slept = [];
  try {
    const code = await capacity(args, { env, out, err, sleep: async (ms) => { slept.push(ms); }, ...extra });
    return { code, out: out.text(), err: err.text(), seen: router.seen, slept };
  } finally {
    await router.close();
    cleanup(env);
  }
}

/** 30 Nov 2026: the human text is measured figures only, no verdict and no line on how full the box is. */
const VERDICT_WORDS = /\b(room|busy|full|unknown|none|in use)\b/i;

test('hyai capacity prints the box and its figures; what was not measured says so', async () => {
  const r = await run([], [{ body: answer('room') }]);
  assert.equal(r.code, 0);
  assert.equal(r.seen.length, 1);
  assert.equal(r.seen[0].url, '/api/usage/capacity/now');
  assert.equal(r.seen[0].authorization, `Bearer ${OWN_KEY}`);
  assert.equal(r.out, [
    'box        box:hyai:1234 (nvidia/GLM-5.3-NVFP4)',
    'now        2 running, 0 waiting, KV cache 18%',
    'last min   not measured yet',
    'quiet box  not measured yet',
    'ceiling    not measured yet',
    'new now    not measured yet',
    '',
  ].join('\n'));
});

/** A box with what the router measured from its own rows (hyai-route, 29 Nov 2026). */
function measuredBox(over = {}) {
  return box('room', {
    reason: '18 running, nothing waiting, KV cache 50% in use. Room for about 6 more requests at once before first token or speed slows past twice the quiet box (ceiling 24, measured over 7 days). A new request now: first token about 1.5 s, about 90 tokens/s.',
    live: { state: 'read', reason: null, engine: 'sglang', running: 18, waiting: 0, cache_use: 0.5, kv_tokens: 1400000, at_ms: 1 },
    in_use_pct: 75,
    in_use_of: 'ceiling',
    room_for: 6,
    expected: { at_once: '17-32', most: 24, requests: 720, ttft_p50_ms: 1500, ttft_p90_ms: 1500, tokens_per_s_p50: 90 },
    measured: { days: 7, requests: 2430, ceiling: 24, quiet: { at_once: '1', most: 1, requests: 30, ttft_p50_ms: 1000, ttft_p90_ms: 1000, tokens_per_s_p50: 150 }, slowed_at: { at_once: '33-64', most: 40 }, now: { requests: 6, ttft_p50_ms: 1400, ttft_p90_ms: 1400, tokens_per_s_p50: 92 } },
    ...over,
  });
}

test('a measured box: every line a figure, no verdict sentence', () => {
  const text = describeCapacity(answer('room', [measuredBox()]));
  assert.equal(text, [
    'box        box:hyai:1234 (nvidia/GLM-5.3-NVFP4)',
    'now        18 running, 0 waiting, KV cache 50%',
    'last min   first token 1.4 s, 92 tokens/s per request',
    'quiet box  first token 1.0 s, 150 tokens/s per request',
    'ceiling    24 at once (7 days)',
    'new now    first token about 1.5 s, about 90 tokens/s',
  ].join('\n'));
  assert.doesNotMatch(text, VERDICT_WORDS);
});

test('a thin history: the lines without a figure say not measured yet, never an estimate', () => {
  const text = describeCapacity(answer('room', [measuredBox({
    in_use_pct: 20, in_use_of: 'kv_cache', room_for: null, expected: null,
    measured: { days: 7, requests: 12, ceiling: null, quiet: null, slowed_at: null, now: { requests: 2, ttft_p50_ms: null, ttft_p90_ms: null, tokens_per_s_p50: null } },
  })]));
  assert.deepEqual(text.split('\n').slice(2), [
    'last min   not measured yet',
    'quiet box  not measured yet',
    'ceiling    not measured yet',
    'new now    not measured yet',
  ]);
  assert.doesNotMatch(text, VERDICT_WORDS);
});

// Review of !1878 (20): the router's path prefix was dropped.
test('a router behind a path prefix is asked under that prefix', async () => {
  const r = await run([], [{ body: answer('room') }], {}, '/team-a');
  assert.equal(r.seen[0].url, '/team-a/api/usage/capacity/now');
});

test('the exit code tells a script the verdict', async () => {
  assert.deepEqual(EXIT, { room: 0, busy: 10, full: 11, unknown: 12, none: 13 });
  for (const v of ['busy', 'full', 'unknown']) {
    const r = await run([], [{ body: answer(v) }]);
    assert.equal(r.code, EXIT[v], v);
    assert.doesNotMatch(r.out, VERDICT_WORDS, v);
  }
  const none = await run([], [{ body: answer('none', [], { reason_code: 'no_own_box', reason: 'No own GPU box serves this key.' }) }]);
  assert.equal(none.code, 13);
  assert.equal(none.out, 'box        no own GPU box serves this key\n');
});

// Review of !1878 (14): a typo answered "none", exit 13, as if there were nothing to wait for.
test('a model or machine that matches no box is unknown, exit 12, and --wait stops at once', async () => {
  const r = await run(['--model', 'glm-typo'], [{ body: noMatch() }]);
  assert.equal(r.code, EXIT.unknown);
  assert.equal(r.out, 'box        no own GPU box matches this model or machine; check the id\n');
  const w = await run(['--wait', '--model', 'glm-typo'], [{ body: noMatch() }, { body: answer('room') }]);
  assert.equal(w.code, EXIT.unknown);
  assert.equal(w.seen.length, 1, 'waiting cannot fix a typo');
});

test('several boxes: one block of figures per box, a blank line between', () => {
  const second = box('full', { machine: 'endpoint:ep_1', models: ['own-model'], live: { state: 'read', reason: null, engine: 'sglang', running: 1, waiting: 1, cache_use: 0.4, at_ms: 1 } });
  const text = describeCapacity(answer('full', [box('room'), second]));
  const blocks = text.split('\n\n');
  assert.equal(blocks.length, 2);
  assert.match(blocks[0], /^box        box:hyai:1234 \(nvidia\/GLM-5.3-NVFP4\)\nnow        2 running, 0 waiting, KV cache 18%\n/);
  assert.match(blocks[1], /^box        endpoint:ep_1 \(own-model\)\nnow        1 running, 1 waiting, KV cache 40%\n/);
  assert.doesNotMatch(text, VERDICT_WORDS);
});

test('a box that was not read says why', () => {
  const unread = box('unknown', { reason: 'The engine\'s load could not be read (timeout), so nothing is said about room.', live: { state: 'unreadable', reason: 'timeout', at_ms: 1 } });
  const text = describeCapacity(answer('unknown', [unread]));
  assert.match(text, /^now        not read \(timeout\)$/m);
  assert.doesNotMatch(text, VERDICT_WORDS);
});

test('text from the router cannot move the cursor or recolour the terminal', () => {
  const hostile = box('room', { machine: 'box:\u001b[31mred', models: ['m\u0007'], reason: 'fine\u001b[2J' });
  assert.ok(!/[\u0000-\u0009\u000b-\u001f]/.test(describeCapacity(answer('room', [hostile]))));
});

test('--json prints the router\'s answer as it came, and keeps the exit code', async () => {
  const body = answer('busy');
  const r = await run(['--json'], [{ body }]);
  assert.equal(r.code, 10);
  assert.deepEqual(JSON.parse(r.out), body);
});

test('--model and --machine narrow the question; --days and --interval are gone', async () => {
  const r = await run(['--model', 'nvidia/GLM-5.3-NVFP4', '--machine=box:hyai:1234'], [{ body: answer('room') }]);
  assert.equal(r.seen[0].url, '/api/usage/capacity/now?model=nvidia%2FGLM-5.3-NVFP4&machine=box%3Ahyai%3A1234');
  for (const gone of ['--days', '--interval']) assert.throws(() => parseArgs([gone, '7']), /Unknown option/, gone);
  assert.equal(parseArgs(['--wait']).timeoutS, 600);
  assert.throws(() => parseArgs(['--timeout', 'soon']), UserError);
  assert.throws(() => parseArgs(['--model']), /needs a value/);
});

test('--wait asks again every 5 seconds until there is room, and says what it waits for on stderr', async () => {
  const r = await run(['--wait'], [{ body: answer('full') }, { body: answer('busy') }, { body: answer('room') }]);
  assert.equal(r.code, 0);
  assert.equal(r.seen.length, 3);
  assert.deepEqual(r.slept, [5000, 5000]);
  assert.match(r.err, /Waiting: 2 running, 0 waiting\. Asking again every 5 s/);
  assert.doesNotMatch(r.err, VERDICT_WORDS);
  assert.ok(r.out.startsWith('box        '), 'only the final answer goes to stdout');
});

// Review of !1878 (20): a poll started after sleeping through the deadline, with 15 s of its own.
test('--wait never starts a poll past --timeout and caps each poll by the time left', async () => {
  let clock = 0;
  const slept = [];
  const r = await run(['--wait', '--timeout', '12'], [{ body: answer('busy') }], { now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; } });
  assert.equal(r.code, EXIT.busy);
  // Asked at 0, 5 and 10 s; the 2 s left are slept, then the wait ends without a fourth poll.
  assert.equal(r.seen.length, 3);
  assert.deepEqual(slept, [5000, 5000, 2000]);
  assert.match(r.err, /Stopped waiting after 12 s/);
  assert.equal(pollTimeoutMs(60_000), 15_000);
  assert.equal(pollTimeoutMs(2_000), 2_000);
  assert.equal(pollTimeoutMs(10), 1_000, 'never a timeout too short to answer at all');
});

test('--wait rides out a few failed polls in a row, and stops at once on a refusal', async () => {
  const down = { status: 503, body: {} };
  const r = await run(['--wait'], [{ body: answer('busy') }, down, { status: 502, body: {} }, { body: answer('room') }]);
  assert.equal(r.code, 0);
  assert.equal(r.seen.length, 4);
  assert.match(r.err, /answered 503.*asking again/s);
  await assert.rejects(run(['--wait'], [{ body: answer('busy') }, down, down, down, down, { body: answer('room') }]), /answered 503/, 'four in a row is no blip');
  assert.equal((await run(['--wait'], [down, down, down, { body: answer('busy') }, down, down, down, { body: answer('room') }])).code, 0, 'the count starts again after an answer');
  for (const status of [401, 404]) {
    await assert.rejects(run(['--wait'], [{ body: answer('busy') }, { status, body: {} }, { body: answer('room') }]), UserError, String(status));
  }
  await assert.rejects(run([], [down, { body: answer('room') }]), /answered 503/, 'without --wait nothing is retried');
});

test('a router that does not answer at all is a transient failure for --wait too', async () => {
  const env = tempEnv({ HYAI_API_KEY: OWN_KEY, HYAI_BASE_URL: 'http://127.0.0.1:9/v1' });
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    if (n === 2) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(answer(n === 1 ? 'busy' : 'room')), { status: 200 });
  };
  const err = sink();
  try {
    assert.equal(await capacity(['--wait'], { env, out: sink(), err, fetchImpl, sleep: async () => {} }), 0);
    assert.equal(n, 3);
    assert.match(err.text(), /did not answer.*asking again/s);
  } finally {
    cleanup(env);
  }
});

test('refusals and errors say what to do', async () => {
  await assert.rejects(run([], [{ status: 404, body: {} }]), /does not report capacity yet/);
  await assert.rejects(run([], [{ status: 401, body: {} }]), /did not accept this key/);
  await assert.rejects(run([], [{ status: 500, body: { error: { message: 'x', trace_id: '0af7651916cd43dd8448eb211c80319c' } } }]), /answered 500.*0af7651916cd43dd8448eb211c80319c/);
});

test('the HostYourAI router is not asked: it has no box of yours behind it', async () => {
  const env = tempEnv({ HYAI_API_KEY: 'hyai-rt-REPLACE_ME' });
  let asked = 0;
  const fetchImpl = async () => { asked += 1; return new Response('{}'); };
  try {
    const out = sink();
    assert.equal(await capacity([], { env, out, fetchImpl }), 1);
    assert.match(out.text(), /router of your own/);
    // With --json stdout carries JSON only: the sentence goes to stderr.
    const jsonOut = sink();
    const jsonErr = sink();
    assert.equal(await capacity(['--json'], { env, out: jsonOut, err: jsonErr, fetchImpl }), 1);
    assert.equal(jsonOut.text(), '');
    assert.match(jsonErr.text(), /router of your own/);
    assert.equal(asked, 0);
  } finally {
    cleanup(env);
  }
});

test('not signed in: nothing is sent', async () => {
  const env = tempEnv();
  try {
    await assert.rejects(capacity([], { env, out: sink(), fetchImpl: async () => { throw new Error('sent'); } }), /No router key found/);
  } finally {
    cleanup(env);
  }
});

test('hyai capacity is a command, the help names it and its own help documents the exit codes', async () => {
  assert.match(HELP, /hyai capacity/);
  assert.ok(HELP.split('\n').length < 40, 'the help page stays under 40 lines');
  assert.ok(USAGE.split('\n').length < 40);
  const env = tempEnv();
  try {
    await assert.rejects(main(['capacity'], { env, out: sink() }), /No router key found/);
    const out = sink();
    assert.equal(await main(['capacity', '--help'], { env, out, fetchImpl: async () => { throw new Error('sent'); } }), 0);
    for (const [verdict, code] of Object.entries(EXIT)) assert.match(out.text(), new RegExp(`${code} +${verdict}`), verdict);
    assert.match(out.text(), /--wait/);
    assert.doesNotMatch(out.text(), /viewer or admin/);
  } finally {
    cleanup(env);
  }
});
