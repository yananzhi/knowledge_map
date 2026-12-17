@echo off
REM  StartGUI.bat - Launch the Knowledge World desktop app
REM  Usage: double-click this file, or run from command line
REM  Requires: build_exe.bat must have been run first (produces dist-electron/)

cd /d "%~dp0\.."

REM Prefer the portable single-file exe if it exists
if exist "dist-electron\KnowledgeWorld 0.1.0.exe" (
    start "" "dist-electron\KnowledgeWorld 0.1.0.exe"
    exit /b 0
)

REM Fallback to the unpacked directory
if exist "dist-electron\win-unpacked\KnowledgeWorld.exe" (
    start "" "dist-electron\win-unpacked\KnowledgeWorld.exe"
    exit /b 0
)

echo [ERROR] No built executable found.
echo         Please run build_exe.bat first to build the app.
echo.
pause
exit /b 1
