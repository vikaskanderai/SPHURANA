@echo off
title Sphurana - Check This Machine
setlocal

rem Double-click launcher. Does the three things a field engineer should not
rem have to know about: asks for Administrator rights, clears the "downloaded
rem from another computer" mark that would otherwise block the files, and runs
rem the installer without needing the machine's script policy changed.

net session >nul 2>&1
if %errorlevel% neq 0 (
    echo.
    echo   Sphurana needs Administrator permission to check this machine.
    echo   Click YES on the permission box that appears.
    echo.
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

cd /d "%~dp0"

echo.
echo   Preparing files, please wait...
rem Inside double quotes cmd passes the pipe through literally - no caret.
rem Only the deploy folder needs this: it holds the scripts and the two
rem programs. node_modules is 20,000 data files that nothing executes.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-ChildItem -LiteralPath '%~dp0deploy' -Recurse -Force | Unblock-File -ErrorAction SilentlyContinue"

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy\install.ps1" -Check
set RESULT=%errorlevel%

echo.
if %RESULT% neq 0 (
    echo   ============================================================
    echo     The installer did not finish. Read the message above.
    echo   ============================================================
) else (
    echo   Check finished. NOTHING was changed on this machine.
)
echo.
echo   Press any key to close.
pause >nul
exit /b %RESULT%
