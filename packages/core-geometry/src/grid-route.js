import { readPatchDocument } from './epcb2.js';
import { boardOutline, collectObstacles } from './pcb-obstacles.js';
import { routeObstacles } from './electrical.js';
import { outlineSamplingError } from './outline-trim.js';

class Heap {
  items = [];
  push(node) {
    const a = this.items;
    let i = a.length;
    while (i && a[(i - 1) >> 1].f > node.f) {
      const parent = (i - 1) >> 1;
      a[i] = a[parent];
      i = parent;
    }
    a[i] = node;
  }
  pop() {
    const a = this.items,
      first = a[0],
      tail = a.pop();
    if (a.length) {
      let i = 0;
      while (i * 2 + 1 < a.length) {
        let j = i * 2 + 1;
        if (j + 1 < a.length && a[j + 1].f < a[j].f) j++;
        if (a[j].f >= tail.f) break;
        a[i] = a[j];
        i = j;
      }
      a[i] = tail;
    }
    return first;
  }
}
const directions = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
];
const round = (x) => +x.toFixed(5);

// Rasterize conservative, inflated envelopes. Final segments always go through exact JSTS checks.
export function gridRoute(text, scene, sketch, endLayer, deadline) {
  const doc = readPatchDocument(text);
  const { obstacles, unknownCopperPrimitives } = collectObstacles(doc);
  if (unknownCopperPrimitives.length) return;
  const outline = boardOutline(doc.board.entries, 0.02);
  const [a, b] = [sketch.points[0], sketch.points.at(-1)];
  const { layer, widthMm, padIds } = sketch;
  const env = outline.shape.getEnvelopeInternal();
  const pitch = Math.max(0.25, Math.sqrt((env.getWidth() * env.getHeight()) / 250000));
  const left = Math.floor((env.getMinX() - a[0]) / pitch),
    bottom = Math.floor((env.getMinY() - a[1]) / pitch);
  const cols = 2 + Math.ceil(env.getWidth() / pitch),
    rows = 2 + Math.ceil(env.getHeight() / pitch);
  const count = cols * rows;
  if (!Number.isSafeInteger(count) || count > 500000) return;
  const x0 = a[0] + left * pitch,
    y0 = a[1] + bottom * pitch;
  const index = (x, y) => x + cols * y;
  const start = index(-left, -bottom);
  const gx = Math.round((b[0] - x0) / pitch),
    gy = Math.round((b[1] - y0) / pitch),
    goal = index(gx, gy);
  if (gx < 0 || gy < 0 || gx >= cols || gy >= rows || goal === start) return;
  const blocked = new Uint8Array(count);
  function paint(o, mask, gap) {
    const d = o.radius + gap + 0.002;
    // Avoid blocking the entire bounding box of a diagonal or winding POLY.
    if (o.core.getGeometryType() === 'LineString') {
      const coords = o.core.getCoordinates();
      for (let k = 1; k < coords.length; k++) {
        if (performance.now() > deadline) return;
        const { x, y } = coords[k - 1],
          dx = coords[k].x - x,
          dy = coords[k].y - y;
        const span = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / pitch));
        for (let i = 0; i < span; i++) {
          if ((i & 255) === 0 && performance.now() > deadline) return;
          const u = x + (dx * i) / span,
            v = y + (dy * i) / span;
          mark(u, v, u + dx / span, v + dy / span, d, mask);
        }
      }
    } else {
      const e = o.core.getEnvelopeInternal();
      mark(e.getMinX(), e.getMinY(), e.getMaxX(), e.getMaxY(), d, mask);
    }
  }
  function mark(a, b, c, d, r, mask) {
    const x = Math.max(0, Math.ceil((Math.min(a, c) - r - x0) / pitch));
    const X = Math.min(cols - 1, Math.floor((Math.max(a, c) + r - x0) / pitch));
    const Y = Math.min(rows - 1, Math.floor((Math.max(b, d) + r - y0) / pitch));
    for (let j = Math.max(0, Math.ceil((Math.min(b, d) - r - y0) / pitch)); j <= Y; j++)
      for (let i = x; i <= X; i++) blocked[index(i, j)] |= mask;
  }
  for (const o of routeObstacles(scene, obstacles, padIds)) {
    if (performance.now() > deadline) return;
    const mask = o.type === 'VIA' || o.layerId == null || o.layerId === 12 ? 3 : o.layerId;
    if (mask > 3) continue;
    paint(o, mask, 0.2 + widthMm / 2);
    if (o.corner) paint(o.corner, mask, 0.2 + widthMm / 2);
  }
  for (const o of obstacles) {
    if (performance.now() > deadline) return;
    paint(o, 4, 0.552);
    if (o.corner) paint(o.corner, 4, 0.552);
  }
  const edge = 0.301 + outlineSamplingError(outline);
  const polygon = outline.points;
  for (let j = 0; j < rows; j++) {
    if (performance.now() > deadline) return;
    for (let i = 0; i < cols; i++) {
      if ((i & 63) === 0 && performance.now() > deadline) return;
      const x = x0 + i * pitch,
        y = y0 + j * pitch;
      let inside = false,
        min = Infinity;
      for (let k = 0, prev = polygon.length - 1; k < polygon.length; prev = k++) {
        const [u, v] = polygon[prev],
          [U, V] = polygon[k];
        if (v > y !== V > y && x < u + ((y - v) * (U - u)) / (V - v)) inside = !inside;
        const dx = U - u,
          dy = V - v;
        const t = Math.max(0, Math.min(1, ((x - u) * dx + (y - v) * dy) / (dx * dx + dy * dy || 1)));
        min = Math.min(min, (x - u - t * dx) ** 2 + (y - v - t * dy) ** 2);
      }
      if (!inside || min < (edge + widthMm / 2) ** 2) blocked[index(i, j)] |= 3;
      if (!inside || min < (edge + 0.352) ** 2) blocked[index(i, j)] |= 4;
    }
  }
  function search(limit, cutoff) {
    const heap = new Heap(),
      best = new Float64Array(count * (limit + 1)).fill(Infinity);
    function add(pos, v, g, dir, parent) {
      const key = pos + v * count;
      if (g >= best[key]) return;
      const dx = Math.abs((pos % cols) - gx),
        dy = Math.abs(Math.floor(pos / cols) - gy);
      best[key] = g;
      heap.push({
        key,
        pos,
        v,
        g,
        dir,
        parent,
        f: g + Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy) + (limit - v) * 12,
      });
    }
    add(start, 0, 0, -1, null);
    while (heap.items.length && performance.now() < cutoff) {
      const p = heap.pop();
      if (best[p.key] < p.g) continue;
      if (p.pos === goal && p.v === limit && p.dir !== 8) return p;
      const x = p.pos % cols,
        y = Math.floor(p.pos / cols),
        side = p.v % 2 ? 3 - layer : layer;
      for (let i = 0; i < 8; i++) {
        const [dx, dy] = directions[i],
          to = index(x + dx, y + dy);
        if (x + dx < 0 || x + dx >= cols || y + dy < 0 || y + dy >= rows || blocked[to] & side) continue;
        if (dx && dy && (blocked[p.pos + dx] & side || blocked[p.pos + dy * cols] & side)) continue;
        add(to, p.v, p.g + (dx && dy ? Math.SQRT2 : 1) + (p.dir !== i ? 0.4 : 0), i, p);
      }
      if (p.v < limit && p.dir !== 8 && p.pos !== start && p.pos !== goal && !blocked[p.pos])
        add(p.pos, p.v + 1, p.g + 12, 8, p);
    }
  }
  const now = performance.now();
  const end =
    (layer === endLayer && search(0, now + (deadline - now) * 0.45)) ||
    search(layer === endLayer ? 2 : 1, deadline);
  if (!end) return;
  const chain = [];
  for (let p = end; p; p = p.parent) chain.push(p);
  chain.reverse();
  const points = [a],
    viaIndices = [];
  for (let i = 1; i < chain.length; i++) {
    const { pos, dir } = chain[i];
    if (dir === 8) {
      viaIndices.push(points.length - 1);
      continue;
    }
    if (dir !== chain[i + 1]?.dir)
      points.push([round(x0 + (pos % cols) * pitch), round(y0 + Math.floor(pos / cols) * pitch)]);
  }
  const last = points.at(-1);
  const dx = b[0] - last[0],
    dy = b[1] - last[1],
    d = Math.min(Math.abs(dx), Math.abs(dy));
  if (d >= 0.01 && Math.abs(Math.abs(dx) - Math.abs(dy)) >= 0.01)
    points.push([round(last[0] + Math.sign(dx) * d), round(last[1] + Math.sign(dy) * d)]);
  if (Math.hypot(dx, dy) >= 0.01) points.push(b);
  else points[points.length - 1] = b;
  return {
    ...sketch,
    points,
    endLayer,
    viaIndices,
    viaIndex: viaIndices.length === 1 ? viaIndices[0] : undefined,
  };
}
