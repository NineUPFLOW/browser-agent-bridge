/* Browser Agent — боковая панель в духе Claude in Chrome.
   Вы пишете задачу → она уходит в открытый чат («мозг») → воркер крутит
   цикл: прочитать ответ, выполнить вызовы инструментов на странице цели,
   отправить результат обратно в чат. Работает через runtime-сообщения;
   мост (WebSocket) — необязательный бонус для CLI/MCP. */

(() => {
  const $ = (id) => document.getElementById(id);

  const TOOL_SAMPLES = [
    ['read_page', '{"detail": "full", "tabs": [{"tabId": 0, "selector": "main"}]}'],
    ['click', '{"selector": "button.submit"}'],
    ['type', '{"selector": "input.search", "text": "ноутбук"}', '{"text": "ноутбук"}'],
    ['screenshot', '{}', '{"target": "viewport"}'],
    ['eval', '{"expression": "document.title"}'],
    ['tabs_list', '{}'],
    ['computer', '{"action": "scroll", "direction": "down", "amount": 800}'],
    ['hover', '{"selector": "nav a.docs"}']
  ];

  const ctx = { port: null, requestId: 0, state: null, connected: false, warned: false };
  const waiters = new Map();   // requestId -> {resolve, reject}
  let retryDelay = 300;
  let transcriptRendered = 0;  // сколько записей task.log уже нарисовано
  let renderedTaskId = null;

  /* ------------------------------------------------------------ связи */

  function connectPort() {
    try {
      ctx.port = chrome.runtime.connect({ name: 'panel' });
    } catch (err) {
      onPortError(err);
      return;
    }
    retryDelay = 300;
    ctx.port.onMessage.addListener((msg) => {
      retryDelay = 300;
      if (!msg) return;
      if (msg.type === 'state') {
        ctx.state = msg.state;
        render();
      } else if (msg.type === 'tool_result') {
        const waiter = waiters.get(msg.requestId);
        if (waiter) {
          waiters.delete(msg.requestId);
          if (msg.ok) waiter.resolve(msg.result);
          else {
            const err = new Error(msg.error && msg.error.message || 'отказ моста');
            if (msg.error && msg.error.code) err.code = msg.error.code;
            waiter.reject(err);
          }
        }
      } else if (msg.type === 'task_event') {
        // полный state придёт сразу за событием — просто перерисуем ленту
        if (ctx.state && ctx.state.task) {
          appendTranscriptEntries(ctx.state.task.log, false);
        }
      }
    });
    ctx.port.onDisconnect.addListener(() => {
      ctx.port = null;
      onPortError(chrome.runtime.lastError || new Error('порт закрыт'));
    });
  }

  function onPortError(err) {
    // Пока worker не отвечает, панель всё равно работает: сообщения идут через
    // runtime.sendMessage (см. callTool/postTask).
    if (!ctx.warned) {
      ctx.warned = true;
      setStatus('откройте вкладку заново', '');
    }
    setTimeout(connectPort, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 15000);
  }

  function portCall(msg) {
    return new Promise((resolve, reject) => {
      if (!ctx.port) {
        reject(new Error('воркер не отвечает'));
        return;
      }
      const requestId = ++ctx.requestId;
      waiters.set(requestId, { resolve, reject });
      ctx.port.postMessage({ ...msg, requestId });
    });
  }

  function callTool(name, args) {
    return portCall({ type: 'run_tool', name, args });
  }

  function sendMessage(msg) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          const lastErr = chrome.runtime.lastError;
          if (lastErr) {
            reject(new Error(lastErr.message));
            return;
          }
          resolve(res);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  function postTask(type, payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type, ...payload }, (res) => {
        const lastErr = chrome.runtime.lastError;
        if (lastErr) {
          reject(new Error(lastErr.message));
          return;
        }
        if (!res || res.ok === false) {
          const error = (res && res.error) || { message: 'воркер не отвечает' };
          reject(Object.assign(new Error(error.message || 'отказ'), error));
          return;
        }
        resolve(res);
      });
    });
  }

  /* ------------------------------------------------------------- рендер */

  function setStatus(text, cls) {
    $('statusText').textContent = text;
    $('dot').className = 'dot' + (cls ? ' ' + cls : '');
  }

  function render() {
    const s = ctx.state;
    if (!s) return;
    renderStatus(s);
    renderApprovals(s);
    renderTranscript(s);
    renderPickers();
    renderSettings(s);
    scheduleTabsRefresh();
  }

  function renderStatus(s) {
    const task = s.task;
    const busy = !!(task && task.status === 'running');
    const st = $('dot');
    if (s.paused) {
      setStatus('пауза', '');
      return;
    }
    if (busy) {
      const last = task.log && task.log[task.log.length - 1];
      const label = last && last.kind === 'tool_start'
        ? stepLabel(last.name || last.tool)
        : (last && last.kind === 'assistant' ? 'думаю…' : 'выполняю задачу…');
      setStatus(label, 'busy');
      st.className = 'dot busy';
      return;
    }
    if (!s.cdp) {
      setStatus('нужно разрешение', '');
      return;
    }
    if (s.connected) {
      setStatus('мост подключён', 'on');
      return;
    }
    setStatus('работаю в браузере', 'on');
  }

  function renderApprovals(s) {
    const host = $('approvals');
    const active = new Set();
    for (const a of s.approvals || []) {
      active.add(a.id);
      let row = $('ap-' + a.id);
      if (!row) {
        row = document.createElement('div');
        row.className = 'approval';
        row.id = 'ap-' + a.id;
        row.innerHTML =
          '<h3>Нужно разрешение</h3>' +
          '<p class="what"></p>' +
          '<p class="args"></p>' +
          '<div class="row">' +
          '<button data-d="allow">Разрешить</button>' +
          '<button data-d="always">Разрешить всё</button>' +
          '<button data-d="deny">Отклонить</button>' +
          '</div>';
        row.querySelector('.what').textContent = a.tool + ' на ' + a.host;
        row.querySelector('.args').textContent = shortArgs(a.args);
        row.addEventListener('click', async (e) => {
          const btn = e.target.closest('button');
          if (!btn) return;
          const decision = btn.dataset.d;
          btn.disabled = true;
          try {
            await sendMessage({ type: 'approve', id: a.id, decision });
          } catch {
            row.querySelector('.what').textContent = 'воркер не отвечает — откройте вкладку заново';
            btn.disabled = false;
          }
          row.remove();
        });
        host.appendChild(row);
      }
    }
    for (const el of [...host.children]) {
      const id = el.id.slice(3);
      if (!active.has(id)) el.remove();
    }
  }

  function renderTranscript(s) {
    const task = s.task;
    const host = $('transcript');
    const empty = $('transcriptEmpty');
    const meta = $('transcriptMeta');

    if (!task || !task.log || task.log.length === 0) {
      if (renderedTaskId !== null) {
        host.innerHTML = '';
        host.appendChild(empty);
        transcriptRendered = 0;
        renderedTaskId = null;
      }
      meta.textContent = '';
      return;
    }
    if (renderedTaskId !== task.id) {
      host.innerHTML = '';
      transcriptRendered = 0;
      renderedTaskId = task.id;
    }
    if (task.log.length < transcriptRendered) {
      host.innerHTML = '';
      transcriptRendered = 0;
    }
    appendTranscriptEntries(task.log, true);

    const metaBits = [];
    if (task.round > 0) metaBits.push('шаг ' + task.round);
    if (task.status === 'done') metaBits.push('готово');
    if (task.status === 'stopped') metaBits.push('остановлено');
    if (task.status === 'error') metaBits.push('ошибка');
    meta.textContent = metaBits.join(' · ');
  }

  function appendTranscriptEntries(log, autoscroll) {
    const host = $('transcript');
    const empty = $('transcriptEmpty');
    if (!log) return;
    if (empty && empty.parentNode === host && log.length > 0) empty.remove();

    let nearBottom = true;
    if (host.scrollHeight - host.scrollTop - host.clientHeight < 80) nearBottom = true;

    for (let i = transcriptRendered; i < log.length; i += 1) {
      const node = entryNode(log[i]);
      // Строка «думаю» одна и всегда последняя; шаг заменяет свой «выполняю».
      for (const old of host.querySelectorAll('.thinking')) old.remove();
      if (!node) continue;
      const prev = node.id && document.getElementById(node.id);
      if (prev) prev.replaceWith(node);
      else host.appendChild(node);
    }
    transcriptRendered = Math.max(transcriptRendered, log.length);

    if (autoscroll !== false && nearBottom) {
      host.scrollTop = host.scrollHeight;
    }
  }

  // Человеческие подписи шагов — как «Navigated», «Clicked» в Claude in Chrome.
  const STEP = {
    read_page: ['Читаю страницу', 'M4 5h16M4 10h16M4 15h10'],
    get_page_text: ['Читаю текст', 'M4 5h16M4 10h16M4 15h10'],
    find: ['Ищу на странице', 'M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14zM20 20l-4-4'],
    navigate: ['Перехожу', 'M5 12h14M13 6l6 6-6 6'],
    tabs_create: ['Открываю вкладку', 'M12 5v14M5 12h14'],
    tab_open: ['Открываю вкладку', 'M12 5v14M5 12h14'],
    tabs_select: ['Переключаю вкладку', 'M4 7h16M4 17h16'],
    tabs_close: ['Закрываю вкладку', 'M6 6l12 12M18 6L6 18'],
    click: ['Нажимаю', 'M9 9l10 4-4 2-2 4z'],
    computer: ['Действую мышью', 'M9 9l10 4-4 2-2 4z'],
    type: ['Ввожу текст', 'M4 7V5h16v2M12 5v14M9 19h6'],
    form_input: ['Заполняю поле', 'M4 7V5h16v2M12 5v14M9 19h6'],
    press_key: ['Нажимаю клавишу', 'M3 7h18v10H3zM7 11h1M11 11h1M15 11h2M8 14h8'],
    scroll: ['Листаю', 'M12 5v14M7 14l5 5 5-5'],
    screenshot: ['Делаю снимок', 'M4 8h3l2-3h6l2 3h3v11H4zM12 16a3 3 0 1 0 0-6 3 3 0 0 0 0 6z'],
    zoom: ['Приближаю', 'M11 18a7 7 0 1 1 0-14 7 7 0 0 1 0 14zM20 20l-4-4M11 8v6M8 11h6'],
    wait_for: ['Жду', 'M12 7v5l3 2M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18z'],
    hover: ['Навожу курсор', 'M9 9l10 4-4 2-2 4z']
  };
  const DEFAULT_PATH = 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z';
  function stepLabel(name) {
    return STEP[name] ? STEP[name][0] : (name ? String(name) : 'Выполняю');
  }

  // Ответ чата без служебных блоков вызовов: их показывают строки шагов.
  function proseOf(text) {
    return String(text || '')
      .replace(/```[\w-]*\s*\n[\s\S]*?```/g, (block) => (/"tool"\s*:/.test(block) ? '' : block))
      .replace(/<browser-tool>[\s\S]*?<\/browser-tool>/g, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function stepNode(e, state) {
    const name = e.name || e.tool;
    const el = document.createElement('div');
    el.className = 'step ' + state;
    el.id = 'tc-' + e.id;
    el.innerHTML = '<span class="ic"><svg viewBox="0 0 24 24" aria-hidden="true"><path></path></svg></span>'
      + '<span class="label"></span><span class="detail"></span><span class="ms"></span>';
    el.querySelector('path').setAttribute('d', STEP[name] ? STEP[name][1] : DEFAULT_PATH);
    el.querySelector('.label').textContent = stepLabel(name);
    return el;
  }

  function entryNode(e) {
    if (e.kind === 'user') {
      return msgNode('user', 'Задача', e.text);
    }
    if (e.kind === 'assistant') {
      const prose = proseOf(e.text);
      if (!prose) return null; // ответ из одних вызовов — его покажут шаги
      return msgNode('assistant', 'Чат', prose);
    }
    if (e.kind === 'error') {
      return msgNode('error', 'Ошибка', e.text);
    }
    if (e.kind === 'status') {
      const el = document.createElement('div');
      // «Шаг N: жду ответ чата…» — живая строка «думаю», а не лента статусов.
      const live = /жду|возвращаю/i.test(e.text || '');
      el.className = live ? 'sys thinking' : 'sys';
      el.textContent = /жду/i.test(e.text || '') ? 'Думаю…' : e.text;
      return el;
    }
    if (e.kind === 'tool_start') {
      const el = stepNode(e, 'run');
      el.querySelector('.detail').textContent = argsText(e.args);
      return el;
    }
    if (e.kind === 'tool_end') {
      const el = stepNode(e, e.ok ? 'ok' : 'fail');
      const prev = document.getElementById('tc-' + e.id);
      el.querySelector('.detail').textContent = e.ok
        ? (prev ? prev.querySelector('.detail').textContent : '')
        : String(e.error || 'ошибка');
      const ms = e.ms != null ? e.ms : e.durationMs;
      el.querySelector('.ms').textContent = ms == null ? ''
        : (ms >= 1000 ? (ms / 1000).toFixed(1) + ' с' : Math.round(ms) + ' мс');
      return el;
    }
    const el = document.createElement('div');
    el.className = 'sys';
    el.textContent = e.text || e.tool || '';
    return el;
  }

  function msgNode(cls, who, text) {
    const el = document.createElement('div');
    el.className = 'msg ' + cls;
    const w = document.createElement('div');
    w.className = 'who';
    w.textContent = who;
    const b = document.createElement('div');
    b.className = 'body';
    b.textContent = text;
    el.append(w, b);
    return el;
  }

  // Самое говорящее из аргументов: адрес, текст, ref — без JSON-шума.
  function argsText(args) {
    if (!args || typeof args !== 'object') return '';
    const v = args.url || args.text || args.query || args.key || args.ref || args.selector || args.action || args.direction;
    return v != null ? String(v).slice(0, 120) : '';
  }

  function shortArgs(args) {
    if (args == null) return '';
    let text = typeof args === 'string' ? args : JSON.stringify(args);
    if (text.length > 80) text = text.slice(0, 80) + '…';
    return text;
  }

  /* ------------------------------------------------------- выбор вкладок */

  function renderPickers() {
    fillSelect($('brains'), ctx.brains || [], 'нет открытых чатов');
    fillSelect($('targets'), ctx.targets || [], 'откройте любую страницу');
    const showOnboarding = (ctx.brains || []).length === 0;
    $('onboarding').classList.toggle('hidden', !showOnboarding);
  }

  const SITES = {
    'chatgpt.com': 'ChatGPT', 'chat.openai.com': 'ChatGPT', 'claude.ai': 'Claude', 'gemini.google.com': 'Gemini',
    'aistudio.google.com': 'AI Studio', 'chat.deepseek.com': 'DeepSeek', 'chat.qwen.ai': 'Qwen', 'grok.com': 'Grok',
    'copilot.microsoft.com': 'Copilot', 'www.perplexity.ai': 'Perplexity', 'chat.mistral.ai': 'Mistral',
    'kimi.ai': 'Kimi', 'www.kimi.ai': 'Kimi', 'chat.z.ai': 'GLM', 'arena.ai': 'Arena', 'poe.com': 'Poe', 't3.chat': 'T3 Chat'
  };
  function siteLabel(t) {
    let host = '';
    try { host = new URL(t.url).hostname; } catch { /* chrome:// и т.п. */ }
    const site = SITES[host] || host.replace(/^www\./, '');
    const title = (t.title || '').slice(0, 40);
    if (site && title && !title.toLowerCase().includes(site.toLowerCase())) return site + ' — ' + title;
    return title || site || t.url;
  }

  function fillSelect(sel, tabs, emptyLabel) {
    if (!sel) return;
    const prev = Number(sel.value) || null;
    sel.innerHTML = '';
    if (!tabs.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = emptyLabel;
      sel.appendChild(opt);
      return;
    }
    for (const t of tabs) {
      const opt = document.createElement('option');
      opt.value = String(t.tabId);
      opt.textContent = siteLabel(t);
      sel.appendChild(opt);
    }
    // Как Claude in Chrome: агент следует за текущей вкладкой, пока вы сами
    // не выбрали другую в списке.
    const want = (sel.dataset.manual && tabs.find((t) => t.tabId === prev))
      || tabs.find((t) => t.active) || tabs.find((t) => t.tabId === prev) || tabs[0];
    sel.value = String(want.tabId);
  }

  let tabsRefreshTimer = null;
  function scheduleTabsRefresh() {
    // во время задачи список вкладок не меняется — не дёргаем tabs.query
    if (tabsRefreshTimer) return;
    if (ctx.state && ctx.state.task && ctx.state.task.status === 'running') return;
    tabsRefreshTimer = setTimeout(() => {
      tabsRefreshTimer = null;
      refreshTabs();
    }, 400);
  }

  async function refreshTabs() {
    try {
      const res = await sendMessage({ type: 'task_tabs' });
      if (res && res.ok) {
        ctx.brains = res.brains || [];
        ctx.targets = res.targets || [];
        renderPickers();
      }
    } catch {
      /* worker поднимется — renderStatus скажет */
    }
  }

  /* ------------------------------------------------------------ настройки */

  function renderSettings(s) {
    $('mode').value = s.settings.mode;
    $('allowEval').checked = !!s.settings.allowEval;
    $('badge').checked = !!s.settings.badge;
    if (document.activeElement !== $('blockedHosts')) {
      $('blockedHosts').value = (s.settings.blockedHosts || []).join('\n');
    }
    $('btnPause').textContent = s.paused ? '▶' : '⏸';
    $('btnPause').title = s.paused ? 'Возобновить агента' : 'Остановить агента';
    const status = $('cdpHint');
    status.textContent = s.cdp
      ? 'Отладка страниц включена.'
      : 'Отладка страниц (CDP) даёт настоящие события мыши и клавиатуры, полные скриншоты и обход CSP. Chrome покажет предупреждение о подключении отладчика.';
    status.style.color = s.cdp ? 'var(--ok)' : '';
    if (s.version) $('version').textContent = 'v' + s.version;
  }

  async function loadLocal() {
    const data = await chrome.storage.local.get(['toolsAllowed']);
    const allowed = Array.isArray(data.toolsAllowed) ? data.toolsAllowed : null;
    if (allowed && allowed.length) {
      const set = new Set(allowed);
      $('toolName').innerHTML = '';
      for (const [name] of TOOL_SAMPLES) {
        if (!set.has(name)) continue;
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        $('toolName').appendChild(opt);
      }
    }
    if (!$('toolName').options.length) {
      for (const [name] of TOOL_SAMPLES) {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        $('toolName').appendChild(opt);
      }
    }
    onToolChange();
  }

  function onToolChange() {
    const sample = TOOL_SAMPLES.find(([name]) => name === $('toolName').value);
    $('toolArgs').value = sample ? sample[1] : '{}';
  }

  async function saveSettings() {
    const hosts = $('blockedHosts').value
      .split('\n')
      .map((h) => h.trim())
      .filter(Boolean);
    const res = await sendMessage({
      type: 'set_settings',
      patch: {
        mode: $('mode').value,
        allowEval: $('allowEval').checked,
        badge: $('badge').checked,
        blockedHosts: hosts
      }
    });
    if (!res.ok) {
      $('cdpHint').textContent = 'Не удалось сохранить: ' + (res.error || 'нет воркера');
      return;
    }
    await chrome.storage.local.set({
      toolsAllowed: ctx.state && Array.isArray(ctx.state.activeTools) ? ctx.state.activeTools : null
    });
    $('cdpHint').textContent = 'Сохранено.';
    setTimeout(render, 1200);
  }

  /* -------------------------------------------------------- задача из UI */

  async function sendTask() {
    const text = $('composer').value.trim();
    if (!text) return;
    const brainTabId = Number($('brains').value) || null;
    const targetTabId = Number($('targets').value) || null;
    $('btnSend').disabled = true;
    $('btnStop').classList.remove('hidden');
    try {
      const res = await postTask('task_start', { text, brainTabId, targetTabId });
      // task_start подтверждён — дальше события пойдут через state/task_event
      if (res && res.task) {
        ctx.state = { ...ctx.state, task: res.task };
        render();
      }
      $('composer').value = '';
    } catch (err) {
      showLocalError(errMessage(err));
    } finally {
      $('btnSend').disabled = false;
      if (!(ctx.state && ctx.state.task && ctx.state.task.status === 'running')) {
        $('btnStop').classList.add('hidden');
      }
    }
  }

  function showLocalError(text) {
    const host = $('transcript');
    const empty = $('transcriptEmpty');
    if (empty) empty.remove();
    host.appendChild(msgNode('error', 'Ошибка', text));
    host.scrollTop = host.scrollHeight;
  }

  async function stopTask() {
    $('btnStop').disabled = true;
    try {
      await postTask('task_stop', {});
    } catch {
      /* и так остановится */
    }
    $('btnStop').disabled = false;
    $('btnStop').classList.add('hidden');
  }

  function errMessage(err) {
    const code = err && err.code;
    const map = {
      NO_BRAIN: 'Откройте чат (ChatGPT, Claude, Gemini, OpenHands…) во вкладке — он станет «мозгом».',
      NO_TARGET: 'Откройте страницу, которой нужно управлять.',
      TASK_BUSY: 'Задача уже выполняется. Дождитесь конца или нажмите «Стоп».',
      EMPTY_TASK: 'Напишите, что нужно сделать.',
      TASK_TOO_LONG: 'Цикл превысил лимит шагов (20).',
      BRAIN_TIMEOUT: 'Чат не ответил за 2 минуты — возможно, он показывает капчу или требует клика.',
      BRAIN_GONE: 'Вкладка чата закрылась.',
      BRAIN_UNAVAILABLE: 'Страница чата не отвечает — откройте её заново.',
      CONTENT_UNAVAILABLE: 'Не удалось достучаться до страницы — откройте её заново.'
    };
    if (code && map[code]) return map[code];
    return (err && err.message) || String(err);
  }

  /* --------------------------------------------------------------- старт */

  function fillToolSamples() {
    // TOOL_SAMPLES — контракт: имена должны совпадать с HANDLERS воркера
    if ($('toolName').options.length) return;
    for (const [name] of TOOL_SAMPLES) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      $('toolName').appendChild(opt);
    }
  }

  connectPort();
  fillToolSamples();
  loadLocal();
  refreshTabs();
  chrome.runtime.sendMessage({ type: 'get_state' }, (res) => {
    if (chrome.runtime.lastError || !res || !res.state) return;
    ctx.state = res.state;
    render();
  });

  $('btnSend').addEventListener('click', sendTask);
  $('btnStop').addEventListener('click', stopTask);
  $('composer').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendTask();
    }
  });
  $('btnRefreshTabs').addEventListener('click', refreshTabs);
  $('brains').addEventListener('change', () => { $('brains').dataset.manual = '1'; });
  $('targets').addEventListener('change', () => { $('targets').dataset.manual = '1'; });
  $('btnPause').addEventListener('click', async () => {
    const next = !(ctx.state && ctx.state.paused);
    const res = await sendMessage({ type: 'set_settings', patch: { paused: next } });
    if (res.ok) {
      ctx.state = { ...ctx.state, paused: next };
      render();
    }
  });
  $('btnSettings').addEventListener('click', () => {
    $('settings').classList.toggle('hidden');
  });
  $('btnSave').addEventListener('click', saveSettings);
  $('btnCdp').addEventListener('click', async () => {
    try {
      const res = await sendMessage({ type: 'request_debugger' });
      $('cdpHint').textContent = res && res.ok
        ? 'Отладка страниц включена.'
        : (res && res.opened ? 'Откройте страницу с кнопкой разрешения.' : 'Отладка не разрешена.');
    } catch (err) {
      $('cdpHint').textContent = 'CDP: ' + errMessage(err);
    }
  });
  $('toolName').addEventListener('change', onToolChange);
  $('btnRun').addEventListener('click', async () => {
    const name = $('toolName').value;
    const args = JSON.parse($('toolArgs').value || '{}');
    $('btnRun').disabled = true;
    try {
      const out = await callTool(name, args);
      $('toolOut').classList.remove('hidden');
      $('toolOut').textContent = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
    } catch (err) {
      $('toolOut').classList.remove('hidden');
      $('toolOut').textContent = 'Ошибка: ' + errMessage(err);
    } finally {
      $('btnRun').disabled = false;
    }
  });
})();
