@echo off
setlocal
chcp 65001 >nul
where.exe node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or later is required.
  pause
  exit /b 1
)
node "%~dp0plugins\codex-agent-bridge\bin\agent-bridge.mjs" console %*
if errorlevel 1 pause
