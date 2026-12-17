@echo off
setlocal enabledelayedexpansion

REM  build_exe.bat - Build Windows NSIS installer for Knowledge World
REM  Usage: run from project root or double-click this file
REM          build_exe.bat [--ci] [OBFUSCATE_LEVEL=none|light|medium|heavy]
REM  Requires: Node.js v20.19.1 (same as Electron's bundled Node)
REM  Output: dist-electron/KnowledgeWorld-X.Y.Z-setup.exe (NSIS installer)
REM
REM  Options:
REM    --ci    Non-interactive mode: skip all `pause` prompts (for background
REM            runs / automation). Default (no flag) keeps interactive pauses
REM            so double-click users still see error messages before exit.
REM
REM  Env:
REM    OBFUSCATE_LEVEL  Backend bundle obfuscation level (none|light|medium|heavy).
REM            Passed through to `npm run build:bundle -w packages/backend`.
REM            Default if unset: heavy (verified runnable on Windows Electron).
REM            Set OBFUSCATE_LEVEL=none|light|medium to debug with cleaner stacks.

cd /d "%~dp0\.."

REM -- Parse args: --ci sets non-interactive mode --
set "INTERACTIVE=1"
for %%a in (%*) do (
    if /i "%%~a"=="--ci" set "INTERACTIVE="
)
if defined INTERACTIVE echo [build_exe] Interactive mode (pauses enabled). Use --ci for automation.

echo ========================================
echo   Knowledge World - Build ZIP Package
echo   Start: %date% %time%
echo ========================================
echo.

REM -- Record start time (centiseconds since midnight, for duration calc) --
REM %time% on Windows can have a leading space for hours < 10 (e.g. " 7:30:45.12")
REM which breaks `set /a 1%time:~0,2%-100` (parses as "1 7-100" -> syntax error
REM "unexpected at this time"). Normalize the leading space to 0 before the arithmetic.
set "t_h=%time:~0,2%"
set "t_h=%t_h: =0%"
set "t_m=%time:~3,2%"
set "t_m=%t_m: =0%"
set "t_s=%time:~6,2%"
set "t_s=%t_s: =0%"
set "t_cs=%time:~9,2%"
set "t_cs=%t_cs: =0%"
set /a "start_h=1%t_h%-100"
set /a "start_m=1%t_m%-100"
set /a "start_s=1%t_s%-100"
set /a "start_cs=1%t_cs%-100"
set /a "start_total=start_h*360000+start_m*6000+start_s*100+start_cs"

REM -- Set China mirrors for Electron download (avoids ECONNRESET) --
set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
set ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/

REM -- Kill running KnowledgeWorld process and clean old output --
REM If KnowledgeWorld.exe is still running, electron-builder cannot overwrite
REM DLLs in dist-electron\win-unpacked\ (Access is denied).

taskkill /f /im KnowledgeWorld.exe >nul 2>nul
if exist "dist-electron" (
    echo Cleaning old dist-electron...
    rmdir /s /q dist-electron
)

REM -- Step 0: Environment check --

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js is not installed. Please install Node.js 18+ from https://nodejs.org/
    if defined INTERACTIVE pause
    exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
    echo [ERROR] npm is not found. Please install Node.js 18+ from https://nodejs.org/
    if defined INTERACTIVE pause
    exit /b 1
)

REM -- Project Node guard: v20.19.1 (same as Electron's bundled Node) --
REM If KW_NODE_BIN is set, put its directory first so node/npm/npx use it.
if not defined KW_NODE_BIN if exist "%LOCALAPPDATA%\nvm\v20.19.1\node.exe" set "KW_NODE_BIN=%LOCALAPPDATA%\nvm\v20.19.1\node.exe"
if defined KW_NODE_BIN (
    for %%i in ("%KW_NODE_BIN%") do set "PATH=%%~dpi;!PATH!"
)
for /f "tokens=*" %%v in ('node --version') do set "NODE_VER=%%v"
if not "!NODE_VER!"=="v20.19.1" (
    echo [ERROR] Node v20.19.1 is required, current is !NODE_VER!.
    echo         Set KW_NODE_BIN to the v20.19.1 node.exe and re-run:
    echo         set KW_NODE_BIN=^<path to v20.19.1 node.exe^>
    if defined INTERACTIVE pause
    exit /b 1
)

REM -- Step 1: Install dependencies --

if not exist "node_modules" (
    echo [1/6] Installing dependencies...
    call npm install
    if errorlevel 1 (
        echo [ERROR] npm install failed
        if defined INTERACTIVE pause
        exit /b 1
    )
) else (
    echo [1/6] Dependencies already installed, skipping npm install.
)

REM Ensure electron and electron-builder are available.
REM In npm workspaces, devDependencies may be hoisted to root node_modules.
if not exist "node_modules\electron" (
    echo [1/6] Installing Electron package ^(using China mirror^)...
    call npm install -w packages/electron
    if errorlevel 1 (
        echo [ERROR] Failed to install Electron. Check network or try:
        echo         set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
        echo         then re-run this script.
        if defined INTERACTIVE pause
        exit /b 1
    )
)

if not exist "node_modules\electron-builder" (
    echo [1/6] Installing electron-builder...
    call npm install -w packages/electron
    if errorlevel 1 (
        echo [ERROR] Failed to install electron-builder
        if defined INTERACTIVE pause
        exit /b 1
    )
)

REM -- Step 2: Build shared package (tsc + esbuild minify) --

echo [2/8] Building @knowledge-world/shared ^(tsc + esbuild minify^)...
call npm run build:bundle -w packages/shared
if errorlevel 1 (
    echo [ERROR] Failed to build shared package
    if defined INTERACTIVE pause
    exit /b 1
)

REM -- Step 3: Build backend package --

echo [3/8] Building @knowledge-world/backend ^(tsc^)...
call npm run build -w packages/backend
if errorlevel 1 (
    echo [ERROR] Failed to build backend package
    if defined INTERACTIVE pause
    exit /b 1
)

REM -- Step 3.5: Bundle backend for production --
REM esbuild bundles server-main.ts into a single minified file (dist-bundle/backend.js).
REM This is required for Electron packaging -- electron-builder copies dist-bundle/
REM into the output. Without this step, the packaged app would use a stale or missing
REM backend.js, causing 404 on "/" (no frontend static file serving).

echo [3.5/8] Bundling @knowledge-world/backend ^(esbuild -^> dist-bundle/backend.js^)...
if not defined OBFUSCATE_LEVEL set "OBFUSCATE_LEVEL=heavy"
echo [3.5/8] OBFUSCATE_LEVEL=!OBFUSCATE_LEVEL!
call npm run build:bundle -w packages/backend
if errorlevel 1 (
    echo [ERROR] Failed to bundle backend package
    if defined INTERACTIVE pause
    exit /b 1
)

REM -- Step 4: Build frontend package --

echo [4/8] Building @knowledge-world/frontend ^(vite build^)...
call npm run build -w packages/frontend
if errorlevel 1 (
    echo [ERROR] Failed to build frontend package
    if defined INTERACTIVE pause
    exit /b 1
)

REM -- Step 5: Build electron package (esbuild minify) --

echo [5/8] Building @knowledge-world/electron ^(esbuild minify^)...
call npm run build:bundle -w packages/electron
if errorlevel 1 (
    echo [ERROR] Failed to build electron package
    if defined INTERACTIVE pause
    exit /b 1
)

REM -- Step 5.5: Check code obfuscation --

echo [5.5/8] Checking code obfuscation...
node scripts/check-obfuscation.mjs
if errorlevel 1 (
    echo [ERROR] Code obfuscation check failed. See errors above.
    echo         Run 'npm run build:bundle -w packages/electron' and 'npm run build:bundle -w packages/shared'
    if defined INTERACTIVE pause
    exit /b 1
)

REM -- Step 5.6: Playwright browser runtime --
REM Ship the project-local Chromium headless shell. Never rely on the build
REM machine's %%LOCALAPPDATA%%\ms-playwright cache.

echo [5.6/8] Provisioning Playwright browser runtime...
if defined KW_NODE_BIN (set "NODE_EXE=%KW_NODE_BIN%") else (set "NODE_EXE=node")
"%NODE_EXE%" scripts/provision-playwright-runtime.mjs --target vendor/ms-playwright --prune
if errorlevel 1 (
    echo [ERROR] Playwright browser runtime provisioning failed
    echo         Set PLAYWRIGHT_DOWNLOAD_HOST to a mirror, or copy with --from ^<dir^>
    if defined INTERACTIVE pause
    exit /b 1
)

REM -- Step 6: Package as installer --
REM Run electron-builder from the MONOREPO ROOT because the yml config
REM references files as packages/electron/dist/**, packages/frontend/dist/**, etc.
REM which only resolve correctly when CWD is the monorepo root.
REM The win-unpacked directory is kept for quick local testing.

echo [6/8] Packaging Windows NSIS installer ^(electron-builder^)...
call npx electron-builder --win nsis --x64 --config packages/electron/electron-builder.yml
if errorlevel 1 (
    echo.
    echo [ERROR] electron-builder failed
    echo.
    echo Common issues:
    echo   1. Missing icon: place icon at packages/electron/build/icon.ico ^(256x256^)
    echo   2. Network: electron-builder downloads Electron binary, use mirror:
    echo      set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
    echo   3. Missing deps: run 'npm install -w packages/electron'
    echo.
    if defined INTERACTIVE pause
    exit /b 1
)

REM -- Step 6.5: Verify the packaged app boots (Windows E2E) --
REM Launches the real win-unpacked/KnowledgeWorld.exe via Playwright + CDP and
REM exercises core flows (boot, settings, history, delete/export/import nodes).
REM This is the Windows equivalent of verify-packaged-app.sh (macOS-only) and
REM verifies the obfuscated backend.js + asar + platform adapter work at runtime.
REM Set SKIP_PACKAGED_E2E=1 to skip (e.g. during fast iteration / no Node e2e deps).

if defined SKIP_PACKAGED_E2E (
    echo [6.5/8] Packaged-app E2E skipped ^(SKIP_PACKAGED_E2E=1^)
) else (
    echo [6.5/8] Running packaged-app E2E verification...
    call node scripts\packaged-e2e\run.mjs --linger=0
    if errorlevel 1 (
        echo.
        echo [ERROR] Packaged-app E2E verification FAILED.
        echo         The packaged app built but did not pass runtime smoke tests.
        echo         Re-run with: node scripts\packaged-e2e\run.mjs
        echo         Set SKIP_PACKAGED_E2E=1 to bypass ^(not recommended for releases^).
        echo.
        if defined INTERACTIVE pause
        exit /b 1
    )
)

REM -- Done --

REM -- Record end time --
set "t_h=%time:~0,2%"
set "t_h=%t_h: =0%"
set "t_m=%time:~3,2%"
set "t_m=%t_m: =0%"
set "t_s=%time:~6,2%"
set "t_s=%t_s: =0%"
set "t_cs=%time:~9,2%"
set "t_cs=%t_cs: =0%"
set /a "end_h=1%t_h%-100"
set /a "end_m=1%t_m%-100"
set /a "end_s=1%t_s%-100"
set /a "end_cs=1%t_cs%-100"
set /a "end_total=end_h*360000+end_m*6000+end_s*100+end_cs"
set /a "dur_cs=end_total-start_total"
if !dur_cs! lss 0 set /a "dur_cs+=8640000"
set /a "dur_s=dur_cs/100"
set /a "dur_min=dur_s/60"
set /a "dur_s_rem=dur_s%%60"

echo.
echo =====================================
echo   Build complete!
echo   Output: dist-electron\
echo   End:   %date% %time%
echo   Total: !dur_min!m !dur_s_rem!s
echo =====================================
echo.

if exist "dist-electron" (
    echo NSIS installer:
    dir /b "dist-electron\*Setup*.exe" 2>nul
    if errorlevel 1 (
        echo   [WARN] No NSIS installer found
    )
)

echo.
echo Usage: Run the NSIS installer (.exe) to install Knowledge World.
echo.
if defined INTERACTIVE pause

REM -- Reaching this line means every guarded step above succeeded (each failure --
REM -- path exits 1 earlier). Exit explicitly with 0: the post-build report block --
REM -- can throw a cmd syntax error (". was unexpected at this time."), which --
REM -- would otherwise leak a bogus exit code 255 and make a SUCCESSFUL build --
REM -- look failed to callers such as scripts/packaged-e2e/run.mjs. --
exit /b 0
