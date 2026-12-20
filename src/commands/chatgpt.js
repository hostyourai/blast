import path from 'node:path';
import { importChats } from '../chatgpt-import.js';
import { UserError } from '../errors.js';
import { terminalText } from '../format.js';
import { dataDir, homeDir } from '../paths.js';

const USAGE = 'hyai chatgpt import <export.zip or folder> [--to <folder>]';

export function chatgpt(args, { env = process.env, out = process.stdout } = {}) {
  if (args.includes('--help') || args.includes('-h')) {
    out.write(`${USAGE}\nSave old chats as local Markdown. Choose a dedicated private folder with --to.\n`);
    return 0;
  }
  const [action, source, flag, to] = args;
  if (action !== 'import' || !source || source.startsWith('-') ||
      (args.length !== 2 && (args.length !== 4 || flag !== '--to' || !to || to.startsWith('-')))) {
    throw new UserError(`Usage: ${USAGE}`, 2);
  }
  const folder = path.resolve(to || path.join(dataDir(env), 'chatgpt', 'old-chats'));
  if ([path.parse(folder).root, path.resolve(homeDir(env)), process.cwd()].includes(folder)) {
    throw new UserError('Choose a dedicated folder for the private chat files with --to.');
  }
  let count;
  try {
    count = importChats(path.resolve(source), folder);
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError('Could not import chats. Check the export path, folder permissions and available disk space.');
  }
  out.write(`Imported ${count} ${count === 1 ? 'chat' : 'chats'} into ${terminalText(folder)}\n`);
  out.write('Everything stays on this machine during import.\nIn the ChatGPT app, choose a project and pick that folder.\n');
  return 0;
}
