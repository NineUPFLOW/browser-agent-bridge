/**
 * Chrome derives an extension ID from the public key in the manifest, so a
 * pinned `key` makes the ID predictable — that is what lets the bridge page
 * push the token into the extension without the user typing anything.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MANIFEST = path.join(ROOT, '..', 'extension', 'manifest.json');

export function extensionId() {
  const pinned = (process.env.BROWSER_AGENT_EXTENSION_ID || '').trim();
  if (pinned) return pinned;

  try {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    if (!manifest.key) return '';
    const der = Buffer.from(manifest.key, 'base64');
    const hex = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
    return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
  } catch {
    return '';
  }
}
