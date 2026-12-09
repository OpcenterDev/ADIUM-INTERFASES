@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Se necesita Node.js 18 o posterior.
  pause
  exit /b 1
)

node server.cjs --open
pause


