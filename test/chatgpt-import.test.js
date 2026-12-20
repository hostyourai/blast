import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { main } from '../src/cli.js';
import { cleanup, sink, tempEnv } from './helpers.js';

function setup(t) {
  const env = tempEnv();
  t.after(() => cleanup(env));
  env.XDG_DATA_HOME = path.join(env.HOME, 'data');
  const folder = path.join(env.HOME, 'export');
  const zip = path.join(env.HOME, 'export.zip');
  const to = path.join(env.HOME, 'My chats');
  fs.mkdirSync(folder);
  const out = sink();
  const run = (...args) => main(['chatgpt', 'import', ...args], { env, out });
  const put = (rows, name = 'conversations.json') => fs.writeFileSync(path.join(folder, name), JSON.stringify(rows));
  return { env, folder, zip, to, put, run, out };
}

function turn(parent, role, text, extra = {}) {
  return { parent, message: { author: { role }, content: { content_type: 'text', parts: [text] }, ...extra } };
}

function chat(id, title, text) {
  return { id, title, create_time: 1700000000, current_node: 'q', mapping: { q: turn(null, 'user', text) } };
}

const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
const mode = (file) => fs.statSync(file).mode & 0o777;

test('split export becomes a private project of visible turns with a newest-first index', async (t) => {
  const { env, folder, put, run, out } = setup(t);
  const first = {
    conversation_id: 'chosen', id: 'other', title: 'Recipe', create_time: 1700000000.5, current_node: 'end',
    mapping: {
      sys: turn(null, 'system', 'private'),
      hidden: turn('sys', 'user', 'private', { metadata: { is_visually_hidden_from_conversation: true } }),
      q: turn('hidden', 'user', '', { content: { content_type: 'multimodal_text', parts: [
        { content_type: 'image_asset_pointer', asset_pointer: 'private' }, { text: 'Which dish?' },
      ] } }),
      call: turn('q', 'assistant', 'private', { recipient: 'search' }),
      tool: turn('call', 'tool', 'private'),
      analysis: turn('tool', 'assistant', 'private', { channel: 'analysis' }),
      reasoning: turn('analysis', 'assistant', '', { content: { content_type: 'thoughts', text: 'private' } }),
      old: turn('q', 'assistant', 'private', { create_time: 1700000001 }),
      answer: turn('reasoning', 'assistant', '\ue200entity\ue202["dish","Soup"]\ue201\ue200cite\ue202source\ue201.'),
      end: turn('answer', 'assistant', '', { channel: 'final', content: { content_type: 'text', text: 'Enjoy!' } }),
    },
  };
  put([first, { id: 'blank', mapping: {} }], 'conversations-000.json');
  put([first, { ...chat('new', 'Later', 'Next'), create_time: 1700100000 }], 'conversations-001.json');
  put({}, 'user.json');
  assert.equal(await run(folder), 0);
  const dir = path.join(env.XDG_DATA_HOME, 'hyai', 'chatgpt', 'old-chats');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['2023-11-14 Recipe.md', '2023-11-16 Later.md', 'index.md']);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(path.dirname(dir)), 0o700);
  for (const file of fs.readdirSync(dir)) assert.equal(mode(path.join(dir, file)), 0o600);
  const page = read(dir, '2023-11-14 Recipe.md');
  assert.match(page, /^# Recipe\n+2023-11-14.*https:\/\/chatgpt.com\/c\/chosen/);
  assert.match(page, /## User\n\nWhich dish\?\n\n## Assistant\n\nSoup\.\n\nEnjoy!\n$/);
  assert.doesNotMatch(page, /private/);
  assert.match(read(dir, 'index.md'), /2023-11-16 .*Later.*2023-11-16%20Later.md.*\n.*2023-11-14 .*Recipe.*2023-11-14%20Recipe.md/);
  assert.ok(out.text().includes(dir));
  assert.match(out.text(), /2 chats.*\n.*stays on this machine.*\n.*ChatGPT.*project.*folder/i);
  assert.doesNotMatch(out.text(), /Recipe|Which dish/);
});

test('missing current_node falls back to dated messages in time order', async (t) => {
  const { folder, to, put, run } = setup(t);
  put([{ id: 'a', title: null, mapping: {
    a: turn('u', 'assistant', 'Second', { create_time: 1700000002 }),
    u: turn(null, 'user', 'First', { create_time: 1700000001 }),
  } }]);
  await run(folder, '--to', to);
  assert.match(read(to, '2023-11-14 Untitled.md'), /First[\s\S]*Second/);
});

test('a later export updates by id despite duplicate titles, reordered rows and a rename', async (t) => {
  const { folder, to, put, run } = setup(t);
  const a = chat('a', 'Daily', 'One');
  const b = chat('b', 'Daily', 'Two');
  put([a, b, chat('c', 'Earlier', 'Keep')]);
  await run(folder, '--to', to);
  put([chat('b', 'Daily', 'Revised'), { ...a, title: 'Renamed' }]);
  await run(folder, '--to', to);
  await run(folder, '--to', to);
  const files = fs.readdirSync(to).filter((file) => file !== 'index.md');
  assert.equal(files.length, 3);
  assert.match(read(to, '2023-11-14 Renamed.md'), /\/c\/a.*[\s\S]*One/);
  const pages = files.map((file) => read(to, file)).join('\n');
  assert.match(pages, /\/c\/b.*\n+## User\n+Revised/);
  assert.doesNotMatch(pages, /Two/);
  assert.match(read(to, 'index.md'), /Earlier/);
});

test('a failed index replacement keeps the old page after a rename', async (t) => {
  const { folder, to, put, run } = setup(t);
  put([chat('a', 'Daily', 'First')]);
  await run(folder, '--to', to);
  put([chat('a', 'Renamed', 'Second')]);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, target) => {
    if (target === path.join(to, 'index.md')) throw new Error('disk full');
    return rename(from, target);
  });
  await assert.rejects(run(folder, '--to', to), /disk space/);
  assert.match(read(to, 'index.md'), /2023-11-14%20Daily.md/);
  assert.match(read(to, '2023-11-14 Daily.md'), /First/);
});

test('unsafe and long titles cannot escape the folder or collide with existing files', async (t) => {
  const { folder, to, put, run } = setup(t);
  fs.mkdirSync(to, { mode: 0o755 });
  fs.writeFileSync(path.join(to, '2023-11-14 Daily.md'), 'personal');
  put([chat('a', 'Daily', 'First'), chat('b', '../\\x:\n*?<>|"#' + '🥣'.repeat(100), 'Second')]);
  await run(folder, '--to', to);
  assert.equal(read(to, '2023-11-14 Daily.md'), 'personal');
  const names = fs.readdirSync(to);
  assert.equal(names.length, 4);
  for (const name of names) {
    assert.doesNotMatch(name, /[\\:\n*?<>|"]/);
    assert.ok(Buffer.byteLength(name) <= 255);
  }
  assert.equal(mode(to), 0o700);
});

test('bad JSON in a later part leaves existing pages intact and never echoes content', async (t) => {
  const { folder, to, put, run } = setup(t);
  put([chat('a', 'Daily', 'Before')], 'conversations-000.json');
  await run(folder, '--to', to);
  put([chat('a', 'Daily', 'After')], 'conversations-000.json');
  fs.writeFileSync(path.join(folder, 'conversations-001.json'), '[private words');
  await assert.rejects(run(folder, '--to', to), (err) => {
    assert.match(err.message, /JSON/);
    assert.doesNotMatch(err.message, /private/);
    return true;
  });
  assert.match(read(to, '2023-11-14 Daily.md'), /Before/);
});

test('a different export format is refused before writing', async (t) => {
  const { folder, to, put, run } = setup(t);
  put([{ chat_messages: [] }]);
  await assert.rejects(run(folder, '--to', to), /ChatGPT export/);
  assert.equal(fs.existsSync(to), false);
});

test('an index symlink cannot overwrite an unrelated file', async (t) => {
  const { folder, to, put, run } = setup(t);
  put([chat('a', 'Daily', 'First')]);
  const source = path.join(folder, 'conversations.json');
  fs.mkdirSync(to, { mode: 0o755 });
  fs.symlinkSync(source, path.join(to, 'index.md'));
  await assert.rejects(run(folder, '--to', to), /index.md/);
  assert.match(read(folder, 'conversations.json'), /First/);
});

test('the command explains its syntax and refuses a missing destination', async (t) => {
  const { out, run } = setup(t);
  assert.equal(await run('--help'), 0);
  assert.match(out.text(), /hyai chatgpt import .*--to/);
  await assert.rejects(run('export.zip', '--to'), { exitCode: 2 });
});

// A one-entry archive. Build it here so tests need neither an installed zip tool nor a binary fixture.
function archive({ name = 'export/conversations-000.json', method = 8, zip64 = false, size, count = 1, corrupt = false } = {}) {
  const filename = Buffer.from(name);
  const bytes = Buffer.from(JSON.stringify([chat('zip', 'Soup', 'Lunch')]));
  const data = method === 8 ? deflateRawSync(bytes) : bytes;
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);
  header.writeUInt16LE(method, 8);
  header.writeUInt32LE(corrupt ? 0 : ~crc >>> 0, 14);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(size ?? bytes.length, 22);
  header.writeUInt16LE(filename.length, 26);
  const local = Buffer.concat([header, filename, data]);
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50);
  header.copy(entry, 10, 8, 28);
  const extra = Buffer.alloc(zip64 ? 28 : 0);
  if (zip64) {
    entry.fill(255, 20, 28).fill(255, 42);
    entry.writeUInt16LE(28, 30);
    extra.writeUInt16LE(1);
    extra.writeUInt16LE(24, 2);
    extra.writeBigUInt64LE(BigInt(bytes.length), 4);
    extra.writeBigUInt64LE(BigInt(data.length), 12);
  }
  const directory = Buffer.concat([entry, filename, extra]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(zip64 ? 0xffff : count, 8);
  end.writeUInt16LE(zip64 ? 0xffff : count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(local.length, 16);
  if (!zip64) return Buffer.concat([local, directory, end]);
  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50);
  record.writeBigUInt64LE(44n, 4);
  record.writeBigUInt64LE(BigInt(count), 24);
  record.writeBigUInt64LE(BigInt(count), 32);
  record.writeBigUInt64LE(BigInt(directory.length), 40);
  record.writeBigUInt64LE(BigInt(local.length), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50);
  locator.writeBigUInt64LE(BigInt(local.length + directory.length), 8);
  locator.writeUInt32LE(1, 16);
  return Buffer.concat([local, directory, record, locator, end.fill(255, 8, 20)]);
}

for (const [label, options] of [['stored', { method: 0 }], ['deflate', {}], ['ZIP64', { zip64: true }]]) {
  test(`imports a nested ${label} entry without extracting the archive`, async (t) => {
    const { zip, to, run } = setup(t);
    fs.writeFileSync(zip, archive(options));
    await run(zip, '--to', to);
    assert.deepEqual(fs.readdirSync(to).sort(), ['2023-11-14 Soup.md', 'index.md']);
    assert.match(read(to, '2023-11-14 Soup.md'), /Lunch/);
  });
}

for (const [label, options, message] of [
  ['parent path', { name: '../conversations.json' }, /unsafe/i],
  ['absolute Windows path', { name: 'C:\\conversations.json' }, /unsafe/i],
  ['excessive entry count', { zip64: true, count: 100001 }, /too many/i],
  ['oversized entry', { size: 134217729 }, /too large/i],
  ['expansion past declared length', { size: 1 }, /ZIP/],
  ['invalid checksum', { corrupt: true }, /ZIP/],
  ['missing conversations', { name: 'user.json' }, /conversations/i],
]) {
  test(`rejects a ZIP with ${label} before writing`, async (t) => {
    const { zip, to, run } = setup(t);
    fs.writeFileSync(zip, archive(options));
    await assert.rejects(run(zip, '--to', to), message);
    assert.equal(fs.existsSync(to), false);
  });
}

test('a personal note with the same ChatGPT source link is never adopted or deleted', async (t) => {
  const { folder, to, put, run } = setup(t);
  fs.mkdirSync(to, { mode: 0o700 });
  const note = '# Notes\n\n2023-11-14T22:13:20.000Z · [ChatGPT](https://chatgpt.com/c/a)\n\nMy notes';
  fs.writeFileSync(path.join(to, '2023-11-14 Notes.md'), note);
  put([chat('a', 'Daily', 'First')]);
  await run(folder, '--to', to);
  assert.equal(read(to, '2023-11-14 Notes.md'), note);
});

test('refuses to take over a shared writable folder', async (t) => {
  const { folder, to, put, run } = setup(t);
  fs.mkdirSync(to, { mode: 0o755 });
  fs.chmodSync(to, 0o770);
  fs.writeFileSync(path.join(to, 'shared.txt'), 'Team');
  put([chat('a', 'Daily', 'First')]);
  await assert.rejects(run(folder, '--to', to), /private folder/i);
  assert.equal(mode(to), 0o770);
  assert.deepEqual(fs.readdirSync(to), ['shared.txt']);
});

test('a folder import counts all parts against the same size limit before parsing', async (t) => {
  const { folder, to, run } = setup(t);
  for (let i = 0; i < 5; i++) {
    const file = path.join(folder, `conversations-00${i}.json`);
    fs.writeFileSync(file, '');
    fs.truncateSync(file, i === 4 ? 1 : 134217728);
  }
  await assert.rejects(run(folder, '--to', to), /too large/i);
  assert.equal(fs.existsSync(to), false);
});

test('overlapping ZIP entries cannot make the reader repeatedly process unbounded compressed data', async (t) => {
  const { zip, to, run } = setup(t);
  const bytes = archive();
  const end = bytes.subarray(-22);
  const first = end.readUInt32LE(16);
  const entry = bytes.subarray(first, -22);
  const size = 128 * 1024 ** 2;
  entry.writeUInt32LE(size, 20);
  end.writeUInt16LE(5, 8);
  end.writeUInt16LE(5, 10);
  end.writeUInt32LE(entry.length * 5, 12);
  end.writeUInt32LE(first + size, 16);
  fs.writeFileSync(zip, bytes.subarray(0, first));
  fs.truncateSync(zip, first + size);
  fs.appendFileSync(zip, Buffer.concat([entry, entry, entry, entry, entry, end]));
  await assert.rejects(run(zip, '--to', to), /too large/i);
  assert.equal(fs.existsSync(to), false);
});

test('imports redact all router credential families from names, headings, bodies and index', async (t) => {
  const { folder, to, put, run } = setup(t);
  const prefixes = ['hyr-', 'hyr-scim-', 'hyai-rt-', 'hys-', 'hyt-', 'hyl-', 'hyd-', 'hyst-'];
  put(prefixes.map((prefix, i) => {
    const sample = prefix + 'placeholder_for_testing';
    return chat(String(i), sample, sample);
  }));
  await run(folder, '--to', to);
  const names = fs.readdirSync(to);
  assert.equal(names.length, 9);
  for (const name of names) {
    assert.ok(!name.includes('placeholder'));
    assert.ok(!read(to, name).includes('placeholder'));
    if (name !== 'index.md') assert.match(read(to, name), /## User\n\n\[redacted\]/);
  }
});

test('an active import owns the destination until the index is replaced', async (t) => {
  const { folder, to, put, run } = setup(t);
  put([chat('a', 'Daily', 'First')]);
  const rename = fs.renameSync;
  let second;
  const intercepted = t.mock.method(fs, 'renameSync', (from, target) => {
    if (target === path.join(to, 'index.md')) {
      intercepted.mock.restore();
      put([chat('b', 'Daily', 'Second')]);
      second = run(folder, '--to', to);
    }
    return rename(from, target);
  });
  await run(folder, '--to', to);
  await assert.rejects(second, /import.*already/i);
  await run(folder, '--to', to);
  assert.match(read(to, 'index.md'), /Daily.*\n.*Daily/);
});

test('a dead import owner is replaced and a failed import releases its lock', async (t) => {
  const { folder, to, put, run } = setup(t);
  put([chat('a', 'Daily', 'First')]);
  const lock = path.join(to, '.hyai.lock');
  fs.mkdirSync(lock, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(lock, '2147483647'), '');
  fs.writeFileSync(path.join(to, 'index.md'), 'personal');
  await assert.rejects(run(folder, '--to', to), /index.md/);
  assert.equal(fs.existsSync(lock), false);
  assert.equal(read(to, 'index.md'), 'personal');
});
