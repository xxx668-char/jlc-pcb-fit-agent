import { readPatchDocument } from '../../core-geometry/src/epcb2.js';
import { round } from '../../core-geometry/src/geometry.js';
import { mil } from '../../core-geometry/src/pcb-obstacles.js';
import { extractPcbScene, pcbToCase } from '../../core-geometry/src/pcb-scene.js';

const isCopper = (id) => id === 1 || id === 2 || (id >= 15 && id <= 46);
function idPart(id) {
  try { return JSON.parse(id)?.[1]; } catch { return undefined; }
}

export function inspectBoard(text, inventory) {
  const scene = extractPcbScene(text, { full: true });
  if (!scene) throw new Error('无法读取专业版 PCB 图元');
  const { board } = readPatchDocument(text);
  const layers = new Set();
  const nets = new Set();
  const copper = new Map();
  for (const { type, id, data } of board.entries) {
    if (type === 'NET') nets.add(data.netName ?? idPart(id));
    if (type === 'LAYER') {
      const layer = data.layerId ?? idPart(id);
      if (isCopper(layer) && data.use !== false) layers.add(layer);
      continue;
    }
    if (type === 'LAYER_PHYS' || type === 'ACTIVE_LAYER') continue;
    if (isCopper(data.layerId)) layers.add(data.layerId);
    if (['POUR', 'REGION', 'FILL'].includes(type) && isCopper(data.layerId)) {
      copper.set(data.layerId, (copper.get(data.layerId) ?? 0) + 1);
    }
    nets.add(data.netName);
    nets.add(data.padNet);
  }
  const layerIds = [...layers].sort((a, b) => a - b);
  const bounds = inventory.outline?.bounds;
  const items = [];
  for (const kind of ['components', 'pads', 'vias', 'regions', 'tracks', 'outlines', 'silkscreen']) {
    for (const primitive of scene[kind]) {
      nets.add(primitive.netName);
      const points = primitive.rings?.flat() ?? primitive.points;
      let center = primitive.xy;
      if (!center && points?.length) {
        center = [0, 1].map((axis) => {
          let low = Infinity, high = -Infinity;
          for (const point of points) {
            low = Math.min(low, point[axis]);
            high = Math.max(high, point[axis]);
          }
          return round((low + high) / 2);
        });
      }
      if (center?.every(Number.isFinite)) items.push({ kind, primitive, center });
    }
  }
  const summary = {
    status: 'inspected', layerCount: layerIds.length || null, layerIds,
    outlineSizeMm: bounds ? [round(bounds[2] - bounds[0]), round(bounds[3] - bounds[1])] : null,
    components: scene.components.map(({ id, designator, footprint, xy }) => ({ id, designator, footprint, xyMm: xy })),
    nets: [...nets].filter((name) => typeof name === 'string' && name.trim()).sort(),
    mountingHoles: inventory.holes.filter((hole) => !hole.netName && !hole.plated)
      .map(({ id, center_mm, diameter, holeType }) => ({ id, xyMm: center_mm, diameterMm: round(diameter), holeType })),
    copper: { regionCount: [...copper.values()].reduce((sum, n) => sum + n, 0), byLayer: Object.fromEntries(copper),
      trackCount: scene.tracks.length, viaCount: scene.vias.length, padCount: scene.pads.length },
    unknownCopperCount: inventory.unknownCopperPrimitives.length,
  };
  return { summary, items };
}

export function focusBoard({ items }, selectors, analysis) {
  const fields = ['designator', 'netName', 'primitiveId'].filter((key) => selectors[key] !== undefined);
  const field = fields[0];
  const target = selectors[field];
  if (fields.length !== 1 || typeof target !== 'string' || !target.trim()) {
    return { status: 'rejected', reason: '请指定一个位号、网络名或图元 ID' };
  }
  const matches = items.filter(({ kind, primitive }) => {
    if (field === 'designator') return kind === 'components' && primitive.designator === target;
    return (field === 'primitiveId' ? primitive.id : primitive.netName) === target;
  });
  if (!matches.length) return { status: 'not_found', [field]: target };
  const transform = pcbToCase(analysis?.result.rules?.placement, analysis?.result.candidate?.raw_datum_xy_mm);
  const points = matches.slice(0, 100).map(({ primitive, center }) => ({
    id: primitive.id, layerId: primitive.layerId ?? 12, xy: transform(center), rawMm: center,
    rawMil: primitive.rawMil ?? primitive.rawCenterMil ?? center.map((v) => round(v / mil, 4)),
  }));
  return { status: 'focused', [field]: target, count: matches.length, xy: points[0].xy,
    primitiveIds: points.map(({ id }) => id), points };
}
