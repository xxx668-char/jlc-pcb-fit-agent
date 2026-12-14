import Coordinate from 'jsts/org/locationtech/jts/geom/Coordinate.js';
import GeometryFactory from 'jsts/org/locationtech/jts/geom/GeometryFactory.js';
import DistanceOp from 'jsts/org/locationtech/jts/operation/distance/DistanceOp.js';
import RelateOp from 'jsts/org/locationtech/jts/operation/relate/RelateOp.js';
import { readPatchDocument } from './epcb2.js';
import { extractPcbScene } from './pcb-scene.js';
import { boardOutline, jstsPoint, mil } from './pcb-obstacles.js';
import { bounds, polygon, round } from './geometry.js';

function positive(value, name) {
  if (!Number.isFinite(value) || value <= 0) throw RangeError(name + ' 必须为有限正数');
  return value;
}
function choice(value, allowed) {
  if (!allowed.includes(value)) throw RangeError('可选值为 ' + allowed.join(' / '));
  return value;
}
const copperMm = copper => choice(copper, ['1oz', '2oz']) === '1oz' ? 0.035 : 0.07;
const factor = (layer, rise) => (choice(layer, ['external', 'internal']) === 'external' ? 0.048 : 0.024)
  * positive(rise, '温升') ** 0.44;

// IPC-2221 empirical fit. Apply the 1.5 safety factor to current BEFORE inverting the curve.
export function calcTraceAmpacity({ widthMm, currentA, copper = '1oz', layer = 'external', tempRiseC = 10 }) {
  const scale = factor(layer, tempRiseC);
  const thicknessMm = copperMm(copper);
  const ampacityA = widthMm === undefined ? null : scale * (positive(widthMm, '线宽') * thicknessMm / mil ** 2) ** 0.725;
  const target = positive(currentA === undefined ? ampacityA : currentA, '目标电流或线宽');
  const minimum = amps => positive((amps / scale) ** (1 / 0.725) * mil ** 2 / thicknessMm, '计算线宽');
  return { layer, copper, tempRiseC, thicknessMm, ampacityA, currentA: target, safetyFactor: 1.5,
    minimumWidthMm: minimum(target), safeWidthMm: minimum(1.5 * target) };
}

// Finished hole and wall plating form a copper annulus. Approximation, not a thermal simulation.
export function calcViaAmpacity({ holeMm, platingUm = 20, tempRiseC = 10 }) {
  const wall = positive(platingUm, '孔铜厚度') / 1000;
  const areaMm2 = Math.PI * wall * (positive(holeMm, '成品孔径') + wall);
  const ampacityA = positive(factor('internal', tempRiseC) * (areaMm2 / mil ** 2) ** 0.725, '过孔载流');
  return { holeMm, platingUm, tempRiseC, areaMm2, ampacityA, safeCurrentA: ampacityA / 1.5 };
}

export function calcTransmissionLineLimit({ riseTimeNs, er = 4.4, type = 'microstrip' }) {
  positive(riseTimeNs, '上升时间');
  if (positive(er, '相对介电常数') < 1) throw RangeError('相对介电常数不能小于 1');
  const effectiveEr = choice(type, ['microstrip', 'stripline']) === 'microstrip' ? (er + 1) / 2 : er;
  const velocityMmPerNs = 299.792458 / Math.sqrt(effectiveEr);
  return { type, er, riseTimeNs, effectiveEr, velocityMmPerNs,
    criticalLengthMm: positive(velocityMmPerNs * riseTimeNs / 6, '临界长度'),
    kneeBandwidthMHz: positive(500 / riseTimeNs, '膝点带宽') };
}

export function calcSkinDepth({ frequencyHz }) {
  const depth = Math.sqrt(1.724e-8 / (Math.PI * positive(frequencyHz, '频率') * 4e-7 * Math.PI));
  return { frequencyHz, skinDepthUm: positive(depth * 1e6, '铜趋肤深度') };
}

export function boardAttributes(board) {
  const attrs = new Map();
  for (const { type, id, data: d } of board.entries) {
    if (type === 'COMPONENT' && d.attrs) {
      attrs.set(id, new Map(Object.entries(d.attrs)));
    }
  }
  for (const { type, data: d } of board.entries) {
    if (type !== 'ATTR') continue;
    if (!attrs.has(d.parentId)) attrs.set(d.parentId, new Map());
    attrs.get(d.parentId).set(d.key, d.value);
  }
  return attrs;
}
export const supplierCode = attrs => ['Supplier Part', 'Supplier Part Number', 'LCSC Part', '立创商城编号', 'LCSC Part Number']
  .map(key => attrs?.get(key)).find(x => /^C\d+$/.test(x ?? '')) ?? null;

const factory = new GeometryFactory();
const below = (value, limit) => value < limit - 1e-7;
export function padShape(p) {
  const w = p.widthMm / 2, h = p.heightMm / 2;
  if (p.shape === 'ELLIPSE' && w === h) return { core: jstsPoint(p.xy), radius: w };
  // Conservative oriented rectangle for oblong/custom pads.
  const a = p.angleDeg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  const corners = [[-w,-h],[w,-h],[w,h],[-w,h]].map(([x,y]) =>
    [p.xy[0] + c*x - s*y, p.xy[1] + s*x + c*y]);
  return { core: polygon(corners), radius: 0 };
}

function feature(p, shape) {
  const { core, radius } = shape;
  const [x,y,X,Y] = bounds(core);
  return { ...shape, p, lo: x-radius, hi: X+radius, bottom: y-radius, top: Y+radius };
}
const identity = ({ id, layerId, netName }) => ({ id, layerId, netName });
function nearby(features, limit, sameNet, record) {
  const active = [];
  for (const a of features.slice().sort((a,b) => a.lo - b.lo)) {
    for (let i = active.length-1; i >= 0; i--) {
      const b = active[i];
      if (b.hi + limit < a.lo) { active.splice(i,1); continue; }
      if (b.top + limit < a.bottom || a.top + limit < b.bottom) continue;
      const x = a.p, y = b.p;
      if (x.layerId !== y.layerId && ![x.layerId,y.layerId].includes(12)) continue;
      if (!x.netName || !y.netName || (x.netName === y.netName) !== sameNet) continue;
      const distance = Math.max(0, DistanceOp.distance(a.core,b.core) - a.radius - b.radius);
      if (below(distance,limit)) record(distance, x, y);
    }
    active.push(a);
  }
}

function layerInfo(entries) {
  const layers = new Set(), used = new Set();
  for (const { type, id, data } of entries) {
    if (['ACTIVE_LAYER','LAYER_PHYS'].includes(type) || data.use === false) continue;
    let n = data.layerId;
    if (type === 'LAYER' && n == null) {
      try { n = Number(JSON.parse(id)[1]); } catch { continue; }
    }
    if (n === 1 || n === 2 || (n >= 15 && n <= 46)) (type === 'LAYER' ? layers : used).add(n);
  }
  return { count: layers.size || null, used: [...used] };
}

// Normal FR4, no special processes. Project margins and service tiers are documented separately.
export function checkJlcDfm(text, { profile = {} } = {}) {
  const { board } = readPatchDocument(text);
  const scene = extractPcbScene(text, { full: true, manufacturing: true });
  if (!scene) throw Error('无法读取 PCB 场景');
  return reviewDfmScene(board, scene, boardAttributes(board), profile);
}

export function reviewDfmScene(board, scene, attrs, profile = {}) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile) ||
      Object.keys(profile).some(k => !['copper','smt'].includes(k))) throw TypeError('请核对制造档位');
  const { copper = '1oz', smt = 'economic' } = profile;
  copperMm(copper);
  const economic = choice(smt, ['economic','standard']) === 'economic';
  const checks = [];
  const check = (id, title, status, details = {}) => checks.push({ id, title, status, ...details });
  const layers = layerInfo(board.entries);
  const n = layers.count;
  const trackLimit = copper === '2oz' ? (n >= 4 ? 0.15 : 0.16) : (n >= 4 ? 0.09 : 0.10);
  check('LAYERS', '铜层数', !n ? 'warn' : n > 32 || (n > 1 && n % 2) ? 'fail' : 'pass', layers);
  let outline;
  try { outline = boardOutline(board.entries, 0.02); } catch { /* absent or unclosed */ }
  check('OUTLINE', '闭合板框', outline ? 'pass' : 'fail');
  if (outline) {
    const [x,y,X,Y] = outline.bounds;
    const limits = n === 1 ? [606,510] : n === 4 ? [663,593] : n >= 6 ? [656,586] : [670,600];
    for (const [i, size] of [X-x,Y-y].entries()) {
      const axis = i ? 'Y' : 'X';
      check('SIZE_'+axis, '板框 '+axis, below(limits[i], size) ? 'fail' : 'pass',
        { valueMm: round(size), maximumMm: limits[i] });
    }
  }
  const missing = new Set();
  const parsed = new Set([...scene.tracks,...scene.regions,...scene.pads,...scene.vias,...scene.components].map(p=>p.id));
  for (const {type,id,data} of board.entries) {
    const layer = data.layerId;
    if ((layer === 1 || layer === 2 || layer === 12 || (layer >= 15 && layer <= 46))
      && !['LAYER','LAYER_PHYS','ACTIVE_LAYER','ATTR','PAD_NET','NET'].includes(type)
      && !parsed.has(String(id))) missing.add(id);
  }
  // One row per rule with the worst observed feature, not one verdict per primitive.
  function minimum(id, title, limit, recommended = limit) {
    let worst, count = 0, violations = 0;
    return {
      add(value, p, other) {
        if (!Number.isFinite(value)) { missing.add(p.id); return; }
        count++;
        if (below(value, recommended)) violations++;
        if (!worst || value < worst.value) worst = { value, p, other };
      },
      done() {
        if (!worst) return;
        const { value, p, other } = worst;
        check(id, title, limit !== null && below(value,limit) ? 'fail' : below(value,recommended) ? 'warn' : 'pass',
          { valueMm: round(value), minimumMm: limit, recommendedMm: recommended, count, violations,
            layerId: p.layerId, netName: p.netName, primitiveId: p.id, ...(other ? { other: identity(other) } : {}) });
      },
    };
  }
  const viaHole = minimum('VIA_DRILL','过孔钻孔',n === 1 ? 0.30 : 0.15,n === 1 ? 0.30 : 0.20);
  const outer = minimum('VIA_OUTER','过孔外径',n === 1 ? 0.50 : 0.25);
  const delta = minimum('VIA_RING','过孔外径与孔径差',0.10,0.15);
  const drill = minimum('PAD_DRILL','插件钻孔',n === 1 ? 0.30 : 0.15,0.50);
  const npth = minimum('NPTH','非金属化孔',0.50);
  const slot = minimum('PAD_SLOT','金属化槽宽',n >= 4 ? 0.35 : 0.50);
  const nonPlatedSlot = minimum('NPTH_SLOT','非金属化槽宽',1.0);
  const ring = minimum('PTH_RING','插件焊环（项目下限）',0.13);
  const processRing = minimum('PTH_PROCESS','插件焊环（常规工艺）',copper === '2oz' ? 0.254 : n >= 4 ? 0.15 : 0.18);
  const width = minimum('TRACK_WIDTH','线宽',trackLimit,Math.max(trackLimit,0.15));
  const silk = minimum('SILK','丝印线宽',null,0.15);
  const edge = minimum('EDGE','铜箔与焊盘到板边估算',0.20,0.30);
  const tracks = [], pads = [], copperShapes = [];
  for (const v of scene.vias) {
    viaHole.add(v.holeMm,v);
    outer.add(v.outerMm,v);
    if (v.outerMm != null && v.holeMm != null) delta.add(v.outerMm-v.holeMm,v);
    if (v.outerMm > 0) copperShapes.push(feature(v,{ core:jstsPoint(v.xy), radius:v.outerMm/2 }));
  }
  for (const p of scene.pads) {
    if (p.holeMm === null) missing.add(p.id);
    if (p.holeMm > 0) {
      const d = Math.min(p.holeWidthMm,p.holeHeightMm);
      const slotted = Math.abs(p.holeWidthMm - p.holeHeightMm) > 1e-7;
      if (slotted) (p.plated ? slot : nonPlatedSlot).add(d,p);
      if (!p.plated) {
        npth.add(d,p);
        if (p.netName) check('NPTH_NET','非金属化孔带网络','fail',{ primitiveId:p.id, netName:p.netName });
        continue;
      }
      drill.add(d,p);
      if (p.widthMm > 0 && p.heightMm > 0) {
        // Slot axes rotate relative to the pad, independently of board/component rotation.
        const angle = (p.holeRotationDeg ?? 0) * Math.PI / 180;
        let w=p.holeWidthMm, h=p.holeHeightMm;
        if (slotted && Number.isFinite(angle)) {
          const dx=Math.abs(Math.cos(angle)), dy=Math.abs(Math.sin(angle));
          [w,h]=[w*dx+h*dy,h*dx+w*dy];
        } else if (slotted) {
          missing.add(p.id);
          w=h=Math.max(w,h);
        }
        const margin = Math.min((p.widthMm-w)/2-Math.abs(p.offsetX),
          (p.heightMm-h)/2-Math.abs(p.offsetY));
        ring.add(margin,p);
        processRing.add(margin,p);
      }
    }
    if (!(p.widthMm > 0 && p.heightMm > 0)) { missing.add(p.id); continue; }
    pads.push(feature(p,padShape(p)));
  }
  for (const t of scene.tracks) {
    width.add(t.widthMm,t);
    if (!t.netName) missing.add(t.id);
    if (t.widthMm > 0) tracks.push(feature(t,{ radius:t.widthMm/2,
      core:factory.createLineString(t.points.map(xy => new Coordinate(...xy))) }));
  }
  for (const r of scene.regions) for (const points of r.rings) {
    try { copperShapes.push(feature(r,{core:polygon(points), radius:Math.max(0,r.widthMm/2)})); } catch { missing.add(r.id); }
  }
  for (const s of scene.silkscreen) if ([3,4].includes(s.layerId)) silk.add(s.widthMm,s);
  if (outline) {
    const border = outline.shape.getBoundary();
    for (const { core, radius, p } of [...copperShapes,...tracks,...pads]) {
      const gap = RelateOp.covers(outline.shape,core) ? DistanceOp.distance(border,core)-radius : 0;
      edge.add(Math.max(0,gap),p);
    }
  }
  for (const rule of [viaHole,outer,delta,drill,npth,slot,nonPlatedSlot,ring,processRing,width,silk,edge]) rule.done();
  const pairs = (features,same,limit,id,title) => {
    if (features.length < 2) return;
    const rule = minimum(id,title,same ? null : limit,limit);
    const before = checks.length;
    nearby(features,limit,same,rule.add);
    rule.done();
    if (before === checks.length) check(id,title,'pass',{ violations:0, recommendedMm:limit });
  };
  pairs(tracks,false,trackLimit,'TRACK_GAP','同层异网线距估算');
  pairs(pads,true,0.20,'PAD_GAP','同网焊盘连锡或立碑风险');

  const componentPads = new Map(), sides = new Set(), noCode = [], small = [], fine = [];
  for (const p of scene.pads) {
    if (!p.componentId) continue;
    if (!componentPads.has(p.componentId)) componentPads.set(p.componentId,[]);
    componentPads.get(p.componentId).push(p);
  }
  for (const c of scene.components) {
    const a = attrs.get(c.id), ref = c.designator || c.id;
    if (!c.lcscPart && !supplierCode(a)) noCode.push(ref);
    const fp = [c.footprint, a?.get('Package'), a?.get('封装'), c.modelName].filter(Boolean).join(' ');
    const pins = componentPads.get(c.id) ?? [];
    const smd = pins.filter(p => p.holeMm === 0 && [1,2].includes(p.layerId));
    const size = /^[RC]\d/i.test(ref) && fp.match(/(?:^|\D)(01005|0201|0402|0603|0805|1206)(?!\d)/)?.[1];
    const bga = /BGA/i.test(fp);
    const ic = bga || /QF[NP]|SOP|DFN|LGA/i.test(fp) || /^U\d/i.test(ref);
    if (!pins.length) {
      if (size || ic || /SMD|SMT/i.test(fp)) sides.add(c.layerId);
      else if (!/THROUGH|TH[T_]|DIP|PTH/i.test(fp)) missing.add(c.id);
    }
    for (const pad of smd) sides.add(pad.layerId);
    if (size && (size === '01005' || (economic && size === '0201'))) small.push({ ref, size });
    if (!ic || (pins.length && !smd.length)) continue;
    const pitchLabel = fp.match(/(?:^|[-_\s])P(?:ITCH)?\s*(0\.\d+|\.\d+)/i);
    let pitch = pitchLabel ? Number(pitchLabel[1]) : Infinity;
    // Only near neighbours affect fine-pitch alerts.
    const sorted = smd.sort((a,b) => a.xy[0]-b.xy[0]);
    for (let i=0; i<sorted.length; i++) {
      for (let j=i+1; j<sorted.length && sorted[j].xy[0]-sorted[i].xy[0] <= Math.min(0.8,pitch); j++) {
        const [x,y] = sorted[i].xy;
        pitch = Math.min(pitch, Math.hypot(sorted[j].xy[0]-x,sorted[j].xy[1]-y));
      }
    }
    const minimumMm = bga ? (economic ? 0.5 : 0.3) : (economic ? 0.4 : 0.35);
    if (bga || pitch <= 0.5 || (!pins.length && /QFN|DFN|QFP/i.test(fp))) {
      fine.push({ref, bga, pitchMm:Number.isFinite(pitch) ? round(pitch) : null, minimumMm});
    }
  }
  check('SMT_SIDES','贴片面数',economic && sides.size > 1 ? 'fail' : 'pass',{ sides:[...sides].sort(), count:sides.size });
  check('SMT_SIZE','阻容封装档位',small.length ? 'fail' : 'pass',{ minimumPackage:economic ? '0402' : '0201', count:small.length, examples:small.slice(0,10) });
  if (fine.length) check('PITCH','细间距 IC / BGA',fine.some(p => p.pitchMm !== null && below(p.pitchMm,p.minimumMm)) ? 'fail' : 'warn',
    {count:fine.length, examples:fine.slice(0,10)});
  check('BOM','缺商城编号',noCode.length ? 'warn' : 'pass',{count:noCode.length,refs:noCode.slice(0,20)});
  if (missing.size) check('INCOMPLETE','缺尺寸、网络或无法解析的图元','warn',{count:missing.size, examples:[...missing].slice(0,10)});
  if (sides.size && outline) {
    const [x,y,X,Y] = outline.bounds;
    const maxShortMm = economic ? 470 : 460;
    const maxLongMm = 500;
    check('SMT_BOARD','贴片单板尺寸', Math.min(X-x,Y-y) > maxShortMm || Math.max(X-x,Y-y) > maxLongMm ? 'fail' : 'pass',
      { maxShortMm, maxLongMm, xMm:round(X-x), yMm:round(Y-y) });
  }
  const count = status => checks.filter(c => c.status === status).length;
  const passedCount = count('pass'), warnCount = count('warn'), failCount = count('fail');
  const summary = '制造预检 · '+copper+' / '+(economic?'经济型':'标准型')+' · 通过 '+passedCount+' · 提醒 '+warnCount+' · 未通过 '+failCount;
  return { profile:{copper,smt}, summary, checks, passedCount, warnCount, failCount };
}
