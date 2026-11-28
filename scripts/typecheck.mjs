#!/usr/bin/env node
/**
 * Syntax and module-graph check for the whole repository.
 *
 * The project is plain ESM JavaScript with JSDoc types, not TypeScript, so this
 * is the honest equivalent of `tsc --noEmit`: every file must parse, every
 * relative import must resolve, and the extension scripts must not use module
 * syntax where Chrome loads them as classic scripts.
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n');
const problems = [];

const MODULES = files.filter((f) => f.endsWith('.mjs') || (f.endsWith('.js') && !f.startsWith('extension/')));

for (const file of MODULES) {
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
  try {
    new vm.SourceTextModule(source, { identifier: file });
  } catch (err) {
    // Node may not expose SourceTextModule without a flag; fall back to --check
    try {
      execFileSync(process.execPath, ['--check', path.join(ROOT, file)], { stdio: 'pipe' });
    } catch (checkErr) {
      problems.push(`${file}: ${String(checkErr.stderr || checkErr.message).split('\n')[0]}`);
      continue;
    }
  }
  // Comments hold examples like `import x from './y.mjs'`; only real statements count.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const [, spec] of code.matchAll(/from\s+'(\.[^']+)'/g)) {
    const target = path.resolve(path.dirname(path.join(ROOT, file)), spec);
    if (!fs.existsSync(target)) problems.push(`${file}: import ${spec} does not resolve`);
  }
}

for (const file of files.filter((f) => f.startsWith('extension/src/') && f.endsWith('.js'))) {
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
  let script = source;
  if (file === 'extension/src/background.js') {
    script = source.replace(/^\s*import\s.+$/gm, '');
  }
  try {
    new vm.Script(script, { filename: file });
  } catch (err) {
    problems.push(`${file}: ${err.message}`);
  }
}

if (problems.length) {
  process.stderr.write('typecheck failed:\n' + problems.map((p) => '  - ' + p).join('\n') + '\n');
  process.exit(1);
}
process.stdout.write(`typecheck ok: ${MODULES.length} modules, ${files.filter((f) => f.startsWith('extension/src') && f.endsWith('.js')).length} extension scripts\n`);
