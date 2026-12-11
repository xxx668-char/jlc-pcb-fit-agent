[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$logFile = 'D:\Antigravity\jlc-pcb-fit-agent\tmp\agent-codex-live.log'
if (-not (Test-Path $logFile)) {
  New-Item -ItemType File -Force -Path $logFile | Out-Null
}

function Get-TrackedProcesses {
  $procs = Get-CimInstance Win32_Process -Filter "Name LIKE 'codex%' OR Name LIKE 'lceda-pro%' OR Name = 'node.exe'" -ErrorAction SilentlyContinue
  $result = @{}
  foreach ($p in $procs) {
    $cmd = [string]$p.CommandLine
    if ($p.Name -eq 'node.exe' -and $cmd -notmatch 'jlc-pcb-fit-agent|pcb-assembly-acceptance') { continue }
    $role = if ($p.Name -like 'codex*' -and $cmd -match '\bexec\b') { '★ CLI-WORKER' }
            elseif ($p.Name -like 'codex*') { 'Codex-Desktop' }
            elseif ($p.Name -like 'lceda-pro*' -and $cmd -match '--headless|--mcp|invoke|validate') { '★ JLCEDA-CLI' }
            elseif ($p.Name -like 'lceda-pro*') { 'JLCEDA-Client' }
            else { 'Workspace-Node' }
    $result[[int]$p.ProcessId] = [PSCustomObject]@{
      PID  = [int]$p.ProcessId
      Role = $role
      Name = $p.Name
    }
  }
  return $result
}

Write-Output "================================================================"
Write-Output " Antigravity × Codex CLI 右栏实时进程与协作流监控已启动"
Write-Output " 工作区: D:\Antigravity\jlc-pcb-fit-agent"
Write-Output "================================================================"

$known = Get-TrackedProcesses
Write-Output ("[{0}] 当前已检测到的相关进程 ({1} 个):" -f (Get-Date -Format 'HH:mm:ss'), $known.Count)
foreach ($item in ($known.Values | Sort-Object Role, PID)) {
  Write-Output ("  • PID {0,-6} | {1,-15} | {2}" -f $item.PID, $item.Role, $item.Name)
}
Write-Output "----------------------------------------------------------------"

$fs = [System.IO.File]::Open($logFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
$fs.Seek(0, [System.IO.SeekOrigin]::End) | Out-Null
$reader = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)

$tick = 0
try {
  while ($true) {
    while (-not $reader.EndOfStream) {
      $line = $reader.ReadLine()
      if ($null -ne $line) { Write-Output $line }
    }
    $tick++
    if ($tick % 3 -eq 0) {
      $current = Get-TrackedProcesses
      foreach ($id in $current.Keys) {
        if (-not $known.ContainsKey($id)) {
          $info = $current[$id]
          Write-Output ("[{0}] [进程启动 +] PID {1} | {2} | {3}" -f (Get-Date -Format 'HH:mm:ss'), $info.PID, $info.Role, $info.Name)
        }
      }
      foreach ($id in @($known.Keys)) {
        if (-not $current.ContainsKey($id)) {
          $info = $known[$id]
          Write-Output ("[{0}] [进程退出 -] PID {1} | {2} | {3}" -f (Get-Date -Format 'HH:mm:ss'), $info.PID, $info.Role, $info.Name)
        }
      }
      $known = $current
    }
    Start-Sleep -Milliseconds 500
  }
} finally {
  $reader.Dispose()
  $fs.Dispose()
}
