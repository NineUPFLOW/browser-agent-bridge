#!/bin/bash
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Нужен Node.js 18+ (node не найден). Скачайте LTS: https://nodejs.org/"
  xdg-open https://nodejs.org/ 2>/dev/null
  read -r -p "Нажмите Enter, чтобы закрыть…"
  exit 1
fi
node scripts/install-agent.mjs --yes
node bridge/server.mjs --open
read -r -p "Мост остановлен. Enter, чтобы закрыть…"
