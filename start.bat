@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   Нужен Node.js 18 или новее.
  echo   Открываю страницу загрузки — установите LTS и запустите этот файл снова.
  echo.
  start "" https://nodejs.org/
  pause
  exit /b 1
)

echo.
echo   Browser Agent Bridge: запускаю мост и открываю страницу подключения.
echo   Это окно должно остаться открытым. Закроете — мост остановится.
echo.

node scripts\install-agent.mjs --yes
node bridge\server.mjs --open
pause
