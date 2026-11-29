#!/usr/bin/env node
/**
 * Install skills/browser-agent into the agent skill directories that exist
 * (pattern from browser-use's `skill install`): copy the skill folder into
 * ~/.claude/skills and ~/.agents/skills, creating parents as needed. Idempotent
 * — a re-run overwrites the copy with the current tree.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SRC = path.join(ROOT, 'skills', 'browser-agent');

if (!fs.existsSync(path.join(SRC, 'SKILL.md'))) {
  process.stderr.write(`нет ${SRC}/SKILL.md\n`);
  process.exit(1);
}

const home = os.homedir();
const targets = [
  path.join(home, '.claude', 'skills', 'browser-agent'),
  path.join(home, '.agents', 'skills', 'browser-agent'),
];

const applied = [];
for (const dir of targets) {
  try {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.cpSync(SRC, dir, { recursive: true });
    applied.push(dir);
  } catch (err) {
    process.stderr.write(`не вышло в ${dir}: ${err.message}\n`);
  }
}

if (!applied.length) {
  process.stderr.write('ни один каталог скиллов не доступен\n');
  process.exit(1);
}
for (const dir of applied) process.stdout.write(`установлен: ${dir}\n`);
