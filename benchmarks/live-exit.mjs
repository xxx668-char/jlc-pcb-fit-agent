// Run separately after the other native suites. No OS signal is sent to EDA.
// The child intentionally omits closeSession so its shutdown hooks own cleanup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, realpath, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createEdaCliClient, createProjectCopy } from '../packages/eda-bridge/src/index.js';

const cli = createEdaCliClient();
const root = path.resolve(import.meta.dirname, '..');
const moduleURL = new URL('../packages/eda-bridge/src/cli-client.js', import.meta.url);
const child = `
  import { createEdaCliClient } from '${moduleURL.href}';
  import { writeSync } from 'node:fs';
  const [, dir, filename, event] = process.argv;
  const cli = createEdaCliClient({ tempDir:dir, isolatedProjectRoot:dir });
  const { sessionId } = await cli.openProject(filename, { headless:true, fallbackToVisible:false });
  writeSync(1, sessionId);
  if (event === 'exit') process.exit(0);
  else process.emit(event);
`;

async function active() {
  const { value } = await cli.sessionList();
  return (value.sessions ?? value).filter(row => row.status !== 'closed');
}

for (const [event, expected] of [['exit',0], ['SIGINT',130], ['SIGTERM',143]]) {
  test('原生会话清理 · ' + (event === 'exit' ? '子进程退出' : '模拟 Node ' + event + ' 事件'), async t => {
    if (!cli.detectExecutable()) return t.skip('未安装嘉立创 CLI');
    const tmp = path.join(root, 'tmp');
    await mkdir(tmp, {recursive:true});
    assert.equal(path.relative(tmp, await realpath(tmp)), '');
    const dir = await mkdtemp(path.join(tmp,'exit-test-'));
    const src = path.join(root,'benchmarks/pro-datum/RevA');
    const copy = await createProjectCopy(src,path.join(dir,'copy'));
    const before = await active();
    const result = await promisify(execFile)(process.execPath,
      ['--input-type=module','-e',child,dir,copy.manifestPath,event],
      { windowsHide:true, cwd:dir }).catch(error => error);
    const after = await active();
    assert.equal(result.code ?? 0, expected, result.stderr);
    assert.ok(result.stdout.trim());
    assert.ok(!after.some(row => String(row.sessionId) === result.stdout.trim() ||
      (row.path ?? row.projectPath) === copy.manifestPath), '子进程退出后仍有活动副本');
    const inventory = rows => rows.map(s => [s.sessionId,s.origin,s.headless,s.renderId,s.path ?? s.projectPath]).sort();
    assert.deepEqual(inventory(after),inventory(before));
    assert.deepEqual(await readFile(copy.pcbPath),await readFile(path.join(src,copy.pcbMember)));
  });
}
