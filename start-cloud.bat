@echo off
rem Same as start.bat, plus a public tunnel for cloud agents (Claude/ChatGPT connectors).
rem The tunnel address + a ready connector link are printed here and copied to the clipboard.
setlocal
cd /d "%~dp0"
set BROWSER_AGENT_TUNNEL=1
call "%~dp0start.bat" --tunnel
