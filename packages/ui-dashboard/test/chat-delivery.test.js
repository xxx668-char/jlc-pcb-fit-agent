import test from 'node:test';
import assert from 'node:assert/strict';
import { postJson, localHelpCard, setupComposer } from '../public/assistant-ui.js';

const read = () => postJson('/api/run-agent',{task:'只读看板',provider:'mock',readOnly:true},undefined,()=>{});
const ndjson = body => new Response(body,{headers:{'Content-Type':'application/x-ndjson'}});

test('chat handles a split final line and stops reading as soon as the result arrives',async t=>{
  const bytes = new TextEncoder().encode('{"result":{"ok":true,"assistantMessage":"你好"}}\n');
  let cancelled=false;
  t.mock.method(globalThis,'fetch',async()=>ndjson(new ReadableStream({
    start(controller){
      controller.enqueue(bytes.subarray(0,bytes.length-7));
      controller.enqueue(bytes.subarray(bytes.length-7));
      // Deliberately keep the transport open after a terminal record.
    },
    cancel(){cancelled=true;}
  })));
  assert.equal((await read()).assistantMessage,'你好');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(cancelled,true);
  globalThis.fetch.mock.mockImplementation(async()=>ndjson(bytes.subarray(0,bytes.length-1)));
  assert.equal((await read()).assistantMessage,'你好');
  globalThis.fetch.mock.mockImplementation(async()=>ndjson('{"progress":{"phase":"delta","text":"未完成"}}'));
  await assert.rejects(read(),/未收到最终检查结果/);
});

test('an idle read times out while the stop control still cancels immediately',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  t.mock.method(globalThis,'fetch',(_url,{signal})=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }));
  const hung=read();
  t.mock.timers.tick(120000);
  await assert.rejects(hung,/两分钟没有收到回复/);
  const manual=new AbortController();
  const stopped=postJson('/api/run-agent',{readOnly:true},manual.signal,()=>{});
  manual.abort();
  await assert.rejects(stopped,{name:'AbortError'});
});

test('new drafts survive command shortcuts and errors, including a deliberate empty edit',async()=>{
  const button=()=>({classList:{add(){},remove(){}}});
  const input={id:'compose',value:'原草稿',addEventListener(){},setAttribute(){},removeAttribute(){}};
  let failure;
  const run=setupComposer({input,send:button(),stop:button(),toast(){},submit:()=>new Promise((_,reject)=>{failure=reject;})});
  const action=run(undefined,'确认内缩');
  assert.equal(input.value,'原草稿');
  failure(Error('cancel'));
  await action;
  for(const draft of ['下一句','']){
    const pending=run();
    assert.equal(input.value,'');
    input.value=draft;
    input.oninput();
    failure(Error('offline'));
    await pending;
    assert.equal(input.value,draft);
  }
  for (const task of ['你能做什么？请查一下电源','帮我改板','你能做什么来缩短走线','你好，介绍这块板'])
    assert.equal(localHelpCard(task),null);
});
