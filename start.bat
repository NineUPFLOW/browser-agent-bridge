@echo off
rem No Cyrillic and no parentheses here on purpose: cmd parses batch files as
rem bytes, and a UTF-8 file with Russian text turns into "not recognized as an
rem internal or external command". All user-facing text is printed by Node.
setlocal
cd /d "%~dp0"

set "BRIDGE_NODE=node"
node --version >nul 2>nul
if not errorlevel 1 goto run

set "BRIDGE_NODE=%~dp0.node\node.exe"
if exist "%BRIDGE_NODE%" goto run

echo.
echo   Node.js not found. Downloading a portable copy, about 30 MB, once.
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\get-node.ps1"
if errorlevel 1 goto fail
if not exist "%~dp0.node\node.exe" goto fail
set "BRIDGE_NODE=%~dp0.node\node.exe"

:run
echo.
echo   Browser Agent Bridge is running. Minimize this window, do not close it.
echo.
"%BRIDGE_NODE%" scripts\install-agent.mjs --yes
"%BRIDGE_NODE%" bridge\server.mjs %*
pause
exit /b 0

:fail
echo.
echo   Could not download Node.js. Install Node.js LTS manually from nodejs.org
echo   and run this file again.
echo.
start "" https://nodejs.org/
pause
exit /b 1
