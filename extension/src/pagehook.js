/**
 * MAIN-world hook, injected at document_start. Keeps a small ring buffer of the
 * page's own console output and uncaught errors so the agent can debug without
 * opening DevTools. The isolated-world content script asks for a dump over
 * postMessage, so there is no per-log IPC cost.
 */
(function () {
  'use strict';

  if (window.__ohPageHook) return;
  window.__ohPageHook = true;

  var MAX = 120;
  var ring = [];

  function fmt(v) {
    try {
      if (v instanceof Error) return (v.stack || v.message || String(v)).slice(0, 800);
      if (typeof v === 'string') return v.slice(0, 800);
      if (typeof v === 'object' && v !== null) {
        var s = JSON.stringify(v);
        return (s === undefined ? String(v) : s).slice(0, 800);
      }
      return String(v);
    } catch (e) {
      return '[unserializable]';
    }
  }

  function push(level, parts) {
    var text = Array.prototype.map.call(parts, fmt).join(' ');
    ring.push({ level: level, text: text, ts: Date.now() });
    if (ring.length > MAX) ring.shift();
  }

  ['log', 'info', 'warn', 'error', 'debug'].forEach(function (level) {
    var original = console[level];
    if (typeof original !== 'function') return;
    console[level] = function () {
      try { push(level, arguments); } catch (e) { /* never break the page */ }
      return original.apply(this, arguments);
    };
  });

  window.addEventListener('error', function (e) {
    push('pageerror', [e.message + ' @ ' + (e.filename || '') + ':' + (e.lineno || 0)]);
  });

  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    push('unhandledrejection', [r && (r.stack || r.message) ? (r.stack || r.message) : r]);
  });

  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var d = ev.data;
    if (!d || d.__oh !== 'logs-request') return;
    try {
      window.postMessage({ __oh: 'logs-response', requestId: d.requestId, entries: ring.slice() }, '*');
    } catch (e) { /* ignore */ }
  });
})();
