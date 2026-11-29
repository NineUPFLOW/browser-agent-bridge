/* Phantom cursor, action label and status pill — the visible agent layer.
 *
 * The cursor flies to the element the agent is about to touch, the ring marks
 * the press, the label says what is happening («Клик», «Ввод текста»), and the
 * pill at the bottom of the viewport carries the state (working/waiting/done)
 * with a Stop button. Everything is lazy: no DOM until the first message.
 *
 * Messages handled by content.js and forwarded here:
 *   OH_CURSOR       {x, y, label}      — move (animated) and label
 *   OH_CURSOR_PRESS {}                 — click ring at the cursor
 *   OH_PILL         {state, text}      — working | waiting | done | error | stopped
 *   OH_PILL_HIDE    {}                 — hide the pill
 *
 * Direct API: globalThis.OHCursor.{moveTo, press, say, hide, pill, hidePill}.
 */
(function () {
  if (globalThis.OHCursor) return;

  var ACCENT = '#f97316';
  var reduced = false;
  try {
    reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch (e) { /* keep animating */ }

  var layer = null;
  var shadow = null;
  var cursorBox = null;
  var labelEl = null;
  var ringEl = null;
  var pillEl = null, pillDot = null, pillText = null;
  var at = { x: -200, y: -200 };
  var labelTimer = null;
  var pillTimer = null;

  var PILL_STATES = {
    working: { color: ACCENT, pulse: true, text: 'ИИ работает' },
    waiting: { color: '#94a3b8', pulse: false, text: 'Жду команды' },
    done: { color: '#22c55e', pulse: false, text: 'Готово' },
    error: { color: '#ef4444', pulse: false, text: 'Ошибка' },
    stopped: { color: '#64748b', pulse: false, text: 'Остановлено' }
  };

  function ensure() {
    if (layer && layer.isConnected) return;
    layer = document.createElement('div');
    layer.id = '__oh_cursor_layer';
    layer.setAttribute('data-oh-agent', '');
    layer.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
    shadow = layer.attachShadow ? layer.attachShadow({ mode: 'closed' }) : layer;

    var style = document.createElement('style');
    style.textContent = [
      '* { box-sizing: border-box; }',
      '.wrap { position:fixed; top:0; left:0; pointer-events:none; }',
      '#cursor { transition: opacity .15s ease-out; will-change: transform; }',
      '#label { position:absolute; left:18px; top:20px; max-width:280px; overflow:hidden;',
      '  text-overflow:ellipsis; white-space:nowrap; padding:5px 10px; border-radius:9px 12px 12px 3px;',
      '  background:#1f2937; color:#fff; font:500 12px/1.35 -apple-system,"Segoe UI",Roboto,sans-serif;',
      '  box-shadow:0 4px 14px rgba(0,0,0,.28); opacity:0; transition:opacity .18s ease-out; }',
      '#label.on { opacity:1; }',
      '#ring { position:fixed; top:0; left:0; pointer-events:none; }',
      '#pill { position:fixed; left:50%; bottom:22px; transform:translateX(-50%); pointer-events:auto;',
      '  display:flex; align-items:center; gap:9px; padding:8px 10px 8px 14px; border-radius:999px;',
      '  background:rgba(17,24,39,.92); color:#f3f4f6; border:1px solid rgba(255,255,255,.14);',
      '  box-shadow:0 10px 32px rgba(0,0,0,.35); backdrop-filter:blur(10px);',
      '  font:500 12.5px/1.2 -apple-system,"Segoe UI",Roboto,sans-serif; white-space:nowrap;',
      '  opacity:0; visibility:hidden; transition:opacity .18s ease-out, visibility .18s; }',
      '#pill.on { opacity:1; visibility:visible; }',
      '#pill .dot { width:9px; height:9px; border-radius:50%; background:#94a3b8; flex:none; }',
      '#pill[data-state="working"] .dot { animation:pulse 1.1s ease-in-out infinite; }',
      '@keyframes pulse { 0%,100% { opacity:1; transform:scale(1); } 50% { opacity:.45; transform:scale(.78); } }',
      '#pill button { all:unset; cursor:pointer; padding:6px 12px; border-radius:999px;',
      '  background:#f3f4f6; color:#111827; font:600 11.5px/1 -apple-system,"Segoe UI",Roboto,sans-serif; }',
      '#pill button:hover { background:#fff; }',
      '@media (prefers-reduced-motion: reduce) { #pill[data-state="working"] .dot { animation:none; } }'
    ].join('\n');
    shadow.appendChild(style);

    // Moving wrapper: the flight animation runs on this element.
    cursorBox = document.createElement('div');
    cursorBox.id = 'cursor';
    cursorBox.className = 'wrap';
    cursorBox.style.opacity = '0';
    cursorBox.style.transform = 'translate3d(' + at.x + 'px,' + at.y + 'px,0)';

    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '22');
    svg.setAttribute('height', '28');
    svg.setAttribute('viewBox', '0 0 22 28');
    svg.style.cssText = 'display:block; overflow:visible; filter:drop-shadow(0 2px 6px rgba(0,0,0,.35));';
    var path = 'M3 2 L3 21 L8 16.5 L11.5 25 L15.5 23 L12 15 L19 14.5 Z';
    var outline = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    outline.setAttribute('d', path);
    outline.setAttribute('fill', ACCENT);
    outline.setAttribute('stroke', '#fff');
    outline.setAttribute('stroke-width', '2.5');
    outline.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(outline);
    cursorBox.appendChild(svg);

    labelEl = document.createElement('div');
    labelEl.id = 'label';
    cursorBox.appendChild(labelEl);
    shadow.appendChild(cursorBox);

    ringEl = document.createElement('div');
    ringEl.id = 'ring';
    shadow.appendChild(ringEl);

    // Status pill: state dot + text + Stop.
    pillEl = document.createElement('div');
    pillEl.id = 'pill';
    pillDot = document.createElement('span');
    pillDot.className = 'dot';
    pillText = document.createElement('span');
    var stop = document.createElement('button');
    stop.type = 'button';
    stop.textContent = 'Стоп';
    stop.addEventListener('click', function () {
      try { chrome.runtime.sendMessage({ type: 'OH_STOP' }); } catch (e) { /* ignore */ }
      pill('stopped');
    });
    pillEl.appendChild(pillDot);
    pillEl.appendChild(pillText);
    pillEl.appendChild(stop);
    shadow.appendChild(pillEl);

    (document.body || document.documentElement).appendChild(layer);
  }

  function say(text) {
    ensure();
    clearTimeout(labelTimer);
    if (text == null || text === '') { labelEl.classList.remove('on'); return; }
    labelEl.textContent = String(text);
    labelEl.classList.add('on');
    labelTimer = setTimeout(function () { labelEl.classList.remove('on'); }, 2600);
  }

  function flight(from, to) {
    // A shallow arc: the midpoint drifts perpendicular to the travel line.
    var dx = to.x - from.x, dy = to.y - from.y;
    var dist = Math.sqrt(dx * dx + dy * dy) || 1;
    var bow = Math.min(dist * 0.14, 42);
    var mid = { x: (from.x + to.x) / 2 - (dy / dist) * bow, y: (from.y + to.y) / 2 + (dx / dist) * bow };
    return [
      { transform: 'translate3d(' + from.x + 'px,' + from.y + 'px,0)' },
      { transform: 'translate3d(' + mid.x + 'px,' + mid.y + 'px,0)', offset: 0.55 },
      { transform: 'translate3d(' + to.x + 'px,' + to.y + 'px,0)' }
    ];
  }

  function moveTo(x, y, text) {
    ensure();
    if (typeof x !== 'number' || typeof y !== 'number') return Promise.resolve();
    var from = at;
    at = { x: x, y: y };
    cursorBox.style.opacity = '1';
    if (text != null) say(text);

    var dx = x - from.x, dy = y - from.y;
    var dist = Math.sqrt(dx * dx + dy * dy);
    var dur = reduced || dist < 1 ? 0 : Math.max(150, Math.min(430, 130 + dist * 0.38));

    if (!cursorBox.animate || dur === 0 || from.x < -100) {
      cursorBox.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0)';
      return Promise.resolve();
    }
    var anim = cursorBox.animate(flight(from, at), { duration: dur, easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)', fill: 'forwards' });
    return new Promise(function (resolve) {
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        cursorBox.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0)';
        try { anim.cancel(); } catch (e) { /* ignore */ }
        resolve();
      }
      anim.onfinish = finish;
      setTimeout(finish, dur + 80);
    });
  }

  function press() {
    ensure();
    ringEl.style.transform = 'translate3d(' + at.x + 'px,' + at.y + 'px,0)';
    ringEl.textContent = '';
    var span = document.createElement('span');
    span.style.cssText = 'display:block;width:30px;height:30px;margin:-15px 0 0 -15px;border-radius:50%;' +
      'border:3px solid ' + ACCENT + ';';
    ringEl.appendChild(span);
    if (span.animate && !reduced) {
      var a = span.animate([
        { transform: 'scale(0.3)', opacity: 0.95 },
        { transform: 'scale(1.35)', opacity: 0 }
      ], { duration: 480, easing: 'cubic-bezier(0, 0, 0.2, 1)' });
      a.onfinish = function () { if (span.parentNode) span.remove(); };
    } else {
      setTimeout(function () { if (span.parentNode) span.remove(); }, 200);
    }
  }

  function hide() {
    if (!layer) return;
    clearTimeout(labelTimer);
    cursorBox.style.opacity = '0';
    labelEl.classList.remove('on');
  }

  function pill(state, text) {
    ensure();
    clearTimeout(pillTimer);
    var conf = PILL_STATES[state] || PILL_STATES.working;
    pillEl.dataset.state = state in PILL_STATES ? state : 'working';
    pillDot.style.background = conf.color;
    pillText.textContent = text || conf.text;
    pillEl.classList.add('on');
    if (state === 'done' || state === 'stopped') {
      pillTimer = setTimeout(hidePill, 2600);
    }
  }

  function hidePill() {
    if (!layer) return;
    clearTimeout(pillTimer);
    pillEl.classList.remove('on');
  }

  globalThis.OHCursor = {
    moveTo: moveTo,
    press: press,
    say: say,
    hide: hide,
    pill: pill,
    hidePill: hidePill
  };
})();
