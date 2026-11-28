/**
 * The update path downloads a zip and writes it into the extension folder, so
 * the two things worth proving are: it lands where expected, and it cannot be
 * tricked into writing outside that folder.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { buildZip } from '../bridge/lib/zip.mjs';
import { applyUpdate, checkUpdate, normalizeEntries, extensionVersion } from '../bridge/lib/update.mjs';
import { startBridge } from '../bridge/server.mjs';

const TOKEN = 'update-test-token';

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bab-update-'));
}

function zipFetch(entries) {
  const buf = buildZip(entries);
  return async () => ({ ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) });
}

test('an update lands in the extension folder and reports its version', async () => {
  const target = tmpdir();
  const result = await applyUpdate({
    assetUrl: 'https://example.invalid/x.zip',
    target,
    fetchImpl: zipFetch([
      { name: 'manifest.json', data: JSON.stringify({ version: '9.9.9' }) },
      { name: 'src/background.js', data: '// new' },
      { name: 'icons/icon16.png', data: 'png' }
    ])
  });

  assert.equal(result.version, '9.9.9');
  assert.equal(result.files, 3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8')).version, '9.9.9');
  assert.equal(fs.readFileSync(path.join(target, 'src', 'background.js'), 'utf8'), '// new');
});

test('the all-in-one archive only updates the extension folder', () => {
  const normalized = normalizeEntries([
    { name: 'extension/manifest.json', data: Buffer.from('{}') },
    { name: 'extension/src/background.js', data: Buffer.from('x') },
    { name: 'bridge/server.mjs', data: Buffer.from('not for chrome') },
    { name: 'start.bat', data: Buffer.from('launcher') }
  ]);
  assert.deepEqual(normalized.map((f) => f.name).sort(), ['manifest.json', 'src/background.js']);
});

test('a wrapping folder in the archive is stripped', () => {
  const normalized = normalizeEntries([
    { name: 'browser-agent-bridge-1.0.2/manifest.json', data: Buffer.from('{}') },
    { name: 'browser-agent-bridge-1.0.2/src/a.js', data: Buffer.from('x') }
  ]);
  assert.deepEqual(normalized.map((f) => f.name).sort(), ['manifest.json', 'src/a.js']);
});

test('entries that try to escape the folder are ignored', async () => {
  const target = tmpdir();
  const escaped = path.join(target, '..', 'escape.txt');

  const result = await applyUpdate({
    assetUrl: 'https://example.invalid/x.zip',
    target,
    fetchImpl: zipFetch([
      { name: 'manifest.json', data: JSON.stringify({ version: '9.9.9' }) },
      { name: '../escape.txt', data: 'nope' }
    ])
  });

  assert.equal(result.files, 1, 'only the manifest is written');
  assert.equal(fs.existsSync(escaped), false, 'nothing lands outside the target');
});

test('an archive without a manifest is refused', async () => {
  await assert.rejects(
    applyUpdate({
      assetUrl: 'https://example.invalid/x.zip',
      target: tmpdir(),
      fetchImpl: zipFetch([{ name: 'readme.txt', data: 'hi' }])
    }),
    /manifest/
  );
});

test('checkUpdate reads the published release and compares versions', async () => {
  const feed = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      tag_name: 'v99.0.0',
      html_url: 'https://example.invalid/release',
      body: 'notes',
      assets: [{ name: 'browser-agent-bridge-extension-99.0.0.zip', browser_download_url: 'https://example.invalid/a.zip' }]
    })
  });

  const result = await checkUpdate({ fetchImpl: feed });
  assert.equal(result.current, extensionVersion());
  assert.equal(result.latest, '99.0.0');
  assert.equal(result.newer, true);
  assert.equal(result.assetUrl, 'https://example.invalid/a.zip');
});

test('the bridge exposes the update check without inventing a newer version', async () => {
  const feed = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ tag_name: 'v0.0.1', assets: [] }));
  });
  await new Promise((r) => feed.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${feed.address().port}/latest`;
  const previous = process.env.BROWSER_AGENT_UPDATE_URL;
  process.env.BROWSER_AGENT_UPDATE_URL = url;

  const bridge = await startBridge({ port: 0, token: TOKEN, quiet: true });
  try {
    const res = await fetch(`${bridge.url}/v1/update/check`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` }
    });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.latest, '0.0.1');
    assert.equal(data.newer, false, 'an older tag is not an update');

    const anonymous = await fetch(`${bridge.url}/v1/update/check`, { method: 'POST' });
    assert.equal(anonymous.status, 401, 'the update API needs the token');
  } finally {
    await bridge.close();
    await new Promise((r) => feed.close(r));
    if (previous === undefined) delete process.env.BROWSER_AGENT_UPDATE_URL;
    else process.env.BROWSER_AGENT_UPDATE_URL = previous;
  }
});

test('the update page is served and asks the extension to reload', async () => {
  const bridge = await startBridge({ port: 0, token: TOKEN, quiet: true });
  try {
    const res = await fetch(`${bridge.url}/update`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('/v1/update/apply'), 'the page can apply an update');
    assert.ok(html.includes('type: \'reload\''), 'and asks the extension to reload itself');
  } finally {
    await bridge.close();
  }
});
