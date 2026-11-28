/**
 * The CLI is the interface for agents that can only run shell commands.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startBridge } from '../bridge/server.mjs';

const CLI = fileURLToPath(new URL('../bin/agent-browser.mjs', import.meta.url));
const TOKEN = 'cli-test-token';

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

async function withBridge(fn) {
  const bridge = await startBridge({ port: 0, host: '127.0.0.1', token: TOKEN });
  const ws = new WebSocket(`${bridge.wsUrl}?token=${encodeURIComponent(TOKEN)}`);
  await new Promise((resolve) => ws.addEventListener('open', resolve));
  ws.send(JSON.stringify({ type: 'hello', version: 'test', agent: 'fake' }));
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type !== 'tool') return;
    const results = {
      status: { runtime: 'extension', connected: true, debuggerEnabled: true, mode: 'auto', activeTab: { tabId: 7, url: 'https://example.com', title: 'Example' } },
      tabs_context: { tabs: [{ tabId: 7, url: 'https://example.com', title: 'Example', active: true }] },
      read_page: { text: 'main\n  button "Оплатить" [ref_3]', refs: [{ ref: 'ref_3', role: 'button', name: 'Оплатить' }] },
      tabs_list: { tabs: [] }
    };
    ws.send(JSON.stringify({ id: msg.id, type: 'result', ok: true, result: results[msg.name] || { ok: true } }));
  });
  try {
    return await fn(bridge);
  } finally {
    ws.close();
    await bridge.close();
  }
}

test('doctor reports every layer and exits 0 when all are healthy', async () => {
  await withBridge(async (bridge) => {
    const { code, out } = await run(['doctor'], { BROWSER_AGENT_URL: bridge.url, BROWSER_AGENT_TOKEN: TOKEN });
    const report = JSON.parse(out);
    assert.equal(code, 0);
    assert.equal(report.bridge, 'ok');
    assert.equal(report.protocol, 'ok');
    assert.equal(report.extension, 'ok');
    assert.equal(report.contentScript, 'ok');
    assert.equal(report.permissions, 'debugger granted');
  });
});

test('status and tabs print JSON and exit 0', async () => {
  await withBridge(async (bridge) => {
    const env = { BROWSER_AGENT_URL: bridge.url, BROWSER_AGENT_TOKEN: TOKEN };
    const status = await run(['status'], env);
    assert.equal(status.code, 0);
    assert.equal(JSON.parse(status.out).runtime, 'extension');

    const tabs = await run(['tabs'], env);
    assert.equal(tabs.code, 0);
    assert.equal(JSON.parse(tabs.out).tabs.length, 1);
  });
});

test('without a bridge the CLI exits 3 and says so', async () => {
  const { code, err } = await run(['status'], { BROWSER_AGENT_URL: 'http://127.0.0.1:1', BROWSER_AGENT_TOKEN: 'x' });
  assert.equal(code, 3);
  assert.match(err, /TRANSPORT_ERROR/);
});

test('bad usage exits 2 with the help text', async () => {
  const { code, err } = await run(['wait']);
  assert.equal(code, 2);
  assert.match(err, /wait needs/);
});
