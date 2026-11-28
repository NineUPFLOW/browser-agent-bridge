import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const BRIDGE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const TOKEN_FILE = path.join(BRIDGE_DIR, '.token');

/**
 * Token resolution order: env -> bridge/.token -> (optionally) freshly created
 * file with 0600 permissions. Never written anywhere else.
 */
export function loadToken({ create = false } = {}) {
  const fromEnv = (process.env.BROWSER_AGENT_TOKEN || '').trim();
  if (fromEnv) return fromEnv;

  try {
    const stored = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (stored) return stored;
  } catch { /* no file yet */ }

  if (!create) return '';

  const token = randomBytes(24).toString('base64url');
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 });
  return token;
}

export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8765';
