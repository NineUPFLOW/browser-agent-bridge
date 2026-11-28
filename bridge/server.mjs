#!/usr/bin/env node
/**
 * The bridge: one process, two protocols.
 *
 *   Chrome extension  --WebSocket /agent-->  bridge  <--HTTP /v1/*--  any agent
 *
 * It only routes: every action still runs inside Chrome, in the extension.
 */
import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WsConnection, writeHandshake, writeHttpError } from './lib/ws.mjs';
import { TOOL_DEFINITIONS, TOOL_NAMES } from './lib/tools.mjs';
import { loadToken, DEFAULT_BRIDGE_URL } from './lib/token.mjs';

const VERSION = '1.0.1';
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
    startedAt: Date.now()
  };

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

  function callTool(name, args, timeoutMs = 90000) {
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

    const id = randomUUID();
    const conn = state.extension;

    return new Promise((resolve, reject) => {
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
      const body = renderHome(!!state.extension, state.extensionInfo);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
      return;
    }

    const isApi = url.pathname.startsWith('/v1/');
    if (!isApi) return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Нет такого пути' } });

    const candidate = bearer(req) || req.headers['x-agent-token'] || url.searchParams.get('token');
    if (!tokenOk(candidate)) {
      return json(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: 'Неверный токен. Возьмите его из вывода `npm run bridge`.' } });
    }

    if (url.pathname === '/v1/tools' && req.method === 'GET') {
      return json(res, 200, {
        ok: true,
        connected: !!state.extension,
        tools: TOOL_DEFINITIONS
      });
    }

    if (url.pathname === '/v1/tool' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch (err) {
        return json(res, 400, { ok: false, error: { code: 'BAD_JSON', message: 'Некорректный JSON: ' + err.message } });
      }
      try {
        const result = await callTool(body.name, body.args || {}, body.timeoutMs);
        return json(res, 200, { ok: true, result });
      } catch (err) {
        return json(res, err.status || 500, {
          ok: false,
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
    get connected() { return !!state.extension; }
  };
}

function renderHome(connected, info) {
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

  startBridge({ port, host })
    .then((bridge) => {
      process.stdout.write('\n\x1b[36m◈ Browser Agent Bridge\x1b[0m\n');
      process.stdout.write(`  HTTP   ${bridge.url}\n`);
      process.stdout.write(`  WS     ${bridge.wsUrl}\n`);
      process.stdout.write(`  Токен  \x1b[1m${bridge.token}\x1b[0m\n\n`);
      process.stdout.write('  1) Вставьте токен в панели расширения (⚙ → Токен)\n');
      process.stdout.write('  2) Агент: npm run mcp  (MCP)  или  HTTP /v1/tool\n');
      process.stdout.write('  3) Проверка: npm run cli -- status\n\n');
      process.stdout.write(`  Статус: ${DEFAULT_BRIDGE_URL}\n\n`);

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
