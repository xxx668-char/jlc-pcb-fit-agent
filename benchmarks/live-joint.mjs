import assert from 'node:assert/strict';
import {readFile,mkdtemp} from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {startLocalModel} from '../scripts/local-qwen.mjs';
import {createLlmClient} from '../packages/fit-agent/src/llm-client.js';
import {prepareJointReview,jointEvidence,consultReviewers} from '../packages/fit-agent/src/joint-review.js';
import {extractPcbScene} from '../packages/core-geometry/src/pcb-scene.js';
import {reviewPcbLayout} from '../packages/core-geometry/src/index.js';

test('Codex account requests a read-only review and answers from synthetic evidence', {timeout:270000},async()=>{
  const cwd=await mkdtemp(path.resolve('tmp','joint-tool-'));
  const client=createLlmClient({provider:'codex-cli',cwd,timeoutMs:120000});
  const messages=[{role:'system',content:'必须使用给定的只读审板工具。收到工具结果之前不要给出结论。工具只能由宿主执行。'},
    {role:'user',content:'只读检查这块练习板上哪个引脚网络不同，先用 review_pcb_layout。收到结果后用中文回答，包含引脚名和两个网络名。'}];
  const tools=[{type:'function',function:{name:'review_pcb_layout',description:'读取原理图网络与 PCB 的差异',
    parameters:{type:'object',properties:{},additionalProperties:false}}}];
  const first=await client.chat({messages,tools});
  assert.equal(first.toolCalls.length,1);
  const call=first.toolCalls[0];
  assert.equal(call.name,'review_pcb_layout');
  assert.deepEqual(call.arguments,{});
  messages.push({role:'assistant',content:'',tool_calls:[{id:call.id,type:'function',function:{name:call.name,arguments:'{}'}}]},
    {role:'tool',tool_call_id:call.id,content:JSON.stringify({status:'reviewed',schematic:{findings:[
      {label:'U7.11',expected:'CLK_IN',observed:'CLK_OUT',code:'netMismatch'}]}})});
  const reply=await client.chat({messages,tools});
  assert.equal(reply.toolCalls.length,0);
  for(const word of ['U7.11','CLK_IN','CLK_OUT']) assert.ok(reply.content.includes(word));
  assert.doesNotMatch(reply.content,/已修复|已放行|已通过/);
  console.log('Synthetic tool readback',client.model,call.name,reply.content.slice(0,140));
});

test('Two independent reviewers rank only verified synthetic PCB counts', {timeout:165000},async ()=>{
  const scene=extractPcbScene(await readFile('benchmarks/complex-mcu/pcb/PCB1.epcb2','utf8'),{full:true,manufacturing:true});
  const config=prepareJointReview({power:{currentA:1},netlist:'(\nXT_IN\nU1-7\nY1-3\n)\n(\nXT_OUT\nU1-11\nY1-1\n)'});
  const report={...reviewPcbLayout(scene),...jointEvidence(scene,config)};
  assert.equal(report.schematic.counts.merged,2);
  assert.equal(report.power.items[0].overBudget,true);
  const local=await startLocalModel(0,'local-qwen-1.5b');
  const cwd=await mkdtemp(path.resolve('tmp','joint-cli-'));
  try {
    const decision=await consultReviewers(report,'both',{cwd,clientFor:provider=>createLlmClient({provider,cwd,
      ...(provider==='local-qwen'?{baseUrl:local.baseUrl,apiKey:'',model:local.id}:{timeoutMs:115000})})});
    console.log('Anonymous review',JSON.stringify(decision));
    assert.equal(decision.votes.length,2);
    for (const v of decision.votes) assert.equal(v.status,'ok');
    assert.equal(decision.votes[1].key,'schematic');
  } finally {await local.close();}
});
