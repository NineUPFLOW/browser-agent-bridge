#!/usr/bin/env node
/**
 * MCP server (stdio, newline-delimited JSON-RPC). Works with Claude Desktop,
 * Claude Code, Cursor, OpenHands, or any other MCP client.
 *
 * It is a thin client of the local bridge: the browser work happens in Chrome.
 */
import readline from 'node:readline';
import { loadToken, DEFAULT_BRIDGE_URL } from './lib/token.mjs';
import { TOOL_DEFINITIONS } from './lib/tools.mjs';

// A closed pipe (| head) must not crash the process.
process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
  throw err;
});

const BASE = (process.env.BROWSER_AGENT_URL || DEFAULT_BRIDGE_URL).replace(/\/+$/, '');
const TOKEN = loadToken();
const VERSION = '2.0.0';
const SUPPORTED_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];

const INSTRUCTIONS = `Browser Agent Bridge управляет настоящим Chrome пользователя.

Порядок работы:
1. tabs_list — какие вкладки открыты. Работайте в существующей вкладке, если это уместно, иначе tab_open/navigate.
2. read_page — компактный Markdown страницы. Интерактивные элементы размечены как [button "Текст"](#12).
3. Действуйте по номеру: click {ref: 12}, type {ref: 12, text: "..."}, select_option {ref: 12, label: "..."}.
4. После действия, меняющего страницу, снова вызывайте read_page (номера могли обновиться).
5. Если элемент не найден — find {query: "текст"} или read_page с большим maxChars.

Правила:
- Номера (#12) живут только для текущего документа. После навигации они недействительны.
- Не выдумывайте CSS-селекторы: сначала read_page/find, потом click по ref.
- Пользователь видит каждое действие и может остановить агента; в режиме подтверждений действие ждёт разрешения.
- Ошибки: STALE_REF → перечитайте страницу; RESTRICTED_PAGE → chrome:// и веб-стор недоступны; NO_EXTENSION → расширение не подключено к мосту.
- Скриншот возвращается как изображение. Для длинных страниц используйте fullPage (нужен CDP) или scroll + повторный screenshot.`;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function callBridge(name, args, timeoutMs) {
  let res;
  try {
    res = await fetch(BASE + '/v1/tool', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + TOKEN
      },
      body: JSON.stringify({ name, args, timeoutMs })
    });
  } catch (err) {
    throw new Error(
      `Мост недоступен по адресу ${BASE}. Запустите \`npm run bridge\` в отдельном терминале. (${err.message})`
    );
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error('Мост вернул не-JSON ответ (HTTP ' + res.status + ')');
  }
  if (!data.ok) {
    const e = new Error((data.error && data.error.message) || 'Ошибка моста');
    e.code = (data.error && data.error.code) || 'BRIDGE_ERROR';
    throw e;
  }
  return data.result;
}

function textContent(text) {
  return { type: 'text', text };
}

function formatResult(name, result) {
  if (!result || typeof result !== 'object') return String(result);

  if (name === 'read_page') {
    const head = `URL: ${result.url}\nЗаголовок: ${result.title}\nЭлементов с номерами: ${result.refCount}\n\n`;
    return head + (result.text || '');
  }

  if (name === 'find') {
    if (!result.matches || !result.matches.length) return 'Ничего не найдено.';
    return result.matches
      .map((m) => `#${m.ref} ${m.role} "${m.name}"${m.disabled ? ' (disabled)' : ''}`)
      .join('\n');
  }

  if (name === 'tabs_list') {
    return (result.tabs || [])
      .map((t) => `${t.active ? '*' : ' '} [${t.tabId}] ${t.title || '(без названия)'} — ${t.url}${t.group ? ' (группа: ' + t.group + ')' : ''}`)
      .join('\n');
  }

  if (name === 'page_logs') {
    if (!result.entries || !result.entries.length) return 'Консоль пуста.';
    return result.entries.map((e) => `[${e.level}] ${e.text}`).join('\n');
  }

  return JSON.stringify(result, null, 2);
}

function toContent(name, result) {
  if (result && typeof result.dataUrl === 'string' && result.dataUrl.startsWith('data:')) {
    const match = /^data:([^;]+);base64,([\s\S]*)$/.exec(result.dataUrl);
    if (match) {
      const rest = { ...result };
      delete rest.dataUrl;
      return [
        { type: 'image', data: match[2], mimeType: match[1] },
        textContent(JSON.stringify(rest, null, 2))
      ];
    }
  }
  let text = formatResult(name, result);
  if (typeof text !== 'string') text = String(text);
  if (text.length > 200000) text = text.slice(0, 200000) + '\n… [обрезано]';
  return [textContent(text)];
}

async function handleToolsCall(id, params) {
  const name = params && params.name;
  const args = (params && params.arguments) || {};
  if (!TOOL_DEFINITIONS.some((t) => t.name === name)) {
    return reply(id, {
      content: [textContent(`Неизвестный инструмент: ${name}`)],
      isError: true
    });
  }
  try {
    const result = await callBridge(name, args, params && params.timeoutMs);
    reply(id, { content: toContent(name, result), isError: false });
  } catch (err) {
    reply(id, {
      content: [textContent(`Ошибка ${err.code || 'TOOL_FAILED'}: ${err.message}`)],
      isError: true
    });
  }
}

function handle(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    const requested = params && params.protocolVersion;
    const version = SUPPORTED_VERSIONS.includes(requested) ? requested : '2025-06-18';
    reply(id, {
      protocolVersion: version,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'browser-agent-bridge', version: VERSION },
      instructions: INSTRUCTIONS
    });
    return;
  }

  if (!method) return;

  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'notifications/cancelled') return;

  switch (method) {
    case 'ping':
      reply(id, {});
      return;
    case 'tools/list':
      reply(id, {
        tools: TOOL_DEFINITIONS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: t.annotations
        }))
      });
      return;
    case 'tools/call':
      handleToolsCall(id, params).catch((err) => replyError(id, -32603, String(err.message)));
      return;
    case 'resources/list':
      reply(id, { resources: [] });
      return;
    case 'prompts/list':
      reply(id, { prompts: [] });
      return;
    default:
      if (id != null) replyError(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    process.stderr.write('[mcp] пропущена строка, не JSON\n');
    return;
  }
  try {
    handle(msg);
  } catch (err) {
    if (msg && msg.id != null) replyError(msg.id, -32603, String(err.message));
  }
});

rl.on('close', () => process.exit(0));

process.stderr.write(`[mcp] browser-agent-bridge ${VERSION} → ${BASE}\n`);
if (!TOKEN) process.stderr.write('[mcp] токен не найден: задайте BROWSER_AGENT_TOKEN или запустите npm run bridge\n');
