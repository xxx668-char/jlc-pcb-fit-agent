import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createProjectCopy } from '../packages/eda-bridge/src/index.js';
import { createLlmClient, createFitToolRegistry, loadDotEnv, runFitAgent } from '../packages/fit-agent/src/index.js';

loadDotEnv({ rootDir: path.resolve(import.meta.dirname, '..') });

const fixture = path.join(import.meta.dirname,'pro-datum');
const tmp = path.join(import.meta.dirname,'../tmp');
await mkdir(tmp,{recursive:true});
assert.equal(path.relative(tmp,await realpath(tmp)), '');
const root = await mkdtemp(path.join(tmp,'llm-compat-'));
const member = 'pcb/PCB1.epcb2';
const frame = (type,id,data) => JSON.stringify({type,id,ticket:99})+'||'+JSON.stringify(data)+'|\n';
const track = (x,width) => frame('POLY','edge-trace',{layerId:1,netName:'SIG_EDGE',width:width/.0254,
  path:[x/.0254,-20,'L',x/.0254,20]});
const key = 'loopback-test-credential';
const tool = (name,args='') => ({function:{name,arguments:args}});
const request = {messages:[{role:'user',content:'只读检查'}],idempotent:true};

async function loopback(t,provider,model,reply) {
  const calls = [];
  const server = createServer(async (req,res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({path:req.url,body:JSON.parse(body)});
    const {status=200,message,error} = reply(calls.length);
    res.writeHead(status,{'content-type':'application/json','retry-after':'0'});
    res.end(JSON.stringify(error ? {error:{message:error}} : {model,choices:[{message}]}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const client = createLlmClient({provider,model,apiKey:key,baseUrl:'http://127.0.0.1:'+server.address().port});
  return {client,calls};
}

for (const model of ['deepseek-chat','deepseek-reasoner']) {
  test('loopback only · '+model+' · inspect → DFM → engineering',async t=>{
    const turns = [tool('inspect_pcb_board'),tool('diagnose_pcb_issues','{}'),
      tool('calculate_pcb_engineering',{kind:'trace',currentA:1})];
    const {client,calls} = await loopback(t,'deepseek',model,n=>({message:n<=3
      ? {tool_calls:[turns[n-1]],reasoning_content:'opaque-'+n} : {content:[{text:'已'},{text:'核对'}]}}));
    const run = await runFitAgent({task:'只读检查',newProjectDir:path.join(fixture,'RevA'),llmClient:client});
    assert.equal(calls.length,4);
    const history = calls.at(-1).body.messages;
    const messages = history.filter(m=>m.role==='assistant');
    assert.deepEqual(messages.map(m=>m.reasoning_content),['opaque-1','opaque-2','opaque-3']);
    assert.equal(messages[0].tool_calls[0].function.arguments,'{}');
    assert.equal(messages[0].tool_calls[0].type,'function');
    const results = history.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
    assert.deepEqual(results.map(r=>r.status),['inspected','diagnosed','calculated']);
    assert.ok(results[1].dfm.checks.length && results[2].result.safeWidthMm > 0);
    assert.equal(run.assistantMessage,'已核对');
    assert.ok(run.sourceUnchanged && !run.repairResult);
    assert.doesNotMatch(JSON.stringify(run),/opaque-/);
  });
}

for (const status of [429,503]) test('loopback relay retries '+status+' once',async t=>{
  const {client,calls} = await loopback(t,'relay','fixture',n=>n===1 ? {status,error:'busy'} : {message:{content:'ok'}});
  assert.equal((await client.chat(request)).content,'ok');
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],calls[1]);
});
for (const status of [401,429]) test('loopback relay redacts '+status,async t=>{
  const {client,calls} = await loopback(t,'relay','fixture',()=>({status,error:'Denied '+key}));
  await assert.rejects(client.chat(request),e=>!e.message.includes(key) && e.code===(status===401?'AUTH_ERROR':'RATE_LIMIT'));
  assert.equal(calls.length,status===401?1:2);
});

test('loopback relay · real geometry block, fixture format, no native session, no replay',async t=>{
  const {copyDir,pcbPath} = await createProjectCopy(path.join(fixture,'RevB'),path.join(root,'input'),member);
  const source = (await readFile(pcbPath,'utf8')).trimEnd()+'\n'+track(5.35,0.2);
  await writeFile(pcbPath,source);
  const steps = ['analyze_enclosure_fit','gated_repair_outline','gated_repair_outline','build_eco_checklist'];
  const {client,calls} = await loopback(t,'relay','fixture',n=>({message:n<=steps.length
    ? {tool_calls:[tool(steps[n-1])]} : {content:'铜距不足，已停止。'}}));
  const run = await runFitAgent({task:'评估板边内缩，尝试受保护的修补',oldPath:path.join(fixture,'RevA'),
    newProjectDir:copyDir,stlPath:path.join(fixture,'housing.stl'),rulesPath:path.join(fixture,'fixed.json'),
    workDir:path.join(root,'attempt'),llmClient:client,edaClient:{formatValidate:async()=>({
      ok:true,valueOk:true,summary:{error:0,warning:0,info:0},problems:[]})}});
  assert.equal(run.finalStatus,'blocked_with_eco');
  const evidence = calls.at(-1).body.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
  assert.equal(evidence[2].status,'rejected');
  const detail = evidence[1].diagnosis;
  assert.equal(detail.conflicts[0].netName,'SIG_EDGE');
  assert.equal(detail.safetyLimits.minCopperClearanceMm,0.3);
  assert.ok(detail.causes.some(r=>r.id==='COPPER'));
  assert.equal(await readFile(run.repairResult.copyPcbPath,'utf8'),source);
  assert.ok(run.sourceUnchanged);
});

// Only this generated board, the selected schema and its tool result can enter a live request.
const sample = path.join(root,'synthetic.epcb2');
const bytes = frame('DOCHEAD','head',{docType:'PCB',uuid:'abcdef1234567890'})
  + frame('POLY','outline',{layerId:11,width:0,path:[-200,-100,'L',200,-100,200,100,-200,100,-200,-100]})
  + track(1,0.08);
await writeFile(sample,bytes,{flag:'wx'});
const registry = createFitToolRegistry({task:'只读',newProjectDir:sample,readOnly:true});
const probes = [
  ['inspect_pcb_board','读取合成板并报告唯一的信号网络名。',/SIG_EDGE/i],
  ['diagnose_pcb_issues','使用默认 1oz 经济型预检，指出最窄走线的实际线宽，单位 mm。',/0\.08(?:0*)\b/],
  ['calculate_pcb_engineering','用 trace 计算 1A、外层 1oz、温升 10°C 的 minimumWidthMm（不含裕量），保留两位小数。',/0\.30\b/],
];

for (const provider of ['deepseek','relay']) {
  const prefix = provider.toUpperCase();
  const apiKey = process.env[prefix+'_API_KEY']?.trim();
  const baseUrl = provider==='relay' ? process.env.RELAY_BASE_URL?.trim() : undefined;
  const model = process.env[prefix+'_MODEL']?.trim() || undefined;
  const skip = !apiKey ? '未配置 '+prefix+'_API_KEY' : provider==='relay' && !baseUrl ? '未配置 RELAY_BASE_URL' : false;
  test('LIVE · '+provider,{skip},async t=>{
    if (baseUrl) assert.equal(new URL(baseUrl).protocol,'https:','真实中转站密钥只通过 HTTPS 发送');
    const client = createLlmClient({provider,apiKey,baseUrl,model,timeoutMs:45000});
    for (const [name,prompt,expected] of probes) await t.test(name,async()=>{
      const started = performance.now();
      const log = {provider,scenario:name,requestedModel:client.model,turns:[],passed:false};
      const tools = registry.listSchemas().filter(s=>s.function.name===name);
      const messages = [{role:'user',content:'这是只读工具协议测试。请务必调用一次 '+name+'，收到工具结果后只回答所求值。'+prompt}];
      async function turn(withTools) {
        const reply = await client.chat({messages,tools:withTools?tools:undefined,idempotent:true});
        const resolved = reply.raw.model;
        const usage = reply.usage;
        log.turns.push({model:typeof resolved==='string' && !resolved.includes(apiKey) ? resolved : null,
          promptTokens:usage?.prompt_tokens ?? null,completionTokens:usage?.completion_tokens ?? null,totalTokens:usage?.total_tokens ?? null});
        return reply;
      }
      try {
        const first = await turn(true);
        const [call] = first.toolCalls;
        assert.ok(first.toolCalls.length===1 && call.name===name,'未按约定调用只读工具');
        const result = await registry.execute(name,call.arguments);
        assert.ok(['inspected','diagnosed','calculated'].includes(result.status));
        const reasoning = first.raw.choices[0].message.reasoning_content;
        messages.push({role:'assistant',content:first.content || null,...(reasoning==null?{}:{reasoning_content:reasoning}),
          tool_calls:[{type:'function',id:call.id,function:{name,arguments:call.argumentsJson}}]},
          {role:'tool',tool_call_id:call.id,content:JSON.stringify(result)});
        const last = await turn(false);
        assert.ok(!last.toolCalls.length && expected.test(last.content),'回答缺少预期工具结果');
        assert.equal(await readFile(sample,'utf8'),bytes);
        log.passed = true;
      } catch (error) {
        log.errorCode = error.code ?? 'PROBE_FAILED';
        log.status = error.status;
        throw error;
      } finally {
        log.durationMs = Math.round(performance.now()-started);
        console.log('LIVE',JSON.stringify(log));
        await writeFile(path.join(root,provider+'-'+name+'.json'),JSON.stringify(log,null,2),{flag:'wx'});
      }
    });
  });
}
console.log('Evidence:',path.relative(process.cwd(),root));
