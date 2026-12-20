import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lockFolder } from './chatgpt-lock.js';
import { conversationFiles } from './chatgpt-export.js';
import { UserError } from './errors.js';
import { terminalText } from './format.js';

const MAX_CHATS = 50_000;
const MARKER = '<!-- hyai chatgpt import -->';
const INDEX = `# ChatGPT history\n\n${MARKER}\n\n`;
const SOURCE = 'https://chatgpt.com/c/';
const badExport = () => new UserError('Expected a ChatGPT export with a mapping for each conversation.');

// A pasted router credential in an old conversation must not become searchable.
const redact = (text) => text.replace(/(?:hyai-rt-|hyr-(?:scim-)?|hys-|hyt-|hyl-|hyd-|hyst-)[a-zA-Z0-9_-]{20,}/g, '[redacted]');

function clean(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\ue200([a-z_]+)\ue202([^\ue200\ue201]*)\ue201/g, (_, kind, value) => {
    if (kind === 'entity') {
      try {
        const name = JSON.parse(value)?.[1];
        if (typeof name === 'string') return name;
      } catch { /* malformed entity */ }
    }
    return '';
  }).replace(/[\ue200-\ue2ff]/g, '');
}

// Follow parents from the selected answer. Older exports can lack a selected node.
function branch({ mapping, current_node: cursor }) {
  const messages = [], seen = new Set();
  while (typeof cursor === 'string' && Object.hasOwn(mapping, cursor) && !seen.has(cursor)) {
    seen.add(cursor);
    const node = mapping[cursor];
    if (node?.message) messages.push(node.message);
    cursor = node?.parent;
  }
  if (messages.length) return messages.reverse();
  return Object.values(mapping).map((node) => node?.message)
    .filter((message) => Number.isFinite(message?.create_time))
    .sort((a, b) => a.create_time - b.create_time);
}

function visibleText({ author, metadata, channel, recipient, content }) {
  if (!['user', 'assistant'].includes(author?.role) || metadata?.is_visually_hidden_from_conversation) return '';
  if (author.role === 'assistant' && recipient && recipient !== 'all') return '';
  if (channel && channel !== 'final') return '';
  if (!['text', 'multimodal_text'].includes(content?.content_type)) return '';
  if (!Array.isArray(content.parts)) return clean(content.text).trim();
  return content.parts.map((part) => {
    if (typeof part === 'string') return clean(part);
    if (part?.content_type && part.content_type !== 'text') return '';
    return clean(part?.text);
  }).filter((part) => part.trim()).join('\n\n').trim();
}

function convert(raw) {
  if (!raw?.mapping || typeof raw.mapping !== 'object' || Array.isArray(raw.mapping)) throw badExport();
  const id = raw.conversation_id || raw.id;
  if (typeof id !== 'string' || !id) return;
  if (!/^[\w-]{1,160}$/.test(id) || redact(id) !== id) throw badExport();
  const turns = [];
  let previous, seconds = raw.create_time;
  for (const message of branch(raw)) {
    const text = visibleText(message);
    if (!text) continue;
    if (!turns.length) seconds ??= message.create_time;
    const role = message.author.role;
    if (previous !== role) turns.push(role === 'user' ? '## User' : '## Assistant');
    turns.push(text);
    previous = role;
  }
  if (!turns.length) return;
  seconds ??= 0;
  if (!Number.isFinite(seconds) || seconds < 0 || seconds >= 253402300800) throw badExport();
  const date = new Date(seconds * 1000).toISOString();
  const title = typeof raw.title === 'string' ? terminalText(raw.title.replace(/\s+/g, ' ')).trim() : '';
  return { id, date, title: redact(title).slice(0, 200).toWellFormed() || 'Untitled', body: redact(turns.join('\n\n')) };
}

function readChats(source) {
  const chats = new Map();
  let count = 0;
  for (const bytes of conversationFiles(source)) {
    let rows;
    try {
      rows = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new UserError('Invalid JSON in the ChatGPT export. Download a fresh copy and try again.');
    }
    if (!Array.isArray(rows)) throw badExport();
    count += rows.length;
    if (count > MAX_CHATS) throw new UserError('Too many conversations in this export (maximum 50,000).');
    for (const row of rows) {
      const chat = convert(row);
      if (chat && !chats.has(chat.id)) chats.set(chat.id, chat);
    }
  }
  return chats;
}

function stem({ title, date }) {
  let safe = title.replace(/[<>:"/\\|?*]/g, ' ').replace(/\s+/g, ' ').trim();
  while (Buffer.byteLength(safe) > 200) safe = safe.slice(0, -1);
  return date.slice(0, 10) + ' ' + (safe.toWellFormed().replace(/[. ]+$/, '') || 'Untitled');
}

const folded = (name) => name.normalize().toLowerCase();
const escapeTitle = (text) => text.replace(/[\\[\]*_\x60<>]/g, '\\$&');

function page({ id, title, date, body }) {
  return `# ${escapeTitle(title)}\n\n${date} · [ChatGPT](${SOURCE}${id}) ${MARKER}\n\n${body}\n`;
}

// Read just our heading and source link. This also keeps older chats in the index
// when a subsequent export covers only part of the history.
function header(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const buf = Buffer.alloc(2048);
    return buf.toString('utf8', 0, fs.readSync(fd, buf));
  } finally {
    fs.closeSync(fd);
  }
}

function existing(folder) {
  const chats = new Map(), taken = new Set();
  for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
    const name = item.name, file = path.join(folder, name);
    taken.add(folded(name));
    if (folded(name) === 'index.md') {
      if (!item.isFile() || !header(file).startsWith(INDEX)) {
        throw new UserError('This folder already has an unrelated index.md. Choose another folder with --to.');
      }
    } else if (item.isFile() && /^\d{4}-\d\d-\d\d .*\.md$/.test(name)) {
      const match = header(file).match(/^# (.+)\n\n([\dT:.Z-]+) · \[ChatGPT\]\(https:\/\/chatgpt\.com\/c\/([\w-]+)\) (.*)\n/);
      if (match?.[4] !== MARKER) continue;
      const [, title, date, id] = match;
      chats.set(id, { title: title.replace(/\\(.)/g, '$1'), date, id, name });
    }
  }
  return { chats, taken };
}

function write(file, text) {
  const tmp = path.join(path.dirname(file), '.' + randomUUID());
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function index(chats) {
  const entries = [...chats.values()].sort((a, b) => b.date.localeCompare(a.date));
  return INDEX + entries.map(({ date, title, name }) => {
    const link = encodeURIComponent(name).replaceAll('(', '%28').replaceAll(')', '%29');
    return `- ${date.slice(0, 10)} [${escapeTitle(title)}](${link})\n`;
  }).join('');
}

export function importChats(source, folder) {
  // Validate all parts before replacing anything in a previous import.
  const incoming = readChats(source);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(folder);
  if (!stat.isDirectory() || (stat.mode & 0o022)) {
    throw new UserError('Choose a private folder with --to. Symlinks and shared writable folders are unsafe.');
  }
  const unlock = lockFolder(folder, 'An import is already running in this folder. Wait for it to finish.');
  try {
    return saveChats(incoming, folder);
  } finally {
    unlock();
  }
}

function saveChats(incoming, folder) {
  const { chats, taken } = existing(folder);
  fs.chmodSync(folder, 0o700);
  const suffix = new Map();
  const replaced = [];
  for (const chat of incoming.values()) {
    const prior = chats.get(chat.id);
    const base = stem(chat);
    let name = prior && stem(prior) === base ? prior.name : base + '.md';
    let n = suffix.get(folded(base)) || 1;
    while (name !== prior?.name && taken.has(folded(name))) name = `${base} (${++n}).md`;
    suffix.set(folded(base), n);
    taken.add(folded(name));
    write(path.join(folder, name), page(chat));
    if (prior && prior.name !== name) replaced.push(prior.name);
    chats.set(chat.id, { ...chat, name });
  }
  write(path.join(folder, 'index.md'), index(chats));
  for (const name of replaced) fs.unlinkSync(path.join(folder, name));
  return incoming.size;
}
