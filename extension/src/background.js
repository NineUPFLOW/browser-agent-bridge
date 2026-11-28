/**
 * Service worker: the only place that talks to both the bridge (WebSocket) and
 * the page (content script / CDP). Every tool call passes through here, which is
 * also where the user-approval gate lives.
 */

const DEFAULTS = {
  bridgeUrl: 'ws://127.0.0.1:8765/agent',
  token: '',
  mode: 'ask',            // 'ask' | 'auto'
  paused: false,
  allowEval: true,
  badge: true,
  blockedHosts: []        // e.g. ['bank.example.com']
};

const READONLY = new Set([
  'status', 'tabs_list', 'read_page', 'screenshot', 'find',
  'page_logs', 'downloads', 'wait_for', 'tab_activate', 'tab_open'
]);

const RESTRICTED_URL = /^(chrome|edge|brave|opera|vivaldi|about|devtools|view-source|chrome-extension|moz-extension|chrome-search|chrome-untrusted):/i;
const WEBSTORE = /^https:\/\/chromewebstore\.google\.com\//i;

class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const state = {
  settings: { ...DEFAULTS },
  ws: null,
  connected: false,
  attempt: 0,
  pending: new Map(),
  approvals: new Map(),
  activity: [],
  activeTools: 0,
  lastTabId: null,
  lastError: null,
  cdp: false,
  version: chrome.runtime.getManifest().version
};

const panelPorts = new Set();
const cdpSessions = new Map();

/* ------------------------------------------------------------------ helpers */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function preview(value, max = 300) {
  let s;
  try {
    s = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    s = String(value);
  }
  if (!s) return '';
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function snapshot() {
  return {
    connected: state.connected,
    cdp: state.cdp,
    paused: state.settings.paused,
    settings: { ...state.settings },
    version: state.version,
    activeTools: state.activeTools,
    lastError: state.lastError,
    activity: state.activity.slice(-60),
    approvals: [...state.approvals.values()]
  };
}

function broadcast(msg) {
  for (const port of panelPorts) {
    try { port.postMessage(msg); } catch { /* panel went away */ }
  }
}

function pushState() {
  broadcast({ type: 'state', state: snapshot() });
}

function logActivity(entry) {
  state.activity.push({ id: crypto.randomUUID(), ts: Date.now(), ...entry });
  if (state.activity.length > 200) state.activity.shift();
  broadcast({ type: 'activity', entry: state.activity[state.activity.length - 1] });
}

async function saveSettings() {
  await chrome.storage.local.set({ settings: state.settings });
}

/* -------------------------------------------------------------- connections */

function buildWsUrl() {
  const base = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl).trim();
  const token = (state.settings.token || '').trim();
  try {
    const url = new URL(base);
    if (token && !url.searchParams.get('token')) url.searchParams.set('token', token);
    return url.toString();
  } catch {
    return base;
  }
}

function connect() {
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
  const url = buildWsUrl();
  if (!url) return;

  let ws;
  try {
    ws = new WebSocket(url);
  } catch (err) {
    state.lastError = 'Неверный адрес моста: ' + err.message;
    pushState();
    return;
  }
  state.ws = ws;

  ws.onopen = () => {
    state.connected = true;
    state.attempt = 0;
    state.lastError = null;
    Promise.resolve(chrome.action.setBadgeText({ text: '' })).catch(() => {});
    ws.send(JSON.stringify({
      type: 'hello',
      version: state.version,
      agent: 'browser-agent-bridge',
      mode: state.settings.mode
    }));
    pushState();
  };

  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'tool') handleBridgeCall(msg);
    else if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
  };

  ws.onclose = () => {
    state.connected = false;
    state.ws = null;
    failAllPending('BRIDGE_DISCONNECTED', 'Соединение с мостом потеряно');
    pushState();
    scheduleReconnect();
  };

  ws.onerror = () => {
    state.lastError = 'Не удалось подключиться к мосту ' + state.settings.bridgeUrl +
      '. Запущен ли `npm run bridge`? Верный ли токен?';
    pushState();
  };
}

function scheduleReconnect() {
  const delay = Math.min(1000 * Math.pow(1.6, state.attempt++), 15000);
  setTimeout(connect, delay);
}

function failAllPending(code, message) {
  for (const [, p] of state.pending) {
    clearTimeout(p.timer);
    p.reject(new ToolError(code, message));
  }
  state.pending.clear();
}

async function handleBridgeCall(msg) {
  const { id, name, args } = msg;
  try {
    const result = await runTool(name, args || {});
    reply(id, true, result);
  } catch (err) {
    reply(id, false, null, err);
  }
}

function reply(id, ok, result, err) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  const payload = { id, type: 'result', ok };
  if (ok) payload.result = result;
  else payload.error = { code: (err && err.code) || 'TOOL_FAILED', message: String((err && err.message) || err) };
  try { state.ws.send(JSON.stringify(payload)); } catch { /* socket died */ }
}

/* ------------------------------------------------------------- tab plumbing */

function safeHost(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function assertActionable(tab) {
  const url = tab.url || '';
  if (RESTRICTED_URL.test(url)) {
    throw new ToolError('RESTRICTED_PAGE', `Chrome не разрешает расширению управлять страницей ${url}. Откройте обычный сайт (http/https).`);
  }
  if (WEBSTORE.test(url)) {
    throw new ToolError('RESTRICTED_PAGE', 'Chrome Web Store закрыт для автоматизации.');
  }
  const host = safeHost(url);
  const blocked = (state.settings.blockedHosts || []).filter(Boolean);
  if (host && blocked.some((h) => host === h || host.endsWith('.' + h))) {
    throw new ToolError('BLOCKED_HOST', `Хост ${host} в списке запрещённых в настройках расширения.`);
  }
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new ToolError('NO_TAB', 'Нет активной вкладки.');
  return tab;
}

async function getTab(args = {}) {
  let tab;
  if (args.tabId != null && args.tabId !== '') {
    tab = await chrome.tabs.get(Number(args.tabId)).catch(() => null);
    if (!tab) throw new ToolError('NO_TAB', `Вкладка ${args.tabId} не найдена.`);
  } else {
    tab = await activeTab();
  }
  state.lastTabId = tab.id;
  return tab;
}

async function sendToTab(tabId, type, args) {
  let res;
  try {
    res = await chrome.tabs.sendMessage(tabId, { type, args });
  } catch (err) {
    throw new ToolError('CONTENT_UNAVAILABLE',
      'Скрипт расширения не отвечает на этой вкладке (' + err.message + '). Перезагрузите вкладку и повторите.');
  }
  if (!res) throw new ToolError('NO_RESPONSE', 'Страница не вернула ответ.');
  if (res.ok === false) {
    throw new ToolError((res.error && res.error.code) || 'PAGE_ERROR', (res.error && res.error.message) || 'Ошибка на странице');
  }
  return res;
}

async function ensureContent(tab) {
  try {
    const ping = await chrome.tabs.sendMessage(tab.id, { type: 'OH_PING' });
    if (ping && ping.ok) return;
  } catch { /* not injected yet */ }

  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ['src/extract.js', 'src/content.js']
  });

  for (let i = 0; i < 5; i++) {
    try {
      const ping = await chrome.tabs.sendMessage(tab.id, { type: 'OH_PING' });
      if (ping && ping.ok) {
        if (state.settings.badge) {
          chrome.tabs.sendMessage(tab.id, { type: 'OH_BADGE', args: { show: true } }).catch(() => {});
        }
        return;
      }
    } catch { /* retry */ }
    await sleep(120);
  }
  throw new ToolError('CONTENT_UNAVAILABLE', 'Не удалось внедрить скрипт на эту страницу. Возможно, она защищена (PDF, chrome://, магазин).');
}

function waitForComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve();
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab && tab.status === 'complete') finish();
    }).catch(() => {});
  });
}

function normalizeUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new ToolError('BAD_URL', 'Пустой URL.');
  if (/^(https?|file|about|chrome-extension):/i.test(raw)) return raw;
  if (/^javascript:/i.test(raw)) throw new ToolError('BAD_URL', 'javascript: запрещён — используйте tool `eval`.');
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(raw)) return 'http://' + raw;
  if (/^[\w-]+(\.[\w-]+)+([/?#:]|$)/.test(raw)) return 'https://' + raw;
  return 'https://duckduckgo.com/?q=' + encodeURIComponent(raw);
}

/* -------------------------------------------------------------- CDP / debug */

async function hasCdp() {
  try {
    state.cdp = await chrome.permissions.contains({ permissions: ['debugger'] });
  } catch {
    state.cdp = false;
  }
  return state.cdp;
}

async function ensureCdp(tabId) {
  const target = { tabId };
  if (cdpSessions.has(tabId)) return target;
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch (err) {
    const msg = String(err && err.message);
    if (!msg.includes('Another debugger')) {
      throw new ToolError('DEBUGGER_ERROR', 'Не удалось подключить отладчик: ' + msg);
    }
  }
  cdpSessions.set(tabId, Date.now());
  return target;
}

async function cdpSend(tabId, method, params) {
  const target = await ensureCdp(tabId);
  return chrome.debugger.sendCommand(target, method, params);
}

const KEYMAP = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  ' ': { key: ' ', code: 'Space', vk: 32, text: ' ' }
};

async function cdpKey(tabId, key) {
  const spec = KEYMAP[key] || { key, code: key, vk: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0 };
  const base = {
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    nativeVirtualKeyCode: spec.vk
  };
  if (spec.text) {
    await cdpSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: spec.text, unmodifiedText: spec.text });
    await cdpSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  } else {
    await cdpSend(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    await cdpSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }
}

/* ---------------------------------------------------------------- approvals */

function requestApproval(name, args, tab) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      state.approvals.delete(id);
      pushState();
      reject(new ToolError('APPROVAL_TIMEOUT', 'Пользователь не подтвердил действие за 120 секунд.'));
    }, 120000);

    state.approvals.set(id, {
      id,
      name,
      args,
      summary: summarize(name, args),
      tab: tab ? { tabId: tab.id, url: tab.url, title: tab.title } : null,
      createdAt: Date.now()
    });

    chrome.action.setBadgeText({ text: '1' });
    Promise.resolve(chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' })).catch(() => {});

    if (panelPorts.size === 0) {
      Promise.resolve(chrome.notifications.create('oh-approval-' + id, {
        type: 'basic',
        iconUrl: 'icons/icon128.png',
        title: 'Агент просит разрешение',
        message: summarize(name, args).slice(0, 180)
      })).catch(() => {});
    }

    pushState();

    approvalResolvers.set(id, (decision) => {
      clearTimeout(timer);
      state.approvals.delete(id);
      if (state.approvals.size === 0) chrome.action.setBadgeText({ text: '' });
      pushState();
      if (decision === 'deny') reject(new ToolError('DENIED', 'Пользователь отклонил действие.'));
      else resolve();
    });
  });
}

const approvalResolvers = new Map();

function resolveApproval(id, decision) {
  const fn = approvalResolvers.get(id);
  if (!fn) return false;
  approvalResolvers.delete(id);
  if (decision === 'always') {
    state.settings.mode = 'auto';
    saveSettings().catch(() => {});
  }
  fn(decision);
  return true;
}

function summarize(name, args) {
  const a = args || {};
  switch (name) {
    case 'click': return 'Клик по ' + (a.ref != null ? '#' + a.ref : a.selector || 'элементу');
    case 'type': return 'Ввод текста «' + preview(a.text || '', 60) + '»';
    case 'navigate': return 'Переход на ' + preview(a.url, 120);
    case 'eval': return 'Выполнить JS: ' + preview(a.code, 120);
    case 'press_key': return 'Клавиша ' + (a.key || 'Enter');
    case 'select_option': return 'Выбор варианта ' + preview(a.value ?? a.label ?? '', 60);
    case 'tab_close': return 'Закрыть вкладку';
    case 'download': return 'Скачивание файла';
    default: return name + ' ' + preview(JSON.stringify(a), 140);
  }
}

/* ------------------------------------------------------------------ runner */

async function runTool(name, args) {
  const handler = HANDLERS[name];
  if (!handler) throw new ToolError('UNKNOWN_TOOL', `Неизвестный инструмент: ${name}`);

  if (state.settings.paused) {
    throw new ToolError('PAUSED', 'Агент остановлен пользователем. Нажмите «Продолжить» в панели расширения.');
  }

  const started = Date.now();
  state.activeTools++;
  pushState();

  let tab = null;
  try {
    if (!READONLY.has(name) && state.settings.mode !== 'auto') {
      try { tab = await getTab(args); } catch { tab = null; }
      await requestApproval(name, args, tab);
    }
    const result = await handler(args);
    logActivity({
      name,
      ok: true,
      ms: Date.now() - started,
      args: preview(args, 240),
      tabId: tab ? tab.id : (result && result.tabId) || null
    });
    return result;
  } catch (err) {
    logActivity({
      name,
      ok: false,
      ms: Date.now() - started,
      args: preview(args, 240),
      error: String((err && err.message) || err),
      code: (err && err.code) || 'TOOL_FAILED'
    });
    throw err;
  } finally {
    state.activeTools--;
    pushState();
    if (state.lastTabId != null && state.settings.badge) {
      setTimeout(() => {
        chrome.tabs.sendMessage(state.lastTabId, { type: 'OH_BADGE', args: { show: false } }).catch(() => {});
      }, 4000);
    }
  }
}

/* ------------------------------------------------------------------- tools */

const HANDLERS = {
  async status() {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    const all = await chrome.tabs.query({}).catch(() => []);
    return {
      connected: state.connected,
      mode: state.settings.mode,
      paused: state.settings.paused,
      debuggerEnabled: await hasCdp(),
      extensionVersion: state.version,
      bridgeUrl: state.settings.bridgeUrl,
      activeTab: tab ? { tabId: tab.id, url: tab.url, title: tab.title } : null,
      openTabs: all.length
    };
  },

  async tabs_list() {
    const tabs = await chrome.tabs.query({});
    let groups = [];
    try { groups = await chrome.tabGroups.query({}); } catch { /* older chrome */ }
    const gmap = new Map(groups.map((g) => [g.id, g]));
    return {
      tabs: tabs.map((t) => ({
        tabId: t.id,
        title: t.title,
        url: t.url,
        active: t.active,
        windowId: t.windowId,
        pinned: !!t.pinned,
        status: t.status,
        group: t.groupId && t.groupId > 0 ? ((gmap.get(t.groupId) || {}).title || 'group ' + t.groupId) : null
      }))
    };
  },

  async tab_open(args) {
    const url = args.url ? normalizeUrl(args.url) : 'chrome://newtab/';
    const tab = await chrome.tabs.create({ url, active: args.active !== false });
    if (args.wait !== 'none' && args.url) await waitForComplete(tab.id, args.timeoutMs ?? 30000);
    const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
    return { tabId: fresh.id, url: fresh.url, title: fresh.title };
  },

  async tab_close(args) {
    const tab = await getTab(args);
    await chrome.tabs.remove(tab.id);
    return { closed: tab.id };
  },

  async tab_activate(args) {
    const tab = await getTab(args);
    await chrome.tabs.update(tab.id, { active: true });
    if (args.focusWindow !== false) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    }
    return { tabId: tab.id, url: tab.url, title: tab.title };
  },

  async tab_group(args) {
    const ids = Array.isArray(args.tabIds) && args.tabIds.length
      ? args.tabIds.map(Number)
      : [(await getTab(args)).id];
    const groupId = await chrome.tabs.group({ tabIds: ids });
    if (args.title || args.color || args.collapsed != null) {
      await chrome.tabGroups.update(groupId, {
        title: args.title || undefined,
        color: args.color || undefined,
        collapsed: args.collapsed == null ? undefined : !!args.collapsed
      });
    }
    return { groupId, tabIds: ids, title: args.title || null };
  },

  async navigate(args) {
    const url = normalizeUrl(args.url);
    let tab;
    if (args.newTab) {
      tab = await chrome.tabs.create({ url, active: true });
    } else {
      tab = await getTab(args);
      assertActionable({ ...tab, url });
      await chrome.tabs.update(tab.id, { url });
    }
    if (args.wait !== 'none') await waitForComplete(tab.id, args.timeoutMs ?? 30000);
    const fresh = await chrome.tabs.get(tab.id);
    return { tabId: fresh.id, url: fresh.url, title: fresh.title, status: fresh.status };
  },

  async read_page(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);
    const res = await sendToTab(tab.id, 'OH_EXTRACT', {
      maxChars: args.maxChars,
      maxRefs: args.maxRefs
    });
    return {
      tabId: tab.id,
      url: res.url,
      title: res.title,
      text: res.text,
      refs: res.refs,
      refCount: res.refCount,
      refsTruncated: res.refsTruncated,
      hint: 'Кликайте и вводите текст по номеру: click {ref: 12}, type {ref: 12, text: "..."}.'
    };
  },

  async find(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);
    const res = await sendToTab(tab.id, 'OH_FIND', {
      query: args.query,
      role: args.role,
      limit: args.limit
    });
    return { tabId: tab.id, url: tab.url, matches: res.matches };
  },

  async screenshot(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    const fullPage = !!args.fullPage;
    const format = args.format === 'jpeg' ? 'jpeg' : 'png';

    if (fullPage && await hasCdp()) {
      await ensureCdp(tab.id);
      await cdpSend(tab.id, 'Page.enable');
      const metrics = await cdpSend(tab.id, 'Page.getLayoutMetrics');
      const size = metrics.cssContentSize || metrics.contentSize || { width: 1280, height: 800 };
      const width = Math.max(1, Math.min(Math.ceil(size.width), 4000));
      const height = Math.max(1, Math.min(Math.ceil(size.height), 12000));
      const shot = await cdpSend(tab.id, 'Page.captureScreenshot', {
        format,
        quality: format === 'jpeg' ? (args.quality ?? 80) : undefined,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width, height, scale: 1 }
      });
      return {
        tabId: tab.id,
        url: tab.url,
        fullPage: true,
        width,
        height,
        dataUrl: `data:image/${format};base64,${shot.data}`
      };
    }

    if (!tab.active) {
      await chrome.tabs.update(tab.id, { active: true });
      await sleep(180);
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format,
      quality: format === 'jpeg' ? (args.quality ?? 80) : undefined
    });
    return {
      tabId: tab.id,
      url: tab.url,
      fullPage: false,
      dataUrl,
      note: fullPage ? 'Снят только видимый экран: включите «Отладку страниц» в настройках для fullPage.' : undefined
    };
  },

  async click(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);

    if (await hasCdp()) {
      try {
        const p = await sendToTab(tab.id, 'OH_POINT', { ref: args.ref, selector: args.selector });
        const pt = p.point;
        const button = args.button === 'right' ? 'right' : 'left';
        await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none' });
        await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button, clickCount: 1 });
        await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button, clickCount: 1 });
        await sleep(120);
        const after = await chrome.tabs.get(tab.id).catch(() => tab);
        return { ok: true, via: 'cdp', ref: args.ref ?? null, point: pt, url: after.url, navigated: after.url !== tab.url };
      } catch (err) {
        if (err && err.code === 'STALE_REF') throw err;
        // fall through to the DOM path
      }
    }

    const res = await sendToTab(tab.id, 'OH_CLICK', { ref: args.ref, selector: args.selector, button: args.button });
    return { ...res, via: 'dom' };
  },

  async type(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);

    if (await hasCdp()) {
      try {
        await sendToTab(tab.id, 'OH_TYPE', { ref: args.ref, selector: args.selector, text: '', clear: args.clear !== false });
        const text = String(args.text ?? '');
        if (text) await cdpSend(tab.id, 'Input.insertText', { text });
        if (args.submit) await cdpKey(tab.id, 'Enter');
        await sleep(80);
        return { ok: true, via: 'cdp', submitted: args.submit ? 'enter' : null };
      } catch (err) {
        if (err && (err.code === 'STALE_REF' || err.code === 'NO_TARGET')) throw err;
      }
    }

    const res = await sendToTab(tab.id, 'OH_TYPE', {
      ref: args.ref,
      selector: args.selector,
      text: args.text,
      clear: args.clear,
      submit: args.submit
    });
    return { ...res, via: 'dom' };
  },

  async press_key(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);

    if (await hasCdp()) {
      try {
        if (args.ref != null || args.selector) {
          await sendToTab(tab.id, 'OH_TYPE', { ref: args.ref, selector: args.selector, text: '', clear: false });
        }
        await cdpKey(tab.id, args.key || 'Enter');
        await sleep(100);
        const after = await chrome.tabs.get(tab.id).catch(() => tab);
        return { ok: true, via: 'cdp', key: args.key || 'Enter', url: after.url };
      } catch (err) {
        if (err && err.code === 'STALE_REF') throw err;
      }
    }

    const res = await sendToTab(tab.id, 'OH_PRESS', { key: args.key, ref: args.ref, selector: args.selector });
    return { ...res, via: 'dom' };
  },

  async select_option(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);
    const res = await sendToTab(tab.id, 'OH_SELECT', {
      ref: args.ref,
      selector: args.selector,
      value: args.value,
      label: args.label
    });
    return { ...res, tabId: tab.id };
  },

  async hover(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);
    const res = await sendToTab(tab.id, 'OH_HOVER', { ref: args.ref, selector: args.selector });
    return { ...res, tabId: tab.id };
  },

  async scroll(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);
    const res = await sendToTab(tab.id, 'OH_SCROLL', {
      ref: args.ref,
      selector: args.selector,
      dx: args.dx,
      dy: args.dy,
      to: args.to
    });
    return { ...res, tabId: tab.id };
  },

  async wait_for(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);
    const res = await sendToTab(tab.id, 'OH_WAIT', {
      text: args.text,
      selector: args.selector,
      gone: args.gone,
      timeoutMs: args.timeoutMs
    });
    return { ...res, tabId: tab.id };
  },

  async page_logs(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);
    const res = await sendToTab(tab.id, 'OH_LOGS', { limit: args.limit });
    return { tabId: tab.id, url: tab.url, entries: res.entries };
  },

  async eval(args) {
    if (!state.settings.allowEval) {
      throw new ToolError('EVAL_DISABLED', 'eval отключён в настройках расширения.');
    }
    const tab = await getTab(args);
    assertActionable(tab);
    const code = String(args.code || '');

    if (await hasCdp()) {
      await ensureCdp(tab.id);
      const res = await cdpSend(tab.id, 'Runtime.evaluate', {
        expression: code,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true
      });
      if (res.exceptionDetails) {
        throw new ToolError('EVAL_ERROR',
          (res.exceptionDetails.exception && res.exceptionDetails.exception.description) ||
          res.exceptionDetails.text || 'Ошибка выполнения');
      }
      return { ok: true, via: 'cdp', value: res.result ? res.result.value : null, type: res.result ? res.result.type : null };
    }

    await ensureContent(tab);
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: (source) => {
        try {
          const value = (0, eval)(source);
          let safe;
          try { safe = JSON.parse(JSON.stringify(value === undefined ? null : value)); }
          catch { safe = String(value); }
          return { ok: true, value: safe };
        } catch (err) {
          return { ok: false, error: String(err) };
        }
      },
      args: [code]
    });
    const out = injection && injection.result;
    if (!out || !out.ok) {
      throw new ToolError('EVAL_ERROR',
        ((out && out.error) || 'не удалось выполнить') +
        ' — если страница блокирует eval через CSP, включите «Отладку страниц» (CDP) в настройках.');
    }
    return { ok: true, via: 'main-world', value: out.value };
  },

  async downloads(args) {
    const limit = args.limit == null ? 10 : Number(args.limit);
    if (args.waitForId != null || args.waitForNew) {
      const started = Date.now();
      const timeout = args.timeoutMs == null ? 60000 : Number(args.timeoutMs);
      while (Date.now() - started < timeout) {
        const [item] = args.waitForId != null
          ? await chrome.downloads.search({ id: Number(args.waitForId) })
          : await chrome.downloads.search({ limit: 1, orderBy: ['-startTime'] });
        if (item && (item.state === 'complete' || item.state === 'interrupted')) {
          return {
            item: {
              id: item.id, filename: item.filename, state: item.state,
              bytesReceived: item.bytesReceived, totalBytes: item.totalBytes,
              error: item.error || null, url: item.url
            }
          };
        }
        await sleep(500);
      }
      throw new ToolError('DOWNLOAD_TIMEOUT', 'Скачивание не завершилось за ' + timeout + ' мс.');
    }
    const items = await chrome.downloads.search({ limit, orderBy: ['-startTime'] });
    return {
      downloads: items.map((d) => ({
        id: d.id, filename: d.filename, state: d.state, url: d.url,
        bytesReceived: d.bytesReceived, totalBytes: d.totalBytes, error: d.error || null
      }))
    };
  },

  async notify(args) {
    await chrome.notifications.create('', {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: String(args.title || 'Агент'),
      message: String(args.message || '')
    });
    return { ok: true };
  }
};

/* ------------------------------------------------------------------- panel */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'panel') return;
  panelPorts.add(port);
  try { port.postMessage({ type: 'state', state: snapshot() }); } catch { /* ignore */ }
  port.onDisconnect.addListener(() => panelPorts.delete(port));
  port.onMessage.addListener(async (msg) => {
    if (!msg) return;
    try {
      if (msg.type === 'run_tool') {
        const result = await runTool(msg.name, msg.args || {});
        port.postMessage({ type: 'tool_result', requestId: msg.requestId, ok: true, result });
      } else if (msg.type === 'approve') {
        const ok = resolveApproval(msg.id, msg.decision);
        port.postMessage({ type: 'approve_ack', id: msg.id, ok });
      }
    } catch (err) {
      port.postMessage({
        type: 'tool_result',
        requestId: msg.requestId,
        ok: false,
        error: { code: (err && err.code) || 'TOOL_FAILED', message: String((err && err.message) || err) }
      });
    }
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (!msg) return;
    if (msg.type === 'OH_STOP') {
      state.settings.paused = true;
      await saveSettings();
      for (const [, p] of state.pending) { clearTimeout(p.timer); p.reject(new ToolError('PAUSED', 'Остановлено пользователем')); }
      state.pending.clear();
      pushState();
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'get_state') {
      sendResponse({ ok: true, state: snapshot() });
      return;
    }
    if (msg.type === 'set_settings') {
      const patch = msg.settings || {};
      state.settings = { ...state.settings, ...patch };
      await saveSettings();
      if ('bridgeUrl' in patch || 'token' in patch) {
        if (state.ws) { try { state.ws.close(); } catch { /* ignore */ } }
        state.attempt = 0;
        connect();
      }
      pushState();
      sendResponse({ ok: true, state: snapshot() });
      return;
    }
    if (msg.type === 'reconnect') {
      state.attempt = 0;
      if (state.ws) { try { state.ws.close(); } catch { /* ignore */ } }
      connect();
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'open_panel') {
      sendResponse({ ok: true });
      return;
    }
    sendResponse({ ok: false, error: 'unknown message' });
  })();
  return true;
});

/* ------------------------------------------------------------------- boot */

chrome.debugger.onDetach.addListener((source) => {
  if (source && source.tabId != null) cdpSessions.delete(source.tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  cdpSessions.delete(tabId);
});

chrome.alarms.create('oh-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'oh-keepalive') return;
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    try { state.ws.send(JSON.stringify({ type: 'ping' })); } catch { /* ignore */ }
  } else {
    connect();
  }
  const now = Date.now();
  for (const [tabId, at] of cdpSessions) {
    if (now - at > 120000) {
      cdpSessions.delete(tabId);
      chrome.debugger.detach({ tabId }).catch(() => {});
    }
  }
});

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

(async function boot() {
  const stored = await chrome.storage.local.get('settings');
  state.settings = { ...DEFAULTS, ...(stored.settings || {}) };
  await hasCdp();
  connect();
})();
