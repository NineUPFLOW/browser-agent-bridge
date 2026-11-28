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

/**
 * What a chat UI really puts in the DOM for a fenced block: a <pre> with the
 * language in a header span and the body in <code>. The backticks are gone.
 */
const renderedAnswer = (tool, args) => '<p>Сейчас посмотрю страницу.</p>'
  + '<pre><div class="header"><span>browser-tool</span></div>'
  + '<div><code class="language-browser-tool">'
  + JSON.stringify({ tool, args })
  + '</code></div></pre>';

function mount({ answer, state = { ready: true, cdp: true }, deadWorker = false }) {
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
      if (msg.type === 'get_state') setTimeout(() => reply({ type: 'state', state }), 0);
      if (msg.type === 'run_tool') {
        setTimeout(() => reply({ type: 'tool_result', requestId: msg.requestId, ok: true, result: { ran: msg.name } }), 0);
      }
    }
  };

  window.chrome = {
    runtime: {
      connect: () => {
        if (deadWorker) throw new Error('Extension context invalidated.');
        return port;
      },
      sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ ok: true, tools: [{ name: 'read_page' }], source: 'local' }); },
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
  const ui = (id) => window.document.querySelector('[data-browser-agent="panel"]').shadowRoot.getElementById(id);
  const tick = async (times = 1) => {
    for (let i = 0; i < times; i += 1) {
      intervals.forEach((entry) => entry.fn());
      await wait(30);
    }
  };
  return { window, sent, composer, dom, tick, intervals, ui };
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

test('without any server the panel still says it is working', async () => {
  const { ui, dom } = mount({ answer: 'просто ответ без инструментов', state: { ready: true, cdp: true } });
  await wait(30);

  assert.match(ui('state').textContent, /работаю в браузере/);
  assert.equal(ui('dot').className, 'dot on');
  assert.ok(!/мост/i.test(ui('state').textContent), 'no bridge language is left in the panel');

  dom.window.close();
});

test('without the debugger permission the panel offers one button instead of hiding the problem', async () => {
  const { ui, sent, dom } = mount({ answer: 'ответ без блоков', state: { ready: true, cdp: false } });
  await wait(30);

  assert.match(ui('state').textContent, /нужно разрешение/);
  assert.equal(ui('permit').className, '', 'the button is visible');
  ui('permit').click();
  await wait(30);
  assert.ok(sent.some((m) => m.type === 'request_debugger'), 'clicking asks the worker for the permission');

  dom.window.close();
});

test('an action waiting for approval is answered right in the panel', async () => {
  const state = {
    ready: true,
    cdp: true,
    approvals: [{ id: 'a1', name: 'click', summary: 'Клик по «Купить» на ozon.ru' }]
  };
  const { ui, sent, dom } = mount({ answer: 'ответ без блоков', state });
  await wait(30);

  const card = ui('approvals').querySelector('.ask');
  assert.ok(card, 'the pending action is on screen');
  assert.match(card.textContent, /Купить/);

  const allow = [...card.querySelectorAll('button')].find((b) => b.textContent === 'Разрешить');
  allow.click();
  await wait(10);
  const approval = sent.find((m) => m.type === 'approve');
  assert.equal(approval.id, 'a1');
  assert.equal(approval.decision, 'once');

  dom.window.close();
});

test('the automation switch flips the worker into auto mode', async () => {
  const { ui, sent, dom } = mount({ answer: 'ответ без блоков', state: { ready: true, cdp: true, settings: { mode: 'ask' } } });
  await wait(30);

  assert.equal(ui('nomodals').checked, false);
  ui('nomodals').click();
  await wait(30);
  assert.ok(sent.some((m) => m.type === 'set_mode' && m.mode === 'auto'));

  dom.window.close();
});


test('a rendered code block is run even though there are no backticks anywhere', async () => {
  const { sent, composer, dom, ui } = mount({ answer: renderedAnswer('read_page', { filter: 'interactive' }) });
  await wait(30);

  ui('run').click();
  await wait(60);

  const run = sent.find((m) => m.type === 'run_tool');
  assert.ok(run, 'the button found the block that the page renders as a <pre>');
  assert.equal(run.name, 'read_page');
  assert.match(composer.value, /```browser-result/);
  assert.ok(!/нет блоков/.test(ui('log').textContent), 'the confusing "no blocks" line is gone');

  dom.window.close();
});

test('the watcher also understands rendered blocks, not only raw fences', async () => {
  const { sent, dom, tick } = mount({ answer: renderedAnswer('click', { ref: 'ref_3' }) });

  await tick();
  const run = sent.find((m) => m.type === 'run_tool');
  assert.ok(run, 'nothing to click, no instruction to type');
  assert.equal(run.name, 'click');

  dom.window.close();
});

test('a block whose language label is glued to the json still counts', async () => {
  const glued = '<pre><code>browser-tool{"tool": "status", "args": {}}</code></pre>';
  const { sent, dom, tick } = mount({ answer: glued });

  await tick();
  const run = sent.find((m) => m.type === 'run_tool');
  assert.ok(run, 'ChatGPT sometimes renders the label as the first text of the block');
  assert.equal(run.name, 'status');

  dom.window.close();
});

test('a dead worker says so at once instead of hanging for a minute', async () => {
  const { ui, dom } = mount({ answer: renderedAnswer('status', {}), deadWorker: true, state: {} });
  await wait(30);

  assert.match(ui('state').textContent, /нет связи/);
  ui('run').click();
  await wait(60);

  const logText = ui('log').textContent;
  assert.match(logText, /обновите вкладку|F5/, 'the log tells the user what to do');
  assert.match(logText, /✗ status/, 'the tool reports the failure instead of a fake success');

  dom.window.close();
});
