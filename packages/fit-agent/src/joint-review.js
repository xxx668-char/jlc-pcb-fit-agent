import {createHash} from 'node:crypto';
import {parseSchematic,compareSchematic} from '../../core-geometry/src/schematic-review.js';
import {powerProfile,reviewPower} from '../../core-geometry/src/power-review.js';
import {createLlmClient} from './llm-client.js';

export function prepareJointReview(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k=>!['netlist','power','reviewers','native'].includes(k)) ||
      !['off','local','codex','both'].includes(input.reviewers ?? 'off')) throw Error('请核对联合审板选项');
  if (Object.hasOwn(input,'native') && (input.native!==true || Object.hasOwn(input,'netlist')))
    throw Error('请只选一种原理图来源');
  const result = {reviewers:input.reviewers ?? 'off',native:input.native};
  if (Object.hasOwn(input,'netlist')) {
    if (typeof input.netlist !== 'string' || Buffer.byteLength(input.netlist)>1048576) throw Error('网表不得超过 1 MB');
    result.source = parseSchematic(input.netlist);
    result.sha256 = createHash('sha256').update(input.netlist).digest('hex');
  }
  if (Object.hasOwn(input,'power')) result.power = powerProfile(input.power);
  return result;
}

export function jointEvidence(scene,options) {
  if (!options) return {};
  const {source,sha256,power,linked} = options;
  return {...(source && {schematic:{...compareSchematic(scene,source),sha256,linked}}),
    ...(power && {power:reviewPower(scene,power)})};
}

// Only host-derived counts cross the reviewer boundary. Never serialize the
// report, user prompts, net names, project files, hashes or paths into this call.
export function reviewerFacts(report) {
  const {schematic:s,power:p,counts:c} = report;
  const facts = {schematic:s?.total ?? 0, power:p ? p.count+Number(p.path.status==='review') : 0,
    layout:c.review, missing:c.unknown+Number(s?.status==='unknown')+Number(p?.status==='unknown' ||
      p?.path.status==='unknown' || p?.unknown>0)};
  if (!Object.values(facts).every(n=>Number.isSafeInteger(n) && n>=0)) throw Error('审板统计无效');
  return facts;
}

export async function consultReviewers(report,mode,{signal,onProgress,cwd,clientFor}={}) {
  const roles = {local:['local-qwen'],codex:['codex-cli'],both:['local-qwen','codex-cli']}[mode];
  if (!Array.isArray(roles)) throw Error('请选择复核模型');
  const facts = reviewerFacts(report);
  const allowed = Object.keys(facts).filter(k=>facts[k]>0);
  if (!allowed.length) return {status:'nothing',votes:[]};
  const votes = [];
  for (const provider of roles) {
    signal?.throwIfAborted();
    const step = 100+votes.length;
    onProgress?.({step,tool:provider,status:'running'});
    const started = Date.now();
    let vote;
    try {
      const client = clientFor?.(provider) ?? createLlmClient({provider,cwd,apiKey:'',
        timeoutMs:provider==='codex-cli'?100000:20000});
      const result = await client.chat({messages:[
        {role:'system',content:'PCB_REVIEW_PRIORITY_V1'},
        {role:'user',content:JSON.stringify(facts)},
        {role:'system',content:'Choose the first area to inspect among nonzero counts only. schematic = schematic/board mismatches, power = DC drop or trace capacity, layout = placement/width, missing = incomplete evidence. Prefer connectivity before DC before layout. Return only one lowercase English key as the content. No tool calls.'},
      ],signal,tools:[]});
      const key = result.content.trim();
      const model = /^[\w.:-]{1,70}$/.test(result.model) ? result.model : client.model;
      vote = result.toolCalls?.length || !allowed.includes(key) ? {model,status:'unsupported'} :
        {model,status:'ok',key};
    } catch (error) {
      signal?.throwIfAborted();
      const code = ['TIMEOUT','AUTH_ERROR','NETWORK_ERROR','MODEL_NOT_FOUND','CLI_NOT_FOUND','RATE_LIMIT'].includes(error.code)
        ? error.code : 'UNAVAILABLE';
      vote = {status:'unavailable',code};
    }
    votes.push({provider,...vote,ms:Date.now()-started});
    onProgress?.({step,tool:provider,status:vote.status==='ok'?'pass':'warn',summary:vote.status==='ok'?'已核对匿名统计':'未得到可用意见'});
  }
  const valid=votes.filter(v=>v.status==='ok');
  const status=!valid.length?'unavailable':valid.length!==roles.length?'partial':
    valid.length===1?'single':valid[0].key===valid[1].key?'agree':'differ';
  return {status,votes};
}
