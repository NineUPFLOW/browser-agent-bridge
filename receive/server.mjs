#!/usr/bin/env node
/**
 * Temporary upload receiver, so a zip can be handed over from a browser.
 *
 *   GET  /                     -> redirect to the secret page
 *   GET  /u/<token>/           -> drag & drop page
 *   PUT  /u/<token>/upload     -> raw body -> incoming/<name>
 *   GET  /u/<token>/files      -> JSON list of what arrived
 *   GET  /health               -> liveness
 *
 * Writes only into incoming/, refuses traversal, caps the size, and the whole
 * surface is behind a random token so a scanner cannot POST junk.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DIR = path.join(ROOT, 'incoming');
const TOKEN_FILE = path.join(ROOT, 'receive', '.token');
const PORT = Number(process.env.RECV_PORT || 12000);
const HOST = process.env.RECV_HOST || '0.0.0.0';
const MAX_BYTES = Number(process.env.RECV_MAX_BYTES || 512 * 1024 * 1024);

fs.mkdirSync(DIR, { recursive: true });

function loadToken() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t) return t;
  } catch { /* create below */ }
  const t = randomBytes(9).toString('base64url');
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  fs.writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
  return t;
}

const TOKEN = loadToken();

function tokenOk(candidate) {
  if (!candidate) return false;
  const a = Buffer.from(String(candidate));
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

function safeName(raw) {
  const base = path.basename(String(raw || 'upload.bin'));
  const cleaned = base.replace(/[^\w.\-()+@ ]+/g, '_').replace(/^\.+/, '').slice(0, 120);
  return cleaned || 'upload.bin';
}

function uniquePath(name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = path.join(DIR, name);
  let i = 1;
  while (fs.existsSync(candidate)) candidate = path.join(DIR, `${stem}-${i++}${ext}`);
  return candidate;
}

function listFiles() {
  return fs.readdirSync(DIR)
    .map((name) => {
      const st = fs.statSync(path.join(DIR, name));
      return { name, bytes: st.size, mtime: st.mtimeMs };
    })
    .filter((f) => f.bytes > 0)
    .sort((a, b) => b.mtime - a.mtime);
}

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store'
  });
  res.end(text);
}

const PAGE = `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Приём файла</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;
  background:radial-gradient(900px 500px at 50% -10%,#12263f,#0b0f17 60%);
  color:#e6edf7;font:15px/1.5 -apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:640px}
h1{font-size:20px;margin:0 0 6px}
p.lead{color:#8b9bb4;margin:0 0 20px}
.drop{position:relative;border:1.5px dashed #2b3d5c;border-radius:16px;padding:38px 20px;text-align:center;
  background:rgba(20,27,41,.7);transition:.15s ease}
.drop.over{border-color:#38bdf8;background:rgba(56,189,248,.08)}
.drop strong{display:block;font-size:16px;margin-bottom:6px}
.drop span{color:#8b9bb4;font-size:13px}
input[type=file]{position:absolute;inset:0;opacity:0;cursor:pointer}
.row{display:flex;gap:10px;align-items:center;margin-top:16px}
.bar{flex:1;height:8px;border-radius:99px;background:#1b2436;overflow:hidden}
.bar i{display:block;height:100%;width:0;background:linear-gradient(90deg,#0ea5e9,#38bdf8);transition:width .1s}
.muted{color:#8b9bb4;font-size:12.5px;font-variant-numeric:tabular-nums}
.list{margin-top:18px;border-top:1px solid #1e2a3d;padding-top:12px}
.item{display:flex;justify-content:space-between;gap:12px;padding:7px 0;border-bottom:1px solid #1a2434;font-size:13.5px}
.item:last-child{border-bottom:none}
.ok{color:#34d399}
.err{color:#f87171}
</style></head><body><main>
<h1>Приём ZIP</h1>
<p class="lead">Перетащите сюда zip с расширением (или папку, заархивированную целиком). Файл сохранится в рабочей папке проекта.</p>
<div class="drop" id="drop">
  <input type="file" id="file" multiple>
  <strong>Перетащите файл сюда</strong>
  <span>или нажмите, чтобы выбрать · до 512 МБ</span>
</div>
<div class="row"><div class="bar"><i id="bar"></i></div><span class="muted" id="pct">—</span></div>
<div class="list" id="list"></div>
</main>
<script>
const drop = document.getElementById('drop');
const input = document.getElementById('file');
const bar = document.getElementById('bar');
const pct = document.getElementById('pct');
const list = document.getElementById('list');
const base = location.pathname.replace(/\\/$/, '');

async function refresh() {
  try {
    const res = await fetch(base + '/files');
    const data = await res.json();
    const files = data.files || [];
    list.innerHTML = files.length
      ? files.map(f => '<div class="item"><span>' + f.name.replace(/[<>&]/g, '') + '</span>' +
          '<span class="muted">' + (f.bytes / 1048576).toFixed(2) + ' МБ</span></div>').join('')
      : '<div class="item muted">Пока ничего не загружено</div>';
  } catch (e) { /* ignore */ }
}

function upload(file) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', base + '/upload?name=' + encodeURIComponent(file.name));
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const p = Math.round(e.loaded / e.total * 100);
      bar.style.width = p + '%';
      pct.textContent = p + '%';
    };
    xhr.onload = () => {
      if (xhr.status === 200) {
        bar.style.width = '100%';
        pct.innerHTML = '<span class="ok">готово · ' + (file.size / 1048576).toFixed(1) + ' МБ</span>';
      } else {
        pct.innerHTML = '<span class="err">ошибка ' + xhr.status + '</span>';
      }
      resolve();
    };
    xhr.onerror = () => { pct.innerHTML = '<span class="err">сеть</span>'; resolve(); };
    xhr.send(file);
  });
}

async function handle(files) {
  const items = [...files];
  for (const f of items) {
    bar.style.width = '0%';
    pct.textContent = '0%';
    await upload(f);
  }
  await refresh();
}

input.addEventListener('change', () => handle(input.files));
['dragenter', 'dragover'].forEach(t => drop.addEventListener(t, (e) => {
  e.preventDefault(); drop.classList.add('over');
}));
['dragleave', 'drop'].forEach(t => drop.addEventListener(t, (e) => {
  e.preventDefault(); drop.classList.remove('over');
}));
drop.addEventListener('drop', (e) => handle(e.dataTransfer.files));
refresh();
</script></body></html>`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean);

  if (url.pathname === '/health') return json(res, 200, { ok: true, files: listFiles().length });

  if (url.pathname === '/') {
    res.writeHead(302, { Location: `/u/${TOKEN}/` });
    return res.end();
  }

  if (parts[0] !== 'u' || !tokenOk(parts[1])) {
    return json(res, 404, { ok: false, error: 'not found' });
  }

  const rest = parts.slice(2).join('/');

  if (rest === '') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(PAGE);
  }

  if (rest === 'files') return json(res, 200, { files: listFiles() });

  if (rest === 'upload' && req.method === 'PUT') {
    const name = safeName(url.searchParams.get('name'));
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_BYTES) {
      return json(res, 413, { ok: false, error: 'файл больше лимита' });
    }

    const dest = uniquePath(name);
    const tmp = dest + '.part';
    const out = fs.createWriteStream(tmp);
    let bytes = 0;
    let aborted = false;

    const cleanup = () => {
      try { out.destroy(); } catch { /* ignore */ }
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    };

    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BYTES && !aborted) {
        aborted = true;
        cleanup();
        req.destroy();
      }
    });
    req.on('aborted', cleanup);
    req.on('error', cleanup);
    out.on('error', cleanup);
    out.on('finish', () => {
      if (aborted) return;
      try {
        fs.renameSync(tmp, dest);
      } catch (err) {
        cleanup();
        return json(res, 500, { ok: false, error: String(err.message) });
      }
      process.stdout.write(`[recv] ${path.basename(dest)} — ${(bytes / 1048576).toFixed(2)} МБ\n`);
      json(res, 200, { ok: true, name: path.basename(dest), bytes });
    });

    return req.pipe(out);
  }

  return json(res, 404, { ok: false, error: 'not found' });
});

server.requestTimeout = 0;
server.headersTimeout = 0;

server.listen(PORT, HOST, () => {
  const host = (process.env.RECV_PUBLIC_HOST || `http://127.0.0.1:${PORT}`).replace(/\/+$/, '');
  process.stdout.write(`[recv] слушаю ${HOST}:${PORT}\n`);
  process.stdout.write(`[recv] страница: ${host}/u/${TOKEN}/\n`);
  process.stdout.write(`[recv] папка:   ${DIR}\n`);
});
