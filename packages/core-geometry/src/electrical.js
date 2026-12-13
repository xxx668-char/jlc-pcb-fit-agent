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
  const connected = new Set();
  if (action.follow === true) {
    const pins = scene.pads.filter((p) => p.componentId === comp.id);
    for (const r of doc.board.entries.filter((r) => r.type === 'LINE' && r.data.layerId === d.layerId)) {
      const t = r.data;
      const pairs = ['start', 'end'].flatMap((k) =>
        pins
          .filter(
            (p) =>
              p.netName &&
              p.netName === t.netName &&
              Math.hypot(p.xy[0] - t[k + 'X'] * mil, p.xy[1] - t[k + 'Y'] * mil) < 0.0002,
          )
          .map((pin) => ({ k, pin })),
      );
      if (!pairs.length) continue;
      check(pairs.length === 1 && free(t) && t.width > 0, '连线锁定或两端同时移动');
      const [{ k, pin }] = pairs,
        delta = [x - d.x, y - d.y];
      const changes = {
        [k + 'X']: (t[k + 'X'] + delta[0]).toFixed(6),
        [k + 'Y']: (t[k + 'Y'] + delta[1]).toFixed(6),
      };
      updateRecord(doc.lines, r, changes);
      const coords = ['startX', 'startY', 'endX', 'endY'].map((key) => Number(changes[key] ?? t[key]));
      const core = new GeometryFactory().createLineString(
        [0, 2].map((i) => new Coordinate(...xyMm(coords[i], coords[i + 1]))),
      );
      check(core.getLength() > 0.01, '随动导线过短');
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
      ]);
      connected.add(r.id);
      ids.push(r.id);
      lines.push({ id: r.id, net: t.netName, layer: t.layerId, widthMm: t.width * mil, xy: coords });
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

function route(doc, scene, action, outline, obs) {
  const { layer, points, padIds, net } = action;
  check(
    [1, 2].includes(layer) && Array.isArray(padIds) && padIds.length === 2 && padIds[0] !== padIds[1],
    '请选择两个不同的贴片焊盘',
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
  check(
    net &&
      pads[0].layerId === layer &&
      pads.every((p) => p.netName === net && [1, 2].includes(p.layerId) && !p.holeMm),
    '端点网络、铜层或焊盘类型不符',
  );
  const endLayer = pads[1].layerId;
  const { widthMm = 0.2, viaIndex } = action;
  check(Number.isFinite(widthMm) && widthMm >= 0.15 && widthMm <= 2, '线宽须为 0.15 至 2 mm');
  check(
    layer !== endLayer
      ? Number.isInteger(viaIndex) && viaIndex > 0 && viaIndex < points.length - 1
      : viaIndex == null,
    '跨层需要一个有效的通孔',
  );
  const path = points.map((p) => p.map(mils));
  const endpointComponents = new Set();
  for (const [i, p] of pads.entries()) {
    const at = i ? path.length - 1 : 0;
    check(
      p.xy.every((v, j) => Math.abs(path[at][j] * mil - v) < 0.0002),
      '端点与焊盘中心不符',
    );
    if (p.componentId) {
      endpointComponents.add(p.componentId);
      const comp = single(
        doc.board.entries.filter((r) => r.id === p.componentId && r.type === 'COMPONENT'),
        '找不到端点器件',
      );
      check(!comp.data.pinSwap && !comp.data.layerIdReplacements?.length, '换脚或换层器件暂不支持');
    } else {
      const rec = single(
        doc.board.entries.filter((r) => r.id === p.id && r.type === 'PAD'),
        '焊盘信息缺失',
      );
      check(!rec.data.padOffsetX && !rec.data.padOffsetY, '不支持偏心焊盘');
      path[at] = [rec.data.centerX, rec.data.centerY];
    }
  }
  const others = obs.filter((o) => !padIds.includes(o.id) && !endpointComponents.has(o.id));
  for (const p of scene.pads.filter((p) => endpointComponents.has(p.componentId) && !padIds.includes(p.id))) {
    others.push({
      core: jstsPoint(p.xy),
      radius: Math.hypot(p.widthMm, p.heightMm) / 2,
      id: p.id,
      type: 'PAD',
    });
  }
  const factory = new GeometryFactory();
  const core = factory.createLineString(path.map((p) => new Coordinate(...xyMm(...p))));
  check(IsSimpleOp.isSimple(core), '走线自交或重叠');
  const lines = [],
    vias = [];
  function leg(idx) {
    return viaIndex && idx > viaIndex ? endLayer : layer;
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
  if (viaIndex) {
    const xy = path[viaIndex],
      [centerX, centerY] = xy;
    clearance(jstsPoint(xyMm(...xy)), 0.352, outline, obs);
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

export function patchElectrical(text, action) {
  try {
    if (action.type === 'pair') {
      check(
        action.routes?.length === 2 &&
          action.routes.every((r) => r.type === 'track' && r.viaIndex == null && r.layer === action.layer) &&
          action.routes[0].net !== action.routes[1].net,
        '差分网络或层不正确',
      );
      const [a, b] = action.routes;
      const lengths = action.routes.map((r) => lengthMm(r.points));
      check(Math.abs(lengths[0] - lengths[1]) <= 0.05, '两条线的长度差超过 0.05 mm');
      check(
        a.widthMm === b.widthMm &&
          a.points.length === b.points.length &&
          a.points.every((p, i) =>
            p.every((v, j) => Math.abs(v - b.points[i][j] - a.points[0][j] + b.points[0][j]) < 0.001),
          ),
        '只接受平行且线宽相同的线对',
      );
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
      };
    }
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
