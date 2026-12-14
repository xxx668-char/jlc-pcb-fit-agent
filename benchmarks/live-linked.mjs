// Explicitly supplied local project only. Emit counts, never names, paths or the netlist.
import {createHash} from 'node:crypto';
import {readdir,readFile,mkdtemp,rm} from 'node:fs/promises';
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {createDashboardServer} from '../packages/ui-dashboard/src/server.js';

async function digest(dir) {
  const files=[];
  async function walk(source) {
    for (const e of await readdir(source,{withFileTypes:true})) {
      assert.ok(!e.isSymbolicLink());
      const f=path.join(source,e.name);
      if (e.isDirectory()) await walk(f);
      else if (e.isFile()) files.push([path.relative(dir,f),createHash('sha256').update(await readFile(f)).digest('hex')]);
    }
  }
  await walk(dir);
  return files.sort(([a],[b])=>a.localeCompare(b));
}
test('saved schematic and PCB in an explicit single-board project, no model calls',{timeout:160000},async()=>{
  const newProjectDir=process.env.JLC_LINKED_SAMPLE;
  assert.ok(newProjectDir && path.isAbsolute(newProjectDir),'Set JLC_LINKED_SAMPLE to a local project directory');
  const workRoot=await mkdtemp(path.resolve('tmp','linked-live-'));
  const files=await digest(newProjectDir);
  const boards=files.filter(([f])=>f.endsWith('.epcb2'));
  assert.equal(boards.length,1);
  const expectedSha256=boards[0][1];
  const server=createDashboardServer({workRoot});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try {
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/run-agent',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({newProjectDir,expectedSha256,layoutProfile:{},engineering:{native:true}})});
    const result=await res.json();
    if (!result.ok) throw Error((result.error ?? 'no result').replace(/[a-z]:[\\/][^\n]+/gi,'[local]').slice(0,240));
    const s=result.layoutReview.schematic;
    assert.equal(result.modelInfo.provider,'mock');
    assert.ok(!result.repair && !result.repairId && result.sourceUnchanged);
    assert.equal(result.layoutReview.sourceSha256,expectedSha256);
    assert.ok(s.linked.pages && s.pins>0 && s.compared>0);
    console.log('Paired readback',JSON.stringify({pages:s.linked.pages,parts:s.parts,repeated:s.repeated,pins:s.pins,compared:s.compared,matched:s.matched,issues:s.total,breakdown:s.counts}));
  } finally {
    server.closeAllConnections();
    await new Promise(r=>server.close(r));
    await server.waitForIdle();
    await rm(workRoot,{recursive:true,force:true,maxRetries:4});
    const after=await digest(newProjectDir);
    assert.ok(JSON.stringify(files)===JSON.stringify(after),'input digest differs');
    console.log('All source files unchanged',files.length);
  }
});
