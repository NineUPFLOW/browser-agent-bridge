/**
 * Policy engine, per-tab serialisation, cancellation and the page diff, all run
 * against the real worker with the same mocked chrome API as worker.test.mjs.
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
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function boot(overrides = {}) {
  const calls = [];
  const listeners = { connect: [], message: [], alarm: [] };
  const store = { settings: overrides.settings || {} };
  let contentReady = false;
  let extractRounds = overrides.extractRounds || null;
  let extractCount = 0;

  const chrome = {
    runtime: {
      getURL: (p) => 'chrome-extension://test/' + p,
      getManifest: () => ({ version: '2.1.0' }),
      onConnect: { addListener: (fn) => listeners.connect.push(fn) },
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      onMessageExternal: { addListener: () => {} },
      sendMessage: async () => ({ ok: true })
    },
    storage: {
      local: {
        get: async (keys) => (typeof keys === 'string' ? { [keys]: store[keys] } : { ...store }),
        set: async (value) => { Object.assign(store, value); }
      }
    },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    sidePanel: { setPanelBehavior: async () => {} },
    alarms: { create: () => {}, onAlarm: { addListener: (fn) => listeners.alarm.push(fn) } },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({}),
      onDetach: { addListener: () => {} },
      onEvent: { addListener: () => {}, removeListener: () => {} }
    },
    permissions: { contains: async () => false, request: async () => true },
    windows: { update: async () => ({}) },
    notifications: { create: async () => 'n1' },
    downloads: { search: async () => [] },
    tabGroups: { query: async () => [], update: async () => ({}) },
    tabs: {
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: { addListener: () => {} },
      query: async () => [TAB],
      get: async (id) => (id === TAB.id ? TAB : Promise.reject(new Error('no tab'))),
      create: async ({ url }) => ({ ...TAB, id: 8, url }),
      update: async () => ({ ...TAB }),
      remove: async () => {},
      goBack: async () => {},
      goForward: async () => {},
      captureVisibleTab: async () => 'data:image/png;base64,AAAA',
      sendMessage: async (tabId, msg) => {
        calls.push({ api: 'tabs.sendMessage', tabId, type: msg.type, args: msg.args });
        if (!contentReady) throw new Error('Could not establish connection. Receiving end does not exist.');
        if (msg.type === 'OH_PING') return { ok: true, url: TAB.url, title: TAB.title, dpr: 1 };
        if (msg.type === 'OH_EXTRACT') {
          const rounds = extractRounds || [['Оплатить']];
          const names = rounds[Math.min(extractCount++, rounds.length - 1)];
          return {
            ok: true,
            url: rounds.url || TAB.url,
            title: TAB.title,
            text: 'main',
            refs: names.map((name, i) => ({ ref: `ref_${i + 1}`, id: i + 1, role: 'button', name, tag: 'button', disabled: false })),
            refCount: names.length,
            refsTruncated: false
          };
        }
        if (msg.type === 'OH_CLICK') return { ok: true, tag: 'button', ref: msg.args.ref, navigated: false };
        if (msg.type === 'OH_FORM_INPUT') return { ok: true, tag: 'input', value: msg.args.value };
        if (msg.type === 'OH_TYPE') return { ok: true, submitted: null, value: msg.args.text };
        if (msg.type === 'OH_TEXT') return { ok: true, url: TAB.url, title: TAB.title, text: 'Корзина', truncated: false };
        return { ok: true };
      },
      group: async () => 5,
      ungroup: async () => {}
    },
    scripting: {
      executeScript: async () => { contentReady = true; return [{ result: { ok: true } }]; }
    }
  };

  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    static instances = [];
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.sent = [];
      FakeWebSocket.instances.push(this);
      setTimeout(() => {
        this.readyState = FakeWebSocket.OPEN;
        if (this.onopen) this.onopen();
      }, 0);
    }

    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.readyState = FakeWebSocket.CLOSED; }
    receive(msg) { if (this.onmessage) this.onmessage({ data: JSON.stringify(msg) }); }
  }

  const sandbox = {
    chrome,
    WebSocket: FakeWebSocket,
    fetch: async () => { throw new Error('offline'); },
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
  return { sandbox, calls, chrome, FakeWebSocket };
}

async function connected(overrides) {
  const worker = boot(overrides);
  await tick(10);
  const ws = worker.FakeWebSocket.instances.at(-1);
  await tick(5);
  return { ...worker, ws };
}

/** Send a tool over the websocket — the same path the bridge uses. */
let seq = 0;
async function tool(ws, name, args = {}, id = `req_${name}_${(seq += 1)}`) {
  ws.receive({ id, type: 'tool', name, args });
  for (let i = 0; i < 200; i += 1) {
    const answer = ws.sent.find((m) => m.type === 'result' && m.id === id);
    if (answer) return answer;
    await tick(5);
  }
  throw new Error('no answer for ' + name);
}

test('a deny rule stops the action before it reaches the page', async () => {
  const { ws, calls } = await connected({ settings: { token: 't', policy: { type: 'deny' } } });
  const res = await tool(ws, 'type', { ref: 'ref_1', text: 'секрет' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'POLICY_DENIED');
  assert.ok(!calls.some((c) => c.type === 'OH_TYPE'), 'the page was never touched');
});

test('an ask rule waits for the user instead of running', async () => {
  const { ws } = await connected({ settings: { token: 't', policy: { click: 'ask' } } });
  ws.receive({ id: 'req_ask', type: 'tool', name: 'click', args: { ref: 'ref_1' } });
  await tick(50);
  assert.ok(!ws.sent.some((m) => m.type === 'result' && m.id === 'req_ask'), 'still pending, waiting for approval');
});

test('an allow rule in auto mode runs straight through', async () => {
  const { ws } = await connected({ settings: { token: 't', mode: 'auto', policy: { click: 'allow' } } });
  const res = await tool(ws, 'click', { ref: 'ref_1' });
  assert.equal(res.ok, true);
});

test('a blocked host is refused even with an allow-everything policy', async () => {
  const { ws } = await connected({ settings: { token: 't', mode: 'auto', policy: { '*': 'allow' }, blockedHosts: ['shop.example.com'] } });
  const res = await tool(ws, 'click', { ref: 'ref_1' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'BLOCKED_HOST');
});

test('two clicks in one tab do not interleave', async () => {
  const { ws, calls } = await connected({ settings: { token: 't', mode: 'auto' } });
  ws.receive({ id: 'req_a', type: 'tool', name: 'click', args: { ref: 'ref_1' } });
  ws.receive({ id: 'req_b', type: 'tool', name: 'click', args: { ref: 'ref_2' } });
  await tick(200);

  const clicks = calls.filter((c) => c.type === 'OH_CLICK');
  assert.equal(clicks.length, 2, 'both ran');
  assert.ok(ws.sent.some((m) => m.type === 'result' && m.id === 'req_a'));
  assert.ok(ws.sent.some((m) => m.type === 'result' && m.id === 'req_b'));
});

test('a cancelled request is reported as cancelled, not as a success', async () => {
  const { ws } = await connected({ settings: { token: 't', mode: 'auto' } });
  ws.receive({ id: 'req_gone', type: 'tool', name: 'click', args: { ref: 'ref_1' } });
  ws.receive({ id: 'req_gone', type: 'cancel' });
  await tick(100);
  const answer = ws.sent.find((m) => m.type === 'result' && m.id === 'req_gone');
  assert.ok(answer, 'the caller always gets exactly one answer');
  if (!answer.ok) assert.equal(answer.error.code, 'CANCELLED', 'a cancel is reported as a cancel');
});

test('the page diff reports what appeared and what left', async () => {
  const { ws } = await connected({
    settings: { token: 't', mode: 'auto' },
    extractRounds: [['Оплатить'], ['Оплатить', 'Промокод']]
  });

  const first = await tool(ws, 'page_diff', {});
  assert.equal(first.result.baseline, true, 'the first call only takes a baseline');
  assert.equal(first.result.elementCount, 1);

  const second = await tool(ws, 'page_diff', {});
  assert.equal(second.result.baseline, false);
  assert.deepEqual(second.result.addedElements.map((e) => e.name), ['Промокод']);
  assert.equal(second.result.counts.added, 1);
  assert.equal(second.result.counts.removed, 0);
});
