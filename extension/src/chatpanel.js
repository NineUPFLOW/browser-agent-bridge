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

  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .wrap {
        position: fixed; right: 16px; bottom: 96px; z-index: 2147483646; width: 300px;
        font: 13px/1.45 -apple-system, "Segoe UI", Roboto, sans-serif; color: #e6edf7;
        background: #0f1621; border: 1px solid #243044; border-radius: 12px;
        box-shadow: 0 12px 32px rgba(0,0,0,.45); overflow: hidden;
      }
      .head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; background: #131c2a; }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #f87171; flex: 0 0 auto; }
      .dot.on { background: #34d399; box-shadow: 0 0 8px rgba(52, 211, 153, 0.7); }
      .dot.busy { background: #fbbf24; box-shadow: 0 0 8px rgba(251, 191, 36, 0.7); }
      .title { font-weight: 600; font-size: 13px; }
      .state { margin-left: auto; font-size: 11.5px; color: #8b9bb4; }
      .body { padding: 10px 12px 12px; }
      button {
        width: 100%; padding: 8px 10px; margin-bottom: 6px; border: 1px solid #2b3a52; border-radius: 8px;
        background: #1b2637; color: #dbe6f5; font: inherit; cursor: pointer; text-align: left;
      }
      button:hover { background: #223049; }
      button.primary { background: #2563eb; border-color: #2563eb; color: #fff; font-weight: 600; }
      button:disabled { opacity: .5; cursor: default; }
      .row { display: flex; align-items: center; gap: 6px; margin-top: 4px; font-size: 11.5px; color: #8b9bb4; }
      .log { max-height: 132px; overflow: auto; margin-top: 8px; font-size: 11.5px; color: #9aa9c1; }
      .log div { padding: 2px 0; border-bottom: 1px solid #1a2434; }
      .ok { color: #34d399; }
      .err { color: #f87171; }
      .hide { display: none; }
      .approve { margin-top: 6px; }
      .approve .ask {
        margin-top: 6px; padding: 8px 10px; border: 1px solid #7c5a12; border-radius: 8px;
        background: #2a2010; color: #f4d58a; font-size: 11.5px;
      }
      .approve .ask p { margin: 0 0 6px; }
      .approve .row2 { display: flex; gap: 6px; }
      .approve .row2 button { width: auto; margin: 0; padding: 5px 8px; font-size: 11.5px; }
      .approve .allow { background: #166534; border-color: #166534; color: #dcfce7; }
      .approve .deny { background: #3a1d1d; border-color: #5a2b2b; color: #fecaca; }
      .mini { position: fixed; right: 16px; bottom: 96px; z-index: 2147483646; width: 40px; height: 40px;
        border-radius: 50%; background: #2563eb; color: #fff; border: 0; cursor: pointer;
        font: 600 16px/1 -apple-system, "Segoe UI", Roboto, sans-serif; box-shadow: 0 8px 20px rgba(0,0,0,.4); }
    </style>
    <div class="wrap">
      <div class="head">
        <span class="dot" id="dot"></span>
        <span class="title">Browser Agent</span>
        <span class="state" id="state">подключаюсь…</span>
      </div>
      <div class="body">
        <button id="prompt" title="Вставить инструкцию в чат — модель поймёт, как просить браузер">Вставить инструкцию</button>
        <button id="run" class="primary">Выполнить ответ</button>
        <button id="permit" class="hide" title="Нужно для кликов, ввода и точных снимков">Разрешить управление</button>
        <div id="approvals" class="approve"></div>
        <button id="hide">Свернуть</button>
        <div class="row"><label><input type="checkbox" id="auto" checked> автоматически: следить за чатом</label></div>
        <div class="row"><label><input type="checkbox" id="nomodals"> без подтверждений</label></div>
        <div class="row"><label><input type="checkbox" id="chips" checked> сворачивать большие блоки</label></div>
        <div class="log" id="log"></div>
      </div>
    </div>
    <button class="mini hide" id="show" title="Browser Agent">BA</button>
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
    if (next.settings) $('nomodals').checked = next.settings.mode === 'auto';
    renderApprovals(next.approvals || []);
  }

  function renderApprovals(list) {
    const box = $('approvals');
    box.textContent = '';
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
    if (cls) line.className = cls;
    logEl.appendChild(line);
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

  function queueChips() {
    if (chipSweepQueued) return;
    chipSweepQueued = true;
    const run = () => { chipSweepQueued = false; chipsSweep(); };
    // rAF is paused in a hidden tab; the timer fallback keeps working (throttled).
    if (document.hidden) setTimeout(run, 200);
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
      el.focus();
      el.textContent = out;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: out, inputType: 'insertText' }));
      // Lexical/ProseMirror editors keep their own document and may ignore a
      // programmatic textContent write — one execCommand insertText is the
      // fallback their keymap does accept (a single call, not per line).
      const got = (el.innerText || el.textContent || '').trim();
      if (!got && out.trim()) {
        try {
          document.execCommand('insertText', false, out);
          el.dispatchEvent(new InputEvent('input', { bubbles: true, data: out, inputType: 'insertText' }));
        } catch { /* editor refused both paths — the caller logs */ }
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
      'button[type="submit"]',
      'form button:last-of-type'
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
    dotEl.className = 'dot busy';
    $('run').disabled = true;
    inputCover('выполняю ' + calls.length + ' команд(ы)…');

    const results = [];
    let guardNote = '';
    for (let i = 0; i < calls.length; i += 1) {
      const call = calls[i];
      stateEl.textContent = `выполняю ${i + 1}/${calls.length}`;
      log(`→ ${call.tool}`, '');
      let res;
      try {
        res = await callTool(call.tool, call.args);
        const ok = res && res.ok !== false;
        results.push({ tool: call.tool, ok, result: res && res.result, error: res && res.error });
        log(`${ok ? '✓' : '✗'} ${call.tool}${ok ? '' : ': ' + (P.errorText(res && res.error) || 'ошибка')}`, ok ? 'ok' : 'err');
      } catch (err) {
        res = { ok: false, error: P.errorText(err) };
        results.push({ tool: call.tool, ok: false, error: P.errorText(err) });
        log(`✗ ${call.tool}: ${P.errorText(err)}`, 'err');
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
    }
    if (placed && $('auto').checked) {
      pressSend();
    } else if (placed) {
      log('результат в поле ввода — отправьте вручную или включите авто-отправку');
    }
    inputCover(null);
    queueChips();

    applyState({ ready, cdp });
    busy = false;
    $('run').disabled = false;
  }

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
          await new Promise((r) => setTimeout(r, 140));
          pressSend();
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
            const body = (document.body && document.body.innerText) || '';
            const preamble = body.indexOf('расширение Browser Agent') === -1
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
    if (busy || takeover || !$('auto').checked) return;
    if (!$('auto').checked || document.hidden) return;
    const hit = P.lastAssistant(document);
    const text = hit ? hit.text : '';
    if (!text) return;
    const id = P.fingerprint(text);
    if (seen.has(id)) return;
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
      log(tools.length
        ? `инструкция в чате, инструментов: ${tools.length} (${source === 'bridge' ? 'от моста' : 'локальный список'})`
        : 'инструкция в чате без списка — расширение не ответило', tools.length ? 'ok' : 'err');
    }
  });

  $('hide').addEventListener('click', () => {
    shadow.querySelector('.wrap').classList.add('hide');
    $('show').classList.remove('hide');
  });
  $('show').addEventListener('click', () => {
    shadow.querySelector('.wrap').classList.remove('hide');
    $('show').classList.add('hide');
  });

  document.documentElement.appendChild(host);
})();
