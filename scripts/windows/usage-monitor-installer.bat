@echo off
chcp 65001 >nul
title Antigravity Usage Monitor - Windows Installer / Updater
if not exist "%~dp0usage-monitor-installer.ps1" (
    echo [ERROR] Missing script: "%~dp0usage-monitor-installer.ps1"
    pause
    exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0usage-monitor-installer.ps1" %*
set "EC=%ERRORLEVEL%"
if "%~1"=="" if not "%EC%"=="0" (
    echo.
    echo [ERROR] Installer exited with code %EC%.
    pause
)
exit /b %EC%
