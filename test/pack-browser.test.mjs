/**
 * The browser-only archive is what a frightened user actually downloads: it must
 * contain the extension and nothing that needs a terminal.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Reads only the central directory: no dependency, and it is the same list any
// unarchiver will show.
function listZip(buffer) {
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd > 0, 'end of central directory found');
  const count = buffer.readUInt16LE(eocd + 10);
  let at = buffer.readUInt32LE(eocd + 16);
  const names = [];
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(at), 0x02014b50, 'central directory entry signature');
    const nameLen = buffer.readUInt16LE(at + 28);
    const extraLen = buffer.readUInt16LE(at + 30);
    const commentLen = buffer.readUInt16LE(at + 32);
    names.push(buffer.toString('utf8', at + 46, at + 46 + nameLen));
    at += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

test('the browser-only zip holds the extension and no local process', async () => {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'pack-browser.mjs')], { cwd: ROOT });
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8')).version;
  const zipPath = path.join(ROOT, 'dist', `browser-agent-${version}.zip`);
  assert.ok(fs.existsSync(zipPath), 'archive built');

  const listing = listZip(fs.readFileSync(zipPath));

  assert.ok(listing.includes('extension/manifest.json'));
  assert.ok(listing.includes('extension/src/background.js'));
  assert.ok(listing.includes('extension/src/chatpanel.js'));
  assert.ok(listing.includes('extension/src/permission.html'));
  assert.ok(listing.some((n) => n.endsWith('.txt')), 'installation note inside');

  for (const name of listing) {
    assert.ok(!name.startsWith('bridge/'), 'no bridge in the browser-only archive');
    assert.ok(!name.startsWith('scripts/'), 'no scripts to run');
    assert.ok(!name.endsWith('.bat'), 'nothing to double-click');
    assert.ok(!name.endsWith('.ps1'), 'nothing to run in PowerShell');
  }
});

test('the same commit packs to the same bytes, so SHA256SUMS can be checked', () => {
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8')).version;
  const zipPath = path.join(ROOT, 'dist', `browser-agent-${version}.zip`);
  const env = { ...process.env };
  delete env.SOURCE_DATE_EPOCH;

  const pack = (extra = {}) => {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'pack-browser.mjs')], { cwd: ROOT, env: { ...env, ...extra } });
    return createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
  };

  const first = pack();
  assert.equal(pack(), first, 'two builds of one commit differ — the archive carries the clock');
  assert.notEqual(pack({ SOURCE_DATE_EPOCH: '1700000000' }), first, 'SOURCE_DATE_EPOCH must pin the timestamp');
});
