/**
 * Runs the real service worker inside a VM with a mocked `chrome` API.
 *
 * This is the closest we can get to Chrome in CI: it exercises the wiring of
 * every handler, the approval gate and the content-script protocol without a
 * browser. Behaviour of the mocks is deliberately dumb — we assert on what the
 * worker asks for, not on Chrome's own behaviour.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SRC = fs.readFileSync(
  fileURLToPath(new URL('../extension/src/background.js', import.meta.url)),
  'utf8'
);

const TAB = { id: 7, windowId: 1, url: 'https://shop.example.com/cart', title: 'Корзина', active: true, status: 'complete', pinned: false, groupId: -1 };

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    FakeWebSocket.instances.push(this);
    setTimeout(() => {
      this.readyState = FakeWebSocket.OPEN;
      if (this.onopen) this.onopen();
    }, 0);
  }

  send(raw) {
    this.sent.push(JSON.parse(raw));
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    if (this.onclose) this.onclose();
  }

  receive(msg) {
    if (this.onmessage) this.onmessage({ data: JSON.stringify(msg) });
  }
}

function createChromeMock(overrides = {}) {
  const calls = [];
  const listeners = { connect: [], message: [], alarm: [] };

  const chrome = {
    runtime: {
      getManifest: () => ({ version: '1.0.0' }),
      onConnect: { addListener: (fn) => listeners.connect.push(fn) },
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      sendMessage: async () => ({ ok: true })
    },
    storage: {
      local: {
        get: async () => ({ settings: overrides.settings || {} }),
        set: async (value) => { calls.push({ api: 'storage.set', value }); }
      }
    },
    action: {
      setBadgeText: async (v) => { calls.push({ api: 'action.setBadgeText', value: v }); },
      setBadgeBackgroundColor: async () => {}
    },
    sidePanel: { setPanelBehavior: async () => {} },
    alarms: {
      create: () => {},
      onAlarm: { addListener: (fn) => listeners.alarm.push(fn) }
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({}),
      onDetach: { addListener: () => {} }
    },
    permissions: {
      contains: async () => !!overrides.debugger,
      request: async () => true
    },
    windows: { update: async () => ({}) },
    notifications: { create: async () => 'n1' },
    downloads: { search: async () => [] },
    tabGroups: {
      query: async () => [{ id: 3, title: 'Покупки' }],
      update: async () => ({})
    },
    tabs: {
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {} },
      query: async () => [TAB],
      get: async (id) => (id === TAB.id ? TAB : Promise.reject(new Error('no tab'))),
      create: async ({ url }) => ({ ...TAB, id: 8, url }),
      update: async (id, props) => { calls.push({ api: 'tabs.update', id, props }); return { ...TAB, ...props }; },
      remove: async (id) => { calls.push({ api: 'tabs.remove', id }); },
      captureVisibleTab: async () => 'data:image/png;base64,AAAA',
      sendMessage: async (tabId, msg) => {
        calls.push({ api: 'tabs.sendMessage', tabId, type: msg.type });
        if (!overrides.contentReady) {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        if (msg.type === 'OH_PING') return { ok: true, url: TAB.url, title: TAB.title };
        if (msg.type === 'OH_EXTRACT') {
          return {
            ok: true,
            url: TAB.url,
            title: TAB.title,
            text: '# Корзина\n\n[button "Оплатить"](#3)',
            refs: [{ ref: 3, role: 'button', name: 'Оплатить', tag: 'button', disabled: false }],
            refCount: 1,
            refsTruncated: false
          };
        }
        if (msg.type === 'OH_CLICK') return { ok: true, tag: 'button', ref: msg.args.ref, navigated: false };
        if (msg.type === 'OH_POINT') return { ok: true, point: { x: 10, y: 20, width: 5, height: 5, inViewport: true, visible: true } };
        if (msg.type === 'OH_TYPE') return { ok: true, submitted: null, value: msg.args.text };
        return { ok: true };
      },
      group: async ({ tabIds }) => { calls.push({ api: 'tabs.group', tabIds }); return 5; }
    },
    scripting: {
      executeScript: async (opts) => {
        calls.push({ api: 'scripting.executeScript', files: opts.files, world: opts.world });
        if (opts.files) overrides.contentReady = true;
        return [{ result: { ok: true, value: 'ok' } }];
      }
    }
  };

  return { chrome, calls, listeners };
}

function bootWorker(overrides = {}) {
  const mock = createChromeMock(overrides);
  const sandbox = {
    chrome: mock.chrome,
    WebSocket: FakeWebSocket,
    crypto: webcrypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    URL,
    Promise
  };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'background.js' });
  return { ...mock, sandbox };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = fn();
    if (value) return value;
    await tick(5);
  }
  throw new Error('waitFor timed out');
}

async function bootedWorker(overrides) {
  const worker = bootWorker(overrides);
  await tick(10); // let boot() read settings and open the socket
  const ws = FakeWebSocket.instances.at(-1);
  assert.ok(ws, 'service worker should open a WebSocket');
  await tick(5); // onopen
  return { ...worker, ws };
}

function attachPanel(worker) {
  const messages = [];
  let onMessage = null;
  const port = {
    name: 'panel',
    postMessage: (m) => messages.push(m),
    onDisconnect: { addListener: () => {} },
    onMessage: { addListener: (fn) => { onMessage = fn; } }
  };
  assert.equal(worker.listeners.connect.length, 1, 'worker must register onConnect');
  worker.listeners.connect[0](port);
  return {
    messages,
    state: () => messages.filter((m) => m.type === 'state').at(-1).state,
    send: (msg) => onMessage(msg)
  };
}

async function bridgeCall(ws, name, args = {}, id = 'req-1') {
  ws.receive({ id, type: 'tool', name, args });
  return waitFor(() => ws.sent.find((m) => m.id === id));
}

/* -------------------------------------------------------------------- tests */

test('boots, connects with the token and says hello', async () => {
  const worker = await bootedWorker({ settings: { token: 'abc123', bridgeUrl: 'ws://127.0.0.1:8765/agent' } });
  assert.match(worker.ws.url, /token=abc123/);
  const hello = worker.ws.sent.find((m) => m.type === 'hello');
  assert.ok(hello, 'hello frame must be sent');
  assert.equal(hello.version, '1.0.0');
});

test('status tool answers over the bridge without approval', async () => {
  const worker = await bootedWorker({ settings: { mode: 'ask' } });
  const panel = attachPanel(worker);
  const result = await bridgeCall(worker.ws, 'status');

  assert.equal(result.ok, true);
  assert.equal(result.result.connected, true);
  assert.equal(result.result.activeTab.url, TAB.url);
  assert.equal(result.result.mode, 'ask');
  assert.equal(result.result.debuggerEnabled, false);
  assert.equal(panel.state().activity.length, 1);
});

test('read_page injects the content script when it is missing', async () => {
  const worker = await bootedWorker({ settings: { mode: 'ask' }, contentReady: false });
  const result = await bridgeCall(worker.ws, 'read_page', { maxChars: 4000 });

  assert.equal(result.ok, true);
  assert.match(result.result.text, /Оплатить/);
  assert.equal(result.result.refCount, 1);
  assert.ok(result.result.hint.includes('click'));

  const injected = worker.calls.find((c) => c.api === 'scripting.executeScript');
  assert.deepEqual([...injected.files], ['src/extract.js', 'src/content.js']);
});

test('mutating tools ask the user first, and run after approval', async () => {
  const worker = await bootedWorker({ settings: { mode: 'ask' } });
  const panel = attachPanel(worker);
  const pending = bridgeCall(worker.ws, 'click', { ref: 3 }, 'click-1');

  const approval = await waitFor(() => {
    const state = panel.messages.filter((m) => m.type === 'state').at(-1);
    return state && state.state.approvals.length ? state.state.approvals[0] : null;
  });

  assert.equal(approval.name, 'click');
  assert.match(approval.summary, /#3/);
  assert.equal(approval.tab.url, TAB.url);

  const before = worker.calls.filter((c) => c.api === 'tabs.sendMessage').length;
  panel.send({ type: 'approve', id: approval.id, decision: 'allow' });

  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.result.ok, true);
  assert.ok(worker.calls.filter((c) => c.api === 'tabs.sendMessage').length > before, 'click must reach the page');
});

test('denied actions never touch the page', async () => {
  const worker = await bootedWorker({ settings: { mode: 'ask' } });
  const panel = attachPanel(worker);
  const pending = bridgeCall(worker.ws, 'click', { ref: 3 }, 'click-2');

  const approval = await waitFor(() => {
    const state = panel.messages.filter((m) => m.type === 'state').at(-1);
    return state && state.state.approvals.length ? state.state.approvals[0] : null;
  });

  const before = worker.calls.filter((c) => c.api === 'tabs.sendMessage').length;
  panel.send({ type: 'approve', id: approval.id, decision: 'deny' });

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'DENIED');
  assert.equal(worker.calls.filter((c) => c.api === 'tabs.sendMessage').length, before);
});

test('"always" switches the mode to auto for later calls', async () => {
  const worker = await bootedWorker({ settings: { mode: 'ask' } });
  const panel = attachPanel(worker);
  const first = bridgeCall(worker.ws, 'click', { ref: 1 }, 'a1');

  const approval = await waitFor(() => {
    const state = panel.messages.filter((m) => m.type === 'state').at(-1);
    return state && state.state.approvals.length ? state.state.approvals[0] : null;
  });
  panel.send({ type: 'approve', id: approval.id, decision: 'always' });
  await first;

  const second = await bridgeCall(worker.ws, 'click', { ref: 2 }, 'a2');
  assert.equal(second.ok, true, 'second click should not need approval');
  assert.equal(worker.calls.filter((c) => c.api === 'storage.set').length >= 1, true);
});

test('pause blocks every tool until resumed', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto', paused: true } });
  const result = await bridgeCall(worker.ws, 'read_page');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'PAUSED');
});

test('restricted pages are refused with a clear error', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  worker.sandbox.__tab = { ...TAB, url: 'chrome://settings/' };
  // tabs.query is stubbed to always return TAB, so patch it for this test
  worker.chrome.tabs.query = async () => [{ ...TAB, url: 'chrome://settings/' }];
  const result = await bridgeCall(worker.ws, 'read_page');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RESTRICTED_PAGE');
});

test('unknown tools fail without touching Chrome', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  const before = worker.calls.length;
  const result = await bridgeCall(worker.ws, 'no_such_tool');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'UNKNOWN_TOOL');
  assert.equal(worker.calls.length, before);
});

test('navigate normalises bare hosts and waits for load', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  const result = await bridgeCall(worker.ws, 'navigate', { url: 'example.com/path' });
  assert.equal(result.ok, true);
  const update = worker.calls.find((c) => c.api === 'tabs.update');
  assert.equal(update.props.url, 'https://example.com/path');
});

test('tabs_list reports groups from tabGroups', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  worker.chrome.tabs.query = async () => [{ ...TAB, groupId: 3 }];
  const result = await bridgeCall(worker.ws, 'tabs_list');
  assert.equal(result.ok, true);
  assert.equal(result.result.tabs[0].group, 'Покупки');
});

test('screenshot falls back to the visible tab without debugger', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, debugger: false });
  const result = await bridgeCall(worker.ws, 'screenshot', { fullPage: true });
  assert.equal(result.ok, true);
  assert.equal(result.result.dataUrl, 'data:image/png;base64,AAAA');
  assert.equal(result.result.fullPage, false);
  assert.ok(result.result.note.includes('Отладку страниц'));
});
