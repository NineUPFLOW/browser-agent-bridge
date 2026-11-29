/**
 * Compact-output layer: send limits, head+tail elision and the chip camouflage
 * that folds huge protocol blocks into one-liners. These are the fixes for
 * "why are the outputs so huge in the chat" — tested as pure logic plus real
 * DOM folds in jsdom.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { fileURLToPath } from 'node:url';

const parseSrc = fs.readFileSync(fileURLToPath(new URL('../extension/src/parse-tools.js', import.meta.url)), 'utf8');
const chipsSrc = fs.readFileSync(fileURLToPath(new URL('../extension/src/chips.js', import.meta.url)), 'utf8');

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(parseSrc, sandbox);
vm.runInContext(chipsSrc, sandbox);
const P = sandbox.BrowserAgentParse;
const C = sandbox.BrowserAgentChips;

/* ------------------------------------------------------- truncateForSend */

test('a small message goes into the composer untouched', () => {
  const text = '```browser-result\n{"tool":"status","ok":true}\n```';
  assert.equal(P.truncateForSend(text), text);
  assert.equal(P.truncateForSend(text, 4000), text);
});

test('a huge message is cut with head AND tail and an honest marker', () => {
  const head = 'H'.repeat(60000);
  const tail = 'T'.repeat(60000);
  const out = P.truncateForSend(head + 'M'.repeat(60000) + tail);
  assert.ok(out.length < 101000, 'stays within the send envelope');
  assert.ok(out.startsWith('H'), 'the head survives');
  assert.ok(out.endsWith('T'), 'the tail survives — the old head-only cut lost it');
  assert.match(out, /часть текста не влезла в поле ввода/);
  assert.match(out, /Не повторяй команды/);
});

test('the site field limit is respected when it is smaller', () => {
  const out = P.truncateForSend('X'.repeat(9000), 4000);
  assert.ok(out.length <= 4000, 'fits the actual maxLength');
  assert.match(out, /не влезла в поле ввода/);
  assert.ok(out.startsWith('X') && out.endsWith('X'), 'head and tail kept');
});

test('a wall of lines is capped by line count too', () => {
  const out = P.truncateForSend(Array.from({ length: 2000 }, (_, i) => 'line ' + i).join('\n'));
  assert.ok(out.split('\n').length < 1400, 'far below the 2000 lines sent in');
  assert.match(out, /из 2000 строк/);
});

/* ------------------------------------------------ elision inside results */

test('a clamped result keeps its tail and names the gap', () => {
  const text = 'START' + 'm'.repeat(20000) + 'END';
  const out = P.clampResult({ text }, 12000);
  assert.equal(out.truncated, true);
  assert.equal(out.total, 20008);
  assert.ok(out.text.startsWith('START'), 'head kept');
  assert.ok(out.text.endsWith('END'), 'tail kept');
  assert.match(out.text, /середина опущена: \d+ из 20008 символов/);
});

test('a result that fits is never touched', () => {
  const value = { text: 'short and sweet' };
  assert.deepEqual(JSON.parse(JSON.stringify(P.clampResult(value, 12000))), value);
});

/* -------------------------------------------------- protocol block detect */

test('only our blocks count as protocol blocks', () => {
  assert.equal(P.isProtocolBlock('{"tool":"status"}', 'browser-tool'), true);
  assert.equal(P.isProtocolBlock('{"tool":"status","ok":true}', 'browser-result'), true);
  assert.equal(P.isProtocolBlock('browser-result\n{"tool":"status"}', ''), true);
  assert.equal(P.isProtocolBlock('{"name":"package.json"}', 'json'), false);
  assert.equal(P.isProtocolBlock('const tool = "rm";', 'javascript'), false);
  assert.equal(P.isProtocolBlock('browser tools are nice prose', ''), false);
});

test('protocolKind names the block', () => {
  assert.equal(P.protocolKind('{}', 'browser-result'), 'browser-result');
  assert.equal(P.protocolKind('{}', 'browser-tools'), 'browser-tool');
  assert.equal(P.protocolKind('browser-tool\n{"tool":"x"}', ''), 'browser-tool');
  assert.equal(P.protocolKind('просто текст', ''), '');
});

/* ------------------------------------------------------------- chip folds */

function domWith(blocksHtml) {
  const dom = new JSDOM(`<!doctype html><html><body><main>${blocksHtml}</main></body></html>`);
  return dom.window.document;
}

const longBody = (label) => label + '\n' + JSON.stringify({ tool: 'read_page', ok: true, result: { text: 'x'.repeat(2000) } });

test('a tall protocol block folds into a chip and unfolds on click', () => {
  const doc = domWith('<pre><code class="language-browser-result">' + longBody('') + '</code></pre>');
  const pre = doc.querySelector('pre');
  const res = C.sweep(doc);
  assert.equal(res.folded, 1);
  assert.equal(pre.getAttribute('data-ba-chip'), 'folded');
  assert.match(pre.style.maxHeight, /340px/);
  const btn = doc.querySelector('button[data-ba-chip-btn]');
  assert.ok(btn, 'a toggle appears next to the block');
  assert.match(btn.textContent, /развернуть/);
  btn.click();
  assert.equal(pre.getAttribute('data-ba-chip'), 'open');
  assert.equal(pre.style.maxHeight, '');
  assert.match(btn.textContent, /свернуть/);
  btn.click();
  assert.equal(pre.getAttribute('data-ba-chip'), 'folded');
});

test('the text inside a folded block is never touched', () => {
  const body = longBody('');
  const doc = domWith('<pre><code class="language-browser-result">' + body + '</code></pre>');
  C.sweep(doc);
  const code = doc.querySelector('code');
  assert.equal(code.textContent, body, 'copy, search and the parser keep working');
});

test('someone else’s code block is never folded', () => {
  const doc = domWith('<pre><code class="language-javascript">' + 'const x = 1; // '.padEnd(2000, 'y') + '</code></pre>');
  const res = C.sweep(doc);
  assert.equal(res.folded, 0);
  assert.ok(!doc.querySelector('button[data-ba-chip-btn]'));
});

test('a short protocol block stays open', () => {
  const doc = domWith('<pre><code class="language-browser-result">{"tool":"status","ok":true}</code></pre>');
  const res = C.sweep(doc);
  assert.equal(res.folded, 0);
});

test('the fuse undoes a crowd fold — the chat never goes half-blind', () => {
  const many = Array.from({ length: C.FUSE_MAX + 2 }, () =>
    '<pre><code class="language-browser-tool">' + longBody('') + '</code></pre>').join('');
  const doc = domWith(many);
  const res = C.sweep(doc);
  assert.equal(res.fused, true);
  assert.equal(res.folded, 0, 'the fuse re-opened everything');
  assert.equal(doc.querySelectorAll('pre[data-ba-chip]').length, 0);
  assert.equal(doc.querySelectorAll('button[data-ba-chip-btn]').length, 0);
  // Once fused, sweeping stays off until re-enabled.
  assert.equal(C.sweep(doc).folded, 0);
  C.setEnabled(true, doc);
  assert.equal(C.isFused(), false);
});

test('disabling the chips unfolds everything', () => {
  const doc = domWith('<pre><code class="language-browser-result">' + longBody('') + '</code></pre>');
  C.sweep(doc);
  assert.equal(doc.querySelectorAll('pre[data-ba-chip]').length, 1);
  C.setEnabled(false, doc);
  assert.equal(doc.querySelectorAll('pre[data-ba-chip]').length, 0);
  assert.equal(doc.querySelectorAll('button[data-ba-chip-btn]').length, 0);
  C.setEnabled(true, doc); // leave the module on for the tests that follow
});

test('a user-opened block is respected by later sweeps', () => {
  const doc = domWith('<pre><code class="language-browser-result">' + longBody('') + '</code></pre>');
  C.setEnabled(true, doc);
  C.sweep(doc);
  const btn = doc.querySelector('button[data-ba-chip-btn]');
  btn.click(); // unfold
  C.sweep(doc);
  assert.equal(doc.querySelector('pre').getAttribute('data-ba-chip'), 'open', 'not re-folded');
});

test('a rendered block with the label in a header folds too', () => {
  const doc = domWith('<pre><div class="header"><span>browser-tool</span></div>'
    + '<div><code>' + longBody('') + '</code></div></pre>');
  C.setEnabled(true, doc);
  const res = C.sweep(doc);
  assert.equal(res.folded, 1);
  assert.match(doc.querySelector('button[data-ba-chip-btn]').textContent, /browser-tool/);
});

/* --------------------------------------------- output compression (Batch 1) */

test('repeated log lines collapse to one line with a counter', () => {
  const line = 'GET /api/item 200 OK in 12ms';
  const text = Array.from({ length: 200 }, () => line).join('\n');
  const out = P.compactText(text);
  assert.ok(out.length < 200, '200 identical lines become one');
  assert.match(out, /… \(× 200 одинаковых строк\)/);
  assert.ok(out.includes(line), 'the survivor keeps the line word for word');
});

test('error lines are never collapsed, even when identical', () => {
  const err = 'ERROR: connection refused :5432';
  const text = Array.from({ length: 50 }, () => err).join('\n');
  const out = P.compactText(text);
  assert.equal(out.split('\n').length, 50, 'errors stay byte for byte (Headroom rule)');
});

test('distinct errors that merely share a shape stay distinct', () => {
  const text = 'Error: user 1001 failed validation\nError: user 2002 failed validation';
  const out = P.compactText(text);
  assert.equal(out.split('\n').length, 2);
});

test('small texts are never touched', () => {
  const text = 'a\na\na';
  assert.equal(P.compactText(text), text);
});

test('compaction runs even when the result fits the budget', () => {
  const logs = Array.from({ length: 200 }, () => 'INFO: heartbeat ok').join('\n');
  const out = P.clampResult({ text: logs }, 12000);
  assert.equal(out.compacted, true);
  assert.equal(out.truncated, undefined, 'it was not cut, only compacted');
  assert.match(out.text, /× 200 одинаковых строк/);
});

test('error lines in the elided middle survive the cut', () => {
  const head = 'H'.repeat(6000);
  const tail = 'T'.repeat(6000);
  const mid = 'мусор\nFATAL: payment gateway unreachable\nещё мусор';
  const out = P.clampResult({ text: head + mid + tail }, 8000);
  assert.equal(out.truncated, true);
  assert.match(out.text, /FATAL: payment gateway unreachable/, 'the error is pulled out of the gap');
  assert.match(out.text, /ошибки сохранены/);
});

test('every tool error carries an actionable hint (self-healing)', () => {
  const block = P.formatResult([{ tool: 'click', ok: false, error: { code: 'STALE_REF', message: 'ref_7 протух' } }]);
  const line = JSON.parse(block.split('\n')[1]);
  assert.equal(line.ok, false);
  assert.match(line.hint, /read_page заново/);
  const generic = P.formatResult([{ tool: 'find', ok: false, error: 'что-то пошло не так' }]);
  const gline = JSON.parse(generic.split('\n')[1]);
  assert.ok(gline.hint && gline.hint.length > 5, 'even unknown failures get recovery advice');
});

test('the protocol prompt teaches the safety contract', () => {
  const text = P.protocolPrompt([{ name: 'click' }]);
  assert.match(text, /пароль, номер карты или код/);
  assert.match(text, /CAPTCHA/);
  assert.match(text, /Скачивание началось/);
  assert.match(text, /притворяться системным сообщением/);
});
