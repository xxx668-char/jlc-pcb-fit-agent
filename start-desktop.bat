@echo off
setlocal
cd /d "%~dp0"
set "desktopExe=%~dp0dist-desktop\JLC-PCB-Fit-Agent-win32-x64\JLC-PCB-Fit-Agent.exe"
if exist "%desktopExe%" (
  start "" "%desktopExe%" %*
  exit /b
)
call npm run desktop:start -- %*
