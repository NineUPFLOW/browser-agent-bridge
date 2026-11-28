#!/usr/bin/env node
/**
 * One command that answers "why doesn't it work": bridge up -> token valid ->
 * extension connected -> page readable.
 */
import { loadToken } from '../bridge/lib/token.mjs';

const BASE = (process.env.BROWSER_AGENT_URL || 'http://127.0.0.1:8765').replace(/\/+$/, '');
const token = loadToken();

let failed = 0;

function line(ok, label, detail) {
  const mark = ok === null ? '·' : ok ? '✓' : '✗';
  process.stdout.write(`${mark} ${label}${detail ? ' — ' + detail : ''}\n`);
  if (ok === false) failed += 1;
}

async function call(path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) },
    signal: AbortSignal.timeout(8000)
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

async function main() {
  process.stdout.write(`Мост: ${BASE}\n`);

  if (!token) {
    line(false, 'токен', 'нет ни BROWSER_AGENT_TOKEN, ни bridge/.token — запустите `npm run bridge`');
    return;
  }
  line(true, 'токен', `найден (${token.slice(0, 4)}…${token.slice(-4)})`);

  let health;
  try {
    health = await fetch(BASE + '/health', { signal: AbortSignal.timeout(3000) }).then((r) => r.json());
  } catch {
    line(false, 'мост', 'не отвечает — запустите `npm run bridge` в отдельном терминале');
    return;
  }
  line(true, 'мост', `v${health.version}, работает ${health.uptimeSec} с`);

  line(health.extension ? true : false, 'расширение', health.extension
    ? `подключено (версия ${health.extensionVersion})`
    : 'не подключено — вставьте токен в панели ⚙ и нажмите «Сохранить»');

  const tools = await call('/v1/tools').catch(() => null);
  if (!tools) {
    line(false, 'API', 'запрос /v1/tools не прошёл');
  } else if (tools.status === 401) {
    line(false, 'API', 'токен не принят мостом — сверьте его с выводом `npm run bridge`');
  } else {
    line(true, 'API', `${tools.body.tools.length} инструментов`);
  }

  if (health.extension) {
    const status = await call('/v1/tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'status', args: {} })
    }).catch(() => null);

    if (!status || !status.body || !status.body.ok) {
      line(false, 'страница', status?.body?.error?.message || 'status не ответил');
    } else {
      const tab = status.body.result.activeTab || {};
      line(true, 'активная вкладка', `${tab.title || '—'} — ${tab.url || '—'}`);
      line(null, 'режим', status.body.result.mode === 'auto' ? 'auto (без подтверждений)' : 'ask (спрашивает)');
    }
  }

  process.stdout.write(failed ? `\n${failed} проверок не прошло.\n` : '\nВсё на связи.\n');
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  process.stderr.write(`doctor упал: ${err.message}\n`);
  process.exitCode = 1;
});
