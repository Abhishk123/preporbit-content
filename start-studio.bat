@echo off
cd /d "%~dp0"
for /f "tokens=5" %%a in ('netstat -ano ^| findstr :4173 ^| findstr LISTENING') do taskkill /PID %%a /F >nul 2>&1
start "" http://localhost:4173
node studio/server.mjs
if errorlevel 1 pause
