import DistanceOp from 'jsts/org/locationtech/jts/operation/distance/DistanceOp.js';
import RelateOp from 'jsts/org/locationtech/jts/operation/relate/RelateOp.js';
import { arcError, axisAlignedRectangle, bounds, cavityAt, placePair, polygon, readMesh, section } from './geometry.js';
import { readBoard } from './inputs.js';
import { boardOutline, mil, outlineRecords, quarterTurn, rotateQuarter, strokePath } from './pcb-obstacles.js';

export const numericalTolerance = 1e-10;
export const unsupportedOutline = '当前仅对轴对齐矩形板框外扩边开放自动内缩，异形/圆弧板框请走人工 ECO';
export const sideNames = ['minX', 'minY', 'maxX', 'maxY'];

export function rectangleShape([x0, y0, x1, y1]) {
  return polygon([[x0, y0], [x1, y0], [x1, y1], [x0, y1]]);
}

export function trimOutline(entries) {
  const records = outlineRecords(entries);
  const isPoly = records.length === 1 && records[0].type === 'POLY';
  const isLines = records.length === 4 && records.every(({ type }) => type === 'LINE');
  if (!isPoly && !isLines) throw new Error(unsupportedOutline);
  try {
    const outline = boardOutline(entries, 0);
    if (!outline.arcs && axisAlignedRectangle(outline.points)) return { records, outline, holes: [] };
  } catch {
    throw new Error(unsupportedOutline);
  }
  throw new Error(unsupportedOutline);
}

const translate = (bounds, offset) => bounds.map((value, index) => value + offset[index % 2]);
const intersect = (a, b) => a.map((value, index) => index < 2 ? Math.max(value, b[index]) : Math.min(value, b[index]));
const positiveArea = ([x0, y0, x1, y1]) => x0 < x1 && y0 < y1;

function preciseFit(shape, cavity, limit) {
  return RelateOp.covers(cavity, shape)
    && DistanceOp.distance(cavity.getBoundary(), shape) + numericalTolerance >= limit;
}

function symmetric(rectangle) {
  const halfX = Math.min(-rectangle[0], rectangle[2]);
  const halfY = Math.min(-rectangle[1], rectangle[3]);
  return [-halfX, -halfY, halfX, halfY];
}

function expandInside(seed, outer, groups, fits) {
  let rectangle = seed;
  for (const group of groups) {
    const expand = (fraction) => rectangle.map((value, index) =>
      group.includes(index) ? value + (outer[index] - value) * fraction : value);
    if (fits(expand(1))) {
      rectangle = expand(1);
      continue;
    }
    let low = 0, high = 1;
    for (let step = 0; step < 48; step++) {
      const mid = (low + high) / 2;
      if (fits(expand(mid))) low = mid;
      else high = mid;
    }
    rectangle = expand(low);
  }
  return rectangle;
}

function obstacleSeed(clipped, before, origin, parts, clearance, placement) {
  const [x0, y0, x1, y1] = clipped;
  const middle = [(x0 + x1) / 2, (y0 + y1) / 2];
  const at = placement === 'min_x_max_y' ? [before[0], before[3]] : middle;
  const small = mil / 1e6;
  const seed = parts.reduce((envelope, { core, radius }) => bounds(core).map((value, index) => {
    const pad = radius + clearance;
    const coordinate = value - origin[index % 2] + (index < 2 ? -pad : pad);
    return index < 2 ? Math.min(envelope[index], coordinate) : Math.max(envelope[index], coordinate);
  }), parts.length ? [Infinity, Infinity, -Infinity, -Infinity] : [at[0], at[1], at[0], at[1]])
    .map((value, index) => value + (index < 2 ? -small : small));

  if (placement === 'outline_center') {
    const hx = Math.max(-seed[0], seed[2]), hy = Math.max(-seed[1], seed[3]);
    return intersect(clipped, [-hx, -hy, hx, hy]);
  }
  if (placement === 'min_x_max_y') {
    seed[0] = before[0];
    seed[3] = before[3];
  }
  return intersect(clipped, seed);
}

export function selectTrimBounds(original, baselineBoard, rules, shellBytes, extraMargin, obstacleParts, minCopper) {
  const { placement, cavity } = rules;
  const turns = quarterTurn(placement.rotation_deg);
  if (!cavity) throw new Error('板框内缩需要内腔切片规则');
  const baseline = baselineBoard.outline ? baselineBoard : readBoard(baselineBoard, rules.outline_join_tolerance_mm);
  const [oldPlaced, newPlaced] = placePair(baseline, original, placement);
  const relative = (rectangle, origin) => translate(rectangle, origin.map((value) => -value));
  const before = relative(original.outline.bounds, newPlaced.origin);
  const limit = cavity.min_clearance_mm + extraMargin;
  const bytes = ArrayBuffer.isView(shellBytes)
    ? new Uint8Array(shellBytes.buffer, shellBytes.byteOffset, shellBytes.byteLength) : new Uint8Array(shellBytes);
  const mesh = readMesh(bytes);
  const [tx, ty] = placement.case_origin_mm;
  const inverse = ([x, y]) => {
    const [dx, dy] = rotateQuarter([x - tx, y - ty], (4 - turns) % 4);
    return [dx, placement.flip_y ? -dy : dy];
  };
  const slices = cavity.slice_z_mm.map((z) => {
    const cut = cavityAt(section(mesh, z), cavity.probe_mm);
    return { z, world: cut.shape, local: polygon(cut.points.map(inverse), cut.islands.map((ring) => ring.map(inverse))) };
  });
  const fits = (rectangle) => {
    if (!positiveArea(rectangle)) return false;
    const shape = rectangleShape(rectangle);
    return slices.every(({ local }) => preciseFit(shape, local, limit));
  };
  let clipped = slices.reduce((result, { local }) => intersect(result,
    bounds(local).map((value, index) => value + (index < 2 ? limit : -limit))), before);

  let groups = [[0], [1], [2], [3]];
  if (placement.pcb_origin === 'outline_center') {
    clipped = symmetric(clipped);
    groups = [[0, 2], [1, 3]];
  } else if (placement.pcb_origin === 'min_x_max_y') {
    clipped[0] = before[0];
    clipped[3] = before[3];
    groups = [[1], [2]];
  }

  if (!positiveArea(clipped)) throw new Error('内腔余量不足以保留有效矩形板框');
  if (!fits(clipped)) {
    let seed = intersect(clipped, relative(baseline.outline.bounds, oldPlaced.origin));
    if (placement.pcb_origin === 'outline_center') seed = symmetric(seed);
    if (!fits(seed)) seed = obstacleSeed(clipped, before, newPlaced.origin, obstacleParts, minCopper, placement.pcb_origin);
    if (!fits(seed)) throw new Error('所选切片无法确认同时满足内腔余量与图元保留范围的安全矩形，请走人工 ECO');
    // Each expansion is monotone. The seed anchors the rectangle in the installed portion of the cavity.
    clipped = expandInside(seed, clipped, groups, fits);
  }
  const selected = translate(clipped, newPlaced.origin).map((value, index) => {
    const unchanged = original.outline.bounds[index];
    if (Math.abs(value - unchanged) <= numericalTolerance) return unchanged;
    // Round modified edges inward so serialized mil coordinates cannot eat into the required clearance.
    return (index < 2 ? Math.ceil(value / mil * 1e6) : Math.floor(value / mil * 1e6)) / 1e6 * mil;
  });
  if (!positiveArea(selected)) throw new Error('内腔余量不足以保留有效矩形板框');
  return { selected, slices, baseline, limit };
}

export function verifyTrim(before, after, plan, placement) {
  if (after.outline.bounds.some((value, index) =>
    index < 2 ? value < before[index] - numericalTolerance : value > before[index] + numericalTolerance)) {
    throw new Error('修补后的板框存在外扩');
  }
  const [, placed] = placePair(plan.baseline, after, placement);
  return plan.slices.filter(({ world }) => !preciseFit(placed.shape, world, plan.limit))
    .map(({ z, world }) => ({
      type: 'CAVITY_SLICE', z_mm: z, distance_mm: RelateOp.covers(world, placed.shape)
        ? DistanceOp.distance(world.getBoundary(), placed.shape) : 0,
    }));
}

const coordFields = ['startX', 'startY', 'endX', 'endY'];
const inMil = (value) => Number((value / mil).toPrecision(16));

export function outlineCoordinateChanges(record, before, after) {
  const replacePoint = (point) => point.map((value, axis) => after[value === before[axis] ? axis : axis + 2]);
  const diff = (original, desired) => desired.flatMap((value, index) =>
    Math.abs(value * mil - original[index] * mil) <= numericalTolerance ? [] : [[index, value]]);
  const { points } = strokePath(record);
  if (record.type === 'LINE') {
    const original = coordFields.map((field) => record.data[field]);
    const desired = points.flatMap(replacePoint).map(inMil);
    return Object.fromEntries(diff(original, desired).map(([index, value]) => [coordFields[index], value]));
  }
  const { path } = record.data;
  if (path[0] === 'R') {
    const [start, alongX, , alongY] = points.map(replacePoint);
    const undo = (point) => rotateQuarter([point[0] - start[0], point[1] - start[1]],
      (4 - quarterTurn(path[5] ?? 0)) % 4);
    const desired = [...start, undo(alongX)[0], undo(alongY)[1]].map(inMil);
    return { path: new Map(diff(path.slice(1, 5), desired).map(([index, value]) => [index + 1, value])) };
  }
  const desired = points.flatMap(replacePoint).map(inMil);
  const coordinateSlots = path.flatMap((value, index) => typeof value === 'number' ? [index] : []);
  return { path: new Map(diff(coordinateSlots.map((index) => path[index]), desired)
    .map(([index, value]) => [coordinateSlots[index], value])) };
}

export function obstacleOutlineClearance(obstacle, rectangle, boundary) {
  const [x0, y0, x1, y1] = bounds(obstacle.core);
  const margin = Math.min(x0 - rectangle[0], y0 - rectangle[1], rectangle[2] - x1, rectangle[3] - y1) - obstacle.radius;
  return { margin, distance: margin >= 0 ? margin : Math.max(0, DistanceOp.distance(boundary, obstacle.core) - obstacle.radius) };
}

export function outlineSamplingError(outline) {
  return outline.arcs ? arcError : 0;
}
