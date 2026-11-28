#!/usr/bin/env node
/**
 * Human/agent friendly CLI. Any agent that can run shell commands can drive the
 * browser with it — no MCP support required.
 *
 *   node bridge/cli.mjs --list
 *   node bridge/cli.mjs status
 *   node bridge/cli.mjs read_page '{"maxChars": 4000}'
 *   node bridge/cli.mjs click '{"ref": 12}'
 *   node bridge/cli.mjs screenshot '{"fullPage": true}'
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadToken, DEFAULT_BRIDGE_URL } from './lib/token.mjs';
import { TOOL_DEFINITIONS } from './lib/tools.mjs';

// A closed pipe (| head) must not crash the process.
process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
  throw err;
});

const BASE = (process.env.BROWSER_AGENT_URL || DEFAULT_BRIDGE_URL).replace(/\/+$/, '');
const TOKEN = loadToken();
const argv = process.argv.slice(2);

function usage() {
  process.stdout.write(`Browser Agent Bridge CLI

  node bridge/cli.mjs --list                 список инструментов
  node bridge/cli.mjs <tool> [json-args]     вызов инструмента
  node bridge/cli.mjs --help                 эта справка

Примеры:
  node bridge/cli.mjs status
  node bridge/cli.mjs tabs_list
  node bridge/cli.mjs read_page '{"maxChars": 6000}'
  node bridge/cli.mjs click '{"ref": 12}'

Переменные: BROWSER_AGENT_URL (${DEFAULT_BRIDGE_URL}), BROWSER_AGENT_TOKEN.
`);
}

function printTools() {
  for (const t of TOOL_DEFINITIONS) {
    process.stdout.write(`${t.name.padEnd(16)} ${t.description.split('.')[0]}.\n`);
  }
}

async function main() {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    usage();
    return;
  }
  if (argv[0] === '--list') {
    printTools();
    return;
  }

  const name = argv[0];
  let args = {};
  if (argv[1]) {
    try {
      args = JSON.parse(argv[1]);
    } catch (err) {
      process.stderr.write('Аргументы должны быть JSON: ' + err.message + '\n');
      process.exitCode = 2;
      return;
    }
  }

  let res;
  try {
    res = await fetch(BASE + '/v1/tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
      body: JSON.stringify({ name, args })
    });
  } catch (err) {
    process.stderr.write(`Мост недоступен (${BASE}): ${err.message}\nЗапустите: npm run bridge\n`);
    process.exitCode = 1;
    return;
  }

  const data = await res.json().catch(() => null);
  if (!data) {
    process.stderr.write('Мост вернул не-JSON (HTTP ' + res.status + ')\n');
    process.exitCode = 1;
    return;
  }
  if (!data.ok) {
    process.stderr.write(`${data.error.code}: ${data.error.message}\n`);
    process.exitCode = 1;
    return;
  }

  const result = data.result;

  if (result && typeof result.dataUrl === 'string') {
    const match = /^data:image\/(\w+);base64,(.*)$/s.exec(result.dataUrl);
    if (match) {
      const file = path.resolve(process.cwd(), `screenshot-${Date.now()}.${match[1]}`);
      fs.writeFileSync(file, Buffer.from(match[2], 'base64'));
      const rest = { ...result };
      delete rest.dataUrl;
      process.stdout.write(JSON.stringify({ ...rest, savedTo: file }, null, 2) + '\n');
      return;
    }
  }

  if (name === 'read_page' && result && typeof result.text === 'string') {
    process.stdout.write(`URL: ${result.url}\nЗаголовок: ${result.title}\nЭлементов: ${result.refCount}\n\n${result.text}\n`);
    return;
  }

  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

main().catch((err) => {
  process.stderr.write(String(err && err.stack || err) + '\n');
  process.exitCode = 1;
});
