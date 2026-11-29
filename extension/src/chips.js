/**
 * Chip camouflage for the chat surface — plain script, no imports (MV3 content
 * scripts cannot be ES modules; tests load this through `vm`).
 *
 * A `browser-result` from a real page is 5–30k characters: rendered as a code
 * block it is taller than the screen and buries the conversation. This folds
 * OUR protocol blocks (and only ours) behind a one-line chip — adapted from
 * Studio Agent's chip camouflage and from ChatFold's fold-to-one-line UX:
 *
 *   - the text NEVER leaves the DOM (copy, search and the parser keep working);
 *     only the height is clamped and a fade marks the cut;
 *   - one click unfolds the block, one more folds it back;
 *   - a safety fuse (camoFuse) undoes everything if a sweep would hide too
 *     much at once — the chat must never go half-blind.
 */
(function attach(root) {
  const CLAMP_PX = 340;
  /** Collapse only blocks meaningfully taller than the clamp. */
  const TALL_PX = 420;
  /** One sweep may not fold more than this — anything bigger is a mistake. */
  const FUSE_MAX = 12;

  let fused = false;
  let enabled = true;

  function parseApi() {
    return root.BrowserAgentParse || null;
  }

  function bodyOf(pre) {
    const code = pre.querySelector && pre.querySelector('code');
    return String((code ? code.textContent : pre.textContent) || '').trim();
  }

  function kindOf(pre) {
    const P = parseApi();
    if (P && typeof P.protocolPreKind === 'function') {
      const kind = P.protocolPreKind(pre);
      if (kind) return kind;
    }
    return 'browser-tool';
  }

  function compact(n) {
    if (n < 1000) return String(n);
    if (n < 1e6) return String(Math.round(n / 100) / 10).replace(/\.0$/, '') + 'k';
    return String(Math.round(n / 1e5) / 10).replace(/\.0$/, '') + 'M';
  }

  function styleButton(btn) {
    btn.type = 'button';
    btn.setAttribute('data-ba-chip-btn', '1');
    btn.style.cssText = [
      'display:block',
      'margin:6px 0 10px',
      'padding:4px 12px',
      'font:11px/1.5 -apple-system,"Segoe UI",Roboto,sans-serif',
      'color:inherit',
      'background:rgba(128,128,128,.14)',
      'border:1px solid rgba(128,128,128,.32)',
      'border-radius:999px',
      'cursor:pointer',
      'opacity:.85'
    ].join(';');
    btn.addEventListener('mouseenter', () => { btn.style.opacity = '1'; });
    btn.addEventListener('mouseleave', () => { btn.style.opacity = '.85'; });
  }

  function fold(pre) {
    const body = bodyOf(pre);
    const kind = kindOf(pre);
    pre.style.maxHeight = CLAMP_PX + 'px';
    pre.style.overflow = 'hidden';
    pre.style.webkitMaskImage = 'linear-gradient(to bottom, #000 82%, transparent)';
    pre.style.maskImage = 'linear-gradient(to bottom, #000 82%, transparent)';
    pre.setAttribute('data-ba-chip', 'folded');
    let btn = pre.__baChipBtn;
    if (!btn || !btn.isConnected) {
      btn = (pre.ownerDocument || document).createElement('button');
      styleButton(btn);
      btn.addEventListener('click', () => {
        if (pre.getAttribute('data-ba-chip') === 'folded') unfold(pre);
        else fold(pre);
      });
      pre.insertAdjacentElement('afterend', btn);
      pre.__baChipBtn = btn;
    }
    btn.textContent = '▸ развернуть ' + kind + ' (' + compact(body.length) + ' символов)';
    btn.style.display = 'block';
  }

  function unfold(pre) {
    pre.style.maxHeight = '';
    pre.style.overflow = '';
    pre.style.webkitMaskImage = '';
    pre.style.maskImage = '';
    pre.setAttribute('data-ba-chip', 'open');
    const btn = pre.__baChipBtn;
    if (btn && btn.isConnected) {
      btn.textContent = '▾ свернуть';
    }
  }

  function release(pre) {
    if (!pre || !pre.getAttribute) return;
    pre.removeAttribute('data-ba-chip');
    const btn = pre.__baChipBtn;
    if (btn && btn.isConnected) btn.remove();
    pre.__baChipBtn = null;
    pre.style.maxHeight = '';
    pre.style.overflow = '';
    pre.style.webkitMaskImage = '';
    pre.style.maskImage = '';
  }

  /**
   * Fold every tall protocol block that is not folded yet.
   * Returns { folded, fused } — callers log and stop when fused.
   */
  function sweep(doc) {
    if (!enabled || fused) return { folded: 0, fused };
    const rootEl = doc || (typeof document !== 'undefined' ? document : null);
    if (!rootEl) return { folded: 0, fused };
    const P = parseApi();
    if (!P || typeof P.isProtocolPre !== 'function') return { folded: 0, fused };

    let folded = 0;
    let candidates = [];
    try {
      candidates = [...rootEl.querySelectorAll('pre')];
    } catch { return { folded: 0, fused }; }

    for (const pre of candidates) {
      const state = pre.getAttribute && pre.getAttribute('data-ba-chip');
      if (state) continue; // folded already, or the user opened it — respect it
      if (!P.isProtocolPre(pre)) continue;
      const h = pre.scrollHeight || 0;
      if (h > 0 && h < TALL_PX) continue; // short blocks stay as they are
      if (h === 0 && bodyOf(pre).length < 900) continue; // no layout info: size proxy
      fold(pre);
      folded += 1;
    }

    // camoFuse: a sweep that would hide a crowd is a bug, not a feature.
    if (folded >= FUSE_MAX) {
      reset(doc);
      fused = true;
      return { folded: 0, fused };
    }
    return { folded, fused };
  }

  /** Put every folded block back — used by the fuse and by the panel toggle. */
  function reset(doc) {
    const rootEl = doc || (typeof document !== 'undefined' ? document : null);
    if (!rootEl) return;
    let list = [];
    try {
      list = [...rootEl.querySelectorAll('pre[data-ba-chip]')];
    } catch { return; }
    for (const pre of list) release(pre);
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
