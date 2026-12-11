const messages = { pass: '通过', fail: '未通过', unknown: '无法判定' };
const anchors = {
  baseline_center: '固定在旧版板框中心', datum_points: '分别指定同一装配基准点', raw_origin: '固定在 PCB 文件原点',
  outline_center: '各版独立按板框中心对齐', min_x_max_y: '各版独立按板框角点对齐',
};
const escape = (value) => String(value ?? '—').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
const fixed = (value, digits = 3) => Number.isFinite(value) ? value.toFixed(digits) : '—';
const point = (xy) => xy ? `(${xy.map((coordinate) => fixed(coordinate)).join(', ')})` : '—';
const status = (value) => `<b class="${value in messages ? value : 'unknown'}">${messages[value] ?? '无法判定'}</b>`;
const numeric = (text) => `<span class="number">${escape(text)}</span>`;

function table(heading, rows) {
  return `<div class="table-scroll"><table><thead><tr>${heading.map((cell) => `<th scope="col">${escape(cell)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

function boardRows(result) {
  if (!result.baseline || !result.candidate) return '';
  return `<section class="report-part"><h3>参与验收的板页</h3>${table(['版本', '板页', '板框 / mm', 'PCB 源基准 XY / mm', '已连接接缝 / mm'], [
    ['旧版', result.baseline], ['新版', result.candidate],
  ].map(([name, board]) => [escape(name), `${escape(board.source)}<br>${escape(board.board)}`,
    numeric(board.outline_size_mm.map((n) => fixed(n, 2)).join(' × ')),
    numeric(point(board.raw_datum_xy_mm)),
    numeric(board.outline_join_gaps_mm.length ? board.outline_join_gaps_mm.map((n) => fixed(n)).join(', ') : '—')]))}</section>`;
}

function cavityRows(rows) {
  if (!rows?.length) return '';
  return `<section class="report-part"><h3>所选截面的内腔余量</h3>${table(['Z / mm', '旧板 / mm', '新板 / mm', '限值 / mm', '结论'], rows.map((row) => {
    if (row.error) return [numeric(row.z_mm), '—', '—', '—', `${status(row.status)}<br>${escape(row.error)}`];
    const value = (fit) => fit.contained ? numeric(fixed(fit.clearance_mm)) : `越界 ${numeric(fixed(fit.outside_area_mm2))} mm²`;
    return [numeric(row.z_mm), value(row.baseline), value(row.candidate), numeric(fixed(row.minimum_clearance_mm)), status(row.status)];
  }))}</section>`;
}

function holeRows(rows) {
  if (!rows?.length) return '';
  return rows.map((row) => {
    const detail = row.error ? `<p>${escape(row.error)}</p>` : `<p>直径 ${numeric(fixed(row.pcb_diameter_mm, 2))} mm · 新板 ${row.candidate_count} / ${row.expected_count} 孔${row.position_limit_mm === undefined ? '' : ` · 偏移限值 ${numeric(fixed(row.position_limit_mm))} mm`}</p>`;
    const measures = row.measurements?.length ? table(['目标 XY / mm', '新孔 XY / mm', '偏移 / mm', '结论'], row.measurements.map((item) => [
      numeric(point(item.target_xy_mm)), `${numeric(point(item.candidate_xy_mm))}<br>${escape(item.nearest_candidate_id)}`,
      numeric(fixed(item.offset_mm)), status(item.status),
    ])) : '';
    const height = row.z_mm === undefined ? '' : `<p>外壳孔位截面 Z = ${numeric(row.z_mm)} mm</p>`;
    return `<section class="report-part"><h3>${escape(row.name)} ${status(row.status)}</h3>${height}${detail}${measures}</section>`;
  }).join('');
}

function netRows(nets) {
  if (!nets) return '';
  const scope = nets.scope === 'selected' ? '指定引脚' : '全板引脚';
  const details = nets.error ? `<p>${escape(nets.error)}</p>` : `<p>核对 ${nets.checked} 个焊盘引脚</p>`;
  const missing = nets.missing_baseline_pins?.length ? `<p>旧板未找到 ${escape(nets.missing_baseline_pins.join('、'))}</p>` : '';
  const net = (name) => name === null ? '缺少此引脚' : name || '未连接';
  const changes = nets.changes?.length ? table(['焊盘', '旧网络', '新网络'], nets.changes.map((item) => [item.pin, net(item.before), net(item.after)].map(escape))) : '';
  return `<section class="report-part"><h3>焊盘网络 · ${scope} ${status(nets.status)}</h3>${details}${missing}${changes}</section>`;
}

function evidence(result, expanded) {
  const pose = result.rules?.placement;
  const position = pose ? `<p>${escape(anchors[pose.pcb_origin])}。外壳落点 ${numeric(point(pose.case_origin_mm))} mm，逆时针旋转 ${numeric(pose.rotation_deg)}°，${pose.flip_y ? '反转 Y' : '保持 Y 方向'}。</p>` : '';
  const files = [
    ['旧版 PCB', result.baseline?.source_sha256, result.baseline?.member],
    ['新版 PCB', result.candidate?.source_sha256, result.candidate?.member],
    ['外壳 STL', result.case_sha256, result.case_file],
  ].filter(([, hash]) => hash).map(([name, hash, member]) => `<p class="report-small">${escape(name)} ${member ? escape(member) : ''}<br><span class="hash">${escape(hash)}</span></p>`).join('');
  return `<details${expanded ? ' open' : ''}><summary>坐标基准和输入 SHA-256</summary>${position}${files}<p class="report-small">${escape(result.generated_at)}</p></details>`;
}

export function renderReport(result, expanded = false) {
  const heights = result.stl_section_z_mm?.length ? `<p>所选 STL 截面 Z = ${numeric(result.stl_section_z_mm.join(', '))} mm</p>` : '';
  return `<div class="verdict ${result.status in messages ? result.status : 'unknown'}"><h3>所选截面与规则 · ${messages[result.status] ?? '无法判定'}</h3>
    <p>${escape(result.case_file)}</p>${heights}${result.error ? `<p>${escape(result.error)}</p>` : ''}</div>
    ${boardRows(result)}${cavityRows(result.cavity_checks)}${holeRows(result.hole_checks)}${netRows(result.pad_net_check)}${evidence(result, expanded)}`;
}

export function offlineHtml(result, snapshot) {
  const image = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(snapshot ?? '')
    ? `<figure><img src="${snapshot}" alt="新旧 PCB 板框、外壳或孔位"><figcaption>蓝线为新板，绿虚线为旧板，橙线为内腔。</figcaption></figure>` : '';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PCB 改版装配验收报告</title><style>
:root{font:14px/1.6 system-ui,sans-serif;color:#182d34;background:#f4f8f6}body{margin:28px auto;padding:0 16px;max-width:960px}
h1,h2,h3,p{margin:0}h1{font-size:24px;margin:0 0 12px}h3{font-size:15px;margin:0 0 4px}.report-part,details{margin-top:15px}
.verdict{border-left:4px solid;padding:8px 11px;background:#fff}.pass{color:#16634f}.fail{color:#932f2f}.unknown{color:#80501a}
.table-scroll{overflow:auto}table{width:100%;border-collapse:collapse;background:#fff}td,th{padding:6px 8px;text-align:left;border-bottom:1px solid #ceddd7;vertical-align:top}
.number,.hash{font-family:Consolas,monospace}.report-small,.hash{overflow-wrap:anywhere}.report-small{margin-top:6px}
figure{margin:0 0 12px}img{display:block;width:min(100%,660px);border:1px solid #becfc9}figcaption{margin-top:5px;color:#52666a}
footer{margin-top:16px;color:#52666a}@media print{body{background:#fff}.report-part{break-inside:avoid}}
</style></head><body><h1>PCB 改版装配验收报告</h1>${image}${renderReport(result, true)}
<footer>计算基于所选 STL 截面、PCB 外板框与已配置的规则。整机干涉和实物装配需另行核验。</footer></body></html>`;
}

export function drawPlot(canvas, plot) {
  const width = Math.max(1, canvas.clientWidth), height = Math.max(1, canvas.clientHeight);
  const density = Math.max(1, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * density);
  canvas.height = Math.round(height * density);
  const ctx = canvas.getContext('2d');
  ctx.scale(density, density);
  ctx.fillStyle = '#edf5f1';
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = '#dce9e3';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 12; x < width; x += 20) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, height); }
  for (let y = 12; y < height; y += 20) { ctx.moveTo(0, y + 0.5); ctx.lineTo(width, y + 0.5); }
  ctx.stroke();
  if (!plot) {
    ctx.fillStyle = '#52666a';
    ctx.font = '13px "Microsoft YaHei UI", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('装配俯视预览', width / 2, height / 2);
    return;
  }
  const points = [...plot.baseline, ...plot.candidate, ...(plot.cavity?.contour ?? []),
    ...plot.targets.flatMap((target) => [target.target_xy_mm, target.candidate_xy_mm].filter(Boolean))];
  const extents = points.reduce(([xmin, ymin, xmax, ymax], [x, y]) =>
    [Math.min(xmin, x), Math.min(ymin, y), Math.max(xmax, x), Math.max(ymax, y)], [Infinity, Infinity, -Infinity, -Infinity]);
  const [xmin, ymin, xmax, ymax] = extents;
  const scale = Math.min((width - 48) / Math.max(1, xmax - xmin), (height - 43) / Math.max(1, ymax - ymin));
  const px = (x) => width / 2 + (x - (xmin + xmax) / 2) * scale;
  const py = (y) => height / 2 - (y - (ymin + ymax) / 2) * scale;
  function outline(path, color, dash) {
    ctx.beginPath();
    path.forEach(([x, y], i) => { if (i) ctx.lineTo(px(x), py(y)); else ctx.moveTo(px(x), py(y)); });
    ctx.closePath();
    ctx.lineWidth = 1.55;
    ctx.strokeStyle = color;
    ctx.setLineDash(dash);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (plot.cavity) {
    outline(plot.cavity.contour, '#a65e1f', []);
    plot.cavity.islands.forEach((path) => outline(path, '#a65e1f', [3, 2]));
  }
  outline(plot.baseline, '#16634f', [5, 3]);
  outline(plot.candidate, '#184ec1', []);
  plot.targets.forEach((item) => {
    const [x, y] = item.target_xy_mm;
    ctx.strokeStyle = item.status === 'fail' ? '#932f2f' : '#16634f';
    ctx.lineWidth = 1.35;
    ctx.beginPath();
    ctx.arc(px(x), py(y), 3.2, 0, 2 * Math.PI);
    ctx.stroke();
    if (item.candidate_xy_mm) {
      ctx.beginPath();
      ctx.moveTo(px(x), py(y));
      ctx.lineTo(px(item.candidate_xy_mm[0]), py(item.candidate_xy_mm[1]));
      ctx.stroke();
    }
  });
  ctx.fillStyle = '#52666a';
  ctx.font = '11px "Cascadia Mono", Consolas, monospace';
  const bar = [50, 20, 10, 5, 2, 1].find((length) => length * scale <= width / 4) ?? 1;
  ctx.fillRect(9, height - 12, bar * scale, 2);
  ctx.fillText(`${bar} mm`, 9, height - 16);
}
