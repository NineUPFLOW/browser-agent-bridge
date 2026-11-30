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
  sound: true,            // звуковые уведомления (offscreen-аудио)
  blockedHosts: [],       // e.g. ['bank.example.com']
  policy: {},             // tool or category -> 'allow' | 'ask' | 'deny'
  domainPolicy: {}        // hostname -> same table, wins over the global one
};

const READONLY = new Set([
  'status', 'tabs_list', 'tabs_context', 'tabs_create', 'tabs_select',
  'read_page', 'get_page_text', 'find', 'screenshot', 'zoom', 'resize_window',
  'page_logs', 'read_console_messages', 'read_network_requests',
  'downloads', 'wait_for', 'tab_activate', 'tab_open',
  'workflow_list', 'schedule_list', 'memory_get'
]);

const RESTRICTED_URL = /^(chrome|edge|brave|opera|vivaldi|about|devtools|view-source|chrome-extension|moz-extension|chrome-search|chrome-untrusted):/i;
const WEBSTORE = /^https:\/\/chromewebstore\.google\.com\//i;

class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Pre-flight refusals: the page is never touched, so no feedback pill either. */
const QUIET_ERRORS = new Set([
  'PAUSED', 'BLOCKED_HOST', 'POLICY_DENIED', 'CANCELLED', 'DENIED',
  'APPROVAL_TIMEOUT', 'RESTRICTED_PAGE', 'EVAL_DISABLED'
]);

/** Errors arrive as strings, Errors, or {code, message} objects — never "[object Object]". */
function errorText(err) {
  if (err == null) return 'ошибка';
  if (typeof err === 'string') return err;
  const msg = (typeof err.message === 'string' && err.message) || '';
  if (msg) return msg;
  if (typeof err.code === 'string' && err.code) return err.code;
  try {
    const j = JSON.stringify(err);
    if (j && j !== '{}' && j !== 'null') return j;
  } catch { /* not serializable */ }
  return String(err);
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
  snapshots: new Map(),   // tabId -> { at, url, title, items: Map }
  locks: new Map(),       // tabId -> Promise chain tail
  cancelled: new Set(),   // request ids the caller gave up on
  task: null,             // active panel-driven agent task (Claude-in-Chrome flow)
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
    ready: true,          // the extension is the runtime; nothing external is needed
    connected: state.connected,
    cdp: state.cdp,
    paused: state.settings.paused,
    settings: { ...state.settings },
    version: state.version,
    activeTools: state.activeTools,
    lastError: state.lastError,
    activity: state.activity.slice(-60),
    approvals: [...state.approvals.values()],
    task: typeof publicTask === 'function' ? publicTask() : null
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

/* ------------------------------------------------------------------ pairing */

// The bridge runs on 127.0.0.1 and pushes its token into the extension, so the
// user never copies it by hand. Any page outside localhost is refused.
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;

function isLocalOrigin(origin) {
  return typeof origin === 'string' && LOCAL_ORIGIN.test(origin);
}

/**
 * Pairing may only point the worker at a bridge on this machine. Any page on
 * localhost (a dev server, some local tool) can send `pair`; without this check
 * it could hand the browser to ws://anywhere.
 */
function isLoopbackBridge(value) {
  try {
    const url = new URL(value);
    return (url.protocol === 'ws:' || url.protocol === 'wss:')
      && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessageExternal) {
  chrome.runtime.onMessageExternal.addListener((msg, sender, reply) => {
    const origin = sender && (sender.origin || (sender.url || '').replace(/\/[^/]*$/, ''));
    if (!isLocalOrigin(origin)) {
      reply({ ok: false, error: 'PAIR_ORIGIN', message: 'Спаривание разрешено только со страницы моста' });
      return;
    }
    if (msg && msg.type === 'reload') {
      reply({ ok: true });
      setTimeout(() => { try { chrome.runtime.reload(); } catch { /* not in a worker scope */ } }, 150);
      return true;
    }

    if (!msg || msg.type !== 'pair' || typeof msg.token !== 'string' || !msg.token.trim()) {
      reply({ ok: false, error: 'PAIR_BAD_REQUEST', message: 'Нужен объект {type:"pair", token}' });
      return;
    }

    if (typeof msg.bridgeUrl === 'string' && msg.bridgeUrl.trim() && !isLoopbackBridge(msg.bridgeUrl.trim())) {
      reply({ ok: false, error: 'PAIR_REMOTE', message: 'Мост должен быть на этом компьютере (ws://127.0.0.1)' });
      return;
    }
    state.settings.token = msg.token.trim();
    if (typeof msg.bridgeUrl === 'string' && msg.bridgeUrl.trim()) {
      state.settings.bridgeUrl = msg.bridgeUrl.trim();
    }
    saveSettings().then(() => {
      logActivity({ kind: 'pair', title: 'Подключено к мосту', detail: origin });
      if (state.ws) {
        try { state.ws.close(); } catch { /* already dead */ }
        state.ws = null;
      }
      state.connected = false;
      connect();
      pushState();
      reply({ ok: true, version: state.version, bridgeUrl: state.settings.bridgeUrl });
    }).catch((err) => reply({ ok: false, error: 'PAIR_SAVE', message: err.message }));
    return true;
  });
}

/* --------------------------------------------------------- token discovery */

// If the user never paired anything, ask the bridge for the token directly. The
// bridge answers only to this extension's origin (the id is pinned in the
// manifest), so a random web page cannot read it.
function httpBase() {
  const raw = (state.settings.bridgeUrl || DEFAULTS.bridgeUrl || '').trim();
  try {
    const url = new URL(raw);
    return `${url.protocol === 'wss:' ? 'https:' : 'http:'}//${url.host}`;
  } catch {
    return 'http://127.0.0.1:8765';
  }
}

async function autoPair() {
  if ((state.settings.token || '').trim()) return false;
  try {
    const res = await fetch(`${httpBase()}/pair/token`, {
      cache: 'no-store',
      headers: { 'X-Browser-Agent-Extension': chrome.runtime.id || '' }
    });
    if (!res.ok) return false;
    const data = await res.json();
    if (!data || !data.ok || typeof data.token !== 'string' || !data.token) return false;
    state.settings.token = data.token;
    if (data.bridgeUrl && isLoopbackBridge(data.bridgeUrl)) state.settings.bridgeUrl = data.bridgeUrl;
    await saveSettings();
    logActivity({ kind: 'pair', title: 'Токен получен от моста', detail: httpBase() });
    return true;
  } catch {
    return false;
  }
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
    else if (msg.type === 'cancel') {
      // Stops a wait loop at its next tick. A CDP call already in flight finishes;
      // the caller was told that when it cancelled.
      state.cancelled.add(msg.id);
      setTimeout(() => state.cancelled.delete(msg.id), 120000);
      const waiting = state.pending.get(msg.id);
      if (waiting) { clearTimeout(waiting.timer); state.pending.delete(msg.id); waiting.reject(new ToolError('CANCELLED', 'Отменено вызывающей стороной')); }
    }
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
  state.cancelled.delete(id);
  try {
    const result = await runTool(name, args || {}, id);
    reply(id, true, result);
  } catch (err) {
    reply(id, false, null, err);
  } finally {
    state.cancelled.delete(id);
  }
}

function reply(id, ok, result, err) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  const payload = { id, type: 'result', ok };
  if (ok) payload.result = result;
  else payload.error = { code: (err && err.code) || 'TOOL_FAILED', message: errorText(err) };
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
  if (!chrome.debugger) {
    throw new ToolError('DEBUGGER_UNAVAILABLE',
      'Отладка страниц недоступна: разрешите право «Отладчик» в настройках расширения.');
  }
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch (err) {
    const msg = errorText(err);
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

/* --------------------------------------------------- computer-use helpers */

function normalizeCoord(value) {
  if (!value) return null;
  if (Array.isArray(value) && value.length >= 2) {
    const x = Number(value[0]);
    const y = Number(value[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) return [Math.round(x), Math.round(y)];
    return null;
  }
  if (typeof value === 'object') {
    const x = Number(value.x);
    const y = Number(value.y);
    if (Number.isFinite(x) && Number.isFinite(y)) return [Math.round(x), Math.round(y)];
  }
  return null;
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return `data:${blob.type || 'image/png'};base64,${btoa(binary)}`;
}

async function cropDataUrl(dataUrl, region, scale) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const factor = scale || 1;
  const x0 = Math.max(0, Math.min(region[0], region[2]));
  const y0 = Math.max(0, Math.min(region[1], region[3]));
  const x1 = Math.min(bitmap.width, Math.max(region[0], region[2]));
  const y1 = Math.min(bitmap.height, Math.max(region[1], region[3]));
  const sw = Math.max(1, x1 - x0);
  const sh = Math.max(1, y1 - y0);
  const width = Math.max(1, Math.round(sw * factor));
  const height = Math.max(1, Math.round(sh * factor));
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, x0, y0, sw, sh, 0, 0, width, height);
  if (typeof bitmap.close === 'function') bitmap.close();
  return { dataUrl: await blobToDataUrl(await canvas.convertToBlob({ type: 'image/png' })), width, height };
}

async function captureViewport(tab) {
  if (!tab.active) {
    await chrome.tabs.update(tab.id, { active: true });
    await sleep(180);
  }
  return chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
}

async function clickAt(tab, coord, options = {}) {
  const point = normalizeCoord(coord);
  if (!point) {
    throw new ToolError('BAD_COORDINATE', 'Нужны координаты [x, y] — снимите screenshot и возьмите точку с него.');
  }
  const [x, y] = point;
  const count = Math.max(1, Math.min(3, Number(options.count || 1)));
  const button = options.button === 'right' ? 'right' : 'left';

  await ensureContent(tab);
  sendToTab(tab.id, 'OH_HIGHLIGHT', { x, y }).catch(() => {});
  sendToTab(tab.id, 'OH_CURSOR', { x, y }).catch(() => {});

  if (await hasCdp()) {
    try {
      await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
      for (let i = 1; i <= count; i++) {
        await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i });
        await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i });
      }
      await sleep(140);
      const after = await chrome.tabs.get(tab.id).catch(() => tab);
      return { ok: true, via: 'cdp', x, y, count, button, url: after.url };
    } catch (err) {
      if (err && err.code === 'DEBUGGER_ERROR') throw err;
    }
  }

  const res = await sendToTab(tab.id, 'OH_CLICK_AT', { x, y, count, button });
  return { ok: true, via: 'dom', x, y, count, button, tag: res.tag, ref: res.ref, url: res.url };
}

async function typeAt(tab, coord, text, options = {}) {
  const value = String(text == null ? '' : text);
  const point = normalizeCoord(coord);
  await ensureContent(tab);
  if (point) await clickAt(tab, point, { count: 1 });

  if (await hasCdp()) {
    try {
      await cdpSend(tab.id, 'Input.insertText', { text: value });
      if (options.submit) await cdpKey(tab.id, 'Enter');
      await sleep(90);
      return { ok: true, via: 'cdp', text: value, submitted: options.submit ? 'enter' : null };
    } catch (err) {
      if (err && err.code === 'DEBUGGER_ERROR') throw err;
    }
  }

  const res = await sendToTab(tab.id, 'OH_TYPE_ACTIVE', { text: value, clear: false });
  if (options.submit) await sendToTab(tab.id, 'OH_PRESS', { key: 'Enter' });
  return { ok: true, via: 'dom', text: value, value: res.value, submitted: options.submit ? 'enter' : null };
}

async function dragAt(tab, from, to) {
  const a = normalizeCoord(from);
  const b = normalizeCoord(to);
  if (!a || !b) throw new ToolError('BAD_COORDINATE', 'Нужны start_coordinate и coordinate.');
  if (!(await hasCdp())) {
    throw new ToolError('DRAG_NEEDS_CDP', 'Перетаскивание требует «Отладку страниц» (CDP): включите её в настройках расширения.');
  }
  await ensureContent(tab);
  await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: a[0], y: a[1], button: 'none' });
  await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: a[0], y: a[1], button: 'left', clickCount: 1 });

  const steps = 14;
  for (let i = 1; i <= steps; i++) {
    const x = Math.round(a[0] + (b[0] - a[0]) * (i / steps));
    const y = Math.round(a[1] + (b[1] - a[1]) * (i / steps));
    await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
    await sleep(12);
  }
  await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: b[0], y: b[1], button: 'left', clickCount: 1 });
  sendToTab(tab.id, 'OH_CURSOR', { x: b[0], y: b[1] }).catch(() => {});
  return { ok: true, via: 'cdp', from: a, to: b };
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
    playSound('attention');

    if (panelPorts.size === 0) {
      Promise.resolve(chrome.notifications.create('oh-approval-' + id, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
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
    case 'record': return 'GIF-запись: ' + (a.action || '?');
    case 'download': return 'Скачивание файла';
    case 'computer': return 'computer: ' + (a.action || '?') + (a.coordinate ? ' ' + JSON.stringify(a.coordinate) : '');
    case 'browser_batch': return 'Пакет действий (' + (Array.isArray(a.actions) ? a.actions.length : 0) + ')';
    case 'form_input': return 'Значение поля ' + (a.ref || a.selector) + ' = ' + preview(a.value, 40);
    case 'zoom': return 'Приближение области';
    case 'resize_window': return 'Размер ' + (a.width || '?') + '×' + (a.height || '?');
    case 'upload_file': return 'Загрузка файла';
    case 'tabs_create': return 'Новая вкладка ' + preview(a.url || '', 80);
    case 'tabs_close': return 'Закрыть вкладку';
    case 'tabs_select': return 'Переключить вкладку ' + (a.tabId ?? '');
    case 'javascript_tool': return 'Выполнить JS: ' + preview(a.code, 120);
    default: return name + ' ' + preview(JSON.stringify(a), 140);
  }
}

/* ------------------------------------------------------------------ policy */

// Categories exist so a policy can be written once for a class of actions.
const DANGEROUS = new Set(['download', 'eval', 'javascript_tool', 'upload_file', 'notify', 'record']);
const CATEGORY = (name) => (DANGEROUS.has(name) ? 'dangerous' : 'normal');

/**
 * Effective policy for one call. Precedence: the tool itself, then its category,
 * then the catch-all. 'deny' wins over 'ask' wins over 'allow' at equal weight,
 * so a domain rule can never loosen a deny.
 */
function decide(name, args, tab) {
  const table = state.settings.policy || {};
  const host = (() => {
    try { return new URL((tab && tab.url) || '').hostname; } catch { return ''; }
  })();

  const domain = host ? (state.settings.domainPolicy || {})[host] || {} : {};
  const layers = [domain, table];

  for (const layer of layers) {
    for (const key of [name, CATEGORY(name), '*']) {
      const value = layer && layer[key];
      if (value === 'deny') return { policy: 'deny', source: key };
      if (value === 'ask') return { policy: 'ask', source: key };
      if (value === 'allow') return { policy: 'allow', source: key };
    }
  }
  if (READONLY.has(name)) return { policy: 'allow', source: 'readonly' };
  if (DANGEROUS.has(name)) return { policy: 'ask', source: 'dangerous-default' };
  return state.settings.mode === 'auto'
    ? { policy: 'allow', source: 'mode-auto' }
    : { policy: 'ask', source: 'mode-ask' };
}

/** One mutating action per tab at a time: two types into one field cannot interleave. */
async function withTabLock(tabId, fn) {
  const key = tabId == null ? 'global' : String(tabId);
  const tail = state.locks.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  state.locks.set(key, tail.then(() => mine));
  await tail.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (state.locks.get(key) === mine) state.locks.delete(key);
  }
}

/* ------------------------------------------------- GIF session recording */

const gifRec = { active: false, frames: [], last: 0, startedAt: 0, windowId: null };

// MV3 service workers sleep and restart between actions. Keep the recording in
// session storage so a nap does not lose the frames.
async function persistGifRec() {
  try {
    if (chrome.storage.session) await chrome.storage.session.set({ gifRec: { ...gifRec } });
  } catch { /* quota or absent */ }
}

async function restoreGifRec() {
  try {
    if (!chrome.storage.session) return;
    const { gifRec: saved } = await chrome.storage.session.get('gifRec');
    if (saved && saved.active) Object.assign(gifRec, saved);
  } catch { /* ignore */ }
}

const gifRecReady = restoreGifRec();

/* --------------------------------------------- workflow recording (2.7) */

// Record → replay, the Automa/headless-recorder pattern: while recording runs,
// every meaningful tool call becomes a workflow step. Read-only noise (reads,
// status, waits) is not captured — a workflow is an action script, not a log.
// The buffer lives in session storage so a service-worker nap does not lose it.
const wfRec = { active: false, name: '', steps: [], overflow: false };
const wfRecState = { replaying: 0 };
const WF_REC_KEY = 'ba_wf_rec';
const WF_REC_MAX = 50;
const WF_SKIP_CAPTURE = new Set([
  'status', 'wait_for', 'read_page', 'get_page_text', 'find', 'screenshot',
  'tabs_list', 'tabs_context', 'downloads', 'page_logs', 'read_console_messages',
  'read_network_requests', 'browser_batch', 'zoom',
  'workflow_save', 'workflow_run', 'workflow_list', 'workflow_delete', 'workflow_record',
  'schedule_add', 'schedule_list', 'schedule_remove',
  'memory_set', 'memory_get', 'memory_clear', 'record'
]);

async function persistWfRec() {
  try {
    if (chrome.storage.session) {
      await chrome.storage.session.set({ [WF_REC_KEY]: { ...wfRec } });
    }
  } catch { /* quota or absent */ }
}

async function restoreWfRec() {
  try {
    if (!chrome.storage.session) return;
    const got = await chrome.storage.session.get(WF_REC_KEY);
    const saved = got && got[WF_REC_KEY];
    if (saved && saved.active) Object.assign(wfRec, saved);
  } catch { /* ignore */ }
}

const wfRecReady = restoreWfRec();

function wfRecCapture(name, args) {
  if (!wfRec.active || wfRecState.replaying > 0) return;
  if (WF_SKIP_CAPTURE.has(name)) return;
  if (wfRec.steps.length >= WF_REC_MAX) {
    if (!wfRec.overflow) {
      wfRec.overflow = true;
      wfRec.active = false;
      persistWfRec();
    }
    return;
  }
  wfRec.steps.push({ tool: name, args: JSON.parse(JSON.stringify(args || {})) });
  persistWfRec();
}

async function ensureOffscreen() {
  if (!chrome.offscreen) throw new ToolError('NO_OFFSCREEN', 'Offscreen API недоступен в этом окружении.');
  if (chrome.offscreen.hasDocument && !(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['AUDIO_PLAYBACK', 'WORKERS', 'BLOBS'],
      justification: 'Звуковые уведомления и кодирование GIF записи сессии.'
    });
  }
}

function playSound(name) {
  if (!state.settings.sound || !chrome.offscreen) return;
  ensureOffscreen()
    .then(() => chrome.runtime.sendMessage({ type: 'OH_OFFSCREEN', target: 'offscreen', kind: 'play-sound', name }))
    .catch(() => {});
}

async function captureGifFrame(force, windowId) {
  if (!gifRec.active && !force) return;
  const now = Date.now();
  if (!force && now - gifRec.last < 400) return;   // not faster than 2.5 fps
  gifRec.last = now;
  if (gifRec.frames.length >= 120) return;         // ~84s of recap at 700ms/frame
  if (windowId != null) gifRec.windowId = windowId; // pin to the window the agent works in
  try {
    let winId = gifRec.windowId;
    if (winId == null && chrome.windows.getLastFocused) {
      const win = await chrome.windows.getLastFocused({});
      winId = win ? win.id : undefined;
    }
    const url = await chrome.tabs.captureVisibleTab(winId ?? undefined, { format: 'jpeg', quality: 55 });
    if (url) {
      gifRec.frames.push(url);
      await persistGifRec();
    }
  } catch { /* chrome:// and friends cannot be captured */ }
}

/* ------------------------------------------------------------------ runner */

// Nested runTool calls (workflow_run, scheduled runs) must not re-take the
// 'global' lock the outer call already holds — that deadlocks. A nested call
// with no tab skips the lock: its steps are already strictly sequential.
let runToolDepth = 0;

async function runTool(name, args, requestId = '') {
  const handler = HANDLERS[name];
  if (!handler) throw new ToolError('UNKNOWN_TOOL', `Неизвестный инструмент: ${name}`);

  if (state.settings.paused) {
    throw new ToolError('PAUSED', 'Агент остановлен пользователем. Нажмите «Продолжить» в панели расширения.');
  }

  const nested = runToolDepth > 0;
  const started = Date.now();
  state.activeTools++;
  pushState();

  let tab = null;
  runToolDepth += 1;
  try {
    if (!READONLY.has(name)) {
      try { tab = await getTab(args); } catch { tab = null; }
      if (tab && state.settings.blockedHosts.some((h) => h && tab.url && tab.url.includes(h))) {
        throw new ToolError('BLOCKED_HOST', `Сайт ${tab.url} в списке запрещённых.`);
      }
      const verdict = decide(name, args, tab);
      if (verdict.policy === 'deny') {
        throw new ToolError('POLICY_DENIED', `Политика запрещает ${name} (${verdict.source}).`);
      }
      if (verdict.policy === 'ask') await requestApproval(name, args, tab);
    }
    if (requestId && state.cancelled.has(requestId)) {
      throw new ToolError('CANCELLED', 'Запрос отменён до выполнения.');
    }
    const result = READONLY.has(name)
      ? await handler(args)
      : nested
        ? await handler(args) // nested steps (workflow replay, schedules) are already sequential
        : await withTabLock(tab ? tab.id : null, () => handler(args));
    if (gifRec.active) captureGifFrame(false, tab ? tab.windowId : undefined);
    wfRecCapture(name, args);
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
      error: errorText(err),
      code: (err && err.code) || 'TOOL_FAILED'
    });
    if (tab && !QUIET_ERRORS.has(err && err.code)) {
      sendToTab(tab.id, 'OH_PILL', { state: 'error', text: errorText(err) }).catch(() => {});
      playSound('attention');
    }
    throw err;
  } finally {
    runToolDepth -= 1;
    state.activeTools--;
    pushState();
    if (state.lastTabId != null && state.settings.badge) {
      setTimeout(() => {
        chrome.tabs.sendMessage(state.lastTabId, { type: 'OH_BADGE', args: { show: false } }).catch(() => {});
      }, 4000);
    }
  }
}

/* ------------------------------------------------ panel task (chat brain) */

// The side panel drives a cloud chat the way Claude in Chrome drives Claude:
// the chat tab is the brain, this worker is the hands. Match patterns come from
// the manifest, so every site that gets the in-page widget is also a brain.
function chatPatterns() {
  try {
    const cs = chrome.runtime.getManifest().content_scripts || [];
    return cs.flatMap((c) => c.matches || []);
  } catch {
    return [];
  }
}

function patternToRegex(pattern) {
  const m = /^(\*|https?):\/\/([^/]+)(\/.*)$/.exec(pattern);
  if (!m) return null;
  const scheme = m[1] === '*' ? 'https?' : m[1].replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const host = m[2]
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/^\*\./, '(?:[^./]+\\.)?');
  const path = m[3].replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${scheme}://${host}${path}$`);
}

let chatRegexCache = null;
function isChatUrl(url) {
  if (!chatRegexCache) chatRegexCache = chatPatterns().map(patternToRegex).filter(Boolean);
  try {
    return chatRegexCache.some((re) => re.test(url));
  } catch {
    return false;
  }
}

function publicTab(t) {
  return {
    tabId: t.id,
    title: t.title || '',
    url: t.url || '',
    active: !!t.active,
    lastAccessed: t.lastAccessed || 0
  };
}

async function listBrainTabs() {
  const all = await chrome.tabs.query({});
  const http = all.filter((t) => t.url && /^https?:/.test(t.url));
  return {
    brains: http.filter((t) => isChatUrl(t.url)).map(publicTab),
    targets: http.filter((t) => !isChatUrl(t.url)).map(
      (t) => publicTab(t)
    )
  };
}

async function ensureChatContent(tabId) {
  try {
    const ping = await chrome.tabs.sendMessage(tabId, { type: 'CHAT_STATE' });
    if (ping && ping.ok) return;
  } catch { /* not injected yet */ }
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['src/parse-tools.js', 'src/chatpanel.js']
  });
  for (let i = 0; i < 5; i += 1) {
    try {
      const ping = await chrome.tabs.sendMessage(tabId, { type: 'CHAT_STATE' });
      if (ping && ping.ok) return;
    } catch { /* retry */ }
    await sleep(150);
  }
  throw new ToolError('CONTENT_UNAVAILABLE',
    'Не удалось подключиться к вкладке чата. Обновите её (F5) и повторите.');
}

async function chatRead(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'CHAT_READ' });
    if (res && res.ok) return res;
    throw new ToolError((res && res.error && res.error.code) || 'CHAT_READ',
      (res && res.error && res.error.message) || 'Чат не прочитал ответ.');
  } catch (err) {
    if (err instanceof ToolError) throw err;
    const alive = await chrome.tabs.get(tabId).catch(() => null);
    if (!alive) throw new ToolError('BRAIN_GONE', 'Вкладка чата закрыта.');
    throw new ToolError('BRAIN_UNAVAILABLE',
      'Вкладка чата не отвечает (' + errorText(err) + '). Обновите её (F5).');
  }
}

async function chatDeliver(tabId, msg) {
  let last = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let res;
    try {
      res = await chrome.tabs.sendMessage(tabId, msg);
    } catch (err) {
      last = { code: 'BRAIN_UNAVAILABLE', message: errorText(err) };
      await sleep(400);
      continue;
    }
    if (res && res.ok) return res;
    last = (res && res.error) || { code: 'CHAT_DELIVER', message: 'Чат не принял сообщение.' };
    if (last.code === 'SEND_FAILED' || last.code === 'NO_COMPOSER') {
      await sleep(500);
      continue;
    }
    break;
  }
  throw new ToolError((last && last.code) || 'CHAT_DELIVER',
    (last && last.message) || 'Не удалось отправить сообщение в чат.');
}

function taskEvent(event, task = state.task) {
  if (!task) return;
  const entry = { ts: Date.now(), ...event };
  task.log.push(entry);
  if (task.log.length > 300) task.log.shift();
  // only broadcast when this task is still the active one
  if (state.task === task) {
    broadcast({ type: 'task_event', event: entry });
    pushState();
  }
}

function publicTask() {
  const t = state.task;
  if (!t) return null;
  return {
    id: t.id,
    text: t.text,
    status: t.status,
    round: t.round,
    brainTabId: t.brainTabId,
    targetTabId: t.targetTabId,
    startedAt: t.startedAt,
    error: t.error,
    log: t.log.slice(-120)
  };
}

/**
 * Wait until the brain's last answer is new (not the baseline) and stopped
 * changing between two polls — i.e. the stream finished. Returns null when the
 * task was stopped or paused meanwhile.
 */
async function waitBrainAnswer(tabId, baseline, task) {
  const deadline = Date.now() + 120000;
  let prevFp = null;
  let stable = 0;
  while (Date.now() < deadline) {
    if (task.stopped || state.settings.paused) return null;
    let snap;
    try {
      snap = await chatRead(tabId);
    } catch (err) {
      if (err && (err.code === 'BRAIN_GONE' || err.code === 'CONTENT_UNAVAILABLE')) throw err;
      await sleep(900);
      continue;
    }
    if (snap.fingerprint && snap.fingerprint !== baseline) {
      if (snap.fingerprint === prevFp) stable += 1;
      else {
        stable = 0;
        prevFp = snap.fingerprint;
      }
      if (stable >= 1 && snap.text && !snap.generating) return snap;
    }
    await sleep(800);
  }
  throw new ToolError('BRAIN_TIMEOUT',
    'Чат не ответил за 2 минуты. Откройте вкладку чата и проверьте, не ждёт ли он подтверждения.');
}

async function runPanelTaskLoop(task) {
  await ensureChatContent(task.brainTabId);
  await chrome.tabs.sendMessage(task.brainTabId, { type: 'CHAT_TAKEOVER', on: true })
    .catch(() => {});

  const tools = Object.keys(HANDLERS).map((name) => ({ name }));
  let baseline = '';
  try {
    baseline = (await chatRead(task.brainTabId)).fingerprint || '';
  } catch { /* fresh chat: nothing read yet */ }

  await chatDeliver(task.brainTabId, { type: 'CHAT_TASK', text: task.text, tools });
  taskEvent({ kind: 'user', text: task.text }, task);

  for (let round = 1; round <= 20; round += 1) {
    if (task.stopped || state.settings.paused) return;
    task.round = round;
    taskEvent({ kind: 'status', text: `Шаг ${round}: жду ответ чата…` }, task);

    const answer = await waitBrainAnswer(task.brainTabId, baseline, task);
    if (!answer || task.stopped) return;
    baseline = answer.fingerprint;

    if (!answer.calls || !answer.calls.length) {
      taskEvent({ kind: 'assistant', text: answer.text || '(пустой ответ)' }, task);
      return;
    }
    taskEvent({ kind: 'assistant', text: answer.text, calls: answer.calls.length }, task);

    const results = [];
    for (let i = 0; i < answer.calls.length; i += 1) {
      if (task.stopped) return;
      const call = answer.calls[i];
      const callId = `${round}-${i}`;
      const startedAt = Date.now();
      taskEvent({ kind: 'tool_start', id: callId, name: call.tool, args: call.args }, task);
      const toolArgs = { ...(call.args || {}) };
      if (toolArgs.tabId == null) toolArgs.tabId = task.targetTabId;
      try {
        const result = await runTool(call.tool, toolArgs);
        results.push({ tool: call.tool, ok: true, result });
        taskEvent({ kind: 'tool_end', id: callId, name: call.tool, ok: true, ms: Date.now() - startedAt }, task);
      } catch (err) {
        const message = errorText(err);
        results.push({ tool: call.tool, ok: false, error: message });
        taskEvent({ kind: 'tool_end', id: callId, name: call.tool, ok: false, ms: Date.now() - startedAt, error: message }, task);
      }
    }

    if (task.stopped) return;
    taskEvent({ kind: 'status', text: 'Возвращаю результат чату…' }, task);
    await chatDeliver(task.brainTabId, { type: 'CHAT_RESULT', results, remind: round % 6 === 0 });
  }
  throw new ToolError('TASK_TOO_LONG', 'Задача не завершилась за 20 шагов — остановлено.');
}

async function startPanelTask(msg) {
  if (state.task && state.task.status === 'running') {
    throw new ToolError('TASK_BUSY',
      'Задача уже выполняется. Дождитесь конца или нажмите «Стоп».');
  }
  const text = String(msg.text || '').trim();
  if (!text) throw new ToolError('EMPTY_TASK', 'Пустая задача — опишите, что сделать в браузере.');

  const { brains, targets } = await listBrainTabs();
  const wantedBrain = msg.brainTabId != null ? Number(msg.brainTabId) : null;
  const brain = brains.find((b) => b.tabId === wantedBrain)
    || brains.find((b) => b.active)
    || brains[0];
  if (!brain) {
    throw new ToolError('NO_BRAIN',
      'Нет открытого чата. Откройте вкладку ChatGPT, Claude, Gemini, OpenHands или другой ИИ-чат.');
  }

  let targetId = msg.targetTabId != null ? Number(msg.targetTabId) : null;
  if (targetId == null) {
    const active = targets.find((t) => t.active);
    const recent = [...targets].sort((a, b) => b.lastAccessed - a.lastAccessed)[0];
    targetId = (active || recent || {}).tabId ?? null;
  }
  if (targetId == null) {
    throw new ToolError('NO_TARGET',
      'Откройте обычную вкладку — ту, которой агент будет управлять.');
  }
  const target = targets.find((t) => t.tabId === targetId)
    || (await chrome.tabs.get(targetId).catch(() => null));
  if (!target) throw new ToolError('NO_TARGET', 'Вкладка-цель не найдена. Откройте её заново.');

  const task = {
    id: crypto.randomUUID(),
    text,
    status: 'running',
    round: 0,
    brainTabId: brain.tabId,
    targetTabId: targetId,
    startedAt: Date.now(),
    stopped: false,
    error: null,
    log: [],
    seq: 0
  };
  state.task = task;
  pushState();
  taskEvent({ kind: 'status', text: `Мозг: ${brain.title || brain.url}` });

  runPanelTaskLoop(task).then(
    () => {
      if (task.status === 'running') {
        task.status = task.stopped ? 'stopped' : (state.settings.paused ? 'paused' : 'done');
      }
      taskEvent({ kind: 'status', text: statusLabel(task.status) }, task);
    },
    (err) => {
      if (task.status === 'running') {
        task.status = task.stopped ? 'stopped' : 'error';
        task.error = errorText(err);
      } else if (task.status !== 'stopped') {
        task.error = errorText(err);
      }
      taskEvent({ kind: 'error', text: task.error || errorText(err) }, task);
    }
  ).finally(() => {
    chrome.tabs.sendMessage(task.brainTabId, { type: 'CHAT_TAKEOVER', on: false }).catch(() => {});
    pushState();
  });

  return publicTask();
}

function statusLabel(status) {
  if (status === 'done') return 'Задача завершена.';
  if (status === 'stopped') return 'Остановлено.';
  if (status === 'paused') return 'Приостановлено (пауза).';
  return 'Ошибка.';
}

function stopPanelTask() {
  const task = state.task;
  if (!task || task.status !== 'running') return false;
  task.stopped = true;
  task.status = 'stopped';
  // A pending approval would hold the loop for two minutes after Stop.
  for (const id of [...approvalResolvers.keys()]) resolveApproval(id, 'deny');
  taskEvent({ kind: 'status', text: 'Остановлено.' });
  return true;
}

/* ------------------------------------------------------------------- tools */

/* ------------------------------------------------- workflows & schedules */
// Saved step lists (Automa-style workflows) and recurring runs on chrome.alarms
// (the Claude-in-Chrome parity gap: scheduled tasks). A scheduled run happens
// unattended, so steps the policy would ask about are SKIPPED with a note
// instead of waiting for a click that never comes — approvals are the user's.
const SCHED_PREFIX = 'ba-sched:';
const RECURSION_TOOLS = new Set(['workflow_run', 'workflow_record', 'schedule_add', 'schedule_remove', 'schedule_list']);

async function wfLoad() {
  const got = await chrome.storage.local.get('ba_workflows');
  return (got && got.ba_workflows) || {};
}
async function wfSave(map) { await chrome.storage.local.set({ ba_workflows: map }); }
async function schedLoad() {
  const got = await chrome.storage.local.get('ba_schedules');
  return (got && got.ba_schedules) || {};
}
async function schedSave(map) { await chrome.storage.local.set({ ba_schedules: map }); }

function validateSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) {
    throw new ToolError('BAD_STEPS', 'steps — непустой список объектов {tool, args}.');
  }
  if (steps.length > 50) throw new ToolError('BAD_STEPS', 'Слишком много шагов: максимум 50.');
  return steps.map((s, i) => {
    const tool = String((s && s.tool) || '');
    if (!HANDLERS[tool] || RECURSION_TOOLS.has(tool)) {
      throw new ToolError('BAD_STEPS', 'Шаг ' + (i + 1) + ': неизвестный или запрещённый инструмент «' + tool + '».');
    }
    return { tool, args: (s && s.args && typeof s.args === 'object') ? s.args : {} };
  });
}

function nextDaily(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const next = new Date();
  next.setHours(h, m, 0, 0);
  if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
  return next.getTime();
}

function notifySafe(title, message) {
  try {
    chrome.notifications.create('ba:' + Date.now(), {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message
    });
  } catch { /* notifications are best-effort */ }
}

async function runScheduledWorkflow(name) {
  const map = await schedLoad();
  const s = map[name];
  if (!s) return;
  if (state.settings.paused) {
    notifySafe('Расписание «' + name + '» пропущено', 'Агент на паузе — нажмите «Продолжить» в панели.');
    return;
  }
  const notes = [];
  for (const step of (s.steps || [])) {
    try {
      const verdict = decide(step.tool, step.args, null);
      if (verdict.policy !== 'allow') {
        notes.push(step.tool + ': пропущено (нужно подтверждение пользователя)');
        continue;
      }
      await runTool(step.tool, step.args);
      notes.push(step.tool + ': ok');
    } catch (err) {
      notes.push(step.tool + ': ' + String((err && err.message) || err).slice(0, 90));
    }
  }
  s.lastRun = Date.now();
  await schedSave(map);
  notifySafe('Расписание «' + name + '» выполнено', notes.join('\n').slice(0, 300) || 'без шагов');
}

const HANDLERS = {
  async status() {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    const all = await chrome.tabs.query({}).catch(() => []);
    return {
      runtime: 'extension',
      connected: state.connected,
      mode: state.settings.mode,
      paused: state.settings.paused,
      debuggerEnabled: await hasCdp(),
      extensionVersion: state.version,
      bridgeUrl: state.settings.bridgeUrl,
      tools: Object.keys(HANDLERS),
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
    if (args.split) {
      // Native Chrome parallel view (Tabs Split View API, Chrome 155+): the new
      // tab opens side by side with the current one inside the same window.
      const supportsSplit = typeof chrome.tabs.createSplit === 'function';
      const [cur] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (supportsSplit && cur) {
        const beside = args.withTabId != null ? Number(args.withTabId) : cur.id;
        let created;
        try {
          created = await chrome.tabs.create({
            url,
            active: args.active !== false,
            splitWithTabId: beside
          });
        } catch (err) {
          // The chat already sits in a parallel view: keep the user's layout and
          // load the page into the pane beside it instead of a hidden new tab.
          const besideTab = await chrome.tabs.get(beside).catch(() => null);
          const companion = besideTab && besideTab.splitViewId > -1
            ? (await chrome.tabs.query({ windowId: besideTab.windowId }))
              .find((t) => t.splitViewId === besideTab.splitViewId && t.id !== beside)
            : null;
          if (companion) {
            await chrome.tabs.update(companion.id, { url, active: true });
            if (args.wait !== 'none' && args.url) await waitForComplete(companion.id, args.timeoutMs ?? 30000);
            const fresh = await chrome.tabs.get(companion.id).catch(() => companion);
            return {
              tabId: fresh.id,
              url: fresh.url,
              title: fresh.title,
              split: true,
              reused: true,
              splitViewId: besideTab.splitViewId,
              besideTabId: beside
            };
          }
          // Chrome refuses to split a tab that is already in a split view («Tab
          // ID … is already in a split view») or an incompatible companion
          // (pinned, other group). The work still needs a tab: open it plainly
          // and say why the parallel view did not happen.
          const opened = await HANDLERS.tab_open({ url: args.url, active: args.active, wait: args.wait, timeoutMs: args.timeoutMs });
          return Object.assign({}, opened, {
            split: false,
            note: 'Параллельный просмотр не получился: ' + ((err && err.message) || String(err)) + '. Вкладка открыта обычной.'
          });
        }
        if (args.wait !== 'none' && args.url) await waitForComplete(created.id, args.timeoutMs ?? 30000);
        const fresh = await chrome.tabs.get(created.id).catch(() => created);
        return {
          tabId: fresh.id,
          url: fresh.url,
          title: fresh.title,
          split: true,
          splitViewId: created.splitViewId != null ? created.splitViewId : null,
          besideTabId: beside
        };
      }
      const note = 'Параллельный просмотр требует Chrome 155+ (Tabs Split View API) — открыто отдельным окном.';
      const opened = await HANDLERS.tab_open({ url: args.url, active: args.active, wait: args.wait, timeoutMs: args.timeoutMs, window: true, width: args.width, height: args.height });
      return Object.assign({}, opened, { split: false, note });
    }
    if (args.window) {
      if (!chrome.windows || !chrome.windows.create) {
        throw new ToolError('NO_WINDOW_API', 'chrome.windows недоступен — параллельное окно создать нельзя.');
      }
      // Parallel view: tile the current window into the left half of its screen
      // area and open the work tab in the right half — chat and page stay side
      // by side, both fully visible.
      let bounds = { left: 0, top: 0, width: 960, height: 1000 };
      try {
        const cur = await chrome.windows.getCurrent();
        const half = Math.max(420, Math.floor(cur.width / 2));
        bounds = {
          left: cur.left + half,
          top: cur.top,
          width: cur.width - half,
          height: cur.height
        };
        await chrome.windows.update(cur.id, { state: 'normal' }).catch(() => {});
        await chrome.windows.update(cur.id, {
          left: cur.left,
          top: cur.top,
          width: half,
          height: cur.height
        }).catch(() => {});
      } catch { /* keep defaults */ }
      const win = await chrome.windows.create({
        url,
        type: 'normal',
        focused: args.active !== false,
        left: Math.round(bounds.left),
        top: Math.round(bounds.top),
        width: Math.round(Number(args.width || bounds.width)),
        height: Math.round(Number(args.height || bounds.height))
      });
      const created = win && win.tabs && win.tabs[0];
      if (args.wait !== 'none' && args.url && created) await waitForComplete(created.id, args.timeoutMs ?? 30000);
      const fresh = created ? await chrome.tabs.get(created.id).catch(() => created) : null;
      return {
        tabId: fresh ? fresh.id : (created ? created.id : null),
        windowId: win.id,
        url: fresh ? fresh.url : url,
        title: fresh ? fresh.title : '',
        window: true,
        bounds: { left: win.left, top: win.top, width: win.width, height: win.height }
      };
    }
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
    const raw = String(args.url || '').trim();
    const direction = raw.toLowerCase();
    const timeoutMs = args.timeoutMs ?? 30000;

    if (direction === 'back' || direction === 'forward') {
      const tab = await getTab(args);
      assertActionable(tab);
      try {
        if (direction === 'back') await chrome.tabs.goBack(tab.id);
        else await chrome.tabs.goForward(tab.id);
      } catch (err) {
        throw new ToolError('NO_HISTORY', 'Нет истории для перехода ' + direction + ': ' + err.message);
      }
      await waitForComplete(tab.id, timeoutMs);
      const fresh = await chrome.tabs.get(tab.id);
      return { tabId: fresh.id, url: fresh.url, title: fresh.title, status: fresh.status };
    }

    const url = normalizeUrl(raw);
    let tab;
    if (args.newTab) {
      tab = await chrome.tabs.create({ url, active: true });
    } else {
      tab = await getTab(args);
      assertActionable({ ...tab, url });
      if (args.force && await hasCdp()) {
        // Best effort: accept a "Leave site?" dialog that would otherwise block us.
        await ensureCdp(tab.id);
        await cdpSend(tab.id, 'Page.enable').catch(() => {});
        const onDialog = (source, method) => {
          if (source && source.tabId === tab.id && method === 'Page.javascriptDialogOpening') {
            cdpSend(tab.id, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
          }
        };
        chrome.debugger.onEvent.addListener(onDialog);
        try {
          await chrome.tabs.update(tab.id, { url });
          await waitForComplete(tab.id, timeoutMs);
        } finally {
          chrome.debugger.onEvent.removeListener(onDialog);
        }
      } else {
        await chrome.tabs.update(tab.id, { url });
      }
    }
    if (args.wait !== 'none') await waitForComplete(tab.id, timeoutMs);
    const fresh = await chrome.tabs.get(tab.id);
    return { tabId: fresh.id, url: fresh.url, title: fresh.title, status: fresh.status };
  },

  async record(args) {
    await gifRecReady;
    const action = String(args.action || '').toLowerCase();
    if (action === 'start') {
      gifRec.frames = [];
      gifRec.last = 0;
      gifRec.startedAt = Date.now();
      gifRec.windowId = null;
      gifRec.active = true;
      await captureGifFrame(true);
      await persistGifRec();
      return { ok: true, recording: true, frames: gifRec.frames.length };
    }
    if (action === 'stop') {
      gifRec.active = false;
      const frames = gifRec.frames.slice();
      gifRec.frames = [];
      gifRec.windowId = null;
      await persistGifRec();
      if (frames.length < 2) {
        throw new ToolError('NO_FRAMES', 'Для GIF нужно минимум два кадра — записывайте дольше или выполняйте больше действий.');
      }
      await ensureOffscreen();
      const res = await chrome.runtime.sendMessage({
        type: 'OH_OFFSCREEN',
        target: 'offscreen',
        kind: 'gif-encode',
        frames,
        delay: 700,
        filename: args.filename ? String(args.filename) : undefined
      }).catch(() => null);
      if (!res || res.ok === false || !res.dataUrl) {
        throw new ToolError('GIF_FAILED', (res && res.error) || 'Не удалось закодировать GIF.');
      }
      const savedAs = res.savedAs || 'browser-agent.gif';
      const downloadId = await chrome.downloads
        .download({ url: res.dataUrl, filename: savedAs, saveAs: false })
        .catch(() => null);
      return { ok: true, frames: frames.length, savedAs, bytes: res.bytes, width: res.width, height: res.height, downloadId };
    }
    if (action === 'status') {
      return { ok: true, recording: gifRec.active, frames: gifRec.frames.length };
    }
    throw new ToolError('BAD_ACTION', 'record: action должен быть «start», «stop» или «status».');
  },

  async read_page(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);
    const format = args.format === 'markdown' ? 'markdown' : 'tree';
    const res = await sendToTab(tab.id, 'OH_EXTRACT', {
      format,
      filter: args.filter,
      depth: args.depth,
      ref_id: args.ref_id,
      maxChars: args.maxChars,
      maxRefs: args.maxRefs
    });
    return {
      tabId: tab.id,
      url: res.url,
      title: res.title,
      format,
      text: res.text,
      refs: res.refs,
      refCount: res.refCount,
      refsTruncated: res.refsTruncated,
      hint: 'Действуйте по номеру из квадратных скобок: click {ref: "ref_12"}, form_input {ref: "ref_12", value: "..."}. Номера живут до перезагрузки документа. Все инструменты принимают tabId — работайте с конкретной вкладкой, а не с активной. read_page: filter:"текст" — только строки с текстом, ref_id:"ref_12" — поддерево элемента (для заголовков — весь раздел).'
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
    sendToTab(tab.id, 'OH_HIGHLIGHT', { ref: args.ref, selector: args.selector }).catch(() => {});

    if (await hasCdp()) {
      try {
        const p = await sendToTab(tab.id, 'OH_POINT', { ref: args.ref, selector: args.selector });
        const pt = p.point;
        const button = args.button === 'right' ? 'right' : 'left';
        // Fly the phantom cursor to the target first; the ring marks the press.
        await sendToTab(tab.id, 'OH_CURSOR', { x: pt.x, y: pt.y, label: 'Клик' }).catch(() => {});
        await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none' });
        await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button, clickCount: 1 });
        await cdpSend(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button, clickCount: 1 });
        sendToTab(tab.id, 'OH_CURSOR_PRESS', {}).catch(() => {});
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
    // Like Claude in Chrome's computer.type: no target means "type where the
    // focus is" (after a click on the field), and nothing gets cleared then.
    if (args.ref == null && !args.selector) {
      args = { ...args, selector: ':focus', clear: args.clear === true };
    }
    sendToTab(tab.id, 'OH_HIGHLIGHT', { ref: args.ref, selector: args.selector }).catch(() => {});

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
    sendToTab(tab.id, 'OH_HIGHLIGHT', { ref: args.ref, selector: args.selector }).catch(() => {});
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
          return { ok: false, error: errorText(err) };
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
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: String(args.title || 'Агент'),
      message: String(args.message || '')
    });
    playSound('done');
    return { ok: true };
  },

  /* -------------------------------------------------- Claude-parity tools */

  async tabs_context(args) {
    const stored = await chrome.storage.local.get('agentGroupId');
    let groupId = Number(stored && stored.agentGroupId) || 0;
    let created = false;

    if (!groupId && args.createIfEmpty) {
      const tab = await chrome.tabs.create({ url: 'chrome://newtab/', active: true });
      groupId = await chrome.tabs.group({ tabIds: [tab.id] });
      await chrome.tabGroups.update(groupId, {
        title: String(args.title || 'AI agent'),
        color: 'cyan'
      }).catch(() => {});
      await chrome.storage.local.set({ agentGroupId: groupId });
      created = true;
    }

    const all = await chrome.tabs.query({});
    const inGroup = groupId ? all.filter((t) => t.groupId === groupId) : [];
    const list = (args.includeAllTabs === false && inGroup.length ? inGroup : all).map((t) => ({
      tabId: t.id,
      title: t.title,
      url: t.url,
      active: t.active,
      inGroup: !!groupId && t.groupId === groupId,
      status: t.status
    }));

    return {
      groupId: groupId || null,
      created,
      tabs: list,
      hint: 'Передавайте tabId в остальные инструменты. После навигации refs становятся недействительными.'
    };
  },

  async tabs_create(args) {
    return HANDLERS.tab_open({ url: args.url, active: args.active, wait: args.wait, timeoutMs: args.timeoutMs, window: args.window, split: args.split, withTabId: args.withTabId, width: args.width, height: args.height });
  },

  async tabs_close(args) {
    return HANDLERS.tab_close({ tabId: args.tabId });
  },

  async tabs_select(args) {
    return HANDLERS.tab_activate({ tabId: args.tabId });
  },

  async page_diff(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);

    const snapshotOf = (res) => {
      const items = new Map();
      for (const item of res.refs || []) {
        const key = `${item.role || ''}|${item.name || item.text || ''}`;
        items.set(key, { role: item.role, name: item.name || item.text || '', ref: item.ref });
      }
      return { at: Date.now(), url: res.url, title: res.title, items };
    };

    const fresh = snapshotOf(await sendToTab(tab.id, 'OH_EXTRACT', { format: 'tree', filter: 'interactive', maxRefs: 400 }));
    const previous = state.snapshots.get(tab.id);

    const stale = previous && Date.now() - previous.at > 30 * 60 * 1000;
    if (args.reset || !previous || stale) {
      state.snapshots.set(tab.id, fresh);
      return {
        tabId: tab.id, baseline: true, url: fresh.url, title: fresh.title,
        elementCount: fresh.items.size,
        addedElements: [], removedElements: [], changedElements: [],
        textChanges: [], navigationChanged: false, titleChanged: false
      };
    }

    const added = [];
    const removed = [];
    for (const [key, item] of fresh.items) if (!previous.items.has(key)) added.push(item);
    for (const [key, item] of previous.items) if (!fresh.items.has(key)) removed.push(item);

    state.snapshots.set(tab.id, fresh);
    return {
      tabId: tab.id,
      baseline: false,
      url: fresh.url,
      title: fresh.title,
      elementCount: fresh.items.size,
      addedElements: added.slice(0, 50),
      removedElements: removed.slice(0, 50),
      changedElements: [],           // identity is role+name, so a change reads as add+remove
      textChanges: [{ from: previous.title, to: fresh.title }].filter((c) => c.from !== c.to),
      navigationChanged: previous.url !== fresh.url,
      titleChanged: previous.title !== fresh.title,
      since: previous.at,
      counts: { added: added.length, removed: removed.length }
    };
  },

  async get_page_text(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);
    const res = await sendToTab(tab.id, 'OH_TEXT', { maxChars: args.maxChars });
    return { tabId: tab.id, url: res.url, title: res.title, text: res.text, truncated: res.truncated };
  },

  async form_input(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);
    sendToTab(tab.id, 'OH_HIGHLIGHT', { ref: args.ref, selector: args.selector }).catch(() => {});
    const res = await sendToTab(tab.id, 'OH_FORM_INPUT', {
      ref: args.ref,
      selector: args.selector,
      value: args.value
    });
    return { tabId: tab.id, url: tab.url, ...res };
  },

  async computer(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    const action = String(args.action || '').trim();
    const coord = normalizeCoord(args.coordinate) || normalizeCoord([args.x, args.y]);

    switch (action) {
      case 'screenshot':
        return HANDLERS.screenshot({ tabId: tab.id, fullPage: !!args.fullPage, format: args.format, quality: args.quality });

      case 'zoom': {
        const region = Array.isArray(args.region) ? args.region : null;
        const centre = coord || args.region_centre || null;
        if (!region && !centre) throw new ToolError('BAD_REGION', 'Для zoom нужен region [x0,y0,x1,y1] или coordinate.');
        return HANDLERS.zoom({
          tabId: tab.id,
          region: region || [centre[0] - 80, centre[1] - 60, centre[0] + 80, centre[1] + 60],
          scale: args.scale
        });
      }

      case 'wait': {
        const ms = Math.max(0, Math.min(10000, Number(args.duration ?? args.ms ?? 1000)));
        await sleep(ms);
        return { ok: true, waitedMs: ms, url: tab.url };
      }

      case 'key':
        return HANDLERS.press_key({ tabId: tab.id, key: args.key || 'Enter' });

      case 'type':
        return typeAt(tab, coord, args.text, { submit: args.submit });

      case 'hover': {
        if (!coord) throw new ToolError('BAD_COORDINATE', 'Для hover нужны координаты.');
        await ensureContent(tab);
        const res = await sendToTab(tab.id, 'OH_HOVER_AT', { x: coord[0], y: coord[1] });
        return { ok: true, ...res };
      }

      case 'scroll': {
        const dir = String(args.scroll_direction || 'down').toLowerCase();
        const amount = Number(args.scroll_amount ?? 3);
        const step = Math.round(amount * 120);
        const dx = dir === 'left' ? -step : dir === 'right' ? step : 0;
        const dy = dir === 'up' ? -step : dir === 'down' ? step : 0;
        const res = await HANDLERS.scroll({ tabId: tab.id, dx, dy });
        return { ok: true, direction: dir, amount, ...res };
      }

      case 'scroll_to': {
        if (coord) {
          await ensureContent(tab);
          const res = await sendToTab(tab.id, 'OH_SCROLL', { x: coord[0], y: coord[1] });
          if (!res || !res.ok) {
            throw new ToolError('SCROLL_FAILED',
              'Не удалось прокрутить к точке ' + coord[0] + ',' + coord[1] + ': ' +
              String((res && res.error && res.error.message) || 'нет элемента в точке'));
          }
          return { ok: true, ...res, tabId: tab.id };
        }
        const res = await HANDLERS.scroll({
          tabId: tab.id,
          ref: args.ref,
          selector: args.selector,
          to: args.to
        });
        return { ok: true, ...res };
      }

      case 'left_click':
      case 'click':
        return clickAt(tab, coord, { count: 1 });

      case 'right_click':
        return clickAt(tab, coord, { count: 1, button: 'right' });

      case 'double_click':
        return clickAt(tab, coord, { count: 2 });

      case 'triple_click':
        return clickAt(tab, coord, { count: 3 });

      case 'left_click_drag':
        return dragAt(tab, args.start_coordinate || args.from, coord);

      default:
        throw new ToolError('UNKNOWN_ACTION', 'Неизвестное действие computer: ' + (action || '(пусто)') +
          '. Доступно: left_click, right_click, double_click, triple_click, left_click_drag, hover, type, key, scroll, scroll_to, screenshot, zoom, wait.');
    }
  },

  async browser_batch(args) {
    const actions = Array.isArray(args.actions) ? args.actions : [];
    if (!actions.length) throw new ToolError('EMPTY_BATCH', 'Пустой список actions.');
    if (actions.length > 30) throw new ToolError('BATCH_TOO_LONG', 'Не больше 30 действий за один batch.');

    const results = [];
    for (let i = 0; i < actions.length; i++) {
      const item = actions[i] || {};
      const name = item.tool || item.name;
      const input = item.args || item.input || {};
      const started = Date.now();
      try {
        const handler = HANDLERS[name];
        if (!handler) throw new ToolError('UNKNOWN_TOOL', 'Неизвестный инструмент в batch: ' + name);
        const merged = args.tabId != null ? { tabId: args.tabId, ...input } : input;
        const result = await handler(merged);
        results.push({ index: i, tool: name, ok: true, ms: Date.now() - started, result });
      } catch (err) {
        results.push({
          index: i,
          tool: name,
          ok: false,
          ms: Date.now() - started,
          error: { code: (err && err.code) || 'TOOL_FAILED', message: errorText(err) }
        });
        if (!args.continueOnError) break;
      }
    }
    return { ok: results.every((r) => r.ok), count: results.length, results };
  },

  async zoom(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    const region = Array.isArray(args.region) ? args.region : null;
    if (!region || region.length < 4) throw new ToolError('BAD_REGION', 'Нужен region [x0, y0, x1, y1].');

    const x0 = Math.min(region[0], region[2]);
    const y0 = Math.min(region[1], region[3]);
    const x1 = Math.max(region[0], region[2]);
    const y1 = Math.max(region[1], region[3]);
    const scale = Math.max(1, Math.min(4, Number(args.scale || 2)));

    if (await hasCdp()) {
      try {
        await ensureCdp(tab.id);
        await cdpSend(tab.id, 'Page.enable');
        const shot = await cdpSend(tab.id, 'Page.captureScreenshot', {
          format: 'png',
          clip: { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0), scale },
          captureBeyondViewport: true
        });
        return {
          tabId: tab.id,
          url: tab.url,
          region: [x0, y0, x1, y1],
          width: Math.round((x1 - x0) * scale),
          height: Math.round((y1 - y0) * scale),
          dataUrl: 'data:image/png;base64,' + shot.data,
          via: 'cdp'
        };
      } catch (err) {
        if (err && err.code === 'DEBUGGER_ERROR') throw err;
      }
    }

    const ping = await sendToTab(tab.id, 'OH_PING').catch(() => null);
    const dpr = (ping && ping.dpr) || 1;
    const view = await captureViewport(tab);
    const cropped = await cropDataUrl(view, [x0 * dpr, y0 * dpr, x1 * dpr, y1 * dpr], scale);
    return {
      tabId: tab.id,
      url: tab.url,
      region: [x0, y0, x1, y1],
      width: cropped.width,
      height: cropped.height,
      dataUrl: cropped.dataUrl,
      via: 'canvas'
    };
  },

  async resize_window(args) {
    const tab = await getTab(args);
    const width = Math.max(320, Math.min(3840, Math.round(Number(args.width || 1280))));
    const height = Math.max(240, Math.min(2400, Math.round(Number(args.height || 800))));

    if (args.reset) {
      if (await hasCdp()) await cdpSend(tab.id, 'Emulation.clearDeviceMetricsOverride').catch(() => {});
      return { ok: true, reset: true };
    }

    if (args.viewport) {
      if (!(await hasCdp())) {
        throw new ToolError('VIEWPORT_NEEDS_CDP', 'Изменение вьюпорта требует «Отладку страниц» (CDP). Без неё меняется только размер окна.');
      }
      await cdpSend(tab.id, 'Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false
      });
      return { ok: true, mode: 'viewport', width, height };
    }

    const patch = { width, height };
    if (args.left != null || args.top != null) {
      patch.state = 'normal'; // bounds of a maximized window cannot move
      if (args.left != null) patch.left = Math.round(Number(args.left));
      if (args.top != null) patch.top = Math.round(Number(args.top));
    }
    await chrome.windows.update(tab.windowId, patch);
    return { ok: true, mode: 'window', width, height, left: patch.left, top: patch.top };
  },

  async read_network_requests(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);
    const res = await sendToTab(tab.id, 'OH_NETWORK', { limit: args.limit == null ? 30 : args.limit });
    return {
      tabId: tab.id,
      url: tab.url,
      entries: res.entries,
      note: 'Источник — Performance API: только запросы, которые страница сделала сама, без заголовков и тела.'
    };
  },

  async read_console_messages(args) {
    const res = await HANDLERS.page_logs({ tabId: args.tabId, limit: args.limit == null ? 100 : args.limit });
    let entries = res.entries;
    if (args.onlyErrors) {
      entries = entries.filter((e) => e.level === 'error' || e.level === 'pageerror' || e.level === 'unhandledrejection');
    }
    return { ...res, entries };
  },

  async javascript_tool(args) {
    return HANDLERS.eval({ code: args.code, tabId: args.tabId });
  },

  async upload_file(args) {
    const tab = await getTab(args);
    assertActionable(tab);
    await ensureContent(tab);

    if (Array.isArray(args.paths) && args.paths.length) {
      if (!args.selector) {
        throw new ToolError('NEEDS_SELECTOR', 'Загрузка по локальным путям работает только с selector (refs существуют лишь в памяти вкладки).');
      }
      if (!(await hasCdp())) {
        throw new ToolError('UPLOAD_NEEDS_CDP', 'Загрузка файла с диска требует «Отладку страниц» (CDP). Без неё передавайте files с base64.');
      }
      const doc = await cdpSend(tab.id, 'DOM.getDocument', { depth: 0 });
      const found = await cdpSend(tab.id, 'DOM.querySelector', { nodeId: doc.root.nodeId, selector: args.selector });
      if (!found || !found.nodeId) throw new ToolError('NOT_FOUND', 'Не найдено поле по селектору ' + args.selector);
      await cdpSend(tab.id, 'DOM.setFileInputFiles', { nodeId: found.nodeId, files: args.paths });
      return { ok: true, via: 'cdp', files: args.paths };
    }

    const res = await sendToTab(tab.id, 'OH_UPLOAD', {
      ref: args.ref,
      selector: args.selector,
      files: args.files || []
    });
    return { ok: true, via: 'dom', ...res };
  },

  /* -------------------------------------------- workflows and schedules */

  async workflow_save(args) {
    const name = String(args.name || '').trim();
    if (!name || name.length > 64) throw new ToolError('BAD_NAME', 'Имя workflow: 1–64 символа.');
    const steps = validateSteps(args.steps);
    const map = await wfLoad();
    map[name] = { steps, savedAt: Date.now() };
    await wfSave(map);
    return { ok: true, name, steps: steps.length };
  },

  async workflow_list() {
    const map = await wfLoad();
    return {
      ok: true,
      workflows: Object.entries(map).map(([name, w]) => ({
        name,
        steps: (w.steps || []).length,
        savedAt: w.savedAt || 0
      }))
    };
  },

  async workflow_run(args) {
    const name = String(args.name || '').trim();
    const map = await wfLoad();
    const wf = map[name];
    if (!wf) throw new ToolError('NOT_FOUND', 'Workflow «' + name + '» не найден. См. workflow_list.');
    const started = Date.now();
    const results = [];
    wfRecState.replaying += 1;
    try {
      for (const step of wf.steps) {
        try {
          await runTool(step.tool, step.args);
          results.push({ tool: step.tool, ok: true });
        } catch (err) {
          results.push({ tool: step.tool, ok: false, error: String((err && err.message) || err).slice(0, 160) });
        }
      }
    } finally {
      wfRecState.replaying -= 1;
    }
    return { ok: true, name, ms: Date.now() - started, steps: results };
  },

  async workflow_delete(args) {
    const name = String(args.name || '').trim();
    const map = await wfLoad();
    if (!map[name]) throw new ToolError('NOT_FOUND', 'Workflow «' + name + '» не найден.');
    delete map[name];
    await wfSave(map);
    return { ok: true, name, deleted: true };
  },

  async workflow_record(args) {
    await wfRecReady.catch(() => {});
    const action = String(args.action || 'status');
    if (action === 'start') {
      if (wfRec.active) {
        throw new ToolError('ALREADY', 'Запись уже идёт (' + (wfRec.name || 'без имени') + '). Сначала stop или save.');
      }
      wfRec.active = true;
      wfRec.name = args.name ? String(args.name).trim().slice(0, 64) : '';
      wfRec.steps = [];
      wfRec.overflow = false;
      await persistWfRec();
      return { ok: true, recording: true, name: wfRec.name, hint: 'Действия записываются. Чтение/статусы не попадают в шаги.' };
    }
    if (action === 'stop') {
      wfRec.active = false;
      await persistWfRec();
      return { ok: true, recording: false, name: wfRec.name, steps: wfRec.steps.length, overflow: wfRec.overflow };
    }
    if (action === 'save') {
      wfRec.active = false;
      const name = String(args.name || wfRec.name || '').trim();
      if (!name) throw new ToolError('BAD_NAME', 'Укажи name — под каким именем сохранить workflow.');
      if (!wfRec.steps.length) throw new ToolError('EMPTY', 'Нет записанных шагов: сначала сделайте действия под записью.');
      const steps = validateSteps(wfRec.steps);
      const map = await wfLoad();
      map[name] = { steps, savedAt: Date.now() };
      await wfSave(map);
      wfRec.name = name;
      await persistWfRec();
      return { ok: true, saved: true, name, steps: steps.length };
    }
    if (action === 'discard') {
      wfRec.active = false;
      wfRec.name = '';
      wfRec.steps = [];
      wfRec.overflow = false;
      await persistWfRec();
      return { ok: true, discarded: true };
    }
    return {
      ok: true,
      recording: wfRec.active,
      name: wfRec.name,
      steps: wfRec.steps.length,
      overflow: wfRec.overflow
    };
  },

  async schedule_add(args) {
    const name = String(args.name || '').trim();
    if (!name || name.length > 64) throw new ToolError('BAD_NAME', 'Имя расписания: 1–64 символа.');
    let steps;
    if (args.workflow) {
      const map = await wfLoad();
      const wf = map[String(args.workflow)];
      if (!wf) throw new ToolError('NOT_FOUND', 'Workflow «' + args.workflow + '» не найден.');
      steps = wf.steps;
    } else {
      steps = validateSteps(args.steps);
    }
    const hasEvery = args.every_minutes != null;
    const hasDaily = !!args.daily_at;
    if (hasEvery === hasDaily) {
      throw new ToolError('BAD_SCHEDULE', 'Укажи ровно одно: every_minutes (число ≥ 1) или daily_at (ЧЧ:ММ).');
    }
    const record = { steps, createdAt: Date.now(), lastRun: 0 };
    if (hasEvery) {
      const m = Number(args.every_minutes);
      if (!Number.isFinite(m) || m < 1) throw new ToolError('BAD_SCHEDULE', 'every_minutes — число ≥ 1.');
      record.everyMinutes = m;
      try { chrome.alarms.create(SCHED_PREFIX + name, { periodInMinutes: m }); } catch { /* older chrome */ }
    } else {
      const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(args.daily_at));
      if (!m) throw new ToolError('BAD_SCHEDULE', 'daily_at — время в формате ЧЧ:ММ, например 09:30.');
      record.dailyAt = m[1].padStart(2, '0') + ':' + m[2];
      try {
        chrome.alarms.create(SCHED_PREFIX + name, { when: nextDaily(record.dailyAt), periodInMinutes: 1440 });
      } catch { /* older chrome */ }
    }
    const map = await schedLoad();
    map[name] = record;
    await schedSave(map);
    return {
      ok: true,
      name,
      steps: steps.length,
      everyMinutes: record.everyMinutes || null,
      dailyAt: record.dailyAt || null
    };
  },

  async schedule_list() {
    const map = await schedLoad();
    return {
      ok: true,
      schedules: Object.entries(map).map(([name, s]) => ({
        name,
        steps: (s.steps || []).length,
        everyMinutes: s.everyMinutes || null,
        dailyAt: s.dailyAt || null,
        lastRun: s.lastRun || 0
      }))
    };
  },

  async schedule_remove(args) {
    const name = String(args.name || '').trim();
    const map = await schedLoad();
    if (!map[name]) throw new ToolError('NOT_FOUND', 'Расписание «' + name + '» не найдено.');
    delete map[name];
    await schedSave(map);
    try { await chrome.alarms.clear(SCHED_PREFIX + name); } catch { /* older chrome */ }
    return { ok: true, name, removed: true };
  },

  /* --------------------------------------------------------- project memory */

  async memory_set(args) {
    const key = String(args.key || '').trim();
    if (!key || key.length > 80) throw new ToolError('BAD_KEY', 'Ключ памяти: 1–80 символов.');
    const value = args.value == null ? '' : String(args.value);
    if (value.length > 4000) throw new ToolError('BAD_VALUE', 'Значение слишком длинное: до 4000 символов.');
    const got = await chrome.storage.local.get('ba_memory');
    const map = (got && got.ba_memory) || {};
    map[key] = { value, updatedAt: Date.now() };
    await chrome.storage.local.set({ ba_memory: map });
    return { ok: true, key, saved: true };
  },

  async memory_get(args) {
    const got = await chrome.storage.local.get('ba_memory');
    const map = (got && got.ba_memory) || {};
    const key = args.key ? String(args.key).trim() : '';
    if (key) {
      const rec = map[key];
      if (!rec) throw new ToolError('NOT_FOUND', 'Запись «' + key + '» не найдена. См. memory_get без ключа.');
      return { ok: true, key, value: rec.value, updatedAt: rec.updatedAt };
    }
    return {
      ok: true,
      entries: Object.entries(map).map(([k, rec]) => ({
        key: k,
        value: rec.value.length > 200 ? rec.value.slice(0, 200) + '…' : rec.value,
        updatedAt: rec.updatedAt
      }))
    };
  },

  async memory_clear(args) {
    const got = await chrome.storage.local.get('ba_memory');
    const map = (got && got.ba_memory) || {};
    const key = args.key ? String(args.key).trim() : '';
    if (key) {
      if (!map[key]) throw new ToolError('NOT_FOUND', 'Запись «' + key + '» не найдена.');
      delete map[key];
      await chrome.storage.local.set({ ba_memory: map });
      return { ok: true, key, cleared: 1 };
    }
    await chrome.storage.local.set({ ba_memory: {} });
    return { ok: true, cleared: Object.keys(map).length };
  },
};

/* --------------------------------------------- chat tab → its work tab */

// Like Claude in Chrome: the chat is the conversation, the page lives beside it.
// A call from a chat page without a tabId never acts on the chat itself — it
// goes to that chat's work tab, and a new tab opens in parallel view next to
// the chat so the user watches both.
const workTabs = new Map(); // chat tabId -> work tabId

// Tools that take no page, or whose tabId names the tab to act ON (select/close).
const TAB_FREE = /^(tabs?_|status$|downloads$|workflow|schedule|memory|notify|record$|gif)/;

async function workTabOf(chatTabId) {
  const known = workTabs.get(chatTabId);
  if (known != null && known !== chatTabId && (await chrome.tabs.get(known).catch(() => null))) return known;
  workTabs.delete(chatTabId);
  // After a worker restart the map is empty: the pane beside the chat is the work tab.
  const chat = await chrome.tabs.get(chatTabId).catch(() => null);
  if (chat && chat.splitViewId > -1) {
    const pair = (await chrome.tabs.query({ windowId: chat.windowId }))
      .find((t) => t.splitViewId === chat.splitViewId && t.id !== chatTabId);
    if (pair) {
      workTabs.set(chatTabId, pair.id);
      return pair.id;
    }
  }
  return null;
}

async function runChatTool(name, args, chatTabId) {
  if (chatTabId == null) return runTool(name, args);
  const call = { ...args };
  if (name === 'tabs_create' || name === 'tab_open') {
    if (call.split === undefined && !call.window) call.split = true;
    if (call.split && call.withTabId == null) call.withTabId = chatTabId;
  } else if (call.tabId == null && !TAB_FREE.test(name)) {
    const work = await workTabOf(chatTabId);
    if (work != null) call.tabId = work;
    else if (name === 'navigate' && call.url && !/^(back|forward)$/i.test(call.url)) {
      // The first page of a task: open it beside the chat, never in place of it.
      return runChatTool('tabs_create', { url: call.url, wait: call.wait, timeoutMs: call.timeoutMs }, chatTabId);
    } else {
      throw new ToolError('NO_WORK_TAB',
        'Рабочей вкладки ещё нет. Сначала открой страницу: tabs_create {"url": "…"} — она откроется рядом с чатом.');
    }
  }
  const result = await runTool(name, call);
  const opened = (name === 'tabs_create' || name === 'tab_open' || name === 'tabs_select')
    ? Number((result && result.tabId) ?? call.tabId) : NaN;
  if (Number.isFinite(opened) && opened !== chatTabId) workTabs.set(chatTabId, opened);
  return result;
}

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
        const chatTabId = port.sender && port.sender.tab ? port.sender.tab.id : null;
        const result = await runChatTool(msg.name, msg.args || {}, chatTabId);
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
        error: { code: (err && err.code) || 'TOOL_FAILED', message: errorText(err) }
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
    if (msg.type === 'request_debugger') {
      // Chrome shows its own prompt; a page with a real button is the fallback,
      // because the gesture is lost when the click travels through a message.
      let granted = false;
      try {
        granted = await chrome.permissions.request({ permissions: ['debugger'] });
      } catch (err) {
        state.lastError = 'PERMISSION: ' + errorText(err);
      }
      if (granted) {
        await hasCdp();
        pushState();
        sendResponse({ ok: true });
        return;
      }
      const url = chrome.runtime.getURL('src/permission.html');
      const tab = await chrome.tabs.create({ url }).catch(() => null);
      sendResponse({ ok: false, opened: !!tab });
      return;
    }

    if (msg.type === 'set_mode' && (msg.mode === 'auto' || msg.mode === 'ask')) {
      state.settings.mode = msg.mode;
      await saveSettings();
      pushState();
      sendResponse({ ok: true, mode: state.settings.mode });
      return;
    }

    if (msg.type === 'get_state') {
      sendResponse({ ok: true, state: snapshot() });
      return;
    }
    if (msg.type === 'task_tabs') {
      listBrainTabs()
        .then((res) => sendResponse({ ok: true, ...res }))
        .catch((err) => sendResponse({ ok: false, error: errorText(err), code: (err && err.code) || 'TOOL_FAILED' }));
      return true;
    }
    if (msg.type === 'task_start') {
      startPanelTask(msg)
        .then((task) => sendResponse({ ok: true, task }))
        .catch((err) => sendResponse({
          ok: false,
          error: { code: (err && err.code) || 'TASK_FAILED', message: errorText(err) }
        }));
      return true;
    }
    if (msg.type === 'task_stop') {
      sendResponse({ ok: true, stopped: stopPanelTask() });
      return;
    }
    if (msg.type === 'bridge_tools') {
      // The chat panel needs the tool list to write the prompt. The bridge has
      // descriptions; without it the worker still knows every tool name, so the
      // prompt is never empty.
      const local = Object.keys(HANDLERS).map((name) => ({ name }));
      const token = (state.settings.token || '').trim();
      if (!token) {
        sendResponse({ ok: true, tools: local, source: 'local' });
        return;
      }
      fetch(`${httpBase()}/v1/tools`, {
        headers: { Authorization: 'Bearer ' + token },
        cache: 'no-store'
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          const tools = data && Array.isArray(data.tools) ? data.tools : null;
          sendResponse({
            ok: true,
            tools: tools && tools.length ? tools.map((t) => ({ name: t.name, description: t.description })) : local,
            source: tools && tools.length ? 'bridge' : 'local'
          });
        })
        .catch(() => sendResponse({ ok: true, tools: local, source: 'local' }));
      return true;
    }

    if (msg.type === 'set_settings') {
      const patch = msg.settings || msg.patch || {};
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

// chrome.debugger needs the "debugger" permission (required in the manifest —
// Chrome does not honour it in optional_permissions: it is dropped silently
// and chrome.permissions.request later fails with "Only permissions specified
// in the manifest may be requested"). The guard still matters where the
// namespace is absent (mocks, restricted contexts): without it the whole
// service worker dies at startup and the panel/widget go dead.
if (chrome.debugger) {
  chrome.debugger.onDetach.addListener((source) => {
    if (source && source.tabId != null) cdpSessions.delete(source.tabId);
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  workTabs.delete(tabId);
  cdpSessions.delete(tabId);
  state.snapshots.delete(tabId);
  const task = state.task;
  if (task && task.status === 'running' &&
      (tabId === task.brainTabId || tabId === task.targetTabId)) {
    task.stopped = true;
    task.status = 'error';
    task.error = 'Вкладка закрылась во время задачи.';
    const who = tabId === task.brainTabId ? 'Вкладка чата' : 'Вкладка цели';
    taskEvent({ kind: 'error', text: who + ' закрылась — задача остановлена.' }, task);
    taskEvent({ kind: 'status', text: 'Задача прервана.' }, task);
  }
});

chrome.alarms.create('oh-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name && alarm.name.startsWith(SCHED_PREFIX)) {
    runScheduledWorkflow(alarm.name.slice(SCHED_PREFIX.length)).catch(() => {});
    return;
  }
  if (alarm.name !== 'oh-keepalive') return;
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    try { state.ws.send(JSON.stringify({ type: 'ping' })); } catch { /* ignore */ }
  } else {
    autoPair().then(() => connect());
  }
  const now = Date.now();
  for (const [tabId, at] of cdpSessions) {
    if (now - at > 120000) {
      cdpSessions.delete(tabId);
      if (chrome.debugger) chrome.debugger.detach({ tabId }).catch(() => {});
    }
  }
});

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Keyboard shortcuts in the spirit of Claude in Chrome: panel toggle and stop.
// Guarded: the commands API is absent in test harnesses and older contexts.
if (chrome.commands && chrome.commands.onCommand) chrome.commands.onCommand.addListener((command) => {
  if (command === 'toggle-side-panel') {
    chrome.windows.getLastFocused({}).then((w) => chrome.sidePanel.open({ windowId: w.id })).catch(() => {});
  } else if (command === 'stop-agent') {
    state.settings.paused = true;
    saveSettings().catch(() => {});
    for (const [, p] of state.pending) { clearTimeout(p.timer); p.reject(new ToolError('PAUSED', 'Остановлено пользователем')); }
    state.pending.clear();
    pushState();
    if (state.lastTabId != null) {
      chrome.tabs.sendMessage(state.lastTabId, { type: 'OH_PILL', args: { state: 'stopped', text: 'Остановлено' } }).catch(() => {});
    }
  }
});

(async function boot() {
  const stored = await chrome.storage.local.get('settings');
  state.settings = { ...DEFAULTS, ...(stored.settings || {}) };
  await hasCdp();
  await autoPair();
  connect();
})();
