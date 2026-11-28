@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

rem ---------------------------------------------------------------- Node
rem No terminal, no installer: if Node is missing, take the portable build
rem once and keep it in .node — nothing is written outside this folder.
set "NODE=node"
where node >nul 2>nul
if not errorlevel 1 goto havenode

if exist "%~dp0.node\node.exe" (
  set "NODE=%~dp0.node\node.exe"
  goto havenode
)

echo.
echo   Node.js не найден. Скачиваю portable Node один раз (около 30 МБ)...
echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; $b='https://nodejs.org/dist/latest-v22.x/'; $h=(Invoke-WebRequest $b -UseBasicParsing).Content; $f=([regex]'node-v[\d.]+-win-x64\.zip').Match($h).Value; if (-not $f) { exit 1 }; Invoke-WebRequest ($b+$f) -OutFile node.zip -UseBasicParsing; Expand-Archive -Path node.zip -DestinationPath .node-tmp -Force"
if errorlevel 1 goto nonode

for /d %%D in (".node-tmp\node-*-win-x64") do if not exist ".node\node.exe" move "%%D" ".node" >nul 2>nul
rmdir /s /q ".node-tmp" >nul 2>nul
del node.zip >nul 2>nul
if not exist ".node\node.exe" goto nonode
set "NODE=%~dp0.node\node.exe"

:havenode
echo.
echo   Browser Agent Bridge: запускаю мост и открываю подключение.
echo   Это окно должно остаться открытым: закроете — мост остановится.
echo.

"%NODE%" scripts\install-agent.mjs --yes
"%NODE%" bridge\server.mjs --open
pause
exit /b 0

:nonode
echo.
echo   Не получилось скачать Node автоматически (нет интернета или запрет в сети).
echo   Один раз поставьте Node.js LTS с https://nodejs.org/ и запустите этот файл снова.
echo.
start "" https://nodejs.org/
pause
exit /b 1
