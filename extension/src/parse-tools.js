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
  const FENCE = /```([\w-]*)\s*\n([\s\S]*?)```/gi;
  const LABEL = /^\s*(?:```)?\s*(?:browser-tools?|json)\s*(?:\r?\n)?/i;
  const TAG = /<browser-tool>\s*([\s\S]*?)\s*<\/browser-tool>/gi;

  function normalizeCall(value) {
    if (!value || typeof value !== 'object') return null;
    const name = String(value.tool || value.name || '').trim();
    if (!name) return null;
    const args = value.args && typeof value.args === 'object' ? value.args : {};
    return { tool: name, args };
  }

  /** `browser-tool{"tool":…}` — what a rendered code block looks like without fences. */
  function fromLabeledBody(body) {
    const text = String(body || '').replace(LABEL, '');
    const out = [];
    const tryPush = (value) => {
      const list = Array.isArray(value) ? value : [value];
      for (const item of list) {
        const call = normalizeCall(item);
        if (call) out.push(call);
      }
    };
    try {
      tryPush(JSON.parse(text.trim()));
      return out;
    } catch { /* maybe one json per line */ }
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try { tryPush(JSON.parse(trimmed)); } catch { /* ignore */ }
    }
    return out;
  }

  function fromText(text) {
    const out = [];
    const body = String(text || '');

    for (const block of body.matchAll(FENCE)) {
      const lang = (block[1] || '').toLowerCase();
      const inner = block[2].trim();
      if (!inner) continue;
      // A plain fence is a tool block when it says so on its first line, or —
      // when the chat rewrote the fence to have no language at all (Gemini
      // shows «Фрагмент кода») — when the body is a JSON object/array with a
      // top-level "tool" key. Language-tagged fences of any other language
      // and languageless JSON without "tool" are still left alone.
      const labelled = /^(browser-tools?|json)$/.test(lang)
        || TOOL_BODY.test(inner)
        || (!lang && TOOL_KEY.test(inner) && /^[[{]/.test(inner));
      if (!labelled) continue;
      for (const call of fromLabeledBody(inner)) out.push(call);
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

  const SKIP = new Set(['SCRIPT', 'STYLE', 'SVG', 'BUTTON', 'NOSCRIPT']);

  function languageOf(pre, body) {
    const code = pre.querySelector('code');
    const fromClass = code && /language-([\w-]+)/.exec(code.className || '');
    if (fromClass) return fromClass[1].toLowerCase();
    const header = pre.querySelector('div > span, div > div');
    const label = header && textOf(header);
    if (label && /^[\w-]{2,20}$/.test(label)) return label.toLowerCase();
    const first = String(body || '').split('\n')[0].trim();
    if (/^[\w-]{2,20}$/.test(first)) return first.toLowerCase();
    return '';
  }

  function codeOf(pre) {
    const code = pre.querySelector('code');
    return (code ? code.textContent : pre.textContent) || '';
  }

  const TOOL_LANG = /^(browser-tools?|json)$/;
  const TOOL_BODY = /^\s*browser-tools?\s*[{[]/i;
  /** Top-level `"tool":` marker — how a call looks once a chat dropped the label. */
  const TOOL_KEY = /"tool"\s*:/;

  /**
   * Text for the parser, with every rendered code block wrapped back into
   * fences. Chat UIs show ```browser-tool``` as a styled <pre>; the backticks
   * are rendering, not content, so reading innerText alone loses the block.
   */
  function fencedText(el) {
    if (!el) return '';
    const pre = el.querySelector && el.querySelector('pre');
    if (!pre) return textOf(el);

    const parts = [];
    const walk = (node) => {
      for (const child of node.childNodes || []) {
        if (child.nodeType === 3) {
          parts.push(child.nodeValue);
          continue;
        }
        if (child.nodeType !== 1 || SKIP.has(child.tagName)) continue;
        if (child.tagName === 'PRE') {
          const body = codeOf(child).replace(/\s+$/, '');
          parts.push('\n```' + languageOf(child, body) + '\n' + body + '\n```\n');
          continue;
        }
        if (child.tagName === 'BR') { parts.push('\n'); continue; }
        const block = /^(DIV|P|LI|TR|H[1-6]|BLOCKQUOTE)$/.test(child.tagName);
        if (block) parts.push('\n');
        walk(child);
        if (block) parts.push('\n');
      }
    };
    walk(el);
    return parts.join('').replace(/\n{3,}/g, '\n\n').trim();
  }

  /** Tool calls that live in rendered code blocks, independent of the text pass. */
  function callsFromElement(el) {
    if (!el || !el.querySelectorAll) return [];
    const out = [];
    for (const pre of el.querySelectorAll('pre')) {
      const body = codeOf(pre);
      const lang = languageOf(pre, body);
      const unlabelledTool = !lang && TOOL_KEY.test(body) && /^\s*[[{]/.test(body);
      if (!TOOL_LANG.test(lang) && !TOOL_BODY.test(body) && !unlabelledTool) continue;
      for (const call of fromLabeledBody(body)) out.push(call);
    }
    return out;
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
        const text = fencedText(nodes[i]);
        if (text.length > 30) return text;
      }
    }

    // Fallback: the last block of text big enough to be a message, ignoring
    // our own panel and the input box.
    const candidates = [...root.querySelectorAll('div, article, section')]
      .filter((el) => !el.hasAttribute('data-browser-agent') && !el.closest('[data-browser-agent]'))
      .map((el) => ({ el, text: fencedText(el) }))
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

  /** Everything the panel needs: rendered blocks first, then the text pass. */
  function collectToolCalls(root) {
    const doc = root || (typeof document !== 'undefined' ? document : null);
    if (!doc) return [];
    for (const selector of MESSAGE_SELECTORS) {
      let nodes;
      try { nodes = [...doc.querySelectorAll(selector)]; } catch { continue; }
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        const fromBlocks = callsFromElement(nodes[i]);
        if (fromBlocks.length) return fromBlocks;
        const fromText_ = fromText(fencedText(nodes[i]));
        if (fromText_.length) return fromText_;
      }
    }
    return fromText(fencedText(doc.body || doc)).slice(0, 0);
  }

  const api = {
    extractToolCalls: fromText,
    extractFromElement: callsFromElement,
    collectToolCalls,
    lastAssistantText,
    fencedText,
    protocolPrompt,
    formatResult,
    fingerprint
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.BrowserAgentParse = api;
}(typeof globalThis !== 'undefined' ? globalThis : this));
