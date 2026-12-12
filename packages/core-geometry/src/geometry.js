import Coordinate from 'jsts/org/locationtech/jts/geom/Coordinate.js';
import GeometryFactory from 'jsts/org/locationtech/jts/geom/GeometryFactory.js';
import IsValidOp from 'jsts/org/locationtech/jts/operation/valid/IsValidOp.js';
import RelateOp from 'jsts/org/locationtech/jts/operation/relate/RelateOp.js';
import DistanceOp from 'jsts/org/locationtech/jts/operation/distance/DistanceOp.js';
import Overlay from 'jsts/org/locationtech/jts/operation/overlay/snap/SnapIfNeededOverlayOp.js';

const factory = new GeometryFactory();
const arcError = 0.002;
const turn = 2 * Math.PI;

export const round = (value, places = 6) => Number(value.toFixed(places));
export const rounded = (point) => point.map((value) => round(value));
export const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const midpoint = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

function coordinate(point) {
  if (point.length !== 2 || point.some((value) => !Number.isFinite(value))) throw new Error('含无效坐标');
  return new Coordinate(...point);
}

function ring(points) {
  const coordinates = points.map(coordinate);
  if (!coordinates[0].equals2D(coordinates.at(-1))) coordinates.push(coordinates[0]);
  return factory.createLinearRing(coordinates);
}

function polygon(points, interior = []) {
  if (points.length < 3) throw new Error('轮廓点不足');
  const geometry = factory.createPolygon(ring(points), interior.map(ring));
  if (!new IsValidOp(geometry).isValid() || geometry.getArea() <= 0) throw new Error('轮廓自交或面积无效');
  return geometry;
}

function bounds(geometry) {
  const envelope = geometry.getEnvelopeInternal();
  return [envelope.getMinX(), envelope.getMinY(), envelope.getMaxX(), envelope.getMaxY()];
}

function arcPoints(center, start, sweep, radius) {
  const step = 2 * Math.acos(Math.max(-1, 1 - arcError / radius));
  const count = Math.max(2, Math.ceil(Math.abs(sweep) / Math.min(step, Math.PI / 8)));
  if (!Number.isFinite(count) || count <= 0) throw new Error('无效圆弧');
  return Array.from({ length: count + 1 }, (_, i) => {
    const angle = start + sweep * i / count;
    return [center[0] + radius * Math.cos(angle), center[1] + radius * Math.sin(angle)];
  });
}

export function circlePoints(center, radius) {
  if (!Number.isFinite(radius) || radius <= 0) throw new Error('圆形轮廓半径无效');
  const points = arcPoints(center, 0, turn, radius);
  points[points.length - 1] = points[0];
  return points;
}

export function arcBySweep(from, to, angle) {
  const sweep = angle * Math.PI / 180;
  const chord = distance(from, to);
  if (!Number.isFinite(sweep) || !chord || !sweep || Math.abs(sweep) >= turn) throw new Error('板框圆弧角度无效');
  const offset = 0.5 / Math.tan(sweep / 2);
  const [mx, my] = midpoint(from, to);
  const center = [mx - (to[1] - from[1]) * offset, my + (to[0] - from[0]) * offset];
  const points = arcPoints(center, Math.atan2(from[1] - center[1], from[0] - center[0]), sweep, distance(from, center));
  return [from, ...points.slice(1, -1), to];
}

export function stdArc(path, unit) {
  const parts = path.match(/[MA]|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/g) ?? [];
  if (parts.length !== 11 || parts[0] !== 'M' || parts[3] !== 'A') throw new Error('标准版板框圆弧需要单个 M/A 路径');
  const from = parts.slice(1, 3).map((value) => Number(value) * unit);
  const to = parts.slice(9, 11).map((value) => Number(value) * unit);
  const [rx, ry] = parts.slice(4, 6).map((value) => Number(value) * unit);
  const [large, clockwise] = parts.slice(7, 9);
  const halfChord = distance(from, to) / 2;
  if (!halfChord || rx <= 0 || Math.abs(rx - ry) > 1e-6 || !/^[01]{2}$/.test(large + clockwise)) {
    throw new Error('标准版板框包含无效或椭圆圆弧');
  }
  const radius = Math.max(rx, halfChord);
  const minorSweep = 2 * Math.asin(Math.min(1, halfChord / radius));
  const sweep = (large === '1' ? turn - minorSweep : minorSweep) * (clockwise === '1' ? 1 : -1);
  return arcBySweep(from, to, sweep * 180 / Math.PI);
}

export function makeOutline(paths, tolerance) {
  const pending = paths.slice();
  if (!pending.length || pending.some((path) => path.length < 2)) throw new Error('找不到可用的外板框');
  const points = pending.shift().slice();
  const gaps = [];
  while (pending.length) {
    const end = points.at(-1);
    const matches = [];
    pending.forEach((path, index) => {
      if (distance(end, path[0]) <= tolerance) matches.push({ index, reverse: false });
      if (distance(end, path.at(-1)) <= tolerance) matches.push({ index, reverse: true });
    });
    if (matches.length !== 1) throw new Error('板框段有断开、分叉或多重轮廓，请核对板框和连接容差');
    const { index, reverse } = matches[0];
    const [next] = pending.splice(index, 1);
    const ordered = reverse ? next.slice().reverse() : next;
    gaps.push(distance(end, ordered[0]));
    points[points.length - 1] = midpoint(end, ordered[0]);
    points.push(...ordered.slice(1));
  }
  const closure = distance(points.at(-1), points[0]);
  if (closure > tolerance) throw new Error(`外板框开口 ${round(closure, 4)} mm，超过连接容差 ${tolerance} mm`);
  gaps.push(closure);
  points[0] = points[points.length - 1] = midpoint(points[0], points.at(-1));
  const geometry = polygon(points);
  return { points, bounds: bounds(geometry), gaps: gaps.filter((gap) => gap > 0.00001).map((gap) => round(gap)) };
}

function boardCenter(board) {
  const [x0, y0, x1, y1] = board.outline.bounds;
  return midpoint([x0, y0], [x1, y1]);
}

function place(board, placement, origin) {
  const [tx, ty] = placement.case_origin_mm;
  const angle = placement.rotation_deg * Math.PI / 180;
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  function transform([x, y]) {
    const dx = x - origin[0];
    const dy = (y - origin[1]) * (placement.flip_y ? -1 : 1);
    return [tx + dx * cosine - dy * sine, ty + dx * sine + dy * cosine];
  }
  const points = board.outline.points.map(transform);
  return { points, shape: polygon(points), origin, holes: board.holes.map((hole) => ({ ...hole, xy: transform(hole.xy) })) };
}

export function fromCaseMm([x, y], pose, origin) {
  const [tx, ty] = pose.case_origin_mm;
  const angle = pose.rotation_deg * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const dx = x - tx, dy = y - ty;
  return [origin[0] + dx * cos + dy * sin, origin[1] + (pose.flip_y ? -1 : 1) * (-dx * sin + dy * cos)];
}

export function placePair(baseline, candidate, placement) {
  const boards = [baseline, candidate];
  switch (placement.pcb_origin) {
    case 'baseline_center': {
      const origin = boardCenter(baseline);
      return boards.map((board) => place(board, placement, origin));
    }
    case 'datum_points':
      return [place(baseline, placement, placement.baseline_datum_mm), place(candidate, placement, placement.candidate_datum_mm)];
    case 'raw_origin':
      return boards.map((board) => place(board, placement, [0, 0]));
    case 'min_x_max_y':
      return boards.map((board) => place(board, placement, [board.outline.bounds[0], board.outline.bounds[3]]));
    case 'outline_center':
      return boards.map((board) => place(board, placement, boardCenter(board)));
    default:
      throw new Error('PCB 基准无效');
  }
}

export function readMesh(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.byteLength >= 84 ? view.getUint32(80, true) : -1;
  if (count > 0 && 84 + 50 * count === bytes.byteLength) {
    return function triangles(visitor) {
      for (let row = 0; row < count; row++) {
        const start = 96 + row * 50;
        const vertices = [0, 12, 24].map((offset) => [0, 4, 8].map((axis) => view.getFloat32(start + offset + axis, true)));
        visitor(vertices);
      }
    };
  }
  const content = new TextDecoder().decode(bytes).trim();
  if (!/^solid(?:\s|$)/i.test(content) || !/^endsolid(?:\s|$)/im.test(content)) throw new Error('STL 文件损坏或格式无法识别');
  const vertices = [...content.matchAll(/^\s*vertex\s+(\S+)\s+(\S+)\s+(\S+)\s*$/gim)].map((m) => m.slice(1).map(Number));
  if (!vertices.length || vertices.length % 3 || vertices.some((point) => point.some((v) => !Number.isFinite(v)))) {
    throw new Error('ASCII STL 顶点不完整');
  }
  return function triangles(visitor) {
    for (let index = 0; index < vertices.length; index += 3) visitor(vertices.slice(index, index + 3));
  };
}

export function section(visitTriangles, z) {
  const graph = new Map();
  visitTriangles((triangle) => {
    const dz = triangle.map((point) => point[2] - z);
    if (dz.every((d) => Math.abs(d) < 1e-7)) throw new Error(`Z=${z} mm 与 STL 面共面，请按装配基准微调切片高度`);
    const intersections = new Map();
    function add(point) {
      const xy = point.slice(0, 2).map((value) => round(value, 4));
      intersections.set(String(xy), xy);
    }
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3;
      if (Math.abs(dz[i]) < 1e-7) add(triangle[i]);
      if (dz[i] * dz[j] < 0 && Math.min(Math.abs(dz[i]), Math.abs(dz[j])) >= 1e-7) {
        const fraction = dz[i] / (dz[i] - dz[j]);
        add([0, 1].map((axis) => triangle[i][axis] + fraction * (triangle[j][axis] - triangle[i][axis])));
      }
    }
    if (intersections.size !== 2) return;
    const [[a, p], [b, q]] = intersections;
    if (!graph.has(a)) graph.set(a, { xy: p, neighbors: new Set() });
    if (!graph.has(b)) graph.set(b, { xy: q, neighbors: new Set() });
    graph.get(a).neighbors.add(b);
    graph.get(b).neighbors.add(a);
  });

  const pending = new Set(graph.keys());
  const loops = [];
  while (pending.size) {
    const start = pending.values().next().value;
    let at = start, previous;
    const points = [];
    do {
      const node = graph.get(at);
      if (!pending.delete(at) || node.neighbors.size !== 2) throw new Error(`Z=${z} mm 切片有开环或分支`);
      points.push(node.xy);
      const following = [...node.neighbors].find((key) => key !== previous);
      previous = at;
      at = following;
    } while (at !== start);
    loops.push({ points, shape: polygon(points) });
  }
  if (!loops.length) throw new Error(`Z=${z} mm 未切到外壳`);
  loops.sort((a, b) => b.shape.getArea() - a.shape.getArea());
  loops.forEach((loop, index) => {
    const larger = loops.slice(0, index);
    loop.parents = larger.filter((outer) => RelateOp.contains(outer.shape, loop.shape));
    if (larger.some((other) => !loop.parents.includes(other) && RelateOp.intersects(other.shape, loop.shape))) {
      throw new Error(`Z=${z} mm 切片轮廓相交`);
    }
    loop.bounds = bounds(loop.shape);
  });
  return loops;
}

export function caseHoles(loops, diameter, tolerance) {
  return loops.filter((loop) => loop.parents.length % 2 && loop.points.length >= 12)
    .map((loop) => ({ loop, center: midpoint(loop.bounds.slice(0, 2), loop.bounds.slice(2)) }))
    .filter(({ loop, center }) => loop.points.every((point) => Math.abs(2 * distance(point, center) - diameter) <= tolerance))
    .map(({ center }) => center)
    .sort(([ax, ay], [bx, by]) => ax - bx || ay - by);
}

export function cavityAt(loops, probe) {
  const point = factory.createPoint(coordinate(probe));
  if (loops.some((loop) => RelateOp.covers(loop.shape.getBoundary(), point))) throw new Error('内腔探点在轮廓边线上');
  const cavity = loops.findLast((loop) => RelateOp.contains(loop.shape, point));
  if (!cavity || cavity.parents.length % 2 !== 1) throw new Error('探点未落在外壳的封闭内腔，请核对探点与切片高度');
  const islands = loops.filter((loop) => loop.parents.at(-1) === cavity).map((loop) => loop.points);
  return { points: cavity.points, islands, shape: polygon(cavity.points, islands) };
}

export function cavityFit(board, cavity, limit) {
  const contained = RelateOp.covers(cavity, board);
  const clearance = contained ? DistanceOp.distance(cavity.getBoundary(), board) : 0;
  const outside = contained ? 0 : Overlay.difference(board, cavity).getArea();
  return { status: contained && clearance >= limit ? 'pass' : 'fail',
    clearance_mm: round(clearance, 5), outside_area_mm2: round(outside, 5), contained };
}

export { arcError, bounds, polygon };

export function axisAlignedRectangle(points) {
  const corners = points.slice(0, 4);
  const samePoint = (a, b) => a[0] === b[0] && a[1] === b[1];
  if (corners.length !== 4 || points.length > 5 || (points.length === 5 && !samePoint(points[0], points[4]))) return false;
  if (new Set(corners.map(String)).size !== 4) return false;
  return corners.every(([x, y], i) => {
    const [nextX, nextY] = corners[(i + 1) % corners.length];
    return (x === nextX) !== (y === nextY);
  });
}
