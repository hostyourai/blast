import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { UserError } from './errors.js';

// Only read conversation parts, even when the export contains gigabytes of media.
const PART = /(^|\/)conversations(-\d+)?\.json$/i;
const MAX_ENTRIES = 100_000;
const MAX_PART = 128 * 1024 ** 2;
const MAX_TOTAL = 512 * 1024 ** 2;
const MAX_DIRECTORY = 16 * 1024 ** 2;
const MAX32 = 0xffffffff;
const invalid = () => new UserError('Cannot read this ZIP. Check the export or import the unzipped folder.');
const tooMany = () => new UserError('Too many entries in the ChatGPT export.');

function checkSizes(entries) {
  if (!entries.length) throw new UserError('No conversations.json or numbered conversations files found.');
  let total = 0;
  for (const entry of entries) {
    // Count repeated references too. A deflate stream can end long before its advertised input does.
    const cost = Math.max(entry.size, entry.compressed ?? 0);
    total += cost;
    if (cost > MAX_PART || total > MAX_TOTAL) {
      throw new UserError('ChatGPT export too large. Limit 128 MiB per conversations file and 512 MiB in total.');
    }
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

function folderEntries(root) {
  const pending = [root], parts = [];
  let count = 0;
  while (pending.length) {
    const dir = fs.opendirSync(pending.pop());
    try {
      for (let item; (item = dir.readSync()); ) {
        if (++count > MAX_ENTRIES) throw tooMany();
        const name = path.join(dir.path, item.name);
        if (item.isDirectory()) pending.push(name);
        if (item.isFile() && PART.test(item.name)) parts.push({ name, size: fs.lstatSync(name).size });
      }
    } finally {
      dir.closeSync();
    }
  }
  return checkSizes(parts);
}

function read(fd, at, length) {
  if (!Number.isSafeInteger(at) || at < 0) throw invalid();
  const bytes = Buffer.alloc(length);
  for (let n = 0; n < length;) {
    const got = fs.readSync(fd, bytes, n, length - n, at + n);
    if (!got) throw invalid();
    n += got;
  }
  return bytes;
}

const big = (buffer, at) => Number(buffer.readBigUInt64LE(at));

function directory(fd, length) {
  const start = Math.max(0, length - 65557);
  const tail = read(fd, start, length - start);
  let end = tail.length - 22;
  while (end >= 0 && (tail.readUInt32LE(end) !== 0x06054b50 || end + 22 + tail.readUInt16LE(end + 20) !== tail.length)) end--;
  if (end < 0 || tail.readUInt32LE(end + 4) !== 0) throw invalid();
  let count = tail.readUInt16LE(end + 10);
  let size = tail.readUInt32LE(end + 12);
  let offset = tail.readUInt32LE(end + 16);
  if (count === 0xffff || size === MAX32 || offset === MAX32) {
    const locator = read(fd, start + end - 20, 20);
    if (locator.readUInt32LE() !== 0x07064b50 || locator.readUInt32LE(16) !== 1) throw invalid();
    const record = read(fd, big(locator, 8), 56);
    if (record.readUInt32LE() !== 0x06064b50) throw invalid();
    count = big(record, 32);
    size = big(record, 40);
    offset = big(record, 48);
  }
  if (count > MAX_ENTRIES) throw tooMany();
  if (size > MAX_DIRECTORY || offset + size > start + end) throw invalid();
  return { count, bytes: read(fd, offset, size), offset };
}

// ZIP64 includes only the overflowed fields, in this order.
function sizes(header, extra) {
  const fields = [header.readUInt32LE(24), header.readUInt32LE(20), header.readUInt32LE(42)];
  if (!fields.includes(MAX32)) return fields;
  for (let n = 0; n + 4 <= extra.length;) {
    const length = extra.readUInt16LE(n + 2);
    if (extra.readUInt16LE(n) === 1) {
      const values = extra.subarray(n + 4, n + 4 + length);
      let at = 0;
      return fields.map((value) => (value === MAX32 ? big(values, at++ * 8) : value));
    }
    n += 4 + length;
  }
  throw invalid();
}

function zipEntries({ count, bytes, offset: limit }) {
  const parts = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    const h = bytes.subarray(at, at + 46);
    if (h.readUInt32LE() !== 0x02014b50) throw invalid();
    const endName = at + 46 + h.readUInt16LE(28);
    const endExtra = endName + h.readUInt16LE(30);
    const filename = bytes.subarray(at + 46, endName);
    at = endExtra + h.readUInt16LE(32);
    if (at > bytes.length) throw invalid();
    const name = filename.toString().replaceAll('\\', '/');
    if (/^(\/|[a-z]:)|\0|(^|\/)\.\.(\/|$)/i.test(name)) throw new UserError('Unsafe path in ZIP.');
    if (!PART.test(name)) continue;
    const [size, compressed, offset] = sizes(h, bytes.subarray(endName, endExtra));
    const method = h.readUInt16LE(10);
    if (h.readUInt16LE(8) & 1 || ![0, 8].includes(method) || offset + compressed > limit) throw invalid();
    parts.push({ name, filename, size, compressed, offset, method, crc: h.readUInt32LE(16) });
  }
  if (at !== bytes.length) throw invalid();
  return checkSizes(parts);
}

// Node 20 has inflateRawSync but lacks zlib.crc32.
function checksum(bytes) {
  if (zlib.crc32) return zlib.crc32(bytes);
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
    table[i] = c;
  }
  let crc = -1;
  for (const byte of bytes) crc = table[(crc ^ byte) & 255] ^ (crc >>> 8);
  return ~crc >>> 0;
}

function unpack(fd, entry, limit) {
  const { offset, filename, method, size } = entry;
  const h = read(fd, offset, 30);
  if (h.readUInt32LE() !== 0x04034b50 || h.readUInt16LE(6) & 1 || h.readUInt16LE(8) !== method) throw invalid();
  const name = read(fd, offset + 30, h.readUInt16LE(26));
  const start = offset + 30 + name.length + h.readUInt16LE(28);
  if (!name.equals(filename) || start + entry.compressed > limit) throw invalid();
  const data = read(fd, start, entry.compressed);
  const bytes = method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, size) });
  if (bytes.length !== size || checksum(bytes) !== entry.crc) throw invalid();
  return bytes;
}

export function* conversationFiles(source) {
  const stat = fs.lstatSync(source);
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
  if (stat.isDirectory()) {
    for (const { name, size } of folderEntries(source)) {
      const fd = fs.openSync(name, flags);
      try {
        yield read(fd, 0, size);
      } finally {
        fs.closeSync(fd);
      }
    }
    return;
  }
  if (!stat.isFile()) throw new UserError('Choose a ChatGPT export ZIP or folder.');
  const fd = fs.openSync(source, flags);
  try {
    const dir = directory(fd, stat.size);
    for (const entry of zipEntries(dir)) yield unpack(fd, entry, dir.offset);
  } catch (error) {
    throw error instanceof UserError ? error : invalid();
  } finally {
    fs.closeSync(fd);
  }
}
