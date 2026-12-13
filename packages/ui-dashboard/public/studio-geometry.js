// All sketch coordinates are millimetres in the active assembly frame.
export const round = (x) => Number(x.toFixed(6));
export function bounds(points) {
  const limits = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    limits[0] = Math.min(limits[0], x);
    limits[1] = Math.min(limits[1], y);
    limits[2] = Math.max(limits[2], x);
    limits[3] = Math.max(limits[3], y);
  }
  return limits;
}
export function center(p) {
  if (p.xy) return p.xy;
  const [a, b, x, y] = bounds(p.points ?? p.rings?.flat() ?? []);
  return [(a + x) / 2, (b + y) / 2];
}
export function toPcb([x, y], result) {
  const pose = result?.rules?.placement ?? {};
  const [tx, ty] = pose.case_origin_mm ?? [0, 0],
    [ox, oy] = result?.candidate?.raw_datum_xy_mm ?? [0, 0];
  const a = ((pose.rotation_deg || 0) * Math.PI) / 180;
  return [
    round(ox + (x - tx) * Math.cos(a) + (y - ty) * Math.sin(a)),
    round(oy + (pose.flip_y ? -1 : 1) * ((y - ty) * Math.cos(a) - (x - tx) * Math.sin(a))),
  ];
}
export function toScene([x, y], result) {
  const pose = result?.rules?.placement ?? {},
    [tx, ty] = pose.case_origin_mm ?? [0, 0];
  const [ox, oy] = result?.candidate?.raw_datum_xy_mm ?? [0, 0],
    a = ((pose.rotation_deg || 0) * Math.PI) / 180;
  const u = x - ox,
    v = (y - oy) * (pose.flip_y ? -1 : 1);
  return [round(tx + u * Math.cos(a) - v * Math.sin(a)), round(ty + u * Math.sin(a) + v * Math.cos(a))];
}
export function snap(pt, anchors, radius, grid) {
  let best;
  for (const p of anchors) {
    const d = Math.hypot(p[0] - pt[0], p[1] - pt[1]);
    if (d < radius) {
      best = p;
      radius = d;
    }
  }
  return best ?? (grid > 0 ? pt.map((n) => round(Math.round(n / grid) * grid)) : pt);
}
export function bend(a, b, angle) {
  const dx = b[0] - a[0],
    dy = b[1] - a[1];
  if (!dx || !dy || (angle === 45 && Math.abs(dx) === Math.abs(dy))) return [b];
  const d = angle === 45 ? Math.min(Math.abs(dx), Math.abs(dy)) : 0;
  return [[round(b[0] - Math.sign(dx) * d), round(a[1] + Math.sign(dy) * d)], b];
}
export function rectangle(a, b, radius = 0) {
  const [x, y, u, v] = bounds([a, b]);
  const r = Math.min(radius, (u - x) / 2, (v - y) / 2);
  if (!r)
    return [
      [x, y],
      [u, y],
      [u, v],
      [x, v],
    ];
  return [
    [u - r, v - r],
    [x + r, v - r],
    [x + r, y + r],
    [u - r, y + r],
  ].flatMap(([cx, cy], i) =>
    Array.from({ length: 9 }, (_, j) => {
      const t = ((i + j / 8) * Math.PI) / 2;
      return [round(cx + r * Math.cos(t)), round(cy + r * Math.sin(t))];
    })
  );
}
export function history() {
  let entries = [],
    index = 0;
  return {
    add(command) {
      entries = entries.slice(0, index);
      entries.push(command);
      index++;
    },
    undo() {
      if (index) index--;
    },
    redo() {
      if (index < entries.length) index++;
    },
    clear() {
      entries = [];
      index = 0;
    },
    get commands() {
      return entries.slice(0, index);
    },
    get canRedo() {
      return index < entries.length;
    },
  };
}
export function transformScene(scene, commands) {
  if (!scene) return null;
  const moves = new Map(commands.filter((c) => c.type === 'move').map((c) => [c.id, c.target]));
  if (!moves.size) return scene;
  const delta = new Map();
  for (const c of scene.components)
    if (moves.has(c.id))
      delta.set(
        c.id,
        moves.get(c.id).map((v, i) => v - c.xy[i])
      );
  function shift(o) {
    const d = delta.get(o.componentId ?? o.id);
    const move = (p) => p.map((n, i) => round(n + d[i]));
    if (d) return { ...o, xy: move(o.xy), labelXy: o.labelXy && move(o.labelXy) };
    return moves.has(o.id) ? { ...o, xy: moves.get(o.id) } : o;
  }
  return {
    ...scene,
    components: scene.components.map(shift),
    pads: scene.pads.map(shift),
    silkscreen: scene.silkscreen.map((line) => {
      const d = delta.get(line.id?.split('_')[0]);
      return d ? { ...line, points: line.points.map((p) => p.map((v, i) => v + d[i])) } : line;
    }),
  };
}

// Project every visible type of copper onto the selected board normal. This
// quick estimate cannot authorize a write. The server always scans raw records.
export function edgeEstimate(scene, plot, edge, inset) {
  const axis = ['left', 'right'].includes(edge) ? 0 : 1,
    sign = ['left', 'bottom'].includes(edge) ? -1 : 1;
  function extreme(pts) {
    return pts.reduce((best, p) => Math.max(best, p[axis] * sign), -Infinity);
  }
  const start = extreme(plot.candidate),
    limit = start - inset;
  let max = -Infinity,
    obstacle;
  for (const o of [...scene.tracks, ...scene.regions, ...scene.pads, ...scene.vias]) {
    if (o.plated === false && !o.netName && o.holeMm) continue;
    let r = (o.widthMm ?? o.outerMm ?? 0) / 2;
    if (o.heightMm) {
      const t = ((o.angleDeg ?? 0) * Math.PI) / 180 + (axis * Math.PI) / 2;
      const a = r * Math.abs(Math.cos(t)),
        b = (o.heightMm / 2) * Math.abs(Math.sin(t));
      r = o.shape?.includes('RECT') ? a + b : Math.hypot(a, b);
    }
    const value = extreme(o.points ?? o.rings?.flat() ?? [o.xy]) + r;
    if (value > max) {
      max = value;
      obstacle = o;
    }
  }
  const wall = plot.cavity?.contour && extreme(plot.cavity.contour);
  const bb = bounds(plot.candidate);
  const line = (v) =>
    axis
      ? [
          [bb[0], sign * v],
          [bb[2], sign * v],
        ]
      : [
          [sign * v, bb[1]],
          [sign * v, bb[3]],
        ];
  return {
    obstacle,
    gap: obstacle ? round(limit - max) : null,
    wallGap: wall == null ? null : round(wall - limit),
    line: line(limit),
    wall: wall == null ? null : line(wall),
    maxTrim: obstacle ? round(start - max - 0.3) : null,
    length: bb[axis + 2] - bb[axis],
    start,
  };
}

export function routeWarnings(points, scene, layer, net, width, keepouts = []) {
  const warnings = new Set();
  function distance(p, a, b) {
    const dx = b[0] - a[0],
      dy = b[1] - a[1];
    const t = Math.min(1, Math.max(0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
  }
  const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  function inside(p, ring) {
    let hit = false;
    for (let j = 0, k = ring.length - 1; j < ring.length; k = j++) {
      const a = ring[j],
        b = ring[k];
      if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0])
        hit = !hit;
    }
    return hit;
  }
  for (const obj of [...scene.tracks, ...scene.pads, ...scene.vias, ...scene.regions, ...keepouts]) {
    if ((net && net === obj.netName) || (obj.layerId && ![layer, 12].includes(obj.layerId))) continue;
    const radius = (obj.heightMm ? Math.hypot(obj.widthMm, obj.heightMm) : (obj.widthMm ?? obj.outerMm ?? 0)) / 2;
    const clearance = 0.2 + radius + width / 2;
    const rings = obj.rings ?? [obj.points ?? [obj.xy]];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        b = points[i];
      for (const ring of rings) {
        if (
          (obj.rings && inside(a, ring)) ||
          ring.some((p, j) => {
            if (distance(p, a, b) < clearance) return true;
            if (!j && !obj.rings) return false;
            const q = ring.at(j - 1);
            return (
              distance(a, p, q) < clearance ||
              distance(b, p, q) < clearance ||
              (cross(a, b, p) * cross(a, b, q) < 0 && cross(p, q, a) * cross(p, q, b) < 0)
            );
          })
        )
          warnings.add(obj.netName || obj.id || '禁布区');
      }
    }
  }
  return [...warnings];
}

// Share layer transitions between the flat and assembly previews.
export function trackLegs(command) {
  const indices=command.viaIndices??(command.viaIndex?[command.viaIndex]:[]);
  let from=0;
  return [...indices,command.points.length-1].map((to,i)=>{
    const points=command.points.slice(from,to+1);
    from=to;
    return {points,layerId:i%2?3-command.layer:command.layer,widthMm:command.widthMm??0.2,
      via:i<indices.length?command.points[to]:null};
  });
}
