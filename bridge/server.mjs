#!/usr/bin/env node
/**
 * The bridge: one process, two protocols.
 *
 *   Chrome extension  --WebSocket /agent-->  bridge  <--HTTP /v1/*--  any agent
 *
 * It only routes: every action still runs inside Chrome, in the extension.
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { open as openBrowser } from './lib/browser.mjs';
import { startTunnel } from './lib/tunnel.mjs';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WsConnection, writeHandshake, writeHttpError } from './lib/ws.mjs';
import { extensionId } from './lib/extension-id.mjs';
import { checkUpdate, applyUpdate, extensionVersion } from './lib/update.mjs';
import { TOOL_DEFINITIONS, TOOL_NAMES } from './lib/tools.mjs';
import { loadToken, DEFAULT_BRIDGE_URL } from './lib/token.mjs';

let tunnelUrl = '';

export function setTunnelUrl(url) {
  tunnelUrl = url || '';
}

const VERSION = '2.1.0';
const PROTOCOL_VERSION = '1.0';
const MAX_BODY = 2 * 1024 * 1024;

export class BridgeError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, content-type, x-agent-token',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new BridgeError('BODY_TOO_LARGE', 'Тело запроса больше 2 МБ', 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function startBridge(options = {}) {
  const host = options.host || '127.0.0.1';
  const token = options.token || loadToken({ create: true });
  const quiet = !!options.quiet;

  const state = {
    extension: null,
    extensionInfo: null,
    pending: new Map(),
    sse: new Set(),
    sessions: new Map(),   // sessionId -> { sessionId, agentId, capabilities, createdAt, lastActivity }
    startedAt: Date.now()
  };

  const SESSION_TTL_MS = 30 * 60 * 1000;

  function touchSession(sessionId) {
    const session = state.sessions.get(sessionId);
    if (session) session.lastActivity = Date.now();
    return session;
  }

  function pruneSessions() {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [id, session] of state.sessions) {
      if (session.lastActivity < cutoff) state.sessions.delete(id);
    }
  }

  function emitEvent(type, data) {
    const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of state.sse) {
      try { res.write(payload); } catch { state.sse.delete(res); }
    }
  }

  function tokenOk(candidate) {
    if (!candidate) return false;
    const a = Buffer.from(String(candidate));
    const b = Buffer.from(token);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  function callTool(name, args, timeoutMs = 90000, externalId = '') {
    if (!TOOL_NAMES.includes(name)) {
      throw new BridgeError('UNKNOWN_TOOL', `Неизвестный инструмент: ${name}`, 400);
    }
    if (!state.extension) {
      throw new BridgeError(
        'NO_EXTENSION',
        'Расширение Chrome не подключено. Откройте Chrome, установите Browser Agent Bridge и укажите токен в панели расширения.',
        503
      );
    }

    const id = externalId || randomUUID();
    const conn = state.extension;

    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        state.pending.delete(id);
        reject(new BridgeError('TIMEOUT', `Инструмент ${name} не ответил за ${timeoutMs} мс`, 504));
      }, timeoutMs);

      state.pending.set(id, { resolve, reject, timer, name });

      const sent = conn.send({ id, type: 'tool', name, args: args || {} });
      if (!sent) {
        clearTimeout(timer);
        state.pending.delete(id);
        reject(new BridgeError('SEND_FAILED', 'Не удалось отправить команду расширению', 502));
      }
    });

    promise.id = id;
    return promise;
  }

  /** Best effort: the extension stops the wait loop, a CDP call already in
   *  flight still finishes there. Callers are told exactly that. */
  function cancelTool(id) {
    const pending = state.pending.get(id);
    if (!pending) return false;
    clearTimeout(pending.timer);
    state.pending.delete(id);
    if (state.extension) state.extension.send({ id, type: 'cancel' });
    pending.reject(new BridgeError('CANCELLED', 'Запрос отменён вызывающей стороной', 499));
    return true;
  }

  function attach(conn) {
    state.extension = conn;
    state.extensionInfo = null;

    conn.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'result') {
        const pending = state.pending.get(msg.id);
        if (!pending) return;
        state.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) pending.resolve(msg.result);
        else {
          const err = msg.error || {};
          pending.reject(new BridgeError(err.code || 'TOOL_FAILED', err.message || 'Ошибка инструмента', 400));
        }
        return;
      }

      if (msg.type === 'hello') {
        state.extensionInfo = msg;
        emitEvent('extension', { connected: true, ...msg });
        if (!quiet) {
          process.stdout.write(`\x1b[32m[bridge]\x1b[0m расширение подключено (v${msg.version || '?'})\n`);
        }
        return;
      }

      if (msg.type === 'ping') conn.send({ type: 'pong' });
    });

    conn.on('close', () => {
      if (state.extension === conn) {
        state.extension = null;
        state.extensionInfo = null;
        emitEvent('extension', { connected: false });
        if (!quiet) process.stdout.write('\x1b[33m[bridge]\x1b[0m расширение отключилось\n');
      }
      for (const [id, pending] of state.pending) {
        clearTimeout(pending.timer);
        pending.reject(new BridgeError('EXTENSION_DISCONNECTED', 'Расширение отключилось во время выполнения', 502));
        state.pending.delete(id);
      }
    });

    conn.on('error', () => { /* close handler cleans up */ });
  }

  function handleUpgrade(req, socket) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return writeHttpError(socket, 400, 'bad url');
    }
    if (url.pathname !== '/agent') return writeHttpError(socket, 404, 'unknown websocket path');

    const candidate = url.searchParams.get('token') || req.headers['x-agent-token'] || bearer(req);
    if (!tokenOk(candidate)) return writeHttpError(socket, 401, 'bad token');

    if (!writeHandshake(req, socket)) return writeHttpError(socket, 400, 'bad handshake');
    attach(new WsConnection(socket));
  }

  async function handleHttp(req, res) {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'authorization, content-type, x-agent-token',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
      });
      res.end();
      return;
    }

    // The token, handed to the extension only: the origin must be the pinned
    // extension id, so a web page cannot read it even though the bridge serves
    // plain HTTP on localhost.
    if (url.pathname === '/pair/token') {
      const id = extensionId();
      const origin = String(req.headers.origin || '');
      const expected = id ? `chrome-extension://${id}` : '';
      // A page always sends Origin, and only the pinned extension may match it.
      // An extension worker sometimes sends no Origin at all, so its claimed id
      // header is trusted only in that case — a page cannot fake it without a
      // preflight, and a preflight always carries Origin.
      const claimed = String(req.headers['x-browser-agent-extension'] || '');
      const allowed = id ? (origin ? origin === expected : claimed === id) : false;
      const body = allowed => JSON.stringify(allowed
        ? { ok: true, token, bridgeUrl: `ws://${req.headers.host || url.host}/agent` }
        : { ok: false, error: { code: 'PAIR_ORIGIN', message: 'Токен выдаётся только расширению с закреплённым id' } });

      if (!allowed) {
        const text = body(false);
        res.writeHead(403, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(text),
          'Cache-Control': 'no-store',
          Vary: 'Origin'
        });
        res.end(text);
        return;
      }

      const text = body(true);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
        ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
        Vary: 'Origin'
      });
      res.end(text);
      return;
    }

    if (url.pathname === '/pair') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderPair(token, `ws://${req.headers.host || url.host}/agent`));
      return;
    }

    if (url.pathname === '/update') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderUpdate(token));
      return;
    }

    if (url.pathname === '/health') {
      return json(res, 200, {
        ok: true,
        extension: !!state.extension,
        extensionVersion: state.extensionInfo ? state.extensionInfo.version : null,
        uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
        version: VERSION
      });
    }

    if (url.pathname === '/') {
      const body = renderHome(!!state.extension, state.extensionInfo, token);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
      return;
    }

    
/** Streamable-HTTP MCP: what cloud connectors (Claude, ChatGPT, IDE plugins) speak. */
async function handleMcp(req, res) {
  let payload;
  try {
    payload = JSON.parse((await readBody(req)) || '{}');
  } catch (err) {
    return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: ' + err.message } });
  }

  const messages = Array.isArray(payload) ? payload : [payload];
  const replies = [];

  for (const msg of messages) {
    const id = msg && msg.id !== undefined ? msg.id : null;
    const method = msg && msg.method;

    if (method === 'initialize') {
      replies.push({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'browser-agent-bridge', version: VERSION }
        }
      });
      continue;
    }

    if (method === 'tools/list') {
      replies.push({
        jsonrpc: '2.0',
        id,
        result: {
          tools: TOOL_DEFINITIONS.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema || { type: 'object', properties: {} },
            annotations: tool.annotations
          }))
        }
      });
      continue;
    }

    if (method === 'tools/call') {
      const name = msg.params && msg.params.name;
      const args = (msg.params && msg.params.arguments) || {};
      try {
        const result = await callTool(name, args);
        replies.push({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result).slice(0, 20000) }], isError: false }
        });
      } catch (err) {
        replies.push({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: err.message }], isError: true }
        });
      }
      continue;
    }

    if (method === 'ping') {
      replies.push({ jsonrpc: '2.0', id, result: {} });
      continue;
    }

    if (method && method.startsWith('notifications/')) continue;

    if (id !== null) {
      replies.push({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } });
    }
  }

  if (!replies.length) {
    res.writeHead(202, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  const body = Array.isArray(payload) ? replies : replies[0];
  const text = JSON.stringify(body);
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'Mcp-Session-Id': 'browser-agent'
  });
  res.end(text);
}

    if (url.pathname === '/mcp') {
      if (!tokenOk(bearer(req) || url.searchParams.get('token'))) {
        return json(res, 401, { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Needs the bridge token' } });
      }
      return handleMcp(req, res);
    }

    const isApi = url.pathname.startsWith('/v1/');
    if (!isApi) return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Нет такого пути' } });

    const candidate = bearer(req) || req.headers['x-agent-token'] || url.searchParams.get('token');
    if (!tokenOk(candidate)) {
      return json(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'Неверный токен. Возьмите его из вывода `npm run bridge`.' } });
    }

    if (url.pathname === '/v1/connector') {
      const base = tunnelUrl || `http://${req.headers.host || url.host}`;
      return json(res, 200, {
        ok: true,
        public: Boolean(tunnelUrl),
        url: `${base}/mcp?token=${encodeURIComponent(token)}`,
        mcp: `${base}/mcp`
      });
    }

    if (url.pathname === '/v1/update/check' && req.method === 'POST') {
      try {
        return json(res, 200, { ok: true, ...(await checkUpdate()) });
      } catch (err) {
        return json(res, 502, { ok: false, error: { code: 'UPDATE_CHECK', message: err.message } });
      }
    }

    if (url.pathname === '/v1/update/apply' && req.method === 'POST') {
      try {
        const body = JSON.parse((await readBody(req)) || '{}');
        const result = await applyUpdate({ assetUrl: body.assetUrl });
        return json(res, 200, { ok: true, ...result });
      } catch (err) {
        return json(res, 500, { ok: false, error: { code: 'UPDATE_APPLY', message: err.message } });
      }
    }

    if (url.pathname === '/v1/tools' && req.method === 'GET') {
      return json(res, 200, {
        ok: true,
        connected: !!state.extension,
        tools: TOOL_DEFINITIONS
      });
    }

    if (url.pathname === '/v1/session' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch (err) {
        return json(res, 400, { ok: false, success: false, error: { code: 'BAD_JSON', message: err.message } });
      }
      pruneSessions();
      const session = {
        sessionId: randomUUID(),
        agentId: String(body.agentId || 'anonymous').slice(0, 64),
        capabilities: Array.isArray(body.capabilities) ? body.capabilities.slice(0, 32) : [],
        createdAt: Date.now(),
        lastActivity: Date.now()
      };
      state.sessions.set(session.sessionId, session);
      emitEvent('agent.connected', { sessionId: session.sessionId, agentId: session.agentId });
      return json(res, 201, { ok: true, success: true, session });
    }

    if (url.pathname === '/v1/sessions' && req.method === 'GET') {
      pruneSessions();
      return json(res, 200, { ok: true, success: true, sessions: [...state.sessions.values()] });
    }

    if (url.pathname === '/v1/sessions' && req.method === 'DELETE') {
      const sessionId = url.searchParams.get('sessionId') || '';
      const removed = state.sessions.delete(sessionId);
      if (removed) emitEvent('agent.disconnected', { sessionId });
      return json(res, removed ? 200 : 404, {
        ok: removed, success: removed,
        error: removed ? null : { code: 'NO_SESSION', message: 'Нет такой сессии' }
      });
    }

    if (url.pathname === '/v1/capabilities') {
      return json(res, 200, {
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        bridgeVersion: VERSION,
        connected: !!state.extension,
        transports: ['http', 'websocket', 'sse', 'mcp', 'cli'],
        features: { cancel: true, events: true, batches: true, safeMode: true, timeout: true },
        limits: { maxToolTimeoutMs: 300000, defaultToolTimeoutMs: 90000 },
        tools: TOOL_NAMES
      });
    }

    if (url.pathname === '/v1/cancel' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch (err) {
        return json(res, 400, { ok: false, success: false, error: { code: 'BAD_JSON', message: err.message } });
      }
      const stopped = cancelTool(String(body.id || ''));
      return json(res, stopped ? 200 : 404, {
        ok: stopped, success: stopped, id: body.id || null,
        error: stopped ? null : { code: 'NOT_PENDING', message: 'Запроса с таким id нет' }
      });
    }

    if (url.pathname === '/v1/tool' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch (err) {
        return json(res, 400, { ok: false, error: { code: 'BAD_JSON', message: 'Некорректный JSON: ' + err.message } });
      }
      if (body.sessionId) touchSession(String(body.sessionId));
      const action = body.action || body.name;
      const params = body.params || body.args || {};
      const requestedId = typeof body.id === 'string' && body.id ? body.id : '';
      let call;
      try {
        call = callTool(action, params, body.timeoutMs, requestedId);
      } catch (err) {
        return json(res, err.status || 400, {
          ok: false, success: false, id: requestedId || null,
          protocolVersion: PROTOCOL_VERSION, result: null,
          error: { code: err.code || 'TOOL_FAILED', message: err.message }
        });
      }
      try {
        const result = await call;
        return json(res, 200, {
          ok: true, success: true, id: call.id, protocolVersion: PROTOCOL_VERSION, result, error: null
        });
      } catch (err) {
        return json(res, err.status || 500, {
          ok: false, success: false, id: call.id, protocolVersion: PROTOCOL_VERSION, result: null,
          error: { code: err.code || 'TOOL_FAILED', message: err.message }
        });
      }
    }

    if (url.pathname === '/v1/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*'
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ connected: !!state.extension })}\n\n`);
      state.sse.add(res);
      const keepAlive = setInterval(() => {
        try { res.write(': keep-alive\n\n'); } catch { /* ignore */ }
      }, 20000);
      req.on('close', () => {
        clearInterval(keepAlive);
        state.sse.delete(res);
      });
      return;
    }

    return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Нет такого пути' } });
  }

  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch((err) => {
      if (res.headersSent) return;
      json(res, 500, { ok: false, error: { code: 'INTERNAL', message: String(err && err.message) } });
    });
  });
  server.on('upgrade', handleUpgrade);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 8765, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const port = server.address().port;

  async function close() {
    for (const res of state.sse) {
      try { res.end(); } catch { /* ignore */ }
    }
    state.sse.clear();
    for (const [, pending] of state.pending) {
      clearTimeout(pending.timer);
      pending.reject(new BridgeError('SHUTDOWN', 'Мост остановлен', 503));
    }
    state.pending.clear();
    if (state.extension) {
      try { state.extension.close(1001, 'bridge shutdown'); } catch { /* ignore */ }
    }
    const closed = new Promise((resolve) => server.close(resolve));
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await closed;
  }

  return {
    server,
    port,
    token,
    url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`,
    wsUrl: `ws://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/agent`,
    callTool,
    close,
    hasExtension: () => !!state.extension,
    get connected() { return !!state.extension; }
  };
}

function renderPair(token, wsUrl) {
  const id = extensionId();
  const tokenJson = JSON.stringify(token);
  const urlJson = JSON.stringify(wsUrl);
  const idJson = JSON.stringify(id);

  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Подключить расширение</title>
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f17;color:#e6edf7;
  font:15px/1.6 -apple-system,"Segoe UI",Roboto,sans-serif;padding:24px}
.card{max-width:560px;width:100%;background:#111827;border:1px solid #243044;border-radius:16px;padding:28px}
h1{font-size:20px;margin:0 0 6px}
p{margin:0 0 14px;color:#9aa9c1}
.badge{display:inline-block;padding:4px 12px;border-radius:999px;font-size:12.5px;margin-bottom:16px}
.on{background:rgba(52,211,153,.14);color:#34d399;border:1px solid rgba(52,211,153,.4)}
.off{background:rgba(248,113,113,.12);color:#f87171;border:1px solid rgba(248,113,113,.4)}
button{width:100%;padding:14px;border:0;border-radius:12px;font-size:15px;font-weight:600;cursor:pointer;
  background:#2563eb;color:#fff}
button:disabled{opacity:.6;cursor:default}
code{color:#7dd3fc;font-size:12.5px;word-break:break-all}
details{margin-top:18px;color:#8b9bb4;font-size:13px}
pre{background:#070c16;border:1px solid #243044;border-radius:10px;padding:10px;overflow:auto}
</style></head><body>
<div class="card">
  <h1>Подключить расширение</h1>
  <p>Ничего вводить не нужно: токен передаётся в расширение сам.</p>
  <div class="badge off" id="state">проверяю…</div>
  <button id="go">Подключить</button>
  <p id="msg" style="margin-top:14px"></p>
  <details>
    <summary>Расширение не найдено?</summary>
    <p>Значит его ещё нет в Chrome: <code>chrome://extensions</code> → «Режим разработчика» →
    «Загрузить распакованное» → папка <code>extension</code> из архива. Это единственное, что Chrome
    не даёт сделать за вас.</p>
    <p>Если Chrome был закрыт, <code>start.bat</code> запускает его сразу с расширением — тогда этот
    шаг не нужен.</p>
  </details>
</div>
<script>
const TOKEN = ${tokenJson};
const BRIDGE = ${urlJson};
const EXT_ID = ${idJson};
const stateEl = document.getElementById('state');
const msgEl = document.getElementById('msg');

let paired = false;

async function refresh() {
  try {
    const res = await fetch('/health', { cache: 'no-store' });
    const h = await res.json();
    if (h.extension) {
      stateEl.className = 'badge on';
      stateEl.textContent = 'расширение подключено · v' + h.extensionVersion;
      if (!paired) msgEl.textContent = '';
    } else {
      stateEl.className = 'badge off';
      stateEl.textContent = 'расширение не подключено';
    }
    return h.extension;
  } catch {
    stateEl.className = 'badge off';
    stateEl.textContent = 'мост не отвечает';
    return false;
  }
}

document.getElementById('go').addEventListener('click', async () => {
  msgEl.textContent = '';
  if (!EXT_ID || typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
    msgEl.textContent = 'Откройте эту страницу в Chrome и убедитесь, что расширение загружено.';
    return;
  }
  try {
    chrome.runtime.sendMessage(EXT_ID, { type: 'pair', token: TOKEN, bridgeUrl: BRIDGE }, async (resp) => {
      if (chrome.runtime.lastError) {
        msgEl.textContent = 'Расширение не ответило: ' + chrome.runtime.lastError.message +
          ' — загрузите папку extension в chrome://extensions и нажмите «Подключить» ещё раз.';
        return;
      }
      if (!resp || !resp.ok) {
        msgEl.textContent = 'Отказ: ' + ((resp && resp.message) || 'неизвестная причина');
        return;
      }
      paired = true;
      msgEl.textContent = 'Токен передан (расширение v' + resp.version + '). Ждём соединение…';
      for (let i = 0; i < 20; i += 1) {
        if (await refresh()) { msgEl.textContent = 'Готово: расширение на связи.'; return; }
        await new Promise((r) => setTimeout(r, 400));
      }
      msgEl.textContent = 'Токен передан, но соединение не поднялось — проверьте адрес моста ' + BRIDGE;
    });
  } catch (err) {
    msgEl.textContent = 'Ошибка: ' + err.message;
  }
});

// No click needed: if the extension is there, pair it as soon as the page opens.
(async () => {
  const connected = await refresh();
  if (connected) { msgEl.textContent = 'Уже подключено.'; return; }
  document.getElementById('go').click();
})();
setInterval(refresh, 2000);
</script>
</body></html>`;
}

function renderUpdate(token) {
  const current = extensionVersion() || 'неизвестно';
  const tokenJson = JSON.stringify(token);
  const idJson = JSON.stringify(extensionId());

  return `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Обновление расширения</title>
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f17;color:#e6edf7;
  font:15px/1.6 -apple-system,"Segoe UI",Roboto,sans-serif;padding:24px}
.card{max-width:600px;width:100%;background:#111827;border:1px solid #243044;border-radius:16px;padding:28px}
h1{font-size:20px;margin:0 0 6px}
p{margin:0 0 12px;color:#9aa9c1}
.version{font-size:13px;color:#8b9bb4;margin-bottom:18px}
.version b{color:#e6edf7}
button{width:100%;padding:14px;border:0;border-radius:12px;font-size:15px;font-weight:600;cursor:pointer;
  background:#2563eb;color:#fff;margin-bottom:10px}
button.secondary{background:#1f2937;color:#cbd5e1}
button:disabled{opacity:.55;cursor:default}
pre{background:#070c16;border:1px solid #243044;border-radius:10px;padding:12px;overflow:auto;
  max-height:220px;font-size:12.5px;color:#9aa9c1;white-space:pre-wrap}
#msg{min-height:24px;color:#9aa9c1;margin:6px 0 0}
code{color:#7dd3fc}
</style></head><body>
<div class="card">
  <h1>Обновление расширения</h1>
  <p>Мост скачает новый релиз, распакует его на место и попросит Chrome перезагрузить расширение.
  Терминал и перетаскивание папок не нужны.</p>
  <div class="version">Сейчас: <b>v${escapeHtml(current)}</b></div>
  <button id="check" class="secondary">Проверить обновления</button>
  <button id="apply" style="display:none">Обновить</button>
  <p id="msg"></p>
  <pre id="notes" style="display:none"></pre>
  <p style="margin-top:16px"><a href="/" style="color:#7dd3fc">← назад к мосту</a></p>
</div>
<script>
const TOKEN = ${tokenJson};
const EXT_ID = ${idJson};
const msgEl = document.getElementById('msg');
const notesEl = document.getElementById('notes');
const checkBtn = document.getElementById('check');
const applyBtn = document.getElementById('apply');
let latest = null;

async function call(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify(body || {})
  });
  const data = await res.json();
  if (!data.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + res.status));
  return data;
}

checkBtn.addEventListener('click', async () => {
  msgEl.textContent = 'Спрашиваю GitHub…';
  notesEl.style.display = 'none';
  try {
    latest = await call('/v1/update/check');
    if (!latest.newer) {
      msgEl.textContent = 'Установлена последняя версия (' + latest.current + ').';
      applyBtn.style.display = 'none';
      return;
    }
    msgEl.textContent = 'Доступна ' + latest.latest + ' (у вас ' + latest.current + ').';
    applyBtn.textContent = 'Обновить до ' + latest.latest;
    applyBtn.style.display = '';
    if (latest.notes) {
      notesEl.textContent = latest.notes;
      notesEl.style.display = '';
    }
  } catch (err) {
    msgEl.textContent = 'Не получилось: ' + err.message;
  }
});

applyBtn.addEventListener('click', async () => {
  applyBtn.disabled = true;
  msgEl.textContent = 'Скачиваю и распаковываю…';
  try {
    const done = await call('/v1/update/apply', { assetUrl: latest.assetUrl });
    msgEl.textContent = 'Распаковано ' + done.files + ' файлов (v' + done.version +
      '). Перезагружаю расширение…';
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage && EXT_ID) {
      chrome.runtime.sendMessage(EXT_ID, { type: 'reload' }, () => {
        if (chrome.runtime.lastError) {
          msgEl.textContent = 'Файлы обновлены. Откройте chrome://extensions и нажмите ↻ у расширения.';
        }
      });
    } else {
      msgEl.textContent = 'Файлы обновлены. Откройте chrome://extensions и нажмите ↻ у расширения.';
    }
  } catch (err) {
    msgEl.textContent = 'Не получилось: ' + err.message;
    applyBtn.disabled = false;
  }
});
</script>
</body></html>`;
}

function renderHome(connected, info, token = '') {
  const rows = TOOL_DEFINITIONS.map((t) =>
    `<tr><td><code>${t.name}</code></td><td>${escapeHtml(t.description.split('.')[0])}.</td></tr>`
  ).join('');
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Browser Agent Bridge</title>
<style>
body{margin:0;background:#0b0f17;color:#e6edf7;font:14px/1.5 -apple-system,"Segoe UI",Roboto,sans-serif;padding:32px}
h1{font-size:20px;margin:0 0 4px}
.badge{display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;margin-bottom:18px}
.on{background:rgba(52,211,153,.15);color:#34d399;border:1px solid rgba(52,211,153,.4)}
.off{background:rgba(248,113,113,.12);color:#f87171;border:1px solid rgba(248,113,113,.4)}
table{border-collapse:collapse;width:100%;max-width:900px;margin-top:12px}
td,th{border-bottom:1px solid #243044;padding:6px 8px;text-align:left;vertical-align:top;font-size:13px}
code{color:#7dd3fc;font-size:12.5px}
.muted{color:#8b9bb4}
pre{background:#070c16;border:1px solid #243044;border-radius:10px;padding:12px;overflow:auto;max-width:900px}
</style></head><body>
<h1>Browser Agent Bridge</h1>
<div class="badge ${connected ? 'on' : 'off'}">${connected ? 'расширение подключено' + (info && info.version ? ' · v' + escapeHtml(String(info.version)) : '') : 'расширение не подключено'}</div>
<p class="muted">Мост работает. Агент подключается по HTTP/MCP, действия выполняются в Chrome.</p>
${connected ? '' : '<p class="muted">расширение ещё не подключилось</p>'}
<p><a href="/update" style="color:#7dd3fc">→ Обновление расширения</a></p>
<p><a href="#" id="connector" style="color:#7dd3fc">→ Адрес для облачного агента (MCP)</a>
<span class="muted" id="connector-out"></span></p>
<script>
document.getElementById('connector').addEventListener('click', async (event) => {
  event.preventDefault();
  const out = document.getElementById('connector-out');
  const res = await fetch('/v1/connector', { headers: { Authorization: 'Bearer ' + ${JSON.stringify(token)} } });
  const data = await res.json();
  if (!data.ok) { out.textContent = 'не получилось'; return; }
  try { await navigator.clipboard.writeText(data.url); } catch { /* clipboard may be blocked */ }
  out.textContent = data.public
    ? ' скопировано: ' + data.url
    : ' (локальный адрес, туннель не запущен — для облака нужен cloudpub/ngrok) ' + data.url;
});
</script>
<pre>curl -s http://127.0.0.1:8765/v1/tool \\
  -H "Authorization: Bearer $BROWSER_AGENT_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"read_page","args":{}}'</pre>
<table><tr><th>Инструмент</th><th>Что делает</th></tr>${rows}</table>
</body></html>`;
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.BROWSER_AGENT_PORT || 8765);
  const host = process.env.BROWSER_AGENT_HOST || '127.0.0.1';

  const shouldOpen = process.argv.includes('--open') || process.env.BROWSER_AGENT_OPEN === '1';

  startBridge({ port, host })
    .then((bridge) => {
      process.stdout.write('\n\x1b[36m◈ Browser Agent Bridge\x1b[0m\n');
      process.stdout.write(`  HTTP   ${bridge.url}\n`);
      process.stdout.write(`  WS     ${bridge.wsUrl}\n`);
      process.stdout.write('  Токен  bridge/.token — вводить его нигде не нужно\n\n');
      process.stdout.write('  Ничего вводить не нужно: расширение подключится само.\n');
      process.stdout.write('  Откройте любой чат — плашка Browser Agent будет внизу справа.\n\n');
      process.stdout.write(`  Статус: ${DEFAULT_BRIDGE_URL}\n\n`);

      const wantTunnel = process.argv.includes('--tunnel') || process.env.BROWSER_AGENT_TUNNEL === '1';
      if (wantTunnel) {
        process.stdout.write('[bridge] ищу туннель (cloudpub / ngrok / lt)…\n');
        startTunnel(port).then((tunnel) => {
          if (!tunnel.url) {
            process.stdout.write('[bridge] туннель не поднялся: ' + tunnel.reason + '\n');
            process.stdout.write('           поставьте cloudpub и запустите start-cloud.bat снова\n');
            return;
          }
          setTunnelUrl(tunnel.url);
          const connector = `${tunnel.url}/mcp?token=${encodeURIComponent(bridge.token)}`;
          process.stdout.write(`[bridge] публичный адрес: ${tunnel.url}\n`);
          process.stdout.write(`[bridge] адрес коннектора: ${connector}\n`);
          if (process.platform === 'win32') {
            try {
              const clip = spawn('clip', [], { stdio: ['pipe', 'ignore', 'ignore'] });
              clip.stdin.end(connector);
            } catch { /* clipboard is a nicety */ }
          }
        });
      }

      if (shouldOpen) {
        const target = `${bridge.url}/`;
        const extDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
        const how = openBrowser(target, { extensionDir: extDir });
        if (how === 'extension') {
          process.stdout.write('[bridge] Chrome открыт сразу с расширением — ничего загружать не нужно.\n');
        } else if (how === 'tab') {
          process.stdout.write('[bridge] Chrome уже запущен, поэтому открыл вкладку.\n');
          process.stdout.write('           Если расширения в списке нет — chrome://extensions → «Загрузить распакованное».\n');
        } else {
          process.stdout.write(`[bridge] откройте вручную: ${target}\n`);
        }
      }

      if (!bridge.hasExtension || !bridge.hasExtension()) {
        setTimeout(() => {
          if (bridge.hasExtension && bridge.hasExtension()) return;
          process.stdout.write('[bridge] расширение не подключилось. Один раз: chrome://extensions →\n');
          process.stdout.write('         «Режим разработчика» → «Загрузить распакованное» → папка extension.\n');
        }, 8000);
      }

      const shutdown = () => {
        process.stdout.write('\n[bridge] остановка…\n');
        bridge.close().then(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      process.stderr.write('[bridge] не удалось запуститься: ' + err.message + '\n');
      process.exit(1);
    });
}
