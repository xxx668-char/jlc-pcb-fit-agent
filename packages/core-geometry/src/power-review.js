import { calcTraceAmpacity } from './jlc-dfm.js';
import { layoutProfile } from './layout-review.js';

const limits = {currentA:[.001,100],voltageV:[.05,1000],budgetPct:[.01,100],copperC:[-40,150],tempRiseC:[1,100]};
const defaults = {currentA:1,voltageV:3.3,budgetPct:3,copperC:40,tempRiseC:10,copper:'1oz',net:'3V3',from:'',to:''};
const round = n => +n.toFixed(6);
export function powerProfile(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k=>!Object.hasOwn(defaults,k))) throw Error('请核对电源分析参数');
  const p = {...defaults,...value};
  layoutProfile({powerNets:[p.net]});
  for (const [key,[lo,hi]] of Object.entries(limits)) {
    if (!Number.isFinite(p[key]) || p[key]<lo || p[key]>hi) throw Error('请核对电流、电压、压降和温度范围');
  }
  if (!['1oz','2oz'].includes(p.copper)) throw Error('请使用 1oz 或 2oz 铜厚');
  if ([p.from,p.to].some(s=>typeof s!=='string' || (s && !/^[^\s.]{1,80}\.[^\s]{1,80}$/.test(s))) ||
      !!p.from !== !!p.to || (p.from && p.from===p.to)) throw Error('请同时填写不同的源端与负载引脚，例如 U2.2 和 U1.6');
  return p;
}

// Estimate only a single, unambiguous, explicit centreline path. Never sum
// disconnected tracks, bridge layers by XY alone, or guess plane/via resistance.
function pathEstimate(scene,p,rows,unknown) {
  const skip = reason => ({reason,status:'unknown'});
  if (!p.from) return skip('未指定两端，只按各段单独承载全部电流估算。');
  if (unknown) return skip('有无法计量的图元，暂不合计。');
  if ([...(scene.vias ?? []),...(scene.regions ?? [])].some(t=>t.netName===p.net))
    return skip('存在同网过孔或铜区，需复核分流与回流。');
  const pads = [p.from,p.to].map(pin=>scene.pads.filter(pad=>pad.pinName===pin && pad.netName===p.net));
  if (pads.some(a=>a.length!==1)) return skip('源端或负载焊盘与当前网络不唯一匹配。');
  const key = (t,xy)=>[t.layerId,...xy].join(':');
  const [start,end] = pads.map(([pin])=>key(pin,pin.xy));
  const edges = new Map();
  for (const {track:t,r,length} of rows) {
    for (let i=1;i<t.points.length;i++) {
      const a = t.points[i-1], b = t.points[i], part = Math.hypot(a[0]-b[0],a[1]-b[1]);
      if (!part) continue;
      const left=key(t,a), right=key(t,b);
      for (const [v,w] of [[left,right],[right,left]]) {
        if (!edges.has(v)) edges.set(v,[]);
        edges.get(v).push({to:w,r:r*part/length,part});
      }
    }
  }
  const seen = new Set();
  let prev = null, v = start, r = 0, length = 0;
  while (v !== end) {
    const next = (edges.get(v) ?? []).filter(e=>e.to!==prev);
    if (!next.length) return skip('没有连续的同层中心线连接两端，需检查过孔、铜区或端点。');
    if (next.length!==1 || seen.has(v)) return skip('路径有分支或环路，请按各支路电流分别核算。');
    seen.add(v);
    prev=v;
    v=next[0].to;
    r+=next[0].r;
    length+=next[0].part;
  }
  if (!r || edges.get(end)?.length!==1 || seen.size+1!==edges.size)
    return skip('网络存在分支、独立走线或重合端点，暂不合计。');
  const drop = r*p.currentA, budget = p.voltageV*p.budgetPct*10;
  return {status:drop>budget?'review':'within',lengthMm:round(length),resistanceMilliOhm:round(r),
    dropMv:round(drop),lossMw:round(drop*p.currentA),dropPct:round(drop/(p.voltageV*10))};
}

export function reviewPower(scene, input) {
  const p = powerProfile(input);
  const budgetMv = p.voltageV*p.budgetPct*10;
  const rho = (1+.00393*(p.copperC-20))/58; // mΩ·mm, annealed copper
  const rows = [];
  let unknown = 0, count = 0, target = 0;
  for (const t of scene.tracks) {
    if (t.netName!==p.net) continue;
    const length = t.points?.reduce((s,b,i,a)=>i ? s+Math.hypot(a[i-1][0]-b[0],a[i-1][1]-b[1]) : 0,0);
    if (!Number.isFinite(length) || !length || !Number.isFinite(t.widthMm) || t.widthMm<=0 ||
        !['LINE','POLY'].includes(t.type)) { unknown++; continue; }
    const amp = calcTraceAmpacity({widthMm:t.widthMm,currentA:p.currentA,copper:p.copper,tempRiseC:p.tempRiseC,
      layer:[1,2].includes(t.layerId) ? 'external' : 'internal'});
    const r = rho*length/(amp.thicknessMm*t.widthMm), drop = r*p.currentA;
    const narrow = t.widthMm+1e-7 < amp.safeWidthMm;
    if (narrow || drop>budgetMv) count++;
    target = Math.max(target,amp.safeWidthMm,t.widthMm*drop/budgetMv);
    rows.push({track:t,r,length,drop,narrow,amp});
  }
  const path = pathEstimate(scene,p,rows,unknown);
  if (path.status==='review') {
    const thickness = rows[0].amp.thicknessMm;
    target = Math.max(target,rho*path.lengthMm*p.currentA/(budgetMv*thickness));
  }
  rows.sort((a,b)=>Number(b.narrow || b.drop>budgetMv)-Number(a.narrow || a.drop>budgetMv) || b.drop-a.drop);
  const items = rows.slice(0,40).map(({track:t,r,length,drop,narrow,amp})=>{
    const xy = t.points[0].map((x,i)=>round((x+t.points[1][i])/2));
    return {id:t.id,layerId:t.layerId,widthMm:round(t.widthMm),lengthMm:round(length),
      resistanceMilliOhm:round(r),dropMv:round(drop),lossMw:round(drop*p.currentA),
      safeWidthMm:round(amp.safeWidthMm),safeCurrentA:round(amp.ampacityA/amp.safetyFactor),
      narrow,overBudget:drop>budgetMv,anchors:[{id:t.id,kind:'track',layerId:t.layerId,label:p.net,xy}]};
  });
  const limitMm = Math.ceil(target*100)/100;
  return {profile:p,budgetMv:round(budgetMv),path,items,unknown,total:rows.length,count,omitted:rows.length-items.length,
    status:count || path.status==='review' ? 'review' : !rows.length || unknown || path.status==='unknown' ? 'unknown' : 'within',
    net:p.net,limitMm,editable:!!rows.length && !unknown && (count>0 || path.status==='review') && limitMm>=.01 && limitMm<=5,
    note:'按输入负载做直流估算，载流筛查采用 IPC-2221 经验式和 1.5 倍裕量。只计显式走线，未求解回流、瞬态、分流、铜区或过孔。建议线宽只供预检。'};
}
