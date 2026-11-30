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

function mount({ answer, state = { ready: true, cdp: true }, deadWorker = false, toolReply = null, stale = false }) {
  const dom = new JSDOM(`<!doctype html><html><body>
    <main>
      <article data-message-author-role="user">Открой пример</article>
      <article data-message-author-role="assistant" id="answer">${answer}</article>
    </main>
    <textarea id="composer"></textarea>
    <button data-testid="send-button"></button>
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
        const payload = toolReply
          ? (typeof toolReply === 'function' ? toolReply(msg) : toolReply)
          : { ok: true, result: { ran: msg.name } };
        setTimeout(() => reply(Object.assign({ type: 'tool_result', requestId: msg.requestId }, payload)), 0);
      }
    }
  };

  const msgListeners = [];
  window.chrome = {
    runtime: {
      connect: () => {
        if (deadWorker) throw new Error('Extension context invalidated.');
        return port;
      },
      sendMessage: (msg) => { sent.push(msg); return Promise.resolve({ ok: true, tools: [{ name: 'read_page' }], source: 'local' }); },
      getManifest: () => ({ version: '1.1.4' }),
      onMessage: { addListener: (fn) => msgListeners.push(fn) }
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

  // The answer is history until a message is sent: take it out, send, put it back.
  const answerEl = window.document.getElementById('answer');
  const answerParent = answerEl.parentNode;
  answerEl.remove();
  window.eval(parseSrc);
  window.eval(panelSrc);
  if (!stale) {
    window.document.querySelector('[data-testid="send-button"]').click();
  }
  answerParent.appendChild(answerEl);

  const composer = window.document.getElementById('composer');
  // A real chat empties its composer on send; keep the result for the asserts.
  window.document.querySelector('[data-testid="send-button"]').addEventListener('click', () => {
    composer.dataset.sent = composer.value;
    composer.value = "";
  });
  const ui = (id) => window.document.querySelector('[data-browser-agent="panel"]').shadowRoot.getElementById(id);
  // One raw watcher interval. The watcher runs an answer only once it saw the
  // same text twice, so `tick` (one settled observation) fires two of these.
  const rawTick = async () => {
    intervals.forEach((entry) => entry.fn());
    await wait(30);
  };
  // A run ends only after the chat accepted the send (sendWhenReady), so a
  // settled observation also waits that out.
  const tick = async (times = 1) => {
    for (let i = 0; i < times; i += 1) {
      await rawTick();
      await rawTick();
      await wait(450);
    }
  };
  // Deliver a worker → content-script message (CHAT_*) and await the answer.
  const deliver = (msg) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer for ' + msg.type)), 4000);
    let pending = false;
    for (const fn of msgListeners) {
      const ret = fn(msg, {}, (res) => { clearTimeout(timer); resolve(res); });
      if (ret === true) pending = true;
    }
    if (!msgListeners.length || !pending) {
      clearTimeout(timer);
      reject(new Error('no async listener for ' + msg.type));
    }
  });
  return { window, sent, composer, dom, tick, rawTick, intervals, ui, deliver };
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
  assert.match(composer.value || composer.dataset.sent, /```browser-result/);
  assert.match(composer.value || composer.dataset.sent, /read_page/);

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
  assert.ok(!ui('permit').classList.contains('hide'), 'the button is visible');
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
  assert.match(composer.value || composer.dataset.sent, /```browser-result/);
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
  assert.ok(ui('log').querySelector('.step.fail'), 'the tool reports the failure instead of a fake success');

  dom.window.close();
});

/* ------------------------------------------- driven by the side panel (CHAT_*) */

test('CHAT_STATE answers with composer availability', async () => {
  const { deliver, dom } = mount({ answer: '<p>тишина</p>' });
  const res = await deliver({ type: 'CHAT_STATE' });
  assert.equal(res.ok, true);
  assert.equal(res.hasComposer, true);
  assert.match(res.url, /all-hands\.dev/);
  dom.window.close();
});

test('CHAT_READ returns the last answer with a stable fingerprint and its calls', async () => {
  const { deliver, dom } = mount({ answer: toolAnswer('read_page', { filter: 'interactive' }) });
  const first = await deliver({ type: 'CHAT_READ' });
  assert.equal(first.ok, true);
  assert.match(first.text, /read_page/);
  assert.ok(first.fingerprint, 'fingerprint present');
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0].tool, 'read_page');

  const second = await deliver({ type: 'CHAT_READ' });
  assert.equal(second.fingerprint, first.fingerprint, 'unchanged answer keeps its fingerprint');
  dom.window.close();
});

test('CHAT_TASK prepends the protocol prompt once and lands in the composer', async () => {
  const { deliver, composer, dom } = mount({ answer: '<p>тишина</p>' });

  const res = await deliver({ type: 'CHAT_TASK', text: 'прочитай корзину', tools: [{ name: 'read_page' }] });
  assert.equal(res.ok, true);
  assert.equal(res.instructed, true, 'first task carries the instruction');
  assert.match(composer.value || composer.dataset.sent, /управляешь моим браузером/);
  assert.match(composer.value || composer.dataset.sent, /прочитай корзину/);

  dom.window.close();
});

test('CHAT_RESULT puts the browser-result block into the composer', async () => {
  const { deliver, composer, dom } = mount({ answer: '<p>тишина</p>' });

  const res = await deliver({
    type: 'CHAT_RESULT',
    results: [{ tool: 'read_page', ok: true, result: { text: 'Корзина: 12 990 ₽' } }]
  });
  assert.equal(res.ok, true);
  assert.match(composer.value || composer.dataset.sent, /```browser-result/);
  assert.match(composer.value || composer.dataset.sent, /Корзина/);

  dom.window.close();
});

test('CHAT_TAKEOVER stands the local watcher down while the panel drives', async () => {
  const { deliver, sent, dom, tick } = mount({ answer: toolAnswer('status', {}) });

  await tick(); // local watcher runs the answer once
  assert.equal(sent.filter((m) => m.type === 'run_tool').length, 1);

  const on = await deliver({ type: 'CHAT_TAKEOVER', on: true });
  assert.equal(on.takeover, true);

  // a brand-new answer arrives while the panel drives: the watcher must skip it
  const answer = dom.window.document.getElementById('answer');
  answer.textContent = toolAnswer('click', { ref: 'ref_9' });
  await tick(3);
  assert.equal(sent.filter((m) => m.type === 'run_tool').length, 1, 'takeover silences the watcher');

  const off = await deliver({ type: 'CHAT_TAKEOVER', on: false });
  assert.equal(off.takeover, false);
  await tick();
  assert.equal(sent.filter((m) => m.type === 'run_tool').length, 2, 'watcher resumes after the task');

  dom.window.close();
});

test('CHAT_MARK makes the watcher skip an answer the panel already ran', async () => {
  const { deliver, sent, dom, tick } = mount({ answer: toolAnswer('status', {}) });

  const read = await deliver({ type: 'CHAT_READ' });
  const marked = await deliver({ type: 'CHAT_MARK', fingerprint: read.fingerprint });
  assert.equal(marked.ok, true);

  await tick(3);
  assert.equal(sent.filter((m) => m.type === 'run_tool').length, 0, 'marked answer is never re-run');

  dom.window.close();
});

const runsOf = (sent) => sent.filter((m) => m.type === 'run_tool');

test('an answer already on screen before any message was sent is never run (reload, old chat)', async () => {
  const { sent, dom, tick } = mount({ answer: toolAnswer('click', { ref: 'ref_1' }), stale: true });
  await tick(3);
  assert.equal(runsOf(sent).length, 0, 'history is not a request');
  dom.window.close();
});

test('an answer that is still streaming is not run until it is finished', async () => {
  const { window, sent, dom, tick, rawTick } = mount({ answer: toolAnswer('status', {}) });
  const stop = window.document.createElement('button');
  stop.setAttribute('data-testid', 'stop-button');
  window.document.body.appendChild(stop);

  await tick(3);
  assert.equal(runsOf(sent).length, 0, 'the stop button is on screen: still writing');

  stop.remove();
  await rawTick();
  assert.equal(runsOf(sent).length, 1, 'runs as soon as the answer is done');

  dom.window.close();
});

test('an answer that keeps growing is not run until the text settles', async () => {
  const { window, sent, dom, rawTick } = mount({ answer: toolAnswer('status', {}) });
  const answer = window.document.getElementById('answer');
  await rawTick();
  answer.textContent = toolAnswer('status', {}) + ' ещё текст';
  await rawTick();
  assert.equal(runsOf(sent).length, 0, 'text changed between ticks');
  await rawTick();
  assert.equal(runsOf(sent).length, 1);

  dom.window.close();
});

test('when the same answer grows, only its new calls run', async () => {
  const { window, sent, dom, tick } = mount({ answer: toolAnswer('status', {}) });
  await tick();
  assert.equal(runsOf(sent).length, 1);

  const answer = window.document.getElementById('answer');
  answer.textContent = toolAnswer('status', {}) + '\n' + toolAnswer('read_page', {});
  await tick();
  assert.deepEqual(runsOf(sent).map((r) => r.name), ['status', 'read_page'], 'status is not executed a second time');

  dom.window.close();
});

test("a final plain answer never re-runs the previous answer's blocks", async () => {
  const { window, sent, dom, tick } = mount({ answer: toolAnswer('click', { ref: 'ref_1' }) });
  await tick();
  assert.equal(runsOf(sent).length, 1);

  const last = window.document.createElement('article');
  last.setAttribute('data-message-author-role', 'assistant');
  last.textContent = 'Готово, задача выполнена — кнопка нажата и форма отправлена.';
  window.document.querySelector('main').appendChild(last);
  await tick(2);
  assert.equal(runsOf(sent).length, 1, 'the older click stays executed once');

  dom.window.close();
});

test('CHAT_READ reports whether the chat is still writing', async () => {
  const { window, deliver, dom } = mount({ answer: toolAnswer('status', {}) });
  assert.equal((await deliver({ type: 'CHAT_READ' })).generating, false);
  const stop = window.document.createElement('button');
  stop.setAttribute('aria-label', 'Stop response');
  window.document.body.appendChild(stop);
  assert.equal((await deliver({ type: 'CHAT_READ' })).generating, true);

  dom.window.close();
});

/* -------------------------------------------------- anti-loop guards (2.6) */

test('a loop of identical calls gets a nudge on the result', async () => {
  const block = (args) => '<pre><div class="header"><span>browser-tool</span></div>'
    + '<div><code class="language-browser-tool">' + JSON.stringify({ tool: 'click', args }) + '</code></div></pre>';
  const { composer, dom, tick } = mount({
    answer: '<p>Попробую ещё раз.</p>' + block({ ref: 'ref_9' }) + block({ ref: 'ref_9' }) + block({ ref: 'ref_9' })
  });
  await tick(2);
  assert.match(composer.value || composer.dataset.sent, /Напоминание расширения/, 'the model is told it is looping');
  assert.match(composer.value || composer.dataset.sent, /3 раз/, 'the count is named');
  dom.window.close();
});

test('five failures in a row stop the batch instead of hammering the page', async () => {
  const block = '<pre><div class="header"><span>browser-tool</span></div>'
    + '<div><code class="language-browser-tool">' + JSON.stringify({ tool: 'click', args: { ref: 'ref_2' } }) + '</code></div></pre>';
  const { composer, dom, tick } = mount({
    answer: '<p>Пойду по очереди.</p>' + block + block + block + block + block + block,
    toolReply: { ok: false, error: { code: 'STALE_REF', message: 'ref_2 протух' } }
  });
  await tick(2);
  assert.match(composer.value || composer.dataset.sent, /Выполнение остановлено расширением/, 'the batch is cut');
  assert.match(composer.value || composer.dataset.sent, /пропущено/, 'the untouched calls are reported as skipped');
  dom.window.close();
});
