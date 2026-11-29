/** The visual layer must build lazily and never throw on the happy path. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const SRC = fs.readFileSync(new URL('../extension/src/agent-cursor.js', import.meta.url), 'utf8');

test('the cursor layer builds on demand and speaks the message API', async () => {
  const dom = new JSDOM('<body><p>Страница</p></body>');
  const win = dom.window;
  const factory = new Function('globalThis', 'window', 'document', 'chrome',
    SRC + '\nreturn globalThis.OHCursor;');
  const api = factory({}, win, win.document, { runtime: { sendMessage: () => {} } });

  assert.ok(api && typeof api.moveTo === 'function' && typeof api.pill === 'function');
  await api.moveTo(100, 50, 'Клик');
  api.press();
  api.say('Ввод текста');
  api.pill('working', 'ИИ работает');
  assert.ok(win.document.getElementById('__oh_cursor_layer'), 'the layer is attached');
  api.pill('done');
  api.hide();
  api.hidePill();
});
