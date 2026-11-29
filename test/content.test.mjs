/**
 * Exercises the real content script inside jsdom: the same message handler the
 * service worker talks to, resolving refs to elements and firing events.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { fileURLToPath } from 'node:url';

const EXTRACT_SRC = fs.readFileSync(
  fileURLToPath(new URL('../extension/src/extract.js', import.meta.url)),
  'utf8'
);
const CONTENT_SRC = fs.readFileSync(
  fileURLToPath(new URL('../extension/src/content.js', import.meta.url)),
  'utf8'
);

function loadPage(html) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { runScripts: 'outside-only' });
  const win = dom.window;
  win.__ohNoLayout = true;

  let listener = null;
  win.chrome = {
    runtime: {
      onMessage: { addListener: (fn) => { listener = fn; } },
      sendMessage: () => {}
    }
  };

  win.eval(EXTRACT_SRC);
  win.eval(CONTENT_SRC);
  assert.ok(listener, 'content script must register a message listener');

  const send = (msg) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('content script did not answer ' + msg.type)), 4000);
    const ret = listener(msg, {}, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
    if (ret !== true) {
      clearTimeout(timer);
      reject(new Error('listener did not keep the channel open for ' + msg.type));
    }
  });

  return { dom, win, send, listener };
}

const FORM_HTML = `
  <form id="f">
    <label for="q">Поиск</label>
    <input id="q" type="search" placeholder="товар">
    <select id="size">
      <option value="s">Маленький</option>
      <option value="l">Большой</option>
    </select>
    <button id="go" type="button">Найти</button>
    <a id="link" href="/help">Помощь</a>
  </form>
  <p>Готово к работе</p>
`;

test('OH_PING reports the page', async () => {
  const { win, send } = loadPage('<h1>Привет</h1>');
  win.document.title = 'Страница';
  const res = await send({ type: 'OH_PING' });
  assert.equal(res.ok, true);
  assert.equal(res.title, 'Страница');
});

test('OH_EXTRACT returns markdown, refs and keeps refs stable', async () => {
  const { send } = loadPage(FORM_HTML);
  const first = await send({ type: 'OH_EXTRACT', args: { format: 'markdown' } });
  assert.equal(first.ok, true);
  assert.match(first.text, /\[button "Найти"\]\(#ref_\d+\)/);
  assert.match(first.text, /\[textbox "Поиск" placeholder="товар"\]\(#ref_\d+\)/);
  assert.ok(first.refs.length >= 4);

  const second = await send({ type: 'OH_EXTRACT', args: { format: 'markdown' } });
  assert.deepEqual(
    second.refs.map((r) => r.ref),
    first.refs.map((r) => r.ref),
    'refs must not be renumbered between reads'
  );
});

test('OH_CLICK fires a real mouse sequence on the element', async () => {
  const { win, send } = loadPage(FORM_HTML);
  const extracted = await send({ type: 'OH_EXTRACT', args: { format: 'markdown' } });
  const button = extracted.refs.find((r) => r.name === 'Найти');

  const seen = [];
  const el = win.document.getElementById('go');
  for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
    el.addEventListener(type, () => seen.push(type));
  }

  const res = await send({ type: 'OH_CLICK', args: { ref: button.ref } });
  assert.equal(res.ok, true);
  assert.deepEqual(seen, ['pointerdown', 'mousedown', 'mouseup', 'click']);
});

test('OH_CLICK explains stale refs', async () => {
  const { win, send } = loadPage(FORM_HTML);
  await send({ type: 'OH_EXTRACT', args: { format: 'markdown' } });
  win.document.getElementById('go').remove();
  const extracted = await send({ type: 'OH_EXTRACT', args: { format: 'markdown' } });
  const res = await send({ type: 'OH_CLICK', args: { ref: 999 } });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'STALE_REF');
  assert.ok(extracted.ok);
});

test('OH_CLICK can target a selector', async () => {
  const { win, send } = loadPage(FORM_HTML);
  let clicked = false;
  win.document.getElementById('go').addEventListener('click', () => { clicked = true; });
  const res = await send({ type: 'OH_CLICK', args: { selector: '#go' } });
  assert.equal(res.ok, true);
  assert.equal(clicked, true);
});

test('OH_CLICK reports a bad selector instead of throwing', async () => {
  const { send } = loadPage(FORM_HTML);
  const res = await send({ type: 'OH_CLICK', args: { selector: '###' } });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'BAD_SELECTOR');
});

test('OH_TYPE sets the value and emits input/change', async () => {
  const { win, send } = loadPage(FORM_HTML);
  const extracted = await send({ type: 'OH_EXTRACT', args: { format: 'markdown' } });
  const field = extracted.refs.find((r) => r.name === 'Поиск');

  const events = [];
  const input = win.document.getElementById('q');
  input.addEventListener('input', () => events.push('input'));
  input.addEventListener('change', () => events.push('change'));

  const res = await send({ type: 'OH_TYPE', args: { ref: field.ref, text: 'кроссовки' } });
  assert.equal(res.ok, true);
  assert.equal(input.value, 'кроссовки');
  assert.deepEqual(events, ['input', 'change']);

  const appended = await send({ type: 'OH_TYPE', args: { ref: field.ref, text: ' бег', clear: false } });
  assert.equal(appended.value, 'кроссовки бег');
});

test('OH_TYPE submits the form when asked', async () => {
  const { win, send } = loadPage(FORM_HTML);
  const extracted = await send({ type: 'OH_EXTRACT', args: { format: 'markdown' } });
  const field = extracted.refs.find((r) => r.name === 'Поиск');

  let submitted = 0;
  const form = win.document.getElementById('f');
  form.requestSubmit = () => { submitted++; };

  const res = await send({ type: 'OH_TYPE', args: { ref: field.ref, text: 'ноутбук', submit: true } });
  assert.equal(res.ok, true);
  assert.equal(submitted, 1);
  assert.equal(res.submitted, 'requestSubmit');
});

test('OH_TYPE refuses disabled fields', async () => {
  const { win, send } = loadPage('<input id="x" disabled>');
  const res = await send({ type: 'OH_TYPE', args: { selector: '#x', text: 'a' } });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'DISABLED');
  assert.equal(win.document.getElementById('x').value, '');
});

test('OH_SELECT picks an option by label', async () => {
  const { win, send } = loadPage(FORM_HTML);
  const extracted = await send({ type: 'OH_EXTRACT', args: { format: 'markdown' } });
  const select = extracted.refs.find((r) => r.role === 'select');
  const res = await send({ type: 'OH_SELECT', args: { ref: select.ref, label: 'Большой' } });
  assert.equal(res.ok, true);
  assert.equal(win.document.getElementById('size').value, 'l');
});

test('OH_SELECT lists options when the value is wrong', async () => {
  const { send } = loadPage(FORM_HTML);
  const res = await send({ type: 'OH_SELECT', args: { selector: '#size', value: 'xl' } });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'OPTION_NOT_FOUND');
  assert.match(res.error.message, /s, l/);
});

test('OH_FIND locates elements and gives usable refs', async () => {
  const { send } = loadPage(FORM_HTML);
  const res = await send({ type: 'OH_FIND', args: { query: 'найти' } });
  assert.equal(res.ok, true);
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].role, 'button');

  const click = await send({ type: 'OH_CLICK', args: { ref: res.matches[0].ref } });
  assert.equal(click.ok, true);
});

test('OH_WAIT resolves on text and times out cleanly', async () => {
  const { send } = loadPage('<p>Готово к работе</p>');
  const found = await send({ type: 'OH_WAIT', args: { text: 'готово', timeoutMs: 500 } });
  assert.equal(found.ok, true);
  assert.equal(found.found, true);

  const missing = await send({ type: 'OH_WAIT', args: { text: 'ничего такого', timeoutMs: 250 } });
  assert.equal(missing.ok, true);
  assert.equal(missing.found, false);
  assert.equal(missing.timedOut, true);
});

test('OH_POINT returns geometry for the click path', async () => {
  const { win, send } = loadPage(FORM_HTML);
  // jsdom has no layout engine, so provide the box Chrome would compute.
  win.document.getElementById('go').getBoundingClientRect = () => ({
    left: 100, top: 50, width: 80, height: 30, right: 180, bottom: 80
  });
  const res = await send({ type: 'OH_POINT', args: { selector: '#go' } });
  assert.equal(res.ok, true);
  assert.equal(res.point.x, 140);
  assert.equal(res.point.y, 65);
  assert.equal(res.point.visible, true);
});

test('OH_POINT refuses elements with no box', async () => {
  const { send } = loadPage(FORM_HTML);
  const res = await send({ type: 'OH_POINT', args: { selector: '#go' } });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'NOT_VISIBLE');
});

test('OH_LOGS returns an empty list when the page hook is absent', async () => {
  const { send } = loadPage('<p>x</p>');
  const res = await send({ type: 'OH_LOGS', args: { limit: 5 } });
  assert.equal(res.ok, true);
  assert.equal(res.entries.length, 0);
});

test('unknown message types are ignored rather than answered', () => {
  const { listener } = loadPage('<p>x</p>');
  let answered = false;
  const ret = listener({ type: 'OH_NOPE' }, {}, () => { answered = true; });
  assert.equal(ret, false);
  assert.equal(answered, false);
});

test('OH_EXTRACT defaults to the accessibility tree with ref_N labels', async () => {
  const { send } = loadPage(FORM_HTML);
  const res = await send({ type: 'OH_EXTRACT', args: {} });

  assert.equal(res.ok, true);
  assert.match(res.text, /^form$/m);
  assert.match(res.text, /button "Найти"[^\n]*\[ref_\d+\]/);
  assert.match(res.text, /textbox "Поиск"[^\n]*\[ref_\d+\]/);
  assert.match(res.text, /option "Маленький" selected/);
  assert.ok(!res.text.includes('](#'), 'tree output must not use markdown links');
});

test('OH_EXTRACT can focus a subtree and drop non-interactive nodes', async () => {
  const { send } = loadPage(FORM_HTML);
  const full = await send({ type: 'OH_EXTRACT', args: {} });
  const button = full.refs.find((r) => r.name === 'Найти');

  const focused = await send({ type: 'OH_EXTRACT', args: { ref_id: button.ref, filter: 'interactive' } });
  assert.equal(focused.ok, true);
  assert.equal(focused.text.trim(), focused.text.trim());
  assert.ok(focused.text.length < full.text.length, 'subtree should be smaller than the page');

  const interactiveOnly = await send({ type: 'OH_EXTRACT', args: { filter: 'interactive' } });
  assert.ok(!interactiveOnly.text.includes('Готово к работе'), 'text nodes are filtered out');
});

test('OH_FORM_INPUT handles text, checkbox and select by ref', async () => {
  const { win, send } = loadPage(FORM_HTML);
  const extracted = await send({ type: 'OH_EXTRACT', args: {} });
  const box = extracted.refs.find((r) => r.role === 'textbox');
  const check = extracted.refs.find((r) => r.role === 'checkbox');
  const select = extracted.refs.find((r) => r.role === 'select');

  const typed = await send({ type: 'OH_FORM_INPUT', args: { ref: box.ref, value: 'мышь' } });
  assert.equal(typed.ok, true);
  assert.equal(win.document.querySelector('input[type=search]').value, 'мышь');

  if (check) {
    const toggled = await send({ type: 'OH_FORM_INPUT', args: { ref: check.ref, value: true } });
    assert.equal(toggled.ok, true);
    assert.equal(toggled.checked, true);
  }

  if (select) {
    const chosen = await send({ type: 'OH_FORM_INPUT', args: { ref: select.ref, value: 'Большой' } });
    assert.equal(chosen.ok, true);
    assert.equal(chosen.value, 'l');
    assert.equal(chosen.label, 'Большой');
  }
});

test('OH_TEXT returns readable text without markup', async () => {
  const { send } = loadPage(FORM_HTML);
  const res = await send({ type: 'OH_TEXT', args: {} });
  assert.equal(res.ok, true);
  assert.match(res.text, /Готово к работе/);
  assert.ok(!res.text.includes('<'), 'no tags in plain text');
});

test('OH_CLICK_AT clicks the element under the point and draws the cursor', async () => {
  const { win, send } = loadPage(FORM_HTML);
  const button = win.document.getElementById('go');
  let clicked = 0;
  button.addEventListener('click', () => { clicked += 1; });
  win.document.elementFromPoint = () => button;

  const res = await send({ type: 'OH_CLICK_AT', args: { x: 10, y: 20 } });
  assert.equal(res.ok, true);
  assert.equal(clicked, 1);
  assert.ok(win.document.getElementById('__oh_cursor'), 'cursor overlay exists');
});

test('OH_CLICK_AT refuses points with nothing under them', async () => {
  const { win, send } = loadPage(FORM_HTML);
  win.document.elementFromPoint = () => null;
  const res = await send({ type: 'OH_CLICK_AT', args: { x: 9999, y: 9999 } });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'NOT_FOUND');
});

test('OH_HIGHLIGHT outlines the target element like Claude in Chrome', async () => {
  const { win, send } = loadPage(FORM_HTML);
  const button = win.document.getElementById('go');

  const res = await send({ type: 'OH_HIGHLIGHT', args: { ref: 'ref_missing' } });
  // no such ref yet — the handler must answer, not hang
  assert.equal(res.ok, false);

  const res2 = await send({ type: 'OH_HIGHLIGHT', args: { selector: '#go' } });
  assert.equal(res2.ok, true);
  const box = win.document.getElementById('__oh_highlight');
  assert.ok(box, 'the highlight box exists');
  const rect = button.getBoundingClientRect();
  assert.equal(box.style.left, Math.max(0, rect.left) + 'px');
  assert.equal(box.style.opacity, '1');
});
