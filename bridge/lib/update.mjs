/**
 * Update the unpacked extension from a published release, straight from the
 * browser page. No terminal, no zip juggling: the bridge downloads the asset,
 * unpacks it over `extension/`, and the page asks the extension to reload.
 *
 * Nothing here runs in the background — the release is fetched only when the
 * user presses the button.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EXT_DIR = path.join(ROOT, '..', 'extension');
const DEFAULT_FEED = 'https://api.github.com/repos/NineUPFLOW/browser-agent-bridge/releases/latest';

export function extensionVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8')).version || '';
  } catch {
    return '';
  }
}

function newer(a, b) {
  const parse = (v) => String(v || '0').split(/[.+-]/).slice(0, 3).map((n) => parseInt(n, 10) || 0);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i += 1) {
    if (x[i] !== y[i]) return x[i] > y[i];
  }
  return false;
}

export async function checkUpdate({ feed, fetchImpl = fetch } = {}) {
  const url = feed || process.env.BROWSER_AGENT_UPDATE_URL || DEFAULT_FEED;
  const current = extensionVersion();

  const res = await fetchImpl(url, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'browser-agent-bridge' },
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error(`релиз не получен: HTTP ${res.status}`);

  const release = await res.json();
  const latest = String(release.tag_name || release.name || '').replace(/^v/, '');
  const assets = release.assets || [];
  const zipAssets = assets.filter((a) => /\.zip$/i.test(a.name));
  // The all-in-one archive is the one to take: it is the only asset we publish.
  const asset = zipAssets.find((a) => /^browser-agent-bridge-\d/.test(a.name)) || zipAssets[0] || assets[0];

  return {
    current,
    latest,
    newer: newer(latest, current),
    page: release.html_url || null,
    assetName: asset ? asset.name : null,
    assetUrl: asset ? asset.browser_download_url || asset.url : null,
    notes: (release.body || '').slice(0, 4000)
  };
}

/* ------------------------------------------------------------------ unzip */

function readEntry(buf, offset) {
  const method = buf.readUInt16LE(offset + 10);
  const compSize = buf.readUInt32LE(offset + 20);
  const size = buf.readUInt32LE(offset + 24);
  const nameLen = buf.readUInt16LE(offset + 28);
  const extraLen = buf.readUInt16LE(offset + 30);
  const commentLen = buf.readUInt16LE(offset + 32);
  const localOffset = buf.readUInt32LE(offset + 42);
  const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
  return { method, compSize, size, localOffset, name, next: offset + 46 + nameLen + extraLen + commentLen };
}

function inflateAll(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('это не zip');
  const count = buf.readUInt16LE(eocd + 10);
  let cursor = buf.readUInt32LE(eocd + 16);
  const files = [];

  for (let i = 0; i < count; i += 1) {
    const entry = readEntry(buf, cursor);
    cursor = entry.next;
    if (entry.name.endsWith('/')) continue;

    const localNameLen = buf.readUInt16LE(entry.localOffset + 26);
    const localExtraLen = buf.readUInt16LE(entry.localOffset + 28);
    const start = entry.localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(start, start + entry.compSize);
    const data = entry.method === 0 ? raw : zlib.inflateRawSync(raw);
    files.push({ name: entry.name, data });
  }
  return files;
}

/**
 * Reduce an archive to the extension subtree. The release ships one zip holding
 * the whole project, so `extension/` is rebased to the root and everything else
 * (bridge, launchers, docs) is dropped — this folder is loaded by Chrome as-is.
 */
export function normalizeEntries(files) {
  const hasNested = files.some((f) => f.name === 'extension/manifest.json');
  let items = files;

  if (hasNested) {
    items = files
      .filter((f) => f.name.startsWith('extension/'))
      .map((f) => ({ name: f.name.slice('extension/'.length), data: f.data }));
  } else {
    const roots = new Set(files.map((f) => f.name.split('/')[0]));
    const wrapped = roots.size === 1
      && files.every((f) => f.name.includes('/'))
      && !files.some((f) => f.name === 'manifest.json');
    if (wrapped) {
      items = files.map((f) => ({ name: f.name.split('/').slice(1).join('/'), data: f.data }));
    }
  }

  return items.filter((f) => f.name && !f.name.startsWith('.'));
}

export async function applyUpdate({ assetUrl, target = EXT_DIR, fetchImpl = fetch } = {}) {
  if (!assetUrl) throw new Error('нет ссылки на архив');
  const res = await fetchImpl(assetUrl, {
    headers: { 'User-Agent': 'browser-agent-bridge' },
    signal: AbortSignal.timeout(60000)
  });
  if (!res.ok) throw new Error(`архив не скачался: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());

  const files = normalizeEntries(inflateAll(buf));
  if (!files.some((f) => f.name === 'manifest.json')) throw new Error('в архиве нет manifest.json');

  const manifest = JSON.parse(files.find((f) => f.name === 'manifest.json').data.toString('utf8'));
  const root = path.resolve(target);
  let written = 0;

  for (const file of files) {
    const dest = path.resolve(root, file.name);
    if (!dest.startsWith(root + path.sep)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, file.data);
    written += 1;
  }

  return { version: manifest.version, files: written, target: root };
}
