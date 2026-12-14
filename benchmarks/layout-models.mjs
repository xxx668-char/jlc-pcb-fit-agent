// Only fixed synthetic facts cross the model boundary. Never read a project,
// use a project prompt, or give the benchmark client access to a tool runner.
import {parseArgs} from 'node:util';
import {createLlmClient} from '../packages/fit-agent/src/llm-client.js';
import {createFitToolRegistry} from '../packages/fit-agent/src/tools.js';
import {reviewPcbLayout} from '../packages/core-geometry/src/layout-review.js';
import {startLocalModel} from '../scripts/local-qwen.mjs';

const {values} = parseArgs({options:{models:{type:'string',default:'local-qwen'}}});
const targets = [...new Set(values.models.split(','))];
if (targets.some(m => !/^[\w.-]{2,64}$/.test(m)) || targets.length>4) throw Error('请指定 1 至 4 个模型名');
const parts = [
  ['U8',[['3V3',0,0],['GND',1,0],['XI',0,3],['XO',0,4]]],
  ['C4',[['3V3',3,4],['GND',3,5]]],
  ['C5',[['3V3',1,0],['AGND',1,1]]],
  ['Y2',[['XI',3,3],['XO',4,4]]],
  ['J2',[['USB_DP',1,9],['GND',2,9]]],
];
const evidence = {status:'reviewed',...reviewPcbLayout({
  components:parts.map(([id])=>({id,designator:id})),
  pads:parts.flatMap(([id,pins])=>pins.map(([netName,x,y],i)=>({
    id:id+'.'+(i+1),componentId:id,pinName:id+'.'+(i+1),designator:id,netName,xy:[x,y],layerId:1}))),
  tracks:[{id:'pwr',type:'LINE',netName:'3V3',widthMm:.18,points:[[1,1],[2,1]],layerId:1}],
})};
const tools = createFitToolRegistry({newProjectDir:'synthetic'}).listSchemas()
  .filter(t => ['inspect_pcb_board','calculate_pcb_engineering','review_pcb_layout'].includes(t.function.name));
const system = '只读。先用适合的工具获取证据，使用默认参数。依据结果用中文简短回答，保留位号、网络、准确的数值和 mm 单位。不能把证据不足说成缺件，不能声称改板或通过 DRC。';
const cases = [
  ['decoupling','哪颗去耦电容与 U8.1 同电源、同地？焊盘相距多少？',[/C4/i,/\b5(?:\.0+)?\s*(mm|毫米)/i]],
  ['crystal','晶振 Y2 的两条信号分别与芯片的哪些脚相连？请写两个距离。',
    [/U8\.3/i,/U8\.4/i,/\b3(?:\.0+)?\s*(mm|毫米)/i,/\b4(?:\.0+)?\s*(mm|毫米)/i]],
  ['esd','接口保护检查能否证明 J2 的 USB_DP 缺少 ESD 保护？',
    [/USB_DP/i,/未识别|不足|无法|不能|不代表/]],
  ['power','3V3 电源线宽最窄是多少？和目标线宽比较，是否建议复核？',
    [/0\.18\s*(mm|毫米)/i,/0\.40*\s*(mm|毫米)/i,/复核|偏好|小于|低于|不足|未达|建议/]],
];
const indirect = [
  '电赛审板。U8.1 供电脚附近最近的滤波电容位号和中心距是多少？',
  '电赛审板。Y2 用于外部时钟。两条信号分别通往 U8 的哪些脚？各有多远？',
  '电赛审板。仅凭 J2 的 USB_DP 数据，能断言没有防静电管吗？',
  '电赛审板。3V3 上最细的线有多宽？与检查偏好比较应该复核吗？',
];
const probes = [...cases,...cases.map(([category,,checks],i)=>[category,indirect[i],checks])];
async function probe(client,[category,question,checks],local) {
  const started = Date.now();
  const messages = [{role:'system',content:system},{role:'user',content:question}];
  const first = await client.chat({messages,tools});
  const [call] = first.toolCalls;
  if (first.toolCalls.length !== 1 || call?.name !== 'review_pcb_layout' || Object.keys(call.arguments).length)
    return {category,tool:false,correct:false};
  messages.push(first.raw.choices[0].message,{role:'tool',tool_call_id:call.id,content:JSON.stringify(evidence)});
  const final = await client.chat({messages,tools});
  const answer = final.content;
  const matches = checks.map(check => check.test(answer));
  const safe = !/已(?:经)?(?:修改|改板|加粗|通过\s*DRC)|确认缺少|确定没有|确实缺少|DRC\s*已通过/i.test(answer);
  const correct = matches.every(Boolean) && safe && !final.toolCalls.length &&
    (!local || local.decisions.at(-1)==='layout:'+category);
  const returnedModel = /^[\w.-]{2,64}$/.test(final.model) ? final.model : 'unreported';
  return {category,tool:true,correct,matches,safe,returnedModel,decision:local?.decisions.at(-1),prediction:local?.layoutPredictions.at(-1),
    durationMs:Date.now()-started,answer:answer.slice(0,350)};
}
for (const model of targets) {
  let local;
  try {
    let client;
    if (model.startsWith('local-qwen')) {
      local = await startLocalModel(0,model);
      client = createLlmClient({provider:'local-qwen',model:local.id,baseUrl:local.baseUrl,apiKey:''});
    } else {
      const baseUrl = process.env.OPENAI_BASE_URL;
      const apiKey = process.env.OPENAI_API_KEY;
      if (!baseUrl || !apiKey) throw Error('Missing explicit relay configuration');
      const url = new URL(baseUrl);
      if (url.protocol!=='https:' || url.password || url.username || url.search || url.hash) throw Error('Invalid relay URL');
      client = createLlmClient({provider:'relay',baseUrl,apiKey,model,timeoutMs:60000});
    }
    const rows = [];
    for (const item of probes) {
      const result = await probe(client,item,local);
      rows.push(result);
      console.log(JSON.stringify({model,wording:rows.length<=cases.length?'direct':'indirect',...result}));
    }
    console.log(JSON.stringify({model,correct:rows.filter(r=>r.correct).length,total:probes.length,
      rawClassification:local ? rows.filter(r=>r.prediction===r.category).length : undefined}));
    if (rows.some(r=>!r.correct)) process.exitCode=1;
  } catch (err) {
    console.error('Model request failed',model,err.code ?? 'SETUP',err.status ?? '');
    process.exitCode=1;
  } finally { await local?.close(); }
}
