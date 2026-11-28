#!/usr/bin/env node
/**
 * Runs every test/*.test.mjs with node --test.
 *
 * The glob is expanded here, not by the shell: `node --test 'test/*.test.mjs'`
 * does not work on Node 18 (no built-in glob) and does not work on Windows
 * (cmd does not expand globs). One file list, same behaviour everywhere.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = path.join(ROOT, 'test');
const files = fs.readdirSync(dir)
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()
  .map((name) => path.join('test', name));

if (!files.length) {
  process.stderr.write('no test files found\n');
  process.exit(1);
}

const extra = process.argv.slice(2);
const result = spawnSync(process.execPath, ['--test', ...extra, ...files], {
  cwd: ROOT,
  stdio: 'inherit'
});
process.exit(result.status === null ? 1 : result.status);
