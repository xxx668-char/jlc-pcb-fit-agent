import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const packed = process.argv.includes('--packed');
const exe = path.join(root, packed
  ? 'dist-desktop/JLC-PCB-Fit-Agent-win32-x64/JLC-PCB-Fit-Agent.exe'
  : 'node_modules/electron/dist/electron.exe');
const version = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version;
const tmp = path.join(root, 'tmp');
await mkdir(tmp, { recursive: true });
assert.equal(path.relative(tmp, await realpath(tmp)), '');
const dir = await mkdtemp(path.join(tmp, 'desktop-smoke-'));
try {
  const profile = path.join(dir, 'profile');
  await mkdir(profile);
  const args = [...(packed ? [] : ['.']), '--user-data-dir=' + profile];
  const env = {
    ...process.env, JLC_DESKTOP_SMOKE: '1', JLC_DESKTOP_PORT: '0', JLC_DATA_DIR: path.join(dir, 'workspace'),
    PCB_CARD_DEMO: path.join(root, 'benchmarks/card-demo'), TEMP: dir, TMP: dir, TMPDIR: dir,
    APPDATA: profile, LOCALAPPDATA: profile, CHROME_LOG_FILE: path.join(dir, 'chrome.log'),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  // For the real portable executable, exercise the default userData workspace.
  if (packed) delete env.JLC_DATA_DIR;
  const { error, stdout, stderr } = await new Promise(resolve => {
    execFile(exe, args, { env, cwd: root, windowsHide: true, timeout: 55000, encoding: 'utf8' },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
  const diagnostic = [error?.message, stdout, stderr].filter(Boolean).join('\n');
  const prefix = 'DESKTOP_SMOKE_JSON:';
  const lines = stdout.split(/\r?\n/).filter(line => line.startsWith(prefix));
  assert.equal(lines.length, 1, diagnostic);
  const result = JSON.parse(lines[0].slice(prefix.length));
  assert.equal(result.ok, true, diagnostic);
  assert.equal(result.isDesktop, true);
  assert.equal(result.appVersion, version);
  assert.equal(result.ready, 'true');
  assert.equal(result.sandboxed, true);
  assert.equal(result.frozen, true);
  assert.deepEqual(result.pageErrors, []);
  assert.ifError(error);
  const workspace = packed ? path.join(profile, 'workspace') : env.JLC_DATA_DIR;
  for (const name of ['tmp', 'repairs']) assert.ok((await stat(path.join(workspace, name))).isDirectory());
  console.log(lines[0]);
} finally {
  assert.equal(path.dirname(await realpath(dir)), tmp);
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
