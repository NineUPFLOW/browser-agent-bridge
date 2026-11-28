/**
 * A double-clickable .bat is the first thing a user runs, and it is the easiest
 * thing to break from a Linux dev box: LF endings and UTF-8 Russian turn every
 * echo into "'<word>' is not recognized as an internal or external command".
 * These checks are byte-level on purpose.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BATS = ['start.bat', 'start-cloud.bat'];

for (const name of BATS) {
  test(`${name} stays runnable by cmd.exe`, () => {
    const bytes = fs.readFileSync(path.join(ROOT, name));
    const text = bytes.toString('latin1');

    const nonAscii = [...bytes].filter((b) => b > 127).length;
    assert.equal(nonAscii, 0, 'cmd parses bytes: non-ASCII text becomes a command');

    const bareLf = (text.match(/(?<!\r)\n/g) || []).length;
    assert.equal(bareLf, 0, 'every line must end with CRLF');
    assert.ok(text.includes('\r\n'), 'file must actually use CRLF');

    const lines = text.split('\r\n').map((line) => line.trim()).filter(Boolean);
    assert.ok(lines[0].startsWith('@echo off'), 'no command may run before @echo off');

    const labels = new Set(lines.filter((l) => l.startsWith(':')).map((l) => l.slice(1)));
    for (const line of lines) {
      const target = line.match(/^goto\s+:?(\w+)/i);
      if (target) assert.ok(labels.has(target[1]), `goto ${target[1]} must have a label`);
    }

    assert.ok(!/\(\s*$/.test(lines.join('\n')), 'no multi-line blocks: they break with this parser');
  });
}

test('the Node downloader is ASCII so it runs under any console code page', () => {
  const bytes = fs.readFileSync(path.join(ROOT, 'scripts', 'get-node.ps1'));
  assert.equal([...bytes].filter((b) => b > 127).length, 0);
  assert.ok(bytes.toString('utf8').includes('Expand-Archive'));
});

test('everything a launcher calls exists', () => {
  for (const name of BATS) {
    const text = fs.readFileSync(path.join(ROOT, name), 'utf8');
    for (const match of text.matchAll(/"%~dp0([^"]+)"/g)) {
      const rel = match[1].replace(/\\/g, '/');
      if (rel.startsWith('.node/') || rel === '') continue; // created on first run
      assert.ok(fs.existsSync(path.join(ROOT, rel)), `${name} calls ${match[1]}, which is missing`);
    }
  }
});
