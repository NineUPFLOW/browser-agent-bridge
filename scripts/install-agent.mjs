#!/usr/bin/env node
/**
 * Point the MCP clients that are already installed at this bridge, so the user
 * does not have to paste a JSON block anywhere. Only touches apps whose config
 * directory exists, backs up every file it rewrites, and is a dry run unless
 * `--yes` is passed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadToken } from '../bridge/lib/token.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MCP = path.join(ROOT, 'bridge', 'mcp.mjs');
const apply = process.argv.includes('--yes');

const home = os.homedir();
const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
const token = loadToken({ create: true });

function candidates() {
  const list = [];

  if (process.platform === 'win32') {
    list.push({ app: 'Claude Desktop', file: path.join(appData, 'Claude', 'claude_desktop_config.json'), guard: path.join(appData, 'Claude') });
    list.push({ app: 'VS Code', file: path.join(appData, 'Code', 'User', 'mcp.json'), guard: path.join(appData, 'Code') });
    list.push({ app: 'Cursor', file: path.join(home, '.cursor', 'mcp.json'), guard: path.join(home, '.cursor') });
    list.push({ app: 'Windsurf', file: path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), guard: path.join(home, '.codeium', 'windsurf') });
  } else if (process.platform === 'darwin') {
    const support = path.join(home, 'Library', 'Application Support');
    list.push({ app: 'Claude Desktop', file: path.join(support, 'Claude', 'claude_desktop_config.json'), guard: path.join(support, 'Claude') });
    list.push({ app: 'VS Code', file: path.join(support, 'Code', 'User', 'mcp.json'), guard: path.join(support, 'Code') });
    list.push({ app: 'Cursor', file: path.join(home, '.cursor', 'mcp.json'), guard: path.join(home, '.cursor') });
    list.push({ app: 'Windsurf', file: path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), guard: path.join(home, '.codeium', 'windsurf') });
  } else {
    const config = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    list.push({ app: 'Claude Desktop', file: path.join(config, 'Claude', 'claude_desktop_config.json'), guard: path.join(config, 'Claude') });
    list.push({ app: 'VS Code', file: path.join(config, 'Code', 'User', 'mcp.json'), guard: path.join(config, 'Code') });
    list.push({ app: 'Cursor', file: path.join(home, '.cursor', 'mcp.json'), guard: path.join(home, '.cursor') });
    list.push({ app: 'Windsurf', file: path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), guard: path.join(home, '.codeium', 'windsurf') });
  }

  list.push({ app: 'Claude Code', file: path.join(home, '.claude.json'), guard: path.join(home, '.claude') });
  return list;
}

const ENTRY = {
  command: 'node',
  args: [MCP],
  env: { BROWSER_AGENT_TOKEN: token }
};

function merge(file, app) {
  let raw = '{}';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch { /* new file */ }

  let doc;
  try {
    doc = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    return { app, file, status: 'skip', note: 'файл не разбирается как JSON — не трогаю' };
  }

  const servers = doc.mcpServers && typeof doc.mcpServers === 'object' ? doc.mcpServers : {};
  const before = JSON.stringify(servers.browser || null);
  servers.browser = ENTRY;
  doc.mcpServers = servers;

  if (JSON.stringify(ENTRY) === before) {
    return { app, file, status: 'already', note: 'уже прописан' };
  }
  if (!apply) {
    return { app, file, status: 'would', note: 'будет добавлено (dry run)' };
  }

  if (raw.trim()) {
    const backup = `${file}.bak-${Date.now()}`;
    fs.writeFileSync(backup, raw);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
  return { app, file, status: 'written', note: apply ? 'перезапустите приложение' : '' };
}

const results = candidates()
  .filter((c) => fs.existsSync(c.guard) || fs.existsSync(c.file))
  .map((c) => merge(c.file, c.app));

const order = { written: 0, would: 1, already: 2, skip: 3 };
results.sort((a, b) => order[a.status] - order[b.status]);

process.stdout.write(`\nАгенты${apply ? '' : ' (dry run, без --yes ничего не пишется)'}:\n`);
if (!results.length) {
  process.stdout.write('  ни один MCP-клиент не найден — пропускаю\n');
}
for (const r of results) {
  const mark = { written: '✓', would: '·', already: '·', skip: '!' }[r.status];
  process.stdout.write(`  ${mark} ${r.app}: ${r.note}\n      ${r.file}\n`);
}
process.stdout.write('\n');
