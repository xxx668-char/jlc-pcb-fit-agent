import { lengthMm, patchElectrical } from './electrical.js';
import { extractPcbScene } from './pcb-scene.js';

const round = (x) => Number(x.toFixed(5));
const distance = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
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
  const scene = extractPcbScene(text, { full: true });
  const selected = selectedIds.map((id) => scene?.pads.find((p) => p.id === id));
  const choices = [],
    seen = new Set();
  const deadline = performance.now() + 1800;
  let reason = '',
    tried = 0;
  function consider(s, label) {
    if (seen.has(JSON.stringify(s)) || choices.length >= 4 || tried >= 50 || performance.now() > deadline)
      return;
    seen.add(JSON.stringify(s));
    tried++;
    const checked = patchElectrical(text, s);
    if (!checked.applied) {
      reason ||= checked.reason;
      return;
    }
    if (s.type === 'track')
      label += ' · ' + lengthMm(s.points).toFixed(2) + ' mm' + (s.viaIndex ? ' · 1 个过孔' : '');
    if (s.type === 'move' && checked.lines.length) label += ' · 跟随 ' + checked.lines.length + ' 段导线';
    choices.push({ label, sketch: s });
  }
  const width = Number(
    task.match(/(?:线宽|宽度)\s*(\d+(?:\.\d+)?)\s*(?:mm|毫米)/i)?.[1] ??
      widthMm ??
      (/加宽电源|电源粗线/.test(task) ? 0.5 : 0.2),
  );
  if (mode === 'pair' || mode === 'fill') {
    const pads = selected.filter((p) => p?.netName && !p.holeMm);
    if (
      pads.length !== selectedIds.length ||
      !pads.length ||
      !pads.every((p) => p.layerId === pads[0].layerId)
    )
      return { choices, reason: '请选择同层、有网络的贴片焊盘' };
    const layer = pads[0].layerId;
    const groups = Object.values(Object.groupBy(pads, (p) => p.netName));
    if (mode === 'pair') {
      if (groups.length !== 2 || groups.some((g) => g.length !== 2))
        return { choices, reason: '线对需要两个网络，每个网络选两个焊盘' };
      const routes = groups.map((g) => {
        g.sort((p, q) => p.xy[0] - q.xy[0] || p.xy[1] - q.xy[1]);
        return {
          type: 'track',
          net: g[0].netName,
          widthMm: width,
          layer,
          padIds: g.map((p) => p.id),
          points: g.map((p) => p.xy),
        };
      });
      consider(
        { type: 'pair', layer, routes, padIds: selectedIds },
        '平行等长 · 每条 ' + lengthMm(routes[0].points).toFixed(2) + ' mm',
      );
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
    for (const [label, raw] of paths(sketch.points)) {
      const points = raw
        .map((p) => p.map(round))
        .filter((p, i, arr) => !i || distance(arr[i - 1], p) >= 0.01);
      const candidate = { ...sketch, widthMm: width, points };
      if (a.layerId === b.layerId) consider(candidate, label);
      else {
        for (let i = 1; i < points.length; i++) {
          const p = points[i - 1],
            q = points[i];
          for (const t of [0.5, 0.35, 0.65]) {
            const via = p.map((v, j) => round(v + t * (q[j] - v)));
            consider(
              { ...candidate, points: points.toSpliced(i, 0, via), viaIndex: i, endLayer: b.layerId },
              label,
            );
          }
        }
      }
    }
  }
  return { choices, reason: choices.length ? '' : reason || '没有找到可安全写入的方案', tried };
}
