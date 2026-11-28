#!/usr/bin/env node
/**
 * Pin the extension ID: Chrome derives it from the public key in the manifest,
 * so the bridge can message the extension without the user pasting anything.
 * The private key is discarded — unpacked builds only need the public half.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MANIFEST = path.join(ROOT, 'extension', 'manifest.json');

const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const der = publicKey.export({ type: 'spki', format: 'der' });
const key = der.toString('base64');

const digest = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
const id = [...digest].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');

const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
manifest.key = key;
fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');

process.stdout.write(`extension id: ${id}\n`);
