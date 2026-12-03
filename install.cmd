@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0native\setup.ps1" install
if errorlevel 1 (pause & exit /b 1)
pause

