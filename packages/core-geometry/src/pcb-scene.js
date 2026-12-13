import { component3d } from './component-3d-lib.js';
import { readPatchDocument } from './epcb2.js';
import { arcBySweep, circlePoints, round } from './geometry.js';
import { mil, rectanglePath, strokePath, xyMm } from './pcb-obstacles.js';

const STROKE_TYPES = new Set(['POLY', 'LINE', 'ARC', 'CARC']);
const REGION_TYPES = new Set(['POUR', 'FILL', 'REGION']);
const SILK_LAYERS = new Set([3, 4, 13, 48, 49]);
const FP_SILK_LAYERS = new Set([3, 4, 13, 48, 49, 50, 51]);
const LAYER_META = new Set(['LAYER', 'LAYER_PHYS', 'ACTIVE_LAYER']);

const isCopperLayer = (layerId) =>
  layerId === 1 || layerId === 2 || layerId === 12 || (layerId >= 15 && layerId <= 46);

export function pcbToCase(placement = {}, origin = [0, 0]) {
  const [tx, ty] = Array.isArray(placement?.case_origin_mm) ? placement.case_origin_mm : [0, 0];
  const angle = ((placement?.rotation_deg ?? 0) * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const flip = placement?.flip_y ? -1 : 1;
  const [ox, oy] = Array.isArray(origin) ? origin : [0, 0];
  return ([px, py]) => {
    const lx = px - ox;
    const ly = (py - oy) * flip;
    return [round(tx + lx * cos - ly * sin, 4), round(ty + lx * sin + ly * cos, 4)];
  };
}

function parseRawPathMm(path) {
  if (!Array.isArray(path) || !path.length) return [];
  if (path[0] === 'R') {
    try {
      return rectanglePath(path);
    } catch {
      const [, x, y, w, h] = path;
      if ([x, y, w, h].every(Number.isFinite)) {
        return [
          [x * mil, y * mil],
          [(x + w) * mil, y * mil],
          [(x + w) * mil, (y + h) * mil],
          [x * mil, (y + h) * mil],
          [x * mil, y * mil],
        ];
      }
      return [];
    }
  }
  if (path[0] === 'CIRCLE' && path.length >= 4 && [path[1], path[2], path[3]].every(Number.isFinite)) {
    return circlePoints(xyMm(path[1], path[2]), Math.abs(path[3]) * mil);
  }
  if (!Number.isFinite(path[0]) || !Number.isFinite(path[1])) return [];
  const pts = [xyMm(path[0], path[1])];
  for (let i = 2; i < path.length; ) {
    const cmd = path[i++];
    if (cmd === 'L') {
      while (typeof path[i] === 'number' && typeof path[i + 1] === 'number') {
        pts.push(xyMm(path[i], path[i + 1]));
        i += 2;
      }
    } else if ((cmd === 'ARC' || cmd === 'CARC') && Number.isFinite(path[i]) && Number.isFinite(path[i + 1]) && Number.isFinite(path[i + 2])) {
      try {
        pts.push(...arcBySweep(pts.at(-1), xyMm(path[i + 1], path[i + 2]), path[i]).slice(1));
      } catch {
        pts.push(xyMm(path[i + 1], path[i + 2]));
      }
      i += 3;
    } else if (typeof cmd === 'number' && typeof path[i] === 'number') {
      pts.push(xyMm(cmd, path[i]));
      i += 1;
    } else {
      break;
    }
  }
  return pts;
}

function parseRecordStrokeMm(record) {
  try {
    return strokePath(record).points;
  } catch {
    if (record.type === 'BOARD') {
      const path = record.data?.path;
      return parseRawPathMm(Array.isArray(path?.[0]) ? path[0] : path);
    }
    if (record.type === 'POLY') return parseRawPathMm(record.data?.path);
    const d = record.data;
    if ([d?.startX, d?.startY, d?.endX, d?.endY].every(Number.isFinite)) {
      return [xyMm(d.startX, d.startY), xyMm(d.endX, d.endY)];
    }
    return [];
  }
}

function parseRegionRingsMm(pathField) {
  if (!Array.isArray(pathField) || !pathField.length) return [];
  const subpaths = Array.isArray(pathField[0]) ? pathField : [pathField];
  const rings = [];
  for (const sub of subpaths) {
    const pts = parseRawPathMm(sub);
    if (pts.length >= 3) rings.push(pts);
  }
  return rings;
}

function swapLayerForBottom(layerId, isBottom) {
  if (!isBottom) return layerId;
  if (layerId === 1) return 2;
  if (layerId === 2) return 1;
  if (layerId === 3) return 4;
  if (layerId === 4) return 3;
  return layerId;
}

function makeCompTransform(compData, fpCanvas) {
  const ox = Number(fpCanvas?.originX ?? 0);
  const oy = Number(fpCanvas?.originY ?? 0);
  const cx = Number(compData?.x ?? 0);
  const cy = Number(compData?.y ?? 0);
  const angleDeg = Number(compData?.angle ?? compData?.rotation ?? 0);
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const isBottom = compData?.layerId === 2;

  const localMilToBoardMil = ([fx, fy]) => {
    const dx = fx - ox;
    const dy = isBottom ? -(fy - oy) : fy - oy;
    return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
  };
  const localMmToBoardMm = ([fxMm, fyMm]) => {
    const [bxMil, byMil] = localMilToBoardMil([fxMm / mil, fyMm / mil]);
    return [bxMil * mil, byMil * mil];
  };
  return { isBottom, angleDeg, localMilToBoardMil, localMmToBoardMm };
}

function centerOfPoints(pts) {
  if (!pts.length) return [0, 0];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return [(minX + maxX) / 2, (minY + maxY) / 2];
}

export function extractPcbScene(
  epcb2Text,
  { placement = {}, candidateOriginMm = [0, 0], conflicts = [], netChanges = [], full = false, manufacturing = false } = {}
) {
  if (!epcb2Text || typeof epcb2Text !== 'string' || !/"docType"\s*:\s*"PCB"/.test(epcb2Text)) {
    return null;
  }

  try {
    const { board, footprints, devices } = readPatchDocument(epcb2Text);
    const toCase = pcbToCase(placement, candidateOriginMm);
    const placementRot = Number(placement?.rotation_deg ?? 0);

    const designators = new Map();
    const designatorCoords = new Map();
    const footprintRefs = new Map(), properties = new Map();
    const padNetMap = new Map();

    for (const rec of board.entries) {
      if (rec.type === 'ATTR' && rec.data?.parentId) {
        const {parentId,key,value} = rec.data;
        if (!properties.has(parentId)) properties.set(parentId,Object.create(null));
        properties.get(parentId)[key] = value;
        if (rec.data.key === 'Designator' && rec.data.value) {
          designators.set(rec.data.parentId, String(rec.data.value));
          if (Number.isFinite(rec.data.x) && Number.isFinite(rec.data.y)) {
            designatorCoords.set(rec.data.parentId, [rec.data.x, rec.data.y]);
          }
        } else if (rec.data.key === 'Footprint' && rec.data.value) {
          footprintRefs.set(rec.data.parentId, String(rec.data.value));
        }
      } else if (rec.type === 'PAD_NET') {
        try {
          const [, compId, pin] = JSON.parse(rec.id);
          if (compId && pin !== undefined && typeof rec.data?.padNet === 'string') {
            padNetMap.set(`${compId}:${pin}`, rec.data.padNet);
          }
        } catch {
          // ignore non-standard PAD_NET id
        }
      }
    }

    const conflictMap = new Map();
    for (const cf of conflicts ?? []) {
      if (cf?.id != null) conflictMap.set(String(cf.id), cf);
    }
    const netChangeMap = new Map();
    for (const ch of netChanges ?? []) {
      if (ch?.pin) netChangeMap.set(String(ch.pin), ch);
    }

    // Rendering clamps tiny features for visibility. Manufacturing needs the original dimensions.
    const dimensions = (d) => {
      const mm = (n) => Number.isFinite(n) ? n * mil : null;
      return {
        widthMm: mm(d.defaultPad?.width), heightMm: mm(d.defaultPad?.height),
        holeWidthMm: mm(d.hole?.width), holeHeightMm: mm(d.hole?.height),
        offsetX: mm(d.padOffsetX ?? 0), offsetY: mm(d.padOffsetY ?? 0),
        holeMm: d.hole ? mm(Math.max(d.hole.width, d.hole.height)) : 0,
        holeType: d.hole?.holeType, holeRotationDeg:d.relativeAngle??0,
      };
    };
    const tracks = [];
    const regions = [];
    const silkscreen = [];
    const pads = [];
    const vias = [];
    const components = [];
    const outlines = [];

    const MAX_TRACKS = full ? Infinity : 2000;
    const MAX_SILK = full ? Infinity : 1600;

    for (const rec of board.entries) {
      const { id, type, data } = rec;
      if (!data || LAYER_META.has(type)) continue;

      if (type === 'BOARD' || data.layerId === 11) {
        if (type === 'BOARD' && Array.isArray(data.path?.[0])) {
          parseRegionRingsMm(data.path).forEach((ring, idx) => {
            outlines.push({ id: String(id) + (idx ? ':' + idx : ''), layerId: 11, points: ring.map(toCase) });
          });
        } else if (STROKE_TYPES.has(type) || type === 'BOARD') {
          const ptsMm = parseRecordStrokeMm(rec);
          if (ptsMm.length >= 2) {
            outlines.push({
              id: String(id),
              layerId: 11,
              points: ptsMm.map(toCase),
            });
          }
        }
        continue;
      }

      if (STROKE_TYPES.has(type) && isCopperLayer(data.layerId) && tracks.length < MAX_TRACKS) {
        const ptsMm = parseRecordStrokeMm(rec);
        if (ptsMm.length >= 2) {
          const rawMidMm = centerOfPoints(ptsMm);
          const cf = conflictMap.get(String(id));
          tracks.push({
            id: String(id),
            type,
            layerId: data.layerId,
            netName: data.netName || '',
            widthMm: manufacturing ? (Number.isFinite(data.width) ? data.width * mil : null) : round(Math.max(Number(data.width ?? 6) * mil, 0.08), 4),
            points: ptsMm.map(toCase),
            rawCenterMil: [round(rawMidMm[0] / mil, 2), round(rawMidMm[1] / mil, 2)],
            isConflict: Boolean(cf),
            conflictDistanceMm: cf?.distance_mm ?? null,
          });
        }
        continue;
      }

      if (REGION_TYPES.has(type) && isCopperLayer(data.layerId)) {
        const ringsMm = parseRegionRingsMm(data.path);
        if (ringsMm.length) {
          const cf = conflictMap.get(String(id));
          regions.push({
            id: String(id),
            type,
            layerId: data.layerId,
            netName: data.netName || '',
            ...(manufacturing ? { widthMm: (data.width ?? 0) * mil } : {}),
            rings: ringsMm.map((ring) => ring.map(toCase)),
            isConflict: Boolean(cf),
            conflictDistanceMm: cf?.distance_mm ?? null,
          });
        }
        continue;
      }

      if (STROKE_TYPES.has(type) && SILK_LAYERS.has(data.layerId) && silkscreen.length < MAX_SILK) {
        const ptsMm = parseRecordStrokeMm(rec);
        if (ptsMm.length >= 2) {
          silkscreen.push({
            id: String(id),
            layerId: data.layerId,
            widthMm: manufacturing ? (Number.isFinite(data.width) ? data.width * mil : null) : round(Math.max(Number(data.width ?? 5) * mil, 0.06), 4),
            points: ptsMm.map(toCase),
          });
        }
        continue;
      }

      if (type === 'PAD' && Number.isFinite(data.centerX) && Number.isFinite(data.centerY)) {
        const rawMm = xyMm(data.centerX, data.centerY);
        const holeW = Number(data.hole?.width ?? 0);
        const holeH = Number(data.hole?.height ?? 0);
        const padW = Number(data.defaultPad?.width ?? holeW ?? 30);
        const padH = Number(data.defaultPad?.height ?? holeH ?? 30);
        const cf = conflictMap.get(String(id));
        pads.push({
          id: String(id),
          pinName: data.num ? String(data.num) : String(id),
          componentId: null,
          designator: null,
          layerId: data.layerId ?? 12,
          netName: data.netName || '',
          netChanged: null,
          xy: toCase(rawMm),
          rawMil: [round(data.centerX, 2), round(data.centerY, 2)],
          widthMm: round(Math.max(padW * mil, 0.15), 4),
          heightMm: round(Math.max(padH * mil, 0.15), 4),
          holeMm: holeW || holeH ? round(Math.max(holeW, holeH) * mil, 4) : 0,
          shape: data.defaultPad?.padType || 'ELLIPSE',
          angleDeg: round(Number(data.padAngle ?? 0) + placementRot, 2),
          locked: Boolean(data.locked), offsetPad:Boolean(data.padOffsetX || data.padOffsetY),
          plated: data.plated===true,
          ...(manufacturing ? dimensions(data) : {}),
          isConflict: Boolean(cf),
          conflictDistanceMm: cf?.distance_mm ?? null,
        });
        continue;
      }

      if (type === 'VIA' && Number.isFinite(data.centerX) && Number.isFinite(data.centerY)) {
        const rawMm = xyMm(data.centerX, data.centerY);
        const cf = conflictMap.get(String(id));
        vias.push({
          id: String(id),
          netName: data.netName || '',
          xy: toCase(rawMm),
          rawMil: [round(data.centerX, 2), round(data.centerY, 2)],
          outerMm: manufacturing ? (Number.isFinite(data.viaDiameter) ? data.viaDiameter * mil : null) : round(Math.max(Number(data.viaDiameter || data.holeDiameter || 24) * mil, 0.2), 4),
          holeMm: manufacturing ? (Number.isFinite(data.holeDiameter) ? data.holeDiameter * mil : null) : round(Math.max(Number(data.holeDiameter || 12) * mil, 0.1), 4),
          isConflict: Boolean(cf),
          conflictDistanceMm: cf?.distance_mm ?? null,
        });
        continue;
      }

      if (type === 'COMPONENT' && Number.isFinite(data.x) && Number.isFinite(data.y)) {
        const compId = String(id);
        const attr = properties.get(compId);
        const meta = devices.get(attr?.Device || data.attrs?.Device || data.deviceUuid);
        const des = designators.get(compId) || data.attrs?.Designator || data.attrs?.Name || compId.slice(0, 8);
        const labelRawMil = designatorCoords.get(compId) ?? [data.x, data.y];
        const compCf = conflictMap.get(compId);
        const fpUuid = footprintRefs.get(compId) ?? data.footprintUuid ?? data.footprintId
          ?? data.footprint ?? data.attrs?.Footprint ?? meta?.attributes?.Footprint;
        const fpEntries = fpUuid ? footprints.get(fpUuid) : null;
        components.push({
          id: compId,
          designator: des,
          ...component3d({...fpEntries?.find(e => e.type === 'META')?.data.attributes,
            ...meta?.attributes, ...data.attrs, ...attr}, fpEntries?.find(e => e.type === 'META')?.data.title ?? fpUuid ?? null),
          placementRotationDeg: placementRot, flipY:Boolean(placement.flip_y),
          modelName: data.attrs?.Name || '',
          layerId: data.layerId ?? 1,
          rawMil: [round(data.x, 2), round(data.y, 2)],
          xy: toCase(xyMm(data.x, data.y)),
          labelXy: toCase(xyMm(labelRawMil[0], labelRawMil[1])),
          angleDeg: round(Number(data.angle ?? data.rotation ?? 0), 2),
          isConflict: Boolean(compCf),
        });

        if (Array.isArray(fpEntries) && fpEntries.length) {
          const fpCanvas = fpEntries.find((e) => e.type === 'CANVAS')?.data;
          const xform = makeCompTransform(data, fpCanvas);

          for (const fRec of fpEntries) {
            const fd = fRec.data;
            if (!fd || LAYER_META.has(fRec.type)) continue;

            if (fRec.type === 'PAD' && Number.isFinite(fd.centerX) && Number.isFinite(fd.centerY)) {
              const [wxMil, wyMil] = xform.localMilToBoardMil([fd.centerX, fd.centerY]);
              const padLayer = swapLayerForBottom(fd.layerId ?? 1, xform.isBottom);
              const pinNum = fd.num != null && fd.num !== '' ? String(fd.num) : String(fRec.id);
              const pinName = designators.has(compId) ? `${designators.get(compId)}.${pinNum}` : `${des}.${pinNum}`;
              const netName = padNetMap.get(`${compId}:${pinNum}`) ?? fd.netName ?? '';
              const padId = `${compId}${fRec.id}`;
              const netChanged = netChangeMap.get(pinName) ?? null;
              const cf = conflictMap.get(padId) ?? compCf;
              const holeW = Number(fd.hole?.width ?? 0);
              const holeH = Number(fd.hole?.height ?? 0);
              const padW = Number(fd.defaultPad?.width ?? holeW ?? 30);
              const padH = Number(fd.defaultPad?.height ?? holeH ?? 30);

              pads.push({
                id: padId,
                pinName,
                componentId: compId,
                designator: des,
                layerId: padLayer,
                netName,
                netChanged,
                xy: toCase([wxMil * mil, wyMil * mil]),
                rawMil: [round(wxMil, 2), round(wyMil, 2)],
                widthMm: round(Math.max(padW * mil, 0.15), 4),
                heightMm: round(Math.max(padH * mil, 0.15), 4),
                holeMm: holeW || holeH ? round(Math.max(holeW, holeH) * mil, 4) : 0,
                shape: fd.defaultPad?.padType || 'RECT',
                angleDeg: round(
                  (xform.isBottom ? -Number(fd.padAngle ?? 0) : Number(fd.padAngle ?? 0)) +
                    xform.angleDeg +
                    placementRot,
                  2
                ),
                locked:Boolean(fd.locked), offsetPad:Boolean(fd.padOffsetX || fd.padOffsetY),
                plated: fd.hole ? fd.plated===true : fd.plated !== false,
                ...(manufacturing ? dimensions(fd) : {}),
                isConflict: Boolean(cf || netChanged),
                conflictDistanceMm: cf?.distance_mm ?? null,
              });
            } else if (
              STROKE_TYPES.has(fRec.type) &&
              FP_SILK_LAYERS.has(fd.layerId) &&
              silkscreen.length < MAX_SILK
            ) {
              const localPtsMm = parseRecordStrokeMm(fRec);
              if (localPtsMm.length >= 2) {
                silkscreen.push({
                  id: `${compId}_${fRec.id}`,
                  layerId: swapLayerForBottom(fd.layerId, xform.isBottom),
                  widthMm: manufacturing ? (Number.isFinite(fd.width) ? fd.width * mil : null) : round(Math.max(Number(fd.width ?? 4) * mil, 0.06), 4),
                  points: localPtsMm.map((pt) => toCase(xform.localMmToBoardMm(pt))),
                });
              }
            }
          }
        }
      }
    }

    const mappedConflicts = (conflicts ?? []).map((c) => {
      const rawMm = Array.isArray(c?.center_mm) ? c.center_mm : Array.isArray(c?.xy_mm) ? c.xy_mm : null;
      return {
        id: String(c?.id ?? 'CONFLICT'),
        type: c?.type ?? 'OBSTACLE',
        layerId: c?.layerId ?? null,
        netName: c?.netName || '',
        distance_mm: c?.distance_mm ?? null,
        xy: rawMm ? toCase(rawMm) : null,
        rawMm,
        rawMil: rawMm ? [round(rawMm[0] / mil, 2), round(rawMm[1] / mil, 2)] : null,
      };
    });

    return {
      pcbFrame: { origin:toCase([0,0]), rotationDeg:placementRot, flipY:Boolean(placement.flip_y) },
      tracks,
      regions,
      silkscreen,
      pads,
      vias,
      components,
      outlines,
      conflicts: mappedConflicts,
      summary: {
        trackCount: tracks.length,
        regionCount: regions.length,
        padCount: pads.length,
        viaCount: vias.length,
        componentCount: components.length,
        conflictCount: mappedConflicts.length,
      },
    };
  } catch {
    return null;
  }
}
