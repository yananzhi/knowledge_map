@echo off
setlocal enabledelayedexpansion

REM  build_dev_exe.bat - Quick build: compile + package win-unpacked only (no ZIP)
REM
REM  Description:
REM    Dev build pipeline: install deps -> compile shared/backend/frontend/electron
REM    -> package as win-unpacked directory (no ZIP compression). This is the
REM    Windows-native equivalent of build_exe.sh, optimized for fast iteration.
REM
REM    Uses China Electron mirrors by default (npmmirror.com) to avoid ECONNRESET
REM    in mainland China. Override with environment variables if needed.
REM
REM  Prerequisites:
REM    - Node.js 18+
REM    - npm
REM
REM  Usage:
REM    scripts\build_dev_exe.bat [ARCH]
REM
REM  Arguments:
REM    ARCH   Target architecture (default: x64)
REM           x64   - Intel/AMD 64-bit (most common)
REM           arm64 - ARM 64-bit (Snapdragon laptops, etc.)
REM
REM  Examples:
REM    scripts\build_dev_exe.bat          # Windows x64 (default)
REM    scripts\build_dev_exe.bat arm64    # Windows ARM64
REM
REM  Environment variables:
REM    ELECTRON_MIRROR                    Electron binary download URL prefix
REM                                       (default: https://npmmirror.com/mirrors/electron/)
REM    ELECTRON_BUILDER_BINARIES_MIRROR   electron-builder binaries download URL prefix
REM                                       (default: https://npmmirror.com/mirrors/electron-builder-binaries/)
REM
REM  Output:
REM    dist-electron\win-unpacked\KnowledgeWorld.exe
REM    (Unpacked directory for quick local testing, no ZIP)
REM
REM  Notes:
REM    - This is a DEV build: it only produces an unpacked directory, not a ZIP.
REM      For release build (ZIP), use build_exe.bat or build_exe.sh instead.
REM    - asar is DISABLED (asar: false in electron-builder.yml) because Node's ESM
REM      resolver cannot find bare specifiers like @knowledge-world/backend from inside
REM      an asar archive.

cd /d "%~dp0\.."

REM ---- Configuration ----
set APP_NAME=KnowledgeWorld
for /f "delims=" %%v in ('node -e "const p=require('./package.json');console.log(p.version)"') do set VERSION=%%v

if defined ELECTRON_MIRROR (
    echo [INFO] Using custom ELECTRON_MIRROR: %ELECTRON_MIRROR%
) else (
    set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
)

if defined ELECTRON_BUILDER_BINARIES_MIRROR (
    echo [INFO] Using custom ELECTRON_BUILDER_BINARIES_MIRROR: %ELECTRON_BUILDER_BINARIES_MIRROR%
) else (
    set ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
)

set CONFIG=packages\electron\electron-builder.yml

REM ---- Parse arguments ----
set ARCH=%1
if "%ARCH%"=="" set ARCH=x64
if not "%ARCH%"=="x64" if not "%ARCH%"=="arm64" (
    echo [ERROR] Unknown architecture: %ARCH%
    echo Usage: %~nx0 [x64^|arm64]
    pause
    exit /b 1
)

REM ---- Record start time ----
set /a "start_h=1%time:~0,2%-100"
set /a "start_m=1%time:~3,2%-100"
set /a "start_s=1%time:~6,2%-100"
set /a "start_cs=1%time:~9,2%-100"
set /a "start_total=start_h*360000+start_m*6000+start_s*100+start_cs"

echo ========================================
echo   %APP_NAME% %VERSION% - Dev Build
echo   Platform: win  Arch: %ARCH%
echo   Start: %date% %time%
echo ========================================
echo.

REM ---- Step 0: Environment check ----

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js is not installed. Please install Node.js 18+ from https://nodejs.org/
    pause
    exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
    echo [ERROR] npm is not found. Please install Node.js 18+ from https://nodejs.org/
    pause
    exit /b 1
)

REM ---- Step 1: Install dependencies ----

if not exist "node_modules" (
    echo [1/7] Installing dependencies...
    call npm install
    if errorlevel 1 (
        echo [ERROR] npm install failed
        pause
        exit /b 1
    )
) else (
    echo [1/7] Dependencies already installed, skipping npm install.
)

REM Ensure electron and electron-builder are available
if not exist "node_modules\electron" (
    echo [1/7] Installing Electron packages ^(using China mirror^)...
    call npm install -w packages/electron
    if errorlevel 1 (
        echo [ERROR] Failed to install Electron packages.
        pause
        exit /b 1
    )
)
if not exist "node_modules\electron-builder" (
    echo [1/7] Installing Electron packages ^(using China mirror^)...
    call npm install -w packages/electron
    if errorlevel 1 (
        echo [ERROR] Failed to install Electron packages.
        pause
        exit /b 1
    )
)

REM ---- Step 2: Build shared package (tsc + esbuild minify) ----

echo [2/8] Building @knowledge-world/shared ^(tsc + esbuild minify^)...
call npm run build:bundle -w packages/shared
if errorlevel 1 (
    echo [ERROR] Failed to build shared package
    pause
    exit /b 1
)

REM ---- Step 3: Build backend package ----

echo [3/8] Building @knowledge-world/backend ^(tsc^)...
call npm run build -w packages/backend
if errorlevel 1 (
    echo [ERROR] Failed to build backend package
    pause
    exit /b 1
)

REM ---- Step 4: Bundle backend for production ----
REM esbuild bundles server-main.ts into a single minified file (dist-bundle/backend.js).
REM This is required for Electron packaging -- electron-builder copies dist-bundle/
REM into the output. Without this step, the packaged app would use a stale or missing
REM backend.js, causing 404 on "/" (no frontend static file serving).

echo [4/8] Bundling @knowledge-world/backend ^(esbuild -^> dist-bundle/backend.js^)...
call npm run build:bundle -w packages/backend
if errorlevel 1 (
    echo [ERROR] Failed to bundle backend package
    pause
    exit /b 1
)

REM ---- Step 5: Build frontend package ----

echo [5/8] Building @knowledge-world/frontend ^(vite build^)...
call npm run build -w packages/frontend
if errorlevel 1 (
    echo [ERROR] Failed to build frontend package
    pause
    exit /b 1
)

REM ---- Step 6: Build electron package (esbuild minify) ----

echo [6/8] Building @knowledge-world/electron ^(esbuild minify^)...
call npm run build:bundle -w packages/electron
if errorlevel 1 (
    echo [ERROR] Failed to build electron package
    pause
    exit /b 1
)

REM ---- Step 7: Package ----

echo [7/8] Packaging win-unpacked ^(electron-builder --win dir --%ARCH%^)...
call npx electron-builder --win dir --%ARCH% --config %CONFIG%
if errorlevel 1 (
    echo.
    echo [ERROR] electron-builder failed
    echo.
    echo Common issues:
    echo   1. KnowledgeWorld.exe is still running - close it first
    echo   2. Missing icon: place icon at packages\electron\build\icon.ico
    echo   3. Network: set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
    echo.
    pause
    exit /b 1
)

REM ---- Done ----

REM -- Record end time --
set /a "end_h=1%time:~0,2%-100"
set /a "end_m=1%time:~3,2%-100"
set /a "end_s=1%time:~6,2%-100"
set /a "end_cs=1%time:~9,2%-100"
set /a "end_total=end_h*360000+end_m*6000+end_s*100+end_cs"
set /a "dur_cs=end_total-start_total"
if !dur_cs! lss 0 set /a "dur_cs+=8640000"
set /a "dur_s=dur_cs/100"
set /a "dur_min=dur_s/60"
set /a "dur_s_rem=dur_s%%60"

echo.
echo ========================================
echo   Dev build complete!
echo   Output: dist-electron\win-unpacked\KnowledgeWorld.exe
echo   End:   %date% %time%
echo   Total: !dur_min!m !dur_s_rem!s
echo ========================================
echo.

if exist "dist-electron\win-unpacked\KnowledgeWorld.exe" (
    echo Unpacked directory ^(for quick testing^):
    echo   dist-electron\win-unpacked\KnowledgeWorld.exe
)

echo.
echo Usage:
echo   Windows: Double-click dist-electron\win-unpacked\KnowledgeWorld.exe
echo   For release build ^(ZIP^), use build_exe.bat instead.
echo.
pause
