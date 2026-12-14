import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoundedRevB } from '../../../benchmarks/pro-datum/rounded.mjs';
import { planDfmFixes } from '../../core-geometry/src/index.js';
import { executeGatedDfmRepair } from '../src/index.js';

const repo = fileURLToPath(new URL('../../../',import.meta.url));
async function fixture(t,pours=false) {
  const workDir = await mkdtemp(path.join(repo,'tmp','dfm-gates-'));
  t.after(() => rm(workDir,{recursive:true,force:true}));
  const candidateProjectDir = await createRoundedRevB(path.join(repo,'benchmarks/pro-datum/RevB'),path.join(workDir,'input'));
  const member = path.join(candidateProjectDir,'pcb/PCB1.epcb2');
  const row = (type,id,data) => JSON.stringify({type,id})+'||'+JSON.stringify(data)+'|\n';
  if (pours) await writeFile(member,(await readFile(member,'utf8')).trimEnd()+'\n'+
    row('POUR','p',{layerId:1,path:['R',-100,0,200,70],netName:'GND'})+
    row('POURED',JSON.stringify(['POURED','p']),{pourFill:[[1,2,3]]}));
  const text = await readFile(member,'utf8');
  const options = {netName:'VCC_SAFE',targetTrackWidthMm:.4};
  const selectedItems = planDfmFixes(text,options).items;
  assert.equal(selectedItems[0].safe,true);
  let serial=0;
  const closed = [];
  const client = {
    async formatValidate() {return {ok:true,valueOk:true,summary:{error:0,warning:0,info:0},problems:[]};},
    async openProject(file,opts) {
      assert.equal(opts.headless,true);
      assert.equal(opts.fallbackToVisible,false);
      assert.ok(file.startsWith(workDir+path.sep));
      return {sessionId:++serial,headless:true,pcbs:[{uuid:JSON.parse(text.split('||')[1].split('|')[0]).uuid}]};
    },
    async invoke(id) {return {passed:id===1,details:id===1 ? [] : [{name:'new issue'}]};},
    async closeSession(id) {closed.push(id);},
  };
  return {workDir,candidateProjectDir,selectedItems,options,client,closed,text};
}

test('DFM rollback restores exact bytes after newly added native DRC signature (simulated)', async t => {
  const input = await fixture(t);
  const r = await executeGatedDfmRepair(input);
  assert.equal(r.status,'rolled_back',r.reason);
  assert.equal(r.gates.drc.addedCount,1);
  assert.deepEqual(input.closed,[1,2]);
  assert.equal(r.beforeSha256,r.restoredSha256);
  assert.equal(await readFile(r.copyPcbPath,'utf8'),input.text);
});

test('repour failure closes both owned sessions and prevents any final write (simulated)',async t=>{
  const input = await fixture(t,true);
  const invoke = input.client.invoke;
  input.client.invoke = async (id,code) => {
    if (id===1) return invoke(id);
    assert.match(code,/rebuildAllCopperRegions/);
    throw Error('repour failed');
  };
  const r = await executeGatedDfmRepair(input);
  assert.equal(r.reason,'repour failed');
  assert.equal(r.restoredSha256,r.beforeSha256);
  assert.deepEqual(input.closed,[1,2]);
});

test('DFM refuses stale inputs and existing format errors on modified physical lines (simulated)',async t=>{
  const input = await fixture(t);
  const stale = await executeGatedDfmRepair({...input,expectedSha256:'0'.repeat(64)});
  assert.equal(stale.stale,true);
  assert.equal(stale.restoredSha256,stale.beforeSha256);
  const verify = await executeGatedDfmRepair({...input,runLiveDrc:false,verifyBeforeWrite(){throw Error('binding changed');}});
  assert.equal(verify.reason,'binding changed');
  assert.equal(verify.restoredSha256,verify.beforeSha256);
  input.client.formatValidate = async () => ({ok:true,valueOk:true,summary:{error:0,warning:1,info:0},
    problems:[{severity:'warning',fileLine:input.selectedItems[0].specs[0].lineNo,code:'old'}]});
  const r = await executeGatedDfmRepair({...input,runLiveDrc:false});
  assert.equal(r.gates.format.patchedProblems.length,1);
  assert.equal(r.restoredSha256,r.beforeSha256);
  assert.equal(r.committed,false);
  assert.deepEqual(input.closed,[]);
});
