/**
 * Chip camouflage for the chat surface — plain script, no imports (MV3 content
 * scripts cannot be ES modules; tests load this through `vm`).
 *
 * Adapted from Studio Agent's camouflage: the conversation stays a conversation.
 *   - a `browser-tool` block in an answer becomes one chip «⚙ Читаю страницу»;
 *   - a `browser-result` block becomes «✓ Результат: read_page, click»;
 *   - the protocol prompt bubble becomes «Browser Agent подключён».
 * The text NEVER leaves the DOM (the parser, copy and search keep working):
 * the block is only hidden, and one click on the chip shows it again.
 * A fuse undoes everything if one sweep would hide a crowd of whole bubbles.
 */
(function attach(root) {
  /** Kept for callers that size things; blocks are hidden, not clamped. */
  const CLAMP_PX = 0;
  const TALL_PX = 0;
  /** One sweep may not hide more whole bubbles than this — anything bigger is a mistake. */
  const FUSE_MAX = 60;
  const PROMPT_MARK = 'расширение Browser Agent';
  const USER_TURN = '[data-message-author-role="user"], [data-testid="user-message"], user-query, [data-role="user"]';

  const LABELS = {
    read_page: 'Читаю страницу', get_page_text: 'Читаю текст', find: 'Ищу на странице',
    navigate: 'Перехожу', tabs_create: 'Открываю вкладку', tab_open: 'Открываю вкладку',
    tabs_select: 'Переключаю вкладку', tabs_close: 'Закрываю вкладку', click: 'Нажимаю',
    computer: 'Действую мышью', type: 'Ввожу текст', form_input: 'Заполняю поле',
    press_key: 'Нажимаю клавишу', scroll: 'Листаю', screenshot: 'Делаю снимок',
    wait_for: 'Жду', hover: 'Навожу курсор', status: 'Проверяю связь'
  };

  let fused = false;
  let enabled = true;

  function parseApi() {
    return root.BrowserAgentParse || null;
  }

  function bodyOf(pre) {
    const code = pre.querySelector && pre.querySelector('code');
    return String((code ? code.textContent : pre.textContent) || '').trim();
  }

  // Gemini and others drop the language label: a bare {"tool": …} block is still ours.
  const BARE_CALL = /^\s*[[{][\s\S]*"tool"\s*:/;

  function kindOf(pre) {
    const P = parseApi();
    const kind = P && typeof P.protocolPreKind === 'function' ? P.protocolPreKind(pre) : '';
    if (kind) return kind;
    const body = bodyOf(pre);
    if (!BARE_CALL.test(body)) return '';
    return /"ok"\s*:/.test(body) ? 'browser-result' : 'browser-tool';
  }

  /** «Результат: read_page, click» from any text that carries result lines. */
  function resultLabel(text) {
    const parts = [];
    let failed = false;
    for (const m of String(text).matchAll(/"tool"\s*:\s*"([\w-]+)"\s*,\s*"ok"\s*:\s*(true|false)/g)) {
      parts.push(m[1]);
      if (m[2] === 'false') failed = true;
    }
    return { icon: failed ? '✗' : '✓', text: 'Результат' + (parts.length ? ': ' + parts.join(', ') : '') };
  }

  /** What the chip says: human steps for calls, tool names with ✓/✗ for results. */
  function labelFor(pre) {
    const body = bodyOf(pre);
    if (kindOf(pre) === 'browser-result') return resultLabel(body);
    const P = parseApi();
    let calls = [];
    try { calls = P ? P.extractToolCalls('```browser-tool\n' + body.replace(/^\s*browser-tools?\s*/i, '') + '\n```') : []; } catch { calls = []; }
    const names = calls.map((c) => LABELS[c.tool] || c.tool);
    return { icon: '⚙', text: names.length ? names.join(' → ') : 'Действие в браузере' };
  }

  function chipButton(doc, onClick) {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-ba-chip-btn', '1');
    btn.style.cssText = [
      'display:inline-flex', 'align-items:center', 'gap:6px', 'max-width:100%',
      'width:auto', 'height:auto', 'flex:none', 'align-self:flex-start', 'box-sizing:border-box',
      'margin:4px 0 8px', 'padding:4px 12px',
      'font:12px/1.5 ui-sans-serif,system-ui,"Segoe UI",Roboto,sans-serif',
      'color:inherit', 'background:rgba(45,212,191,.10)',
      'border:1px solid rgba(45,212,191,.35)', 'border-radius:999px',
      'cursor:pointer', 'text-align:left', 'overflow:hidden', 'text-overflow:ellipsis', 'white-space:nowrap'
    ].join(';');
    btn.addEventListener('click', onClick);
    return btn;
  }

  function paint(btn, icon, text, open) {
    btn.textContent = icon + ' ' + text + (open ? '  ▾ скрыть' : '  ▸');
    btn.title = open ? 'Скрыть' : 'Показать как есть';
  }

  /* ------------------------------------------------------ protocol blocks */

  function fold(pre) {
    const doc = pre.ownerDocument || document;
    const { icon, text } = labelFor(pre);
    pre.style.display = 'none';
    pre.setAttribute('data-ba-chip', 'folded');
    let btn = pre.__baChipBtn;
    if (!btn || !btn.isConnected) {
      btn = chipButton(doc, () => {
        if (pre.getAttribute('data-ba-chip') === 'folded') unfold(pre);
        else fold(pre);
      });
      pre.insertAdjacentElement('beforebegin', btn);
      pre.__baChipBtn = btn;
    }
    paint(btn, icon, text, false);
  }

  function unfold(pre) {
    pre.style.display = '';
    pre.setAttribute('data-ba-chip', 'open');
    const btn = pre.__baChipBtn;
    if (btn && btn.isConnected) {
      const { icon, text } = labelFor(pre);
      paint(btn, icon, text, true);
    }
  }

  function release(pre) {
    if (!pre || !pre.getAttribute) return;
    pre.removeAttribute('data-ba-chip');
    const btn = pre.__baChipBtn;
    if (btn && btn.isConnected) btn.remove();
    pre.__baChipBtn = null;
    pre.style.display = '';
  }

  /* --------------------------------------------- the protocol prompt bubble */

  function hideTurn(turn, icon, text) {
    const doc = turn.ownerDocument || document;
    const kids = [...turn.children].filter((k) => !k.hasAttribute('data-ba-chip-btn'));
    for (const k of kids) {
      k.setAttribute('data-ba-hidden', k.style.display || '');
      k.style.display = 'none';
    }
    turn.setAttribute('data-ba-turn', 'folded');
    const btn = chipButton(doc, () => {
      const open = turn.getAttribute('data-ba-turn') === 'folded';
      for (const k of turn.querySelectorAll(':scope > [data-ba-hidden]')) {
        k.style.display = open ? k.getAttribute('data-ba-hidden') : 'none';
      }
      turn.setAttribute('data-ba-turn', open ? 'open' : 'folded');
      paint(btn, icon, text, open);
    });
    paint(btn, icon, text, false);
    turn.insertBefore(btn, turn.firstChild);
  }

  function showTurn(turn) {
    for (const k of turn.querySelectorAll(':scope > [data-ba-hidden]')) {
      k.style.display = k.getAttribute('data-ba-hidden');
      k.removeAttribute('data-ba-hidden');
    }
    const btn = turn.querySelector(':scope > [data-ba-chip-btn]');
    if (btn) btn.remove();
    turn.removeAttribute('data-ba-turn');
  }

  const PROMPT_HEAD = 'Ты управляешь моим браузером';
  const EDITABLE = 'textarea, input, [contenteditable=""], [contenteditable="true"]';

  /** Never hide a block that holds the chat's input or our own panel: the chat would go dead. */
  function safeToHide(el) {
    try {
      return !el.querySelector(EDITABLE + ', [data-browser-agent], form') && !el.closest(EDITABLE);
    } catch { return false; }
  }

  /**
   * Sites that do not mark user turns (Arena, OpenHands…): find our own text
   * directly — the protocol prompt and plain-text results — and return the
   * smallest element that holds all of it.
   */
  function ownTextBlocks(rootEl) {
    const out = [];
    const doc = rootEl.ownerDocument || rootEl;
    const body = rootEl.body || rootEl;
    if (!doc.createTreeWalker || !body) return out;
    const walker = doc.createTreeWalker(body, 4 /* SHOW_TEXT */);
    const seen = new Set();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const v = n.nodeValue || '';
      const isPrompt = v.includes(PROMPT_HEAD);
      const isResult = !isPrompt && /^\W*browser-result/.test(v);
      if (!isPrompt && !isResult) continue;
      const start = n.parentElement;
      if (!start || start.closest(EDITABLE) || start.closest('pre, [data-ba-turn], [data-browser-agent], a, nav, aside, header, [data-sidebar], [role="navigation"], [role="banner"]')) continue;
      try {
        const view = doc.defaultView;
        if (view && view.getComputedStyle(start).textOverflow === 'ellipsis') continue; // a one-line title
      } catch { /* no layout info */ }
      if (/\btruncate\b/.test(String(start.className || ''))) continue;
      let el = start;
      if (isPrompt) {
        // Climb until the element holds the whole prompt (it ends with the tool
        // list / task) — a few levels at most, never up to a page container.
        for (let k = 0; k < 6 && el.parentElement && !/Доступные инструменты|Задача:/.test(el.textContent || ''); k += 1) el = el.parentElement;
        if (!/Доступные инструменты|Задача:/.test(el.textContent || '')) continue;
      }
      if (el === body || seen.has(el) || !safeToHide(el)) continue;
      seen.add(el);
      const task = isPrompt ? (/Задача:\s*([^\n]{1,80})/.exec(el.textContent || '') || [])[1] : '';
      out.push(isPrompt
        ? { el, icon: '🔌', text: 'Browser Agent подключён' + (task ? ' · ' + task.trim() : '') }
        : { el, ...resultLabel(el.textContent || '') });
    }
    return out;
  }

  /**
   * Hide every protocol block and prompt bubble not handled yet.
   * Returns { folded, fused } — callers log and stop when fused.
   */
  function sweep(doc) {
    if (!enabled || fused) return { folded: 0, fused };
    const rootEl = doc || (typeof document !== 'undefined' ? document : null);
    if (!rootEl) return { folded: 0, fused };
    const P = parseApi();
    if (!P || typeof P.isProtocolPre !== 'function') return { folded: 0, fused };

    let folded = 0;
    let turns = 0;
    let pres = [];
    let users = [];
    try {
      pres = [...rootEl.querySelectorAll('pre')];
      users = [...rootEl.querySelectorAll(USER_TURN)];
    } catch { return { folded: 0, fused }; }

    for (const turn of users) {
      if (turn.hasAttribute('data-ba-turn')) continue;
      if (turn.parentElement && turn.parentElement.closest('[data-ba-turn]')) continue;
      const text = String(turn.textContent || '');
      // Our own messages in the user's bubble: the protocol prompt, and results
      // that a chat renders as plain text (Gemini shows no code block there).
      if (!safeToHide(turn)) continue;
      if (text.includes(PROMPT_MARK)) hideTurn(turn, '🔌', 'Browser Agent подключён к чату');
      else if (/```\s*browser-result|^\W*(?:Ваш запрос\s*)?browser-result/.test(text)) {
        const { icon, text: label } = resultLabel(text);
        hideTurn(turn, icon, label);
      } else continue;
      turns += 1;
    }

    for (const hit of ownTextBlocks(rootEl)) {
      if (hit.el.closest('[data-ba-turn]') || hit.el.querySelector('[data-ba-turn]')) continue;
      hideTurn(hit.el, hit.icon, hit.text);
      turns += 1;
    }

    for (const pre of pres) {
      if (pre.getAttribute && pre.getAttribute('data-ba-chip')) continue; // done, or opened by the user
      if (pre.closest && pre.closest('[data-ba-turn]')) continue; // inside the prompt bubble
      if (pre.parentElement && pre.parentElement.closest('pre')) continue; // nested <pre>: one chip per block
      if (!kindOf(pre)) continue;
      fold(pre);
      folded += 1;
    }

    // camoFuse: hiding a crowd of whole bubbles at once is a bug, not a feature.
    if (turns > FUSE_MAX) {
      reset(doc);
      fused = true;
      return { folded: 0, fused };
    }
    return { folded: folded + turns, fused };
  }

  /** Put everything back — used by the fuse and by the panel toggle. */
  function reset(doc) {
    const rootEl = doc || (typeof document !== 'undefined' ? document : null);
    if (!rootEl) return;
    try {
      for (const pre of rootEl.querySelectorAll('pre[data-ba-chip]')) release(pre);
      for (const turn of rootEl.querySelectorAll('[data-ba-turn]')) showTurn(turn);
    } catch { /* nothing to restore */ }
  }

  function setEnabled(on, doc) {
    enabled = !!on;
    if (!enabled) reset(doc);
    if (enabled) fused = false;
  }

  function isFused() { return fused; }

  const api = { sweep, reset, setEnabled, isFused, fold, unfold, release, CLAMP_PX, TALL_PX, FUSE_MAX };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.BrowserAgentChips = api;
}(typeof globalThis !== 'undefined' ? globalThis : this));
