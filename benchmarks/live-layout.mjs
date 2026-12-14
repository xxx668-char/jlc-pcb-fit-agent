import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,realpath} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createRoundedRevB} from './pro-datum/rounded.mjs';
import {createDashboardServer} from '../packages/ui-dashboard/src/server.js';
import {createEdaCliClient} from '../packages/eda-bridge/src/index.js';
import {verifyArchive} from '../packages/ui-dashboard/test/verify-archive.js';

test('native power review → single-net copy → DRC → hidden reopen → ZIP → reinspection', {timeout:240000}, async t => {
  const tmp = path.resolve('tmp');
  assert.equal(await realpath(tmp),tmp);
  const root = await mkdtemp(path.join(tmp,'native-layout-'));
  const client = createEdaCliClient({tempDir:root,isolatedProjectRoot:root});
  const server = createDashboardServer({workRoot:root,openClient:()=>client});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await server.waitForIdle();
    await client.closeOwnedSessions();
    await rm(root,{recursive:true,force:true,maxRetries:4});
  });
  const base = 'http://127.0.0.1:'+server.address().port+'/api/';
  async function post(route,body) {
    const res = await fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const data = await res.json();
    assert.equal(res.status,200,data.error);
    return data;
  }
  const newProjectDir = await createRoundedRevB(path.resolve('benchmarks/pro-datum/RevB'),path.join(root,'fixture'));
  const newPcbMember = 'pcb/PCB1.epcb2';
  const file = path.join(newProjectDir,newPcbMember);
  const bytes = await readFile(file);
  const expectedSha256 = createHash('sha256').update(bytes).digest('hex');
  const source = {newProjectDir,newPcbMember,expectedSha256};
  const netName = 'VCC_SAFE';
  async function check(input) {
    const {layoutReview} = await post('run-agent',{...input,layoutProfile:{powerNets:[netName]},
      engineering:{power:{net:netName,currentA:.81}}});
    assert.equal(layoutReview.sourceSha256,input.expectedSha256);
    const row = layoutReview.findings.find(f => f.category==='power' && f.net===netName);
    assert.equal(layoutReview.power.limitMm,row.limitMm);
    return {...row,pi:layoutReview.power};
  }
  const before = await check(source);
  assert.equal(before.status,'review');
  assert.equal(before.pi.editable,true);
  const {batchProposal:plan} = await post('run-agent',{...source,reviewPower:{netName,targetTrackWidthMm:before.pi.limitMm}});
  assert.deepEqual(plan.selectedItemIds,['track:VCC_SAFE']);
  const {proposalId,revision,selectedItemIds,sourceSha256} = plan;
  const {repair,repairId,patchReview} = await post('studio/proposal/commit',{proposalId,revision,selectedItemIds,sourceSha256});
  assert.equal(repair.committed,true,repair.reason ?? JSON.stringify(repair.gates));
  for (const key of ['precheck','format','geometry','drc']) {
    assert.equal(repair.gates[key].passed,true);
    assert.ok(!repair.gates[key].simulated && !repair.gates[key].skipped);
  }
  assert.equal(repair.gates.drc.addedCount,0);
  assert.equal(repair.beforeSha256,expectedSha256);
  assert.notEqual(repair.afterSha256,expectedSha256);
  assert.equal(patchReview.items.length,1);
  const route = 'repairs/'+repairId+'/';
  const opened = await post(route+'open-in-eda',{});
  assert.equal(opened.closed,true);
  assert.equal(opened.sessionId,undefined);
  const zip = await fetch(base+route+'download.zip');
  assert.equal(zip.status,200);
  const archive = await verifyArchive(Buffer.from(await zip.arrayBuffer()),repair);
  const after = await check({newProjectDir:repair.copyDir,newPcbMember,expectedSha256:repair.afterSha256});
  assert.equal(after.measuredMm,before.limitMm);
  assert.equal(after.status,'within');
  assert.equal(after.pi.count,0);
  assert.ok(after.pi.items[0].dropMv < before.pi.items[0].dropMv);
  assert.deepEqual(await readFile(file),bytes);
  const {beforeTotal,afterTotal,addedCount} = repair.gates.drc;
  console.log(JSON.stringify({beforeMm:before.measuredMm,afterMm:after.measuredMm,beforeMv:before.pi.items[0].dropMv,afterMv:after.pi.items[0].dropMv,beforeTotal,afterTotal,addedCount,
    originalUnchanged:true,closed:opened.closed,archive}));
});
