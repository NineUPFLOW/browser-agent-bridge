/**
 * Page reader shared by the content script and the tests.
 *
 * Turns a live DOM into compact Markdown where every interactive element is
 * rendered as `[role "name"](#N)`. The numbers are stable handles that the
 * click/type/select tools resolve back to elements, so an agent never has to
 * guess CSS selectors.
 *
 * Nothing here touches globals: everything is passed in (doc, win), which makes
 * the module testable under jsdom.
 */
(function (root) {
  'use strict';

  var SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME', 'FRAME',
    'OBJECT', 'EMBED', 'LINK', 'META', 'HEAD', 'AUDIO', 'VIDEO', 'SOURCE', 'TRACK',
    'MAP', 'AREA', 'BASE', 'PARAM'
  ]);

  var BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'CAPTION', 'DD', 'DETAILS',
    'DIALOG', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HGROUP', 'HR', 'HTML', 'LEGEND',
    'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY',
    'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL'
  ]);

  var INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'combobox', 'searchbox', 'textbox', 'slider', 'spinbutton',
    'treeitem', 'gridcell'
  ]);

  var BLOCK_DISPLAYS = new Set([
    'block', 'flow-root', 'flex', 'grid', 'table', 'table-row', 'table-cell',
    'list-item', 'inline-flex', 'inline-grid', 'inline-block'
  ]);

  var HEADINGS = { H1: 1, H2: 2, H3: 3, H4: 4, H5: 5, H6: 6 };

  function clean(s) {
    if (!s) return '';
    return String(s).replace(/\s+/g, ' ').trim();
  }

  function clip(s, n) {
    s = clean(s);
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  function shortUrl(href) {
    if (!href) return '';
    if (href.indexOf('data:') === 0) return 'data:…';
    if (href.length > 120) return href.slice(0, 117) + '…';
    return href;
  }

  function styleOf(el, win) {
    try {
      return win.getComputedStyle(el);
    } catch (e) {
      return null;
    }
  }

  function isVisible(el, win) {
    if (!el || el.nodeType !== 1) return false;
    if (el.hasAttribute('hidden')) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    var st = styleOf(el, win);
    if (!st) return true;
    if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
    var op = parseFloat(st.opacity);
    if (!isNaN(op) && op === 0) return false;
    if (st.display === 'contents') return true;
    if (!win.__ohNoLayout) {
      var r = el.getBoundingClientRect();
      if (r && r.width === 0 && r.height === 0) return false;
    }
    return true;
  }

  function labelFor(el, id) {
    if (!id) return '';
    var doc = el.ownerDocument;
    var safe = String(id).replace(/["\\]/g, '\\$&');
    var lab = null;
    try {
      lab = doc.querySelector('label[for="' + safe + '"]');
    } catch (e) {
      lab = null;
    }
    return lab ? clean(lab.textContent) : '';
  }

  function accessibleName(el, win) {
    var aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria && clean(aria)) return clean(aria);

    var labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
    if (labelledBy) {
      var doc = el.ownerDocument;
      var parts = labelledBy.split(/\s+/).map(function (id) {
        var n = doc.getElementById(id);
        return n ? clean(n.textContent) : '';
      });
      var joined = clean(parts.join(' '));
      if (joined) return joined;
    }

    var tag = el.tagName;

    if (tag === 'IMG') return clean(el.getAttribute('alt') || el.getAttribute('title') || '');

    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      var byFor = labelFor(el, el.getAttribute('id'));
      if (byFor) return byFor;
      var wrapper = el.closest ? el.closest('label') : null;
      if (wrapper) {
        var wt = clean(wrapper.textContent);
        if (wt) return wt;
      }
      var title = el.getAttribute('title');
      if (title && clean(title)) return clean(title);
      var ph = el.getAttribute('placeholder');
      if (ph && clean(ph)) return clean(ph);
      if (tag === 'INPUT' && (el.type === 'submit' || el.type === 'button' || el.type === 'reset')) {
        return clean(el.value || el.getAttribute('value') || '');
      }
      if (tag === 'SELECT' && el.options && el.options.length) {
        return clean(el.options[0].textContent);
      }
      return clean(el.getAttribute('name') || '');
    }

    var titleAttr = el.getAttribute('title');
    var text = clean(el.textContent);
    if (text) return clip(text, 200);
    if (titleAttr) return clean(titleAttr);
    return '';
  }

  function roleOf(el) {
    var tag = el.tagName;
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : null;
    if (tag === 'BUTTON') return 'button';
    if (tag === 'SELECT') return 'select';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SUMMARY') return 'summary';
    if (tag === 'INPUT') {
      var t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'hidden') return null;
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button';
      if (t === 'file') return 'file';
      if (t === 'range') return 'slider';
      return 'textbox';
    }
    var roleAttr = (el.getAttribute('role') || '').toLowerCase();
    if (roleAttr && INTERACTIVE_ROLES.has(roleAttr)) {
      return roleAttr === 'searchbox' ? 'textbox' : roleAttr;
    }
    var ce = el.getAttribute('contenteditable');
    if (ce === '' || ce === 'true' || ce === 'plaintext-only') return 'textbox';
    if (el.hasAttribute('onclick')) return 'clickable';
    return null;
  }

  function interactiveInfo(el, win) {
    var role = roleOf(el);
    if (!role) return null;
    if (!isVisible(el, win)) return null;

    var info = { role: role, name: accessibleName(el, win), state: '', disabled: false };

    if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
      info.disabled = true;
      info.state = 'disabled';
    } else if (role === 'checkbox' || role === 'radio') {
      var checked = 'checked' in el ? !!el.checked : el.getAttribute('aria-checked') === 'true';
      info.state = checked ? 'checked' : 'unchecked';
    } else if (role === 'select') {
      var opts = el.options ? Array.prototype.slice.call(el.options) : [];
      var chosen = opts.filter(function (o) { return o.selected; }).map(function (o) { return clean(o.textContent); });
      var list = opts.slice(0, 12).map(function (o) { return clip(o.textContent, 30); }).join(' | ');
      info.state = (chosen.length ? 'value="' + clip(chosen.join(', '), 40) + '" ' : '') +
        (list ? 'options: ' + list + (opts.length > 12 ? ' …' : '') : '');
    } else if (role === 'textbox' || role === 'combobox' || role === 'searchbox' || role === 'spinbutton') {
      var v = '';
      try { v = el.value || ''; } catch (e) { v = ''; }
      if (!v && el.isContentEditable) v = clean(el.textContent);
      if (v) info.state = 'value="' + clip(v, 60) + '"';
      else {
        var ph = el.getAttribute('placeholder');
        if (ph) info.state = 'placeholder="' + clip(ph, 60) + '"';
      }
    } else if (role === 'link') {
      var href = el.getAttribute('href') || '';
      if (href) info.state = '→ ' + shortUrl(href);
    }

    return info;
  }

  function isBlockLevel(el, win) {
    if (BLOCK_TAGS.has(el.tagName)) return true;
    var st = styleOf(el, win);
    return !!(st && BLOCK_DISPLAYS.has(st.display));
  }

  function hasBlockChild(el, win) {
    var kids = el.children || [];
    for (var i = 0; i < kids.length; i++) {
      if (isBlockLevel(kids[i], win)) return true;
    }
    return false;
  }

  function extract(doc, win, opts) {
    var o = opts || {};
    var maxChars = o.maxChars == null ? 60000 : o.maxChars;
    var maxRefs = o.maxRefs == null ? 1500 : o.maxRefs;
    var assignRef = typeof o.assignRef === 'function' ? o.assignRef : function () { return null; };

    var refs = [];
    var out = '';
    var line = '';
    var depth = 0;
    var truncated = false;
    var seen = 0;

    function indent() {
      return depth > 1 ? '  '.repeat(depth - 1) : '';
    }

    function flush() {
      // Keep leading spaces (list indentation), drop trailing ones.
      var t = line.replace(/\s+$/, '');
      line = '';
      if (!t.trim()) return;
      out += t + '\n';
    }

    function blank() {
      flush();
      if (out && !/\n\n$/.test(out)) out += '\n';
    }

    function addText(s) {
      if (!s || truncated) return;
      var t = clean(s);
      if (!t) return;
      if (line && !/\s$/.test(line)) line += ' ';
      line += t;
      if (line.length > 4000) flush();
    }

    function checkBudget() {
      if (out.length > maxChars) truncated = true;
    }

    function walkChildren(el) {
      var kids = el.childNodes;
      for (var i = 0; i < kids.length; i++) {
        if (truncated) return;
        walk(kids[i]);
      }
    }

    function codeBlock(el, lang) {
      var code = (el.textContent || '').replace(/\r/g, '');
      code = code.replace(/^\n+|\n+$/g, '');
      if (!code) return;
      if (code.length > 2000) code = code.slice(0, 2000) + '\n…';
      flush();
      out += '```' + (lang || '') + '\n' + code + '\n```\n\n';
    }

    function table(el) {
      flush();
      var rows = el.querySelectorAll('tr');
      var limit = Math.min(rows.length, 60);
      for (var i = 0; i < limit; i++) {
        if (truncated) return;
        var cells = rows[i].children;
        var parts = [];
        for (var j = 0; j < cells.length; j++) {
          var cell = cells[j];
          var savedOut = out;
          var savedLine = line;
          out = '';
          line = '';
          walkChildren(cell);
          flush();
          var text = clean(out);
          out = savedOut;
          line = savedLine;
          parts.push(clip(text, 120));
        }
        if (!parts.join('').trim()) continue;
        out += '| ' + parts.join(' | ') + ' |\n';
      }
      if (rows.length > limit) out += '| … ' + (rows.length - limit) + ' rows omitted |\n';
      out += '\n';
    }

    function interactive(el, info) {
      var ref = refs.length < maxRefs ? assignRef(el) : null;
      if (ref != null) {
        refs.push({
          ref: ref,
          role: info.role,
          name: info.name,
          tag: el.tagName.toLowerCase(),
          disabled: info.disabled
        });
      }
      var label = clip(info.name, 160);
      var token = '[' + info.role +
        (label ? ' "' + label + '"' : '') +
        (info.state ? ' ' + info.state : '') +
        '](#' + (ref == null ? '?' : ref) + ')';

      if (isBlockLevel(el, win)) {
        flush();
        line = indent() + token;
        flush();
      } else {
        addText(token);
      }

      var textLen = clean(el.textContent).length;
      if (textLen > 140 || hasBlockChild(el, win)) {
        blank();
        walkChildren(el);
        blank();
      }
    }

    function walk(node) {
      if (truncated) return;
      if (!node) return;
      if (node.nodeType === 3) {
        addText(node.nodeValue);
        return;
      }
      if (node.nodeType !== 1) return;

      var el = node;
      if (SKIP_TAGS.has(el.tagName)) return;
      if (!isVisible(el, win)) return;

      seen++;

      var info = interactiveInfo(el, win);
      if (info) {
        interactive(el, info);
        checkBudget();
        return;
      }

      var tag = el.tagName;

      if (HEADINGS[tag]) {
        flush();
        line = indent() + '#'.repeat(HEADINGS[tag]) + ' ';
        walkChildren(el);
        flush();
        blank();
        checkBudget();
        return;
      }

      if (tag === 'PRE') {
        codeBlock(el);
        checkBudget();
        return;
      }

      if (tag === 'CODE') {
        var code = clean(el.textContent);
        if (code) addText('`' + clip(code, 300) + '`');
        return;
      }

      if (tag === 'IMG') {
        var alt = clean(el.getAttribute('alt') || '');
        var src = el.getAttribute('src') || '';
        if (!alt && !src) return;
        if (el.getAttribute('width') === '1' || el.getAttribute('height') === '1') return;
        addText('![' + clip(alt, 100) + '](' + shortUrl(src) + ')');
        return;
      }

      if (tag === 'TABLE') {
        table(el);
        checkBudget();
        return;
      }

      if (tag === 'BR') {
        flush();
        return;
      }

      if (tag === 'HR') {
        blank();
        out += '---\n\n';
        return;
      }

      if (tag === 'LI') {
        flush();
        line = indent() + '- ';
        walkChildren(el);
        flush();
        checkBudget();
        return;
      }

      if (tag === 'UL' || tag === 'OL') {
        flush();
        depth++;
        walkChildren(el);
        depth--;
        blank();
        return;
      }

      if (tag === 'BLOCKQUOTE') {
        blank();
        var savedOut = out;
        var savedLine = line;
        out = '';
        line = '';
        walkChildren(el);
        flush();
        var quoted = out.trim().split('\n').map(function (l) { return '> ' + l; }).join('\n');
        out = savedOut;
        line = savedLine;
        if (quoted) out += quoted + '\n\n';
        return;
      }

      if (tag === 'P' || tag === 'DD' || tag === 'DT' || tag === 'FIGCAPTION' ||
          tag === 'CAPTION' || tag === 'LEGEND' || tag === 'SUMMARY') {
        flush();
        line = indent();
        walkChildren(el);
        flush();
        blank();
        checkBudget();
        return;
      }

      if (BLOCK_TAGS.has(tag)) {
        flush();
        walkChildren(el);
        blank();
        checkBudget();
        return;
      }

      walkChildren(el);
    }

    var body = doc.body || doc.documentElement;
    if (body) walk(body);

    flush();

    var text = out.replace(/\n{3,}/g, '\n\n').trim();

    if (truncated || text.length > maxChars) {
      text = text.slice(0, maxChars).trimEnd() +
        '\n\n… [обрезано: страница длиннее ' + maxChars + ' символов, увеличьте maxChars или работайте с текущим фрагментом]';
    }

    var refsOut = refs.slice(0, 400);

    return {
      text: text,
      refs: refsOut,
      refCount: refs.length,
      refsTruncated: refs.length > refsOut.length,
      stats: { elements: seen, chars: text.length }
    };
  }

  function findMatches(doc, win, query, opts) {
    var o = opts || {};
    var q = clean(query).toLowerCase();
    var limit = o.limit == null ? 20 : o.limit;
    var roleFilter = o.role ? String(o.role).toLowerCase() : null;
    var assignRef = typeof o.assignRef === 'function' ? o.assignRef : function () { return null; };
    var found = [];

    if (!q) return found;

    var all = doc.querySelectorAll('body *');
    for (var i = 0; i < all.length && found.length < limit; i++) {
      var el = all[i];
      if (SKIP_TAGS.has(el.tagName)) continue;
      if (!isVisible(el, win)) continue;

      var info = interactiveInfo(el, win);
      var role = info ? info.role : (HEADINGS[el.tagName] ? 'heading' : null);
      if (!role) {
        // Leaf text only: otherwise every ancestor of a match would match too.
        if (el.children && el.children.length > 0) continue;
        role = 'text';
      }
      if (roleFilter && role !== roleFilter) continue;

      var hay = info ? info.name : clean(el.textContent);
      if (!hay) continue;
      if (!info && hay.length > 400) continue;
      if (hay.toLowerCase().indexOf(q) === -1) continue;

      var covered = false;
      for (var j = 0; j < found.length; j++) {
        if (found[j].el === el || (found[j].el.contains && found[j].el.contains(el))) {
          covered = true;
          break;
        }
      }
      if (covered) continue;

      var ref = assignRef(el);
      found.push({
        el: el,
        ref: ref,
        role: role || el.tagName.toLowerCase(),
        name: clip(hay, 200),
        disabled: info ? info.disabled : false
      });
    }

    return found.map(function (f) {
      return { ref: f.ref, role: f.role, name: f.name, disabled: f.disabled };
    });
  }

  function centerPoint(el, win) {
    var r = el.getBoundingClientRect();
    var vw = win.innerWidth || 0;
    var vh = win.innerHeight || 0;
    return {
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      width: Math.round(r.width),
      height: Math.round(r.height),
      inViewport: r.top >= 0 && r.left >= 0 && r.bottom <= vh && r.right <= vw,
      visible: r.width > 0 && r.height > 0
    };
  }

  root.OHExtract = {
    extract: extract,
    findMatches: findMatches,
    centerPoint: centerPoint,
    isVisible: isVisible,
    accessibleName: accessibleName,
    interactiveInfo: interactiveInfo,
    roleOf: roleOf,
    clean: clean,
    clip: clip
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
