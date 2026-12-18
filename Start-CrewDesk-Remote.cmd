@echo off
title CrewDesk
setlocal
set "CREWDESK_PS=powershell.exe"
where pwsh.exe >nul 2>&1 && set "CREWDESK_PS=pwsh.exe"
"%CREWDESK_PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\Start-CrewDesk-Remote.ps1" %*
exit /b %errorlevel%
