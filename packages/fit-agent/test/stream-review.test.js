import assert from 'node:assert/strict';
import test from 'node:test';
import {createLlmClient} from '../src/llm-client.js';
import {consultReviewers,prepareJointReview} from '../src/joint-review.js';

function mock(payload,check) {
  const bytes = new TextEncoder().encode(payload);
  return createLlmClient({provider:'relay',apiKey:'synthetic-stream-secret',fetchImpl:async(_,init)=>{
    check?.(JSON.parse(init.body));
    const body = new ReadableStream({start(controller){
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    }});
    return new Response(body,{headers:{'Content-Type':'text/event-stream; charset=utf-8'}});
  }});
}
const frame=(delta,finish_reason=null)=>'data: '+JSON.stringify({model:'mock-feed',choices:[{delta,finish_reason}]})+'\r\n\r\n';
const done='data: [DONE]\r\n\r\n';
const call=(name,args,index=0)=>({tool_calls:[{index,function:{name,arguments:args}}]});

test('SSE decodes byte-split Unicode and hides thought and partial tool fragments',async()=>{
  const chunks=[];
  const feed=': ping\r\n\r\n'+frame({reasoning_content:'private'})+frame({content:'电源'})+frame({content:'🔎'})+
    frame(call('review_','{"crys'))+frame(call('inspect_pcb_board','',1))+
    frame(call('pcb_layout','talMm":3}'),'tool_calls')+'data: {"choices":[],"usage":{"total_tokens":42}}\r\n\r\n'+done;
  const answer=await mock(feed,body=>assert.equal(body.stream,true)).chat({onDelta:s=>chunks.push(s),messages:[]});
  assert.deepEqual(chunks,['电源','🔎']);
  assert.equal(answer.raw.choices[0].message.reasoning_content,'private');
  assert.equal(answer.usage.total_tokens,42);
  assert.deepEqual(answer.toolCalls.map(t=>[t.name,t.arguments]),[['review_pcb_layout',{crystalMm:3}],['inspect_pcb_board',{}]]);
});
test('partial or ambiguous streams never yield executable tool calls',async()=>{
  for (const feed of [frame(call('gated_trim_edge','{}')),frame(call('x','{}'))+done,frame(call('x','{}'),'length')+done,
    frame(call('x','{}',4),'tool_calls')+done,frame(call('x','{'),'tool_calls')+done,
    frame(call('x','{}'),'stop')+done,'data: bad\n\n',done]) {
    await assert.rejects(mock(feed).chat({messages:[],onDelta(){}}),e=>/^INVALID_/.test(e.code));
  }
  await assert.rejects(mock('data: {"error":{"message":"synthetic-stream-secret"}}\n\n')
    .chat({messages:[],onDelta(){}}),e=>!e.message.includes('synthetic-stream-secret'));
});
test('SSE plain text, JSON compatibility and cancellation while reading',async()=>{
  const text=await mock(frame({content:'answer'},'stop')+done).chat({messages:[],onDelta(){}});
  assert.equal(text.content,'answer');
  const simple=createLlmClient({provider:'local-qwen',fetchImpl:async()=>Response.json({choices:[{message:{content:'JSON'}}]})});
  assert.equal((await simple.chat({messages:[],onDelta:()=>assert.fail()})).content,'JSON');
  const ctrl=new AbortController();
  await assert.rejects(mock(frame({content:'a'})+frame({content:'b'},'stop')).chat({
    messages:[],signal:ctrl.signal,onDelta:()=>ctrl.abort()}),{name:'AbortError'});
});
test('reviewers receive counts only, never an arbitrary model target or a tool',async()=>{
  const report={sourceSha256:'confidential',schematic:{total:4,net:'user-data'},
    power:{count:2,path:{status:'unknown'}},counts:{unknown:2,review:1}};
  const before=structuredClone(report);
  const decision=await consultReviewers(report,'both',{clientFor:provider=>({chat:async req=>{
    assert.doesNotMatch(JSON.stringify(req),/user-data|confidential/);
    assert.deepEqual(req.tools,[]);
    return {content:provider==='codex-cli'?'schematic':'power',model:'stub'};
  }})});
  assert.equal(decision.status,'differ');
  assert.deepEqual(report,before);
  for (const v of [{reviewers:'http://other/'},{netlist:'bad'},{power:{path:'a'}},{reviewers:'constructor'}])
    assert.throws(()=>prepareJointReview(v));
});
test('unsupported claims and unavailable reviewers are reported without changing checks',async()=>{
  const report={counts:{review:2,unknown:0}};
  const c=await consultReviewers(report,'both',{clientFor:provider=>({chat:async()=>{
    if(provider==='codex-cli') throw Error('not-for-ui');
    return {content:'power'};
  }})});
  assert.equal(c.status,'unavailable');
  assert.equal(c.votes[0].status,'unsupported');
  assert.doesNotMatch(JSON.stringify(c),/not-for-ui/);
  assert.equal((await consultReviewers({counts:{review:0,unknown:0}},'both',{clientFor:()=>assert.fail()})).status,'nothing');
});
