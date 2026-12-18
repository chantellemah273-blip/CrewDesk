@echo off
title CrewDesk
setlocal
where pwsh.exe >nul 2>nul
if errorlevel 1 (set "CREWDESK_PS=powershell.exe") else (set "CREWDESK_PS=pwsh.exe")
"%CREWDESK_PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\Start-CrewDesk.ps1" %*
set "CREWDESK_EXIT=%errorlevel%"
if not "%CREWDESK_EXIT%"=="0" pause
exit /b %CREWDESK_EXIT%
