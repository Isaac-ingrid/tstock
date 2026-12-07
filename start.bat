@echo off
chcp 65001 >nul
setlocal
REM One-click launcher for tstock local services (backend:18765, frontend:3000, timing_task)

cd /d "%~dp0"

where node >nul 2>nul
if %ERRORLEVEL% neq 0 (
  echo [ERROR] Node.js not found in PATH. Please install Node.js first.
  pause
  exit /b 1
)

set "FIRST_ARG=%~1"
if "%FIRST_ARG%"=="" (
  node "%~dp0scripts\local-service.mjs" start
) else (
  node "%~dp0scripts\local-service.mjs" %*
)
if %ERRORLEVEL% neq 0 (
  echo.
  echo [HINT] Command did not succeed. Check output above or logs in .\logs\
  echo(%* | findstr /i "no-pause" >nul 2>nul || pause
  exit /b 1
)

exit /b 0
