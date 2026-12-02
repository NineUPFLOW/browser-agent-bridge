import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startBridge } from '../bridge/server.mjs';
import { extensionId } from '../bridge/lib/extension-id.mjs';
import { TOOL_NAMES } from '../bridge/lib/tools.mjs';

const TOKEN = 'test-token-0123456789';
const MCP_ENTRY = fileURLToPath(new URL('../bridge/mcp.mjs', import.meta.url));

/* ------------------------------------------------------------------ helpers */

async function api(bridge, path, { method = 'GET', body, token = TOKEN } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(bridge.url + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

/**
 * Stand-in for the extension: speaks the same WebSocket protocol and answers
 * tool calls from a handler map. This is what lets us test the bridge and the
 * MCP layer end-to-end without a real browser.
 */
function connectFakeExtension(wsUrl, handlers = {}, token = TOKEN) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
    const received = [];

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'hello', version: '9.9.9-fake', agent: 'test' }));
      resolve({
        ws,
        received,
        close: () => ws.close(),
        send: (msg) => ws.send(JSON.stringify(msg))
      });
    });

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'tool') {
        received.push(msg);
        const handler = handlers[msg.name];
        if (!handler) return; // silence = timeout
        Promise.resolve()
          .then(() => handler(msg.args))
          .then((result) => {
            ws.send(JSON.stringify({ id: msg.id, type: 'result', ok: true, result }));
          })
          .catch((err) => {
            ws.send(JSON.stringify({
              id: msg.id,
              type: 'result',
              ok: false,
              error: { code: err.code || 'FAKE_ERROR', message: err.message }
            }));
          });
      }
    });

    ws.addEventListener('error', () => reject(new Error('fake extension could not connect')));
  });
}

const fakeHandlers = {
  status: () => ({ connected: true, mode: 'ask', activeTab: { tabId: 1, url: 'https://example.com', title: 'Example' } }),
  read_page: () => ({ tabId: 1, url: 'https://example.com', title: 'Example', text: '# Example\n\n[button "Купить"](#3)', refCount: 1 }),
  click: (args) => ({ ok: true, via: 'dom', ref: args.ref }),
  screenshot: () => ({ tabId: 1, fullPage: false, dataUrl: 'data:image/png;base64,' + Buffer.from('PNGDATA').toString('base64') }),
  page_logs: () => ({ blob: 'x'.repeat(3_000_000) }),
  hover: () => { const e = new Error('элемент исчез'); e.code = 'STALE_REF'; throw e; }
};

async function withBridge(fn) {
  const bridge = await startBridge({ port: 0, token: TOKEN, quiet: true });
  try {
    return await fn(bridge);
  } finally {
    await bridge.close();
  }
}

/* -------------------------------------------------------------------- tests */

test('health is public and reports a missing extension', async () => {
  await withBridge(async (bridge) => {
    const res = await api(bridge, '/health', { token: '' });
    assert.equal(res.status, 200);
    assert.equal(res.data.ok, true);
    assert.equal(res.data.extension, false);
  });
});

test('the API rejects requests without the token', async () => {
  await withBridge(async (bridge) => {
    const res = await api(bridge, '/v1/tools', { token: '' });
    assert.equal(res.status, 401);
    assert.equal(res.data.error.code, 'UNAUTHORIZED');
  });
});

test('the WebSocket handshake rejects a bad token', async () => {
  await withBridge(async (bridge) => {
    await assert.rejects(() => connectFakeExtension(bridge.wsUrl, {}, 'wrong-token'));
    assert.equal(bridge.connected, false);
  });
});

test('tools/list mirrors the shared catalog', async () => {
  await withBridge(async (bridge) => {
    const res = await api(bridge, '/v1/tools');
    assert.equal(res.status, 200);
    assert.equal(res.data.connected, false);
    assert.deepEqual(res.data.tools.map((t) => t.name), TOOL_NAMES);
  });
});

test('the HTTP catalog carries the four MCP hints for every tool', async () => {
  await withBridge(async (bridge) => {
    const res = await api(bridge, '/v1/tools');
    for (const tool of res.data.tools) {
      assert.ok(tool.annotations, `${tool.name} lost its annotations on the way out`);
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
        assert.equal(typeof tool.annotations[hint], 'boolean', `${tool.name}.${hint}`);
      }
    }
    const read = res.data.tools.find((t) => t.name === 'read_page');
    const click = res.data.tools.find((t) => t.name === 'click');
    assert.equal(read.annotations.readOnlyHint, true);
    assert.equal(click.annotations.destructiveHint, true);
  });
});

test('calling a tool without an extension fails with 503', async () => {
  await withBridge(async (bridge) => {
    const res = await api(bridge, '/v1/tool', { method: 'POST', body: { name: 'status' } });
    assert.equal(res.status, 503);
    assert.equal(res.data.error.code, 'NO_EXTENSION');
  });
});

test('unknown tools are rejected before reaching the browser', async () => {
  await withBridge(async (bridge) => {
    const ext = await connectFakeExtension(bridge.wsUrl, fakeHandlers);
    const res = await api(bridge, '/v1/tool', { method: 'POST', body: { name: 'nope' } });
    assert.equal(res.status, 400);
    assert.equal(res.data.error.code, 'UNKNOWN_TOOL');
    assert.equal(ext.received.length, 0);
    ext.close();
  });
});

test('a tool call round-trips through the extension', async () => {
  await withBridge(async (bridge) => {
    const ext = await connectFakeExtension(bridge.wsUrl, fakeHandlers);
    const health = await api(bridge, '/health', { token: '' });
    assert.equal(health.data.extension, true);
    assert.equal(health.data.extensionVersion, '9.9.9-fake');

    const res = await api(bridge, '/v1/tool', { method: 'POST', body: { name: 'click', args: { ref: 12 } } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.data.result, { ok: true, via: 'dom', ref: 12 });

    assert.equal(ext.received.length, 1);
    assert.equal(ext.received[0].type, 'tool');
    assert.equal(ext.received[0].name, 'click');
    assert.deepEqual(ext.received[0].args, { ref: 12 });
    assert.ok(ext.received[0].id, 'every call carries an id for correlation');
    ext.close();
  });
});

test('tool errors keep their code', async () => {
  await withBridge(async (bridge) => {
    const ext = await connectFakeExtension(bridge.wsUrl, fakeHandlers);
    const res = await api(bridge, '/v1/tool', { method: 'POST', body: { name: 'hover' } });
    assert.equal(res.status, 400);
    assert.equal(res.data.error.code, 'STALE_REF');
    assert.match(res.data.error.message, /исчез/);
    ext.close();
  });
});

test('slow tools time out instead of hanging', async () => {
  await withBridge(async (bridge) => {
    const ext = await connectFakeExtension(bridge.wsUrl, fakeHandlers);
    const res = await api(bridge, '/v1/tool', {
      method: 'POST',
      body: { name: 'wait_for', args: { text: 'ничего' }, timeoutMs: 150 }
    });
    assert.equal(res.status, 504);
    assert.equal(res.data.error.code, 'TIMEOUT');
    ext.close();
  });
});

test('a disconnect mid-call surfaces as 502', async () => {
  await withBridge(async (bridge) => {
    const ext = await connectFakeExtension(bridge.wsUrl, fakeHandlers);
    const pending = api(bridge, '/v1/tool', { method: 'POST', body: { name: 'wait_for' } });
    await new Promise((r) => setTimeout(r, 60));
    ext.close();
    const res = await pending;
    assert.equal(res.status, 502);
    assert.equal(res.data.error.code, 'EXTENSION_DISCONNECTED');
  });
});

test('large payloads survive the frame parser', async () => {
  await withBridge(async (bridge) => {
    const ext = await connectFakeExtension(bridge.wsUrl, fakeHandlers);
    const res = await api(bridge, '/v1/tool', { method: 'POST', body: { name: 'page_logs' } });
    assert.equal(res.status, 200);
    assert.equal(res.data.result.blob.length, 3_000_000);
    ext.close();
  });
});

test('SSE streams extension connect events', async () => {
  await withBridge(async (bridge) => {
    const res = await fetch(bridge.url + '/v1/events', { headers: { Authorization: 'Bearer ' + TOKEN } });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();

    const first = await reader.read();
    assert.match(decoder.decode(first.value), /event: hello/);

    const ext = await connectFakeExtension(bridge.wsUrl, fakeHandlers);
    const second = await reader.read();
    assert.match(decoder.decode(second.value), /event: extension/);
    assert.match(decoder.decode(second.value), /"connected":true/);

    ext.close();
    await reader.cancel();
  });
});

/* ----------------------------------------------------------------- MCP layer */

function startMcp(bridge) {
  const child = spawn(process.execPath, [MCP_ENTRY], {
    env: {
      ...process.env,
      BROWSER_AGENT_URL: bridge.url,
      BROWSER_AGENT_TOKEN: TOKEN
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const messages = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });

  const call = async (msg, timeoutMs = 8000) => {
    child.stdin.write(JSON.stringify(msg) + '\n');
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const at = messages.findIndex((m) => m.id === msg.id);
      if (at >= 0) return messages.splice(at, 1)[0];
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('MCP did not answer id=' + msg.id);
  };

  return { child, call, notify: (msg) => child.stdin.write(JSON.stringify(msg) + '\n') };
}

test('MCP handshake, tools/list and tools/call work end-to-end', async () => {
  await withBridge(async (bridge) => {
    const ext = await connectFakeExtension(bridge.wsUrl, fakeHandlers);
    const mcp = startMcp(bridge);
    try {
      const init = await mcp.call({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
      });
      assert.equal(init.result.protocolVersion, '2025-06-18');
      assert.equal(init.result.serverInfo.name, 'browser-agent-bridge');
      assert.ok(init.result.instructions.includes('read_page'));
      mcp.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });

      const list = await mcp.call({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      assert.equal(list.result.tools.length, TOOL_NAMES.length);
      for (const tool of list.result.tools) {
        assert.deepEqual(
          Object.keys(tool.annotations || {}).sort(),
          ['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint'],
          `${tool.name} must carry all four hints over MCP`
        );
      }
      const readPage = list.result.tools.find((t) => t.name === 'read_page');
      assert.equal(readPage.inputSchema.type, 'object');

      const call = await mcp.call({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'read_page', arguments: {} }
      });
      assert.equal(call.result.isError, false);
      assert.equal(call.result.content[0].type, 'text');
      assert.match(call.result.content[0].text, /URL: https:\/\/example\.com/);
      assert.match(call.result.content[0].text, /\[button "Купить"\]\(#3\)/);

      const shot = await mcp.call({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'screenshot', arguments: {} }
      });
      assert.equal(shot.result.content[0].type, 'image');
      assert.equal(shot.result.content[0].mimeType, 'image/png');
      assert.equal(Buffer.from(shot.result.content[0].data, 'base64').toString('utf8'), 'PNGDATA');

      const failing = await mcp.call({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'hover', arguments: {} }
      });
      assert.equal(failing.result.isError, true);
      assert.match(failing.result.content[0].text, /STALE_REF/);
    } finally {
      mcp.child.kill();
      ext.close();
    }
  });
});

test('MCP explains a missing bridge instead of crashing', async () => {
  const child = spawn(process.execPath, [MCP_ENTRY], {
    env: { ...process.env, BROWSER_AGENT_URL: 'http://127.0.0.1:1', BROWSER_AGENT_TOKEN: 'x' },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const messages = [];
  let buffer = '';
  child.stdout.on('data', (c) => {
    buffer += c.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });

  try {
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'status', arguments: {} }
    }) + '\n');

    const started = Date.now();
    while (!messages.length && Date.now() - started < 8000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(messages.length, 1);
    assert.equal(messages[0].result.isError, true);
    assert.match(messages[0].result.content[0].text, /Мост недоступен|NO_EXTENSION/);
  } finally {
    child.kill();
  }
});

test('the pair page carries the token and the pinned extension id', async () => {
  await withBridge(async (bridge) => {
    const res = await fetch(`${bridge.url}/pair`);
    assert.equal(res.status, 200);
    const html = await res.text();

    const id = extensionId();
    assert.match(id, /^[a-p]{32}$/, 'extension id is derived from the manifest key');
    assert.ok(html.includes(id), 'the page knows which extension to talk to');
    assert.ok(html.includes(TOKEN), 'the page hands the token to the extension');
    assert.ok(html.includes('chrome.runtime.sendMessage'), 'the token is pushed, not typed');
  });
});

test('the home page never sends anyone to a pairing page', async () => {
  await withBridge(async (bridge) => {
    const html = await fetch(`${bridge.url}/`).then((r) => r.text());
    assert.ok(!html.includes('href="/pair"'), 'the extension pairs itself, a link is a detour');
    assert.ok(html.includes('расширение ещё не подключилось'), 'the state is stated, not turned into homework');
  });
});

test('the pair page opens before the extension knows any token', async () => {
  await withBridge(async (bridge) => {
    const res = await fetch(`${bridge.url}/pair`, { headers: { Authorization: 'Bearer wrong' } });
    assert.equal(res.status, 200, 'nothing to authenticate yet — the page is the handshake');
  });
});

test('the token endpoint answers only the pinned extension origin', async () => {
  await withBridge(async (bridge) => {
    const id = extensionId();

    const foreign = await fetch(`${bridge.url}/pair/token`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(foreign.status, 403, 'a web page gets nothing');

    const blank = await fetch(`${bridge.url}/pair/token`);
    assert.equal(blank.status, 403, 'no origin and no claimed id means no token');

    const spoofed = await fetch(`${bridge.url}/pair/token`, { headers: { 'X-Browser-Agent-Extension': 'otherid' } });
    assert.equal(spoofed.status, 403, 'a wrong claimed id is refused');

    const worker = await fetch(`${bridge.url}/pair/token`, {
      headers: { 'X-Browser-Agent-Extension': id }
    });
    assert.equal(worker.status, 200, 'a worker that sends no Origin can still pair with its id');

    const own = await fetch(`${bridge.url}/pair/token`, { headers: { Origin: `chrome-extension://${id}` } });
    assert.equal(own.status, 200);
    assert.equal(own.headers.get('access-control-allow-origin'), `chrome-extension://${id}`);
    const data = await own.json();
    assert.equal(data.token, TOKEN);
    assert.match(data.bridgeUrl, /^ws:\/\/127\.0\.0\.1:\d+\/agent$/, 'the websocket url keeps the port');
  });
});

test('the MCP endpoint speaks JSON-RPC for cloud connectors', async () => {
  await withBridge(async (bridge) => {
    const post = (body, token = TOKEN) => fetch(`${bridge.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body)
    });

    const init = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
    assert.equal(init.result.serverInfo.name, 'browser-agent-bridge');
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.ok(init.result.capabilities.tools);

    const list = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    assert.equal(list.result.tools.length, TOOL_NAMES.length);
    assert.ok(list.result.tools.every((t) => t.name && t.description));
    assert.ok(list.result.tools.some((t) => t.name === 'read_page'));

    const called = await (await post({
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'status', arguments: {} }
    })).json();
    assert.equal(called.result.isError, true, 'no extension attached in this test');
    assert.match(called.result.content[0].text, /расширени|extension/i);

    const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(note.status, 202, 'notifications are accepted without a reply');

    const bad = await post({ jsonrpc: '2.0', id: 4, method: 'nope/nope' });
    assert.equal((await bad.json()).error.code, -32601);

    const denied = await post({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, '');
    assert.equal(denied.status, 401, 'a connector without the token gets nothing');
  });
});
