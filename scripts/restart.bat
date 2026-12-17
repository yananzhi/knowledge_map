@echo off
setlocal enabledelayedexpansion

:: -------------------------------------------------------------------
:: restart.bat - Knowledge World Windows restart script
:: Stops all services, then starts them again.
:: Usage: run from scripts/ directory or double-click this file
:: -------------------------------------------------------------------

:: cd to project root (parent of scripts/)
cd /d "%~dp0\.."

echo ========================================
echo   AI Study Agent - Restart
echo ========================================
echo.

:: Stop services.
:: stdin is redirected from nul so the pause at the end of stop.bat
:: is skipped automatically, letting restart continue into start.bat.
echo [INFO] Stopping existing services...
call scripts\stop.bat <nul

:: Brief delay to let ports be released (matches restart.sh "sleep 1")
ping -n 2 127.0.0.1 >nul 2>nul

:: Start services (start.bat pauses at the end so the user can see status)
echo.
echo [INFO] Starting services...
call scripts\start.bat
