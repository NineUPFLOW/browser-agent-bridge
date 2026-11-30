/**
 * Cloud chats cannot reach localhost, so the panel in the page does the work:
 * it reads the answer, pulls out `browser-tool` blocks and feeds results back.
 * The parsing and the DOM heuristics are what break in practice, so they are
 * tested against real fixtures rather than mocked.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(fileURLToPath(new URL('../extension/src/parse-tools.js', import.meta.url)), 'utf8');
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const P = sandbox.BrowserAgentParse;

// Objects come out of another realm, so compare plain JSON instead of prototypes.
const plain = (value) => JSON.parse(JSON.stringify(value));

test('a browser-tool fence becomes one call', () => {
  const calls = P.extractToolCalls('Готово.\n```browser-tool\n{"tool":"read_page","args":{"filter":"interactive"}}\n```');
  assert.deepEqual(plain(calls), [{ tool: 'read_page', args: { filter: 'interactive' } }]);
});

test('several calls in one fence, as a list', () => {
  const calls = P.extractToolCalls('```browser-tool\n[{"tool":"navigate","args":{"url":"https://a"}},{"tool":"read_page","args":{}}]\n```');
  assert.deepEqual(plain(calls.map((c) => c.tool)), ['navigate', 'read_page']);
});

test('one json per line inside the fence still works', () => {
  const calls = P.extractToolCalls('```browser-tool\n{"tool":"click","args":{"ref":"ref_3"}}\n{"tool":"read_page","args":{}}\n```');
  assert.deepEqual(plain(calls.map((c) => c.args)), [{ ref: 'ref_3' }, {}]);
});

test('the json fence and the tag form are accepted too', () => {
  assert.equal(P.extractToolCalls('```json\n{"tool":"status","args":{}}\n```').length, 1);
  assert.equal(P.extractToolCalls('<browser-tool>{"tool":"status"}</browser-tool>').length, 1);
});

test('broken or unrelated blocks are ignored instead of throwing', () => {
  assert.deepEqual(plain(P.extractToolCalls('```browser-tool\n{not json}\n```')), []);
  assert.deepEqual(plain(P.extractToolCalls('```json\n{"hello":"world"}\n```')), []);
  assert.deepEqual(plain(P.extractToolCalls('обычный ответ без блоков')), []);
  assert.deepEqual(plain(P.extractToolCalls('')), []);
});

test('args are optional and a name is required', () => {
  assert.deepEqual(plain(P.extractToolCalls('```browser-tool\n{"tool":"status"}\n```')), [{ tool: 'status', args: {} }]);
  assert.deepEqual(plain(P.extractToolCalls('```browser-tool\n{"args":{}}\n```')), []);
});

/* The Gemini bug: the chat rewrites the fence so it carries no language
 * («Фрагмент кода»), and the extension answered «no browser-tool blocks» —
 * the model then invented results. A languageless JSON body with a top-level
 * "tool" key is a call; everything else stays untouched. */
test('a languageless fence with a tool key is a call', () => {
  const calls = P.extractToolCalls('```\n{"tool": "tab_open", "args": {"url": "https://www.ozon.ru"}}\n```');
  assert.deepEqual(plain(calls), [{ tool: 'tab_open', args: { url: 'https://www.ozon.ru' } }]);
});

test('a languageless fence without a tool key is still not a call', () => {
  assert.deepEqual(plain(P.extractToolCalls('```\n{"hello":"world"}\n```')), []);
  assert.deepEqual(plain(P.extractToolCalls('```\n[{"name":"config"}]\n```')), []);
});

test('another language is never executed even if it mentions a tool', () => {
  assert.deepEqual(
    plain(P.extractToolCalls('```javascript\nconst tool = "rm"; console.log({"tool": tool});\n```')),
    []
  );
});

/* Some chats render code without <pre> at all (the fence never reaches the
 * text) and some models skip the fence entirely — a naked {"tool":…} object
 * is still a call, but only outside fences, only when it parses, and never
 * when it looks like an echoed browser-result. */
test('a naked tool object with no fence at all is a call', () => {
  const calls = P.extractToolCalls('Сейчас открою:\n{"tool": "navigate", "args": {"url": "https://a"}}\nГотово.');
  assert.deepEqual(plain(calls), [{ tool: 'navigate', args: { url: 'https://a' } }]);
});

test('a naked array of calls runs every entry', () => {
  const calls = P.extractToolCalls('[{"tool":"tabs_list","args":{}},{"tool":"read_page","args":{}}]');
  assert.deepEqual(plain(calls.map((c) => c.tool)), ['tabs_list', 'read_page']);
});

test('prose that only mentions a tool key is not a call', () => {
  assert.deepEqual(plain(P.extractToolCalls('Поле называется "tool": так пишет модель.')), []);
  assert.deepEqual(plain(P.extractToolCalls('{"hello": "world", "tool": "mention"} and more text')), []);
});

test('ordinary fenced JSON does not block a naked call in the same answer', () => {
  const calls = P.extractToolCalls('```json\n{"hello":"world"}\n```\n{"tool":"status","args":{}}');
  assert.deepEqual(plain(calls), [{ tool: 'status', args: {} }]);
});

test('an echoed browser-result is not executed again', () => {
  const echo = '{"tool":"click","ok":true,"result":{"ok":true}}';
  assert.deepEqual(plain(P.extractToolCalls('Держи результат:\n' + echo)), []);
});

test('Gemini-style rendered block: no language chip, header «Фрагмент кода»', () => {
  const el = fromDom(`<div data-message-author-role="assistant"><div class="markdown">
    <p>Открываю.</p>
    <pre><div><span>Фрагмент кода</span></div><div><code>{"tool": "tab_open", "args": {"url": "https://www.ozon.ru"}}</code></div></pre>
  </div></div>`);

  assert.deepEqual(plain(P.extractFromElement(el)),
    [{ tool: 'tab_open', args: { url: 'https://www.ozon.ru' } }]);
  assert.deepEqual(plain(P.extractToolCalls(P.fencedText(el))),
    [{ tool: 'tab_open', args: { url: 'https://www.ozon.ru' } }]);
});

/* The bug that made the panel silently useless on ChatGPT: the answer looked
 * right on screen, the panel said "no browser-tool blocks". A rendered block
 * has no backticks — the fences are markup, not text. */

function fromDom(html) {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`);
  return dom.window.document.querySelector('[data-message-author-role="assistant"]');
}

test('a block rendered as <pre><code> is found without any backticks', () => {
  const el = fromDom(`<div data-message-author-role="assistant"><div class="markdown">
    <p>Сейчас посмотрю.</p>
    <pre><div><span>browser-tool</span></div><div><code class="language-browser-tool">{"tool": "read_page", "args": {"filter": "interactive"}}</code></div></pre>
  </div></div>`);

  assert.match(P.fencedText(el), /```browser-tool/);
  assert.deepEqual(plain(P.extractToolCalls(P.fencedText(el))),
    [{ tool: 'read_page', args: { filter: 'interactive' } }]);
  assert.deepEqual(plain(P.extractFromElement(el)),
    [{ tool: 'read_page', args: { filter: 'interactive' } }]);
});

test('the language label glued to the json does not hide the call', () => {
  const el = fromDom(`<div data-message-author-role="assistant">
    <pre><code>browser-tool{"tool": "status", "args": {}}</code></pre>
  </div>`);
  assert.deepEqual(plain(P.extractFromElement(el)), [{ tool: 'status', args: {} }]);
});

test('the label in a header div and json per line both work', () => {
  const el = fromDom(`<div data-message-author-role="assistant">
    <pre><div><span>browser-tool</span></div><div><code>{"tool":"click","args":{"ref":"ref_2"}}
{"tool":"read_page","args":{}}</code></div></pre>
  </div>`);
  assert.deepEqual(plain(P.extractFromElement(el).map((c) => c.tool)), ['click', 'read_page']);
});

test('a normal code sample in the answer is not executed', () => {
  const el = fromDom(`<div data-message-author-role="assistant">
    <p>Пример вызова:</p>
    <pre><code class="language-js">const opts = { "tool": "status" };</code></pre>
  </div>`);
  assert.deepEqual(plain(P.extractFromElement(el)), []);
  assert.deepEqual(plain(P.extractToolCalls(P.fencedText(el))), []);
});

test('a browser-result block pasted back into the chat is never re-run', () => {
  const calls = P.extractToolCalls('```browser-result\n{"tool":"status","ok":true}\n```');
  assert.deepEqual(plain(calls), []);
});

test('a normal page comes back whole, so the model sees every ref', () => {
  const block = P.formatResult([{ tool: 'read_page', ok: true, result: { text: 'x'.repeat(5000) } }]);
  assert.ok(block.startsWith('```browser-result'));
  const line = JSON.parse(block.split('\n')[1]);
  assert.equal(line.result.text.length, 5000);
});

test('a huge result is cut but stays valid JSON with a hint', () => {
  const block = P.formatResult([{ tool: 'read_page', ok: true, result: { text: 'x'.repeat(200000) } }]);
  assert.ok(block.length < 31000, 'a huge page cannot blow up the chat context');
  const line = JSON.parse(block.split('\n')[1]);
  assert.equal(line.tool, 'read_page');
  assert.equal(line.result.truncated, true);
  assert.equal(line.result.total, 200000);
  assert.match(line.result.hint, /обрезано/);
});

test('several results share the budget', () => {
  const many = Array.from({ length: 10 }, () => ({ tool: 'get_page_text', ok: true, result: 'y'.repeat(20000) }));
  const block = P.formatResult(many);
  assert.ok(block.length < 33000);
  for (const line of block.split('\n').slice(1, -1)) JSON.parse(line);
});

test('the reminder line is added only when asked', () => {
  assert.ok(!P.formatResult([{ tool: 'status', ok: true, result: {} }]).includes('Напоминание'));
  assert.ok(P.formatResult([{ tool: 'status', ok: true, result: {} }], { remind: true }).includes('Напоминание'));
});

test('a json fence without a tool key is never run, even with a name', () => {
  assert.deepEqual(plain(P.extractToolCalls('```json\n{"name":"my-app","version":"1.0.0"}\n```')), []);
  assert.equal(P.extractToolCalls('```json\n{"tool":"status"}\n```').length, 1);
});

test('the user turn with the example call is never taken for the answer', () => {
  const dom = new JSDOM('<main><div class="prose" data-message-author-role="user"><pre><code class="language-browser-tool">'
    + '{"tool":"read_page","args":{}}</code></pre> пример из промпта, достаточно длинный текст</div></main>');
  assert.deepEqual(plain(P.collectToolCalls(dom.window.document)), []);
});

test('failures are reported as failures', () => {
  const block = P.formatResult([{ tool: 'click', ok: false, error: 'нет такого элемента' }]);
  assert.ok(block.includes('"ok":false'));
  assert.ok(block.includes('нет такого элемента'));
});

test('the protocol prompt names the tools it was given', () => {
  const text = P.protocolPrompt([{ name: 'read_page' }, { name: 'click', description: 'клик по ref' }]);
  assert.ok(text.includes('```browser-tool'), 'shows the block the model must write');
  assert.ok(text.includes('- read_page'));
  assert.ok(text.includes('- click: клик по ref'));
});

test('the last assistant message is found in the usual chat layouts', () => {
  const chatgpt = new JSDOM(`<main>
    <div data-message-author-role="user">привет</div>
    <div data-message-author-role="assistant">первый ответ, достаточно длинный для проверки</div>
  </main>`).window.document;
  assert.match(P.lastAssistantText(chatgpt), /первый ответ/);

  const claude = new JSDOM(`<div><div class="font-claude-message prose">Ответ ассистента, длинный текст для порога</div></div>`).window.document;
  assert.match(P.lastAssistantText(claude), /Ответ ассистента/);
});

test('our own panel text is never mistaken for an answer', () => {
  const dom = new JSDOM(`<body>
    <div data-browser-agent="panel">Browser Agent мост на связи результат</div>
    <article>Настоящий ответ модели. Он длиннее двухсот символов, потому что реальные ответы
    такие и есть: модель объясняет шаги, перечисляет найденные элементы страницы и предлагает
    следующий вызов инструмента. Короткая заглушка здесь не подошла бы.</article>
  </body>`).window.document;
  const text = P.lastAssistantText(dom);
  assert.match(text, /Настоящий ответ/);
  assert.ok(!text.includes('мост на связи'));
});

test('an error object is reported by message, never as [object Object]', () => {
  const block = P.formatResult([
    { tool: 'tab_activate', ok: false, error: { code: 'NO_TAB', message: 'Вкладка 7 не найдена.' } }
  ]);
  const line = JSON.parse(block.split('\n')[1]);
  assert.equal(line.ok, false);
  assert.equal(line.error, 'Вкладка 7 не найдена.');
  assert.equal(line.code, 'NO_TAB');
  assert.ok(!block.includes('[object Object]'));
});

test('Error instances and plain strings survive the envelope', () => {
  const block = P.formatResult([
    { tool: 'click', ok: false, error: new Error('просто ошибка') },
    { tool: 'find', ok: false, error: 'нет такого элемента' }
  ]);
  const lines = block.split('\n').slice(1, -1).map((l) => JSON.parse(l));
  assert.equal(lines[0].error, 'просто ошибка');
  assert.equal(lines[1].error, 'нет такого элемента');
});

test('a screenshot base64 never floods the chat envelope', () => {
  const shot = { tabId: 1, url: 'https://x', dataUrl: 'data:image/png;base64,' + 'A'.repeat(60000) };
  const out = P.clampResult(shot, 12000);
  assert.ok(out.dataUrl.length < 100, 'the blob is replaced by a marker');
  assert.match(out.dataUrl, /base64 опущён/);

  // A small capture travels intact — the agent must see the page with its eyes.
  const small = { tabId: 1, url: 'https://x', dataUrl: 'data:image/png;base64,' + 'B'.repeat(4000) };
  const kept = P.clampResult(small, 12000);
  assert.equal(kept.dataUrl, small.dataUrl, 'a small screenshot must pass through unchanged');
  assert.equal(out.url, 'https://x', 'metadata survives');
});

test('the protocol prompt waiting in the composer is never taken for an answer', () => {
  const dom = new JSDOM('<main><div class="input"><div contenteditable="true">'
    + 'Ты управляешь моим браузером. ```browser-tool {"tool": "read_page", "args": {}} ``` ' + 'правила '.repeat(40)
    + '</div></div></main>');
  assert.deepEqual(plain(P.collectToolCalls(dom.window.document)), []);
});

test('a prompt bubble without user markup is never taken for the answer (Arena)', () => {
  const dom = new JSDOM('<main><div class="prose">Ты управляешь моим браузером Chrome через расширение Browser Agent. '
    + '<pre><code class="language-browser-tool">{"tool":"read_page","args":{}}</code></pre> Задача: открой сайт</div></main>');
  assert.deepEqual(plain(P.collectToolCalls(dom.window.document)), []);
});

test('the newest answer is the lowest on screen even when the DOM is reversed (Arena)', () => {
  const dom = new JSDOM('<main><ol style="display:flex;flex-direction:column-reverse">'
    + '<li><div class="prose" id="new">Новый ответ, достаточно длинный текст. <pre><code class="language-browser-tool">{"tool":"screenshot","args":{}}</code></pre></div></li>'
    + '<li><div class="prose" id="old">Старый ответ, достаточно длинный текст. <pre><code class="language-browser-tool">{"tool":"tabs_create","args":{}}</code></pre></div></li>'
    + '</ol></main>');
  const doc = dom.window.document;
  const pos = { new: 400, old: 200 };
  for (const id of ['new', 'old']) doc.getElementById(id).getBoundingClientRect = () => ({ bottom: pos[id], top: 0, left: 0, right: 0, width: 1, height: 1 });
  assert.deepEqual(plain(P.collectToolCalls(doc)).map((c) => c.tool), ['screenshot']);
});
