const mmPerMil = 0.0254;
const isXy = (xy) => Array.isArray(xy) && xy.length === 2 && xy.every(Number.isFinite);
const toMil = (value) => value / mmPerMil;

function caseToPcb(placement, origin) {
  const [tx, ty] = placement.case_origin_mm ?? [0, 0];
  const angle = (placement.rotation_deg ?? 0) * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  return ([x, y]) => {
    const dx = x - tx, dy = y - ty;
    const localY = -dx * sin + dy * cos;
    return [origin[0] + dx * cos + dy * sin, origin[1] + (placement.flip_y ? -localY : localY)];
  };
}

function rectangle(points) {
  if (!points.length) return null;
  const [left, bottom, right, top] = points.reduce(([x0, y0, x1, y1], [x, y]) =>
    [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)],
  [Infinity, Infinity, -Infinity, -Infinity]).map(toMil);
  return { type: 'rectangle', left, right, top, bottom };
}

function outlineMarker(plot, candidate, placement, origin, toPcb) {
  const points = plot?.candidate?.filter(isXy) ?? [];
  if (points.length) return rectangle(points.map(toPcb));
  const size = candidate?.outline_size_mm;
  if (!isXy(size)) return null;
  const [x, y] = origin;
  const [width, height] = size;
  if (placement.pcb_origin === 'outline_center') {
    return rectangle([[x - width / 2, y - height / 2], [x + width / 2, y + height / 2]]);
  }
  if (placement.pcb_origin === 'min_x_max_y') return rectangle([[x, y - height], [x + width, y]]);
  return null;
}

function point(xy, radius) {
  const [x, y] = xy.map(toMil);
  return radius === undefined ? { type: 'point', x, y } : { type: 'circle', x, y, r: toMil(radius) };
}

export function buildViolationMarkers({ acceptanceResult, conflicts = [], placement, candidateOriginMm } = {}) {
  const result = acceptanceResult?.result ?? acceptanceResult;
  const alignment = placement ?? result?.rules?.placement ?? {};
  const datum = candidateOriginMm ?? result?.candidate?.raw_datum_xy_mm ?? alignment.candidate_datum_mm;
  const origin = datum ?? [0, 0];
  const toPcb = caseToPcb(alignment, origin);
  const markers = [];
  const metadata = [];

  function add(marker, evidence) {
    metadata.push({ markerIndex: marker ? markers.length : null, ...evidence });
    if (marker) markers.push(marker);
  }

  for (const check of result?.hole_checks ?? []) {
    for (const measurement of check.measurements ?? []) {
      if (measurement.status !== 'fail') continue;
      const radius = check.pcb_diameter_mm > 0 ? check.pcb_diameter_mm / 2 : 0.5;
      const evidence = { rule: check.name, holeId: measurement.nearest_candidate_id, offset_mm: measurement.offset_mm };
      if (isXy(measurement.target_xy_mm)) {
        add(point(toPcb(measurement.target_xy_mm), radius), { kind: 'hole-target', ...evidence });
      }
      if (isXy(measurement.candidate_xy_mm)) {
        add(point(toPcb(measurement.candidate_xy_mm)), { kind: 'hole-candidate', ...evidence });
      }
    }
  }

  for (const { z_mm, candidate, minimum_clearance_mm } of result?.cavity_checks ?? []) {
    if (candidate?.status !== 'fail' && candidate?.contained !== false && !(candidate?.outside_area_mm2 > 0)) continue;
    const outline = outlineMarker(acceptanceResult?.plot, result.candidate, alignment, origin, toPcb);
    const datumMarker = isXy(datum) ? point(datum) : null;
    add(outline ?? datumMarker, {
      kind: 'board-outline', z_mm, outside_area_mm2: candidate.outside_area_mm2,
      clearance_mm: candidate.clearance_mm, minimum_clearance_mm,
      location: outline ? 'outline-bounds' : datumMarker ? 'pcb-datum' : null,
    });
  }

  // Patcher conflicts already use the candidate PCB's original coordinate system.
  for (const conflict of conflicts) {
    const xy = isXy(conflict.center_mm) ? conflict.center_mm : conflict.xy_mm;
    add(isXy(xy) ? point(xy, 0.3) : null, {
      kind: 'copper-conflict', id: conflict.id, type: conflict.type,
      netName: conflict.netName, distance_mm: conflict.distance_mm,
    });
  }
  return { markers, metadata };
}

export async function highlightOnOpenCanvas(client, sessionId, markers, {
  pcbUuid, tabId, color = { r: 255, g: 60, b: 60, alpha: 1 }, lineWidth = 2, zoom = true, clearFirst = true,
} = {}) {
  if (!Array.isArray(markers)) throw new TypeError('Canvas markers must be an array');
  // Keep the shapes in the code file so large marker sets also fit the Windows argument limit.
  const config = JSON.stringify({ markers, pcbUuid, tabId, color, lineWidth, zoom, clearFirst });
  return client.invoke(sessionId, `
    const { markers, pcbUuid, tabId, color, lineWidth, zoom, clearFirst } = ${config};
    const editor = eda.dmt_EditorControl;
    let targetTab = tabId;
    if (!targetTab && pcbUuid) {
      targetTab = await editor.openDocument(pcbUuid);
      if (!targetTab || await editor.waitForDocumentReady(targetTab, 15000) !== true) {
        throw new Error('PCB document is not ready: ' + pcbUuid);
      }
    }
    const cleared = clearFirst ? await editor.removeIndicatorMarkers(targetTab) : false;
    const marked = markers.length ? await editor.generateIndicatorMarkers(markers, color, lineWidth, zoom, targetTab) : false;
    return { marked, cleared, tabId: targetTab ?? null };
  `);
}

export async function clearCanvasMarkers(client, sessionId, { tabId } = {}) {
  return client.invoke(sessionId, `
    const tabId = ${JSON.stringify(tabId) ?? 'undefined'};
    const cleared = await eda.dmt_EditorControl.removeIndicatorMarkers(tabId);
    return { cleared, tabId: tabId ?? null };
  `);
}
