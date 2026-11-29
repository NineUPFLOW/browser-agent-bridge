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
  assert.match(res.text, /\[link "Главная" → \/home]\(#ref_1\)/);
  assert.equal(res.refs.length, 1);
  assert.deepEqual(
    { ref: res.refs[0].ref, role: res.refs[0].role, name: res.refs[0].name },
    { ref: 'ref_1', role: 'link', name: 'Главная' }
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
  assert.match(res.text, /\[textbox "Email" placeholder="you@example\.com"]\(#ref_\d+\)/);
  assert.match(res.text, /\[checkbox "Согласен с правилами" checked]\(#ref_\d+\)/);
  assert.match(res.text, /\[select value="США" options: Россия \| США]\(#ref_\d+\)/);
  assert.match(res.text, /\[button "Отправить"]\(#ref_\d+\)/);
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
  assert.match(res.text, /\[button "Недоступная" disabled]\(#ref_\d+\)/);
  assert.match(res.text, /\[link "Видимая" → \/visible]\(#ref_\d+\)/);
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
  assert.ok(res.text.includes('(#ref_?)'), 'elements beyond the cap get no usable ref');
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
  assert.equal(buttons[0].ref, 'ref_1');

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
  assert.match(res.text, /Смотрите \[link "документацию" → \/docs\]\(#ref_1\) для деталей\./);
});

function renderTree(html, opts = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
  const win = dom.window;
  win.__ohNoLayout = true;
  let seq = 0;
  const res = OH.extractTree(win.document, win, {
    assignRef: () => ++seq,
    filter: opts.filter,
    depth: opts.depth,
    maxChars: opts.maxChars ?? 20000,
    root: opts.root === 'first-interactive'
      ? dom.window.document.querySelector('[data-root]')
      : null
  });
  return { dom, win, res };
}

const SHOP = `
  <main>
    <h1>Корзина</h1>
    <ul>
      <li>Кроссовки — 7990 ₽</li>
      <li>Носки — 490 ₽</li>
    </ul>
    <form>
      <label for="promo">Промокод</label>
      <input id="promo" placeholder="Введите код">
      <select id="ship">
        <option value="pickup">Самовывоз</option>
        <option value="courier" selected>Курьер</option>
      </select>
      <button>Оформить</button>
    </form>
    <img src="/logo.png" alt="Логотип">
  </main>`;

test('extractTree renders roles, names and ref_N handles', () => {
  const { res } = renderTree(SHOP);

  assert.match(res.text, /^main$/m);
  assert.match(res.text, /^ {2}heading "Корзина"$/m);
  assert.match(res.text, /^ {4}listitem "Кроссовки — 7990 ₽"$/m);
  assert.ok(!res.text.includes('list "Кроссовки'), 'containers do not repeat their children text');
  assert.match(res.text, /button "Оформить" \[ref_\d+\]/);
  assert.match(res.text, /textbox "Промокод" placeholder="Введите код" \[ref_\d+\]/);
  assert.match(res.text, /select value="Курьер" options: Самовывоз \| Курьер \[ref_\d+\]/);
  assert.match(res.text, /^ {6}option "Курьер" selected$/m);
  assert.match(res.text, /image "Логотип" src=\/logo\.png/);
  assert.equal(res.refCount, 3);
  assert.deepEqual(res.refs.map((r) => r.role), ['textbox', 'select', 'button']);
});

test('extractTree interactive filter keeps structure but drops prose', () => {
  const { res } = renderTree(SHOP, { filter: 'interactive' });

  assert.ok(!res.text.includes('Корзина'), 'headings are not interactive');
  assert.ok(!res.text.includes('Кроссовки'), 'list items are not interactive');
  assert.match(res.text, /button "Оформить"/);
  assert.equal(res.refCount, 3);
});

test('extractTree honours depth and reports truncation', () => {
  const shallow = renderTree(SHOP, { depth: 1 });
  assert.ok(!shallow.res.text.includes('Оформить'), 'depth 1 stops above the form controls');
  assert.match(shallow.res.text, /heading "Корзина"/, 'first-level nodes survive');

  const wide = renderTree(Array.from({ length: 60 }, (_, i) => `<p>Абзац ${i}</p>`).join(''), { maxChars: 200 });
  assert.ok(wide.res.text.length < 400);
  assert.match(wide.res.text, /обрезано/);
});

test('extractTree can start from a subtree', () => {
  const { win, res: full } = renderTree(`<div data-root><button>Внутри</button></div><button>Снаружи</button>`);
  const inner = OH.extractTree(win.document, win, {
    assignRef: (() => { let n = 100; return () => ++n; })(),
    root: win.document.querySelector('[data-root]')
  });

  assert.match(inner.text, /Внутри/);
  assert.ok(!inner.text.includes('Снаружи'));
  assert.ok(full.text.includes('Снаружи'));
});

test('filter:"текст" greps the tree: matches plus their ancestors', () => {
  const { win } = render(`
    <section><h2>История</h2><p>Длинный исторический текст про город.</p></section>
    <section><h2>Население</h2><p>Население — 557 211 чел.</p></section>
  `);
  const res = OH.extractTree(win.document, win, {
    assignRef: (() => { let n = 0; return () => ++n; })(),
    filter: 'Население'
  });
  assert.match(res.text, /Население/);
  assert.match(res.text, /557 211/, 'the line below a match is context-critical only when it matches too');
  assert.ok(!res.text.includes('исторический'), 'unrelated branches are pruned');
});

test('find snippets carry the row context around a label', () => {
  const { win } = render(`<table><tr><th>Численность, чел.</th><td>557 211</td></tr></table>`);
  const matches = OH.findMatches(win.document, win, 'Численность', { assignRef: (() => { let n = 0; return () => ++n; })() });
  assert.ok(matches.length >= 1);
  assert.match(matches[0].snippet, /557 211/, 'the value next to the label is visible');
});

test('sectionNodes expands a heading to its whole section', () => {
  const { win } = render(`
    <h2>Население</h2><p>Абзац один.</p><h3>Динамика</h3><p>Абзац два.</p>
    <h2>Экономика</h2><p>Абзац три.</p>
  `);
  const doc = win.document;
  const nodes = OH.sectionNodes(doc.querySelector('h2'));
  const text = nodes.map((n) => n.textContent).join('|');
  assert.match(text, /Абзац один/);
  assert.match(text, /Динамика/);
  assert.match(text, /Абзац два/);
  assert.ok(!text.includes('Абзац три'), 'the next heading closes the section');
  assert.equal(OH.sectionNodes(doc.querySelector('p'))[0], doc.querySelector('p'), 'non-headings read as one subtree');
});
