param(
  [Parameter(Mandatory = $true)][string]$Title,
  [Parameter(Mandatory = $true)][string]$PromptFile,
  [ValidateSet('read-only', 'workspace-write')][string]$Sandbox = 'read-only',
  [ValidateSet('low', 'medium', 'high', 'xhigh', 'max')][string]$Effort = 'max',
  [string]$Model = '',
  [string]$WorkDir = 'D:\Antigravity\jlc-pcb-fit-agent'
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$pkg = Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1
$codexExe = if ($pkg) { Join-Path $pkg.InstallLocation 'app\resources\codex.exe' } else { $null }
if (-not $codexExe -or -not (Test-Path $codexExe)) {
  throw "无法定位新版 OpenAI.Codex 桌面端 CLI（Get-AppxPackage OpenAI.Codex 未找到有效 app\resources\codex.exe）。"
}

$logFile = 'D:\Antigravity\jlc-pcb-fit-agent\tmp\agent-codex-live.log'
if (-not (Test-Path $logFile)) {
  New-Item -ItemType File -Force -Path $logFile | Out-Null
}

$ts = Get-Date -Format 'HH:mm:ss'
$modelDisplay = if ($Model) { $Model } else { '默认' }
$header = @(
  ""
  "================ [$ts] 派发任务给 Codex CLI ================"
  "任务: $Title | 模型: $modelDisplay | 模式: $Sandbox | 推理强度: $Effort | CLI: $codexExe"
  "----------------------------------------------------------------"
)
Add-Content -Path $logFile -Value $header -Encoding utf8

$cliArgs = @(
  'exec',
  '-s', $Sandbox,
  '--skip-git-repo-check',
  '-c', 'approval_policy="never"',
  '-c', "model_reasoning_effort=`"$Effort`"",
  '-c', 'mcp_servers={}',
  '-C', $WorkDir
)
if ($Model) {
  $cliArgs += @('-m', $Model)
}
$cliArgs += '-'

$promptText = Get-Content -Path $PromptFile -Raw -Encoding utf8
$promptText | & $codexExe @cliArgs 2>&1 | ForEach-Object {
  $line = [string]$_
  Write-Output $line
  Add-Content -Path $logFile -Value $line -Encoding utf8
}
$code = $LASTEXITCODE
$endTs = Get-Date -Format 'HH:mm:ss'
Add-Content -Path $logFile -Value "================ [$endTs] Codex 任务结束 (ExitCode=$code) ================" -Encoding utf8
exit $code
