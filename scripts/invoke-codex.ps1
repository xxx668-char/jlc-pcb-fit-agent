param(
  [Parameter(Mandatory = $true)][string]$Title,
  [Parameter(Mandatory = $true)][string]$PromptFile,
  [ValidateSet('read-only', 'workspace-write')][string]$Sandbox = 'read-only',
  [ValidateSet('low', 'medium', 'high', 'xhigh', 'max')][string]$Effort = 'max',
  [string]$WorkDir = 'D:\Antigravity\jlc-pcb-fit-agent'
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$codexExe = 'C:\Program Files\WindowsApps\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\app\resources\codex.exe'
$logFile = 'D:\Antigravity\jlc-pcb-fit-agent\tmp\agent-codex-live.log'
if (-not (Test-Path $logFile)) {
  New-Item -ItemType File -Force -Path $logFile | Out-Null
}

$ts = Get-Date -Format 'HH:mm:ss'
$header = @(
  ""
  "================ [$ts] 派发任务给 Codex CLI ================"
  "任务: $Title | 模式: $Sandbox | 推理强度: $Effort"
  "----------------------------------------------------------------"
)
Add-Content -Path $logFile -Value $header -Encoding utf8

$promptText = Get-Content -Path $PromptFile -Raw -Encoding utf8
$promptText | & $codexExe exec -s $Sandbox --skip-git-repo-check -c 'approval_policy="never"' -c "model_reasoning_effort=""$Effort""" -c 'mcp_servers={}' -C $WorkDir - 2>&1 | ForEach-Object {
  $line = [string]$_
  Write-Output $line
  Add-Content -Path $logFile -Value $line -Encoding utf8
}
$code = $LASTEXITCODE
$endTs = Get-Date -Format 'HH:mm:ss'
Add-Content -Path $logFile -Value "================ [$endTs] Codex 任务结束 (ExitCode=$code) ================" -Encoding utf8
exit $code
