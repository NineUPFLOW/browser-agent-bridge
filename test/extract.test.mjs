import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const SRC = fs.readFileSync(new URL('../extension/src/extract.js', import.meta.url), 'utf8');

function loadExtract() {
  // The module only writes to the `root` it is given, so a fake root keeps the
  // test process clean.
  const factory = new Function('globalThis', SRC + '\nreturn globalThis.OHExtract;');
  return factory({});
}

const OH = loadExtract();

function render(html, opts = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
  const win = dom.window;
  win.__ohNoLayout = true; // jsdom has no layout: skip rect-based visibility
  let seq = 0;
  const res = OH.extract(win.document, win, {
    assignRef: () => ++seq,
    maxChars: opts.maxChars ?? 20000,
    maxRefs: opts.maxRefs ?? 1500
  });
  return { dom, win, res };
}

test('renders links with role, name, href and a ref', () => {
  const { res } = render('<nav><a href="/home">Главная</a></nav>');
  assert.match(res.text, /\[link "Главная" → \/home\]\(#1\)/);
  assert.equal(res.refs.length, 1);
  assert.deepEqual(
    { ref: res.refs[0].ref, role: res.refs[0].role, name: res.refs[0].name },
    { ref: 1, role: 'link', name: 'Главная' }
  );
});

test('renders headings, paragraphs and lists as markdown', () => {
  const { res } = render(`
    <h1>Заголовок</h1>
    <p>Простой текст.</p>
    <ul><li>Первый</li><li>Второй<ul><li>Вложенный</li></ul></li></ul>
  `);
  assert.match(res.text, /^# Заголовок$/m);
  assert.match(res.text, /^Простой текст\.$/m);
  assert.match(res.text, /^- Первый$/m);
  assert.match(res.text, /^ {2}- Вложенный$/m);
});

test('form controls expose role, label, value and state', () => {
  const { res } = render(`
    <form>
      <label for="email">Email</label>
      <input id="email" type="email" placeholder="you@example.com">
      <input id="agree" type="checkbox" checked>
      <label for="agree">Согласен с правилами</label>
      <select id="country">
        <option value="ru">Россия</option>
        <option value="us" selected>США</option>
      </select>
      <button type="submit">Отправить</button>
    </form>
  `);
  assert.match(res.text, /\[textbox "Email" placeholder="you@example\.com"\]\(#\d+\)/);
  assert.match(res.text, /\[checkbox "Согласен с правилами" checked\]\(#\d+\)/);
  assert.match(res.text, /\[select "Россия" value="США" options: Россия \| США\]\(#\d+\)/);
  assert.match(res.text, /\[button "Отправить"\]\(#\d+\)/);
});

test('skips hidden, aria-hidden and disabled content', () => {
  const { res } = render(`
    <div style="display:none"><a href="/x">Скрытая ссылка</a></div>
    <div aria-hidden="true"><button>Скрытая кнопка</button></div>
    <p hidden>Скрытый абзац</p>
    <button disabled>Недоступная</button>
    <a href="/visible">Видимая</a>
  `);
  assert.ok(!res.text.includes('Скрытая ссылка'));
  assert.ok(!res.text.includes('Скрытая кнопка'));
  assert.ok(!res.text.includes('Скрытый абзац'));
  assert.match(res.text, /\[button "Недоступная" disabled\]\(#\d+\)/);
  assert.match(res.text, /\[link "Видимая" → \/visible\]\(#\d+\)/);
});

test('tables and code blocks keep their shape', () => {
  const { res } = render(`
    <table>
      <tr><th>Имя</th><th>Роль</th></tr>
      <tr><td>Аня</td><td>Админ</td></tr>
    </table>
    <pre>const a = 1;
console.log(a);</pre>
  `);
  assert.match(res.text, /\| Имя \| Роль \|/);
  assert.match(res.text, /\| Аня \| Админ \|/);
  assert.match(res.text, /```\nconst a = 1;\nconsole\.log\(a\);\n```/);
});

test('images are rendered as markdown, tracking pixels are dropped', () => {
  const { res } = render(`
    <img src="/logo.png" alt="Логотип">
    <img src="/pixel.gif" width="1" height="1">
  `);
  assert.match(res.text, /!\[Логотип\]\(\/logo\.png\)/);
  assert.ok(!res.text.includes('pixel.gif'));
});

test('truncates long pages and says so', () => {
  const paragraph = '<p>' + 'очень длинный текст '.repeat(400) + '</p>';
  const { res } = render(paragraph, { maxChars: 500 });
  assert.ok(res.text.length < 900, 'output should respect the limit');
  assert.match(res.text, /обрезано/);
});

test('respects maxRefs', () => {
  const links = Array.from({ length: 20 }, (_, i) => `<a href="/p${i}">Ссылка ${i}</a>`).join(' ');
  const { res } = render(links, { maxRefs: 5 });
  assert.equal(res.refs.length, 5);
  assert.ok(res.text.includes('(#?)'), 'elements beyond the cap get no usable ref');
});

test('refs stay stable across re-reads when the caller caches them', () => {
  const dom = new JSDOM('<!doctype html><html><body><a href="/a">Первая</a><button>Вторая</button></body></html>');
  const win = dom.window;
  win.__ohNoLayout = true;
  const cache = new WeakMap();
  let seq = 0;
  const assignRef = (el) => {
    if (cache.has(el)) return cache.get(el);
    const n = ++seq;
    cache.set(el, n);
    return n;
  };
  const first = OH.extract(win.document, win, { assignRef });
  const second = OH.extract(win.document, win, { assignRef });
  assert.deepEqual(second.refs.map((r) => r.ref), first.refs.map((r) => r.ref));
  assert.equal(seq, 2, 'no new refs allocated on the second pass');
});

test('findMatches locates elements by text and role', () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <button>Войти</button>
    <a href="/logout">Выйти</a>
    <h2>Вход в систему</h2>
  </body></html>`);
  const win = dom.window;
  win.__ohNoLayout = true;
  let seq = 0;
  const assignRef = () => ++seq;

  const buttons = OH.findMatches(win.document, win, 'войти', { assignRef, role: 'button' });
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].name, 'Войти');
  assert.equal(buttons[0].role, 'button');
  assert.equal(buttons[0].ref, 1);

  const headings = OH.findMatches(win.document, win, 'вход в систему', { assignRef, role: 'heading' });
  assert.equal(headings.length, 1);
  assert.equal(headings[0].role, 'heading');
});

test('accessible names prefer aria-label over text', () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <button aria-label="Закрыть окно">×</button>
  </body></html>`);
  const el = dom.window.document.querySelector('button');
  assert.equal(OH.accessibleName(el, dom.window), 'Закрыть окно');
});

test('non-interactive text keeps inline links readable', () => {
  const { res } = render('<p>Смотрите <a href="/docs">документацию</a> для деталей.</p>');
  assert.match(res.text, /Смотрите \[link "документацию" → \/docs\]\(#1\) для деталей\./);
});
