#!/usr/bin/env node
/**
 * Pack the extension into a load-unpacked zip for a release. Pure Node: no `zip`
 * binary, no dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildZip } from '../bridge/lib/zip.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EXT = path.join(ROOT, 'extension');
const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
const version = manifest.version;
const OUT_DIR = path.join(ROOT, 'dist');
const OUT = path.join(OUT_DIR, `browser-agent-bridge-extension-${version}.zip`);
const FULL_OUT = path.join(OUT_DIR, `browser-agent-bridge-${version}.zip`);

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const sources = walk(EXT).sort();
const files = sources.map((full) => {
  const rel = path.relative(EXT, full).split(path.sep).join('/');
  const stat = fs.statSync(full);
  return {
    // Files sit at the zip root: after "Extract All" Windows makes one folder
    // named after the zip, and that folder is the one to load unpacked.
    name: rel,
    data: fs.readFileSync(full)
  };
});

fs.mkdirSync(OUT_DIR, { recursive: true });
const zip = buildZip(files);
fs.writeFileSync(OUT, zip);

const full = buildZip(
  execFileSync('git', ['ls-files', '-z'], { cwd: ROOT }).toString('utf8').split('\0')
    .filter(Boolean)
    .map((rel) => ({ name: rel, data: fs.readFileSync(path.join(ROOT, rel)) }))
);
fs.writeFileSync(FULL_OUT, full);

const sum = crypto.createHash('sha256').update(zip).digest('hex');
const fullSum = crypto.createHash('sha256').update(full).digest('hex');
fs.writeFileSync(
  path.join(OUT_DIR, 'SHA256SUMS.txt'),
  `${sum}  ${path.basename(OUT)}\n${fullSum}  ${path.basename(FULL_OUT)}\n`
);

if (!files.some((f) => f.name === 'manifest.json')) {
  throw new Error('manifest.json must sit at the zip root — Chrome loads the folder that holds it');
}

process.stdout.write(`${path.relative(ROOT, OUT)} — ${files.length} файлов, ${(zip.length / 1024).toFixed(0)} КБ\n`);
process.stdout.write(`sha256 ${sum}\n`);
process.stdout.write(`${path.relative(ROOT, FULL_OUT)} — ${execFileSync('git', ['ls-files'], { cwd: ROOT }).toString().trim().split('\n').length} файлов, ${(full.length / 1024).toFixed(0)} КБ\n`);
process.stdout.write(`sha256 ${fullSum}\n`);
process.stdout.write('Распакуйте архив и выберите папку, в которой лежит manifest.json\n');
