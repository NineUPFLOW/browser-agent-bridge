#!/usr/bin/env node
/**
 * Native messaging host. Chrome starts this process and talks to it over stdin
 * and stdout with a 4-byte little-endian length prefix in front of every JSON
 * message. The host forwards each request to the local bridge, so an agent can
 * reach the extension without any listening socket.
 *
 * stdout is the protocol channel: nothing else may ever be written there.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const BASE = (process.env.BROWSER_AGENT_URL || 'http://127.0.0.1:8765').replace(/\/+$/, '');

/** The bridge prints this token once; the host reads the same file the SDK does. */
function readToken() {
  if (process.env.BROWSER_AGENT_TOKEN) return process.env.BROWSER_AGENT_TOKEN.trim();
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, '..', 'bridge', '.token'),
    path.join(os.homedir(), '.browser-agent', 'token')
  ];
  for (const file of candidates) {
    try {
      const value = fs.readFileSync(file, 'utf8').trim();
      if (value) return value;
    } catch { /* not there */ }
  }
  return '';
}

const TOKEN = readToken();

function log(...args) {
  process.stderr.write(args.join(' ') + '\n');
}

function readFrames(stream, onMessage) {
  let buffer = Buffer.alloc(0);
  stream.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 4) return;
      const length = buffer.readUInt32LE(0);
      if (length === 0 || length > 64 * 1024 * 1024) {
        log('bad frame length', length);
        process.exit(1);
      }
      if (buffer.length < 4 + length) return;
      const body = buffer.subarray(4, 4 + length).toString('utf8');
      buffer = buffer.subarray(4 + length);
      let message;
      try {
        message = JSON.parse(body);
      } catch (err) {
        log('bad json', err.message);
        continue;
      }
      onMessage(message);
    }
  });
}

function writeFrame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([header, body]));
}

async function forward(message) {
  const id = message.id || null;
  const action = message.action || message.name;
  const params = message.params || message.args || {};

  if (action === 'ping') return { id, success: true, result: { pong: true }, error: null };

  let res;
  try {
    res = await fetch(`${BASE}/v1/tool`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {})
      },
      body: JSON.stringify({ id: id || undefined, action, params, timeoutMs: message.timeoutMs })
    });
  } catch (err) {
    return {
      id, success: false, result: null,
      error: { code: 'TRANSPORT_ERROR', message: `Мост недоступен по адресу ${BASE}: ${err.message}` }
    };
  }

  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false) {
    return {
      id: body.id || id, success: false, result: null,
      error: body.error || { code: 'TOOL_FAILED', message: `HTTP ${res.status}` }
    };
  }
  return { id: body.id || id, success: true, result: body.result, error: null };
}

readFrames(process.stdin, (message) => {
  forward(message)
    .then(writeFrame)
    .catch((err) => writeFrame({
      id: message.id || null,
      success: false,
      result: null,
      error: { code: 'INTERNAL', message: String((err && err.message) || err) }
    }));
});

process.stdin.on('end', () => process.exit(0));
process.on('uncaughtException', (err) => {
  log('uncaught', err && err.stack ? err.stack : String(err));
  process.exit(1);
});
