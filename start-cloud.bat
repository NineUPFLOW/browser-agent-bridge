@echo off
rem Same as start.bat, plus a public tunnel for cloud connectors.
rem ASCII only and CRLF on purpose - see the note in start.bat.
setlocal
cd /d "%~dp0"
call "%~dp0start.bat" --tunnel
