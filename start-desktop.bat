@echo off
setlocal
cd /d "%~dp0"
set "desktopExe=%~dp0dist-desktop\JLC-PCB-Fit-Agent-win32-x64\JLC-PCB-Fit-Agent.exe"
if exist "dist-desktop\active.txt" (
  set "desktopExe="
  for /f "usebackq delims=" %%D in (`findstr /r /x "JLC-PCB-Fit-Agent-win32-x64-v[0-9][0-9.]*" "dist-desktop\active.txt"`) do set "desktopExe=%~dp0dist-desktop\%%D\JLC-PCB-Fit-Agent.exe"
)
if not defined desktopExe exit /b 1
if "%JLC_DESKTOP_SMOKE%"=="1" goto smoke
if exist "%desktopExe%" (
  start "" "%desktopExe%" %*
  exit /b
)
call npm run desktop:start -- %*
exit /b

:smoke
if not exist "%desktopExe%" exit /b 1
"%desktopExe%" %*
exit /b %errorlevel%
