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
    if (args && args.ref != null && args.ref !== '') {
      var n = Number(args.ref);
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

  var HANDLERS = {
    OH_PING: async function () {
      return { ok: true, url: location.href, title: document.title, ready: document.readyState };
    },

    OH_EXTRACT: async function (args) {
      var res = OH.extract(document, window, {
        maxChars: args.maxChars,
        maxRefs: args.maxRefs,
        assignRef: assignRef
      });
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
