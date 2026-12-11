@echo off
chcp 65001 >nul
cd /d "D:\Antigravity\jlc-pcb-fit-agent"
for /f "usebackq delims=" %%I in (`pwsh -NoProfile -Command "$p = Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1; if ($p) { Join-Path $p.InstallLocation 'app\resources\codex.exe' }"`) do set "CODEX_EXE=%%I"
if not exist "%CODEX_EXE%" (
  echo [ERROR] 未找到 OpenAI.Codex 桌面端 CLI
  exit /b 1
)
"%CODEX_EXE%" %*
