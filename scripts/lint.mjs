#!/usr/bin/env node
/**
 * Repository rules that are cheaper to enforce than to remember. Runs in CI and
 * before a release. Every check here failed at least once for real.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const problems = [];
const checked = [];

const fail = (rule, detail) => problems.push(`${rule}: ${detail}`);

function tracked() {
  return execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n');
}

/* 1. Secrets ------------------------------------------------------------- */
const SECRET_PATTERNS = [
  [/sk-[A-Za-z0-9]{20,}/, 'OpenAI-style key'],
  [/AKIA[0-9A-Z]{16}/, 'AWS access key id'],
  [/gh[pousr]_[A-Za-z0-9]{30,}/, 'GitHub token'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
  [/eyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\./, 'JWT'],
  [/(api[_-]?key|secret|password|passwd|token)\s*[:=]\s*["'][A-Za-z0-9_\-+/=]{16,}["']/i, 'hardcoded credential']
];
const ALLOWED = new Set([
  'test/bridge.test.mjs',   // literal runtime token used by the local test bridge
  'test/sdk.test.mjs',
  'test/cli.test.mjs',
  'test/policy.test.mjs',
  'test/tunnel.test.mjs',
  'test/native.test.mjs',
  'test/update.test.mjs',
  'scripts/lint.mjs'        // the patterns themselves
]);

for (const file of tracked()) {
  if (file === 'package-lock.json') continue;
  if (!/\.(m?js|json|md|html|bat|sh|command|ps1|css|yml|yaml|example)$/.test(file)) continue;
  let text;
  try { text = fs.readFileSync(path.join(ROOT, file), 'utf8'); } catch { continue; }
  for (const [re, label] of SECRET_PATTERNS) {
    const match = re.exec(text);
    if (!match) continue;
    if (ALLOWED.has(file)) continue;
    const line = text.slice(0, match.index).split('\n').length;
    fail('secret', `${file}:${line} looks like a ${label}`);
  }
}
checked.push('secrets');

/* 2. Manifest ------------------------------------------------------------ */
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
const KNOWN_PERMISSIONS = new Set([
  'tabs', 'tabGroups', 'scripting', 'storage', 'downloads', 'notifications',
  'sidePanel', 'alarms', 'activeTab', 'webNavigation', 'cookies', 'debugger',
  'offscreen'
]);

if (manifest.manifest_version !== 3) fail('manifest', 'must be Manifest V3');
for (const perm of manifest.permissions || []) {
  if (!KNOWN_PERMISSIONS.has(perm)) fail('manifest', `permission ${perm} is not justified in docs/SECURITY.md`);
}
if (!(manifest.permissions || []).includes('debugger')) {
  fail('manifest', 'debugger must be a required permission: Chrome silently drops it from optional_permissions and chrome.permissions.request then fails with "Only permissions specified in the manifest may be requested"');
}
if ((manifest.optional_permissions || []).includes('debugger')) {
  fail('manifest', 'debugger may not be optional: Chrome does not honour it there (see the rule above)');
}
if ((manifest.permissions || []).includes('<all_urls>')) fail('manifest', 'host access belongs in host_permissions');
checked.push('manifest');

/* 3. Tool contract ------------------------------------------------------- */
const tools = fs.readFileSync(path.join(ROOT, 'bridge', 'lib', 'tools.mjs'), 'utf8');
const background = fs.readFileSync(path.join(ROOT, 'extension', 'src', 'background.js'), 'utf8');
const contractNames = [...tools.matchAll(/^\s{4}name: '([a-z_0-9]+)'/gm)].map((m) => m[1]);
const handlerBlock = background.slice(background.indexOf('const HANDLERS = {'));
const handlerNames = [...handlerBlock.matchAll(/^\s{2}(?:async )?([a-z_][a-z0-9_]*)\(/gm)].map((m) => m[1]);
for (const name of contractNames) {
  if (!handlerNames.includes(name)) fail('contract', `${name} is in the tool contract but the extension has no handler`);
}
checked.push('contract');

/* 4. Launchers ----------------------------------------------------------- */
for (const file of ['start.bat', 'start-cloud.bat']) {
  const bytes = fs.readFileSync(path.join(ROOT, file));
  const text = bytes.toString('latin1');
  const bare = (text.match(/\n/g) || []).length - (text.match(/\r\n/g) || []).length;
  if (bare !== 0) fail('launcher', `${file} has ${bare} bare LF line endings`);
  if (bytes.some((b) => b > 127)) fail('launcher', `${file} has non-ASCII bytes`);
}
checked.push('launchers');

/* 5. Docs mentioned in the task must exist ------------------------------- */
const REQUIRED_DOCS = [
  'README.md', 'LICENSE', 'SECURITY.md', 'CONTRIBUTING.md', 'CODE_OF_CONDUCT.md',
  'ARCHITECTURE.md', 'PROTOCOL.md', 'API.md', 'DEVELOPMENT.md', 'TESTING.md',
  'TROUBLESHOOTING.md', 'CHANGELOG.md'
];
for (const doc of REQUIRED_DOCS) {
  if (!fs.existsSync(path.join(ROOT, doc))) fail('docs', `${doc} is missing`);
}
checked.push('docs');

/* 5b. One version, one tool count ---------------------------------------- */
// Four files repeat the version and two repeat the tool count; they drifted
// before (server.json said 2.7.0 while the package was 2.8.1, the store copy
// said 39 tools when there were 48). A release is not a release until these
// agree, so the check runs with the other gates instead of in someone's head.
const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const serverJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'server.json'), 'utf8'));
const version = packageJson.version;
if (manifest.version !== version) {
  fail('versions', `manifest.json says ${manifest.version}, package.json says ${version}`);
}
if (serverJson.version !== version) {
  fail('versions', `server.json says ${serverJson.version}, package.json says ${version}`);
}
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
if (lock.version !== version || lock.packages?.['']?.version !== version) {
  fail('versions', `package-lock.json says ${lock.version}, package.json says ${version}`);
}
const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
if (!new RegExp(`^## ${version.replace(/\./g, '\\.')} `, 'm').test(changelog)) {
  fail('versions', `CHANGELOG.md has no "## ${version}" section`);
}
if (serverJson.homepage && !serverJson.homepage.includes('NineUPFLOW/browser-agent-bridge')) {
  fail('versions', `server.json points at ${serverJson.homepage}, not this repository`);
}
const toolCount = (() => {
  const src = fs.readFileSync(path.join(ROOT, 'bridge', 'lib', 'tools.mjs'), 'utf8');
  return [...src.matchAll(/^\s{4}name: '/gm)].length;
})();
if (serverJson.capabilities?.tools?.count !== toolCount) {
  fail('versions', `server.json advertises ${serverJson.capabilities?.tools?.count} tools, the catalog has ${toolCount}`);
}
const store = fs.readFileSync(path.join(ROOT, 'CHROMEWEBSTORE.md'), 'utf8');
const storeCount = /(\d+) инструмент/.exec(store);
if (storeCount && Number(storeCount[1]) !== toolCount) {
  fail('versions', `CHROMEWEBSTORE.md says ${storeCount[1]} tools, the catalog has ${toolCount}`);
}
checked.push('versions');

/* 6. Unfinished markers -------------------------------------------------- */
for (const file of tracked()) {
  if (!/\.(m?js|html|css)$/.test(file) || file.startsWith('test/') || file === 'scripts/lint.mjs') continue;
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const hit = /\b(TODO|FIXME|HACK|XXX|NotImplemented)\b/.exec(text);
  if (hit) fail('unfinished', `${file} contains ${hit[1]}`);
}
checked.push('unfinished');

/* 7. No secrets in git history ------------------------------------------- */
try {
  const history = execFileSync('git', ['log', '-p', '--all'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  for (const [re, label] of SECRET_PATTERNS.slice(0, 5)) {
    if (re.test(history)) fail('history', `history contains what looks like a ${label}`);
  }
} catch {
  // no git available: the working tree checks still ran
}
checked.push('history');

if (problems.length) {
  process.stderr.write('lint failed:\n' + problems.map((p) => '  - ' + p).join('\n') + '\n');
  process.exit(1);
}
process.stdout.write(`lint ok: ${checked.join(', ')}\n`);
