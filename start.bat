@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "PORT=%~1"
if "%PORT%"=="" set "PORT=4173"

echo ==================================================
echo   JLC-PCB-Fit-Agent · 嘉立创 AI 改板助手 v1.4.0
echo ==================================================

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js。请先安装 Node.js 22.18 或更高版本：
  echo        https://nodejs.org/
  pause
  exit /b 1
)

node -e "const [M,m]=process.versions.node.split('.').map(Number); if(M<22||(M===22&&m<18)){console.error('[错误] 当前 Node.js 版本过低 ('+process.versions.node+')，需要 >= 22.18.0');process.exit(1)}"
if errorlevel 1 (
  echo 请升级 Node.js 后重试：https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo [1/2] 首次运行，正在安装依赖 (npm ci)...
  call npm ci
  if errorlevel 1 (
    echo [错误] npm ci 安装失败，请检查网络连接或 npm 镜像设置。
    pause
    exit /b 1
  )
)

echo [2/2] 正在启动本地工作台（端口 %PORT%）...
echo       稍后将自动打开 http://127.0.0.1:%PORT%
echo       （关闭本窗口即可停止本地服务）
echo.
start "" cmd /c "timeout /t 2 /nobreak >nul & start \"\" \"http://127.0.0.1:%PORT%\""
node scripts/start-studio.mjs --port %PORT%
if errorlevel 1 (
  echo.
  echo [提示] 启动失败。如端口 %PORT% 被占用，可传入空闲端口：start.bat 4175
  pause
  exit /b 1
)
