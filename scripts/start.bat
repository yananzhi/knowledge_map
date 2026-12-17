@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion

:: -------------------------------------------------------------------
:: start.bat - Knowledge World Windows startup script
:: Usage: run from scripts/ directory or double-click this file
:: -------------------------------------------------------------------

:: cd to project root (parent of scripts/)
cd /d "%~dp0\.."

:: Load .env (simple parsing - handles KEY=VALUE lines, skips comments/blanks)
if exist ".env" (
    for /f "usebackq tokens=1,* delims==" %%a in (".env") do (
        set "line=%%a"
        if not "!line:~0,1!"=="#" (
            if not "%%a"=="" set "%%a=%%b"
        )
    )
)

:: Defaults
if not defined BACKEND_PORT set BACKEND_PORT=3001
if not defined FRONTEND_PORT set FRONTEND_PORT=5173

:: Check Node.js
where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js is not installed. Please install Node.js 18+ from https://nodejs.org/
    pause
    exit /b 1
)

:: Check npm
where npm >nul 2>nul
if errorlevel 1 (
    echo [ERROR] npm is not found. Please install Node.js 18+ from https://nodejs.org/
    pause
    exit /b 1
)

echo ========================================
echo   AI Study Agent - Windows Startup
echo ========================================
echo.

:: Install dependencies if node_modules missing
if not exist "node_modules" (
    echo [INFO] Installing dependencies...
    call npm install
    if errorlevel 1 (
        echo [ERROR] npm install failed
        pause
        exit /b 1
    )
)

:: Build shared package (required by backend at runtime)
echo [INFO] Building shared package...
call npm run build -w packages/shared
if errorlevel 1 (
    echo [ERROR] Failed to build shared package
    pause
    exit /b 1
)

:: Initialize data directory from default backup
if not exist "packages\backend\data\map.json" (
    if exist "data-default-backup\map.json" (
        echo [INFO] Initializing data directory from default backup...
        if not exist "packages\backend\data" mkdir packages\backend\data
        xcopy /e /i /y "data-default-backup\*" "packages\backend\data\" >nul
    ) else (
        echo [WARN] No data-default-backup found, starting with empty data
    )
)

:: Kill existing processes on the ports
echo [INFO] Checking for existing processes on ports %BACKEND_PORT% and %FRONTEND_PORT%...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":%BACKEND_PORT% " ^| findstr "LISTENING"') do (
    taskkill /pid %%p /f >nul 2>nul
)
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":%FRONTEND_PORT% " ^| findstr "LISTENING"') do (
    taskkill /pid %%p /f >nul 2>nul
)

:: Wait a moment for ports to be released (use ping as a portable delay - ~2 seconds)
ping -n 3 127.0.0.1 >nul 2>nul

:: Verify ports are free - if still occupied, the process may be running inside WSL
:: which cannot be killed from Windows taskkill
netstat -ano | findstr ":%BACKEND_PORT% " | findstr "LISTENING" >nul 2>nul
if not errorlevel 1 goto :port_backend_blocked

netstat -ano | findstr ":%FRONTEND_PORT% " | findstr "LISTENING" >nul 2>nul
if not errorlevel 1 goto :port_frontend_blocked

goto :ports_ok

:port_backend_blocked
echo [ERROR] Port %BACKEND_PORT% is still in use after attempting to kill the process.
echo         This usually means a process is running inside WSL (Windows Subsystem for Linux).
echo         Windows taskkill cannot terminate WSL processes.
echo         Please stop the process manually, for example:
echo           wsl --shutdown
echo         Or find and kill the WSL process from inside WSL.
goto :port_blocked_exit

:port_frontend_blocked
echo [ERROR] Port %FRONTEND_PORT% is still in use after attempting to kill the process.
echo         This usually means a process is running inside WSL (Windows Subsystem for Linux).
echo         Windows taskkill cannot terminate WSL processes.
echo         Please stop the process manually, for example:
echo           wsl --shutdown
echo         Or find and kill the WSL process from inside WSL.

:port_blocked_exit
echo.
echo [ERROR] Cannot start - ports are still occupied. Resolve the conflicts above and retry.
pause
exit /b 1

:ports_ok

:: Create log directory
if not exist "packages\backend\data\logs" mkdir packages\backend\data\logs

:: Start backend (detached)
echo [INFO] Starting backend on port %BACKEND_PORT%...
start "StudyAI-Backend" /min cmd /c "chcp 65001 >nul && cd /d %cd%\packages\backend && set BACKEND_PORT=%BACKEND_PORT% && npx tsx src\index.ts > data\logs\backend.log 2>&1"

:: Wait for backend to be ready (up to 30 seconds)
echo [INFO] Waiting for backend to be ready...
set READY=0
for /l %%i in (1,1,30) do (
    if !READY!==0 (
        curl -sf "http://127.0.0.1:%BACKEND_PORT%/api/health" >nul 2>nul
        if not errorlevel 1 (
            set READY=1
            echo [INFO] Backend is ready!
        ) else (
            ping -n 2 127.0.0.1 >nul 2>nul
        )
    )
)
echo.

if !READY!==0 (
    echo [ERROR] Backend failed to start within 30 seconds.
    echo         Check packages\backend\data\logs\backend.log for details.
    pause
    exit /b 1
)

:: Start frontend (detached)
echo [INFO] Starting frontend on port %FRONTEND_PORT%...
start "StudyAI-Frontend" /min cmd /c "chcp 65001 >nul && cd /d %cd% && set BACKEND_PORT=%BACKEND_PORT% && set FRONTEND_PORT=%FRONTEND_PORT% && npm run dev -w packages/frontend > packages\backend\data\logs\frontend.log 2>&1"

:: Wait for frontend to be ready (up to 15 seconds)
echo [INFO] Waiting for frontend to be ready...
set FE_READY=0
for /l %%i in (1,1,15) do (
    if !FE_READY!==0 (
        curl -sf "http://127.0.0.1:%FRONTEND_PORT%" >nul 2>nul
        if not errorlevel 1 (
            set FE_READY=1
            echo [INFO] Frontend is ready!
        ) else (
            ping -n 2 127.0.0.1 >nul 2>nul
        )
    )
)
echo.

if !FE_READY!==0 (
    echo [ERROR] Frontend failed to start within 15 seconds.
    echo         Check packages\backend\data\logs\frontend.log for details.
    echo         The backend is still running - close the StudyAI-Backend window to stop it.
    pause
    exit /b 1
)

echo.
echo =====================================
echo   AI Study Agent is running
echo   Backend:  http://localhost:%BACKEND_PORT%
echo   Frontend: http://localhost:%FRONTEND_PORT%
echo =====================================
echo.
echo Tips:
echo   - Frontend/Backend run in separate windows, close them to stop
echo   - Logs are in packages\backend\data\logs\
echo   - Press Ctrl+C to exit this script (services keep running)
echo.

:: Try to open browser
echo [INFO] Opening browser...
start "" "http://localhost:%FRONTEND_PORT%"

pause
