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

  /** Refs are strings in the `ref_N` form, the same shape Claude in Chrome uses. */
  function refLabel(n) {
    return 'ref_' + n;
  }

  /** Accepts 12, "12", "ref_12" or "#12". Returns a number or null. */
  function parseRef(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
    var m = /(\d+)\s*$/.exec(String(value).trim());
    if (!m) return null;
    var n = Number(m[1]);
    return Number.isFinite(n) ? n : null;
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
          ref: refLabel(ref),
          id: ref,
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
        '](#' + (ref == null ? 'ref_?' : refLabel(ref)) + ')';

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

  var TREE_ROLES = {
    H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
    UL: 'list', OL: 'list', LI: 'listitem', DL: 'list', DT: 'term', DD: 'definition',
    TABLE: 'table', TR: 'row', TD: 'cell', TH: 'columnheader',
    IMG: 'image', P: 'paragraph', BLOCKQUOTE: 'blockquote', PRE: 'code', HR: 'separator',
    FORM: 'form', NAV: 'navigation', MAIN: 'main', HEADER: 'banner', FOOTER: 'contentinfo',
    ASIDE: 'complementary', FIGURE: 'figure', FIGCAPTION: 'caption', IFRAME: 'iframe',
    DETAILS: 'group', SUMMARY: 'button'
  };

  var CONTAINER_ROLES = {
    list: 1, table: 1, row: 1, form: 1, navigation: 1, main: 1, banner: 1,
    contentinfo: 1, complementary: 1, region: 1, group: 1, figure: 1, definition: 1
  };

  function ownText(el) {
    var s = '';
    var kids = el.childNodes;
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].nodeType === 3) s += ' ' + kids[i].nodeValue;
    }
    return clean(s);
  }

  var INTERACTIVE_SEL = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],' +
    '[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"])';

  function hasInteractiveChild(el) {
    try {
      return !!el.querySelector(INTERACTIVE_SEL);
    } catch (e) {
      return false;
    }
  }

  /**
   * Accessibility-tree view: one node per line, refs as `[ref_12]`.
   * Closer to what screen readers (and Claude in Chrome) consume than Markdown.
   */
  function extractTree(doc, win, opts) {
    var o = opts || {};
    var filter = o.filter === 'interactive' ? 'interactive' : 'all';
    // filter:"текст" — grep mode: keep the lines that contain the text and the
    // ancestor lines above them. "interactive"/"all"/empty keep the old meaning.
    var textQuery = '';
    if (typeof o.filter === 'string' && o.filter !== 'interactive' && o.filter !== 'all') {
      textQuery = clean(o.filter).toLowerCase();
    }
    var maxDepth = o.depth == null ? 15 : o.depth;
    var maxChars = o.maxChars == null ? 50000 : o.maxChars;
    var maxNodes = o.maxNodes == null ? 4000 : o.maxNodes;
    var assignRef = typeof o.assignRef === 'function' ? o.assignRef : function () { return null; };

    var lines = [];
    var refs = [];
    var nodes = 0;
    var chars = 0;
    var truncated = false;

    function push(text, depth) {
      var line = '  '.repeat(depth) + text;
      lines.push(line);
      chars += line.length + 1;
      if (chars > maxChars) truncated = true;
    }

    function describe(el, info, role, name) {
      var parts = [role];
      if (name) parts.push('"' + name.replace(/"/g, '\\"') + '"');

      if (info) {
        if (info.state) parts.push(info.state);
        var type = el.getAttribute('type');
        if (type && role !== 'checkbox' && role !== 'radio') parts.push('type=' + type);
        var ph = el.getAttribute('placeholder');
        if (ph && !(info.state && info.state.indexOf('placeholder=') >= 0)) {
          parts.push('placeholder="' + clip(ph, 60) + '"');
        }
        var nm = el.getAttribute('name');
        if (nm) parts.push('name=' + nm);
      } else if (el.tagName === 'IMG') {
        var src = el.getAttribute('src') || '';
        if (src) parts.push('src=' + shortUrl(src));
      } else if (el.tagName === 'IFRAME') {
        var isrc = el.getAttribute('src') || '';
        if (isrc) parts.push('src=' + shortUrl(isrc));
      }

      return parts.join(' ');
    }

    function visit(el, depth) {
      if (truncated) return;
      if (!el || el.nodeType !== 1) return;
      if (SKIP_TAGS.has(el.tagName) && el.tagName !== 'IFRAME') return;
      if (!isVisible(el, win)) return;

      if (++nodes > maxNodes) {
        truncated = true;
        return;
      }

      var info = el.tagName === 'IFRAME' ? null : interactiveInfo(el, win);
      var role = info ? info.role : (TREE_ROLES[el.tagName] || null);

      var name = '';
      if (info) name = info.name;
      else if (role === 'heading' || role === 'cell' || role === 'columnheader' || role === 'listitem') {
        name = clean(el.textContent);
        if (!name) name = '';
        if (!hasInteractiveChild(el)) name = name || ownText(el);
        else name = ownText(el);
      } else if (role) {
        if (el.tagName === 'IMG') {
          name = clean(el.getAttribute('alt') || el.getAttribute('title') || '');
        } else if (!CONTAINER_ROLES[role]) {
          name = ownText(el);
          if (!name && !hasInteractiveChild(el)) name = clean(el.textContent);
        }
      }

      var emitted = false;
      if (info) {
        var ref = refs.length < 2000 ? assignRef(el) : null;
        if (ref != null) {
          refs.push({
            ref: refLabel(ref),
            id: ref,
            role: info.role,
            name: info.name,
            tag: el.tagName.toLowerCase(),
            disabled: info.disabled
          });
        }
        var line = describe(el, info, info.role, clip(info.name, 200)) +
          (ref == null ? '' : ' [' + refLabel(ref) + ']');
        push(line, depth);
        emitted = true;

        if (el.tagName === 'SELECT' && el.options) {
          for (var i = 0; i < el.options.length && i < 100; i++) {
            var opt = el.options[i];
            push('option "' + clip(clean(opt.textContent), 80) + '"' + (opt.selected ? ' selected' : ''), depth + 1);
          }
          return;
        }
      } else if (role && filter === 'all') {
        if (!(role === 'paragraph' && !name)) {
          push(clip(describe(el, null, role, role === 'img' ? name : clip(name, 300)), 400), depth);
          emitted = true;
        }
      } else if (!role) {
        var text = ownText(el);
        if (text) {
          if (filter === 'all') push('text "' + clip(text, 300) + '"', depth);
          return;
        }
      }

      var next = emitted ? depth + 1 : depth;
      if (next > maxDepth) return;

      var kids = el.children || [];
      for (var k = 0; k < kids.length; k++) {
        if (truncated) return;
        visit(kids[k], next);
      }
    }

    var roots = Array.isArray(o.nodes) && o.nodes.length ? o.nodes : null;
    var root = roots ? null : (o.root || doc.body || doc.documentElement);
    if (roots) {
      for (var ri = 0; ri < roots.length; ri++) {
        if (truncated) break;
        visit(roots[ri], 0);
      }
    } else if (root) visit(root, 0);

    if (textQuery && lines.length) {
      // Grep pass: keep matching lines plus their ancestors for context. The
      // indent depth encodes the parent chain, so a stack is enough.
      var hit = [];
      var stack = [];
      for (var li = 0; li < lines.length; li++) {
        hit.push(lines[li].toLowerCase().indexOf(textQuery) >= 0);
      }
      for (var lj = 0; lj < lines.length; lj++) {
        var ind = lines[lj].length - lines[lj].replace(/^\s+/, '').length;
        while (stack.length && stack[stack.length - 1].ind >= ind) stack.pop();
        if (hit[lj]) {
          for (var si = 0; si < stack.length; si++) hit[stack[si].i] = true;
        }
        stack.push({ ind: ind, i: lj });
      }
      var kept = [];
      for (var lk = 0; lk < lines.length; lk++) if (hit[lk]) kept.push(lines[lk]);
      lines = kept;
    }

    var text = lines.join('\n');
    if (truncated || text.length > maxChars) {
      text = text.slice(0, maxChars).trimEnd() +
        '\n… [обрезано: дерево больше ' + maxChars + ' символов, используйте depth/ref_id/filter]';
    }

    var refsOut = refs.slice(0, 400);
    return {
      text: text,
      refs: refsOut,
      refCount: refs.length,
      refsTruncated: refs.length > refsOut.length,
      stats: { nodes: nodes, chars: text.length }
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
        snippet: contextSnippet(el, q),
        disabled: info ? info.disabled : false
      });
    }

    return found.map(function (f) {
      return { ref: refLabel(f.ref), id: f.ref, role: f.role, name: f.name, snippet: f.snippet, disabled: f.disabled };
    });
  }

  /** Row/paragraph context around a find() hit: table values travel with their label. */
  function contextSnippet(el, q) {
    var ctxEl = el;
    try {
      ctxEl = el.closest('tr, li, p, dd, dt, figcaption, h1, h2, h3, h4, h5, h6, button, a, label') || el.parentElement || el;
    } catch (e) {
      ctxEl = el.parentElement || el;
    }
    var ctx = clean(ctxEl.textContent) || clean(el.textContent);
    if (ctx.length > 360) {
      var at = ctx.toLowerCase().indexOf(q);
      if (at < 0) at = 0;
      var start = Math.max(0, at - 100);
      ctx = (start > 0 ? '…' : '') + ctx.slice(start, start + 360) + (start + 360 < ctx.length ? '…' : '');
    }
    return ctx;
  }

  /**
   * A heading ref means "read this section": the heading plus its sibling run
   * up to the next heading of the same or higher level. Anything else is [el].
   */
  function sectionNodes(el) {
    if (!el || !el.tagName || !/^H[1-6]$/.test(el.tagName)) return el ? [el] : [];
    var level = Number(el.tagName.slice(1));
    var out = [el];
    var node = el.nextElementSibling;
    while (node) {
      if (node.tagName && /^H[1-6]$/.test(node.tagName) && Number(node.tagName.slice(1)) <= level) break;
      out.push(node);
      node = node.nextElementSibling;
    }
    return out;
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
    extractTree: extractTree,
    findMatches: findMatches,
    contextSnippet: contextSnippet,
    sectionNodes: sectionNodes,
    centerPoint: centerPoint,
    isVisible: isVisible,
    accessibleName: accessibleName,
    interactiveInfo: interactiveInfo,
    roleOf: roleOf,
    clean: clean,
    clip: clip,
    refLabel: refLabel,
    parseRef: parseRef
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
