#!/usr/bin/env node
/**
 * Build the single release archive: extension + bridge + launchers in one zip.
 * One file to download, nothing else. Pure Node: no `zip` binary, no deps.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildZip } from '../bridge/lib/zip.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
const version = manifest.version;
// ARCHIVE-NOT-FOR-RELEASE: this is the full tree, bridge included. Releases ship
// exactly one file — dist/browser-agent-<version>.zip from pack-browser.mjs.
const OUT_DIR = path.join(ROOT, 'dist');
const OUT = path.join(OUT_DIR, `browser-agent-bridge-${version}.zip`);

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT })
  .toString('utf8')
  .split('\0')
  .filter(Boolean);

const zip = buildZip(tracked.map((rel) => ({ name: rel, data: fs.readFileSync(path.join(ROOT, rel)) })));

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(OUT, zip);

const sum = crypto.createHash('sha256').update(zip).digest('hex');
fs.writeFileSync(path.join(OUT_DIR, 'SHA256SUMS.txt'), `${sum}  ${path.basename(OUT)}\n`);

if (!tracked.includes('extension/manifest.json')) {
  throw new Error('extension/manifest.json missing — Chrome cannot load that folder');
}
if (!tracked.includes('start.bat')) {
  throw new Error('start.bat missing — the archive must work without a terminal');
}

process.stdout.write(`${path.basename(OUT)} — ${tracked.length} файлов, ${(zip.length / 1024).toFixed(0)} КБ\n`);
process.stdout.write(`sha256 ${sum}\n`);
process.stdout.write('Один архив: распаковать → start.bat → расширение лежит в папке extension\n');
