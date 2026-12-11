import { analyze } from '../../packages/core-geometry/src/acceptance.js';
import { loadFile, loadFolder } from '../../packages/core-geometry/src/inputs.js';
import { offlineHtml } from '../../packages/core-geometry/src/report.js';
import { countDrcViolations } from '../../packages/eda-bridge/src/drc.js';
import { buildViolationMarkers } from '../../packages/eda-bridge/src/markers.js';

const $ = (id) => document.getElementById(id);
const edaHost = () => globalThis.eda || globalThis.parent?.eda || null;

const state = {
  oldBoards: [],
  newBoards: [],
  stlFile: null,
  extraHoles: [],
  output: null,
  markers: [],
  viewBox: { x: -10, y: -10, w: 20, h: 20 },
  fitBox: { x: -10, y: -10, w: 20, h: 20 },
};

function toast(msg) {
  const el = $('extToast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 3000);
}

function parseNums(text) {
  return text
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number);
}

function bindBoardSelector(selectEl, boards) {
  selectEl.innerHTML = boards.map((b, i) => `<option value="${i}">${b.label}${b.member ? ` (${b.member})` : ''}</option>`).join('');
  selectEl.classList.toggle('hidden', boards.length <= 1);
}

async function handleSingleFile(input, which) {
  const file = input.files?.[0];
  if (!file) return;
  try {
    const loaded = await loadFile(file);
    state[`${which}Boards`] = loaded.boards;
    $(`${which}Meta`).textContent = `${loaded.label}（${loaded.boards.length} 块 PCB）`;
    bindBoardSelector($(`${which}BoardSelect`), loaded.boards);
  } catch (err) {
    toast(`读取失败：${err.message}`);
  }
}

async function handleFolder(input, which) {
  const files = [...(input.files ?? [])];
  if (!files.length) return;
  try {
    const entries = files.map((file) => ({ file, relativePath: file.webkitRelativePath || file.name }));
    const loaded = await loadFolder(entries);
    state[`${which}Boards`] = loaded.boards;
    $(`${which}Meta`).textContent = `${loaded.label}（${loaded.boards.length} 块 PCB）`;
    bindBoardSelector($(`${which}BoardSelect`), loaded.boards);
  } catch (err) {
    toast(`读取文件夹失败：${err.message}`);
  }
}

$('oldFile').addEventListener('change', (e) => handleSingleFile(e.target, 'old'));
$('oldFolder').addEventListener('change', (e) => handleFolder(e.target, 'old'));
$('newFile').addEventListener('change', (e) => handleSingleFile(e.target, 'new'));
$('newFolder').addEventListener('change', (e) => handleFolder(e.target, 'new'));
$('stlFile').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  state.stlFile = file;
  $('stlMeta').textContent = `${file.name} (${(file.size / 1024).toFixed(1)} KB)`;
});

$('pcbOrigin').addEventListener('change', () => {
  $('datumRow').classList.toggle('hidden', $('pcbOrigin').value !== 'datum_points');
});

$('lockNets').addEventListener('change', () => {
  $('pinsWrap').classList.toggle('hidden', !$('lockNets').checked);
});

function collectRules() {
  const origin = $('pcbOrigin').value;
  const rules = {
    outline_join_tolerance_mm: Number($('joinTol').value),
    placement: {
      pcb_origin: origin,
      case_origin_mm: parseNums($('caseOrigin').value),
      rotation_deg: Number($('rotationDeg').value),
      flip_y: $('flipY').checked,
    },
    cavity: {
      slice_z_mm: parseNums($('sliceZ').value),
      probe_mm: parseNums($('probeXY').value),
      min_clearance_mm: Number($('minClearance').value),
    },
    holes: state.extraHoles,
    lock_professional_pad_nets: $('lockNets').checked,
  };
  if (origin === 'datum_points') {
    rules.placement.baseline_datum_mm = parseNums($('oldDatum').value);
    rules.placement.candidate_datum_mm = parseNums($('newDatum').value);
  }
  const pins = $('padPins').value
    .split(/[,，;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (rules.lock_professional_pad_nets && pins.length) {
    rules.pad_net_pins = pins;
  }
  return rules;
}

function applyRulesToForm(rules) {
  if (rules.outline_join_tolerance_mm != null) $('joinTol').value = rules.outline_join_tolerance_mm;
  if (rules.placement) {
    $('pcbOrigin').value = rules.placement.pcb_origin || 'baseline_center';
    $('datumRow').classList.toggle('hidden', $('pcbOrigin').value !== 'datum_points');
    if (rules.placement.baseline_datum_mm) $('oldDatum').value = rules.placement.baseline_datum_mm.join(', ');
    if (rules.placement.candidate_datum_mm) $('newDatum').value = rules.placement.candidate_datum_mm.join(', ');
    if (rules.placement.case_origin_mm) $('caseOrigin').value = rules.placement.case_origin_mm.join(', ');
    if (rules.placement.rotation_deg != null) $('rotationDeg').value = rules.placement.rotation_deg;
    $('flipY').checked = Boolean(rules.placement.flip_y);
  }
  if (rules.cavity) {
    $('sliceZ').value = (rules.cavity.slice_z_mm ?? [0]).join(', ');
    $('probeXY').value = (rules.cavity.probe_mm ?? [0, 0]).join(', ');
    $('minClearance').value = rules.cavity.min_clearance_mm ?? 0.1;
  }
  state.extraHoles = Array.isArray(rules.holes) ? rules.holes : [];
  $('lockNets').checked = Boolean(rules.lock_professional_pad_nets);
  $('pinsWrap').classList.toggle('hidden', !$('lockNets').checked);
  $('padPins').value = Array.isArray(rules.pad_net_pins) ? rules.pad_net_pins.join(', ') : '';
}

$('inputImportRules').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    applyRulesToForm(JSON.parse(await file.text()));
    toast(`已导入规则：${file.name}`);
  } catch (err) {
    toast(`规则 JSON 无效：${err.message}`);
  }
});

function saveTextFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

$('btnExportRules').addEventListener('click', () => {
  saveTextFile('fit-rules.json', JSON.stringify(collectRules(), null, 2), 'application/json');
});

// CAD SVG Render
const svg = $('extSvg');
function applyVb() {
  const { x, y, w, h } = state.viewBox;
  svg.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
}

function toPath(pts) {
  if (!pts?.length) return '';
  return pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${-y}`).join(' ') + ' Z';
}

function renderSvg(plot, passed) {
  if (!plot) return;
  $('cadPlaceholder').classList.add('hidden');
  const all = [...(plot.baseline ?? []), ...(plot.candidate ?? []), ...(plot.cavity?.contour ?? [])];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of all) {
    const sy = -y;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (sy < minY) minY = sy;
    if (sy > maxY) maxY = sy;
  }
  const pad = Math.max(maxX - minX, maxY - minY, 2) * 0.2;
  state.fitBox = { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
  state.viewBox = { ...state.fitBox };
  applyVb();

  const sw = Math.max(state.fitBox.w, state.fitBox.h) * 0.006;
  const shapes = [];
  if (plot.cavity?.contour?.length) {
    const d = [toPath(plot.cavity.contour), ...(plot.cavity.islands ?? []).map(toPath)].join(' ');
    shapes.push(`<path d="${d}" fill="rgba(56,189,248,0.1)" fill-rule="evenodd" stroke="#38BDF8" stroke-width="${sw * 1.15}" />`);
  }
  if (plot.baseline?.length) {
    shapes.push(`<path d="${toPath(plot.baseline)}" fill="none" stroke="#94A3B8" stroke-width="${sw * 0.9}" stroke-dasharray="${sw * 3} ${sw * 2}" />`);
  }
  if (plot.candidate?.length) {
    shapes.push(`<path d="${toPath(plot.candidate)}" fill="${passed ? 'rgba(16,185,129,0.15)' : 'rgba(244,63,94,0.16)'}" stroke="${passed ? '#10B981' : '#F43F5E'}" stroke-width="${sw * 1.35}" />`);
  }
  for (const h of plot.targets ?? []) {
    const [tx, ty] = h.target_xy_mm;
    shapes.push(`<circle cx="${tx}" cy="${-ty}" r="${sw * 3}" fill="none" stroke="#38BDF8" stroke-width="${sw}" />`);
    if (h.candidate_xy_mm) {
      const [cx, cy] = h.candidate_xy_mm;
      shapes.push(`<circle cx="${cx}" cy="${-cy}" r="${sw * 2}" fill="${h.status === 'pass' ? '#10B981' : '#F59E0B'}" />`);
    }
  }
  svg.innerHTML = shapes.join('');
}

$('btnZoomIn').addEventListener('click', () => {
  const vb = state.viewBox;
  state.viewBox = { x: vb.x + vb.w * 0.1, y: vb.y + vb.h * 0.1, w: vb.w * 0.8, h: vb.h * 0.8 };
  applyVb();
});
$('btnZoomOut').addEventListener('click', () => {
  const vb = state.viewBox;
  state.viewBox = { x: vb.x - vb.w * 0.125, y: vb.y - vb.h * 0.125, w: vb.w * 1.25, h: vb.h * 1.25 };
  applyVb();
});
$('btnZoomFit').addEventListener('click', () => {
  state.viewBox = { ...state.fitBox };
  applyVb();
});

$('btnAnalyze').addEventListener('click', async () => {
  const oldBoard = state.oldBoards[Number($('oldBoardSelect').value) || 0];
  const newBoard = state.newBoards[Number($('newBoardSelect').value) || 0];
  if (!oldBoard || !newBoard || !state.stlFile) {
    toast('请先选择旧版 PCB、新版 PCB 和外壳 STL');
    return;
  }
  try {
    const rules = collectRules();
    const out = await analyze(oldBoard, newBoard, state.stlFile, rules);
    state.output = out;
    const r = out.result;
    state.markers = buildViolationMarkers({ acceptanceResult: out, conflicts: [] }).markers;

    const vb = $('verdictBadge');
    vb.className = `pill ${r.status}`;
    vb.textContent = r.status.toUpperCase();

    const cavs = r.cavity_checks ?? [];
    $('mClearance').textContent = cavs.length ? `${Math.min(...cavs.map((c) => c.candidate?.clearance_mm ?? 0))} mm` : '—';
    $('mOutside').textContent = cavs.length ? `${Math.max(...cavs.map((c) => c.candidate?.outside_area_mm2 ?? 0))} mm²` : '—';
    $('mSlices').textContent = (r.stl_section_z_mm ?? []).join(', ') + ' mm';
    $('mNets').textContent = r.pad_net_check ? `${r.pad_net_check.changes?.length ?? 0} 变动` : '未锁网';

    $('detailBox').textContent = JSON.stringify(r, null, 2);
    $('btnSaveHtml').disabled = false;
    $('btnSaveJson').disabled = false;
    $('btnHighlight').disabled = state.markers.length === 0;
    renderSvg(out.plot, r.status === 'pass');
    toast(`验收完成：${r.status.toUpperCase()}`);
  } catch (err) {
    toast(`验收出错：${err.message}`);
  }
});

$('btnSaveHtml').addEventListener('click', () => {
  if (!state.output) return;
  saveTextFile('pcb-fit-report.html', offlineHtml(state.output.result), 'text/html;charset=utf-8');
});

$('btnSaveJson').addEventListener('click', () => {
  if (!state.output) return;
  saveTextFile('pcb-fit-evidence.json', JSON.stringify(state.output.result, null, 2), 'application/json');
});

// Direct JLCEDA Pro 4.1.126 Native Canvas Markers & DRC Integration
$('btnHighlight').addEventListener('click', async () => {
  const host = edaHost();
  if (!host?.dmt_EditorControl?.generateIndicatorMarkers) {
    toast('当前在独立浏览器中预览；请在嘉立创 EDA 专业版扩展内使用画布高亮');
    return;
  }
  try {
    await host.dmt_EditorControl.removeIndicatorMarkers();
    const ok = await host.dmt_EditorControl.generateIndicatorMarkers(
      state.markers,
      { r: 255, g: 60, b: 60, alpha: 1 },
      2,
      true
    );
    toast(ok ? `已在 PCB 画布高亮定位 ${state.markers.length} 处标记` : '当前画布不支持指示标记，请先切换到 PCB 标签页');
  } catch (err) {
    toast(`画布高亮失败：${err.message}`);
  }
});

$('btnClearMarkers').addEventListener('click', async () => {
  const host = edaHost();
  if (!host?.dmt_EditorControl?.removeIndicatorMarkers) {
    toast('请在嘉立创 EDA 专业版内操作');
    return;
  }
  await host.dmt_EditorControl.removeIndicatorMarkers();
  toast('已清除画布指示标记');
});

$('btnRunDrc').addEventListener('click', async () => {
  const host = edaHost();
  if (!host?.pcb_Drc?.check) {
    toast('请在嘉立创 EDA 专业版 PCB 画布中调用原生 DRC');
    return;
  }
  try {
    const passed = await host.pcb_Drc.check(true, false, false);
    const details = await host.pcb_Drc.check(true, false, true);
    const counted = countDrcViolations(details);
    const badge = $('drcBadge');
    badge.className = `pill ${passed ? 'pass' : 'fail'}`;
    badge.textContent = passed ? 'DRC 0 违例' : `DRC ${counted.totalViolations} 违例`;
    toast(passed ? '原生 PCB DRC 检查通过 (0 违例)' : `检出 ${counted.totalViolations} 项 DRC 违例`);
  } catch (err) {
    toast(`DRC 调用失败：${err.message}`);
  }
});
