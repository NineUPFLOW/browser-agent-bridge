#!/usr/bin/env node
/**
 * agent-browser — one binary for humans and agents.
 *
 *   agent-browser status
 *   agent-browser tabs
 *   agent-browser page --filter interactive
 *   agent-browser click --ref ref_12
 *   agent-browser type --ref ref_3 --text "hello"
 *   agent-browser screenshot --out shot.png
 *   agent-browser doctor
 *
 * Exit codes: 0 ok, 1 tool error, 2 bad usage, 3 bridge unreachable.
 */
import fs from 'node:fs';
import { BrowserAgentClient, BrowserAgentError } from '../sdk/browser-agent-client.mjs';

const argv = process.argv.slice(2);
const command = argv[0];

function flags(list) {
  const out = {};
  for (let i = 0; i < list.length; i += 1) {
    const token = list[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = list[i + 1];
    if (next && !next.startsWith('--')) {
      out[key] = next;
      i += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

const opts = flags(argv.slice(1));

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function usage() {
  process.stdout.write(`agent-browser <command> [flags]

  status                        состояние моста, расширения и вкладки
  tabs                          список вкладок
  page [--filter interactive] [--max-chars N] [--mode full|compact]
  text [--max-chars N]          видимый текст страницы
  click --ref ref_N | --selector css
  type --ref ref_N --text "..."  [--submit]
  key --key Enter
  nav --url https://...         | --url back | --url forward
  scroll [--dy 600]
  shot|screenshot [--out file]  [--full]
  wait --text "..."|--element ref_N|--selector css [--timeout 5000]
  eval --code "document.title"
  batch --json '[{"tool":"click","args":{"ref":"ref_1"}}]'
  call <tool> '[json args]'     любой инструмент напрямую
  doctor                        проверка всех слоёв, exit 3 при недоступном мосте

Переменные окружения: BROWSER_AGENT_URL, BROWSER_AGENT_TOKEN (обычно не нужны —
токен читается из bridge/.token).
`);
}

async function doctor() {
  const client = new BrowserAgentClient({ url: opts.url });
  const report = { bridge: 'fail', protocol: 'fail', extension: 'fail', contentScript: 'fail', permissions: 'unknown', activeTab: null };

  try {
    const caps = await client.connect();
    report.bridge = 'ok';
    report.bridgeVersion = caps.bridgeVersion;
    report.protocol = caps.protocolVersion === '1.0' ? 'ok' : `mismatch (${caps.protocolVersion})`;
    report.extension = caps.connected ? 'ok' : 'not connected';
  } catch (err) {
    report.bridge = `fail: ${err.message}`;
    return report;
  }

  try {
    const status = await client.status();
    report.permissions = status.debuggerEnabled ? 'debugger granted' : 'debugger not granted';
    report.activeTab = status.activeTab;
    report.automationMode = status.mode;
  } catch (err) {
    report.extension = `fail: ${err.message}`;
    return report;
  }

  try {
    await client.call('tabs_context');
    const page = await client.call('read_page', { maxChars: 400 });
    report.contentScript = page && (page.text || page.tree) ? 'ok' : 'empty answer';
  } catch (err) {
    report.contentScript = `fail: ${err.message}`;
  }

  return report;
}

async function main() {
  if (!command || command === '--help' || command === 'help') {
    usage();
    return 0;
  }

  if (command === 'doctor') {
    const report = await doctor();
    print(report);
    const healthy = report.bridge === 'ok' && report.extension === 'ok' && report.contentScript === 'ok';
    return report.bridge === 'ok' ? (healthy ? 0 : 1) : 3;
  }

  if (command === 'wait' && !opts.text && !opts.element && !opts.selector) {
    return badUsage('wait needs --text, --element or --selector');
  }

  const client = new BrowserAgentClient({ url: opts.url });
  await client.connect();

  switch (command) {
    case 'status': print(await client.status()); break;
    case 'tabs': print(await client.getTabs()); break;
    case 'page':
      print(await client.getPage({
        filter: opts.filter,
        maxChars: opts['max-chars'] ? Number(opts['max-chars']) : undefined,
        mode: opts.mode
      }));
      break;
    case 'text':
      print(await client.getDOM({ maxChars: opts['max-chars'] ? Number(opts['max-chars']) : undefined }));
      break;
    case 'click':
      print(await client.click({ ref: opts.ref, selector: opts.selector, tabId: num(opts.tab) }));
      break;
    case 'type': {
      const res = await client.type({ ref: opts.ref, selector: opts.selector, text: String(opts.text ?? ''), tabId: num(opts.tab) });
      if (opts.submit) await client.submit({ tabId: num(opts.tab) });
      print(res);
      break;
    }
    case 'key': print(await client.pressKey(String(opts.key || 'Enter'), { tabId: num(opts.tab) })); break;
    case 'nav': print(await client.navigate(String(opts.url || ''), { tabId: num(opts.tab) })); break;
    case 'scroll': print(await client.scroll({ dy: num(opts.dy) ?? 600, tabId: num(opts.tab) })); break;
    case 'shot':
    case 'screenshot': {
      const res = await client.screenshot({ fullPage: !!opts.full, tabId: num(opts.tab), format: opts.format });
      const data = res && (res.dataUrl || res.data);
      if (opts.out && typeof data === 'string') {
        const base64 = data.replace(/^data:image\/\w+;base64,/, '');
        fs.writeFileSync(String(opts.out), Buffer.from(base64, 'base64'));
        print({ ok: true, file: opts.out, bytes: Buffer.byteLength(base64, 'base64') });
      } else {
        print({ ok: true, ...res, dataUrl: undefined, data: undefined, note: 'без --out изображение не печатается' });
      }
      break;
    }
    case 'wait': {
      const params = { timeoutMs: num(opts.timeout) ?? 5000, tabId: num(opts.tab) };
      if (opts.text) print(await client.waitForText({ text: opts.text, ...params }));
      else if (opts.element) print(await client.waitForElement({ ref: opts.element, ...params }));
      else if (opts.selector) print(await client.waitForElement({ selector: opts.selector, ...params }));
      else return badUsage('wait needs --text, --element or --selector');
      break;
    }
    case 'eval': print(await client.evaluate(String(opts.code || ''), { tabId: num(opts.tab) })); break;
    case 'batch': {
      const actions = JSON.parse(String(opts.json || '[]'));
      print(await client.batch(actions));
      break;
    }
    case 'call': {
      const name = argv[1];
      const args = argv[2] ? JSON.parse(argv[2]) : {};
      print(await client.call(name, args));
      break;
    }
    default:
      return badUsage(`неизвестная команда: ${command}`);
  }
  return 0;
}

function num(value) {
  if (value == null || value === true) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function badUsage(message) {
  process.stderr.write(message + '\n');
  usage();
  return 2;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    if (err instanceof BrowserAgentError) {
      process.stderr.write(`${err.code}: ${err.message}${err.hint ? ` (${err.hint})` : ''}\n`);
      process.exit(err.code === 'TRANSPORT_ERROR' ? 3 : 1);
    }
    process.stderr.write(String((err && err.stack) || err) + '\n');
    process.exit(1);
  });
