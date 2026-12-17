@echo off
setlocal enabledelayedexpansion

:: cd to project root (parent of scripts/)
cd /d "%~dp0\.."

:: Load .env
if exist ".env" (
    for /f "usebackq tokens=1,* delims==" %%a in (".env") do (
        set "line=%%a"
        if not "!line:~0,1!"=="#" (
            if not "%%a"=="" set "%%a=%%b"
        )
    )
)

if not defined BACKEND_PORT set BACKEND_PORT=3001
if not defined FRONTEND_PORT set FRONTEND_PORT=5173

echo [INFO] Stopping AI Study Agent services...

:: Kill processes on backend port
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":%BACKEND_PORT% " ^| findstr "LISTENING"') do (
    echo [INFO] Killing PID %%p on port %BACKEND_PORT%
    taskkill /pid %%p /f >nul 2>nul
)

:: Kill processes on frontend port
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":%FRONTEND_PORT% " ^| findstr "LISTENING"') do (
    echo [INFO] Killing PID %%p on port %FRONTEND_PORT%
    taskkill /pid %%p /f >nul 2>nul
)

:: Also try to close the named windows
taskkill /fi "WINDOWTITLE eq StudyAI-Backend*" /f >nul 2>nul
taskkill /fi "WINDOWTITLE eq StudyAI-Frontend*" /f >nul 2>nul

echo [INFO] Services stopped.
pause
