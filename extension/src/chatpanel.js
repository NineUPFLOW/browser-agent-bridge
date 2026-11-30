/**
 * In-page panel for cloud chats (ChatGPT, Claude, Gemini, DeepSeek, Kimi, z.ai,
 * Qwen, Arena, Meta AI, OpenHands Canvas). A cloud model cannot reach localhost,
 * so the extension sits in the page, reads the answer, runs the `browser-tool`
 * blocks it contains and writes the result back into the chat.
 */
(function mountChatPanel() {
  if (window.top !== window) return;
  const P = window.BrowserAgentParse;
  // parse-tools.js loads first; if it is not there yet, bail out WITHOUT the
  // mounted flag so the next injection attempt can still succeed.
  if (!P) return;
  if (document.documentElement.hasAttribute('data-browser-agent-mounted')) return;
  document.documentElement.setAttribute('data-browser-agent-mounted', '1');

  const host = document.createElement('div');
  host.setAttribute('data-browser-agent', 'panel');
  const shadow = host.attachShadow({ mode: 'open' });
  const CH = window.BrowserAgentChips || null;

  // Наш знак: стрелка-курсор в рамке — «ИИ водит мышью по странице».
  const LOGO = '<svg class="logo" viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="2.5" width="19" height="19" rx="6"/><path d="M9 7.5l7.5 4-3.2 1.1-1.3 3.4z"/></svg>';
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .bar, .pop {
        --bg: #11151c; --surface: #171d27; --raised: #1f2733; --text: #e8eef6; --muted: #8b97a8;
        --faint: #5d6878; --border: #273142; --accent: #2dd4bf; --accent-ink: #04201c; --ok: #34d399; --bad: #f87171;
        font: 12.5px/1.4 ui-sans-serif, system-ui, "Segoe UI", Roboto, sans-serif; color: var(--text);
      }
      @media (prefers-color-scheme: light) {
        .bar, .pop {
          --bg: #ffffff; --surface: #f6f8fb; --raised: #eef2f7; --text: #0f172a; --muted: #5b6678;
          --faint: #94a0b2; --border: #dbe2ec; --accent: #0d9488; --accent-ink: #ffffff;
        }
      }
      svg { width: 15px; height: 15px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
      button { font: inherit; color: inherit; }
      .hide { display: none !important; }

      /* Полоса над полем ввода: следует за ним при прокрутке и ресайзе. */
      .bar {
        position: fixed; z-index: 2147483646; display: flex; align-items: center; gap: 8px;
        height: 36px; padding: 0 6px 0 10px; box-sizing: border-box;
        background: var(--bg); border: 1px solid var(--border); border-radius: 12px;
        box-shadow: 0 6px 18px rgba(0,0,0,.18);
      }
      /* Внутри рамки поля ввода: без своей карточки, тонкая линия снизу. */
      .bar.inside { background: transparent; border: 0; border-bottom: 1px solid var(--border);
        border-radius: 0; box-shadow: none; height: 34px; }
      .logo { width: 18px; height: 18px; color: var(--accent); flex: none; }
      .logo path { fill: currentColor; stroke: none; }
      .title { font-weight: 650; letter-spacing: -.01em; white-space: nowrap; }
      .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--bad); flex: none; }
      .dot.on { background: var(--ok); }
      .dot.busy { background: var(--accent); animation: pulse 1s ease-in-out infinite; }
      @keyframes pulse { 50% { opacity: .3; } }
      .state { color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 1; }
      .pill { height: 26px; padding: 0 12px; border-radius: 8px; border: 0; cursor: pointer; font-weight: 600; white-space: nowrap; flex: none; }
      .primary { background: var(--accent); color: var(--accent-ink); }
      .primary:hover { filter: brightness(1.08); }
      .stop { background: var(--bad); color: #fff; }
      #permit { background: transparent; color: var(--accent); border: 1px solid var(--accent); }
      .seg { display: inline-flex; background: var(--raised); border-radius: 8px; padding: 2px; flex: none; }
      .seg label { position: relative; }
      .seg input { position: absolute; opacity: 0; pointer-events: none; }
      .seg span { display: block; padding: 3px 8px; border-radius: 6px; color: var(--muted); cursor: pointer; white-space: nowrap; }
      .seg input:checked + span { background: var(--surface); color: var(--text); box-shadow: 0 1px 2px rgba(0,0,0,.2); }
      .ib { width: 26px; height: 26px; border: 0; border-radius: 7px; background: transparent; color: var(--muted);
        cursor: pointer; display: grid; place-items: center; flex: none; position: relative; }
      .ib:hover, .ib.on { background: var(--raised); color: var(--text); }
      .ib .count { position: absolute; top: -3px; right: -3px; min-width: 14px; height: 14px; padding: 0 3px; border-radius: 7px;
        background: var(--accent); color: var(--accent-ink); font-size: 9.5px; font-weight: 700; line-height: 14px; }

      /* Всплывающая карточка над полосой: шаги, подтверждения, настройки. */
      .pop {
        position: fixed; z-index: 2147483646; width: 340px; max-height: 50vh; overflow: auto;
        display: grid; gap: 8px; padding: 10px; box-sizing: border-box;
        background: var(--bg); border: 1px solid var(--border); border-radius: 12px;
        box-shadow: 0 12px 32px rgba(0,0,0,.28);
      }
      .pop h4 { margin: 0; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .06em; color: var(--faint); }
      .log { display: grid; gap: 4px; }
      .log:empty::before { content: 'Здесь появятся шаги агента.'; color: var(--faint); }
      .step { display: flex; align-items: center; gap: 8px; min-width: 0; color: var(--muted); }
      .step .ic { width: 20px; height: 20px; border-radius: 6px; flex: none; display: grid; place-items: center; background: var(--raised); }
      .step .ic svg { width: 12px; height: 12px; }
      .step .label { color: var(--text); white-space: nowrap; }
      .step .detail { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .step.run .ic { color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
      .step.ok .ic { color: var(--ok); }
      .step.fail .ic { color: var(--bad); }
      .step.fail .detail { color: var(--bad); white-space: normal; }
      .note { color: var(--muted); }
      .note.ok { color: var(--ok); }
      .note.err { color: var(--bad); }
      .menu { display: grid; gap: 6px; padding-top: 8px; border-top: 1px solid var(--border); }
      .menu label { display: flex; gap: 8px; align-items: center; cursor: pointer; }
      .menu input { accent-color: var(--accent); }
      .menu .ghost { padding: 6px 10px; border-radius: 8px; border: 1px solid var(--border); background: transparent; cursor: pointer; text-align: left; }
      .approve { display: grid; gap: 6px; }
      .approve:empty { display: none; }
      .approve .ask { padding: 10px; border: 1px solid var(--accent); border-radius: 10px; background: var(--surface); }
      .approve .ask p { margin: 0 0 8px; }
      .approve .row2 { display: flex; gap: 6px; }
      .approve .row2 button { flex: 1; padding: 6px 8px; border-radius: 8px; border: 1px solid var(--border); background: transparent; cursor: pointer; }
      .approve .allow { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); font-weight: 600; }
      :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
      @media (prefers-reduced-motion: reduce) { * { animation: none !important; } }
    </style>
    <div class="bar" id="bar">
      ${LOGO}
      <span class="title">Browser Agent</span>
      <span class="dot" id="dot"></span>
      <span class="state" id="state" aria-live="polite">подключаюсь…</span>
      <button id="prompt" class="pill primary" title="Отправит в чат инструкцию — ИИ научится управлять браузером">Подключить</button>
      <button id="permit" class="pill hide" title="Нужно для настоящих кликов, ввода и снимков">Разрешить</button>
      <button id="stop" class="pill stop hide" title="Остановить агента">Стоп</button>
      <div class="seg" role="radiogroup" aria-label="Подтверждение действий">
        <label title="Спрашивать перед действиями"><input type="radio" name="ba-mode" id="askmode" checked><span>Спрашивать</span></label>
        <label title="Действовать без вопросов"><input type="radio" name="ba-mode" id="nomodals"><span>Сам</span></label>
      </div>
      <button class="ib" id="more" title="Шаги и настройки" aria-label="Шаги и настройки" aria-expanded="false">
        <svg viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h10"/></svg><span class="count hide" id="count"></span>
      </button>
    </div>
    <div class="pop hide" id="pop" role="dialog" aria-label="Browser Agent">
      <div id="approvals" class="approve"></div>
      <h4>Шаги</h4>
      <div class="log" id="log" role="log" aria-live="polite"></div>
      <div class="menu" id="menu">
        <label><input type="checkbox" id="auto" checked> Выполнять ответы ИИ автоматически</label>
        <label><input type="checkbox" id="chips" checked> Сворачивать служебные блоки в чате</label>
        <button id="run" class="ghost">Выполнить последний ответ вручную</button>
      </div>
    </div>
  `;



  const $ = (id) => shadow.getElementById(id);
  const logEl = $('log');
  const stateEl = $('state');
  const dotEl = $('dot');

  let ready = false;
  let cdp = false;
  let busy = false;
  let pending = new Map();
  let seen = new Set();
  // The answer seen on the previous tick: blocks run only once it stopped changing.
  let pendingText = '';
  // The answer node and calls of the last run, so a growing answer runs only its new calls.
  let lastRun = null;
  let runs = 0;
  // «Armed» by a send (the user's or ours); see tick().
  let armedAt = 0;
  const firstSeen = new WeakMap();
  const lastTextOf = new WeakMap();
  const grewAfterArm = new WeakSet();
  function arm() { armedAt = Date.now(); }
  let unseen = 0; // шаги, пришедшие при закрытой карточке
  const autoKey = 'browserAgentAuto:' + location.host;
  const chipsKey = 'browserAgentChips:' + location.host;
  try {
    const saved = localStorage.getItem(autoKey);
    if (saved === '0') $('auto').checked = false;
  } catch { /* storage may be blocked on some sites */ }
  try {
    if (localStorage.getItem(chipsKey) === '0') {
      $('chips').checked = false;
      if (CH) CH.setEnabled(false, document);
    }
  } catch { /* storage may be blocked on some sites */ }

  // The service worker can be restarted, and reloading the extension orphans
  // every content script that was already in a page. Both kill the port, so it
  // is re-openable instead of being opened once at load.
  let port = null;
  let sawState = false;
  let warnedOrphan = false;

  function connectPort() {
    if (port) return port;
    try {
      port = chrome.runtime.connect({ name: 'panel' });
    } catch (err) {
      port = null;
      return null;
    }
    port.onMessage.addListener((msg) => {
      if (msg.type === 'state') {
        sawState = true;
        applyState(msg.state || {});
      }
      if (msg.type === 'tool_result' && pending.has(msg.requestId)) {
        const resolve = pending.get(msg.requestId);
        pending.delete(msg.requestId);
        resolve(msg);
      }
    });
    port.onDisconnect.addListener(() => {
      port = null;
      for (const [id, resolve] of pending) {
        resolve({ ok: false, error: { code: 'BRIDGE_DISCONNECTED', message: 'расширение перезапустилось' } });
        pending.delete(id);
      }
      applyState({ ready: false, paused: false });
      if (!warnedOrphan) {
        warnedOrphan = true;
        log('связь с расширением потеряна — обновите вкладку (F5)', 'err');
      }
    });
    try { port.postMessage({ type: 'get_state' }); } catch { /* worker asleep */ }
    return port;
  }

  if (!connectPort() && !warnedOrphan) {
    // Orphaned content script: the extension was reloaded after this page was
    // opened. Nothing the panel does can reach the worker, so say it at once.
    warnedOrphan = true;
    applyState({ ready: false });
    log('расширение обновилось — обновите вкладку (F5)', 'err');
  }

  // No state after a second and a half means the panel is running against a
  // dead worker: say so instead of leaving "подключаюсь…" on screen forever.
  setTimeout(() => {
    if (sawState) return;
    applyState({ ready: false });
    log('расширение не ответило — обновите вкладку (F5)', 'err');
  }, 1500);

  // Everything runs inside the browser: no server, no token, no local process.
  // The dot therefore reports what the extension itself can do right now.
  function applyState(next) {
    if (!stateEl || !dotEl) return;
    ready = next.ready !== false;
    cdp = next.cdp !== false;
    const paused = !!next.paused;

    dotEl.className = 'dot' + (!ready ? '' : paused ? ' busy' : ' on');
    if (!ready) stateEl.textContent = 'нет связи — F5';
    else if (paused) stateEl.textContent = 'пауза';
    else if (!cdp) stateEl.textContent = 'нужно разрешение';
    else stateEl.textContent = 'работаю в браузере';

    $('permit').classList.toggle('hide', !ready || cdp || paused);
    if (next.settings) {
      $('nomodals').checked = next.settings.mode === 'auto';
      $('askmode').checked = next.settings.mode !== 'auto';
    }
    renderApprovals(next.approvals || []);
  }

  function renderApprovals(list) {
    const box = $('approvals');
    box.textContent = '';
    if (list.length) togglePop(true);
    for (const item of list) {
      const card = document.createElement('div');
      card.className = 'ask';

      const text = document.createElement('p');
      text.textContent = item.summary || item.name;
      card.appendChild(text);

      const row = document.createElement('div');
      row.className = 'row2';
      const button = (label, decision, cls) => {
        const b = document.createElement('button');
        b.textContent = label;
        b.className = cls;
        b.addEventListener('click', () => {
          port.postMessage({ type: 'approve', id: item.id, decision });
          card.remove();
        });
        return b;
      };
      row.append(
        button('Разрешить', 'once', 'allow'),
        button('Всегда', 'always', ''),
        button('Отклонить', 'deny', 'deny')
      );
      card.appendChild(row);
      box.appendChild(card);
    }
  }

  function log(text, cls) {
    const line = document.createElement('div');
    line.textContent = text;
    line.className = 'note' + (cls ? ' ' + cls : '');
    logEl.appendChild(line);
    trimLog();
  }

  // Шаг агента — строка с иконкой, как действия в Claude in Chrome.
  const STEPS = {
    read_page: ['Читаю страницу', 'M4 5h16M4 10h16M4 15h10'],
    get_page_text: ['Читаю текст', 'M4 5h16M4 10h16M4 15h10'],
    find: ['Ищу', 'M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14zM20 20l-4-4'],
    navigate: ['Перехожу', 'M5 12h14M13 6l6 6-6 6'],
    tabs_create: ['Открываю вкладку', 'M12 5v14M5 12h14'],
    tab_open: ['Открываю вкладку', 'M12 5v14M5 12h14'],
    tabs_select: ['Переключаю вкладку', 'M4 7h16M4 17h16'],
    tabs_close: ['Закрываю вкладку', 'M6 6l12 12M18 6L6 18'],
    click: ['Нажимаю', 'M9 9l10 4-4 2-2 4z'],
    computer: ['Действую мышью', 'M9 9l10 4-4 2-2 4z'],
    type: ['Ввожу текст', 'M4 7V5h16v2M12 5v14M9 19h6'],
    form_input: ['Заполняю поле', 'M4 7V5h16v2M12 5v14M9 19h6'],
    press_key: ['Нажимаю клавишу', 'M3 7h18v10H3zM8 14h8'],
    scroll: ['Листаю', 'M12 5v14M7 14l5 5 5-5'],
    screenshot: ['Делаю снимок', 'M4 8h3l2-3h6l2 3h3v11H4zM12 16a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'],
    wait_for: ['Жду', 'M12 7v5l3 2M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18z'],
    hover: ['Навожу курсор', 'M9 9l10 4-4 2-2 4z']
  };

  function stepStart(call) {
    const [label, path] = STEPS[call.tool] || [call.tool, 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'];
    const el = document.createElement('div');
    el.className = 'step run';
    el.innerHTML = '<span class="ic"><svg viewBox="0 0 24 24"><path></path></svg></span><span class="label"></span><span class="detail"></span>';
    el.querySelector('path').setAttribute('d', path);
    el.querySelector('.label').textContent = label;
    const a = call.args || {};
    const detail = a.url || a.text || a.query || a.key || a.ref || a.selector || a.action || '';
    el.querySelector('.detail').textContent = String(detail).slice(0, 80);
    stateEl.textContent = label + (detail ? ' · ' + String(detail).slice(0, 40) : '');
    logEl.appendChild(el);
    trimLog();
    return el;
  }

  function stepEnd(el, ok, error) {
    el.className = 'step ' + (ok ? 'ok' : 'fail');
    if (!ok) el.querySelector('.detail').textContent = error || 'ошибка';
  }

  function trimLog() {
    if ($('pop').classList.contains('hide')) {
      unseen += 1;
      $('count').textContent = String(Math.min(unseen, 99));
      $('count').classList.remove('hide');
    }
    while (logEl.children.length > 60) logEl.firstChild.remove();
    logEl.scrollTop = logEl.scrollHeight;
  }

  /* ------------------------------------------------------ anti-loop guards */

  // Adapted from Nanobrowser's guards.ts: the same call with the same outcome
  // three times in a row is a loop the model is stuck in — nudge it on the
  // result that caused it. Five failures in a row end the batch instead of
  // hammering the page. Counters live for the page load; navigation does not
  // reset them (a reload loop would clear its own history).
  const guard = { recent: [], errorsInRow: 0 };
  const REPEAT_WINDOW = 6;
  const REPEAT_LIMIT = 3;
  const ERROR_STOP = 5;

  function guardRecord(call, res) {
    const ok = !!(res && res.ok !== false);
    let outcome = 'ok';
    if (!ok) {
      const e = res && res.error;
      outcome = String((e && (e.code || e.message)) || e || 'error').slice(0, 48);
    }
    const sig = call.tool + ' ' + JSON.stringify(call.args) + ' → ' + outcome;
    guard.recent = [...guard.recent, sig].slice(-REPEAT_WINDOW);
    guard.errorsInRow = ok ? 0 : guard.errorsInRow + 1;
    if (guard.errorsInRow >= ERROR_STOP) {
      return {
        stop: 'Выполнение остановлено расширением: ' + ERROR_STOP + ' вызовов подряд с ошибками. Измени подход, перечитай страницу или спроси пользователя.'
      };
    }
    const repeats = guard.recent.filter((r) => r === sig).length;
    if (repeats >= REPEAT_LIMIT) {
      return {
        nudge: 'Напоминание расширения: вызов ' + call.tool + ' с теми же аргументами и тем же результатом уже ' + repeats + ' раз(а) подряд. Попробуй другой способ или спроси пользователя.'
      };
    }
    return {};
  }

  /* ------------------------------------------------- chip camouflage sweep */

  // Huge protocol blocks (a 30k-char browser-result) are folded into one-line
  // chips so the conversation stays readable — the text itself is untouched.
  let chipSweepQueued = false;
  let chipsFusedWarned = false;

  function chipsSweep() {
    if (!CH || !$('chips').checked) return;
    try {
      const res = CH.sweep(document);
      if (res && res.fused && !chipsFusedWarned) {
        chipsFusedWarned = true;
        $('chips').checked = false;
        log('сворачивание блоков остановлено: слишком много скрылось разом — всё развёрнуто', 'err');
      }
    } catch { /* cosmetic only — never break the loop */ }
  }

  let lastSweep = 0;
  function queueChips() {
    if (chipSweepQueued) return;
    chipSweepQueued = true;
    const run = () => { chipSweepQueued = false; lastSweep = Date.now(); chipsSweep(); };
    // A streaming answer mutates the DOM every frame; one full sweep per
    // 300 ms is plenty and keeps long chats smooth.
    const wait = Math.max(0, 300 - (Date.now() - lastSweep));
    // rAF is paused in a hidden tab; the timer fallback keeps working (throttled).
    if (document.hidden || wait) setTimeout(run, Math.max(wait, document.hidden ? 200 : 0));
    else requestAnimationFrame(run);
  }

  function callTool(name, args) {
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const live = connectPort();
      if (!live) {
        resolve({
          ok: false,
          error: { code: 'NO_WORKER', message: 'нет связи с расширением — обновите вкладку (F5)' }
        });
        return;
      }
      const timer = setTimeout(() => {
        if (pending.delete(requestId)) resolve({ ok: false, error: 'таймаут инструмента' });
      }, 60000);
      pending.set(requestId, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
      try {
        live.postMessage({ type: 'run_tool', name, args, requestId });
      } catch (err) {
        pending.delete(requestId);
        clearTimeout(timer);
        resolve({ ok: false, error: { code: 'NO_WORKER', message: err.message } });
      }
    });
  }

  /* ------------------------------------------------------------ chat glue */

  function inputBox() {
    const selectors = ['textarea', 'div[contenteditable="true"]', '[contenteditable="true"]'];
    for (const selectors_ of selectors) {
      const nodes = [...document.querySelectorAll(selectors_)].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 40 && r.height > 10 && !host.contains(el);
      });
      if (nodes.length) return nodes[nodes.length - 1];
    }
    return null;
  }

  function putIntoChat(text) {
    const el = inputBox();
    if (!el) {
      log('не нашёл поле ввода — текст в буфере обмена', 'err');
      navigator.clipboard.writeText(text).catch(() => {});
      return false;
    }

    // A composer accepts only so much: some sites set textarea.maxLength, every
    // site renders each line, and a 100k-char paste can freeze the page. Cut
    // with head+tail and an honest marker — never lose the tail silently and
    // never write past the field's own limit.
    const limit = (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') && el.maxLength > 0
      ? el.maxLength
      : 0;
    const out = P.truncateForSend(text, limit);
    if (out.length !== text.length) {
      log('вставлено не полностью: ' + out.length + ' из ' + text.length + ' символов (лимит поля ввода)', 'err');
    }

    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, out);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      // ProseMirror / tiptap / Lexical / Quill keep their own document: a raw
      // textContent write shows text the site never sees (Arena sent nothing).
      // Replace the content the way typing does — select all, insertText — and
      // fall back to a synthetic paste, then to the raw write.
      el.focus();
      const has = () => (el.innerText || el.textContent || '').trim().length > 0;
      let done = false;
      try {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        done = document.execCommand('insertText', false, out) && has();
      } catch { done = false; }
      if (!done) {
        try {
          const dt = new DataTransfer();
          dt.setData('text/plain', out);
          el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
          done = has();
        } catch { done = false; }
      }
      if (!done) {
        el.textContent = out;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: out, inputType: 'insertText' }));
      }
    }
    return true;
  }

  function pressEnter(el) {
    const target = el || inputBox();
    if (!target) return false;
    const make = (type) => new KeyboardEvent(type, {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
    });
    target.focus();
    target.dispatchEvent(make('keydown'));
    target.dispatchEvent(make('keypress'));
    target.dispatchEvent(make('keyup'));
    return true;
  }

  function pressSend() {
    const selectors = [
      'button[data-testid="send-button"]',
      'button[data-testid="composer-send-button"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="Отправ"]',
      'button[type="submit"]'
    ];
    for (const selector of selectors) {
      const button = [...document.querySelectorAll(selector)].filter((b) => !b.disabled).pop();
      if (button) {
        button.click();
        return true;
      }
    }
    return pressEnter(inputBox());
  }

  /**
   * Press send until the composer is empty. React/ProseMirror editors (Claude,
   * ChatGPT) see a programmatic write a beat later and keep the button disabled
   * meanwhile — one early click is silently lost and the result never leaves.
   */
  async function sendWhenReady() {
    const left = () => {
      const el = inputBox();
      return el ? String((el.value != null ? el.value : el.innerText) || '').trim() : '';
    };
    for (let i = 0; i < 5; i += 1) {
      await new Promise((r) => setTimeout(r, i ? 450 : 150));
      if (!left()) return true;
      arm();
      pressSend();
      await new Promise((r) => setTimeout(r, 200));
      if (!left()) return true;
      // Arena blocks sending until the A/B comparison is voted on.
      if (voteBattle()) await new Promise((r) => setTimeout(r, 600));
    }
    log('не получилось нажать «Отправить» — отправьте сообщение вручную', 'err');
    return false;
  }

  /* ------------------------------------------------- cover on the input */

  // Adapted from Studio Agent's inputCover: while the agent owns the composer,
  // a status layer sits over the field itself — the user sees what is happening
  // and cannot click it half-way through an insert. The layer follows the box
  // (repositioned on scroll/resize) and lifts the moment the work is done.
  let coverEl = null;
  let coverOn = false;

  function placeCover() {
    if (!coverOn || !coverEl) return;
    const el = inputBox();
    if (!el) return;
    const r = el.getBoundingClientRect();
    coverEl.style.left = Math.max(0, r.left - 4) + 'px';
    coverEl.style.top = Math.max(0, r.top - 4) + 'px';
    coverEl.style.width = Math.max(80, r.width + 8) + 'px';
    coverEl.style.height = Math.max(28, r.height + 8) + 'px';
  }

  function inputCover(text) {
    if (!text) {
      if (coverOn) {
        coverOn = false;
        window.removeEventListener('scroll', placeCover, true);
        window.removeEventListener('resize', placeCover);
      }
      if (coverEl) coverEl.style.display = 'none';
      return;
    }
    const el = inputBox();
    if (!el) return;
    if (!coverEl) {
      coverEl = document.createElement('div');
      coverEl.setAttribute('data-browser-agent', 'cover');
      coverEl.style.cssText = 'position:fixed;z-index:2147483647;display:flex;align-items:center;'
        + 'justify-content:center;gap:8px;font:12px/1.4 -apple-system,"Segoe UI",Roboto,sans-serif;'
        + 'color:#dbe6f5;background:rgba(15,22,33,.82);border:1px solid #2b3a52;border-radius:10px;'
        + 'pointer-events:auto;cursor:progress;user-select:none';
      document.documentElement.appendChild(coverEl);
    }
    coverEl.textContent = '⏳ ' + text;
    coverEl.style.display = 'flex';
    coverOn = true;
    placeCover();
    window.addEventListener('scroll', placeCover, true);
    window.addEventListener('resize', placeCover);
  }

  /* ---------------------------------------------------------------- flow */

  async function run(watched) {
    if (busy) return;
    const calls = Array.isArray(watched) ? watched : P.collectToolCalls(document);
    if (!calls.length) {
      log('в последнем ответе нет блоков browser-tool');
      return;
    }

    busy = true;
    stopRequested = false;
    dotEl.className = 'dot busy';
    $('run').disabled = true;
    $('stop').classList.remove('hide');
    inputCover('выполняю ' + calls.length + ' команд(ы)…');

    const results = [];
    let guardNote = '';
    for (let i = 0; i < calls.length; i += 1) {
      const call = calls[i];
      if (stopRequested) {
        results.push({ tool: call.tool, ok: false, skipped: true, error: 'пропущено: пользователь остановил агента' });
        continue;
      }
      stateEl.textContent = `шаг ${i + 1} из ${calls.length}`;
      const step = stepStart(call);
      let res;
      try {
        res = await callTool(call.tool, call.args);
        const ok = res && res.ok !== false;
        results.push({ tool: call.tool, ok, result: res && res.result, error: res && res.error });
        stepEnd(step, ok, P.errorText(res && res.error));
      } catch (err) {
        res = { ok: false, error: P.errorText(err) };
        results.push({ tool: call.tool, ok: false, error: P.errorText(err) });
        stepEnd(step, false, P.errorText(err));
      }
      const verdict = guardRecord(call, res);
      if (verdict.nudge) guardNote = verdict.nudge;
      if (verdict.stop) {
        guardNote = verdict.stop;
        log('стоп: ' + verdict.stop, 'err');
        for (const rest of calls.slice(i + 1)) {
          results.push({ tool: rest.tool, ok: false, skipped: true, error: 'пропущено: выполнение остановлено после серии ошибок' });
        }
        break;
      }
    }

    runs += 1;
    // Long chats forget the protocol; restate it every few rounds.
    // Vision («агент должен видеть глазами»): screenshots go out as attached
    // files on image-capable chats; the text says which message carries them.
    const shots = results
      .filter((r) => r.ok !== false && r.result && typeof r.result.dataUrl === 'string' && /^data:image\//.test(r.result.dataUrl))
      .slice(0, 2);
    const canSee = shots.length > 0 && P.supportsVision(location.host);
    const payload = P.formatResult(results, { remind: runs % 6 === 0 })
      + (guardNote ? '\n' + guardNote : '')
      + (shots.length
        ? (canSee
          ? '\n[Изображения (' + shots.length + ' шт.) приложены к ЭТОМУ сообщению файлами — смотри их, а не текстом.]'
          : '\n[Этот чат не принимает изображения файлами — работай по тексту результата; не вызывай screenshot ради просмотра.]')
        : '');
    inputCover('вставляю результат…');
    const placed = putIntoChat(payload);
    if (placed && canSee) {
      const files = shots
        .map((r, i) => P.fileFromImage(r.result.dataUrl, 'screenshot-' + Date.now() + '-' + (i + 1) + '.png'))
        .filter(Boolean);
      const attached = P.attachFiles(files, { doc: document, win: window, composer: inputBox() });
      if (!attached.ok) log('не прикрепились изображения: ' + attached.reason, 'err');
      // The chat uploads the image first; sending earlier drops it.
      else await new Promise((r) => setTimeout(r, 2500));
    }
    if (placed && $('auto').checked) {
      await sendWhenReady();
    } else if (placed) {
      log('результат в поле ввода — отправьте вручную или включите авто-отправку');
    }
    inputCover(null);
    queueChips();

    applyState({ ready, cdp });
    busy = false;
    $('run').disabled = false;
    $('stop').classList.add('hide');
  }

  let stopRequested = false;
  $('stop').addEventListener('click', () => {
    stopRequested = true;
    log('останавливаю после текущего шага…');
  });

  $('run').addEventListener('click', () => run());

  $('permit').addEventListener('click', async () => {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'request_debugger' });
      if (res && res.ok) log('разрешение выдано', 'ok');
      else log('Chrome не показал запрос — открой вкладку с кнопкой', 'err');
    } catch (err) {
      log('разрешение не выдано: ' + err.message, 'err');
    }
  });

  /* ------------------------------------------- driven by the side panel */

  // The side panel runs the same loop from the service worker, so it keeps
  // working while this tab is in the background. While the panel drives, the
  // local watcher stands down (takeover) — otherwise the same answer would be
  // executed twice. CHAT_MARK remembers answers the panel already ran so the
  // local watcher does not re-run them after the task ends.
  let takeover = false;

  async function deliver(text) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      inputCover('вставляю результат…');
      try {
        if (putIntoChat(text)) {
          await sendWhenReady();
          queueChips();
          return true;
        }
      } finally {
        inputCover(null);
      }
      await new Promise((r) => setTimeout(r, 350));
    }
    return false;
  }

  if (chrome.runtime.onMessage && chrome.runtime.onMessage.addListener) {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || typeof msg.type !== 'string' || msg.type.indexOf('CHAT_') !== 0) return false;
      (async () => {
        switch (msg.type) {
          case 'CHAT_STATE':
            return {
              ok: true,
              url: location.href,
              host: location.host,
              takeover,
              hasComposer: !!inputBox()
            };
          case 'CHAT_TAKEOVER':
            takeover = !!msg.on;
            return { ok: true, takeover };
          case 'CHAT_READ': {
            const text = P.lastAssistantText(document) || '';
            return {
              ok: true,
              url: location.href,
              text,
              generating: P.isGenerating(document),
              fingerprint: text ? P.fingerprint(text) : '',
              calls: text ? P.collectToolCalls(document) : []
            };
          }
          case 'CHAT_TASK': {
            // The protocol prompt goes in once per conversation; a marker from
            // its first line tells us the brain already knows the rules.
            const preamble = !chatConnected()
              ? P.protocolPrompt(Array.isArray(msg.tools) ? msg.tools : []) + '\n\n'
              : '';
            const ok = await deliver(preamble + 'Задача: ' + String(msg.text || ''));
            return ok
              ? { ok: true, instructed: !!preamble }
              : {
                ok: false,
                error: { code: 'SEND_FAILED', message: 'Не удалось отправить задачу в чат: нет поля ввода.' }
              };
          }
          case 'CHAT_RESULT': {
            const ok = await deliver(P.formatResult(Array.isArray(msg.results) ? msg.results : [], { remind: !!msg.remind }));
            return ok
              ? { ok: true }
              : {
                ok: false,
                error: { code: 'SEND_FAILED', message: 'Не удалось отправить результат в чат.' }
              };
          }
          case 'CHAT_MARK':
            if (msg.fingerprint) seen.add(String(msg.fingerprint));
            return { ok: true };
          default:
            return { ok: false, error: { code: 'UNKNOWN_CHAT_MSG', message: msg.type } };
        }
      })().then(
        (res) => { try { sendResponse(res); } catch { /* page navigated */ } },
        (err) => {
          try {
            sendResponse({
              ok: false,
              error: { code: 'CHAT_HANDLER', message: String((err && err.message) || err) }
            });
          } catch { /* page navigated */ }
        }
      );
      return true; // async sendResponse
    });
  }

  /* --------------------------------------------------------- watch mode */

  // The point of watching: an agent chat (OpenHands, Claude Code web, anything
  // that answers in the page) needs no instruction and no clicks — its answer
  // arrives, the blocks run, the result goes back into the chat by itself.
  const seenLimit = 200;

  async function tick() {
    if (!$('prompt').classList.contains('hide') && chatConnected()) $('prompt').classList.add('hide');
    try { siteModes(); } catch { /* a site redesign must never stop the watcher */ }
    const warn = modeWarning();
    if (warn) { stateEl.textContent = warn; dotEl.className = 'dot'; }
    if (busy || takeover || !$('auto').checked) return;
    if (!$('auto').checked || document.hidden) return;
    const hit = P.lastAssistant(document);
    const text = hit ? hit.text : '';
    if (!text) return;
    const id = P.fingerprint(text);
    if (seen.has(id)) return;
    // An answer that was already on screen when the page loaded (an old chat,
    // a reload) is history, not a request: only what appears or changes after
    // a message was sent may act on the browser.
    const now = Date.now();
    if (!firstSeen.has(hit.el)) firstSeen.set(hit.el, now);
    if (lastTextOf.get(hit.el) !== undefined && lastTextOf.get(hit.el) !== text && armedAt) grewAfterArm.add(hit.el);
    lastTextOf.set(hit.el, text);
    if (!armedAt || (firstSeen.get(hit.el) < armedAt && !grewAfterArm.has(hit.el))) {
      seen.add(id);
      return;
    }
    // Still streaming: running now would execute half an answer, and the rest
    // again once it grows. Wait for the stop button to go and the text to settle.
    if (P.isGenerating(document) || text !== pendingText) {
      pendingText = text;
      return;
    }
    seen.add(id);
    if (seen.size > seenLimit) seen = new Set([...seen].slice(-seenLimit));
    let calls = P.collectToolCalls(document);
    const keys = calls.map(P.callKey);
    if (lastRun && lastRun.el === hit.el && lastRun.keys.every((k, i) => keys[i] === k)) {
      calls = calls.slice(lastRun.keys.length); // same answer grew: only the new calls
    }
    if (!calls.length) return;
    lastRun = { el: hit.el, keys };
    log(`новый ответ: ${calls.length} вызов(а)`);
    await run(calls);
  }

  $('askmode').addEventListener('change', () => {
    $('nomodals').dispatchEvent(new Event('change'));
  });

  $('nomodals').addEventListener('change', async () => {
    const mode = $('nomodals').checked ? 'auto' : 'ask';
    try {
      await chrome.runtime.sendMessage({ type: 'set_mode', mode });
      log(mode === 'auto' ? 'подтверждения выключены' : 'каждое действие — с подтверждением', 'ok');
    } catch (err) {
      log('режим не сохранён: ' + err.message, 'err');
    }
  });

  $('auto').addEventListener('change', () => {
    try { localStorage.setItem(autoKey, $('auto').checked ? '1' : '0'); } catch { /* ignore */ }
    stateEl.textContent = $('auto').checked ? 'слежу за чатом' : 'авто выключено';
    $('prompt').classList.toggle('hide', chatConnected());
  });

  $('chips').addEventListener('change', () => {
    try { localStorage.setItem(chipsKey, $('chips').checked ? '1' : '0'); } catch { /* ignore */ }
    chipsFusedWarned = false;
    if (CH) CH.setEnabled($('chips').checked, document);
    log($('chips').checked ? 'большие блоки снова сворачиваются' : 'все блоки развёрнуты');
    if ($('chips').checked) queueChips();
  });

  // The chat rewrites its DOM constantly — fold new blocks as they appear.
  try {
    const chipObserver = new MutationObserver(() => queueChips());
    chipObserver.observe(document.documentElement, { childList: true, subtree: true });
  } catch { /* MutationObserver is everywhere in practice */ }

  setInterval(() => { tick().catch(() => {}); chipsSweep(); }, 1200);

  async function toolList() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'bridge_tools' });
      if (res && Array.isArray(res.tools) && res.tools.length) {
        return { tools: res.tools, source: res.source || 'bridge' };
      }
    } catch { /* worker asleep or bridge gone */ }
    return { tools: [], source: 'none' };
  }

  $('prompt').addEventListener('click', async () => {
    const { tools, source } = await toolList();
    const text = P.protocolPrompt(tools);
    if (putIntoChat(text)) {
      await sendWhenReady();
      $('prompt').classList.add('hide');
      log(tools.length
        ? `чат подключён: ${tools.length} инструментов (${source === 'bridge' ? 'от моста' : 'локальный список'}). Теперь просто напишите задачу.`
        : 'инструкция отправлена без списка — расширение не ответило', tools.length ? 'ok' : 'err');
    } else {
      log('не нашёл поле ввода чата', 'err');
    }
  });

  function togglePop(open) {
    const want = open == null ? $('pop').classList.contains('hide') : open;
    $('pop').classList.toggle('hide', !want);
    $('more').classList.toggle('on', want);
    $('more').setAttribute('aria-expanded', String(want));
    if (want) { unseen = 0; $('count').classList.add('hide'); }
  }
  $('more').addEventListener('click', () => togglePop());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') togglePop(false); });

  // Рамка поля ввода чата: поднимаемся от редактора, пока блок ещё «размером с
  // поле ввода» — так полоса ложится ровно по его ширине на любом сайте.
  function composerFrame() {
    const input = inputBox();
    if (!input) return null;
    let el = input;
    for (let i = 0; i < 8 && el.parentElement; i += 1) {
      const p = el.parentElement;
      const r = p.getBoundingClientRect();
      if (!r.width || r.height > window.innerHeight * 0.45 || r.width > window.innerWidth * 0.96) break;
      el = p;
    }
    return el;
  }

  // Полоса живёт в своём shadow DOM (в чужое дерево React/Angular её не
  // вставляем), но каждый кадр прилипает к верхнему краю поля ввода.
  let padded = null;
  let padBase = 0;
  let padInline = '';
  function unpad() {
    try { padded.style.paddingTop = padInline; } catch { /* node gone */ }
    padded = null;
  }

  function placeBar() {
    if (!document.defaultView) return; // page torn down
    requestAnimationFrame(placeBar);
    if (!host.isConnected) document.documentElement.appendChild(host);
    const bar = $('bar');
    const frame = composerFrame();
    if (padded && padded !== frame) unpad();
    const r = frame && frame.getBoundingClientRect();
    if (r && r.width > 200) {
      // Как anchored-режим Studio Agent: полоса сидит ВНУТРИ рамки поля ввода,
      // а рамка получает отступ сверху на её высоту — страница ничего не теряет
      // под полосой, и в чужое дерево React/Angular мы не вставляемся.
      const h = bar.offsetHeight || 36;
      if (padded !== frame) {
        padded = frame;
        padBase = parseFloat(getComputedStyle(frame).paddingTop) || 0;
        padInline = frame.style.paddingTop;
      }
      const want = Math.round(padBase + h + 6) + 'px';
      if (frame.style.paddingTop !== want) frame.style.paddingTop = want;
      bar.classList.add('inside');
      bar.style.left = Math.round(r.left + 6) + 'px';
      bar.style.width = Math.round(r.width - 12) + 'px';
      bar.style.right = '';
      bar.style.bottom = '';
      bar.style.top = Math.round(r.top + padBase / 2 + 3) + 'px';
    } else {
      // No chat composer (login, bot check, error page): stay out of the way
      // instead of floating over somebody else's buttons.
      bar.style.display = 'none';
      $('pop').classList.add('hide');
      return;
    }
    bar.style.display = '';
    const b = bar.getBoundingClientRect();
    const pop = $('pop');
    pop.style.right = Math.round(Math.max(8, window.innerWidth - b.right)) + 'px';
    pop.style.bottom = Math.round(window.innerHeight - b.top + 6) + 'px';
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(placeBar);
  // Чат, где инструкция уже есть, второй раз подключать не нужно.
  if (chatConnected()) $('prompt').classList.add('hide');

  /* ------------------------------------------------- chat modes (sites) */

  // Чаты с режимами (Arena: Chat / Battle / Side by Side / Agent, Code, Search,
  // Image). Агент работает только в обычном чате с одной моделью — логика
  // взята из провайдера Arena в Studio Agent.
  const ARENA = /(^|\.)arena\.ai$/.test(location.hostname);
  const MODE_RE = /\b(direct|chat|battle|agent|side by side)\b/i;
  const OK_MODES = new Set(['direct', 'chat']);
  const BATTLE_PICK = {
    A: /^\s*(?:←\s*)?(?:[aа] лучше|a is better|continue with a|continuer avec a|продолжить с [aа])/i,
    B: /^\s*(?:[bв] лучше|b is better|continue with b|continuer avec b|продолжить с [bв])/i
  };

  /** Which A/B candidate the agent acted on: the vote must keep that model. */
  function executedSide() {
    let el = lastRun && lastRun.el;
    for (let k = 0; el && k < 8; k += 1, el = el.parentElement) {
      const head = String(el.textContent || '').trim().slice(0, 40);
      if (/^(?:ассистент|assistant)\s*[bв]\b/i.test(head)) return 'B';
      if (/^(?:ассистент|assistant)\s*[aа]\b/i.test(head)) return 'A';
    }
    return 'A';
  }
  let battleAt = 0;
  let modeRestored = false;

  function arenaMode() {
    for (const c of document.querySelectorAll('button[role="combobox"]')) {
      if (!c.offsetParent) continue;
      const m = String(c.textContent || '').toLowerCase().match(MODE_RE);
      if (m) return { el: c, mode: m[1] };
    }
    return null;
  }

  /** A warning for the bar while the chat is in a mode the agent cannot drive, or ''. */
  function modeWarning() {
    if (!ARENA) return '';
    if (/^\/(code|search|image)\//.test(location.pathname)) return 'выключите режим Code/Search/Image — нужен обычный чат';
    const m = arenaMode();
    return m && !OK_MODES.has(m.mode) ? 'переключите режим на Chat (одна модель)' : '';
  }

  function siteModes() {
    if (!ARENA) return;
    // One time per page: put the mode back to Chat if Arena opened in Battle.
    if (!modeRestored) {
      const m = arenaMode();
      if (m) {
        modeRestored = true;
        if (!OK_MODES.has(m.mode)) {
          if (m.el.getAttribute('aria-expanded') !== 'true') m.el.click();
          setTimeout(() => {
            const opt = [...document.querySelectorAll('[role="option"]')]
              .find((o) => o.offsetParent && /^\s*(?:direct|chat)/i.test(o.textContent || ''));
            if (opt) { opt.click(); log('Arena: режим переключён на Chat', 'ok'); }
            else if (m.el.getAttribute('aria-expanded') === 'true') m.el.click();
          }, 400);
        }
      }
    }
  }

  // Arena sometimes answers with two anonymous models (A/B) to rank them and
  // will not take the next message until one is picked. Pick the candidate
  // whose actions ran, so the chat keeps that model. Only called when a send
  // is stuck — never as a side effect of reading the page.
  function voteBattle() {
    if (!ARENA || Date.now() - battleAt < 6000) return false;
    const side = executedSide();
    for (const btn of document.querySelectorAll('button')) {
      if (!btn.offsetParent || btn.disabled || host.contains(btn)) continue;
      if (BATTLE_PICK[side].test(btn.textContent || '') || BATTLE_PICK[side].test(btn.getAttribute('aria-label') || '')) {
        battleAt = Date.now();
        btn.click();
        log('Arena: выбран ответ ' + side + ' — тот, чьи действия выполнены', 'ok');
        return true;
      }
    }
    return false;
  }

  /* ------------------------------------------- autonomous first message */

  // Пользователь ничего не подключает: первое сообщение в чате, где ещё нет
  // инструкции, уходит вместе с ней — модель сразу знает, как управлять браузером.
  const SEND_BUTTONS = 'button[data-testid="send-button"], button[data-testid="composer-send-button"], '
    + 'button[aria-label*="Send"], button[aria-label*="Отправ"], button[type="submit"]';
  let bootstrapping = false;

  // Only the conversation counts: a sidebar title of an old chat that starts
  // with the instruction (Arena, Gemini history) is not this chat.
  function chatConnected() {
    const MARK = 'расширение Browser Agent';
    // Chat history lives in links and sidebars (nav, aside, shadcn data-sidebar).
    const SIDE = 'nav, aside, a, [role="navigation"], [role="complementary"], [data-sidebar]';
    const count = (t) => String(t || '').split(MARK).length - 1;
    const total = count(document.body && document.body.textContent);
    if (!total) return false;
    let aside = 0;
    for (const el of document.querySelectorAll(SIDE)) {
      if (!el.parentElement || !el.parentElement.closest(SIDE)) aside += count(el.textContent);
    }
    return total > aside;
  }

  function bootstrapSend(e) {
    if (!e.isTrusted || bootstrapping || busy || takeover || !$('auto').checked || chatConnected()) return;
    const el = inputBox();
    if (!el) return;
    const text = String((el.value != null ? el.value : el.innerText) || '').trim();
    if (!text) return;
    // Synchronously, before the site's own handler sends the bare text.
    e.preventDefault();
    e.stopImmediatePropagation();
    bootstrapping = true;
    (async () => {
      try {
        const { tools } = await toolList();
        if (putIntoChat(P.protocolPrompt(tools) + '\n\nЗадача: ' + text)) {
          await sendWhenReady();
          log('чат подключён к браузеру автоматически', 'ok');
        }
      } finally {
        setTimeout(() => { bootstrapping = false; }, 1500);
      }
    })();
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    const el = inputBox();
    if (el && (e.target === el || el.contains(e.target))) { arm(); bootstrapSend(e); }
  }, true);
  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('button') : null;
    if (b && !host.contains(b) && b.matches(SEND_BUTTONS)) { arm(); bootstrapSend(e); }
  }, true);

  document.documentElement.appendChild(host);
})();
