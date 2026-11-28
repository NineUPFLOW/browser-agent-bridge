'use strict';

const TOOL_SAMPLES = [
  ['status', '{}'],
  ['tabs_context', '{"createIfEmpty": true}'],
  ['read_page', '{"filter": "interactive"}'],
  ['get_page_text', '{"maxChars": 4000}'],
  ['find', '{"query": "войти"}'],
  ['screenshot', '{"fullPage": false}'],
  ['zoom', '{"region": [0, 0, 400, 300], "scale": 2}'],
  ['navigate', '{"url": "https://example.com"}'],
  ['computer', '{"action": "left_click", "coordinate": [200, 300]}'],
  ['browser_batch', '{"actions": [{"tool": "find", "args": {"query": "войти"}}, {"tool": "read_page", "args": {}}]}'],
  ['form_input', '{"ref": "ref_12", "value": "привет"}'],
  ['click', '{"ref": "ref_12"}'],
  ['type', '{"ref": "ref_12", "text": "привет", "submit": true}'],
  ['press_key', '{"key": "Enter"}'],
  ['scroll', '{"to": "bottom"}'],
  ['wait_for', '{"text": "Готово", "timeoutMs": 5000}'],
  ['read_console_messages', '{"limit": 20, "onlyErrors": true}'],
  ['read_network_requests', '{"limit": 10}'],
  ['eval', '{"code": "document.title"}'],
  ['downloads', '{"limit": 5}']
];

const $ = (id) => document.getElementById(id);
const el = {
  dot: $('dot'),
  statusText: $('statusText'),
  btnPause: $('btnPause'),
  btnSettings: $('btnSettings'),
  onboarding: $('onboarding'),
  approvals: $('approvals'),
  activity: $('activity'),
  actMeta: $('actMeta'),
  toolName: $('toolName'),
  toolArgs: $('toolArgs'),
  btnRun: $('btnRun'),
  toolOut: $('toolOut'),
  settings: $('settings'),
  bridgeUrl: $('bridgeUrl'),
  token: $('token'),
  mode: $('mode'),
  allowEval: $('allowEval'),
  badge: $('badge'),
  blockedHosts: $('blockedHosts'),
  btnSave: $('btnSave'),
  btnCdp: $('btnCdp'),
  btnReconnect: $('btnReconnect'),
  cdpHint: $('cdpHint'),
  version: $('version')
};

let current = null;
let requestSeq = 0;
const waiters = new Map();

const port = chrome.runtime.connect({ name: 'panel' });
port.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === 'state') {
    current = msg.state;
    render();
  } else if (msg.type === 'activity') {
    if (current) {
      current.activity = [...(current.activity || []), msg.entry].slice(-60);
      renderActivity();
    }
  } else if (msg.type === 'tool_result' && waiters.has(msg.requestId)) {
    const { resolve } = waiters.get(msg.requestId);
    waiters.delete(msg.requestId);
    resolve(msg);
  }
});

function callTool(name, args) {
  const requestId = 'r' + (++requestSeq);
  return new Promise((resolve) => {
    waiters.set(requestId, { resolve });
    port.postMessage({ type: 'run_tool', name, args, requestId });
    setTimeout(() => {
      if (waiters.has(requestId)) {
        waiters.delete(requestId);
        resolve({ ok: false, error: { message: 'Нет ответа от service worker' } });
      }
    }, 90000);
  });
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderStatus() {
  if (!current) return;
  const connected = !!current.connected;
  el.dot.className = 'dot' + (connected ? ' on' : (current.lastError ? ' warn' : ''));
  const parts = [connected ? 'Мост подключён' : (current.lastError ? 'Ошибка подключения' : 'Нет связи с мостом')];
  if (connected) parts.push('режим: ' + (current.settings.mode === 'auto' ? 'авто' : 'с подтверждением'));
  if (current.cdp) parts.push('CDP');
  if (current.settings.paused) parts.push('ОСТАНОВЛЕН');
  el.statusText.textContent = parts.join(' · ');
  el.statusText.title = current.lastError || '';
  el.btnPause.textContent = current.settings.paused ? 'Продолжить' : 'Пауза';
  el.btnPause.classList.toggle('danger', !!current.settings.paused);
  el.onboarding.classList.toggle('hidden', !!current.settings.token || connected);
  el.version.textContent = 'v' + current.version;
  el.cdpHint.classList.toggle('hidden', !current.cdp);
}

function renderApprovals() {
  const list = (current && current.approvals) || [];
  if (!list.length) {
    el.approvals.innerHTML = '';
    return;
  }
  el.approvals.innerHTML = list.map((a) => `
    <div class="approval" data-id="${esc(a.id)}">
      <div class="q">${esc(a.summary || a.name)}</div>
      <div class="where">${esc((a.tab && a.tab.url) || 'вкладка не определена')}</div>
      <div class="row">
        <button class="btn" data-act="allow">Разрешить</button>
        <button class="btn ghost" data-act="always">Всегда разрешать</button>
        <button class="btn ghost" data-act="deny">Отклонить</button>
      </div>
    </div>`).join('');
}

function renderActivity() {
  const items = (current && current.activity) || [];
  if (!items.length) {
    el.activity.innerHTML = '<li class="empty">Пока пусто. Действия агента появятся здесь.</li>';
    el.actMeta.textContent = '';
    return;
  }
  el.actMeta.textContent = items.length + ' записей';
  el.activity.innerHTML = items.slice().reverse().map((a) => `
    <li>
      <span class="ic ${a.ok ? 'ok' : 'bad'}">${a.ok ? '✓' : '✕'}</span>
      <span>
        <span class="name">${esc(a.name)}</span>
        <span class="args">${esc(a.ok ? a.args : (a.error || ''))}</span>
      </span>
      <span class="ms">${a.ms != null ? a.ms + ' ms' : ''}</span>
    </li>`).join('');
}

function renderSettings() {
  if (!current) return;
  const s = current.settings;
  if (document.activeElement !== el.bridgeUrl) el.bridgeUrl.value = s.bridgeUrl || '';
  if (document.activeElement !== el.token) el.token.value = s.token || '';
  if (document.activeElement !== el.mode) el.mode.value = s.mode || 'ask';
  if (document.activeElement !== el.allowEval) el.allowEval.checked = s.allowEval !== false;
  if (document.activeElement !== el.badge) el.badge.checked = s.badge !== false;
  if (document.activeElement !== el.blockedHosts) el.blockedHosts.value = (s.blockedHosts || []).join('\n');
}

function render() {
  renderStatus();
  renderApprovals();
  renderActivity();
  renderSettings();
}

/* ---------------------------------------------------------------- actions */

el.approvals.addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-act]');
  if (!btn) return;
  const card = btn.closest('.approval');
  port.postMessage({ type: 'approve', id: card.dataset.id, decision: btn.dataset.act });
  card.remove();
});

el.btnPause.addEventListener('click', async () => {
  const paused = !(current && current.settings.paused);
  await chrome.runtime.sendMessage({ type: 'set_settings', settings: { paused } });
});

el.btnSettings.addEventListener('click', () => {
  el.settings.classList.toggle('hidden');
});

el.btnSave.addEventListener('click', async () => {
  const blockedHosts = el.blockedHosts.value.split('\n').map((s) => s.trim()).filter(Boolean);
  const res = await chrome.runtime.sendMessage({
    type: 'set_settings',
    settings: {
      bridgeUrl: el.bridgeUrl.value.trim(),
      token: el.token.value.trim(),
      mode: el.mode.value,
      allowEval: el.allowEval.checked,
      badge: el.badge.checked,
      blockedHosts
    }
  });
  if (res && res.state) {
    current = res.state;
    render();
  }
  flash('Сохранено');
});

el.btnReconnect.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'reconnect' });
  flash('Переподключаюсь…');
});

el.btnCdp.addEventListener('click', async () => {
  try {
    const granted = await chrome.permissions.request({ permissions: ['debugger'] });
    flash(granted ? 'Отладка страниц включена' : 'Отладка не разрешена');
  } catch (err) {
    flash('Ошибка: ' + err.message);
  }
});

el.btnRun.addEventListener('click', async () => {
  let args = {};
  try {
    args = el.toolArgs.value.trim() ? JSON.parse(el.toolArgs.value) : {};
  } catch (err) {
    showOut({ ok: false, error: 'Некорректный JSON: ' + err.message });
    return;
  }
  el.btnRun.disabled = true;
  el.btnRun.textContent = '…';
  const res = await callTool(el.toolName.value, args);
  el.btnRun.disabled = false;
  el.btnRun.textContent = 'Выполнить';
  showOut(res.ok ? res.result : res.error);
});

el.toolName.addEventListener('change', () => {
  const found = TOOL_SAMPLES.find((t) => t[0] === el.toolName.value);
  if (found) el.toolArgs.value = found[1];
});

function showOut(value) {
  el.toolOut.classList.remove('hidden');
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (text && text.length > 4000) text = text.slice(0, 4000) + '\n…';
  el.toolOut.textContent = text;
}

let flashTimer = null;
function flash(text) {
  el.actMeta.textContent = text;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => renderActivity(), 2500);
}

/* ------------------------------------------------------------------- init */

el.toolName.innerHTML = TOOL_SAMPLES
  .map(([name]) => `<option value="${esc(name)}">${esc(name)}</option>`)
  .join('');
el.toolArgs.value = '{}';

chrome.runtime.sendMessage({ type: 'get_state' }).then((res) => {
  if (res && res.state) {
    current = res.state;
    render();
  }
}).catch(() => {});
