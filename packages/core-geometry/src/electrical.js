import Coordinate from 'jsts/org/locationtech/jts/geom/Coordinate.js';
import GeometryFactory from 'jsts/org/locationtech/jts/geom/GeometryFactory.js';
import IsSimpleOp from 'jsts/org/locationtech/jts/operation/IsSimpleOp.js';
import DistanceOp from 'jsts/org/locationtech/jts/operation/distance/DistanceOp.js';
import RelateOp from 'jsts/org/locationtech/jts/operation/relate/RelateOp.js';
import { readPatchDocument, updateRecord } from './epcb2.js';
import { extractPcbScene } from './pcb-scene.js';
import { boardOutline, collectObstacles, jstsPoint, mil, xyMm } from './pcb-obstacles.js';
import { outlineSamplingError } from './outline-trim.js';

const point = (p) =>
  Array.isArray(p) && p.length === 2 && p.every((x) => Number.isFinite(x) && Math.abs(x) < 100000);
const mils = (v) => +(v / mil).toFixed(6);
const check = (ok, msg) => {
  if (!ok) throw Error(msg);
};
const single = (items, msg) => {
  check(items.length === 1, msg);
  return items[0];
};
const free = (d) => !d.locked && !d.groupId && !d.partitionId;
const parts = (o) => (o.corner ? [o, o.corner] : [o]);
function clearance(core, radius, outline, others) {
  const edge =
    DistanceOp.distance(core, outline.shape.getBoundary()) - radius - outlineSamplingError(outline);
  check(RelateOp.contains(outline.shape, core) && edge >= 0.3, '与板边净距不足 0.30 mm 或越界');
  for (const o of others)
    for (const part of parts(o)) {
      const gap = DistanceOp.distance(core, part.core) - radius - part.radius;
      check(gap >= 0.2, '与 ' + o.type + ' ' + o.id + ' 的净距不足 0.20 mm，停止修改');
    }
}

function move(doc, scene, action, outline, obs) {
  const comp = single(
    doc.board.entries.filter((r) => r.type === 'COMPONENT' && r.id === action.id),
    '无法唯一识别器件',
  );
  const d = comp.data;
  check(free(d) && [1, 2].includes(d.layerId) && !d.pinSwap, '器件锁定、分组、分区或已交换引脚');
  check(point(action.target), '需要有效的 PCB 目标坐标');
  const attrs = doc.board.entries.filter((r) => r.type === 'ATTR' && r.data.parentId === comp.id);
  const ref = single(
    attrs.filter((r) => r.data.key === 'Footprint'),
    '缺少唯一封装',
  ).data.value;
  const footprint = doc.footprints.get(ref);
  check(
    footprint?.some((x) => x.type === 'PAD') &&
      !footprint.some((x) => x.type === 'PAD' && (x.data.hole || x.data.layerId !== 1)),
    '只支持具有完整贴片封装的器件',
  );
  const [x, y] = action.target.map(mils);
  const before = xyMm(d.x, d.y),
    after = xyMm(x, y);
  check(Math.hypot(x - d.x, y - d.y) > 0.00001, '目标位置未改变');
  const self = single(
    obs.filter((o) => o.id === comp.id && o.type === 'COMPONENT'),
    '未知器件外形',
  );
  const others = obs.filter(
    (o) => o !== self && (o.layerId === d.layerId || o.layerId === 12 || o.type === 'VIA'),
  );
  const lines = [],
    ids = [comp.id];
  check(
    !scene.pads.some((p) => p.componentId === comp.id && p.netName && lockedNet(doc, p.netName)),
    '器件包含锁定网络',
  );
  const connected = new Set(),
    moved = [];
  if (action.follow === true) {
    const pins = scene.pads.filter((p) => p.componentId === comp.id);
    for (const r of doc.board.entries.filter(
      (r) => ['LINE', 'POLY'].includes(r.type) && r.data.layerId === d.layerId,
    )) {
      const t = r.data,
        poly = r.type === 'POLY';
      const raw = poly ? t.path : [t.startX, t.startY, t.endX, t.endY];
      if (!Array.isArray(raw)) continue;
      const hits = [0, raw.length - 2].flatMap((slot) =>
        pins
          .filter(
            (p) =>
              p.netName &&
              p.netName === t.netName &&
              Math.hypot(p.xy[0] - raw[slot] * mil, p.xy[1] - raw[slot + 1] * mil) < 0.0002,
          )
          .map((pin) => ({ slot, pin })),
      );
      if (!hits.length) continue;
      check(
        hits.length === 1 && free(t) && t.width > 0 && !lockedNet(doc, t.netName),
        '连线或网络锁定，或两端同时移动',
      );
      if (poly)
        check(
          raw[2] === 'L' &&
            raw.every((v, i) => Number.isFinite(v) || (v === 'L' && i >= 2)) &&
            (!t.polyType || t.polyType === 'NORMAL'),
          '随动仅支持直线折线路径',
        );
      const [{ slot, pin }] = hits,
        delta = [x - d.x, y - d.y];
      const next = raw.slice();
      const edits = new Map();
      for (let i = 0; i < 2; i++) {
        const value = (raw[slot + i] + delta[i]).toFixed(6);
        edits.set(slot + i, value);
        next[slot + i] = Number(value);
      }
      const coords = next.filter((v) => v !== 'L');
      check(coords.length >= 4 && coords.length % 2 === 0 && coords.every(Number.isFinite), '折线路径不完整');
      const vertices = [];
      for (let i = 0; i < coords.length; i += 2) {
        const v = new Coordinate(...xyMm(coords[i], coords[i + 1]));
        check(!i || vertices.at(-1).distance(v) > 0.01, '随动导线过短');
        vertices.push(v);
      }
      const core = new GeometryFactory().createLineString(vertices);
      check(IsSimpleOp.isSimple(core) && !core.isClosed(), '随动导线自交或闭合');
      const keys = ['startX', 'startY', 'endX', 'endY'];
      updateRecord(
        doc.lines,
        r,
        poly ? { path: edits } : Object.fromEntries([...edits].map(([i, v]) => [keys[i], v])),
      );
      const neighbors = pins
        .filter((p) => p !== pin)
        .map((p) => ({
          id: p.id,
          type: 'PAD',
          core: jstsPoint(p.xy.map((n, i) => n + delta[i] * mil)),
          radius: Math.hypot(p.widthMm, p.heightMm) / 2,
        }));
      clearance(core, (t.width * mil) / 2, outline, [
        ...others.filter(
          (o) => o.id !== r.id && !(o.netName === t.netName && ['LINE', 'VIA', 'PAD'].includes(o.type)),
        ),
        ...neighbors,
        ...moved.filter((o) => o.netName !== t.netName),
      ]);
      moved.push({ id: r.id, type: r.type, netName: t.netName, core, radius: (t.width * mil) / 2 });
      connected.add(r.id);
      ids.push(r.id);
      lines.push({
        ...(poly ? { type: 'POLY' } : {}),
        id: r.id,
        net: t.netName,
        layer: t.layerId,
        widthMm: t.width * mil,
        xy: coords,
      });
    }
  }
  clearance(
    jstsPoint(before),
    self.radius,
    outline,
    others.filter((o) => o.type !== 'COMPONENT' && !connected.has(o.id)),
  );
  clearance(
    jstsPoint(after),
    self.radius,
    outline,
    others.filter((o) => !connected.has(o.id)),
  );
  for (const r of [comp, ...attrs]) {
    if (r.data.x == null && r.data.y == null && r !== comp) continue;
    check(free(r.data) && point([r.data.x, r.data.y]), '器件附属标注已锁定或坐标缺失');
    updateRecord(doc.lines, r, { x: (r.data.x + x - d.x).toFixed(6), y: (r.data.y + y - d.y).toFixed(6) });
    if (r !== comp) ids.push(r.id);
  }
  const patchedText = doc.lines.join('');
  const copied = extractPcbScene(patchedText, { full: true });
  const pins = scene.pads.filter((p) => p.componentId === comp.id);
  check(
    pins.length && pins.length === footprint.filter((r) => r.type === 'PAD').length,
    '封装焊盘信息不完整',
  );
  for (const p of pins) {
    const q = single(
      copied.pads.filter((z) => z.id === p.id),
      '移动后焊盘缺失',
    );
    check(
      p.netName === q.netName && p.xy.every((v, i) => Math.abs(q.xy[i] - v - after[i] + before[i]) < 0.0002),
      '焊盘坐标或网络不一致',
    );
  }
  return {
    patchedText,
    kind: 'move',
    lines,
    recordIds: ids,
    before_xy_mm: before,
    after_xy_mm: after,
    componentId: comp.id,
    padCount: pins.length,
    pins: copied.pads
      .filter((p) => p.componentId === comp.id)
      .map((p) => ({ id: p.id, xy: p.xy, net: p.netName })),
  };
}

export function routeObstacles(scene, obs, padIds) {
  const endpointComponents = new Set(
    scene.pads.filter((p) => p.componentId && padIds.includes(p.id)).map((p) => p.componentId),
  );
  const others = obs.filter((o) => !padIds.includes(o.id) && !endpointComponents.has(o.id));
  for (const p of scene.pads.filter((p) => endpointComponents.has(p.componentId) && !padIds.includes(p.id))) {
    others.push({
      core: jstsPoint(p.xy),
      radius: Math.hypot(p.widthMm, p.heightMm) / 2,
      id: p.id,
      type: 'PAD',
      layerId: p.layerId,
    });
  }
  return others;
}
function lockedNet(doc, net) {
  return doc.board.entries.some(
    (r) => r.type === 'NET' && r.id === JSON.stringify(['NET', net]) && (r.data.locked || r.data.netLocked),
  );
}
export function acceptsLayer(p, layer) {
  return (
    [1, 2].includes(layer) &&
    (p.holeMm > 0
      ? p.plated === true && p.layerId === 12 && Math.min(p.widthMm, p.heightMm) > p.holeMm
      : p.layerId === layer)
  );
}
function route(doc, scene, action, outline, obs) {
  const { layer, points, padIds, net } = action;
  check(
    [1, 2].includes(layer) && Array.isArray(padIds) && padIds.length === 2 && padIds[0] !== padIds[1],
    '请选择两个不同的可布线焊盘',
  );
  check(
    Array.isArray(points) && points.length >= 2 && points.length <= 34 && points.every(point),
    '走线坐标无效',
  );
  const pads = padIds.map((id) =>
    single(
      scene.pads.filter((p) => p.id === id),
      '未找到唯一的端点焊盘',
    ),
  );
  const { widthMm = 0.2, viaIndex } = action;
  const viaIndices = action.viaIndices ?? (viaIndex == null ? [] : [viaIndex]);
  check(
    Array.isArray(viaIndices) &&
      viaIndices.length <= 2 &&
      (viaIndex == null || (viaIndices.length === 1 && viaIndex === viaIndices[0])) &&
      viaIndices.every(
        (v, i) => Number.isInteger(v) && v > 0 && v < points.length - 1 && (!i || v > viaIndices[i - 1]),
      ),
    '过孔索引无效',
  );
  const endLayer = viaIndices.length % 2 ? 3 - layer : layer;
  check(
    net &&
      !lockedNet(doc, net) &&
      (action.endLayer == null || action.endLayer === endLayer) &&
      pads.every((p, i) => p.netName === net && acceptsLayer(p, i ? endLayer : layer)),
    '端点网络锁定、铜层或焊盘类型不符',
  );
  check(Number.isFinite(widthMm) && widthMm >= 0.15 && widthMm <= 2, '线宽须为 0.15 至 2 mm');
  const path = points.map((p) => p.map(mils));

  for (const [i, p] of pads.entries()) {
    const at = i ? path.length - 1 : 0;
    check(!p.locked && !p.offsetPad, '不支持锁定或偏心焊盘');
    check(
      p.xy.every((v, j) => Math.abs(path[at][j] * mil - v) < 0.0002),
      '端点与焊盘中心不符',
    );
    if (p.componentId) {
      const comp = single(
        doc.board.entries.filter((r) => r.id === p.componentId && r.type === 'COMPONENT'),
        '找不到端点器件',
      );
      const ref = doc.board.entries.find(
        (r) => r.type === 'ATTR' && r.data.parentId === p.componentId && r.data.key === 'Footprint',
      );
      check(
        !doc.footprints
          .get(ref.data.value)
          .some(
            (r) =>
              r.type === 'VIA' ||
              ([1, 2, 12].includes(r.data.layerId) &&
                ['LINE', 'POLY', 'ARC', 'CARC', 'FILL', 'REGION', 'POUR'].includes(r.type)),
          ),
        '端点封装内含额外铜箔，请人工检查',
      );
      check(!comp.data.pinSwap && !comp.data.layerIdReplacements?.length, '换脚或换层器件暂不支持');
    } else {
      const rec = single(
        doc.board.entries.filter((r) => r.id === p.id && r.type === 'PAD'),
        '焊盘信息缺失',
      );
      check(!rec.data.locked && !rec.data.padOffsetX && !rec.data.padOffsetY, '不支持偏心焊盘');
      path[at] = [rec.data.centerX, rec.data.centerY];
    }
  }
  const others = routeObstacles(scene, obs, padIds);
  const factory = new GeometryFactory();
  const core = factory.createLineString(path.map((p) => new Coordinate(...xyMm(...p))));
  check(IsSimpleOp.isSimple(core), '走线自交或重叠');
  const lines = [],
    vias = [];
  function leg(idx) {
    return viaIndices.filter((v) => idx > v).length % 2 ? 3 - layer : layer;
  }
  for (let i = 1; i < path.length; i++) {
    const seg = factory.createLineString([path[i - 1], path[i]].map((p) => new Coordinate(...xyMm(...p))));
    clearance(
      seg,
      widthMm / 2 + 0.00001,
      outline,
      others.filter((o) => o.type === 'VIA' || o.layerId == null || [leg(i), 12].includes(o.layerId)),
    );
  }
  const records = [],
    ids = [];
  let ticket = doc.board.entries.reduce((n, r) => Math.max(n, r.ticket), 0);
  for (let i = 1; i < path.length; i++) {
    const [startX, startY] = path[i - 1],
      [endX, endY] = path[i];
    check(Math.hypot(startX - endX, startY - endY) * mil >= 0.01, '走线段过短或重复');
    const id = globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 16);
    check(!doc.board.entries.some((r) => r.id === id) && !ids.includes(id), '图元编号重复');
    const data = {
      partitionId: null,
      groupId: 0,
      layerId: leg(i),
      locked: false,
      zIndex: ++ticket,
      netName: net,
      startX,
      startY,
      endX,
      endY,
      width: mils(widthMm),
    };
    lines.push({ id, net, layer: data.layerId, widthMm, xy: [startX, startY, endX, endY] });
    ids.push(id);
    records.push(JSON.stringify({ type: 'LINE', id, ticket }) + '||' + JSON.stringify(data) + '|');
  }
  for (const index of viaIndices) {
    const xy = path[index],
      [centerX, centerY] = xy;
    clearance(jstsPoint(xyMm(...xy)), 0.352, outline, obs);
    check(
      vias.every((v) => Math.hypot(...v.xy.map((n, i) => n - xy[i])) * mil >= 0.902),
      '两过孔距离不足',
    );
    const id = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
    const data = {
      partitionId: null,
      groupId: 0,
      locked: false,
      zIndex: ++ticket,
      netName: net,
      ruleName: '',
      centerX,
      centerY,
      holeDiameter: mils(0.3),
      viaDiameter: mils(0.7),
      viaType: 'NORMAL',
      topSolderExpansion: null,
      bottomSolderExpansion: null,
      unusedInnerLayers: [],
      propagationDelay: 0,
    };
    vias.push({ id, net, xy, diameter: data.viaDiameter, hole: data.holeDiameter });
    ids.push(id);
    records.push(JSON.stringify({ type: 'VIA', id, ticket }) + '||' + JSON.stringify(data) + '|');
  }
  // Insert inside the PCB document, before any following library or history documents.
  const last = doc.board.entries.reduce((m, r) => Math.max(m, r.index), 0);
  const eol = doc.lines[1] || '\n';
  doc.lines[last] += eol + records.join(eol);
  const patchedText = doc.lines.join('');
  const replay = readPatchDocument(patchedText).board.entries;
  check(
    replay.length === doc.board.entries.length + ids.length &&
      ids.every((id) =>
        replay.some((r) => r.id === id && ['LINE', 'VIA'].includes(r.type) && r.data.netName === net),
      ),
    '新增导线回读失败',
  );
  return {
    patchedText,
    kind: 'track',
    recordIds: ids,
    padIds,
    net,
    layer,
    widthMm,
    points,
    viaIndices,
    viaIndex: viaIndices.length === 1 ? viaIndices[0] : undefined,
    pathMil: path,
    lines,
    vias,
  };
}

function fill(doc, scene, action, outline, obs) {
  const { points, layer, net } = action;
  check(
    [1, 2].includes(layer) &&
      typeof net === 'string' &&
      net &&
      Array.isArray(points) &&
      points.length === 4 &&
      points.every(point),
    '需要矩形顶点、网络和铜层',
  );
  check(!lockedNet(doc, net), '网络锁定');
  const path = points.map((p) => p.map(mils));
  check(
    path.every(([x, y], i) => (i % 2 ? x === path[(i + 1) % 4][0] : y === path[(i + 1) % 4][1])),
    '仅支持轴对齐矩形',
  );
  path.push(path[0]);
  const core = new GeometryFactory().createPolygon(path.map((p) => new Coordinate(...xyMm(...p))));
  check(core.getArea() >= 0.1, '铜区过小');
  check(
    scene.pads.some(
      (p) => p.layerId === layer && p.netName === net && RelateOp.contains(core, jstsPoint(p.xy)),
    ),
    '铜区内需要已有同网焊盘',
  );
  clearance(
    core,
    0.00001,
    outline,
    obs.filter(
      (o) =>
        (o.type === 'VIA' || [12, layer].includes(o.layerId)) &&
        !(o.netName === net && ['LINE', 'VIA', 'PAD'].includes(o.type)),
    ),
  );
  const id = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const ticket = 1 + doc.board.entries.reduce((t, r) => Math.max(t, r.ticket), 0);
  const polygon = [...path[0], 'L', ...path.slice(1).flat()];
  const data = {
    partitionId: null,
    groupId: 0,
    layerId: layer,
    locked: false,
    zIndex: ticket,
    netName: net,
    width: 0,
    fillStyle: 'SOLID',
    path: [polygon],
    isBridgingCopper: false,
    networkList: [],
    refs: [],
  };
  const at = doc.board.entries.reduce((i, r) => Math.max(i, r.index), 0);
  doc.lines[at] +=
    (doc.lines[1] || '\n') + JSON.stringify({ type: 'FILL', id, ticket }) + '||' + JSON.stringify(data) + '|';
  return {
    patchedText: doc.lines.join(''),
    kind: 'fill',
    recordIds: [id],
    polygon,
    net,
    layer,
    areaMm2: core.getArea(),
  };
}
export const lengthMm = (points) =>
  points.slice(1).reduce((sum, p, i) => sum + Math.hypot(...p.map((v, j) => v - points[i][j])), 0);

// The shorter member can depart from its parallel baseline only on 45 degree ramps.
function parallelPair(a, b) {
  if (
    a.length === b.length &&
    a.every((p, i) => p.every((v, j) => Math.abs(v - b[i][j] - a[0][j] + b[0][j]) < 0.001))
  )
    return true;
  const axis = a[1].map((v, i) => v - a[0][i]);
  const [x, y] = axis.map((v) => v / Math.hypot(...axis));
  const runs = [];
  for (const path of [a, b]) {
    const pts = path.map((p) => [p[0] * x + p[1] * y, p[1] * x - p[0] * y]);
    const flat = [];
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i][0] - pts[i - 1][0],
        dy = Math.abs(pts[i][1] - pts[i - 1][1]);
      if (dx <= 0 || (dy > 0.001 && Math.abs(dx - dy) > 0.001)) return false;
      if (dy <= 0.001) flat.push([pts[i - 1][0], pts[i][0], pts[i][1]]);
    }
    if (
      !flat.length ||
      Math.abs(pts[1][1] - pts[0][1]) > 0.001 ||
      Math.abs(pts.at(-1)[1] - pts.at(-2)[1]) > 0.001
    )
      return false;
    runs.push(flat);
  }
  return runs[0].some(([a, b, y]) =>
    runs[1].some(([c, d, z]) => Math.abs(y - z) > 0.001 && Math.min(b, d) - Math.max(a, c) > 0.01),
  );
}
function prepare(text) {
  const doc = readPatchDocument(text),
    scene = extractPcbScene(text, { full: true });
  const { obstacles, unknownCopperPrimitives } = collectObstacles(doc);
  check(scene && !unknownCopperPrimitives.length, '存在无法核对的铜箔或器件');
  const refs = new Map(
    doc.board.entries
      .filter((r) => r.type === 'ATTR' && r.data.key === 'Footprint')
      .map((r) => [r.data.parentId, r.data.value]),
  );
  check(
    doc.board.entries.every((r) => r.type !== 'COMPONENT' || doc.footprints.has(refs.get(r.id))),
    '封装缺失，无法确认碰撞范围',
  );
  check(
    !doc.board.entries.some((r) => /KEEP.?OUT|PROHIBIT|RULE.?REGION/i.test(r.type)),
    '存在禁布区域，请人工确认',
  );
  const outline = boardOutline(doc.board.entries, 0.02);
  return { doc, scene, outline, obstacles };
}

// Reuse immutable obstacle geometry within a single plan. Every candidate writes to
// its own line array. The transaction always re-parses the hash-bound source.
export function trackPreview(text) {
  let prepared;
  return (action) => {
    try {
      prepared ??= prepare(text);
      const { doc, scene, outline, obstacles } = prepared;
      const patch = route({ ...doc, lines: doc.lines.slice() }, scene, action, outline, obstacles);
      return { ...patch, safe: true, applied: true };
    } catch (err) {
      return { applied: false, safe: false, reason: err.message };
    }
  };
}
export function patchElectrical(text, action) {
  try {
    if (action.type === 'pair') {
      check(
        action.routes?.length === 2 &&
          action.routes.every(
            (r) =>
              r.type === 'track' && r.viaIndex == null && !r.viaIndices?.length && r.layer === action.layer,
          ) &&
          action.routes[0].net !== action.routes[1].net,
        '差分网络或层不正确',
      );
      const [a, b] = action.routes;
      const lengths = action.routes.map((r) => lengthMm(r.points));
      const deltaLengthMm = Math.abs(lengths[0] - lengths[1]);
      check(deltaLengthMm <= 0.1, '两条线的长度差超过 0.1 mm');
      check(a.widthMm === b.widthMm && parallelPair(a.points, b.points), '只接受平行且线宽相同的线对');
      const p = patchElectrical(text, a);
      check(p.applied, p.reason);
      const q = patchElectrical(p.patchedText, b);
      check(q.applied, q.reason);
      return {
        safe: true,
        applied: true,
        kind: 'pair',
        patchedText: q.patchedText,
        recordIds: [...p.recordIds, ...q.recordIds],
        lines: [...p.lines, ...q.lines],
        lengths,
        lengthsMm: lengths,
        deltaLengthMm,
      };
    }
    const { doc, scene, outline, obstacles } = prepare(text);
    check(['track', 'move', 'fill'].includes(action.type), '不支持的电气操作');
    const result = (action.type === 'track' ? route : action.type === 'fill' ? fill : move)(
      doc,
      scene,
      action,
      outline,
      obstacles,
    );
    return { ...result, safe: true, applied: true };
  } catch (err) {
    return { safe: false, applied: false, reason: err.message };
  }
}
