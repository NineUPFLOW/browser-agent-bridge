#!/usr/bin/env node
/**
 * Browser-only archive: the extension and nothing else. No Node, no .bat, no
 * bridge, nothing to install — unpack, load the folder, done.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { buildZip } from '../bridge/lib/zip.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
const OUT_DIR = path.join(ROOT, 'dist');
const OUT = path.join(OUT_DIR, `browser-agent-${manifest.version}.zip`);

function walk(dir, prefix) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), rel));
    else out.push({ name: rel, data: fs.readFileSync(path.join(ROOT, dir, entry.name)) });
  }
  return out;
}

const files = walk('extension', 'extension');

const readme = [
  'Browser Agent — только браузер',
  '',
  '1. Распакуйте этот архив в любую папку (не запускайте изнутри архива).',
  '2. Откройте chrome://extensions',
  '3. Включите «Режим разработчика» (справа сверху).',
  '4. «Загрузить распакованное» → выберите папку extension.',
  '5. Откройте любой чат (ChatGPT, Claude, Gemini, OpenHands…).',
  '   Внизу справа появится плашка Browser Agent.',
  '6. Если в плашке написано «нужно разрешение» — нажмите «Разрешить управление».',
  '   Chrome спросит один раз, это его правило.',
  '',
  'Больше ничего скачивать и запускать не нужно: ни Node, ни сервер, ни токен.',
  'Всё, что делает агент, происходит внутри Chrome.'
].join('\r\n');

files.push({ name: 'КАК-УСТАНОВИТЬ.txt', data: Buffer.from(readme, 'utf8') });

// The commit time, so rebuilding this commit anywhere gives the same bytes.
// SOURCE_DATE_EPOCH overrides it, for packagers that pin their own stamp.
function commitDate() {
  const epoch = Number(process.env.SOURCE_DATE_EPOCH);
  if (process.env.SOURCE_DATE_EPOCH && Number.isFinite(epoch)) return new Date(epoch * 1000);
  try {
    const iso = execFileSync('git', ['log', '-1', '--format=%cI'], { cwd: ROOT, encoding: 'utf8' }).trim();
    return iso ? new Date(iso) : null;
  } catch {
    return null;
  }
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const data = buildZip(files, { date: commitDate() ?? undefined });
fs.writeFileSync(OUT, data);
console.log(`${path.basename(OUT)} — ${files.length} файлов, ${Math.round(data.length / 1024)} КБ`);
console.log('sha256 ' + (await import('node:crypto')).createHash('sha256').update(data).digest('hex'));
