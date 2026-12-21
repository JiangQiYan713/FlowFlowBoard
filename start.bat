@echo off
setlocal
chcp 65001 >nul 2>&1
cd /d "%~dp0"
if not exist "runtime\node.exe" (
  echo [ERROR] runtime\node.exe not found. Please extract the whole release zip.
  exit /b 1
)
"runtime\node.exe" "app\server.js"
exit /b %errorlevel%
