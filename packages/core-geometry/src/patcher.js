import DistanceOp from 'jsts/org/locationtech/jts/operation/distance/DistanceOp.js';
import RelateOp from 'jsts/org/locationtech/jts/operation/relate/RelateOp.js';
import { validateRules } from './acceptance.js';
import { readPatchDocument, replaceRecordArrayField, updateRecord } from './epcb2.js';
import { round, rounded } from './geometry.js';
import { boardOutline, collectObstacles, describe, jstsPoint, mil, nonNegative, xyMm } from './pcb-obstacles.js';
import {
  numericalTolerance, obstacleOutlineClearance, outlineCoordinateChanges, outlineSamplingError,
  polygonClearance, rectangleShape, selectEdgeTrim, selectTrimBounds, selectTrimPolygon, sideNames, trimOutline, verifyTrim,
} from './outline-trim.js';

const unknownReason = '存在无法确认几何的铜层或器件图元，请人工复核 ECO';
const refusal = (reason, conflicts = []) => ({ safe: false, applied: false, reason, conflicts });
const below = (distance, limit) => distance + numericalTolerance < limit;
const clearanceParts = (obstacle) => obstacle.corner ? [obstacle, obstacle.corner] : [obstacle];
const errorMessage = (error) => error instanceof Error ? error.message : String(error);

export function scanPcbObstacles(epcb2Text, { excludePadId, outlineJoinToleranceMm = 0.02 } = {}) {
  const document = readPatchDocument(epcb2Text);
  const tolerance = nonNegative(outlineJoinToleranceMm, '板框连接容差');
  let outline = null;
  try {
    outline = boardOutline(document.board.entries, tolerance);
  } catch {
    // The obstacle inventory stays available for ECO even if the board outline is unusable.
  }
  return { ...collectObstacles(document, excludePadId), outline };
}

function obstacleEvidence({ id, type, layerId, netName, center_mm }, distance) {
  return { id, type, layerId, netName, distance_mm: round(distance), center_mm };
}

function moveHole(epcb2Text, holeId, targetXyMm, minCopper, minEdge, tolerance, directed) {
  nonNegative(minCopper, '最小铜距');
  nonNegative(minEdge, '最小板边净距');
  nonNegative(tolerance, '板框连接容差');
  if (!Array.isArray(targetXyMm) || targetXyMm.length !== 2 || !Number.isFinite(targetXyMm[0]) || !Number.isFinite(targetXyMm[1])) {
    throw new Error('目标坐标须为两个有限毫米数值');
  }

  const document = readPatchDocument(epcb2Text);
  const hole = document.board.entries.find(({ type, id }) => type === 'PAD' && id === holeId);
  const data = hole?.data;
  if (directed && (data?.plated !== false || data.locked || data.padOffsetX || data.padOffsetY)) {
    return refusal('定向移孔仅支持明确标记为非金属化、未锁定且无偏心的安装孔');
  }
  if (typeof holeId !== 'string' || !holeId || !data || data.plated || (data.netName != null && data.netName !== '')
    || data.hole?.holeType !== 'ROUND' || !Number.isFinite(data.hole.width) || !Number.isFinite(data.hole.height)
    || data.hole.width <= 0 || data.hole.height <= 0 || Math.abs(data.hole.width - data.hole.height) > 1e-5) {
    return refusal('指定编号必须是有效、无网络的非金属化圆孔 PAD', hole ? [{ ...describe(hole), distance_mm: null }] : []);
  }

  const scan = collectObstacles(document, holeId);
  if (scan.unknownCopperPrimitives.length) return refusal(unknownReason, scan.unknownCopperPrimitives);
  const outline = boardOutline(document.board.entries, tolerance);
  const encoded = targetXyMm.map((value) => (value / mil).toFixed(6));
  const target = xyMm(...encoded.map(Number));
  if (encoded.some((value) => !/^-?\d+\.\d{6}$/.test(value))) throw new Error('目标坐标超出可写入范围');
  if (directed && Math.hypot(target[0] - data.centerX * mil, target[1] - data.centerY * mil) < mil / 1e6) {
    return refusal('安装孔已在目标坐标，无需改动');
  }
  const point = jstsPoint(target);
  const radius = Math.max(data.hole.width, data.hole.height) * mil / 2;
  const edge = DistanceOp.distance(outline.shape.getBoundary(), point) - radius - outlineSamplingError(outline);
  const outside = !RelateOp.contains(outline.shape, point) || edge <= numericalTolerance;
  const conflicts = [];
  if (outside || below(edge, minEdge)) {
    const edges = outline.edges.map(({ record, geometry }) => ({
      record, gap: DistanceOp.distance(geometry, point) - radius - outlineSamplingError(outline),
    }));
    const nearest = Math.min(...edges.map(({ gap }) => gap));
    for (const { record, gap } of edges) {
      if (gap <= Math.max(minEdge, nearest) + tolerance) conflicts.push(obstacleEvidence(describe(record), Math.max(0, gap)));
    }
  }
  let copper = Infinity;
  for (const obstacle of scan.obstacles) {
    const gap = Math.min(...clearanceParts(obstacle).map((part) => DistanceOp.distance(point, part.core) - radius - part.radius));
    copper = Math.min(copper, gap);
    if (below(gap, minCopper)) conflicts.push(obstacleEvidence(obstacle, Math.max(0, gap)));
  }
  if (conflicts.length) return refusal('目标孔与板边、铜箔、孔或器件的净距不足', conflicts);

  updateRecord(document.lines, hole, { centerX: encoded[0], centerY: encoded[1] });
  return { safe: true, applied: true, before_xy_mm: rounded(xyMm(data.centerX, data.centerY)), after_xy_mm: rounded(target),
    min_observed_copper_clearance_mm: Number.isFinite(copper) ? round(Math.max(0, copper)) : null,
    min_observed_edge_clearance_mm: round(Math.max(0, edge)), patchedText: document.lines.join('') };
}

export function patchMoveNpthHole({ epcb2Text, holeId, targetXyMm, directed = false, minCopperClearanceMm = 0.3,
  minEdgeClearanceMm = 0.3, outlineJoinToleranceMm = 0.02 } = {}) {
  try {
    return { holeId, ...moveHole(epcb2Text, holeId, targetXyMm, minCopperClearanceMm, minEdgeClearanceMm, outlineJoinToleranceMm, directed) };
  } catch (error) {
    return { holeId, ...refusal(errorMessage(error)) };
  }
}

function trimBoard(epcb2Text, rules, shellBytes, baselineBoard, minCopper, extraMargin, edgeTrim) {
  nonNegative(minCopper, '最小铜距');
  nonNegative(extraMargin, '附加内腔余量');
  const document = readPatchDocument(epcb2Text);
  const original = trimOutline(document.board.entries);
  const validated = validateRules(rules);
  const scan = collectObstacles(document);
  if (scan.unknownCopperPrimitives.length) return refusal(unknownReason, scan.unknownCopperPrimitives);
  const before = original.outline.bounds;
  if (edgeTrim && original.records.some(({ data }) => data.locked)) return refusal('板框已锁定');
  let plan = edgeTrim && selectEdgeTrim(original, baselineBoard, validated, shellBytes, edgeTrim);
  // Imported BOARD records wrap their single contour in an array. trimOutline rejects multiple rings.
  const [first] = original.records;
  const nested = first.type === 'BOARD' && Array.isArray(first.data.path[0]);
  if (original.isPolygon) {
    plan ||= selectTrimPolygon(original, baselineBoard, validated, shellBytes, extraMargin);
    if (plan.path) replaceRecordArrayField(document.lines, first, 'path', JSON.stringify(nested ? [plan.path] : plan.path));
  } else {
    plan ||= selectTrimBounds(original, baselineBoard, validated, shellBytes, extraMargin, scan.obstacles.flatMap(clearanceParts), minCopper);
    for (const record of original.records) {
      if (nested) {
        const path = [...record.data.path[0]];
        const changes = outlineCoordinateChanges({ ...record, data: { ...record.data, path } }, before, plan.selected);
        for (const [slot, value] of changes.path) path[slot] = value;
        if (changes.path.size) replaceRecordArrayField(document.lines, record, 'path', JSON.stringify([path]));
      } else {
        updateRecord(document.lines, record, outlineCoordinateChanges(record, before, plan.selected));
      }
    }
  }
  const patchedText = document.lines.join('');
  const after = patchedText === epcb2Text ? original : trimOutline(readPatchDocument(patchedText).board.entries);
  const cavityConflicts = verifyTrim(original, after, plan, validated.placement);
  if (cavityConflicts.length) return refusal('候选板框未满足所有内腔切片的余量，请走人工 ECO', cavityConflicts);

  const nextBounds = after.outline.bounds;
  if (edgeTrim && (patchedText === epcb2Text || nextBounds.some((value, i) => Math.abs(value - plan.selected[i]) > 1e-6))) {
    return refusal('无法仅按指定边和指定距离内缩');
  }
  const boundary = (original.isPolygon ? after.outline.shape : rectangleShape(nextBounds)).getBoundary();
  const conflicts = [];
  const insufficient = (margin) => original.isPolygon ? margin < minCopper : below(margin, minCopper);
  // Every valid PAD drill is enclosed by the corresponding pad obstacle, including slots and plated holes.
  for (const obstacle of scan.obstacles) {
    const checks = clearanceParts(obstacle).map((part) => original.isPolygon
      ? polygonClearance(part, after.outline.shape, boundary)
      : obstacleOutlineClearance(part, nextBounds, boundary));
    if (checks.some(({ margin }) => margin <= numericalTolerance || insufficient(margin))) {
      conflicts.push(obstacleEvidence(obstacle, Math.min(...checks.map(({ distance }) => distance))));
    }
  }
  if (conflicts.length) return refusal('新板边会裁切图元或使板边净距不足', conflicts);

  const trimmed_sides = Object.fromEntries(sideNames.flatMap((side, index) => {
    const trim = Math.abs(before[index] - nextBounds[index]);
    return trim > numericalTolerance ? [[side, round(trim, 8)]] : [];
  }));
  return { safe: true, applied: patchedText !== epcb2Text,
    ...(original.isPolygon ? { outline_kind: 'polygon' } : {}), before_bounds_mm: rounded(before),
    after_bounds_mm: rounded(nextBounds), trimmed_sides, patchedText };
}

export function patchTrimAxisAlignedOutline({ epcb2Text, rules, shellBytes, baselineBoard, edgeTrim,
  minCopperClearanceMm = 0.3, extraMarginMm = 0.02 } = {}) {
  try {
    return trimBoard(epcb2Text, rules, shellBytes, baselineBoard, minCopperClearanceMm, extraMarginMm, edgeTrim);
  } catch (error) {
    return refusal(errorMessage(error));
  }
}

export { patchTrimAxisAlignedOutline as patchTrimOutline };
