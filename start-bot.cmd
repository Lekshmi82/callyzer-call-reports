@echo off
rem Starts the call report bot. Windows runs this at login through a shortcut in the Startup folder.
rem If the bot ever stops, it is started again after 30 seconds.
title Call report bot
cd /d "%~dp0"

rem Don't start a second copy if the bot is already running (its status page uses port 3000).
netstat -ano | findstr /r /c:":3000 .*LISTENING" >nul
if not errorlevel 1 (
  echo The call report bot is already running. This window can be closed.
  "%SystemRoot%\System32\timeout.exe" /t 15
  exit /b 0
)

:run
echo Call report bot: keep this window open. Closing it stops the WhatsApp reports.
echo Status page: http://localhost:3000
echo.
call npm.cmd start
echo.
echo The bot stopped. Starting it again in 30 seconds (close this window to stop it for good).
"%SystemRoot%\System32\timeout.exe" /t 30 /nobreak >nul
goto run
