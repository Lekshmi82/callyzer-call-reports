@echo off
rem Starts the call report bot. Windows runs this at login through a shortcut in the Startup folder.
title Call report bot
cd /d "%~dp0"

rem Don't start a second copy if the bot is already running (its status page uses port 3000).
netstat -ano | findstr /r /c:":3000 .*LISTENING" >nul
if not errorlevel 1 (
  echo The call report bot is already running. This window can be closed.
  "%SystemRoot%\System32\timeout.exe" /t 15
  exit /b 0
)

echo Call report bot: keep this window open. Closing it stops the WhatsApp reports.
echo Status page: http://localhost:3000
echo.
npm.cmd start
echo.
echo The bot stopped. Close this window, or log out and in again to restart it.
pause
