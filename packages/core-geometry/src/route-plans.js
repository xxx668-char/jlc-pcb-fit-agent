import { gridRoute } from './grid-route.js';
import { trackPreview, acceptsLayer, lengthMm, patchElectrical } from './electrical.js';
import { extractPcbScene } from './pcb-scene.js';

const round = (x) => Number(x.toFixed(5));
const distance = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
// Use a common straight trunk and 45 degree fan-outs. The target spacing is
// geometric only. A stack-up and field solver would be required for impedance.
function coupled(routes, axis) {
  const normal = 1 - axis;
  const [[a, b], [c, d]] = routes.map((r) => r.points);
  const span = Math.min(b[axis], d[axis]) - Math.max(a[axis], c[axis]);
  const sign = Math.sign(c[normal] - a[normal]);
  if (!sign || sign * (d[normal] - b[normal]) <= 0 || span < 3) return;
  const gap = routes[0].widthMm + 0.25;
  const mid = (a[normal] + b[normal] + c[normal] + d[normal]) / 4;
  const start = Math.max(a[axis], c[axis]) + 0.7,
    stop = Math.min(b[axis], d[axis]) - 0.7;
  const coord = (x, y) => (axis ? [y, x] : [x, y]).map(round);
  const result = [];
  for (const [i, r] of routes.entries()) {
    const [p, q] = r.points,
      y = mid + sign * (i - 0.5) * gap;
    const enter = Math.abs(p[normal] - y),
      exit = Math.abs(q[normal] - y);
    if (stop - start - enter - exit < 1 || enter < 0.01 || exit < 0.01) return;
    result.push({
      ...r,
      points: [
        p,
        coord(start, p[normal]),
        coord(start + enter, y),
        coord(stop - exit, y),
        coord(stop, q[normal]),
        q,
      ],
    });
  }
  return result;
}
// Two 45 degree ramps add 2*(sqrt(2)-1)*amplitude. Try both sides and slide along the trunk.
function* tunePair(routes, segment = 0) {
  const lengths = routes.map((r) => lengthMm(r.points)),
    diff = Math.abs(lengths[0] - lengths[1]);
  if (diff <= 0.05) {
    yield routes;
    return;
  }
  const short = lengths[0] < lengths[1] ? 0 : 1;
  const r = routes[short],
    [a, b] = r.points.slice(segment, segment + 2),
    len = distance(a, b);
  const [dx, dy] = b.map((v, i) => (v - a[i]) / len);
  const other = routes[1 - short].points[segment];
  const away = Math.sign((other[0] - a[0]) * dy - (other[1] - a[1]) * dx) || 1;
  const total = diff / (2 * (Math.SQRT2 - 1)),
    flat = Math.max(0.5, r.widthMm + 0.25);
  for (const waves of [1, 2, 3, 4]) {
    const amp = total / waves,
      run = 2 * total + (2 * waves - 1) * flat;
    if (len - run < 0.4) break;
    for (const fraction of [0.5, 0.25, 0.75, 0.1, 0.9])
      for (const sign of [away, -away]) {
        let u = (len - run) * fraction;
        const pt = (at, h) => [round(a[0] + dx * at - dy * h * sign), round(a[1] + dy * at + dx * h * sign)];
        const points = r.points.slice(0, segment + 1);
        for (let i = 0; i < waves; i++) {
          points.push(pt(u, 0), pt(u + amp, amp), pt(u + amp + flat, amp), pt(u + 2 * amp + flat, 0));
          u += 2 * amp + 2 * flat;
        }
        points.push(...r.points.slice(segment + 1));
        yield routes.with(short, { ...r, points, tuned: true });
      }
  }
}
function* paths(points) {
  const a = points[0],
    b = points.at(-1);
  const [x, y] = a,
    [X, Y] = b;
  const diagonal = Math.min(Math.abs(X - x), Math.abs(Y - y));
  const dx = Math.sign(X - x) * diagonal,
    dy = Math.sign(Y - y) * diagonal;
  yield ['模型建议', points];
  yield ['直连', [a, b]];
  yield ['斜角', [a, [x + dx, y + dy], b]];
  yield ['斜角', [a, [X - dx, Y - dy], b]];
  yield ['折线', [a, [x, Y], b]];
  yield ['折线', [a, [X, y], b]];
  for (const offset of [0.35, 0.75, 1.2, 2, 4, 8, 16]) {
    for (const k of [Math.min(y, Y) - offset, Math.max(y, Y) + offset])
      yield ['绕开障碍', [a, [x, k], [X, k], b]];
    for (const k of [Math.min(x, X) - offset, Math.max(x, X) + offset])
      yield ['绕开障碍', [a, [k, y], [k, Y], b]];
  }
}
// Only replay candidates on in-memory copies. A passing preview never bypasses the transaction.
export function planCopper(text, { sketch, selectedIds = [], task = '', widthMm, mode }) {
  const preview = trackPreview(text);
  const scene = extractPcbScene(text, { full: true });
  const selected = selectedIds.map((id) => scene?.pads.find((p) => p.id === id));
  const choices = [],
    seen = new Set();
  const deadline = performance.now() + 1800;
  let reason = '',
    tried = 0;
  function consider(s, label) {
    if (seen.has(JSON.stringify(s)) || choices.length >= 4 || tried >= 55 || performance.now() > deadline)
      return;
    seen.add(JSON.stringify(s));
    tried++;
    const checked = s.type === 'track' ? preview(s) : patchElectrical(text, s);
    if (!checked.applied) {
      reason ||= checked.reason;
      return;
    }
    if (s.type === 'track')
      label +=
        ' · ' +
        lengthMm(s.points).toFixed(2) +
        ' mm' +
        (checked.vias.length ? ' · ' + checked.vias.length + ' 个过孔' : '');
    if (s.type === 'move' && checked.lines.length) label += ' · 跟随 ' + checked.lines.length + ' 段导线';
    if (s.type === 'pair') {
      const { lengthsMm, deltaLengthMm } = checked;
      s = { ...s, lengthsMm, deltaLengthMm };
      label +=
        ' · ' +
        lengthsMm.map((n) => n.toFixed(3)).join(' / ') +
        ' mm · 差 ' +
        deltaLengthMm.toFixed(3) +
        ' mm，仅几何等长，未核算阻抗';
    }
    choices.push({ label, sketch: s });
  }
  const width = Number(
    task.match(/(?:线宽|宽度)\s*(\d+(?:\.\d+)?)\s*(?:mm|毫米)/i)?.[1] ??
      widthMm ??
      (/加宽电源|电源粗线/.test(task) ? 0.5 : 0.2),
  );
  if (mode === 'pair' || mode === 'fill') {
    const pads = selected.filter((p) => p?.netName && (mode === 'pair' || !p.holeMm));
    const layer = [1, 2].find((l) => pads.every((p) => acceptsLayer(p, l)));
    if (pads.length !== selectedIds.length || !pads.length || !layer)
      return { choices, reason: '请选择能在同一铜层布线的有网焊盘' };

    const groups = Object.values(Object.groupBy(pads, (p) => p.netName));
    if (mode === 'pair') {
      if (groups.length !== 2 || groups.some((g) => g.length !== 2))
        return { choices, reason: '线对需要两个网络，每个网络选两个焊盘' };
      const [x, y] = groups[0][0].xy.map((v, i) => Math.abs(v - groups[0][1].xy[i]));
      const axis = x >= y ? 0 : 1;
      const routes = groups.map((g) => {
        g.sort((p, q) => p.xy[axis] - q.xy[axis] || p.xy[1 - axis] - q.xy[1 - axis]);
        return {
          type: 'track',
          net: g[0].netName,
          widthMm: width,
          layer,
          padIds: g.map((p) => p.id),
          points: g.map((p) => p.xy),
        };
      });
      for (const base of [coupled(routes, axis), routes]) {
        if (!base) continue;
        for (const pair of tunePair(base, base === routes ? 0 : 2)) {
          consider(
            { type: 'pair', layer, routes: pair, padIds: selectedIds },
            (base === routes ? '' : '耦合段间隙 0.25 mm · ') +
              (pair.some((r) => r.tuned) ? '45° 蛇形等长' : '平行等长'),
          );
          if (choices.length || performance.now() > deadline) break;
        }
        if (choices.length || performance.now() > deadline) break;
      }
      if (!choices.length) reason ||= '没有可容纳蛇形补偿的安全平行直段';
    } else {
      if (groups.length !== 1 || pads.length < 2) return { choices, reason: '铜区至少需要两个同网焊盘' };
      const extent = (i, sign) =>
        sign * Math.max(...pads.map((p) => sign * p.xy[i] + Math.hypot(p.widthMm, p.heightMm) / 2 + 0.05));
      const [x, y, X, Y] = [extent(0, -1), extent(1, -1), extent(0, 1), extent(1, 1)];
      consider(
        {
          type: 'fill',
          layer,
          net: pads[0].netName,
          padIds: selectedIds,
          points: [
            [x, y],
            [X, y],
            [X, Y],
            [x, Y],
          ].map((p) => p.map(round)),
        },
        '实心铜区',
      );
    }
  } else if (sketch?.type === 'move') {
    consider({ ...sketch, follow: !/不跟随|不动线/.test(task) }, '移动到目标坐标');
  } else if (sketch?.type === 'track') {
    const [a, b] = sketch.padIds.map((id) => scene.pads.find((p) => p.id === id));
    if (!a || !b) return { choices, reason: '端点已变化' };
    const layer = sketch.layer === 12 ? (b.layerId === 2 ? 2 : 1) : sketch.layer;
    const endLayer = acceptsLayer(b, layer) ? layer : b.layerId;
    if (!acceptsLayer(a, layer) || !acceptsLayer(b, endLayer)) return { choices, reason: '焊盘不可布线' };
    const base = { ...sketch, layer, widthMm: width, viaIndex: undefined, viaIndices: undefined, endLayer };
    for (const [label, raw] of paths(sketch.points)) {
      if (tried >= 38 || choices.length >= 4 || performance.now() > deadline - 850) break;
      const points = raw
        .map((p) => p.map(round))
        .filter((p, i, arr) => !i || distance(arr[i - 1], p) >= 0.01);
      const candidate = { ...base, points };
      if (layer === endLayer) consider(candidate, label);
      else {
        for (let i = 1; i < points.length; i++) {
          const p = points[i - 1],
            q = points[i];
          for (const t of [0.5, 0.35, 0.65]) {
            const via = p.map((v, j) => round(v + t * (q[j] - v)));
            consider(
              { ...candidate, points: points.toSpliced(i, 0, via), viaIndex: i, viaIndices: [i], endLayer },
              label,
            );
          }
        }
      }
    }
    if (!choices.length && performance.now() < deadline && width >= 0.15 && width <= 2) {
      try {
        const grid = gridRoute(text, scene, { ...base, points: [a.xy, b.xy] }, endLayer, deadline - 50);
        if (grid) consider(grid, 'A* 绕开障碍');
      } catch (error) {
        reason ||= error.message;
      }
      if (performance.now() >= deadline - 50) reason = '布线搜索超时，未获得已验证路径';
    }
  }
  return { choices, reason: choices.length ? '' : reason || '没有找到可安全写入的方案', tried };
}
