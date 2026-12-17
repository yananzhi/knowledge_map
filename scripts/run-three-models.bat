@echo off
REM run-three-models.bat - Open 3 windows for screenshot, each runs a test suite and stays open
cd /d "%~dp0\.."
echo Starting 3 test windows...
start "Smoke" cmd /k "chcp 65001 >nul && echo === Smoke === && node scripts/test.mjs smoke"
start "SmokeSlow" cmd /k "chcp 65001 >nul && echo === SmokeSlow === && node scripts/test.mjs smoke-slow"
start "PreCommit" cmd /k "chcp 65001 >nul && echo === PreCommit === && node scripts/test.mjs pre-commit"
echo All 3 windows started.
