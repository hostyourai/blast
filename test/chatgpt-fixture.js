import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getAdapter } from '../src/adapters/index.js';
import { cleanup, tempEnv } from './helpers.js';

// Check every atomic config replacement, including intermediate launches in the same test.
function checkDesktopToml(t) {
  const files = [];
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'config.toml') files.push(fs.readFileSync(from, 'utf8'));
    return rename(from, to);
  });
  t.after(() => {
    if (!files.length) return;
    const script = `import json, sys
try:
    import tomllib
except ImportError:
    sys.exit(77)
for text in json.load(sys.stdin):
    tomllib.loads(text)`;
    const result = spawnSync('python3', ['-I', '-B', '-c', script], {
      input: JSON.stringify(files), encoding: 'utf8',
    });
    if (result.error?.code === 'ENOENT' || result.status === 77) return t.diagnostic('Skipped TOML check without tomllib');
    assert.equal(result.status, 0, result.stderr);
  });
}

export function desktop(t) {
  checkDesktopToml(t);
  const env = tempEnv({ HYAI_BASE_URL: 'https://team.invalid/v1', HYAI_API_KEY: 'test-placeholder' });
  t.after(() => cleanup(env));
  env.XDG_DATA_HOME = path.join(env.HOME, "Mila's files");
  env.HYAI_CHATGPT_APP = path.join(env.HOME, 'ChatGPT.app');
  const contents = path.join(env.HYAI_CHATGPT_APP, 'Contents');
  const bin = path.join(contents, 'MacOS', 'ChatGPT');
  const cli = path.join(contents, 'Resources', 'codex-cli', 'bin', 'codex');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(path.join(contents, 'Info.plist'), `<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>com.openai.codex</string>
    <key>CFBundleShortVersionString</key><string>26.1212.21740</string>
  </dict></plist>`);
  fs.writeFileSync(bin, '#!/bin/sh\nexit 17\n', { mode: 0o755 });
  fs.writeFileSync(cli, `#!/bin/sh
[ "$*" = "debug models --bundled" ] && [ -d "$CODEX_HOME" ] || exit 1
echo '{"models":[{"tool_mode":null,"use_responses_lite":false,"context_window":8000}]}'
`, { mode: 0o755 });
  return { env, bin };
}

export const remote = async () => Response.json({ models: [{ slug: 'warm' }] });

export function prepare({ env, bin }, extra = {}) {
  const adapter = getAdapter('chatgpt');
  const config = adapter.buildConfig({ baseUrl: env.HYAI_BASE_URL, model: 'warm', models: [{ id: 'warm' }] });
  return adapter.prepareLaunch({ config, env, bin, key: env.HYAI_API_KEY, fetchImpl: remote, ...extra });
}
