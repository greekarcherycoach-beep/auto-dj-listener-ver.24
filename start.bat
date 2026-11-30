@echo off
cd /d "%~dp0"
title Auto DJ
rem NOTE: this file is ASCII-only on purpose (Greek text in .bat files can break goto/labels in cmd.exe)

set CADDY_STARTED=0

if not exist "Caddyfile" goto NO_CADDYFILE
where caddy >nul 2>nul
if errorlevel 1 goto NO_CADDY_EXE
tasklist /fi "imagename eq caddy.exe" 2>nul | find /i "caddy.exe" >nul
if not errorlevel 1 goto CADDY_ALREADY

echo Starting Caddy - HTTPS on port 443...
start "Caddy" cmd /k caddy run --config Caddyfile
set CADDY_STARTED=1
ping -n 3 127.0.0.1 >nul
goto START_ADMIN

:NO_CADDYFILE
echo No Caddyfile found - starting Auto DJ only, for local use.
goto START_ADMIN

:NO_CADDY_EXE
echo WARNING: Caddyfile exists but Caddy was not found. Install it with: winget install CaddyServer.Caddy
goto START_ADMIN

:CADDY_ALREADY
echo Caddy is already running - not starting a second one.

:START_ADMIN
set ADMIN_PORT=8081
for /f %%p in ('node src\adminport.js') do set ADMIN_PORT=%%p
echo The admin page will open at http://localhost:%ADMIN_PORT%
start "" /min cmd /c "ping -n 6 127.0.0.1 >nul & start http://localhost:%ADMIN_PORT%"

node src\server.js

if "%CADDY_STARTED%"=="0" goto END
echo Stopping Caddy...
taskkill /im caddy.exe /f >nul 2>nul
taskkill /fi "windowtitle eq Caddy" /f >nul 2>nul

:END
pause
