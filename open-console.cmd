@echo off
setlocal
chcp 65001 >nul
where.exe node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22 or later is required.
  pause
  exit /b 1
)
for /f "delims=" %%v in ('node -p "process.versions.node.split('.')[0]"') do set "NODE_MAJOR=%%v"
if not defined NODE_MAJOR (
  echo Node.js 22 or later is required.
  pause
  exit /b 1
)
if %NODE_MAJOR% LSS 22 (
  echo Node.js 22 or later is required.
  pause
  exit /b 1
)
node "%~dp0plugins\agent-quota-relay\bin\agent-bridge.mjs" console %*
if errorlevel 1 pause
