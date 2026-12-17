@echo off
setlocal enabledelayedexpansion

:: -------------------------------------------------------------------
:: clean-dev-data.bat - Knowledge World Dev data reset script
:: Permanently deletes ALL Dev persistent data so the next start
:: begins from a clean seeded state:
::   [1] backend DATA_DIR (default packages\backend\data), everything
::       EXCEPT the tracked seed\ directory:
::       user knowledge maps (map.json, nodes), LLM configs
::       (config.json, API keys), chat sessions, traces, raw LLM logs
::   [2] project root data\ contents (legacy flat data, backend and
::       frontend logs, llm-fetch-dumps)
::   [3] regenerable test leftovers (root data-test* and
::       packages\backend\data-test*), EXCEPT the tracked
::       packages\backend\data-test\fixtures directory
:: The .env file itself is NOT touched.
:: Usage: scripts\clean-dev-data.bat [/y | --yes]
::   /y, --yes   skip the confirmation prompt (for CI use)
:: -------------------------------------------------------------------

:: cd to project root (parent of scripts/)
cd /d "%~dp0\.."

:: Parse flags
set "SKIP_CONFIRM=0"
if /i "%~1"=="/y" set "SKIP_CONFIRM=1"
if /i "%~1"=="-y" set "SKIP_CONFIRM=1"
if /i "%~1"=="--yes" set "SKIP_CONFIRM=1"
if /i "%~2"=="/y" set "SKIP_CONFIRM=1"
if /i "%~2"=="-y" set "SKIP_CONFIRM=1"
if /i "%~2"=="--yes" set "SKIP_CONFIRM=1"
if /i "%~1"=="/?" goto :usage
if /i "%~1"=="--help" goto :usage

:: Load .env (same parsing as start.bat)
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

:: Resolve backend DATA_DIR. The backend runs with cwd packages\backend,
:: so a relative DATA_DIR is resolved against packages\backend.
if not defined DATA_DIR (
    set "TARGET_DATA_DIR=packages\backend\data"
) else (
    set "DD=!DATA_DIR!"
    if "!DD!"=="." goto :unsafe_data_dir
    if "!DD!"==".." goto :unsafe_data_dir
    if "!DD:~1,1!"==":" (
        set "TARGET_DATA_DIR=!DD!"
    ) else if "!DD:~0,2!"=="\\" (
        set "TARGET_DATA_DIR=!DD!"
    ) else (
        set "TARGET_DATA_DIR=packages\backend\!DD!"
    )
)
echo !TARGET_DATA_DIR! | findstr /i "\.\." >nul 2>nul
if not errorlevel 1 goto :unsafe_data_dir
goto :confirmed_target

:unsafe_data_dir
echo [ERROR] Refusing to clean unsafe DATA_DIR value: !DATA_DIR!
pause
exit /b 1

:confirmed_target
echo ========================================
echo   Knowledge World - Clean Dev Data
echo ========================================
echo.
echo This will permanently delete ALL Dev persistent data:
echo   [1] !TARGET_DATA_DIR!\*  (except seed\ - tracked seed data)
echo       - user knowledge maps (map.json, nodes)
echo       - LLM configs (config.json, API keys)
echo       - chat sessions, traces, raw LLM logs, git state
echo   [2] data\*  (project root: legacy data, logs, llm-fetch-dumps)
echo   [3] data-test* and packages\backend\data-test*
echo       (regenerable test leftovers; fixtures\ is kept)
echo.
echo The .env file itself is NOT touched.
echo After cleaning, run scripts\start.bat for a fresh seeded start.
echo.

if "%SKIP_CONFIRM%"=="1" goto :do_clean
set "ANSWER="
set /p ANSWER="Type YES to continue: "
if /i not "!ANSWER!"=="YES" (
    echo [INFO] Cancelled, no data was deleted.
    pause
    exit /b 0
)

:do_clean
echo.
echo [INFO] Stopping running services so no files are locked...
call scripts\stop.bat <nul >nul 2>nul

echo [INFO] Cleaning backend data dir: !TARGET_DATA_DIR!
if not exist "!TARGET_DATA_DIR!" (
    echo [WARN] Not found, skipped: !TARGET_DATA_DIR!
) else (
    for /d %%D in ("!TARGET_DATA_DIR!\*") do (
        if /i not "%%~nxD"=="seed" (
            echo   - removing dir  %%D
            rd /s /q "%%D" 2>nul
            if exist "%%D\" echo [WARN] Could not remove %%D - files may be locked
        ) else (
            echo   - keeping       %%D
        )
    )
    del /f /q "!TARGET_DATA_DIR!\*" 2>nul
)

echo [INFO] Cleaning project root data\ ...
if not exist "data" (
    echo [WARN] Not found, skipped: data
) else (
    for /d %%D in ("data\*") do (
        echo   - removing dir  %%D
        rd /s /q "%%D" 2>nul
        if exist "%%D\" echo [WARN] Could not remove %%D - files may be locked
    )
    del /f /q "data\*" 2>nul
)

echo [INFO] Cleaning test runtime dirs ...
for /d %%D in (data-test*) do (
    echo   - removing dir  %%D
    rd /s /q "%%D" 2>nul
    if exist "%%D\" echo [WARN] Could not remove %%D - files may be locked
)
for /d %%D in (packages\backend\data-test*) do (
    if /i "%%~nxD"=="data-test" (
        echo   - cleaning packages\backend\data-test - keeping fixtures\ ...
        for /d %%E in ("%%D\*") do (
            if /i not "%%~nxE"=="fixtures" (
                echo     - removing dir  %%E
                rd /s /q "%%E" 2>nul
                if exist "%%E\" echo [WARN] Could not remove %%E - files may be locked
            ) else (
                echo     - keeping       %%E
            )
        )
        del /f /q "%%D\*" 2>nul
    ) else (
        echo   - removing dir  %%D
        rd /s /q "%%D" 2>nul
        if exist "%%D\" echo [WARN] Could not remove %%D - files may be locked
    )
)

echo.
echo ========================================
echo   Dev data cleaned.
echo   Run scripts\start.bat for a fresh start
echo   (the default user will be re-seeded from seed\).
echo   NOTE: browser localStorage (UI prefs) must be
echo   cleared manually via browser devtools if needed.
echo ========================================
echo.
pause
exit /b 0

:usage
echo Usage: scripts\clean-dev-data.bat [/y ^| --yes]
echo   Deletes ALL Dev persistent data (see header comments for scope).
echo   /y, --yes   skip the confirmation prompt (for CI use).
exit /b 0
