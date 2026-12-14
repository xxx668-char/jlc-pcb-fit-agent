import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {createDashboardServer} from '../src/server.js';
import {createRoundedRevB} from '../../../benchmarks/pro-datum/rounded.mjs';
import {createFitToolRegistry} from '../../fit-agent/src/tools.js';
import {runFitAgent} from '../../fit-agent/src/agent.js';
import {buildBatchProposal} from '../src/proposals.js';

const sample = path.resolve('benchmarks/complex-mcu');
const newPcbMember = 'pcb/PCB1.epcb2';
const board = {newProjectDir:sample,newPcbMember};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const source = await readFile(path.join(sample,newPcbMember));
const sha = hash(source);

async function dashboard(t) {
  const workRoot = await mkdtemp(path.resolve('tmp/layout-api-'));
  const server = createDashboardServer({workRoot,openClient:()=>assert.fail('只读审板不应打开工程')});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await server.waitForIdle();
    await rm(workRoot,{recursive:true,force:true,maxRetries:3});
    assert.equal(hash(await readFile(path.join(sample,newPcbMember))),sha);
  });
  async function post(input,code=200,route='run-agent') {
    const res = await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});
    const result = await res.json();
    assert.equal(res.status,code,result.error);
    return result;
  }
  return {post,workRoot};
}

test('local review ignores external model settings and edit instructions, and does not save a repair',async t=>{
  const {post,workRoot} = await dashboard(t);
  const result = await post({...board,layoutProfile:{crystalMm:4.5},task:'缩边并加粗其他走线',
    provider:'relay',baseUrl:'http://127.0.0.1:1',allowSketch:true,runLiveDrc:true});
  assert.equal(result.modelInfo.provider,'mock');
  assert.equal(result.layoutReview.sourceSha256,sha);
  assert.equal(result.layoutReview.counts.review,4);
  assert.equal(result.finalStatus,'unknown');
  assert.equal(result.sourceUnchanged,true);
  assert.equal(result.batchProposal,null);
  assert.ok(!result.repair && !result.repairId);
  assert.ok(!JSON.stringify(result.layoutReview).includes('newProjectDir'));
  assert.ok(result.trace.some(step => step.tool==='review_pcb_layout' && step.status==='reviewed'));
  assert.ok(!(await readdir(workRoot)).includes('output'));
  const chat = await post({...board,provider:'mock',task:'请只读电赛审板，检查去耦与晶振'});
  assert.equal(chat.layoutReview.total,8);
});

test('tool is read-only without STL, passes measured evidence to the assistant and never accepts unsafe controls',async()=>{
  const tools = createFitToolRegistry(board);
  assert.ok(tools.listSchemas().some(s => s.function.name === 'review_pcb_layout'));
  await assert.rejects(tools.execute('review_pcb_layout',{force:true}),/Unsupported/);
  const run = await runFitAgent({...board,task:'请核对去耦电容',readOnly:true,
    llmClient:{provider:'mock',model:'scripted',async chat({messages}){
      const tool = messages.findLast(m => m.role === 'tool');
      if (!tool) return {toolCalls:[{id:'one',name:'review_pcb_layout',arguments:{}}]};
      const data = JSON.parse(tool.content);
      assert.equal(data.counts.unknown,3);
      assert.ok(data.findings.some(r=> r.measuredMm===11.09065));
      return {toolCalls:[],content:'请核对 U1.6 与 C2.1 的供电回路。'};
    }}});
  assert.equal(run.assistantMessage,'请核对 U1.6 与 C2.1 的供电回路。');
  assert.equal(run.layoutReview.sourceSha256,sha);
  assert.equal(run.finalStatus,'unknown');
});

test('ambiguous or stale review and invalid control inputs cannot produce a proposal',async t=>{
  const {post} = await dashboard(t);
  const reviewPower = {netName:'3V3',targetTrackWidthMm:.4};
  for (const input of [{layoutProfile:{esdMm:0}},{layoutProfile:{unknown:1}},{layoutProfile:null},
    {layoutProfile:{},reviewPower},{reviewPower},{reviewPower:{...reviewPower,includeDfm:true},expectedSha256:sha},
    {reviewPower:{...reviewPower,netName:'GND'},expectedSha256:sha},{layoutProfile:{},gesture:{edge:'left'}}]) {
    const r = await post({...board,...input},400);
    assert.ok(!r.ok && !r.batchProposal);
  }
  await post({...board,reviewPower,expectedSha256:'0'.repeat(64)},409);
  assert.throws(()=>buildBatchProposal({powerIntent:reviewPower,
    pcbScene:{tracks:[{netName:'3V3'},{netName:'3v3'}]}}),/歧义/);
});

test('tight inner copper blocks widening, including fabricated approvals',async t=>{
  const {post} = await dashboard(t);
  const {batchProposal:plan} = await post({...board,expectedSha256:sha,reviewPower:{netName:'3V3',targetTrackWidthMm:.4}});
  assert.deepEqual(plan.items.map(i=>[i.id,i.safe,i.skippedCount]),[['track:3V3',false,1]]);
  assert.ok(plan.requireLiveDrc);
  const {proposalId,revision} = plan;
  await post({proposalId,revision,selectedItemIds:['track:3V3']},400,'studio/proposal/commit');
});

test('a power preview isolates one net, pins its input and never adds mechanical repairs or bypasses DRC',async t=>{
  const {post,workRoot} = await dashboard(t);
  const base = path.resolve('benchmarks/pro-datum');
  const newProjectDir = await createRoundedRevB(path.join(base,'RevB'),path.join(workRoot,'fixture'));
  const project = {newProjectDir,newPcbMember,oldPath:path.join(base,'RevA'),
    rulesPath:path.join(base,'fixed.json'),stlPath:path.join(base,'housing.stl')};
  const file = path.join(newProjectDir,newPcbMember);
  const bytes = await readFile(file);
  const {layoutReview} = await post({...project,layoutProfile:{powerNets:['VCC_SAFE']}});
  assert.equal(layoutReview.sourceSha256,hash(bytes));
  const {batchProposal:plan} = await post({...project,expectedSha256:layoutReview.sourceSha256,
    task:'生成全部方案',reviewPower:{netName:'VCC_SAFE',targetTrackWidthMm:.4}});
  assert.deepEqual(plan.items.map(i => i.id),['track:VCC_SAFE']);
  const input = {proposalId:plan.proposalId,revision:plan.revision,selectedItemIds:plan.selectedItemIds};
  await post({...input,runLiveDrc:false},400,'studio/proposal/commit');
  await post({...input,targetSlotMm:2},400,'studio/proposal/update');
  const {batchProposal:next} = await post({...input,targetTrackWidthMm:.35},200,'studio/proposal/update');
  assert.equal(next.items[0].afterWidthMm,.35);
  assert.equal(next.requireLiveDrc,true);
  assert.deepEqual(await readFile(file),bytes);
  await writeFile(file,Buffer.concat([bytes,Buffer.from('\n')]));
  await post({...input,revision:next.revision},409,'studio/proposal/commit');
});

test('joint review is opt-in, local, version bound, with no supplied netlist in traces',async t=>{
  const {post} = await dashboard(t);
  const netlist='[\nU1\nSO8\nhidden-not-for-model\n]\n(\n3V3\nU1-6\n)\n(\nXT_OUT\nU1-7\n)';
  const engineering={netlist,power:{net:'3V3',currentA:1}};
  const data=await post({...board,layoutProfile:{},engineering,provider:'relay',baseUrl:'http://127.0.0.1:1'});
  assert.equal(data.layoutReview.schematic.sha256,hash(netlist));
  assert.equal(data.layoutReview.schematic.matched,1);
  assert.equal(data.layoutReview.power.limitMm,1.37);
  assert.equal(data.layoutReview.power.items[0].dropMv,120.756834);
  assert.ok(!data.repairId && !data.layoutReview.consultation);
  assert.equal(data.sourceUnchanged,true);
  assert.doesNotMatch(JSON.stringify(data),/hidden-not-for-model/);
  await post({...board,engineering},400);
  await post({...board,layoutProfile:{},engineering,expectedSha256:'0'.repeat(64)},409);
  for (const extra of [{native:true},{reviewers:'untrusted'},{force:true},{power:{currentA:0}},{netlist:'x'.repeat(1048577)}])
    await post({...board,layoutProfile:{},engineering:{...engineering,...extra}},400);
});

test('native schematic mock binds one isolated session, closes it on error and catches later source changes',async t=>{
  const {readLinkedSchematic}=await import('../../eda-bridge/src/schematic-export.js');
  const {cp}=await import('node:fs/promises');
  const root=await mkdtemp(path.resolve('tmp','linked-'));
  t.after(async()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const newProjectDir=path.join(root,'original');
  await cp(sample,newProjectDir,{recursive:true});
  await writeFile(path.join(newProjectDir,'A.esch2'),'one');
  let closed=0;
  const client={
    async openProject(file,opts) {
      assert.ok(file.startsWith(root) && !file.startsWith(newProjectDir));
      assert.deepEqual([opts.headless,opts.fallbackToVisible],[true,false]);
      return {headless:true,sessionId:7,origin:'cli',project:{uuid:'test'},pcbs:[{}]};
    },
    async invoke(id,script,config) {
      assert.equal(id,7);
      assert.equal(config.args.projectUuid,'test');
      assert.match(script,/sch_ManufactureData\.getNetlistFile/);
      return {netlist:'(\n3V3\nU1-6\n)',pages:2};
    },
    async closeSession(id){assert.equal(id,7);closed++},
  };
  const read=(dir,c)=>readLinkedSchematic({newProjectDir,newPcbMember,expectedSha256:sha},path.join(root,dir),c);
  const loaded=await read('ok',client);
  assert.equal(loaded.pages,2);
  assert.equal(loaded.pcbSha256,sha);
  await loaded.verify();
  await assert.rejects(read('empty',{...client,invoke:async()=>({reason:'ambiguous'})}),/唯一原理图/);
  assert.equal(closed,2);
  await writeFile(path.join(newProjectDir,'A.esch2'),'changed');
  await assert.rejects(loaded.verify(),/源图纸已变化/);
});
