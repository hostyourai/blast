import fs from 'node:fs';
import path from 'node:path';
import { agentModels } from './models.js';

// The router's warm, tool-capable rows only. A capability is a fact, a price class
// cannot be inferred from a price. Never pass arbitrary catalogue prose as instructions.
function choices(models, targets = {}, budgets = [], order) {
  const warm = new Map(agentModels(models).filter((m) => /^[\w][\w./:+-]*$/.test(m.id)).map((m) => [m.id, m]));
  const rows = [];
  const ids = [...warm.keys()];
  if (Array.isArray(order)) {
    const rank = new Map(order.map((id, i) => [id, i]));
    ids.sort((a, b) => (rank.get(a) ?? order.length) - (rank.get(b) ?? order.length));
  }
  for (const id of ids) {
    const m = warm.get(Object.hasOwn(targets, id) ? targets[id] : id);
    if (!m || budgets.some((r) => r.model === id && r.closed)) continue;
    const facts = ['tools'];
    if (m.supports_images) facts.push('images');
    if (Number.isSafeInteger(m.context_length)) facts.push(`${m.context_length} context`);
    const price = m.price_class ?? m.pricing?.price_class;
    if (typeof price === 'string' && /^[\w-]{1,24}$/.test(price)) facts.push(`price class ${price}`);
    const name = m.id === id ? id : `${id} runs on ${m.id}`;
    rows.push({ id, description: `${name} · ${facts.join(', ')}` });
    if (rows.length > 24) break;
  }
  return rows;
}

// Measure the generated arguments including the repeated ids, JSON quoting and role paths.
// Keep one extra candidate so a truncated list always says so.
function bounded(rows, render) {
  for (let count = Math.min(rows.length, 24); count; count--) {
    const selected = rows.slice(0, count);
    if (count < rows.length) {
      const last = selected[count - 1];
      selected[count - 1] = { ...last, description: last.description + '. More models available.' };
    }
    const list = render(selected);
    if (JSON.stringify(list).length <= 12000) return list;
  }
  return [];
}

// The Agent tool can be limited to aliases. Give it a named agent for each full id too.
// A person's own agent definitions and appended instructions stay theirs.
export function claudeChoices(models, args, targets, budgets, order) {
  return bounded(choices(models, targets, budgets, order), (rows) => claudeArgs(rows, args));
}

function claudeArgs(rows, args) {
  const has = (flag) => args.some((a) => a === flag || a.startsWith(flag + '='));
  const roles = {};
  const lines = ['Delegate only to these team models. Use inherit to keep this model. Team mappings decide where aliases run.'];
  for (const [i, row] of rows.entries()) {
    const name = `hyai-model-${i + 1}`;
    roles[name] = { description: row.description, model: row.id, prompt: 'Complete the delegated task and report your findings.' };
    lines.push(has('--agents') ? row.description : `${name} · ${row.description}`);
  }
  const extra = has('--agents') ? [] : ['--agents', JSON.stringify(roles)];
  if (!has('--append-system-prompt') && !has('--append-system-prompt-file')) extra.push('--append-system-prompt', lines.join('\n'));
  return extra;
}

// Codex loads a role's config_file on spawn. Leave its provider and all access controls
// inherited. The description is the line the parent sees in the spawn tool.
export function codexChoices(models, cacheDir, overrides, targets, budgets, order) {
  const rows = choices(models, targets, budgets, order);
  if (!cacheDir || !rows.length) return null;
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(cacheDir, 'roles-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const roles = bounded(rows, (list) => list.map((row, i) => {
      const role = `hyai_model_${i + 1}`;
      const file = path.join(dir, role + '.toml');
      return {
        file, content: `model = ${JSON.stringify(row.id)}\n`,
        config: `agents.${role}.config_file=${JSON.stringify(file)}`,
        description: `agents.${role}.description=${JSON.stringify(row.description)}`,
      };
    }));
    for (const role of roles) {
      fs.writeFileSync(role.file, role.content, { flag: 'wx', mode: 0o600 });
      overrides.push(role.config, role.description);
    }
    return cleanup;
  } catch (e) {
    cleanup();
    throw e;
  }
}
