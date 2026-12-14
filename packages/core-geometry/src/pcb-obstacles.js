import Coordinate from 'jsts/org/locationtech/jts/geom/Coordinate.js';
import GeometryFactory from 'jsts/org/locationtech/jts/geom/GeometryFactory.js';
import BufferOp from 'jsts/org/locationtech/jts/operation/buffer/BufferOp.js';
import BufferParameters from 'jsts/org/locationtech/jts/operation/buffer/BufferParameters.js';
import UnaryUnionOp from 'jsts/org/locationtech/jts/operation/union/UnaryUnionOp.js';
import { arcBySweep, arcError, axisAlignedRectangle, circlePoints, makeOutline, polygon, rounded } from './geometry.js';

export const mil = 0.0254;
const factory = new GeometryFactory();
const strokes = new Set(['POLY', 'LINE', 'ARC', 'CARC']);
const regions = new Set(['POUR', 'FILL', 'REGION']);
const copperTypes = new Set(['POURED', 'TEARDROP', 'LAYER_FILL']);
const layerMetadata = new Set(['LAYER', 'LAYER_PHYS', 'ACTIVE_LAYER']);
const isCopper = (layer) => layer === 1 || layer === 2 || layer === 12 || (layer >= 15 && layer <= 46);
const quadrantSegments = 32;
const bufferParameters = new BufferParameters();
bufferParameters.setQuadrantSegments(quadrantSegments);
bufferParameters.setSimplifyFactor(0);

export function nonNegative(value, name) {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name}须为非负有限数值`);
  return value;
}

export function xyMm(x, y) {
  if (![x, y].every(Number.isFinite)) throw new Error('坐标缺失或无效');
  return [x * mil, y * mil];
}

export function jstsPoint(xy) {
  return factory.createPoint(new Coordinate(...xy));
}

export function coverBuffer(geometry, radius) {
  // JSTS approximates a round join by chords. Inflate enough to cover the true radius.
  return radius ? BufferOp.bufferOp(geometry, radius / Math.cos(Math.PI / (4 * quadrantSegments)), bufferParameters) : geometry;
}

export function quarterTurn(angle) {
  if (!Number.isFinite(angle) || angle % 90 !== 0) throw new Error('旋转角度须为 90° 的整数倍');
  return ((angle / 90) % 4 + 4) % 4;
}

export function rotateQuarter([x, y], turns) {
  return [[x, y], [-y, x], [-x, -y], [y, -x]][turns];
}

export function rectanglePath(path) {
  const [, x, y, width, height, angle = 0, corner = 0, legacyCorner = 0] = path;
  if (path.length > 8 || legacyCorner !== 0 || ![width, height, angle, corner].every(Number.isFinite)
    || !width || !height || corner < 0 || 2 * corner > Math.min(Math.abs(width), Math.abs(height))) {
    throw new Error('不支持的 R 矩形或圆角半径无效');
  }
  const origin = xyMm(x, y);
  const radians = (angle % 360) * Math.PI / 180;
  const cosine = Math.cos(radians), sine = Math.sin(radians);
  const transform = (point) => {
    const [dx, dy] = angle % 90 === 0 ? rotateQuarter(point, quarterTurn(angle))
      : [point[0] * cosine - point[1] * sine, point[0] * sine + point[1] * cosine];
    return [origin[0] + dx * mil, origin[1] + dy * mil];
  };
  if (!corner) return [[0, 0], [width, 0], [width, height], [0, height], [0, 0]].map(transform);
  const rx = Math.sign(width) * corner, ry = Math.sign(height) * corner;
  const corners = [
    [[width - rx, 0], [width, ry]], [[width, height - ry], [width - rx, height]],
    [[rx, height], [0, height - ry]], [[0, ry], [rx, 0]],
  ];
  const points = corners.flatMap(([a, b]) => arcBySweep(transform(a), transform(b), 90 * Math.sign(width * height)));
  return [...points, points[0]];
}

export function pcbPath(path) {
  if (!Array.isArray(path)) throw new Error('缺少专业版路径');
  if (path[0] === 'R') return { points: rectanglePath(path), arcs: path[6] ? 4 : 0 };
  if (path[0] === 'CIRCLE' && path.length === 4 && Number.isFinite(path[3])) {
    return { points: circlePoints(xyMm(path[1], path[2]), path[3] * mil), arcs: 1 };
  }
  const points = [xyMm(path[0], path[1])];
  let arcs = 0;
  for (let index = 2; index < path.length;) {
    const command = path[index++];
    if (command === 'L') {
      const start = index;
      while (typeof path[index] === 'number') {
        points.push(xyMm(path[index], path[index + 1]));
        index += 2;
      }
      if (index === start) throw new Error('L 缺少坐标');
    } else if (command === 'ARC' || command === 'CARC') {
      if (!Number.isFinite(path[index])) throw new Error('圆弧角度无效');
      points.push(...arcBySweep(points.at(-1), xyMm(path[index + 1], path[index + 2]), path[index]).slice(1));
      index += 3;
      arcs++;
    } else {
      throw new Error(`不支持的路径指令 ${String(command)}`);
    }
  }
  if (points.length < 2) throw new Error('路径顶点不足');
  return { points, arcs };
}

export function strokePath({ type, data }) {
  if (type === 'BOARD' && Array.isArray(data.path) && Array.isArray(data.path[0])) {
    if (data.path.length !== 1) throw new Error('板框包含多个闭合环，暂不支持自动裁切');
    return pcbPath(data.path[0]);
  }
  if (type === 'POLY' || type === 'BOARD') return pcbPath(data.path);
  const from = xyMm(data.startX, data.startY), to = xyMm(data.endX, data.endY);
  if (type === 'LINE') return { points: [from, to], arcs: 0 };
  return { points: arcBySweep(from, to, data.angle), arcs: 1 };
}

function strokeShape(record) {
  const { points, arcs } = strokePath(record);
  const core = factory.createLineString(points.map((xy) => new Coordinate(...xy)));
  const radius = nonNegative(record.data.width, '线宽') * mil / 2 + (arcs ? arcError : 0);
  return { core, radius };
}

function regionShape({ data }) {
  if (!Array.isArray(data.path) || !data.path.length) throw new Error('铜区缺少路径');
  const paths = (Array.isArray(data.path[0]) ? data.path : [data.path]).map(pcbPath);
  const shapes = paths.map(({ points }) => polygon(points));
  const core = shapes.length === 1 ? shapes[0] : UnaryUnionOp.union(factory.createMultiPolygon(shapes));
  const radius = nonNegative(data.width ?? 0, '铜区边宽') * mil / 2 + (paths.some(({ arcs }) => arcs) ? arcError : 0);
  return { core, radius };
}

function padSize(data) {
  if (data.specialPad != null && (!Array.isArray(data.specialPad) || data.specialPad.length)
    || data.defaultPad?.padType === 'POLY' || data.defaultPad?.padType === 'POLYGON') {
    throw new Error('自定义或分层焊盘外形无法确认');
  }
  const values = [data.defaultPad?.width, data.defaultPad?.height, data.hole?.width, data.hole?.height];
  const radius = Math.max(...values.map((value) => nonNegative(value ?? 0, '焊盘/孔尺寸'))) * mil / 2;
  if (!radius) throw new Error('焊盘缺少有效尺寸');
  return radius + Math.hypot(...xyMm(data.padOffsetX ?? 0, data.padOffsetY ?? 0));
}

function rectangularPadCornerSupport(data, center) {
  const pad = data.defaultPad;
  if (!['RECT', 'ROUNDRECT', 'ROUND_RECT'].includes(pad?.padType) || !pad.width || !pad.height) return null;
  const [hx, hy] = xyMm(pad.width / 2, pad.height / 2);
  const offset = Math.hypot(...xyMm(data.padOffsetX ?? 0, data.padOffsetY ?? 0));
  const angle = data.padAngle ?? 0;
  if (!Number.isFinite(angle) || !Number.isFinite(data.relativeAngle ?? 0)) throw new Error('焊盘角度无效');
  if (offset || data.relativeAngle) {
    // An orientation-independent bound covers variant offset/rotation combinations.
    return { core: jstsPoint(center), radius: Math.hypot(hx, hy) + offset };
  }
  const radians = (angle % 360) * Math.PI / 180;
  const cos = Math.cos(radians), sin = Math.sin(radians);
  const core = polygon([[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]].map(([x, y]) =>
    [center[0] + x * cos - y * sin, center[1] + x * sin + y * cos]));
  return { core, radius: 0 };
}

function viaSize(data) {
  const diameter = nonNegative(data.viaDiameter || data.holeDiameter, '过孔直径');
  if (nonNegative(data.holeDiameter ?? 0, '过孔钻径') > diameter) throw new Error('过孔钻径大于外径');
  return diameter * mil / 2;
}

function componentRadius(entries) {
  if (!entries) return 0.5;
  // An envelope centered on the footprint origin also covers rotation and bottom-side mirroring.
  const origin = entries.find(({ type }) => type === 'CANVAS')?.data;
  const [ox, oy] = xyMm(origin?.originX ?? 0, origin?.originY ?? 0);
  const extent = (x, y) => Math.max(Math.hypot(x - ox, y - oy), Math.hypot(x, y));
  let radius = 0.5;
  for (const record of entries) {
    const { type, data } = record;
    if (type === 'PAD' || type === 'VIA') {
      const xy = xyMm(data.centerX, data.centerY);
      const localRadius = type === 'PAD' ? padSize(data) : viaSize(data);
      if (!Number.isFinite(localRadius) || localRadius <= 0) throw new Error(`封装 ${type} ${record.id} 尺寸无效`);
      radius = Math.max(radius, extent(...xy) + localRadius);
      const corner = type === 'PAD' && rectangularPadCornerSupport(data, xy);
      if (corner) {
        for (const { x, y } of corner.core.getCoordinates()) radius = Math.max(radius, extent(x, y) + corner.radius);
      }
    } else if (strokes.has(type) || regions.has(type)) {
      const { core, radius: padding } = strokes.has(type) ? strokeShape(record) : regionShape(record);
      for (const { x, y } of core.getCoordinates()) radius = Math.max(radius, extent(x, y) + padding);
    } else if (!layerMetadata.has(type) && (isCopper(data.layerId) || (copperTypes.has(type) && !Number.isInteger(data.layerId)))) {
      throw new Error(`封装含未支持的铜图元 ${type} ${record.id}`);
    }
  }
  return radius;
}

export function boardOutline(entries, tolerance) {
  const records = outlineRecords(entries);
  if (records.some(({ type }) => !strokes.has(type) && type !== 'BOARD')) throw new Error('板框包含未支持的图元');
  const paths = records.map(strokePath);
  if (records.length === 1 && !paths[0].arcs && paths[0].points.length === 4
      && axisAlignedRectangle(paths[0].points)) paths[0].points.push(paths[0].points[0]);
  const outline = makeOutline(paths.map(({ points }) => points), tolerance);
  const edges = paths.map(({ points }, i) => ({ record: records[i],
    geometry: factory.createLineString(points.map((xy) => new Coordinate(...xy))) }));
  return { ...outline, shape: polygon(outline.points), edges, arcs: paths.reduce((sum, entry) => sum + entry.arcs, 0) };
}

export function isBoardPath({ type, data }) {
  return type === 'BOARD' || (type === 'POLY' && (data.layerId === 11 || data.type === 'BOARD'));
}

export function outlineRecords(entries) {
  return entries.filter((entry) => isBoardPath(entry) || (entry.data.layerId === 11 && !layerMetadata.has(entry.type)));
}

export function describe({ id, type, data }, center = null) {
  return { id, type, layerId: data.layerId ?? null, netName: data.netName ?? null, center_mm: center && rounded(center) };
}

export function collectObstacles({ board, footprints }, excludePadId) {
  const obstacles = [], unknownCopperPrimitives = [], holes = [];
  const footprintRefs = new Map(board.entries.filter(({ type, data }) => type === 'ATTR' && data.key === 'Footprint')
    .map(({ data }) => [data.parentId, data.value]));
  const footprintRadii = new Map(), through = new Set();
  // A cache may precede its parent. Keep the validated geometry for the obstacle pass.
  const validPourIds = new Map();
  for (const record of board.entries) {
    if (record.type !== 'POUR' || !Number.isInteger(record.data.layerId) || !isCopper(record.data.layerId)) continue;
    try {
      validPourIds.set(record.id, regionShape(record));
    } catch {
      // The normal pass below reports the invalid parent with its own ID and reason.
    }
  }

  for (const record of board.entries) {
    const { id, type, data } = record;
    let center, radius, core, spansLayers=false;
    try {
      if (isBoardPath(record)) {
        if (data.layerId != null && data.layerId !== 11) throw new Error('板框与图层标识冲突');
        continue;
      }
      if (type === 'POURED') {
        let key;
        try { if (typeof id === 'string') key = JSON.parse(id); } catch { /* unrecognized cache */ }
        if (Array.isArray(key) && key.length === 2 && key[0] === 'POURED' && validPourIds.has(key[1])
            && data.layerId == null && Array.isArray(data.pourFill)) continue;
        throw new Error(Number.isInteger(data.layerId) ? '不支持的铜层图元' : '图元缺少有效层编号');
      }
      if (type === 'PAD' || type === 'VIA') {
        center = xyMm(data.centerX, data.centerY);
        if (type === 'PAD' && data.hole) {
          const diameter = Math.max(nonNegative(data.hole.width, '孔宽'), nonNegative(data.hole.height, '孔高')) * mil;
          if (!diameter) throw new Error('孔径必须大于零');
          holes.push({ ...describe(record, center), xy: center, diameter, plated: data.plated ?? false, holeType: data.hole.holeType });
        }
        if (type === 'PAD' && id === excludePadId) continue;
        radius = type === 'PAD' ? padSize(data) : viaSize(data);
      } else if (type === 'COMPONENT') {
        center = xyMm(data.x, data.y);
        const ref = footprintRefs.get(id) ?? data.footprintUuid ?? data.footprintId ?? data.footprint ?? data.attrs?.Footprint;
        if (!footprintRadii.has(ref)) {
          const entries=footprints.get(ref);
          footprintRadii.set(ref, componentRadius(entries));
          if(entries?.some(r=>r.type==='VIA'||r.type==='PAD'&&(r.data.hole||r.data.layerId===12)))through.add(ref);
        }
        if(through.has(ref)) spansLayers=true;
        radius = footprintRadii.get(ref);
      } else if ((strokes.has(type) || regions.has(type) || copperTypes.has(type)) && !Number.isInteger(data.layerId)) {
        throw new Error('图元缺少有效层编号');
      } else if (isCopper(data.layerId) && !layerMetadata.has(type)) {
        if (strokes.has(type)) ({ core, radius } = strokeShape(record));
        else if (type === 'POUR' && validPourIds.has(id)) ({ core, radius } = validPourIds.get(id));
        else if (regions.has(type)) ({ core, radius } = regionShape(record));
        else throw new Error('不支持的铜层图元');
      } else {
        continue;
      }

      if (!core) {
        if (!Number.isFinite(radius) || radius <= 0) throw new Error('圆形图元缺少有效直径');
        core = jstsPoint(center);
      }
      let geometry = coverBuffer(core, radius);
      const corner = type === 'PAD' && rectangularPadCornerSupport(data, center);
      if (corner) geometry = UnaryUnionOp.union(factory.createMultiPolygon([geometry, coverBuffer(corner.core, corner.radius)]));
      if (geometry.isEmpty()) throw new Error('图元没有有效几何');
      const envelope = core.getEnvelopeInternal();
      center ??= [(envelope.getMinX() + envelope.getMaxX()) / 2, (envelope.getMinY() + envelope.getMaxY()) / 2];
      obstacles.push({ ...describe(record, center), geometry, core, radius,
        ...(spansLayers ? {layerId:12} : {}),
        ...(type === 'PAD' ? { plated: data.plated ?? false } : {}), ...(corner ? { corner } : {}) });
    } catch (error) {
      unknownCopperPrimitives.push({ ...describe(record, center), distance_mm: null, reason: error.message });
    }
  }
  return { obstacles, unknownCopperPrimitives, holes };
}
