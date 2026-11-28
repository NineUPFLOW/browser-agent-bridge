#!/usr/bin/env node
/**
 * Client for the local Browser Agent bridge. No dependencies, no API keys: the
 * only credential is the runtime token the bridge writes next to itself, and an
 * agent that runs on the same machine can read it.
 *
 *   import { BrowserAgentClient } from './sdk/browser-agent-client.mjs';
 *   const client = new BrowserAgentClient();
 *   await client.connect();
 *   const page = await client.getPage();
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_URL = 'http://127.0.0.1:8765';
const PROTOCOL_VERSION = '1.0';

export class BrowserAgentError extends Error {
  constructor(code, message, { id = null, status = 0, hint = '' } = {}) {
    super(message);
    this.name = 'BrowserAgentError';
    this.code = code;
    this.id = id;
    this.status = status;
    this.hint = hint;
  }
}

function defaultTokenCandidates() {
  const home = os.homedir();
  return [
    path.join(process.cwd(), 'bridge', '.token'),
    path.join(home, '.browser-agent', 'token'),
    path.join(home, '.config', 'browser-agent', 'token')
  ];
}

function readToken(explicit) {
  if (explicit) return explicit;
  if (process.env.BROWSER_AGENT_TOKEN) return process.env.BROWSER_AGENT_TOKEN.trim();
  for (const file of defaultTokenCandidates()) {
    try {
      const value = fs.readFileSync(file, 'utf8').trim();
      if (value) return value;
    } catch { /* not there */ }
  }
  return '';
}

export class BrowserAgentClient {
  constructor({ url = process.env.BROWSER_AGENT_URL || DEFAULT_URL, token = '', fetchImpl } = {}) {
    this.url = String(url).replace(/\/+$/, '');
    this.token = readToken(token);
    this.fetch = fetchImpl || globalThis.fetch;
    this.protocolVersion = PROTOCOL_VERSION;
    this.capabilities = null;
    this.handlers = new Map();
    this.events = null;
    this.seq = 0;
  }

  get headers() {
    const headers = { 'Content-Type': 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  async connect() {
    let res;
    try {
      res = await this.fetch(`${this.url}/v1/capabilities`, { headers: this.headers });
    } catch (err) {
      throw new BrowserAgentError('TRANSPORT_ERROR', `Мост недоступен по адресу ${this.url}: ${err.message}`, {
        hint: 'Запустите мост: npm run bridge'
      });
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      throw new BrowserAgentError(
        (body.error && body.error.code) || 'CONNECT_FAILED',
        (body.error && body.error.message) || `Мост ответил ${res.status}`,
        { status: res.status, hint: 'Запустите мост: npm run bridge' }
      );
    }
    if (String(body.protocolVersion).split('.')[0] !== PROTOCOL_VERSION.split('.')[0]) {
      throw new BrowserAgentError(
        'PROTOCOL_MISMATCH',
        `Мост говорит на протоколе ${body.protocolVersion}, клиент ждёт ${PROTOCOL_VERSION}`,
        { status: res.status }
      );
    }
    this.capabilities = body;
    return body;
  }

  async disconnect() {
    if (this.events) {
      this.events.abort();
      this.events = null;
    }
  }

  /** One request, one response envelope: {id, success, result, error}. */
  async call(action, params = {}, { timeoutMs = 90000, signal } = {}) {
    const id = `req_${Date.now().toString(36)}_${(this.seq += 1)}`;
    const controller = new AbortController();
    const onAbort = () => {
      controller.abort();
      this.fetch(`${this.url}/v1/cancel`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify({ id })
      }).catch(() => {});
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(onAbort, timeoutMs);

    let res;
    try {
      res = await this.fetch(`${this.url}/v1/tool`, {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify({ id, action, params, timeoutMs, protocolVersion: PROTOCOL_VERSION }),
        signal: controller.signal
      });
    } catch (err) {
      if (err.name === 'AbortError') throw new BrowserAgentError('CANCELLED', `Запрос ${id} отменён`, { id });
      throw new BrowserAgentError('TRANSPORT_ERROR', err.message, { id });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.success === false || body.ok === false) {
      const error = body.error || {};
      throw new BrowserAgentError(error.code || 'TOOL_FAILED', error.message || `HTTP ${res.status}`, {
        id: body.id || id,
        status: res.status
      });
    }
    return body.result;
  }

  /* ------------------------------------------------------------- tools */

  status() { return this.call('status'); }
  getTabs() { return this.call('tabs_context'); }
  getActiveTab() { return this.call('status').then((s) => s.activeTab); }
  getPage(params = {}) { return this.call('read_page', params); }
  getDOM(params = {}) { return this.call('get_page_text', params); }
  getAccessibilityTree(params = {}) { return this.call('read_page', { mode: 'full', ...params }); }
  getInteractiveElements(params = {}) { return this.call('read_page', { filter: 'interactive', ...params }); }
  getPageDiff(params = {}) { return this.call('page_diff', params); }
  find(params) { return this.call('find', params); }

  navigate(url, params = {}) { return this.call('navigate', { url, ...params }); }
  goBack(tabId) { return this.call('navigate', { url: 'back', tabId }); }
  goForward(tabId) { return this.call('navigate', { url: 'forward', tabId }); }
  reload(tabId) { return this.call('navigate', { url: 'reload', tabId }); }

  openTab(url, params = {}) { return this.call('tab_open', { url, ...params }); }
  closeTab(tabId) { return this.call('tab_close', { tabId }); }
  switchTab(tabId) { return this.call('tab_activate', { tabId }); }

  click(params) { return this.call('click', params); }
  doubleClick(params) { return this.call('click', { clickCount: 2, ...params }); }
  hover(params) { return this.call('hover', params); }
  type(params) { return this.call('type', params); }
  clear(params) { return this.call('form_input', { value: '', ...params }); }
  pressKey(key, params = {}) { return this.call('press_key', { key, ...params }); }
  selectOption(params) { return this.call('select_option', params); }
  check(params) { return this.call('form_input', { value: true, ...params }); }
  uncheck(params) { return this.call('form_input', { value: false, ...params }); }
  submit(params = {}) { return this.call('press_key', { key: 'Enter', ...params }); }
  scroll(params = {}) { return this.call('scroll', params); }
  screenshot(params = {}) { return this.call('screenshot', params); }
  evaluate(code, params = {}) { return this.call('eval', { code, ...params }); }

  waitForElement(params) { return this.call('wait_for', { kind: 'element', ...params }); }
  waitForText(params) { return this.call('wait_for', { kind: 'text', ...params }); }
  waitForUrl(params) { return this.call('wait_for', { kind: 'url', ...params }); }
  waitForNavigation(params = {}) { return this.call('wait_for', { kind: 'navigation', ...params }); }
  waitForDomChange(params = {}) { return this.call('wait_for', { kind: 'change', ...params }); }

  batch(actions, params = {}) { return this.call('browser_batch', { actions, ...params }); }

  /* ------------------------------------------------------------ events */

  on(event, handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event).add(handler);
    return () => this.handlers.get(event).delete(handler);
  }

  emit(event, payload) {
    for (const handler of this.handlers.get(event) || []) {
      try { handler(payload); } catch { /* a subscriber must not break the stream */ }
    }
    for (const handler of this.handlers.get('*') || []) {
      try { handler({ event, payload }); } catch { /* ignore */ }
    }
  }

  /** Server-sent events: tab./page./dom./agent. */
  subscribeEvents({ signal } = {}) {
    const controller = new AbortController();
    if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });
    this.events = controller;

    const run = async () => {
      const res = await this.fetch(`${this.url}/v1/events`, { headers: this.headers, signal: controller.signal });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop();
        for (const frame of frames) {
          const event = /^event:\s*(.+)$/m.exec(frame);
          const data = /^data:\s*(.+)$/m.exec(frame);
          if (!event) continue;
          let payload = null;
          if (data) {
            try { payload = JSON.parse(data[1]); } catch { payload = data[1]; }
          }
          this.emit(event[1].trim(), payload);
        }
      }
    };

    run().catch((err) => {
      if (err.name !== 'AbortError') this.emit('error', { message: err.message, code: 'EVENTS_CLOSED' });
    });
    return () => controller.abort();
  }
}

export default BrowserAgentClient;
