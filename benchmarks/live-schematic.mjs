import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {createEdaCliClient} from '../packages/eda-bridge/src/index.js';
import {createProjectCopy} from '../packages/eda-bridge/src/transaction.js';
import {readLinkedSchematic} from '../packages/eda-bridge/src/schematic-export.js';
import {parseSchematic,compareSchematic} from '../packages/core-geometry/src/schematic-review.js';
import {extractPcbScene} from '../packages/core-geometry/src/pcb-scene.js';

test('native netlist formats, controlled mismatch and no silent substitute when schematic is absent', {timeout:240000},async t=>{
  const root=await mkdtemp(path.resolve('tmp','format-roundtrip-'));
  const client=createEdaCliClient({tempDir:root,isolatedProjectRoot:root});
  const newProjectDir=path.resolve('benchmarks/complex-mcu');
  const read=()=>readFile(path.join(newProjectDir,'pcb/PCB1.epcb2'));
  const bytes=await read();
  const expectedSha256=createHash('sha256').update(bytes).digest('hex');
  const scene=extractPcbScene(bytes.toString(),{full:true,manufacturing:true});
  t.after(async()=>{
    await client.closeOwnedSessions();
    assert.deepEqual(await read(),bytes);
    await rm(root,{recursive:true,force:true,maxRetries:4});
  });
  await assert.rejects(readLinkedSchematic({newProjectDir,expectedSha256},root,client),/唯一原理图/);
  const copy=await createProjectCopy(newProjectDir,path.join(root,'export'));
  const o=await client.openProject(copy.manifestPath,{headless:true,fallbackToVisible:false,mountTimeoutMs:30000});
  assert.equal(o.headless,true);
  assert.ok(!o.origin || o.origin==='cli');
  const res=await client.invoke(o.sessionId,`
    const tab=await eda.dmt_EditorControl.openDocument(__CLI__.args.uuid);
    if (!tab || await eda.dmt_EditorControl.waitForDocumentReady(tab,15000)!==true ||
        (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==__CLI__.args.uuid) throw Error('not ready');
    const files={};
    for(const fmt of ['Protel2','JLCEDA']) {
      const file=await eda.pcb_ManufactureData.getNetlistFile('sample',fmt);
      files[fmt]=await file.text();
    }
    return files;`,{args:{uuid:o.pcbs[0].uuid},timeoutMs:50000});
  await client.closeSession(o.sessionId);
  for(const [format,expected] of [['Protel2',34],['JLCEDA',87]]) {
    const result=compareSchematic(scene,parseSchematic(res[format]));
    console.log('Board netlist round trip',format,result.matched,result.total);
    assert.equal(result.matched,expected);
    assert.equal(result.total,0);
  }
  const swap=res.Protel2.replace('Y1-1 ','Y1-X ').replace('Y1-3 ','Y1-1 ').replace('Y1-X ','Y1-3 ');
  const diff=compareSchematic(scene,parseSchematic(swap));
  assert.equal(diff.total,2);
  assert.deepEqual(diff.findings.map(f=>f.label).sort(),['Y1.1','Y1.3']);
});
