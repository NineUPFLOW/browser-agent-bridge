/**
 * Native messaging framing and forwarding. Chrome's wire format is four
 * little-endian length bytes in front of UTF-8 JSON — easy to get wrong and
 * invisible until a real browser refuses to start the host.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startBridge } from '../bridge/server.mjs';
import { extensionIdFromKey } from '../scripts/install-native.mjs';

const HOST = fileURLToPath(new URL('../native/host.mjs', import.meta.url));
const TOKEN = 'native-test-token';

function frame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

function readFrames(stream) {
  let buffer = Buffer.alloc(0);
  const out = [];
  stream.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 4) return;
      const len = buffer.readUInt32LE(0);
      if (buffer.length < 4 + len) return;
      out.push(JSON.parse(buffer.subarray(4, 4 + len).toString('utf8')));
      buffer = buffer.subarray(4 + len);
    }
  });
  return out;
}

test('the host answers ping with a framed pong', async () => {
  const child = spawn(process.execPath, [HOST], { stdio: ['pipe', 'pipe', 'pipe'] });
  const replies = readFrames(child.stdout);
  child.stdin.write(frame({ id: 'p1', action: 'ping' }));

  for (let i = 0; i < 100 && replies.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
  child.kill();
  assert.equal(replies.length, 1);
  assert.equal(replies[0].success, true);
  assert.equal(replies[0].result.pong, true);
});

test('requests are forwarded to the bridge and answered', async () => {
  const bridge = await startBridge({ port: 0, host: '127.0.0.1', token: TOKEN });
  const ws = new WebSocket(`${bridge.wsUrl}?token=${encodeURIComponent(TOKEN)}`);
  await new Promise((resolve) => ws.addEventListener('open', resolve));
  ws.send(JSON.stringify({ type: 'hello', version: 'test', agent: 'fake' }));
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type !== 'tool') return;
    ws.send(JSON.stringify({ id: msg.id, type: 'result', ok: true, result: { tabId: 7, action: msg.name } }));
  });

  const child = spawn(process.execPath, [HOST], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, BROWSER_AGENT_URL: bridge.url, BROWSER_AGENT_TOKEN: TOKEN }
  });
  const replies = readFrames(child.stdout);
  child.stdin.write(frame({ id: 'n1', action: 'tabs_context', params: {} }));

  for (let i = 0; i < 150 && replies.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
  child.kill();
  ws.close();
  await bridge.close();

  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, 'n1');
  assert.equal(replies[0].success, true);
  assert.equal(replies[0].result.tabId, 7);
});

test('a dead bridge is a structured error, not a crash', async () => {
  const child = spawn(process.execPath, [HOST], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, BROWSER_AGENT_URL: 'http://127.0.0.1:1', BROWSER_AGENT_TOKEN: TOKEN }
  });
  const replies = readFrames(child.stdout);
  child.stdin.write(frame({ id: 'n2', action: 'status', params: {} }));

  for (let i = 0; i < 150 && replies.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
  child.kill();
  assert.equal(replies[0].success, false);
  assert.equal(replies[0].error.code, 'TRANSPORT_ERROR');
});

test('the extension id comes from the manifest key, so it is never hardcoded', async () => {
  const manifest = JSON.parse(
    (await import('node:fs')).readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8')
  );
  const id = extensionIdFromKey(manifest.key);
  assert.match(id, /^[a-p]{32}$/);
});
