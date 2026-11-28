/**
 * Drift guards: the manifest, the tool catalog, the service-worker handlers and
 * the panel must agree. These tests catch the boring breakages (renamed tool,
 * missing file, missing permission) that are painful to debug inside Chrome.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOL_DEFINITIONS, TOOL_NAMES } from '../bridge/lib/tools.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EXT = path.join(ROOT, 'extension');
const BRIDGE = path.join(ROOT, 'bridge');
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');

const manifest = JSON.parse(read(EXT, 'manifest.json'));
const background = read(EXT, 'src', 'background.js');
const panel = read(EXT, 'src', 'panel.js');

function handlersInBackground() {
  const start = background.indexOf('const HANDLERS = {');
  assert.ok(start > 0, 'HANDLERS block not found');
  const end = background.indexOf('\n};', start);
  assert.ok(end > start, 'end of HANDLERS block not found');
  const block = background.slice(start, end);
  return [...block.matchAll(/^\s{2}async ([A-Za-z_][\w]*)\s*\(/gm)].map((m) => m[1]);
}

test('manifest declares every file it points at', () => {
  const files = [
    manifest.background.service_worker,
    manifest.side_panel.default_path,
    manifest.options_page,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    ...manifest.content_scripts.flatMap((cs) => cs.js)
  ];
  for (const file of files) {
    assert.ok(fs.existsSync(path.join(EXT, file)), `missing file: ${file}`);
  }
});

test('the service worker implements exactly the catalog tools', () => {
  const handlers = handlersInBackground().sort();
  const tools = [...TOOL_NAMES].sort();
  assert.deepEqual(handlers, tools, 'HANDLERS and TOOL_DEFINITIONS drifted apart');
});

test('every tool has a description and an object schema', () => {
  const seen = new Set();
  for (const tool of TOOL_DEFINITIONS) {
    assert.ok(!seen.has(tool.name), 'duplicate tool: ' + tool.name);
    seen.add(tool.name);
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 20, `${tool.name} needs a real description`);
    assert.equal(tool.inputSchema.type, 'object', `${tool.name} schema must be an object`);
  }
});

test('panel samples only reference real tools', () => {
  const start = panel.indexOf('const TOOL_SAMPLES = [');
  const end = panel.indexOf('];', start);
  const block = panel.slice(start, end);
  const names = [...block.matchAll(/\['([a-z_]+)',/g)].map((m) => m[1]);
  assert.ok(names.length > 5);
  for (const name of names) {
    assert.ok(TOOL_NAMES.includes(name), `panel sample for unknown tool: ${name}`);
  }
});

test('declares the permissions the code actually uses', () => {
  const granted = new Set([...(manifest.permissions || []), ...(manifest.optional_permissions || [])]);
  const needed = {
    'chrome.debugger': 'debugger',
    'chrome.tabGroups': 'tabGroups',
    'chrome.downloads': 'downloads',
    'chrome.notifications': 'notifications',
    'chrome.sidePanel': 'sidePanel',
    'chrome.scripting': 'scripting',
    'chrome.alarms': 'alarms',
    'chrome.storage': 'storage',
    'chrome.tabs': 'tabs'
  };
  for (const [api, permission] of Object.entries(needed)) {
    if (!background.includes(api + '.')) continue;
    assert.ok(granted.has(permission), `code uses ${api} but the manifest does not ask for "${permission}"`);
  }
});

test('extension pages ship no inline scripts (MV3 CSP would block them)', () => {
  for (const file of ['sidepanel.html', 'options.html']) {
    const html = read(EXT, 'src', file);
    const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
      .filter((m) => m[1].trim().length > 0);
    assert.equal(inline.length, 0, `${file} contains an inline script`);
  }
});

test('the content script never needs remote code', () => {
  for (const file of ['content.js', 'extract.js', 'pagehook.js']) {
    // The SVG XML namespace is an identifier, not a fetch target.
    const src = read(EXT, 'src', file).replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '');
    assert.ok(!/https?:\/\/(?!127\.0\.0\.1|localhost)/.test(src), `${file} references a remote URL`);
  }
});

test('panel.js only touches ids that exist in sidepanel.html', () => {
  const html = read(EXT, 'src', 'sidepanel.html');
  const ids = new Set([...html.matchAll(/id="([\w-]+)"/g)].map((m) => m[1]));
  const used = [...panel.matchAll(/\$\('([\w-]+)'\)/g)].map((m) => m[1]);
  assert.ok(used.length > 5, 'panel.js should wire a bunch of elements');
  for (const id of used) {
    assert.ok(ids.has(id), `panel.js refers to missing element #${id}`);
  }
});

test('pages only reference local assets that exist', () => {
  for (const file of ['sidepanel.html', 'options.html']) {
    const html = read(EXT, 'src', file);
    for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      const ref = match[1];
      if (/^(https?:|data:|#)/.test(ref)) continue;
      assert.ok(fs.existsSync(path.join(EXT, 'src', ref)), `${file} -> missing ${ref}`);
    }
  }
});

test('the manifest pins an extension id and only trusts localhost for pairing', () => {
  const manifest = JSON.parse(read(EXT, 'manifest.json'));

  assert.ok(manifest.key, 'a pinned key gives the extension a stable id');
  const der = Buffer.from(manifest.key, 'base64');
  assert.equal(der.length > 200, true, 'the key is a real RSA public key');

  const matches = manifest.externally_connectable && manifest.externally_connectable.matches;
  assert.ok(Array.isArray(matches) && matches.length, 'externally_connectable is declared');
  for (const pattern of matches) {
    assert.ok(/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/\*$/.test(pattern),
      `${pattern} must stay on localhost — remote pages must not be able to pair`);
  }
});

test('every page the bridge serves is generated locally', () => {
  for (const file of ['server.mjs', 'mcp.mjs', 'cli.mjs']) {
    const src = read(BRIDGE, file).replace(/http:\/\/127\.0\.0\.1(:\d+)?/g, '');
    assert.ok(!/https:\/\//.test(src), `${file} fetches something over the network`);
  }
});
