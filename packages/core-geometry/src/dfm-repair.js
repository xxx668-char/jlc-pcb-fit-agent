import DistanceOp from 'jsts/org/locationtech/jts/operation/distance/DistanceOp.js';
import RelateOp from 'jsts/org/locationtech/jts/operation/relate/RelateOp.js';
import { readPatchDocument, updateRecord } from './epcb2.js';
import { boardAttributes, checkJlcDfm, padShape } from './jlc-dfm.js';
import { extractPcbScene } from './pcb-scene.js';
import { coverBuffer, jstsPoint, mil } from './pcb-obstacles.js';
import { scanPcbObstacles } from './patcher.js';
import { outlineSamplingError } from './outline-trim.js';

const defaults = {
  targetSlotMm: 1.05, minTrackWidthMm: 0.127, targetNarrowTrackMm: 0.155,
  minViaDrillMm: 0.30, minViaOuterMm: 0.60, minCopperClearanceMm: 0.20, minEdgeClearanceMm: 0.25,
};
const mm = n => Number(n.toFixed(6));
const display = n => mm(n).toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:4, useGrouping:false});
// Round up to the editor's 0.0001 mil grid so a minimum never rounds below its limit.
const toMil = n => Math.ceil(n / mil * 1e4 - 1e-9) / 1e4;
const copper = layer => layer === 1 || layer === 2 || (layer >= 15 && layer <= 46);
const physicalLine = record => record.index / 2 + 1;
const key = o => JSON.stringify([o.type, o.id]);
const blockedSlot = '扩孔后与周围铜箔或板边净距不足';
const unknown = '存在无法确认几何的铜层或器件图元，请人工复核';
const refuse = reason => ({ safe:false, applied:false, reason });

function settings(options) {
  const params = { ...defaults, primitiveIds:[], includeDfm:true };
  for (const name of [...Object.keys(params), 'netName', 'targetTrackWidthMm']) {
    if (options[name] !== undefined) params[name] = options[name];
  }
  for (const name of Object.keys(defaults)) {
    if (!Number.isFinite(params[name]) || params[name] <= 0) throw Error(name + ' 必须是正数');
  }
  if (params.targetSlotMm < 1 || !Array.isArray(params.primitiveIds) ||
      (params.netName != null && typeof params.netName !== 'string') ||
      (params.targetTrackWidthMm != null && !(Number.isFinite(params.targetTrackWidthMm) && params.targetTrackWidthMm > 0))) {
    throw Error('请核对网络、线宽和槽宽参数');
  }
  return params;
}

function footprintOwners(doc) {
  const attrs = boardAttributes(doc.board), owners = new Map(), bindings = new Map();
  for (const {type, id, data} of doc.board.entries) {
    if (type === 'COMPONENT') {
      const a = attrs.get(id);
      const device = doc.devices.get(a?.get('Device') ?? data.deviceUuid);
      const ref = a?.get('Footprint') ?? data.footprintUuid ?? data.footprintId ?? data.footprint ?? device?.attributes?.Footprint;
      if (!owners.has(ref)) owners.set(ref, []);
      owners.get(ref).push({id, locked:data.locked});
    }
    if (type === 'PAD_NET') {
      let parts;
      try { parts = JSON.parse(id); } catch { continue; }
      if (!Array.isArray(parts) || parts[0] !== 'PAD_NET') continue;
      const k = JSON.stringify([parts[1], String(parts[2])]);
      if (!bindings.has(k)) bindings.set(k, []);
      bindings.get(k).push({padId:parts[3], data});
    }
  }
  function unconnected(owner, pad) {
    const rows = bindings.get(JSON.stringify([owner.id, String(pad.data.num)]));
    return !owner.locked && rows?.some(r => r.padId == null || r.padId === pad.id) &&
      rows.every(({data}) => Object.hasOwn(data, 'padNet') && (data.padNet === '' || data.padNet === null) && !data.netName);
  }
  return { owners, unconnected };
}

// Imported Altium Width rules often fix both limits at the original track size.
// Surface the constraint separately from geometric eligibility. Never edit a design rule here.
function widthWarnings(entries, specs) {
  const warnings = new Set();
  for (const {type,data} of entries) {
    if (type !== 'RULE' || data.ruleState !== 'DEFAULT') continue;
    const limits = data.ruleContext?.track?.content;
    if (!Array.isArray(limits)) continue;
    for (const {record,changes} of specs) {
      const limit = limits.find(r => r.layerId === record.data.layerId);
      if (limit?.stroMax > 0 && changes.width > limit.stroMax) {
        warnings.add('图层 '+limit.layerId+' 的 Width 规则上限为 '+limit.stroMax+' mil（'+mm(limit.stroMax*mil)+' mm），目标线宽超限');
      }
    }
  }
  return [...warnings];
}

function plan(text, options) {
  const params = settings(options);
  const { netName, primitiveIds, targetTrackWidthMm, targetSlotMm, minCopperClearanceMm, minEdgeClearanceMm } = params;
  const dfm = params.includeDfm !== false;
  const doc = readPatchDocument(text), entries = doc.board.entries;
  const report = checkJlcDfm(text);
  const scene = extractPcbScene(text, { full:true, manufacturing:true });
  const { outline, obstacles, unknownCopperPrimitives } = scanPcbObstacles(text);
  const { owners, unconnected } = footprintOwners(doc);
  const hasPours = entries.some(r => r.type === 'POUR');
  const boardSummary = {layerCount: report.checks.find(c => c.id === 'LAYERS')?.count ?? null,
    componentCount:scene.components.length, hasPours};
  const items = [], writes = new Map();
  const result = { ok:true, items, boardSummary, targetWidthMm:targetTrackWidthMm ?? params.targetNarrowTrackMm };
  const obstaclesById = new Map(obstacles.map(o => [key(o), o]));
  const guards = obstacles.filter(o => o.type !== 'POUR');
  const pins = new Map();
  let issue = unknownCopperPrimitives.length ? unknown : !outline ? '板框缺失或未闭合' : null;
  // Some imported components reference a DEVICE rather than a direct footprint.
  // The component envelope alone does not cover the transformed pins in those projects.
  for (const p of scene.pads) {
    pins.set(JSON.stringify([p.componentId,p.id]), p);
    if (p.componentId == null) continue;
    if (!(p.widthMm > 0 && p.heightMm > 0 && Number.isFinite(p.angleDeg))) { issue = unknown; continue; }
    const radius = Math.max(Math.hypot(p.widthMm, p.heightMm) / 2,
      Math.max(p.holeWidthMm ?? 0, p.holeHeightMm ?? 0) / 2) + Math.hypot(p.offsetX, p.offsetY) + 0.0001;
    guards.push({type:'PIN', pin:p, netName:p.netName, geometry:coverBuffer(jstsPoint(p.xy), radius)});
  }
  for (const [ref] of owners) {
    if (doc.footprints.get(ref)?.some(r => r.type === 'VIA' ||
        ((copper(r.data.layerId) || r.data.layerId === 12) && !['LAYER','LAYER_PHYS','ACTIVE_LAYER','PAD'].includes(r.type)) ||
        (r.type === 'PAD' && (r.data.specialPad?.length || !Number.isFinite(r.data.centerX) || !Number.isFinite(r.data.centerY))))) issue = unknown;
  }
  const locked = new Set(entries.filter(r => r.type === 'NET' && (r.data.locked || r.data.netLocked))
    .flatMap(r => [r.data.netName, r.data.name, r.id]).filter(Boolean));
  const boundary = outline?.shape.getBoundary();
  function clear(geometry, record, pin) {
    const net = record.data.netName;
    if (issue || record.data.locked || pin?.locked || locked.has(net) || locked.has(JSON.stringify(['NET',net]))) return false;
    if (!RelateOp.covers(outline.shape, geometry) ||
        DistanceOp.distance(boundary, geometry) < minEdgeClearanceMm + outlineSamplingError(outline)) return false;
    const envelope = geometry.getEnvelopeInternal();
    for (const o of guards) {
      if (pin?.componentId != null) {
        if (o.pin === pin || (o.type === 'COMPONENT' && String(o.id) === pin.componentId)) continue;
      } else if (o === obstaclesById.get(key(record))) continue;
      if (!pin && record.data.netName && record.data.netName === o.netName) continue;
      if (envelope.distance(o.geometry.getEnvelopeInternal()) >= minCopperClearanceMm) continue;
      if (DistanceOp.distance(geometry, o.geometry) < minCopperClearanceMm) return false;
    }
    return true;
  }
  // Reserve enlarged shapes as we go. Two individually valid edits can collide in a batch.
  function reserve(geometry, netName) { guards.push({geometry, netName}); }
  function add(kind, id, title, safe, reason, specs, extra) {
    const item = {id, kind, title, safe, checked:safe, reason:safe ? null : issue ?? reason,
      params, supportsWidthEdit:kind === 'widen-net-tracks', requiresRepour:hasPours,
      specs:specs.map(({record, changes}) => ({recordId:record.id, lineNo:physicalLine(record), changes})), ...extra};
    items.push(item);
    if (safe) writes.set(id, specs);
  }

  if (dfm) {
    const slots = [], blocked = [];
    for (const [ref, records] of [[null, entries], ...doc.footprints]) {
      const users = ref === null ? [null] : owners.get(ref);
      if (!users?.length) continue;
      for (const record of records) {
        const {data:d, id} = record;
        if (record.type !== 'PAD' || d.plated !== false || d.netName || d.hole?.holeType !== 'SLOT') continue;
        const axis = d.hole.height <= d.hole.width ? 'height' : 'width';
        const current = d.hole[axis], next = toMil(targetSlotMm);
        if (!(current > 0 && current * mil < 1 && d.defaultPad?.[axis] > 0)) continue;
        if (ref !== null && !users.every(owner => unconnected(owner,record))) continue;
        const changes = { hole:{[axis]:next}, defaultPad:{[axis]:Number((d.defaultPad[axis]+next-current).toFixed(10))} };
        const details = [], shapes = [];
        let safe = next <= Math.max(d.hole.width,d.hole.height) && !d.relativeAngle && !d.padOffsetX && !d.padOffsetY;
        for (const owner of users) {
          const componentId = owner ? String(owner.id) : null;
          const pin = pins.get(JSON.stringify([componentId,(componentId ?? '') + id]));
          details.push({componentId, padId:id, num:d.num, pinName:pin?.pinName, axis, currentMm:mm(current*mil), targetMm:targetSlotMm});
          if (!pin || pin.netName || !pin.widthMm || !pin.heightMm) { safe = false; continue; }
          const dimensions = {...pin, [axis+'Mm']:changes.defaultPad[axis]*mil};
          dimensions.widthMm = Math.max(dimensions.widthMm, (changes.hole.width ?? d.hole.width)*mil);
          dimensions.heightMm = Math.max(dimensions.heightMm, (changes.hole.height ?? d.hole.height)*mil);
          const {core, radius} = padShape(dimensions);
          const shape = coverBuffer(core, radius + 0.0005);
          if (!clear(shape, record, pin) || shapes.some(s => DistanceOp.distance(s,shape) < minCopperClearanceMm)) safe = false;
          shapes.push(shape);
        }
        if (safe) shapes.forEach(s => reserve(s,''));
        (safe ? slots : blocked).push({record, changes, details});
      }
    }
    for (const group of [slots,blocked]) {
      if (!group.length) continue;
      const details = group.flatMap(s => s.details), currentMinMm = Math.min(...details.map(p => p.currentMm));
      const names = details.map(d => d.pinName || d.num || d.padId).join('、');
      add('widen-npth-slots',group === slots ? 'slots' : 'slots-blocked','扩宽非金属化槽孔',group === slots,blockedSlot,group,
        {netName:'', layerId:12, targetMm:targetSlotMm, currentMinMm, targetCount:details.length, details,
          beforeText:display(currentMinMm)+' mm', afterText:display(targetSlotMm)+' mm', meta:names});
    }
  }

  const tracks = new Map(), vias = [], blockedVias = [];
  for (const record of entries) {
    const {type,id,data:d} = record;
    const obstacle = obstaclesById.get(key(record));
    if (['LINE','POLY'].includes(type) && copper(d.layerId) && d.width > 0) {
      const width = d.width * mil, net = d.netName ?? '';
      const targeted = targetTrackWidthMm && (primitiveIds.includes(id) || (netName && net.toUpperCase() === netName.toUpperCase()));
      const target = targeted ? targetTrackWidthMm : dfm && width < params.minTrackWidthMm ? params.targetNarrowTrackMm : null;
      if (!target || width >= target - 1e-4) continue;
      const groupId = (targeted ? 'track:' : 'narrow:') + net;
      if (!tracks.has(groupId)) tracks.set(groupId, {net, target, safe:[], skipped:[], widths:[]});
      const group = tracks.get(groupId);
      group.widths.push(width);
      const changes = {width:toMil(target)};
      const shape = obstacle && coverBuffer(obstacle.core, obstacle.radius + (changes.width - d.width)*mil/2);
      if (shape && clear(shape,record)) {
        group.safe.push({record, changes});
        reserve(shape,net);
      } else group.skipped.push(id);
    } else if (dfm && type === 'VIA') {
      const drill = d.holeDiameter*mil, outer = d.viaDiameter*mil;
      if (!(drill > 0 && outer > 0 && (drill < params.minViaDrillMm || (outer-drill)/2 < 0.125))) continue;
      const nextDrill = Math.max(drill,params.minViaDrillMm);
      const nextOuter = Math.max(outer,params.minViaOuterMm,nextDrill+0.30);
      const changes = {holeDiameter:drill === nextDrill ? d.holeDiameter : toMil(nextDrill),
        viaDiameter:outer === nextOuter ? d.viaDiameter : toMil(nextOuter)};
      const shape = obstacle && coverBuffer(obstacle.core,changes.viaDiameter*mil/2);
      const safe = shape && clear(shape,record);
      if (safe) reserve(shape,d.netName);
      (safe ? vias : blockedVias).push({record,changes,drill,outer,nextDrill,nextOuter});
    }
  }
  for (const [id, {net,target,safe,skipped,widths}] of tracks) {
    const count = safe.length, beforeWidthMm = mm(Math.min(...widths));
    const warnings = widthWarnings(entries,safe);
    const reason = '加粗后与邻近异网焊盘/走线净距不足（共 '+skipped.length+' 段受限）';
    add('widen-net-tracks',id,'加粗 '+(net || '无网络')+' 走线',count > 0,reason,safe,
      {netName:net, updatedCount:count, skippedCount:skipped.length, lineIds:safe.map(s => s.record.id), warnings,
        skippedTightSegments:skipped, beforeWidthMm, afterWidthMm:target, beforeText:display(beforeWidthMm)+' mm',
        afterText:display(target)+' mm', meta:'可加粗 '+count+' 段，跳过 '+skipped.length+' 段'});
  }
  for (const group of [vias,blockedVias]) {
    if (!group.length) continue;
    const details = group.map(({record,drill,outer,nextDrill,nextOuter}) =>
      ({id:record.id, drill:mm(drill), outer:mm(outer), nextDrill:mm(nextDrill), nextOuter:mm(nextOuter)}));
    const sizes = (a,b) => [...new Set(details.map(v => display(v[a])+' / '+display(v[b])))].join('、')+' mm';
    add('resize-vias', group === vias ? 'vias' : 'vias-blocked','调整过孔尺寸',group === vias,'过孔扩大后净距不足',group,
      {targetCount:group.length, details, beforeText:sizes('drill','outer'), afterText:sizes('nextDrill','nextOuter'),
        meta:group.length+' 个过孔，钻径 / 外径'});
  }
  return { doc, result, writes, issue };
}

export function planDfmFixes(epcb2Text, options = {}) {
  return plan(epcb2Text, options).result;
}

export function applyDfmFixes(epcb2Text, selectedItems, options = {}) {
  try {
    const selected = selectedItems.filter(item => item.safe !== false && item.checked !== false);
    if (!selected.length) return refuse('未选择可安全执行的修复项');
    // Recompute from current bytes. Never execute record changes supplied by a caller.
    const {netName,primitiveIds,includeDfm,targetTrackWidthMm,targetSlotMm,targetNarrowTrackMm} = selected[0].params ?? {};
    const {doc,result,writes,issue} = plan(epcb2Text,{netName,primitiveIds,includeDfm,targetTrackWidthMm,
      targetSlotMm,targetNarrowTrackMm,...options});
    if (issue) return refuse(issue);
    const summaryItems = [], recordIds = [], changedLines = [];
    for (const requested of selected) {
      const item = result.items.find(i => i.id === requested.id && i.safe);
      if (!item || item.kind !== requested.kind || !writes.has(item.id) ||
          (requested.specs && JSON.stringify(requested.specs) !== JSON.stringify(item.specs))) return refuse('修复项不匹配或预检已失效');
      for (const {record, changes} of writes.get(item.id)) {
        updateRecord(doc.lines,record,changes);
        recordIds.push(record.id);
        changedLines.push(physicalLine(record));
      }
      writes.delete(item.id);
      const {id,kind,title,beforeText,afterText,meta} = item;
      summaryItems.push({id,kind,title,beforeText,afterText,meta});
    }
    if (!changedLines.length) return refuse('未产生可验证的修改');
    return {safe:true, applied:true, kind:'dfm-batch', patchedText:doc.lines.join(''), changedLines:changedLines.sort((a,b)=>a-b),
      recordIds, requiresRepour:result.boardSummary.hasPours, summaryItems};
  } catch (error) { return refuse(error.message); }
}

function frame(line) {
  if (!line) return {};
  const pos = line.indexOf('||');
  const header = JSON.parse(line.slice(0,pos));
  return { ...header, data:JSON.parse(line.slice(pos+2).trim().replace(/\|$/,'') || 'null') };
}

// Show numeric deltas only. Never include arbitrary attributes, file paths or whole polygons.
function snippets(before, after) {
  const a = Object.create(null), b = Object.create(null);
  let count = 0;
  function diff(left, right, name) {
    if (left === right || count >= 10) return;
    if (name === 'pourFill') {
      a[name] = {regions:left?.length, bytes:JSON.stringify(left ?? []).length};
      b[name] = {regions:right?.length, bytes:JSON.stringify(right ?? []).length};
      count++;
    } else if (left && typeof left === 'object' || right && typeof right === 'object') {
      for (const k of new Set([...Object.keys(left ?? {}),...Object.keys(right ?? {})])) {
        if (count >= 10) break;
        diff(left?.[k],right?.[k],name ? name+'.'+k : k);
      }
    } else {
      const compact = v => typeof v === 'string' ? '…' : v ?? null;
      a[name] = compact(left);
      b[name] = compact(right);
      count++;
    }
  }
  diff(before,after,'');
  return {before:JSON.stringify(a),after:JSON.stringify(b)};
}

export function buildLineHunks(beforeText, afterText, maxHunks = 24) {
  const before = beforeText.split(/\r\n?|\n/), after = afterText.split(/\r\n?|\n/);
  const hunks = [];
  // Existing electrical edits can insert records ahead of a FOOTPRINT document.
  let end = Math.max(before.length,after.length), suffix = 0;
  while (suffix < Math.min(before.length,after.length) && before.at(-1-suffix) === after.at(-1-suffix)) suffix++;
  for (let i=0; i<end-suffix && hunks.length<maxHunks; i++) {
    const left = i < before.length-suffix ? before[i] : '';
    const right = i < after.length-suffix ? after[i] : '';
    if (left === right) continue;
    const a = frame(left), b = frame(right);
    hunks.push({lineNo:i+1, recordType:b.type ?? a.type, recordId:b.id ?? a.id, ...snippets(a.data,b.data)});
  }
  return hunks;
}
