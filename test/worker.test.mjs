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
// The worker picks brain tabs by matching manifest content_scripts patterns,
// so the mock must serve the real ones or every task fails with NO_BRAIN.
const MANIFEST = JSON.parse(fs.readFileSync(
  fileURLToPath(new URL('../extension/manifest.json', import.meta.url)), 'utf8'
));

const TAB = { id: 7, windowId: 1, url: 'https://shop.example.com/cart', title: 'Корзина', active: true, status: 'complete', pinned: false, groupId: -1 };
const BRAIN_TAB = { id: 21, windowId: 1, url: 'https://chatgpt.com/c/abc123', title: 'ChatGPT', active: false, status: 'complete', pinned: false, groupId: -1 };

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
  const listeners = { connect: [], message: [], alarm: [], external: [], removed: [] };
  const store = { settings: overrides.settings || {} };
  const session = overrides.session || {};

  const chrome = {
    runtime: {
      getURL: (p) => 'chrome-extension://test/' + p,
      getManifest: () => ({ version: '2.0.0', content_scripts: MANIFEST.content_scripts }),
      onConnect: { addListener: (fn) => listeners.connect.push(fn) },
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      onMessageExternal: { addListener: (fn) => listeners.external.push(fn) },
      sendMessage: async () => ({ ok: true, savedAs: 'browser-agent-test.gif', dataUrl: 'data:image/gif;base64,AAAA', bytes: 4, frames: 2, width: 64, height: 64 })
    },
    storage: {
      local: {
        get: async (keys) => {
          if (keys == null) return { ...store };
          if (typeof keys === 'string') return { [keys]: store[keys] };
          if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, store[k]]));
          return Object.fromEntries(Object.keys(keys).map((k) => [k, store[k] ?? keys[k]]));
        },
        set: async (value) => { Object.assign(store, value); calls.push({ api: 'storage.set', value }); }
      },
      session: {
        get: async (keys) => {
          if (keys == null) return { ...session };
          if (typeof keys === 'string') return { [keys]: session[keys] };
          return Object.fromEntries((Array.isArray(keys) ? keys : Object.keys(keys)).map((k) => [k, session[k]]));
        },
        set: async (value) => { Object.assign(session, value); calls.push({ api: 'storage.session.set', value }); }
      }
    },
    action: {
      setBadgeText: async (v) => { calls.push({ api: 'action.setBadgeText', value: v }); },
      setBadgeBackgroundColor: async () => {}
    },
    sidePanel: { setPanelBehavior: async () => {} },
    offscreen: {
      hasDocument: async () => false,
      createDocument: async () => {}
    },
    alarms: {
      create: (name, opts) => { calls.push({ api: 'alarms.create', name, opts }); },
      clear: async (name) => { calls.push({ api: 'alarms.clear', name }); return true; },
      onAlarm: { addListener: (fn) => listeners.alarm.push(fn) }
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({}),
      onDetach: { addListener: () => {} },
      onEvent: { addListener: () => {}, removeListener: () => {} }
    },
    permissions: {
      contains: async () => !!overrides.debugger,
      request: async (perms) => { calls.push({ api: 'permissions.request', perms }); return true; }
    },
    windows: {
      update: async (id, opts) => { calls.push({ api: 'windows.update', id, opts }); return {}; },
      getCurrent: async () => ({ id: 1, left: 0, top: 0, width: 1920, height: 1080 }),
      getLastFocused: async () => ({ id: 1, left: 0, top: 0, width: 1920, height: 1080 }),
      create: async (opts) => {
        calls.push({ api: 'windows.create', opts });
        return { id: 77, tabs: [{ id: 555, url: opts.url, title: '' }], left: opts.left ?? 0, top: opts.top ?? 0, width: opts.width, height: opts.height };
      }
    },
    notifications: {
      create: async (id, opts) => { calls.push({ api: 'notifications.create', id, opts }); return 'n1'; }
    },
    downloads: {
      search: async () => [],
      download: async (opts) => { calls.push({ api: 'downloads.download', opts }); return 42; }
    },
    tabGroups: {
      query: async () => [{ id: 3, title: 'Покупки' }],
      update: async () => ({})
    },
    tabs: {
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: (fn) => listeners.removed.push(fn) },
      query: async () => (overrides.tabList || [TAB]),
      get: async (id) => {
        if (id === TAB.id) return TAB;
        if (overrides.tabList) {
          const found = overrides.tabList.find((t) => t.id === id);
          if (found) return found;
        }
        return Promise.reject(new Error('no tab'));
      },
      create: async (opts) => {
        calls.push({ api: 'tabs.create', opts });
        return { ...TAB, id: 8, url: opts.url, splitViewId: opts.splitWithTabId != null ? 5 : -1 };
      },
      createSplit: async (ids) => { calls.push({ api: 'tabs.createSplit', ids }); return 5; },
      unsplit: async (id) => { calls.push({ api: 'tabs.unsplit', id }); },
      update: async (id, props) => { calls.push({ api: 'tabs.update', id, props }); return { ...TAB, ...props }; },
      remove: async (id) => { calls.push({ api: 'tabs.remove', id }); },
      goBack: async (id) => { calls.push({ api: 'tabs.goBack', id }); },
      goForward: async (id) => { calls.push({ api: 'tabs.goForward', id }); },
      captureVisibleTab: async () => 'data:image/png;base64,AAAA',
      sendMessage: async (tabId, msg) => {
        calls.push({ api: 'tabs.sendMessage', tabId, type: msg.type });
        // The brain tab speaks CHAT_*; a scripted `chatBrain` override plays the
        // role of the real chat page (answer queue with stable fingerprints).
        const brain = overrides.chatBrain;
        if (brain && String(msg.type).startsWith('CHAT_')) {
          if (msg.type === 'CHAT_STATE') {
            return { ok: true, hasComposer: true, url: BRAIN_TAB.url };
          }
          if (msg.type === 'CHAT_TAKEOVER') {
            brain.takeover.push(!!msg.on);
            return { ok: true };
          }
          if (msg.type === 'CHAT_TASK') {
            brain.sent.push(msg); // { text, tools } — the content script adds the protocol prompt
            return { ok: true };
          }
          if (msg.type === 'CHAT_RESULT') {
            brain.results.push(msg.results);
            return { ok: true };
          }
          if (msg.type === 'CHAT_READ') {
            return brain.reads.length
              ? brain.reads.shift()
              : (brain.fallback || { ok: true, text: 'готово', fingerprint: 'fp-final', calls: [] });
          }
        }
        if (!overrides.contentReady) {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        if (msg.type === 'OH_PING') return { ok: true, url: TAB.url, title: TAB.title, dpr: 1 };
        if (msg.type === 'OH_EXTRACT') {
          const tree = msg.args && msg.args.format === 'tree';
          return {
            ok: true,
            url: TAB.url,
            title: TAB.title,
            text: tree
              ? 'main\n  heading "Корзина"\n  button "Оплатить" [ref_3]'
              : '# Корзина\n\n[button "Оплатить"](#ref_3)',
            refs: [{ ref: 'ref_3', id: 3, role: 'button', name: 'Оплатить', tag: 'button', disabled: false }],
            refCount: 1,
            refsTruncated: false
          };
        }
        if (msg.type === 'OH_CLICK_AT') return { ok: true, tag: 'button', x: msg.args.x, y: msg.args.y, ref: 'ref_3', url: TAB.url };
        if (msg.type === 'OH_TEXT') return { ok: true, url: TAB.url, title: TAB.title, text: 'Корзина\nОплатить', truncated: false };
        if (msg.type === 'OH_FORM_INPUT') return { ok: true, tag: 'input', value: msg.args.value };
        if (msg.type === 'OH_NETWORK') return { ok: true, entries: [{ url: 'https://shop.test/api', type: 'fetch', ms: 12, bytes: 340, startMs: 5 }] };
        if (msg.type === 'OH_UPLOAD') return { ok: true, count: 1, names: ['a.txt'] };
        if (msg.type === 'OH_CURSOR') return { ok: true };
        if (msg.type === 'OH_CLICK') return { ok: true, tag: 'button', ref: msg.args.ref, navigated: false };
        if (msg.type === 'OH_POINT') return { ok: true, point: { x: 10, y: 20, width: 5, height: 5, inViewport: true, visible: true } };
        if (msg.type === 'OH_TYPE') return { ok: true, submitted: null, value: msg.args.text };
        return { ok: true };
      },
      group: async ({ tabIds }) => { calls.push({ api: 'tabs.group', tabIds }); return 5; },
      ungroup: async () => {}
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
    fetch: overrides.fetch || (async () => { throw new Error('offline'); }),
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
  assert.equal(hello.version, '2.0.0');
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

test('read_page returns the accessibility tree by default and markdown on request', async () => {
  const worker = await bootedWorker({ settings: { mode: 'ask' }, contentReady: true });
  const tree = await bridgeCall(worker.ws, 'read_page', {}, 'tree-1');
  assert.equal(tree.result.format, 'tree');
  assert.match(tree.result.text, /\[ref_3\]/);
  assert.equal(tree.result.refs[0].ref, 'ref_3');

  const md = await bridgeCall(worker.ws, 'read_page', { format: 'markdown' }, 'md-1');
  assert.equal(md.result.format, 'markdown');
  assert.match(md.result.text, /\(#ref_3\)/);
});

test('computer left_click clicks at the coordinate and reports the hit element', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });
  const result = await bridgeCall(worker.ws, 'computer', { action: 'left_click', coordinate: [40, 60] });

  assert.equal(result.ok, true);
  assert.equal(result.result.via, 'dom');
  assert.equal(result.result.x, 40);
  assert.equal(result.result.y, 60);
  assert.equal(result.result.tag, 'button');

  const cursor = worker.calls.filter((c) => c.type === 'OH_CURSOR');
  assert.ok(cursor.length >= 1, 'the phantom cursor is moved before clicking');
  const click = worker.calls.find((c) => c.type === 'OH_CLICK_AT');
  assert.deepEqual([click.tabId, click.type], [TAB.id, 'OH_CLICK_AT']);
});

test('computer type focuses by coordinate, then types and can submit', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });
  const result = await bridgeCall(worker.ws, 'computer', {
    action: 'type',
    coordinate: [10, 10],
    text: 'мышь',
    submit: true
  });

  assert.equal(result.ok, true);
  assert.equal(result.result.via, 'dom');
  assert.equal(result.result.text, 'мышь');
  const typed = worker.calls.find((c) => c.type === 'OH_TYPE_ACTIVE');
  assert.ok(typed, 'falls back to typing into the focused field');
});

test('computer wait, scroll and key map to the right primitives', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });

  const waited = await bridgeCall(worker.ws, 'computer', { action: 'wait', duration: 60 }, 'w-1');
  assert.equal(waited.result.waitedMs, 60);

  const scrolled = await bridgeCall(worker.ws, 'computer', { action: 'scroll', scroll_direction: 'down', scroll_amount: 2 }, 's-1');
  assert.equal(scrolled.result.direction, 'down');
  assert.equal(scrolled.result.amount, 2);

  const keyed = await bridgeCall(worker.ws, 'computer', { action: 'key', key: 'Enter' }, 'k-1');
  assert.equal(keyed.ok, true);
});

test('computer rejects an unknown action instead of guessing', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });
  const result = await bridgeCall(worker.ws, 'computer', { action: 'teleport' });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'UNKNOWN_ACTION');
});

test('computer refuses clicks without a coordinate', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });
  const result = await bridgeCall(worker.ws, 'computer', { action: 'left_click' });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'BAD_COORDINATE');
});

test('browser_batch runs steps in order and stops on the first failure', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });
  const result = await bridgeCall(worker.ws, 'browser_batch', {
    actions: [
      { tool: 'find', args: { query: 'оплатить' } },
      { tool: 'nope', args: {} },
      { tool: 'read_page', args: {} }
    ]
  });

  assert.equal(result.result.ok, false);
  assert.equal(result.result.results.length, 2, 'stops at the failing step');
  assert.equal(result.result.results[0].ok, true);
  assert.equal(result.result.results[1].error.code, 'UNKNOWN_TOOL');
});

test('browser_batch continues past errors when asked', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });
  const result = await bridgeCall(worker.ws, 'browser_batch', {
    continueOnError: true,
    actions: [
      { tool: 'nope' },
      { tool: 'read_page', args: {} }
    ]
  });

  assert.equal(result.result.results.length, 2);
  assert.equal(result.result.results[1].ok, true);
});

test('tabs_context creates its own tab group once and reuses it', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });

  const first = await bridgeCall(worker.ws, 'tabs_context', { createIfEmpty: true, title: 'Покупки' }, 'c-1');
  assert.equal(first.ok, true);
  assert.equal(first.result.created, true);
  assert.equal(first.result.groupId, 5);
  assert.ok(worker.calls.find((c) => c.api === 'storage.set' && c.value.agentGroupId === 5));

  const second = await bridgeCall(worker.ws, 'tabs_context', { createIfEmpty: true }, 'c-2');
  assert.equal(second.result.created, false, 'the stored group is reused');
});

test('form_input, get_page_text and read_network_requests reach the page', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });

  const filled = await bridgeCall(worker.ws, 'form_input', { ref: 'ref_3', value: 'x', }, 'f-1');
  assert.equal(filled.ok, true);
  assert.equal(filled.result.value, 'x');

  const text = await bridgeCall(worker.ws, 'get_page_text', {}, 't-1');
  assert.match(text.result.text, /Корзина/);

  const net = await bridgeCall(worker.ws, 'read_network_requests', { limit: 5 }, 'n-1');
  assert.equal(net.result.entries[0].url, 'https://shop.test/api');
});

test('resize_window changes the browser window without CDP', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });
  const result = await bridgeCall(worker.ws, 'resize_window', { width: 800, height: 600 });

  assert.equal(result.ok, true);
  assert.equal(result.result.mode, 'window');
  assert.equal(result.result.width, 800);
});

test('resize_window viewport mode demands the debugger instead of silently doing nothing', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });
  const result = await bridgeCall(worker.ws, 'resize_window', { width: 800, height: 600, viewport: true });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'VIEWPORT_NEEDS_CDP');
});

test('drag refuses to pretend without CDP', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });
  const result = await bridgeCall(worker.ws, 'computer', {
    action: 'left_click_drag',
    start_coordinate: [1, 1],
    coordinate: [50, 50]
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'DRAG_NEEDS_CDP');
});

test('navigate back goes through the tab history', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' }, contentReady: true });
  const result = await bridgeCall(worker.ws, 'navigate', { url: 'back' });

  assert.equal(result.ok, true);
  assert.ok(worker.calls.find((c) => c.api === 'tabs.goBack'));
});

test('the bridge page can pair the extension without any typing', async () => {
  const worker = await bootedWorker({ settings: { token: '' } });
  assert.equal(worker.listeners.external.length, 1, 'worker listens for pairing messages');

  let reply = null;
  const handled = worker.listeners.external[0](
    { type: 'pair', token: 'paired-token', bridgeUrl: 'ws://127.0.0.1:8765/agent' },
    { origin: 'http://127.0.0.1:8765' },
    (r) => { reply = r; }
  );
  assert.equal(handled, true, 'async reply is expected');
  await tick(20);

  assert.ok(reply && reply.ok, 'pairing succeeded');
  assert.equal(reply.version, '2.0.0');
  const stored = worker.calls.find((c) => c.api === 'storage.set');
  assert.equal(stored.value.settings.token, 'paired-token');
  assert.ok(FakeWebSocket.instances.at(-1).url.includes('token=paired-token'), 'reconnects with the new token');
});

test('pairing from a foreign origin is refused', async () => {
  const worker = await bootedWorker({ settings: { token: 'keep-me' } });
  let reply = null;
  worker.listeners.external[0](
    { type: 'pair', token: 'evil' },
    { origin: 'https://evil.example' },
    (r) => { reply = r; }
  );
  await tick(10);

  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'PAIR_ORIGIN');
  assert.ok(!worker.calls.some((c) => c.api === 'storage.set'), 'nothing is written');
});

test('a local page cannot point the extension at a remote bridge', async () => {
  const worker = await bootedWorker({ settings: { token: 'keep-me' } });
  let reply = null;
  worker.listeners.external[0](
    { type: 'pair', token: 'evil', bridgeUrl: 'wss://evil.example/agent' },
    { origin: 'http://localhost:3000' },
    (r) => { reply = r; }
  );
  await tick(10);

  assert.equal(reply.ok, false);
  assert.equal(reply.error, 'PAIR_REMOTE');
  assert.ok(!worker.calls.some((c) => c.api === 'storage.set'), 'nothing is written');
});

test('a fresh extension asks the bridge for its token instead of waiting for a click', async () => {
  const seen = [];
  const worker = await bootedWorker({
    settings: { token: '' },
    fetch: async (url) => {
      seen.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, token: 'auto-token', bridgeUrl: 'ws://127.0.0.1:8765/agent' })
      };
    }
  });

  assert.ok(seen.some((u) => u.endsWith('/pair/token')), 'asks the bridge for the token');
  const stored = worker.calls.find((c) => c.api === 'storage.set');
  assert.equal(stored.value.settings.token, 'auto-token');
  assert.ok(FakeWebSocket.instances.at(-1).url.includes('token=auto-token'), 'connects right away');
});

test('with a token already stored the extension does not ask again', async () => {
  let asked = 0;
  await bootedWorker({
    settings: { token: 'saved' },
    fetch: async () => { asked += 1; throw new Error('offline'); }
  });
  assert.equal(asked, 0);
});

function ask(worker, msg) {
  return new Promise((resolve) => {
    const listeners = worker.listeners.message;
    let answered = false;
    const sendResponse = (value) => { answered = true; resolve(value); };
    let pending = false;
    for (const listener of listeners) {
      const ret = listener(msg, {}, sendResponse);
      if (ret === true) pending = true;
      if (answered) break;
    }
    if (!pending && !answered) resolve(undefined);
  });
}

test('the panel gets tool names from the worker even with no bridge', async () => {
  const worker = bootWorker({ settings: { token: '' } });
  await tick(10);

  const res = await ask(worker, { type: 'bridge_tools' });
  assert.equal(res.ok, true);
  assert.ok(res.tools.length >= 20, 'the handlers themselves know every tool name');
  assert.ok(res.tools.every((t) => typeof t.name === 'string' && t.name));
  assert.ok(res.tools.some((t) => t.name === 'read_page'));
  assert.equal(res.source, 'local', 'nothing to ask without a token');
});

test('with a token the tool list comes from the bridge, descriptions included', async () => {
  const asked = [];
  const worker = bootWorker({
    settings: { bridgeUrl: 'ws://127.0.0.1:8765/agent', token: 'paired-token' },
    fetch: async (url, options) => {
      asked.push({ url: String(url), auth: options && options.headers && options.headers.Authorization });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, tools: [
          { name: 'read_page', description: 'читает страницу' },
          { name: 'click', description: 'кликает по ref' }
        ] })
      };
    }
  });
  await tick(10);

  const res = await ask(worker, { type: 'bridge_tools' });
  assert.equal(res.source, 'bridge');
  assert.equal(res.tools.length, 2);
  assert.equal(res.tools[1].description, 'кликает по ref');
  const toolsCall = asked.find((a) => a.url.endsWith('/v1/tools'));
  assert.ok(toolsCall, 'asks the bridge for descriptions');
  assert.equal(toolsCall.auth, 'Bearer paired-token');
});

test('the prompt never leaves the tool list as a placeholder', async () => {
  await import('../extension/src/parse-tools.js');
  const { protocolPrompt } = globalThis.BrowserAgentParse;
  const withList = protocolPrompt([{ name: 'read_page', description: 'читает страницу' }]);
  assert.match(withList, /read_page: читает страницу/);
  assert.doesNotMatch(withList, /список придёт от моста/);

  const withoutList = protocolPrompt([]);
  assert.doesNotMatch(withoutList, /список придёт от моста/);
  assert.match(withoutList, /read_page/);
  assert.match(withoutList, /не вызывай/);
});

test('status says the extension itself is the runtime', async () => {
  const worker = bootWorker({ settings: { token: '' } });
  await tick(10);
  const panel = attachPanel(worker);
  panel.send({ type: 'run_tool', name: 'status', args: {}, requestId: 'r1' });
  await tick(30);
  const res = panel.messages.find((m) => m.type === 'tool_result');
  assert.equal(res.ok, true);
  assert.equal(res.result.runtime, 'extension', 'no bridge is part of the answer any more');
  assert.equal(panel.state().ready, true, 'the panel is told the runtime is up');
});

test('the panel asks for the debugger permission and gets a yes', async () => {
  const worker = bootWorker({ settings: { token: '' } });
  await tick(10);
  const res = await ask(worker, { type: 'request_debugger' });
  assert.equal(res.ok, true);
  const asked = worker.calls.find((c) => c.api === 'permissions.request');
  assert.ok(asked, 'chrome.permissions.request was called');
});

test('if Chrome refuses to show the prompt a page with a real button opens', async () => {
  const worker = bootWorker({ settings: { token: '' } });
  worker.chrome.permissions.request = async () => false;
  worker.chrome.tabs.create = async ({ url }) => { worker.calls.push({ api: 'tabs.create', url }); return {}; };
  await tick(10);

  const res = await ask(worker, { type: 'request_debugger' });
  assert.equal(res.ok, false);
  assert.equal(res.opened, true);
  const opened = worker.calls.find((c) => c.api === 'tabs.create');
  assert.ok(opened.url.endsWith('src/permission.html'));
});

test('the automation switch is stored, not just remembered in the panel', async () => {
  const worker = bootWorker({ settings: { token: '' } });
  await tick(10);
  const res = await ask(worker, { type: 'set_mode', mode: 'auto' });
  assert.equal(res.mode, 'auto');
  const stored = worker.calls.filter((c) => c.api === 'storage.set').pop();
  assert.equal(stored.value.settings.mode, 'auto');
  await ask(worker, { type: 'set_mode', mode: 'nonsense' });
  assert.equal(worker.calls.filter((c) => c.api === 'storage.set').pop().value.settings.mode, 'auto', 'junk is ignored');
});

/* ---------------------------------------------------- panel task (chat brain) */

function makeChatBrain(reads, fallback) {
  return { reads: [...reads], fallback, sent: [], results: [], takeover: [] };
}

const fp = (text, calls = []) => ({ ok: true, text, fingerprint: 'fp-' + text, calls });

test('task_tabs splits chat brains from ordinary targets', async () => {
  const worker = bootWorker({ settings: { token: '' }, tabList: [BRAIN_TAB, TAB] });
  await tick(10);
  const res = await ask(worker, { type: 'task_tabs' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.brains.map((b) => b.tabId), [BRAIN_TAB.id]);
  assert.deepEqual(res.targets.map((t) => t.tabId), [TAB.id]);
});

test('task_start without an open chat fails with NO_BRAIN', async () => {
  const worker = bootWorker({ settings: { token: '' }, tabList: [TAB] });
  await tick(10);
  const res = await ask(worker, { type: 'task_start', text: 'сделай что-нибудь' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'NO_BRAIN');
});

test('task_start rejects an empty task', async () => {
  const worker = bootWorker({ settings: { token: '' }, tabList: [BRAIN_TAB, TAB] });
  await tick(10);
  const res = await ask(worker, { type: 'task_start', text: '   ' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'EMPTY_TASK');
});

test('a panel task runs end to end: prompt in, tool call, result back, done', async () => {
  const brain = makeChatBrain([
    fp('старый ответ до задачи'),                       // baseline read
    fp('Прочитай корзину', [{ tool: 'read_page', args: {} }]), // new answer, poll 1
    fp('Прочитай корзину', [{ tool: 'read_page', args: {} }]), // stable, poll 2
    fp('Готово, вижу кнопку Оплатить'),                // final answer, poll 1
    fp('Готово, вижу кнопку Оплатить')                 // stable, poll 2
  ]);
  const worker = bootWorker({
    settings: { token: '', mode: 'auto' },
    tabList: [BRAIN_TAB, TAB],
    contentReady: true,
    chatBrain: brain
  });
  await tick(10);
  const panel = attachPanel(worker);

  const started = await ask(worker, { type: 'task_start', text: 'прочитай корзину' });
  assert.equal(started.ok, true);
  assert.equal(started.task.status, 'running');
  assert.equal(started.task.brainTabId, BRAIN_TAB.id);
  assert.equal(started.task.targetTabId, TAB.id);

  const done = await waitFor(() => {
    const st = panel.messages.filter((m) => m.type === 'state').at(-1);
    return st && st.state.task && st.state.task.status !== 'running' ? st.state.task : null;
  }, 15000);
  assert.equal(done.status, 'done');

  // The brain got the task text plus the tool list the content script needs to
  // build the protocol prompt.
  assert.equal(brain.sent.length, 1);
  assert.match(brain.sent[0].text, /прочитай корзину/i);
  assert.ok(Array.isArray(brain.sent[0].tools) && brain.sent[0].tools.length > 5);
  assert.ok(brain.sent[0].tools.some((t) => t.name === 'read_page'));
  assert.equal(brain.results.length, 1);
  assert.equal(brain.results[0][0].tool, 'read_page');
  assert.equal(brain.results[0][0].ok, true);

  // Takeover is on for the whole task and off at the end.
  assert.deepEqual(brain.takeover, [true, false]);

  // The transcript carries the user line, the assistant answer and the tool run.
  const kinds = done.log.map((e) => e.kind);
  assert.ok(kinds.includes('user'));
  assert.ok(kinds.includes('assistant'));
  assert.ok(kinds.includes('tool_start'));
  assert.ok(kinds.includes('tool_end'));

  // The tool actually hit the target tab, not the brain.
  const extract = worker.calls.find((c) => c.api === 'tabs.sendMessage' && c.type === 'OH_EXTRACT');
  assert.ok(extract, 'read_page must reach the target page');
  assert.equal(extract.tabId, TAB.id);
});

test('a second task while one is running is refused with TASK_BUSY', async () => {
  const brain = makeChatBrain([fp('пока думаю')], fp('пока думаю'));
  const worker = bootWorker({
    settings: { token: '', mode: 'auto' },
    tabList: [BRAIN_TAB, TAB],
    contentReady: true,
    chatBrain: brain
  });
  await tick(10);

  const first = await ask(worker, { type: 'task_start', text: 'первая задача' });
  assert.equal(first.ok, true);
  const second = await ask(worker, { type: 'task_start', text: 'вторая задача' });
  assert.equal(second.ok, false);
  assert.equal(second.error.code, 'TASK_BUSY');

  const stopped = await ask(worker, { type: 'task_stop' });
  assert.equal(stopped.stopped, true);
  await tick(50); // let the loop see the flag and wind down
});

test('task_stop ends a running task and turns the takeover off', async () => {
  // The brain never produces a new fingerprint, so the loop waits until stopped.
  const brain = makeChatBrain([fp('тишина')], fp('тишина'));
  const worker = bootWorker({
    settings: { token: '', mode: 'auto' },
    tabList: [BRAIN_TAB, TAB],
    contentReady: true,
    chatBrain: brain
  });
  await tick(10);
  const panel = attachPanel(worker);

  const started = await ask(worker, { type: 'task_start', text: 'жди вечно' });
  assert.equal(started.ok, true);

  const stopped = await ask(worker, { type: 'task_stop' });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true);

  const final = await waitFor(() => {
    const st = panel.messages.filter((m) => m.type === 'state').at(-1);
    return st && st.state.task && st.state.task.status === 'stopped' ? st.state.task : null;
  }, 5000);
  assert.equal(final.status, 'stopped');
  await waitFor(() => brain.takeover.includes(false), 5000);
});

test('closing the brain tab during a task fails it with a clear error', async () => {
  const brain = makeChatBrain([fp('тишина')], fp('тишина'));
  const worker = bootWorker({
    settings: { token: '', mode: 'auto' },
    tabList: [BRAIN_TAB, TAB],
    contentReady: true,
    chatBrain: brain
  });
  await tick(10);
  const panel = attachPanel(worker);

  const started = await ask(worker, { type: 'task_start', text: 'не закрывай меня' });
  assert.equal(started.ok, true);

  assert.equal(worker.listeners.removed.length, 1, 'worker listens for tab close');
  worker.listeners.removed[0](BRAIN_TAB.id);

  const failed = await waitFor(() => {
    const st = panel.messages.filter((m) => m.type === 'state').at(-1);
    return st && st.state.task && st.state.task.status === 'error' ? st.state.task : null;
  }, 5000);
  assert.equal(failed.status, 'error');
  assert.match(failed.log.map((e) => e.text || '').join('\n'), /закрылась/);
});

test('record runs its start/status/stop loop and refuses a one-frame gif', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto', policy: { record: 'allow' } } });

  const status0 = await bridgeCall(worker.ws, 'record', { action: 'status' }, 'rec-status-0');
  assert.equal(status0.ok, true);
  assert.equal(status0.result.recording, false);

  const bad = await bridgeCall(worker.ws, 'record', { action: 'dance' }, 'rec-bad');
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'BAD_ACTION');

  const started = await bridgeCall(worker.ws, 'record', { action: 'start' }, 'rec-start');
  assert.equal(started.ok, true);
  assert.equal(started.result.recording, true);
  assert.ok(started.result.frames >= 1, 'the first frame is captured immediately');

  const status1 = await bridgeCall(worker.ws, 'record', { action: 'status' }, 'rec-status-1');
  assert.equal(status1.result.recording, true);

  const stop = await bridgeCall(worker.ws, 'record', { action: 'stop' }, 'rec-stop');
  assert.equal(stop.ok, false);
  assert.equal(stop.error.code, 'NO_FRAMES', 'a single frame is not a gif');

  const status2 = await bridgeCall(worker.ws, 'record', { action: 'status' }, 'rec-status-2');
  assert.equal(status2.result.recording, false, 'stop always ends the recording');
});

test('record asks the user even in auto mode — screen capture is sensitive', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  const panel = attachPanel(worker);
  const pending = bridgeCall(worker.ws, 'record', { action: 'start' }, 'rec-deny');

  const approval = await waitFor(() => {
    const state = panel.messages.filter((m) => m.type === 'state').at(-1);
    return state && state.state.approvals.length ? state.state.approvals[0] : null;
  });
  assert.equal(approval.name, 'record');

  panel.send({ type: 'approve', id: approval.id, decision: 'deny' });
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'DENIED');
});

test('tab_open with window:true creates a parallel window beside the current one', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  const result = await bridgeCall(worker.ws, 'tab_open', { url: 'https://example.com/', window: true, wait: 'none' }, 'win-1');

  assert.equal(result.ok, true);
  assert.equal(result.result.window, true);
  assert.equal(result.result.windowId, 77);
  assert.equal(result.result.tabId, 555);

  const created = worker.calls.find((c) => c.api === 'windows.create');
  assert.ok(created, 'windows.create must be called');
  assert.ok(created.opts.width < 1920, 'the parallel window must be narrower than the screen');
  assert.ok(created.opts.left > 0, 'the parallel window must sit beside the current one');

  const tiled = worker.calls.filter((c) => c.api === 'windows.update' && c.opts && c.opts.width === 960);
  assert.ok(tiled.length >= 1, 'the chat window must be tiled into the left half (960px)');
  assert.equal(created.opts.left, 960, 'the work window must start where the chat half ends');
});

test('record survives a service worker restart', async () => {
  const settings = { mode: 'auto', policy: { record: 'allow' } };
  const session = {};
  const a = await bootedWorker({ settings, session });
  const started = await bridgeCall(a.ws, 'record', { action: 'start' }, 'rec-a1');
  assert.equal(started.ok, true);
  assert.ok(started.result.frames >= 1);

  const b = await bootedWorker({ settings, session }); // same session storage — the worker "restarted"
  const status = await bridgeCall(b.ws, 'record', { action: 'status' }, 'rec-b1');
  assert.equal(status.ok, true);
  assert.equal(status.result.recording, true, 'the recording must survive the restart');
  assert.ok(status.result.frames >= 1, 'frames must come back from session storage');
});

test('notify draws its icon from the extension root, not the worker folder', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto', policy: { notify: 'allow' } } });
  const result = await bridgeCall(worker.ws, 'notify', { message: 'Проверка' }, 'ntf-1');

  assert.equal(result.ok, true);
  const created = worker.calls.find((c) => c.api === 'notifications.create');
  assert.ok(created, 'the notification must be created');
  assert.match(created.opts.iconUrl, /^chrome-extension:\/\//, 'icon URL must be absolute');
});

test('record stop saves the gif through the service worker downloads', async () => {
  const settings = { mode: 'auto', policy: { record: 'allow' } };
  const worker = await bootedWorker({ settings });
  const started = await bridgeCall(worker.ws, 'record', { action: 'start' }, 'gif-s1');
  assert.equal(started.ok, true);

  await new Promise((r) => setTimeout(r, 450)); // let the frame throttle pass
  await bridgeCall(worker.ws, 'record', { action: 'status' }, 'gif-s2'); // captures frame two

  const stop = await bridgeCall(worker.ws, 'record', { action: 'stop' }, 'gif-s3');
  assert.equal(stop.ok, true, 'stop must encode and save');
  assert.ok(stop.result.frames >= 2);

  const dl = worker.calls.find((c) => c.api === 'downloads.download');
  assert.ok(dl, 'the gif must be saved through chrome.downloads in the worker');
  assert.match(dl.opts.url, /^data:image\/gif/, 'the offscreen document hands the gif over as a data URL');
  assert.equal(stop.result.downloadId, 42);
});

test('tab_open with split:true opens the tab in native parallel view', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  const result = await bridgeCall(worker.ws, 'tab_open', { url: 'https://example.com/', split: true, wait: 'none' }, 'split-1');

  assert.equal(result.ok, true);
  assert.equal(result.result.split, true);
  assert.equal(result.result.splitViewId, 5);
  assert.equal(result.result.besideTabId, TAB.id, 'the new tab must split with the current one');

  const created = worker.calls.find((c) => c.api === 'tabs.create' && c.opts && c.opts.splitWithTabId === TAB.id);
  assert.ok(created, 'chrome.tabs.create must be called with splitWithTabId');
});

test('tab_open split falls back to a plain tab when the companion is already in a split', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  worker.chrome.tabs.create = async (opts) => {
    worker.calls.push({ api: 'tabs.create', opts });
    if (opts && opts.splitWithTabId != null) {
      throw new Error('Tab ID 111004276 is already in a split view.');
    }
    return { ...TAB, id: 8, url: opts.url, splitViewId: -1 };
  };
  const result = await bridgeCall(worker.ws, 'tab_open', { url: 'https://example.com/', split: true, wait: 'none' }, 'split-2');

  assert.equal(result.ok, true);
  assert.equal(result.result.split, false, 'reports honestly that there is no split');
  assert.match(result.result.note, /не получился/);
  assert.match(result.result.note, /already in a split view/, 'the reason is named');
  assert.equal(result.result.tabId, 8, 'the tab still opens — the task needs it');
  const plain = worker.calls.find((c) => c.api === 'tabs.create' && c.opts && c.opts.splitWithTabId == null);
  assert.ok(plain, 'falls back to a plain create');
});

/* --------------------------------------- workflows & schedules (2.6) */

test('a workflow is saved, listed, run and deleted', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });

  const saved = await bridgeCall(worker.ws, 'workflow_save', {
    name: 'утро',
    steps: [{ tool: 'status', args: {} }, { tool: 'status', args: {} }]
  }, 'wf-1');
  assert.equal(saved.ok, true);
  assert.equal(saved.result.steps, 2);

  const listed = await bridgeCall(worker.ws, 'workflow_list', {}, 'wf-2');
  assert.equal(listed.ok, true);
  assert.equal(listed.result.workflows.length, 1);
  assert.equal(listed.result.workflows[0].name, 'утро');

  const ran = await bridgeCall(worker.ws, 'workflow_run', { name: 'утро' }, 'wf-3');
  assert.equal(ran.ok, true);
  assert.equal(ran.result.steps.length, 2);
  assert.ok(ran.result.steps.every((s) => s.ok), 'both steps report ok');

  const gone = await bridgeCall(worker.ws, 'workflow_delete', { name: 'утро' }, 'wf-4');
  assert.equal(gone.ok, true);
  const empty = await bridgeCall(worker.ws, 'workflow_list', {}, 'wf-5');
  assert.equal(empty.result.workflows.length, 0);

  const missing = await bridgeCall(worker.ws, 'workflow_run', { name: 'нету' }, 'wf-6');
  assert.equal(missing.ok, false);
  assert.match(JSON.stringify(missing.error), /не найден/i);
});

test('workflow steps cannot recurse or name unknown tools', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });

  const recurse = await bridgeCall(worker.ws, 'workflow_save', {
    name: 'loop',
    steps: [{ tool: 'workflow_run', args: { name: 'loop' } }]
  }, 'wf-r1');
  assert.equal(recurse.ok, false);
  assert.match(JSON.stringify(recurse.error), /запрещ|известн/i);

  const unknown = await bridgeCall(worker.ws, 'workflow_save', {
    name: 'мусор',
    steps: [{ tool: 'launch_missiles', args: {} }]
  }, 'wf-r2');
  assert.equal(unknown.ok, false);
});

test('a schedule is added with a timer, listed and removed', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });

  const added = await bridgeCall(worker.ws, 'schedule_add', {
    name: 'пульс',
    steps: [{ tool: 'status', args: {} }],
    every_minutes: 15
  }, 'sc-1');
  assert.equal(added.ok, true);
  assert.equal(added.result.everyMinutes, 15);
  const alarm = worker.calls.find((c) => c.api === 'alarms.create' && String(c.name).startsWith('ba-sched:'));
  assert.ok(alarm, 'the timer is created');
  assert.equal(alarm.opts.periodInMinutes, 15, 'on the requested interval');

  const listed = await bridgeCall(worker.ws, 'schedule_list', {}, 'sc-2');
  assert.equal(listed.result.schedules.length, 1);
  assert.equal(listed.result.schedules[0].name, 'пульс');

  const removed = await bridgeCall(worker.ws, 'schedule_remove', { name: 'пульс' }, 'sc-3');
  assert.equal(removed.ok, true);
  const empty = await bridgeCall(worker.ws, 'schedule_list', {}, 'sc-4');
  assert.equal(empty.result.schedules.length, 0);

  const bad = await bridgeCall(worker.ws, 'schedule_add', { name: 'x', steps: [{ tool: 'status', args: {} }] }, 'sc-5');
  assert.equal(bad.ok, false, 'neither interval nor daily time is rejected as ambiguous');
});

test('a scheduled run executes allowed steps, skips the rest and notifies', async () => {
  // mode auto so the schedule itself may be saved; the dangerous eval step is
  // still 'ask' by the dangerous-default policy, so the unattended run must
  // skip it — exactly the case under test.
  const worker = await bootedWorker({ settings: { mode: 'auto' } });

  await bridgeCall(worker.ws, 'schedule_add', {
    name: 'вечер',
    steps: [
      { tool: 'status', args: {} },
      { tool: 'eval', args: { code: '1+1' } }
    ],
    every_minutes: 30
  }, 'sc-run1');

  // The alarm fires later — dispatch it like chrome would.
  for (const fn of worker.listeners.alarm) fn({ name: 'ba-sched:вечер' });
  await tick(20);

  const note = worker.calls.find((c) => c.api === 'notifications.create');
  assert.ok(note, 'the run reports itself with a notification');
  assert.match(note.opts.message, /status: ok/, 'the read-only step ran');
  assert.match(note.opts.message, /пропущено/, 'the step needing approval is skipped unattended');

  const listed = await bridgeCall(worker.ws, 'schedule_list', {}, 'sc-run2');
  assert.ok(listed.result.schedules[0].lastRun > 0, 'the run is recorded');
});

/* --------------------------------------------- project memory (2.6) */

test('project memory stores, lists, reads and clears notes', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });

  const set = await bridgeCall(worker.ws, 'memory_set', { key: 'site:github.com/канал', value: 'форум поддержки — раздел Discussions' }, 'mem-1');
  assert.equal(set.ok, true);

  const got = await bridgeCall(worker.ws, 'memory_get', { key: 'site:github.com/канал' }, 'mem-2');
  assert.equal(got.result.value, 'форум поддержки — раздел Discussions');

  const all = await bridgeCall(worker.ws, 'memory_get', {}, 'mem-3');
  assert.equal(all.result.entries.length, 1);
  assert.equal(all.result.entries[0].key, 'site:github.com/канал');

  const missing = await bridgeCall(worker.ws, 'memory_get', { key: 'нету' }, 'mem-4');
  assert.equal(missing.ok, false);

  const cleared = await bridgeCall(worker.ws, 'memory_clear', { key: 'site:github.com/канал' }, 'mem-5');
  assert.equal(cleared.ok, true);
  const empty = await bridgeCall(worker.ws, 'memory_get', {}, 'mem-6');
  assert.equal(empty.result.entries.length, 0);
});

test('memory rejects oversized values', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  const bad = await bridgeCall(worker.ws, 'memory_set', { key: 'big', value: 'x'.repeat(4001) }, 'mem-b1');
  assert.equal(bad.ok, false);
});

/* --------------------------------------- workflow recording (2.7) */

test('workflow record captures actions and saves them as a workflow', async () => {
  const settings = { mode: 'auto', policy: { notify: 'allow' } };
  const session = {};
  const worker = await bootedWorker({ settings, session });

  const started = await bridgeCall(worker.ws, 'workflow_record', { action: 'start', name: 'обход' }, 'wr-1');
  assert.equal(started.ok, true);
  assert.equal(started.result.recording, true);

  await bridgeCall(worker.ws, 'status', {}, 'wr-2');
  await bridgeCall(worker.ws, 'notify', { message: 'шаг один' }, 'wr-3');
  await bridgeCall(worker.ws, 'notify', { message: 'шаг два' }, 'wr-4');

  const stopped = await bridgeCall(worker.ws, 'workflow_record', { action: 'stop' }, 'wr-5');
  assert.equal(stopped.result.steps, 2, 'actions are captured, status is not');

  const saved = await bridgeCall(worker.ws, 'workflow_record', { action: 'save', name: 'обход' }, 'wr-6');
  assert.equal(saved.ok, true);
  assert.equal(saved.result.steps, 2);

  const listed = await bridgeCall(worker.ws, 'workflow_list', {}, 'wr-7');
  assert.equal(listed.result.workflows.length, 1);
  assert.equal(listed.result.workflows[0].name, 'обход');

  const before = worker.calls.filter((c) => c.api === 'notifications.create').length;
  const ran = await bridgeCall(worker.ws, 'workflow_run', { name: 'обход' }, 'wr-8');
  assert.equal(ran.ok, true);
  const after = worker.calls.filter((c) => c.api === 'notifications.create').length;
  assert.equal(after - before, 2, 'the replay runs both captured steps');
});

test('the recording survives a service worker restart', async () => {
  const settings = { mode: 'auto', policy: { notify: 'allow' } };
  const session = {};
  const a = await bootedWorker({ settings, session });
  await bridgeCall(a.ws, 'workflow_record', { action: 'start', name: 'живая' }, 'wr-s1');
  await bridgeCall(a.ws, 'notify', { message: 'шаг' }, 'wr-s2');

  const b = await bootedWorker({ settings, session }); // worker "restarted", same session
  const status = await bridgeCall(b.ws, 'workflow_record', { action: 'status' }, 'wr-s3');
  assert.equal(status.result.recording, true, 'the recorder keeps running across restarts');
  assert.equal(status.result.steps, 1, 'the captured step is not lost');
  const discarded = await bridgeCall(b.ws, 'workflow_record', { action: 'discard' }, 'wr-s4');
  assert.equal(discarded.ok, true);
});

test('a recorded workflow cannot contain meta tools', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  const bad = await bridgeCall(worker.ws, 'workflow_save', {
    name: 'мусор',
    steps: [{ tool: 'workflow_record', args: { action: 'start' } }]
  }, 'wr-m1');
  assert.equal(bad.ok, false);
});

/* ------------------------------- chat → work tab, Claude-in-Chrome style */

function attachChatPort(worker, chatTabId) {
  const messages = [];
  let onMessage = null;
  const port = {
    name: 'panel',
    sender: { tab: { id: chatTabId } },
    postMessage: (m) => messages.push(m),
    onDisconnect: { addListener: () => {} },
    onMessage: { addListener: (fn) => { onMessage = fn; } }
  };
  worker.listeners.connect[0](port);
  let n = 0;
  return async (name, args = {}) => {
    const requestId = 'chat-' + (n += 1);
    onMessage({ type: 'run_tool', requestId, name, args });
    return waitFor(() => messages.find((m) => m.type === 'tool_result' && m.requestId === requestId));
  };
}

test('tabs_create from a chat opens beside the chat in parallel view by default', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  const call = attachChatPort(worker, TAB.id);
  const res = await call('tabs_create', { url: 'https://example.com/', wait: 'none' });

  assert.equal(res.ok, true);
  assert.equal(res.result.split, true);
  const created = worker.calls.find((c) => c.api === 'tabs.create');
  assert.equal(created.opts.splitWithTabId, TAB.id, 'split with the chat tab');
});

test('split:false from a chat still opens a plain tab', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  const call = attachChatPort(worker, TAB.id);
  await call('tabs_create', { url: 'https://example.com/', wait: 'none', split: false });
  const created = worker.calls.find((c) => c.api === 'tabs.create');
  assert.equal(created.opts.splitWithTabId, undefined);
});

test('a page tool from a chat without a work tab never acts on the chat itself', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  const call = attachChatPort(worker, TAB.id);
  const res = await call('click', { ref: 'ref_1' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'NO_WORK_TAB');
  assert.match(res.error.message, /tabs_create/);
});

test('navigate from a chat without a work tab opens the page beside the chat', async () => {
  const worker = await bootedWorker({ settings: { mode: 'auto' } });
  const call = attachChatPort(worker, TAB.id);
  const res = await call('navigate', { url: 'https://example.com/', wait: 'none' });
  assert.equal(res.ok, true);
  const created = worker.calls.find((c) => c.api === 'tabs.create');
  assert.ok(created, 'a new tab, not the chat navigated away');
  assert.equal(created.opts.splitWithTabId, TAB.id);
  assert.ok(!worker.calls.some((c) => c.api === 'tabs.update' && c.id === TAB.id && c.props && c.props.url),
    'the chat tab is never navigated');
});

test('after tabs_create, calls without tabId go to the work tab', async () => {
  const WORK = { ...TAB, id: 8, url: 'https://example.com/' };
  const worker = await bootedWorker({ settings: { mode: 'auto' }, tabList: [TAB, WORK] });
  const call = attachChatPort(worker, TAB.id);
  await call('tabs_create', { url: 'https://example.com/', wait: 'none' });
  await call('tabs_select', {});
  const sel = worker.calls.filter((c) => c.api === 'tabs.update' && c.props && c.props.active).at(-1);
  assert.equal(sel.id, TAB.id, 'tabs_select without tabId is left alone (tab-free tool)');
  const res = await call('scroll', { direction: 'down' });
  const acted = worker.calls.filter((c) => c.api === 'tabs.sendMessage' && c.type !== 'OH_BADGE').at(-1);
  assert.ok(res.ok === true || res.ok === false);
  assert.equal(acted && acted.tabId, 8, 'scroll was sent to the work tab, not the chat');
});

test('a chat already in a parallel view loads the page into the pane beside it', async () => {
  const CHAT = { ...TAB, splitViewId: 7, windowId: 1 };
  const PANE = { ...TAB, id: 9, url: 'https://old.example/', splitViewId: 7, windowId: 1 };
  const worker = await bootedWorker({ settings: { mode: 'auto' }, tabList: [CHAT, PANE] });
  worker.chrome.tabs.get = async (id) => (id === CHAT.id ? CHAT : id === PANE.id ? PANE : Promise.reject(new Error('no tab')));
  worker.chrome.tabs.create = async (opts) => {
    worker.calls.push({ api: 'tabs.create', opts });
    throw new Error('Tab ID 1 is already in a split view.');
  };
  const call = attachChatPort(worker, CHAT.id);
  const res = await call('tabs_create', { url: 'https://example.com/', wait: 'none' });
  assert.equal(res.ok, true);
  assert.equal(res.result.tabId, PANE.id);
  assert.equal(res.result.reused, true);
  const upd = worker.calls.find((c) => c.api === 'tabs.update' && c.id === PANE.id);
  assert.equal(upd.props.url, 'https://example.com/');
});
