/**
 * Watch mode is the whole point of "just install it and talk": a chat that can
 * write `browser-tool` blocks (OpenHands, Claude Code web, any agent chat) is
 * driven without anyone pressing a button. This mounts the real panel in jsdom
 * with a mocked worker port and checks the loop end to end.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { fileURLToPath } from 'node:url';

const panelSrc = fs.readFileSync(fileURLToPath(new URL('../extension/src/chatpanel.js', import.meta.url)), 'utf8');
const parseSrc = fs.readFileSync(fileURLToPath(new URL('../extension/src/parse-tools.js', import.meta.url)), 'utf8');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mount({ answer }) {
  const dom = new JSDOM(`<!doctype html><html><body>
    <main>
      <article data-message-author-role="user">Открой пример</article>
      <article data-message-author-role="assistant" id="answer">${answer}</article>
    </main>
    <textarea id="composer"></textarea>
  </body></html>`, { url: 'https://app.all-hands.dev/conversations/1', runScripts: 'outside-only', pretendToBeVisual: true });

  const { window } = dom;
  // jsdom reports zero-size boxes, so the panel would not recognise the composer.
  window.Element.prototype.getBoundingClientRect = function rect() {
    return { width: 320, height: 48, top: 0, left: 0, right: 320, bottom: 48, x: 0, y: 0 };
  };

  const sent = [];
  const port = {
    listeners: [],
    onMessage: { addListener: (fn) => port.listeners.push(fn) },
    onDisconnect: { addListener: () => {} },
    postMessage: (msg) => {
      sent.push(msg);
      const reply = (payload) => port.listeners.forEach((fn) => fn(payload));
      if (msg.type === 'get_state') setTimeout(() => reply({ type: 'state', state: { connected: true } }), 0);
      if (msg.type === 'run_tool') {
        setTimeout(() => reply({ type: 'tool_result', requestId: msg.requestId, ok: true, result: { ran: msg.name } }), 0);
      }
    }
  };

  window.chrome = {
    runtime: {
      connect: () => port,
      sendMessage: async () => ({ ok: true, tools: [{ name: 'read_page' }], source: 'bridge' }),
      getManifest: () => ({ version: '1.1.4' })
    }
  };
  Object.defineProperty(window, 'crypto', {
    value: { randomUUID: () => 'id-' + Math.random().toString(16).slice(2) },
    configurable: true
  });
  window.localStorage.clear();

  // Deterministic ticks: the watcher's own interval is captured, not scheduled,
  // so a test never waits on wall-clock time or leaves a timer behind.
  const intervals = [];
  window.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; };
  window.clearInterval = () => {};

  window.eval(parseSrc);
  window.eval(panelSrc);

  const composer = window.document.getElementById('composer');
  const tick = async (times = 1) => {
    for (let i = 0; i < times; i += 1) {
      intervals.forEach((entry) => entry.fn());
      await wait(30);
    }
  };
  return { window, sent, composer, dom, tick, intervals };
}

const toolAnswer = (tool, args) => 'Сейчас посмотрю.\n```browser-tool\n'
  + JSON.stringify({ tool, args }) + '\n```\nГотово.';

test('an answer with a tool block runs by itself and the result lands in the composer', async () => {
  const { sent, composer, dom, tick, intervals } = mount({ answer: toolAnswer('read_page', { filter: 'interactive' }) });
  assert.equal(intervals.length, 1, 'the watcher is scheduled on its own');
  assert.ok(intervals[0].ms <= 2000, 'ticks often enough to feel instant');

  await tick();

  const run = sent.find((m) => m.type === 'run_tool');
  assert.ok(run, 'the watcher asked the worker to run the tool');
  assert.equal(run.name, 'read_page');
  assert.deepEqual(JSON.parse(JSON.stringify(run.args)), { filter: 'interactive' });
  assert.match(composer.value, /```browser-result/);
  assert.match(composer.value, /read_page/);

  dom.window.close();
});

test('the same answer is never executed twice', async () => {
  const { sent, dom, tick } = mount({ answer: toolAnswer('status', {}) });

  await tick();
  const first = sent.filter((m) => m.type === 'run_tool').length;
  await tick(3); // several more ticks over the unchanged message
  const second = sent.filter((m) => m.type === 'run_tool').length;

  assert.equal(first, 1);
  assert.equal(second, 1, 'a repeated tick must not re-run the same message');

  dom.window.close();
});

test('a new answer triggers a new run, and a plain answer nothing', async () => {
  const { window, sent, dom, tick } = mount({ answer: toolAnswer('status', {}) });

  await tick();
  assert.equal(sent.filter((m) => m.type === 'run_tool').length, 1);

  const answer = window.document.getElementById('answer');
  answer.textContent = 'Просто текст без инструментов, длинный-длинный, чтобы его приняли за ответ.';
  await tick();
  assert.equal(sent.filter((m) => m.type === 'run_tool').length, 1, 'no blocks, no run');

  answer.textContent = toolAnswer('get_page_text', {});
  await tick();
  const runs = sent.filter((m) => m.type === 'run_tool');
  assert.equal(runs.length, 2);
  assert.equal(runs[1].name, 'get_page_text');

  dom.window.close();
});
