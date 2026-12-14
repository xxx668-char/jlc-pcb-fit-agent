// Optional packaged Electron smoke. Only an isolated delivery opened by this
// private backend can be selected. Never operate on the user's active canvas.
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createEdaCliClient } from '../packages/eda-bridge/src/index.js';

const uuid = '9f4b2c71e8034a5db16f2a904c3e812a';
const windowId = 'jlc-pcb-fit-agent-workbench';

export async function verifyInstalledPanel(backend, version) {
  assert.ok([4173, 4174].includes(backend.port), '需要空闲的本机插件端口');
  const post = async (route, body) => {
    const response = await fetch(backend.origin + '/api/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(65000), redirect: 'error',
    });
    const result = await response.json();
    assert.equal(result.ok, true, result.error || route);
    return result;
  };
  const sample = await post('run-scenario', {scenarioId:'pro-datum-repair'});
  assert.ok(sample.repairId && sample.repair.committed);
  const {sessionId, pcbUuid} = await post('repairs/' + sample.repairId + '/open-in-eda', {});
  assert.ok(sessionId && pcbUuid);
  const cli = createEdaCliClient({tempDir:backend.workRoot});
  async function invoke(code) {
    const {value} = await cli.sessionList();
    const session = (value.sessions ?? value).find(item => item.sessionId === sessionId);
    assert.ok(session?.headless === true && session.origin === 'cli' && session.status === 'alive');
    const file = session.projectPath ?? session.path;
    const rel = path.relative(path.join(backend.workRoot,'repairs'), file);
    assert.ok(!path.isAbsolute(rel) && !rel.startsWith('..') && rel.endsWith('.eprj3'));
    const {stdout} = await promisify(execFile)(cli.detectExecutable(),
      ['invoke','--session',String(sessionId),'--ext-uuid',uuid,'--fn','run','--code',code,
       '--args',JSON.stringify({version,uuid,windowId}), '--timeout','15000'],
      {windowsHide:true,encoding:'utf8',timeout:20000});
    const reply = JSON.parse(stdout);
    assert.ok(reply.ok,reply.error?.message);
    return reply.value;
  }

  await post('eda-locate',{sessionId,primitiveIds:['e2']});
  const trace = [], origins = new Set();
  const observe = (req,res) => {
    if (req.method === 'OPTIONS') return;
    // Let the desktop enforce its own Origin policy. Correlate a successful
    // request before any direct test POST with the private bus and exact hash.
    origins.add(req.headers.origin ?? 'absent');
    res.once('finish', () => trace.push(req.method + ' ' + req.url.split('?')[0] + ' ' + res.statusCode));
  };
  backend.server.on('request',observe);
  let opened = false;
  try {
    const panel = await invoke(`
      const {uuid,version,windowId}=__CLI__.args;
      const manifest=JSON.parse(await (await eda.sys_FileSystem.getExtensionFile('/extension.json')).text());
      if (manifest.uuid!==uuid || manifest.version!==version) throw Error('插件版本不匹配');
      const html=await eda.sys_FileSystem.getExtensionFile('/iframe/index.html');
      const label=(await html.text()).match(/<button id="btnModelSettings"[^>]*>([^<]*)</)?.[1];
      const opened=await eda.sys_IFrame.openIFrame('/iframe/index.html',390,720,windowId,{
        title:'AI 改板助手',maximizeButton:true,minimizeButton:true,minimizeStyle:'collapsed',grayscaleMask:false
      });
      return {version:manifest.version,opened,bytes:html.size,label};`);
    opened = panel.opened === true;
    assert.ok(opened && panel.bytes > 0);
    assert.equal(panel.label,'模型设置');
    const bound = 'POST /api/studio/bind 200';
    let health;
    for (let i=0; i<12; i++) {
      await delay(900);
      health = await invoke(`
        const bus=eda.sys_MessageBus;
        return new Promise(resolve=>{
          const sub=bus.subscribe('fit.panel.status',info=>{sub.cancel();resolve(info)});
          bus.publish('fit.panel.query',{});
          setTimeout(()=>{sub.cancel();resolve({ready:false})},1300);
        });`);
      if (health?.ready) break;
    }
    backend.server.removeListener('request',observe);
    assert.equal(health?.port, String(backend.port), JSON.stringify({trace,health}));
    assert.ok(trace.includes(bound),'未收到已安装面板的绑定请求 '+JSON.stringify({trace,health}));
    assert.ok(health?.bound && health.connected && health.version===version && health.selected===1,JSON.stringify(health));
    const native = await invoke(`
      const document=await eda.dmt_SelectControl.getCurrentDocumentInfo();
      const project=await eda.dmt_Project.getCurrentProjectInfo();
      return {projectUuid:project.uuid,pcbUuid:document.uuid,
        selectedIds:await eda.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId()};`);
    assert.equal(native.pcbUuid, pcbUuid);
    assert.deepEqual(native.selectedIds,['e2']);
    const {binding} = await post('studio/bind',{sessionId,...native});
    assert.equal(health.boardSha,binding.expectedSha256);
    assert.match(health.boardSha,/^[a-f0-9]{64}$/);
    const answer = await post('run-agent',{binding,readOnly:true,provider:'mock',task:'只读解释选中图元、网络与尺寸。'});
    assert.equal(answer.focusTarget.primitiveId,'e2');
    assert.equal(answer.selection[0].holeMm,1);
    assert.equal(answer.repairId,null);
    assert.equal(answer.ledger.inputs.candidateSha256,binding.expectedSha256);
    assert.equal((await post('studio/bind',{...native,sessionId})).binding.expectedSha256,binding.expectedSha256);
    return {panel,trace,origins:[...origins],health,headless:true,selected:'e2',holeMm:1,hashMatched:true};
  } finally {
    backend.server.removeListener('request',observe);
    if (opened) assert.equal(await invoke('return eda.sys_IFrame.closeIFrame(__CLI__.args.windowId)'),true);
  }
}
