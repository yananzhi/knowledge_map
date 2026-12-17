@echo off
setlocal enabledelayedexpansion

REM  prerelease-test-win.bat - Windows prerelease test launcher
REM
REM  Usage:
REM    scripts\prerelease-test-win.bat <branch> <tag> [--test-upgrade on|off]
REM
REM  Env vars (optional):
REM    SKIP_UPLOAD=1     skip upload to update server
REM    SKIP_INSTALL=1    skip NSIS install + visual check
REM    SKIP_BUILD=1      reuse existing dist-electron/ (no rebuild)
REM    PRESET_ANSWERS=y,y,...  non-interactive mode
REM    COLLECT_ONLY=1    run automated parts only, no questions
REM
REM  All output is ASCII only. No Chinese or Unicode characters.

cd /d "%~dp0\.."

REM Ensure node is available
where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js is not installed or not in PATH
    exit /b 1
)

REM Hand off to the .mjs script, forwarding all arguments
node scripts\prerelease-test-win.mjs %*
set EXITCODE=%ERRORLEVEL%

echo.
if %EXITCODE%==0 (
    echo [prerelease-win] DONE - all checks passed
) else (
    echo [prerelease-win] DONE - there were failures (exit %EXITCODE%)
)

exit /b %EXITCODE%
