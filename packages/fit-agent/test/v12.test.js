import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { catalog, categories, loadCatalog, diagnoseDetailed, lookup, createFitToolRegistry, createLlmClient } from '../src/index.js';
import { createDashboardServer } from '../../ui-dashboard/src/server.js';

test('packs are schema checked, duplicate IDs and unsafe patterns are rejected',async()=>{
  const data = catalog();
  assert.ok(data.length >= 24);
  assert.equal(categories().length,5);
  assert.equal(categories().reduce((n,c)=>n+c.count,0),data.length);
  for (const rule of data) assert.ok(rule.rootCause && rule.severity && rule.advice && rule.check);
  await mkdir('tmp',{recursive:true});
  for (const bad of [data[0],{...data[1],category:'other'},{...data[1],pattern:'(a+)+$'},{...data[1],source:'../outside'},{}]) {
    const root = await mkdtemp('tmp/rules-');
    await mkdir(path.join(root,'packs'));
    await writeFile(path.join(root,'diagnostics.json'),JSON.stringify([data[0]]));
    await writeFile(path.join(root,'packs','bad.json'),JSON.stringify([bad]));
    assert.throws(()=>loadCatalog(root),/diagnostics/);
  }
});
test('knowledge endpoint serves merged and filtered metadata',async t=>{
  const server = createDashboardServer({repairs:{}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const url = 'http://127.0.0.1:'+server.address().port+'/api/knowledge';
  const result = await (await fetch(url)).json();
  assert.equal(result.ok,true);
  assert.deepEqual(result.items,catalog());
  assert.deepEqual(result.categories,categories());
  const filtered = await (await fetch(url+'?q=RATE_LIMIT')).json();
  assert.equal(filtered.items[0].category,'llm');
});
test('diagnosis distinguishes observed values, missing evidence, signatures and safety limits',()=>{
  const evidence = {status:'rolled_back',failedGates:['drc'],gates:{drc:{passed:false,beforeTotal:1,afterTotal:1,
    addedSignatures:['Connection Error']}},conflicts:[{id:'a',layerId:15,netName:'A',distance_mm:0},{id:'b'}],
    safetyLimits:{minCopperClearanceMm:0.38},dfm:{checks:[{id:'TRACK_WIDTH',status:'fail'},{id:'SILK',status:'pass'}]}};
  const d = diagnoseDetailed(evidence);
  assert.equal(d.conflicts[0].distanceMm,0);
  assert.equal(d.conflicts[1].distanceMm,null);
  assert.equal(d.safetyLimits.minCopperClearanceMm,0.38);
  assert.equal(d.safetyLimits.minEdgeClearanceMm,null);
  assert.deepEqual(d.drc.addedSignatures,['Connection Error']);
  for (const id of ['OPEN','DRC','COPPER','DFM_WIDTH']) assert.ok(d.causes.some(c=>c.id===id));
  assert.equal(d.findings.length,1);
  const missing = diagnoseDetailed({gates:{drc:{passed:false}}});
  assert.deepEqual(missing.causes.map(c=>c.id),['DRC']);
});
test('both new tools are read-only without STL and reject path or safety overrides',async()=>{
  const registry = createFitToolRegistry({task:'只读',newProjectDir:path.resolve('benchmarks/pro-datum/RevA')});
  const names = registry.listSchemas().map(s=>s.function.name);
  assert.ok(!names.some(n=>n.startsWith('gated_')));
  const diagnose = 'diagnose_pcb_issues', calculate = 'calculate_pcb_engineering';
  for (const tool of [diagnose,calculate]) {
    assert.ok(names.includes(tool));
    await assert.rejects(registry.execute(tool,{force:true}),/Unsupported/);
    await assert.rejects(registry.execute(tool,{newProjectDir:'bad'}),/Unsupported/);
  }
  const r = await registry.execute(diagnose,{smt:'standard'});
  assert.equal(r.dfm.profile.smt,'standard');
  assert.ok(r.diagnosis.causes.length);
  for (const args of [{kind:'trace',currentA:2},{kind:'via',holeMm:0.3},{kind:'transmission',riseTimeNs:1},{kind:'skin',frequencyHz:1e6}]) {
    assert.equal((await registry.execute(calculate,args)).status,'calculated');
  }
  await assert.rejects(registry.execute(calculate,{kind:'constructor'}));
  await assert.rejects(registry.execute(calculate,{kind:'via'}));
  assert.equal((await registry.execute('gated_repair_outline')).status,'rejected');
});
const key = 'private-secret';
const client = fetchImpl => createLlmClient({provider:'relay',apiKey:key,fetchImpl});
const failure = (status,message) => Response.json({error:{message:message+' '+key+' Bearer sk-different'}},{status});
test('HTTP and protocol errors map to knowledge without echoing secrets',async()=>{
  for (const [status,message,code] of [[401,'Invalid key','AUTH_ERROR'],[429,'rate limit','RATE_LIMIT'],
    [400,'Unknown model','MODEL_NOT_FOUND'],[400,'Tools not supported','TOOL_CALL_UNSUPPORTED'],[400,'Model has unsupported tools','TOOL_CALL_UNSUPPORTED'],[503,'busy','NETWORK_ERROR']]) {
    let count = 0;
    await assert.rejects(client(async()=>{count++;return failure(status,message)}).chat({messages:[],idempotent:false}),
      e=>e.code===code && !/private-secret|sk-different/.test(e.message) && lookup(e.code).some(r=>r.category==='llm'));
    assert.equal(count,1);
  }
  for (const args of ['bad','']) {
    const llm = client(async()=>Response.json({choices:[{message:{tool_calls:[{function:{name:key,arguments:args}}]}}]}));
    await assert.rejects(llm.chat({messages:[],tools:[{function:{name:key,parameters:{required:['kind']}}}]}),
      e=>e.code==='INVALID_TOOL_ARGUMENTS' && !e.message.includes(key));
  }
});
test('idempotent transient requests retry once, cancellation interrupts backoff and hung transports',async()=>{
  for (const status of [429,502,503,504]) {
    let calls = 0;
    const llm = client(async()=>{calls++;return new Response(null,{status,headers:{'retry-after':'0'}})});
    await assert.rejects(llm.listModels(),e=>e.status===status);
    assert.equal(calls,2);
  }
  let count = 0;
  const longWait = client(async()=>{count++;return new Response(null,{status:429,headers:{'retry-after':'10'}})});
  await assert.rejects(longWait.chat({messages:[],idempotent:true}),{code:'RATE_LIMIT'});
  assert.equal(count,1);
  for (const hung of [false,true]) {
    let calls = 0;
    const c = new AbortController();
    const llm = client(async()=>{calls++;return hung ? new Promise(()=>{}) : failure(503,'busy')});
    const p = llm.chat({messages:[],signal:c.signal,idempotent:true});
    setTimeout(()=>c.abort(new Error(key)),10);
    await assert.rejects(p,e=>e.name==='AbortError'&&!e.message.includes(key));
    assert.equal(calls,1);
  }
});
