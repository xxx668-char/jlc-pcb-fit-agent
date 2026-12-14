import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { promisify } from 'node:util';
import path from 'node:path';
import { createEdaCliClient, createProjectCopy, runProjectPcbDrc } from '../packages/eda-bridge/src/index.js';

async function desktop(dir) {
  const script = `
    $ErrorActionPreference='Stop'
    Add-Type -Namespace Win32 -Name Focus -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();'
    $windows = @(Get-Process -Name lceda-pro,easyeda-pro -ErrorAction SilentlyContinue |
      Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.MainWindowHandle.ToInt64() } | Sort-Object)
    @{ foreground=[Win32.Focus]::GetForegroundWindow().ToInt64(); windows=$windows } | ConvertTo-Json -Compress
  `;
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 15000, env: { ...process.env, TEMP: dir, TMP: dir } });
  return JSON.parse(stdout);
}

async function inventory(cli) {
  const { value } = await cli.sessionList();
  const rows = (value.sessions ?? value).filter(s => s.status !== 'closed');
  return rows.map(s => [s.sessionId, s.origin, s.headless, s.status, s.renderId, s.path ?? s.projectPath, s.title])
    .sort((a,b) => String(a[0]).localeCompare(String(b[0])));
}

test('Win32 前台句柄、嘉立创窗口和活动会话在后台 DRC 前后一致', async t => {
  if (process.platform !== 'win32') return t.skip('需要 Windows');
  const tmp = path.resolve(import.meta.dirname, '../tmp');
  await mkdir(tmp, { recursive: true });
  assert.equal(path.relative(tmp, await realpath(tmp)), '');
  const dir = await mkdtemp(path.join(tmp, 'quiet-'));
  t.after(() => rm(dir,{recursive:true,force:true,maxRetries:4}));
  const cli = createEdaCliClient({ tempDir: dir, isolatedProjectRoot: dir });
  if (!cli.detectExecutable()) return t.skip('未安装嘉立创 CLI');
  const before = await desktop(dir);
  t.diagnostic(JSON.stringify(before));
  const sessions = await inventory(cli);
  const hasVisibleProject = before.windows.length && before.foreground &&
    sessions.some(([,origin,hidden]) => origin === 'user' && !hidden);
  t.diagnostic(hasVisibleProject ? '已有用户工程，验证共存' : '当前无可验证的前台用户工程，验证后台启动及清理');
  const src = path.join(import.meta.dirname, 'pro-datum/RevA');
  const copy = await createProjectCopy(src, path.join(dir, 'project'));
  const bytes = await readFile(copy.pcbPath);
  // Sample while DRC is running as well as comparing the two endpoint snapshots.
  const stop = path.join(dir,'stop');
  const sampler = promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-Command',`
    $seen = @()
    $count = 0
    while (!(Test-Path -LiteralPath $env:STOP_SAMPLING)) {
      $seen += @(Get-Process -Name lceda-pro,easyeda-pro -ErrorAction SilentlyContinue |
        Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $_.MainWindowHandle.ToInt64() })
      $count++
      Start-Sleep -Milliseconds 125
    }
    @{ count=$count; handles=@($seen | Sort-Object -Unique) } | ConvertTo-Json -Compress
  `],{windowsHide:true,timeout:150000,env:{...process.env,STOP_SAMPLING:stop,TEMP:dir,TMP:dir}})
    .then(({stdout})=>JSON.parse(stdout),error=>({error}));
  try {
    const result = await runProjectPcbDrc(cli, copy.manifestPath, { headless: true, fallbackToVisible: false });
    assert.equal(result.headless, true);
    assert.equal(result.totalViolations, 0);
  } finally {
    await writeFile(stop,'');
    await cli.closeOwnedSessions();
    const samples = await sampler;
    assert.ifError(samples.error);
    assert.ok(samples.count > 0);
    assert.deepEqual(samples.handles.filter(id=>!before.windows.includes(id)),[]);
    t.diagnostic('采样 '+samples.count+' 次，未发现新增嘉立创主窗口');
    const after = await desktop(dir);
    t.diagnostic(JSON.stringify(after));
    assert.deepEqual(after, before);
    assert.deepEqual(await inventory(cli), sessions);
    assert.deepEqual(await readFile(copy.pcbPath), bytes);
    assert.deepEqual(await readFile(path.join(src, copy.pcbMember)), bytes);
  }
});
