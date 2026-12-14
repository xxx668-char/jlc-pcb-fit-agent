import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { appVersion, extensionStatus, localModelStatus, sha256 } from '../../../scripts/runtime-status.mjs';
import { startStudio } from '../../../scripts/start-studio.mjs';
import { createDashboardServer } from '../src/server.js';

const root = path.resolve(import.meta.dirname, '../../..');
const read = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'));
const scratch = async () => {
  await mkdir(path.join(root, 'tmp'), { recursive: true });
  return mkdtemp(path.join(root, 'tmp/release-test-'));
};
async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

test('服务、锁文件和扩展版本一致，状态不推断客户端已安装', async t => {
  const version = (await read('package.json')).version;
  const lock = await read('package-lock.json');
  assert.deepEqual([appVersion, lock.version, lock.packages[''].version, (await read('extension/extension.json')).version], Array(4).fill(version));
  const server = createDashboardServer({ openClient: () => ({}) });
  const port = await listen(server, t);
  const status = await (await fetch('http://127.0.0.1:' + port + '/api/status')).json();
  assert.equal(status.version, version);
  assert.equal(status.extension.installedVersion, null);
  assert.equal(status.extension.expectedVersion, version);
  assert.match(status.extension.guidance, /手动/);
  assert.equal(typeof status.localModel.enabled, 'boolean');
});

test('扩展自检区分缺包、旧包、伪装版本、错误摘要与有效包', async () => {
  const dir = await scratch();
  const manifest = await read('extension/extension.json');
  await writeFile(path.join(dir,'extension.json'), JSON.stringify(manifest));
  assert.match((await extensionStatus(dir)).message, /缺少扩展包/);
  const dist = path.join(dir,'build/dist');
  await mkdir(dist, { recursive:true });
  await writeFile(path.join(dist, 'old.eext'), 'old');
  assert.match((await extensionStatus(dir)).message, /匹配当前版本/);
  const file = manifest.name + '_v' + appVersion + '.eext';
  const archive = path.join(dist,file);
  const emit = async version => {
    const zip = new JSZip().file('extension.json', JSON.stringify({ ...manifest,version }));
    const bytes = await zip.generateAsync({type:'nodebuffer'});
    await writeFile(archive,bytes);
    return { file,version,bytes:bytes.length,sha256:sha256(bytes) };
  };
  await emit('0.5.0');
  assert.match((await extensionStatus(dir)).message, /包内扩展/);
  const meta = await emit(appVersion);
  await writeFile(archive + '.json', JSON.stringify({...meta,sha256:'0'.repeat(64)}));
  assert.match((await extensionStatus(dir)).message, /SHA-256/);
  await writeFile(archive + '.json', JSON.stringify(meta));
  assert.equal((await extensionStatus(dir)).verified, true);
});

test('模型文件缺失、端口离线、错误响应均降级，仅接受预期模型', async () => {
  const dir = await scratch();
  const file = path.join(dir,'qwen.gguf');
  assert.match((await localModelStatus(file)).message, /缺少/);
  await writeFile(file,'fixture');
  assert.equal((await localModelStatus(file, async () => { throw Error('offline'); })).enabled,false);
  const models = id => async () => Response.json({ data:[{id}] });
  assert.equal((await localModelStatus(file,models('unknown'))).enabled,false);
  assert.equal((await localModelStatus(file,models('Qwen2.5-0.5B-Instruct-Q4_K_M'))).enabled,true);
  const large = 'Qwen2.5-1.5B-Instruct-Q4_K_M';
  assert.equal((await localModelStatus(file,models(large))).enabled,false);
  await writeFile(path.join(dir,'qwen-1.5b.gguf'),'fixture');
  assert.equal((await localModelStatus(file,models(large))).model,large);
});

test('工作台明确提示占用和无效端口，支持指定空闲端口', async t => {
  const taken = createServer();
  const port = await listen(taken,t);
  await assert.rejects(startStudio(['--port','65536']), /65535/);
  await assert.rejects(startStudio(['--port='+port]), /已占用/);
  await new Promise(resolve => taken.close(resolve));
  const server = await startStudio(['--port',String(port)]);
  t.after(() => server.close());
  assert.equal(server.address().port,port);
  assert.equal((await fetch('http://127.0.0.1:' + port + '/api/providers')).status,200);
});

test('静默模式下拒绝向用户窗口和无关后台会话发送定位、选区与高亮', async t => {
  let invokes = 0;
  const cli = {
    sessionList: async () => ({value:[{sessionId:'person',origin:'user'}, {sessionId:'another',origin:'cli',headless:true}]}),
    invoke: async () => { invokes++; },
  };
  const port = await listen(createDashboardServer({quietDelivery:true,openClient:()=>cli}), t);
  for (const url of ['eda-locate','highlight-canvas','eda-active-context']) {
    for (const sessionId of ['person','another',undefined]) {
      const res = await fetch('http://127.0.0.1:' + port + '/api/' + url, {method:'POST',body:JSON.stringify({sessionId})});
      assert.equal((await res.json()).ok,false);
    }
  }
  assert.equal(invokes,0);
});
