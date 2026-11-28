/**
 * Reading tool calls out of a cloud assistant's answer — plain script, no
 * imports: MV3 content scripts cannot be ES modules, and this file is also
 * loaded in tests through `vm`.
 *
 * A cloud model cannot call us over MCP, so it writes a block instead:
 *
 *   ```browser-tool
 *   {"tool": "read_page", "args": {"filter": "interactive"}}
 *   ```
 *
 * One object, a list of objects, or one JSON per line inside the fence.
 */
(function attach(root) {
  const FENCE = /```(?:browser-tool|browser-tools|json)\s*\n([\s\S]*?)```/gi;
  const TAG = /<browser-tool>\s*([\s\S]*?)\s*<\/browser-tool>/gi;

  function normalizeCall(value) {
    if (!value || typeof value !== 'object') return null;
    const name = String(value.tool || value.name || '').trim();
    if (!name) return null;
    const args = value.args && typeof value.args === 'object' ? value.args : {};
    return { tool: name, args };
  }

  function fromText(text) {
    const out = [];
    const body = String(text || '');

    for (const block of body.matchAll(FENCE)) {
      const inner = block[1].trim();
      if (!inner) continue;

      try {
        const parsed = JSON.parse(inner);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of list) {
          const call = normalizeCall(item);
          if (call) out.push(call);
        }
        continue;
      } catch { /* not one json document, try line by line */ }

      for (const line of inner.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const call = normalizeCall(JSON.parse(trimmed));
          if (call) out.push(call);
        } catch { /* ignore a broken line */ }
      }
    }

    for (const block of body.matchAll(TAG)) {
      const call = normalizeCall((() => {
        try { return JSON.parse(block[1]); } catch { return null; }
      })());
      if (call) out.push(call);
    }

    return out;
  }

  /* ------------------------------------------------------ message lookup */

  // Chat UIs rewrite their DOM constantly, so this is a list of best guesses
  // from widest to narrowest, plus a last resort: the biggest recent text.
  const MESSAGE_SELECTORS = [
    '[data-message-author-role="assistant"]',
    '[data-testid^="conversation-turn"]',
    'message-content',
    '.markdown',
    '[class*="markdown"]',
    '[class*="message"] .prose',
    '.prose',
    '[data-role="assistant"]'
  ];

  function textOf(el) {
    return (el && (el.innerText || el.textContent) || '').trim();
  }

  function lastAssistantText(doc) {
    const root = doc || (typeof document !== 'undefined' ? document : null);
    if (!root) return '';

    for (const selector of MESSAGE_SELECTORS) {
      let nodes;
      try {
        nodes = [...root.querySelectorAll(selector)];
      } catch {
        continue;
      }
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        const text = textOf(nodes[i]);
        if (text.length > 30) return text;
      }
    }

    // Fallback: the last block of text big enough to be a message, ignoring
    // our own panel and the input box.
    const candidates = [...root.querySelectorAll('div, article, section')]
      .filter((el) => !el.hasAttribute('data-browser-agent') && !el.closest('[data-browser-agent]'))
      .map((el) => ({ el, text: textOf(el) }))
      .filter((item) => item.text.length > 200);
    if (!candidates.length) return '';
    return candidates[candidates.length - 1].text;
  }

  /* ------------------------------------------------------------- prompts */

  function protocolPrompt(tools) {
    const list = (tools || []).map((t) => `- ${t.name}${t.description ? ': ' + t.description : ''}`).join('\n');
    return [
      'Ты управляешь моим браузером Chrome через расширение Browser Agent.',
      'Плагины и MCP у тебя недоступны, поэтому действие оформляй блоком:',
      '',
      '```browser-tool',
      '{"tool": "read_page", "args": {}}',
      '```',
      '',
      'Правила:',
      '1. Один блок — один вызов. Для цепочки действий пиши несколько блоков подряд.',
      '2. Я выполню их и верну результат в виде такого же блока `browser-result`.',
      '3. Не выдумывай результат: дождись моего сообщения с результатом.',
      '4. Ссылки на элементы (`ref_N`) берутся из `read_page`; после каждого перехода читай страницу заново.',
      '5. Если действие не нужно — просто отвечай обычным текстом без блоков.',
      '',
      'Доступные инструменты:',
      list || [
        'status, tabs_list, tabs_context, tabs_create, tabs_select, read_page, get_page_text,',
        'find, click, type, hover, press_key, scroll, wait_for, navigate, back, forward,',
        'screenshot, resize_window, downloads, read_console_messages, read_network_requests',
        '(полный список с описаниями приходит от моста; если инструмента нет — не вызывай его)'
      ].join('\n')
    ].join('\n');
  }

  function formatResult(results) {
    const lines = ['```browser-result'];
    for (const item of results) {
      const payload = {
        tool: item.tool,
        ok: item.ok !== false
      };
      if (item.error) payload.error = String(item.error).slice(0, 400);
      else payload.result = item.result;
      let text = JSON.stringify(payload);
      if (text.length > 1500) text = text.slice(0, 1500) + '…"}';
      lines.push(text);
    }
    lines.push('```');
    return lines.join('\n');
  }

  /** Cheap stable hash: identifies a message so the same answer runs once. */
  function fingerprint(text) {
    let hash = 5381;
    const value = String(text || '');
    for (let i = 0; i < value.length; i += 1) {
      hash = ((hash << 5) + hash + value.charCodeAt(i)) | 0;
    }
    return hash + ':' + value.length;
  }

  const api = { extractToolCalls: fromText, lastAssistantText, protocolPrompt, formatResult, fingerprint };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.BrowserAgentParse = api;
}(typeof globalThis !== 'undefined' ? globalThis : this));
