/**
 * Content script: executes page-level actions requested by the service worker.
 * Runs in the isolated world, keeps the ref -> element table in memory (no DOM
 * attributes, so pages cannot see or break it).
 */
(function () {
  'use strict';

  if (globalThis.__ohContentReady) return;
  globalThis.__ohContentReady = true;

  var OH = globalThis.OHExtract;
  if (!OH) return;

  var refs = new Map();      // ref -> WeakRef<Element>
  var elToRef = new WeakMap(); // Element -> ref
  var refSeq = 0;

  function assignRef(el) {
    var existing = elToRef.get(el);
    if (existing != null) {
      var w = refs.get(existing);
      if (w && w.deref() === el) return existing;
    }
    if (refs.size > 5000) pruneRefs();
    var n = ++refSeq;
    refs.set(n, new WeakRef(el));
    elToRef.set(el, n);
    return n;
  }

  function pruneRefs() {
    for (var entry of refs) {
      if (!entry[1].deref()) refs.delete(entry[0]);
    }
  }

  function fail(code, message) {
    return { ok: false, error: { code: code, message: message } };
  }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function resolveTarget(args) {
    var refNo = args ? OH.parseRef(args.ref) : null;
    if (refNo != null) {
      var n = refNo;
      var w = refs.get(n);
      var el = w && w.deref();
      if (!el) return { error: fail('STALE_REF', 'Ссылка #' + args.ref + ' устарела (элемент исчез или страница перезагрузилась). Сделайте read_page заново.') };
      if (!el.isConnected) return { error: fail('STALE_REF', 'Элемент #' + args.ref + ' больше не на странице. Сделайте read_page заново.') };
      return { el: el };
    }
    if (args && args.selector) {
      var found = null;
      try {
        found = document.querySelector(args.selector);
      } catch (e) {
        return { error: fail('BAD_SELECTOR', 'Некорректный CSS-селектор: ' + args.selector) };
      }
      if (!found) return { error: fail('NOT_FOUND', 'По селектору ничего не найдено: ' + args.selector) };
      return { el: found };
    }
    return { error: fail('NO_TARGET', 'Укажите ref (из read_page) или selector.') };
  }

  function ensureInView(el) {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    } catch (e) {
      try { el.scrollIntoView(); } catch (e2) { /* ignore */ }
    }
  }

  function simulateClick(el, button) {
    var opts = { bubbles: true, cancelable: true, view: window, button: button === 'right' ? 2 : 0 };
    var types = button === 'right' ? ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'contextmenu']
      : ['pointerdown', 'mousedown', 'pointerup', 'mouseup'];
    for (var i = 0; i < types.length; i++) {
      var t = types[i];
      var Ev = (t.indexOf('pointer') === 0 && typeof PointerEvent === 'function') ? PointerEvent : MouseEvent;
      try { el.dispatchEvent(new Ev(t, opts)); } catch (e) { /* ignore */ }
    }
    if (button === 'right') return;
    if (typeof el.click === 'function') el.click();
    else el.dispatchEvent(new MouseEvent('click', opts));
  }

  function setNativeValue(el, value) {
    var proto = Object.getPrototypeOf(el);
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }

  function fireInput(el) {
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function pressEnter(el) {
    var form = el.form || (el.closest ? el.closest('form') : null);
    if (form && typeof form.requestSubmit === 'function') {
      try { form.requestSubmit(); return 'requestSubmit'; } catch (e) { /* fall through */ }
    }
    var keyOpts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
    el.dispatchEvent(new KeyboardEvent('keypress', keyOpts));
    el.dispatchEvent(new KeyboardEvent('keyup', keyOpts));
    if (form && typeof form.submit === 'function') {
      try { form.submit(); return 'form.submit'; } catch (e) { /* ignore */ }
    }
    return 'keydown';
  }

  function showBadge(text) {
    // The status pill (agent-cursor.js) replaces the old corner badge when the
    // visual layer is present; the badge DOM below stays as the fallback.
    if (globalThis.OHCursor) {
      try { globalThis.OHCursor.pill('working', text || 'ИИ управляет вкладкой'); return; } catch (e) { /* fall through */ }
    }
    var host = document.getElementById('__oh_badge_host');
    if (!host) {
      host = document.createElement('div');
      host.id = '__oh_badge_host';
      host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;bottom:16px;right:16px;';
      var box = document.createElement('div');
      box.id = '__oh_badge';
      box.style.cssText = 'all:initial;display:flex;align-items:center;gap:8px;font:500 12px/1.2 -apple-system,Segoe UI,Roboto,sans-serif;' +
        'background:rgba(15,23,42,.92);color:#e2e8f0;border:1px solid rgba(56,189,248,.55);border-radius:999px;' +
        'padding:7px 8px 7px 12px;box-shadow:0 6px 24px rgba(0,0,0,.35);backdrop-filter:blur(8px);';
      var label = document.createElement('span');
      label.id = '__oh_badge_label';
      label.style.cssText = 'all:initial;color:#e2e8f0;font:500 12px/1.2 -apple-system,Segoe UI,Roboto,sans-serif;';
      var stop = document.createElement('button');
      stop.id = '__oh_badge_stop';
      stop.textContent = 'Стоп';
      stop.style.cssText = 'all:initial;cursor:pointer;font:600 11px/1 -apple-system,Segoe UI,Roboto,sans-serif;color:#0b1220;' +
        'background:#38bdf8;border-radius:999px;padding:6px 10px;';
      stop.addEventListener('click', function () {
        try { chrome.runtime.sendMessage({ type: 'OH_STOP' }); } catch (e) { /* ignore */ }
      });
      box.appendChild(label);
      box.appendChild(stop);
      host.appendChild(box);
      (document.body || document.documentElement).appendChild(host);
    }
    var lbl = host.querySelector('#__oh_badge_label');
    if (lbl) lbl.textContent = text || 'ИИ управляет вкладкой';
    host.style.display = 'block';
  }

  function hideBadge() {
    if (globalThis.OHCursor) {
      try { globalThis.OHCursor.hidePill(); } catch (e) { /* ignore */ }
    }
    var host = document.getElementById('__oh_badge_host');
    if (host) host.style.display = 'none';
  }

  function requestLogs() {
    return new Promise(function (resolve) {
      var id = 'req-' + Math.random().toString(36).slice(2);
      var done = false;
      function onMsg(ev) {
        var d = ev.data;
        if (ev.source !== window || !d || d.__oh !== 'logs-response' || d.requestId !== id) return;
        done = true;
        window.removeEventListener('message', onMsg);
        resolve(Array.isArray(d.entries) ? d.entries : []);
      }
      window.addEventListener('message', onMsg);
      try { window.postMessage({ __oh: 'logs-request', requestId: id }, '*'); } catch (e) { /* ignore */ }
      setTimeout(function () {
        if (done) return;
        window.removeEventListener('message', onMsg);
        resolve([]);
      }, 400);
    });
  }

  async function waitFor(args) {
    var timeout = args.timeoutMs == null ? 10000 : Number(args.timeoutMs);
    var deadline = Date.now() + timeout;
    var text = args.text ? String(args.text).toLowerCase() : null;
    var selector = args.selector || null;
    var gone = !!args.gone;
    var started = Date.now();

    while (true) {
      var present = false;
      if (selector) {
        try { present = !!document.querySelector(selector); } catch (e) { present = false; }
      } else if (text) {
        var body = document.body ? (document.body.innerText || document.body.textContent || '') : '';
        present = body.toLowerCase().indexOf(text) !== -1;
      }
      if (gone ? !present : present) {
        return { ok: true, found: true, waitedMs: Date.now() - started };
      }
      if (Date.now() >= deadline) {
        return { ok: true, found: false, timedOut: true, waitedMs: Date.now() - started };
      }
      await sleep(200);
    }
  }

  function showCursor(x, y) {
    var host = document.getElementById('__oh_cursor');
    if (!host) {
      host = document.createElement('div');
      host.id = '__oh_cursor';
      host.style.cssText = 'all:initial;position:fixed;left:0;top:0;z-index:2147483646;' +
        'pointer-events:none;display:block;will-change:transform;';
      var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('width', '22');
      svg.setAttribute('height', '22');
      var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M4 2 L4 20 L9 15.2 L12.2 22 L15.4 20.6 L12.2 14.2 L18.6 13.6 Z');
      path.setAttribute('fill', 'rgba(56,189,248,0.95)');
      path.setAttribute('stroke', '#0b1220');
      path.setAttribute('stroke-width', '1.5');
      svg.appendChild(path);
      host.appendChild(svg);
      (document.body || document.documentElement).appendChild(host);
    }
    host.style.transform = 'translate(' + (x - 3) + 'px,' + (y - 2) + 'px)';
    host.style.display = 'block';
  }

  function hideCursor() {
    var host = document.getElementById('__oh_cursor');
    if (host) host.style.display = 'none';
  }

  /**
   * Claude-in-Chrome style: a coral outline around the element the agent is
   * about to touch, so the user sees what is happening before it happens.
   */
  var highlightTimer = null;
  function highlightTarget(args) {
    args = args || {};
    var box = document.getElementById('__oh_highlight');
    var rect = null;
    if (args.ref != null || args.selector) {
      var r = resolveTarget(args);
      if (r.error || !r.el) return { ok: false };
      ensureInView(r.el);
      rect = r.el.getBoundingClientRect();
    } else if (typeof args.x === 'number' && typeof args.y === 'number') {
      var hit = document.elementFromPoint(args.x, args.y);
      rect = hit && hit.getBoundingClientRect
        ? hit.getBoundingClientRect()
        : { left: args.x - 16, top: args.y - 16, width: 32, height: 32 };
    }
    if (!rect) return { ok: false };
    if (!box) {
      box = document.createElement('div');
      box.id = '__oh_highlight';
      box.style.cssText = 'all:initial;position:fixed;z-index:2147483646;pointer-events:none;' +
        'border:2px solid #d97757;border-radius:8px;background:rgba(217,119,87,.12);' +
        'box-shadow:0 0 0 3px rgba(217,119,87,.22);opacity:0;transition:opacity .18s ease-out;';
      (document.body || document.documentElement).appendChild(box);
    }
    var top = Math.max(0, rect.top);
    var left = Math.max(0, rect.left);
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    box.style.width = Math.max(12, rect.width) + 'px';
    box.style.height = Math.max(12, rect.height) + 'px';
    box.style.opacity = '1';
    if (highlightTimer) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(function () { box.style.opacity = '0'; }, 1100);
    return { ok: true };
  }

  function ripple(x, y) {
    var r = document.createElement('div');
    r.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:30px;height:30px;border-radius:50%;' +
      'border:2px solid rgba(56,189,248,.95);pointer-events:none;z-index:2147483645;';
    var origin = 'translate(' + (x - 15) + 'px,' + (y - 15) + 'px)';
    r.style.transform = origin;
    (document.body || document.documentElement).appendChild(r);
    try {
      var anim = r.animate(
        [{ opacity: 0.9, transform: origin + ' scale(0.35)' }, { opacity: 0, transform: origin + ' scale(1.7)' }],
        { duration: 420, easing: 'ease-out' }
      );
      anim.onfinish = function () { r.remove(); };
    } catch (e) {
      setTimeout(function () { r.remove(); }, 420);
    }
  }

  function fireClickAt(el, x, y, count, right) {
    var base = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: right ? 2 : 0 };
    if (right) {
      el.dispatchEvent(new MouseEvent('mousedown', base));
      el.dispatchEvent(new MouseEvent('mouseup', base));
      el.dispatchEvent(new MouseEvent('contextmenu', base));
      return;
    }
    if (count <= 1) {
      simulateClick(el, 'left');
      return;
    }
    for (var c = 1; c <= count; c++) {
      var ev = Object.assign({}, base, { detail: c });
      el.dispatchEvent(new MouseEvent('mousedown', ev));
      el.dispatchEvent(new MouseEvent('mouseup', ev));
      el.dispatchEvent(new MouseEvent('click', ev));
    }
    if (count >= 2) el.dispatchEvent(new MouseEvent('dblclick', Object.assign({}, base, { detail: 2 })));
  }

  var HANDLERS = {
    OH_PING: async function () {
      return { ok: true, url: location.href, title: document.title, ready: document.readyState };
    },

    OH_EXTRACT: async function (args) {
      var format = args.format === 'markdown' ? 'markdown' : 'tree';
      var res;

      if (format === 'tree') {
        var root = null;
        var nodes = null;
        if (args.ref_id != null && args.ref_id !== '') {
          var target = resolveTarget({ ref: args.ref_id });
          if (target.error) return target.error;
          // A heading ref reads its whole section; any other ref reads its subtree.
          nodes = OH.sectionNodes(target.el);
          root = target.el;
        }
        res = OH.extractTree(document, window, {
          filter: args.filter,
          depth: args.depth,
          maxChars: args.maxChars,
          assignRef: assignRef,
          root: root,
          nodes: nodes
        });
      } else {
        res = OH.extract(document, window, {
          maxChars: args.maxChars,
          maxRefs: args.maxRefs,
          assignRef: assignRef
        });
      }
      return {
        ok: true,
        url: location.href,
        title: document.title,
        text: res.text,
        refs: res.refs,
        refCount: res.refCount,
        refsTruncated: res.refsTruncated,
        stats: res.stats
      };
    },

    OH_FIND: async function (args) {
      var matches = OH.findMatches(document, window, args.query, {
        limit: args.limit,
        role: args.role,
        assignRef: assignRef
      });
      return { ok: true, matches: matches };
    },

    OH_POINT: async function (args) {
      var r = resolveTarget(args);
      if (r.error) return r.error;
      ensureInView(r.el);
      await sleep(60);
      var p = OH.centerPoint(r.el, window);
      if (!p.visible) return fail('NOT_VISIBLE', 'Элемент не отображается (нулевой размер или скрыт).');
      return { ok: true, point: p, tag: r.el.tagName.toLowerCase() };
    },

    OH_CLICK: async function (args) {
      var r = resolveTarget(args);
      if (r.error) return r.error;
      var el = r.el;
      ensureInView(el);
      await sleep(50);
      if (el.disabled) return fail('DISABLED', 'Элемент отключён (disabled).');
      var before = location.href;
      var p0 = OH.centerPoint(el, window);
      if (globalThis.OHCursor && p0.visible) {
        try {
          await globalThis.OHCursor.moveTo(p0.x, p0.y, 'Клик');
          globalThis.OHCursor.press();
        } catch (e) { /* visual layer only */ }
      }
      simulateClick(el, args.button);
      await sleep(80);
      return {
        ok: true,
        tag: el.tagName.toLowerCase(),
        ref: args.ref != null ? Number(args.ref) : undefined,
        navigated: location.href !== before,
        url: location.href
      };
    },

    OH_TYPE: async function (args) {
      var r = resolveTarget(args);
      if (r.error) return r.error;
      var el = r.el;
      ensureInView(el);
      var pT = OH.centerPoint(el, window);
      if (globalThis.OHCursor && pT.visible) {
        try { await globalThis.OHCursor.moveTo(pT.x, pT.y, 'Ввод текста'); } catch (e) { /* visual layer only */ }
      }
      try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) { /* ignore */ } }
      if (el.disabled || el.readOnly) return fail('DISABLED', 'Поле недоступно для ввода (disabled/readonly).');

      var text = args.text == null ? '' : String(args.text);
      var clear = args.clear !== false;

      if (el.isContentEditable) {
        if (clear) el.textContent = '';
        el.textContent = (el.textContent || '') + text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      } else {
        setNativeValue(el, clear ? text : (el.value || '') + text);
        fireInput(el);
      }

      var submitted = null;
      if (args.submit) submitted = pressEnter(el);
      await sleep(60);
      return { ok: true, submitted: submitted, value: el.isContentEditable ? el.textContent : el.value };
    },

    OH_PRESS: async function (args) {
      var target = document.activeElement || document.body;
      if (args.ref != null || args.selector) {
        var r = resolveTarget(args);
        if (r.error) return r.error;
        target = r.el;
        try { target.focus(); } catch (e) { /* ignore */ }
      }
      var key = args.key || 'Enter';
      if (globalThis.OHCursor) {
        try {
          var pK = OH.centerPoint(target, window);
          if (pK.visible) await globalThis.OHCursor.moveTo(pK.x, pK.y, 'Клавиша ' + key);
        } catch (e) { /* visual layer only */ }
      }
      var opts = { key: key, code: args.code || key, bubbles: true, cancelable: true };
      target.dispatchEvent(new KeyboardEvent('keydown', opts));
      target.dispatchEvent(new KeyboardEvent('keypress', opts));
      target.dispatchEvent(new KeyboardEvent('keyup', opts));
      await sleep(50);
      return { ok: true, key: key, url: location.href };
    },

    OH_SELECT: async function (args) {
      var r = resolveTarget(args);
      if (r.error) return r.error;
      var el = r.el;
      if (el.tagName !== 'SELECT') return fail('NOT_SELECT', 'Элемент не является <select>.');
      var want = args.value != null ? String(args.value) : null;
      var wantLabel = args.label != null ? String(args.label) : null;
      var opts = Array.prototype.slice.call(el.options);
      var match = null;
      if (want != null) match = opts.find(function (o) { return o.value === want; });
      if (!match && wantLabel != null) match = opts.find(function (o) { return OH.clean(o.textContent) === wantLabel; });
      if (!match && want != null) match = opts.find(function (o) { return OH.clean(o.textContent) === want; });
      if (!match) return fail('OPTION_NOT_FOUND', 'Вариант не найден. Доступно: ' + opts.map(function (o) { return o.value; }).join(', '));
      el.value = match.value;
      fireInput(el);
      return { ok: true, value: el.value, label: OH.clean(match.textContent) };
    },

    OH_SCROLL: async function (args) {
      if (args.ref != null || args.selector) {
        var r = resolveTarget(args);
        if (r.error) return r.error;
        ensureInView(r.el);
        await sleep(60);
        return { ok: true, scrolledTo: 'element' };
      }
      if (args.x != null && args.y != null) {
        var px = Number(args.x);
        var py = Number(args.y);
        if (!isFinite(px) || !isFinite(py)) return fail('BAD_COORDINATE', 'Нужны числовые x и y.');
        var vw = window.innerWidth;
        var vh = window.innerHeight;
        if (px >= 0 && px < vw && py >= 0 && py < vh) {
          // похоже на координаты вьюпорта: доводим элемент в точке до вида
          var hit = document.elementFromPoint(px, py);
          if (hit) ensureInView(hit);
        } else {
          // координаты документа: центрируем точку в вьюпорте
          window.scrollTo(Math.max(0, px - vw / 2), Math.max(0, py - vh / 2));
        }
        await sleep(120);
        return {
          ok: true,
          scrolledTo: 'point',
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
          docHeight: document.body ? document.body.scrollHeight : 0,
          viewportHeight: vh
        };
      }
      if (args.to === 'top') window.scrollTo(0, 0);
      else if (args.to === 'bottom') window.scrollTo(0, document.body ? document.body.scrollHeight : 0);
      else window.scrollBy(Number(args.dx || 0), Number(args.dy || 600));
      await sleep(120);
      return {
        ok: true,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        docHeight: document.body ? document.body.scrollHeight : 0,
        viewportHeight: window.innerHeight
      };
    },

    OH_HOVER: async function (args) {
      var r = resolveTarget(args);
      if (r.error) return r.error;
      ensureInView(r.el);
      await sleep(40);
      var p = OH.centerPoint(r.el, window);
      if (globalThis.OHCursor && p.visible) {
        try { await globalThis.OHCursor.moveTo(p.x, p.y, 'Наведение'); } catch (e) { /* visual layer only */ }
      }
      var opts = { bubbles: true, cancelable: true, view: window, clientX: p.x, clientY: p.y };
      r.el.dispatchEvent(new PointerEvent('pointerover', opts));
      r.el.dispatchEvent(new MouseEvent('mouseover', opts));
      r.el.dispatchEvent(new MouseEvent('mousemove', opts));
      return { ok: true, point: p };
    },

    OH_WAIT: async function (args) {
      return await waitFor(args);
    },

    OH_LOGS: async function (args) {
      var entries = await requestLogs();
      var limit = args.limit == null ? 50 : Number(args.limit);
      return { ok: true, entries: entries.slice(-limit) };
    },

    OH_CLICK_AT: async function (args) {
      var x = Math.round(Number(args.x));
      var y = Math.round(Number(args.y));
      if (!isFinite(x) || !isFinite(y)) return fail('BAD_COORDINATE', 'Нужны числовые x и y.');
      var el = document.elementFromPoint(x, y);
      if (!el) {
        return fail('NOT_FOUND', 'В точке ' + x + ',' + y + ' нет элемента: она вне области просмотра или страница пуста.');
      }
      var count = Math.min(3, Math.max(1, Number(args.count || 1)));
      var right = args.button === 'right';
      showCursor(x, y);
      await sleep(40);
      ripple(x, y);
      fireClickAt(el, x, y, count, right);
      await sleep(90);
      return {
        ok: true,
        x: x,
        y: y,
        tag: el.tagName.toLowerCase(),
        url: location.href,
        ref: assignRef(el)
      };
    },

    OH_CURSOR: async function (args) {
      if (args.show === false) hideCursor();
      else showCursor(Number(args.x || 0), Number(args.y || 0));
      return { ok: true };
    },

    OH_HIGHLIGHT: async function (args) {
      return highlightTarget(args);
    },

    OH_HOVER_AT: async function (args) {
      var x = Math.round(Number(args.x));
      var y = Math.round(Number(args.y));
      var el = document.elementFromPoint(x, y);
      if (!el) return fail('NOT_FOUND', 'В точке ' + x + ',' + y + ' нет элемента.');
      showCursor(x, y);
      var opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y };
      el.dispatchEvent(new PointerEvent('pointerover', opts));
      el.dispatchEvent(new MouseEvent('mouseover', opts));
      el.dispatchEvent(new MouseEvent('mousemove', opts));
      await sleep(60);
      return { ok: true, tag: el.tagName.toLowerCase(), ref: assignRef(el) };
    },

    OH_TEXT: async function (args) {
      var maxChars = args.maxChars == null ? 50000 : Number(args.maxChars);
      var body = document.body;
      var text = body ? (body.innerText || body.textContent || '') : '';
      text = text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
      var truncated = text.length > maxChars;
      if (truncated) text = text.slice(0, maxChars);
      return { ok: true, url: location.href, title: document.title, text: text, truncated: truncated };
    },

    OH_UPLOAD: async function (args) {
      var r = resolveTarget(args);
      if (r.error) return r.error;
      var el = r.el;
      if (el.tagName !== 'INPUT' || String(el.getAttribute('type') || '').toLowerCase() !== 'file') {
        return fail('NOT_FILE_INPUT', 'Элемент не является полем загрузки файла (input[type=file]).');
      }
      var items = args.files || [];
      if (!items.length) return fail('NO_FILES', 'Не переданы файлы.');
      var dt = new DataTransfer();
      for (var i = 0; i < items.length; i++) {
        var spec = items[i];
        var binary = atob(String(spec.base64 || ''));
        var bytes = new Uint8Array(binary.length);
        for (var j = 0; j < binary.length; j++) bytes[j] = binary.charCodeAt(j);
        dt.items.add(new File([bytes], spec.name || ('file-' + i), {
          type: spec.mimeType || 'application/octet-stream'
        }));
      }
      el.files = dt.files;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, count: dt.files.length, names: Array.prototype.map.call(dt.files, function (f) { return f.name; }) };
    },

    OH_NETWORK: async function (args) {
      var limit = args.limit == null ? 30 : Number(args.limit);
      var entries = [];
      try {
        entries = performance.getEntriesByType ? performance.getEntriesByType('resource') : [];
      } catch (e) {
        entries = [];
      }
      return {
        ok: true,
        url: location.href,
        entries: entries.slice(-limit).map(function (e) {
          return {
            url: e.name,
            type: e.initiatorType || 'other',
            ms: Math.round(e.duration || 0),
            bytes: e.transferSize || 0,
            startMs: Math.round(e.startTime || 0)
          };
        })
      };
    },

    OH_FORM_INPUT: async function (args) {
      var r = resolveTarget(args);
      if (r.error) return r.error;
      var el = r.el;
      var tag = el.tagName;
      var type = String(el.getAttribute('type') || '').toLowerCase();
      var value = args.value;

      if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) {
        var want = value === true || value === 'true' || value === 1 || value === '1';
        if (el.disabled) return fail('DISABLED', 'Элемент отключён.');
        if (el.checked !== want) el.click();
        el.checked = want;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag: 'input', checked: !!el.checked, value: String(want) };
      }

      if (tag === 'SELECT') {
        var text = String(value == null ? '' : value);
        var opts = Array.prototype.slice.call(el.options);
        var match = opts.find(function (o) { return o.value === text; }) ||
          opts.find(function (o) { return OH.clean(o.textContent) === text; });
        if (!match) {
          return fail('OPTION_NOT_FOUND', 'Нет варианта «' + text + '». Доступно: ' +
            opts.map(function (o) { return o.value; }).join(', '));
        }
        el.value = match.value;
        fireInput(el);
        return { ok: true, tag: 'select', value: el.value, label: OH.clean(match.textContent) };
      }

      ensureInView(el);
      try { el.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
      if (el.disabled || el.readOnly) return fail('DISABLED', 'Поле недоступно (disabled/readonly).');

      var stringValue = value == null ? '' : String(value);
      if (el.isContentEditable) {
        el.textContent = stringValue;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: stringValue, inputType: 'insertText' }));
      } else {
        setNativeValue(el, stringValue);
        fireInput(el);
      }
      return {
        ok: true,
        tag: tag.toLowerCase(),
        value: el.isContentEditable ? el.textContent : el.value
      };
    },

    OH_TYPE_ACTIVE: async function (args) {
      var el = document.activeElement;
      if (!el || el === document.body || el === document.documentElement) {
        return fail('NO_FOCUS', 'Ни одно поле не в фокусе. Кликните по нему (координаты или ref) и повторите.');
      }
      var text = args.text == null ? '' : String(args.text);
      var clear = args.clear !== false;
      if (el.isContentEditable) {
        if (clear) el.textContent = '';
        el.textContent = (el.textContent || '') + text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      } else {
        setNativeValue(el, clear ? text : (el.value || '') + text);
        fireInput(el);
      }
      return { ok: true, tag: el.tagName.toLowerCase(), value: el.isContentEditable ? el.textContent : el.value };
    },

    OH_CURSOR: async function (args) {
      if (globalThis.OHCursor) {
        await globalThis.OHCursor.moveTo(Number(args.x), Number(args.y), args.label);
      }
      return { ok: true };
    },

    OH_CURSOR_PRESS: async function () {
      if (globalThis.OHCursor) globalThis.OHCursor.press();
      return { ok: true };
    },

    OH_PILL: async function (args) {
      if (globalThis.OHCursor) globalThis.OHCursor.pill(args.state, args.text);
      return { ok: true };
    },

    OH_PILL_HIDE: async function () {
      if (globalThis.OHCursor) globalThis.OHCursor.hidePill();
      return { ok: true };
    },

    OH_BADGE: async function (args) {
      if (args.show === false) hideBadge();
      else showBadge(args.text);
      return { ok: true };
    }
  };

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.type || !HANDLERS[msg.type]) return false;
    Promise.resolve()
      .then(function () { return HANDLERS[msg.type](msg.args || {}); })
      .then(function (res) { sendResponse(res); })
      .catch(function (err) {
        sendResponse(fail('CONTENT_ERROR', String((err && err.message) || err)));
      });
    return true;
  });
})();
