#!/usr/bin/env node
/**
 * Registers the native messaging host.
 *
 * Chrome needs an executable path in the host manifest. On Windows that is a
 * small .cmd wrapper — written as ASCII with CRLF, because cmd.exe parses batch
 * files as bytes. The registry key lives under HKCU: no administrator rights and
 * nothing outside the user's own profile.
 *
 *   node scripts/install-native.mjs           # show what would change
 *   node scripts/install-native.mjs --yes     # do it
 *   node scripts/install-native.mjs --uninstall
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HOST_NAME = 'com.browser_agent.bridge';
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));

const apply = process.argv.includes('--yes');
const uninstall = process.argv.includes('--uninstall');

/** Chrome derives the id from the manifest "key", so it is never duplicated by hand. */
export function extensionIdFromKey(base64Key) {
  const der = Buffer.from(base64Key, 'base64');
  const hex = createHash('sha256').update(der).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

const extensionId = manifest.key ? extensionIdFromKey(manifest.key) : null;

function hostDir() {
  if (process.platform === 'win32') return path.join(ROOT, 'native');
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts');
  }
  return path.join(os.homedir(), '.config', 'google-chrome', 'NativeMessagingHosts');
}

function wrapperPath() {
  return path.join(ROOT, 'native', process.platform === 'win32' ? 'run-native.cmd' : 'run-native.sh');
}

function writeWrapper() {
  const target = wrapperPath();
  const host = path.join(ROOT, 'native', 'host.mjs');
  if (process.platform === 'win32') {
    const body = [
      '@echo off',
      'rem Chrome starts this to talk to the extension. ASCII only: cmd reads bytes.',
      `"${process.execPath}" "${host}"`
    ].join('\r\n') + '\r\n';
    fs.writeFileSync(target, body, { encoding: 'latin1', mode: 0o755 });
  } else {
    fs.writeFileSync(target, `#!/bin/sh\nexec "${process.execPath}" "${host}"\n`, { mode: 0o755 });
  }
  return target;
}

function writeManifest(command) {
  if (!extensionId) {
    process.stderr.write('manifest.json has no "key": add one so the extension id is stable\n');
    process.exit(1);
  }
  const file = path.join(hostDir(), `${HOST_NAME}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    name: HOST_NAME,
    description: 'Browser Agent native messaging host',
    path: command,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`]
  }, null, 2) + '\n');
  return file;
}

function registryKey() {
  return `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`;
}

function main() {
const plan = uninstall
  ? [
      `remove ${path.join(hostDir(), `${HOST_NAME}.json`)}`,
      ...(process.platform === 'win32' ? ['remove the HKCU registry key'] : [])
    ]
  : [
      `write ${wrapperPath()}`,
      `write ${path.join(hostDir(), `${HOST_NAME}.json`)}`,
      process.platform === 'win32' ? 'add the HKCU registry key' : 'no registry needed on this platform'
    ];

plan.push(`extension id: ${extensionId || 'unknown (no "key" in manifest.json)'}`);

if (!apply) {
  process.stdout.write('Dry run. Would:\n' + plan.map((line) => '  - ' + line).join('\n') + '\n\nRe-run with --yes.\n');
  process.exit(0);
}

const manifestFile = path.join(hostDir(), `${HOST_NAME}.json`);

if (uninstall) {
  try { fs.unlinkSync(manifestFile); } catch { /* already gone */ }
  if (process.platform === 'win32') {
    try { execFileSync('reg', ['delete', registryKey(), '/f'], { stdio: 'pipe' }); } catch { /* already gone */ }
  }
  process.stdout.write('Native host removed.\n');
  process.exit(0);
}

const command = writeWrapper();
const written = writeManifest(command);
if (process.platform === 'win32') {
  execFileSync('reg', ['add', registryKey(), '/ve', '/t', 'REG_SZ', '/d', written, '/f'], { stdio: 'pipe' });
}

process.stdout.write([
  'Native host registered.',
  `  manifest: ${written}`,
  `  command:  ${command}`,
  ...(process.platform === 'win32' ? [`  registry: ${registryKey()}`] : []),
  '',
  'Reload the extension; an agent can then talk to it without any local port.'
].join('\n') + '\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) main();
