#!/usr/bin/env node
/**
 * Browser-only archive: the extension and nothing else. No Node, no .bat, no
 * bridge, nothing to install — unpack, load the folder, done.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

fs.mkdirSync(OUT_DIR, { recursive: true });
const data = buildZip(files);
fs.writeFileSync(OUT, data);
console.log(`${path.basename(OUT)} — ${files.length} файлов, ${Math.round(data.length / 1024)} КБ`);
console.log('sha256 ' + (await import('node:crypto')).createHash('sha256').update(data).digest('hex'));
