import { analyze } from '../../packages/core-geometry/src/acceptance.js';
import { loadFile, loadFolder } from '../../packages/core-geometry/src/inputs.js';
import { offlineHtml } from '../../packages/core-geometry/src/report.js';
import { countDrcViolations } from '../../packages/eda-bridge/src/drc.js';
import { buildViolationMarkers } from '../../packages/eda-bridge/src/markers.js';

const $ = (id) => document.getElementById(id);
const edaHost = () => globalThis.eda || null;

const state = {
  oldBoards: [],
  newBoards: [],
  stlFile: null,
  holeRules: [],
  output: null,
  markers: [],
  focusPoint: null,
  viewBox: { x: -10, y: -10, w: 20, h: 20 },
  fitBox: { x: -10, y: -10, w: 20, h: 20 },
  dragging: false,
  dragStart: null,
};

function toast(msg) {
  const el = $('extToast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function parseNums(text) {
  return text
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(Number);
}

// Tabs
document.querySelectorAll('.ext-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.ext-tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.ext-pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
    $('btnCopyJson').classList.toggle('hidden', btn.dataset.tab !== 'raw' || !state.output);
  });
});

$('btnCopyJson').addEventListener('click', async () => {
  if (!state.output) return;
  try {
    await navigator.clipboard.writeText(JSON.stringify(state.output.result, null, 2));
    toast('已复制 JSON 验收证据到剪贴板');
  } catch {
    toast('复制失败，请手动在下方全选复制');
  }
});

function bindBoardSelector(selectEl, boards) {
  selectEl.innerHTML = boards.map((b, i) => `<option value="${i}">${escapeHtml(b.label)}${b.member ? ` (${escapeHtml(b.member)})` : ''}</option>`).join('');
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

// Visual Circular Hole Rules Editor
function renderHoleRules() {
  $('holeRuleCount').textContent = String(state.holeRules.length);
  const box = $('holeRulesContainer');
  if (!state.holeRules.length) {
    box.innerHTML = '<div class="file-meta">暂无圆孔规则（点击右上角「+ 添加圆孔规则」或导入规则 JSON）</div>';
    return;
  }
  box.innerHTML = '';
  state.holeRules.forEach((rule, idx) => {
    const card = document.createElement('div');
    card.className = 'hole-rule-card';
    const isCase = rule.reference === 'case';
    const isCount = rule.reference === 'count';
    card.innerHTML = `
      <div class="hole-rule-top">
        <input data-field="name" type="text" value="${escapeHtml(rule.name || `安装孔组 ${idx + 1}`)}" placeholder="规则名称" />
        <button type="button" class="del-btn">删除</button>
      </div>
      <div class="grid-2">
        <label><span>对位基准</span>
          <select data-field="reference" class="select">
            <option value="baseline"${rule.reference === 'baseline' ? ' selected' : ''}>旧板孔位 (baseline)</option>
            <option value="case"${isCase ? ' selected' : ''}>外壳圆孔 (case)</option>
            <option value="count"${isCount ? ' selected' : ''}>仅核对孔数 (count)</option>
          </select>
        </label>
        <label><span>期望孔数</span><input data-field="count" type="number" min="1" step="1" value="${rule.count ?? 4}" /></label>
      </div>
      <div class="grid-3">
        <label><span>PCB 孔径(mm)</span><input data-field="pcb_diameter_mm" type="number" step="0.05" value="${rule.pcb_diameter_mm ?? 3.0}" /></label>
        <label><span>孔径容差</span><input data-field="diameter_tolerance_mm" type="number" step="0.01" value="${rule.diameter_tolerance_mm ?? 0.1}" /></label>
        <label class="${isCount ? 'hidden' : ''}"><span>孔位容差</span><input data-field="position_tolerance_mm" type="number" step="0.01" value="${rule.position_tolerance_mm ?? 0.15}" /></label>
      </div>
      <div class="grid-2 ${isCase ? '' : 'hidden'}">
        <label><span>外壳孔径(mm)</span><input data-field="case_diameter_mm" type="number" step="0.05" value="${rule.case_diameter_mm ?? 3.0}" /></label>
        <label><span>外壳切片 Z(mm)</span><input data-field="slice_z_mm" type="number" step="0.1" value="${rule.slice_z_mm ?? 0}" /></label>
      </div>
    `;
    card.querySelector('.del-btn').addEventListener('click', () => {
      state.holeRules.splice(idx, 1);
      renderHoleRules();
    });
    card.querySelectorAll('[data-field]').forEach((el) => {
      el.addEventListener('change', () => {
        const key = el.dataset.field;
        if (key === 'name' || key === 'reference') {
          rule[key] = el.value;
          if (key === 'reference') {
            if (rule.reference === 'case') {
              rule.case_diameter_mm ??= rule.pcb_diameter_mm ?? 3.0;
              rule.slice_z_mm ??= 0;
            }
            if (rule.reference !== 'count') rule.position_tolerance_mm ??= 0.15;
            renderHoleRules();
          }
        } else {
          rule[key] = Number(el.value);
        }
      });
    });
    box.appendChild(card);
  });
}

$('btnAddHoleRule').addEventListener('click', () => {
  state.holeRules.push({
    name: `安装孔组 ${state.holeRules.length + 1}`,
    reference: 'baseline',
    count: 4,
    pcb_diameter_mm: 3.0,
    diameter_tolerance_mm: 0.1,
    position_tolerance_mm: 0.15,
  });
  renderHoleRules();
});

renderHoleRules();

function collectRules() {
  const origin = $('pcbOrigin').value;
  const holes = state.holeRules.map((r) => {
    const out = {
      name: r.name,
      reference: r.reference,
      count: Number(r.count),
      pcb_diameter_mm: Number(r.pcb_diameter_mm),
      diameter_tolerance_mm: Number(r.diameter_tolerance_mm),
    };
    if (r.reference !== 'count') out.position_tolerance_mm = Number(r.position_tolerance_mm ?? 0.15);
    if (r.reference === 'case') {
      out.case_diameter_mm = Number(r.case_diameter_mm ?? r.pcb_diameter_mm);
      out.slice_z_mm = Number(r.slice_z_mm ?? 0);
    }
    return out;
  });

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
    holes,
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
  state.holeRules = Array.isArray(rules.holes) ? structuredClone(rules.holes) : [];
  renderHoleRules();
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

async function saveOutputFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const host = edaHost();
  if (host?.sys_FileSystem?.saveFile) {
    try {
      await host.sys_FileSystem.saveFile(blob, filename);
      toast(`已保存：${filename}`);
      return;
    } catch {
      // fall through to standard browser download
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

$('btnExportRules').addEventListener('click', () => {
  saveOutputFile('fit-rules.json', JSON.stringify(collectRules(), null, 2), 'application/json');
});

// Interactive CAD SVG Viewport (Wheel Zoom + Drag Pan + Dynamic Scale Bar + Focus Reticle)
const svg = $('extSvg');

function updateScaleBar() {
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !state.viewBox.w) return;
  const pxPerMm = rect.width / state.viewBox.w;
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50];
  let chosen = steps[0];
  for (const s of steps) {
    if (s * pxPerMm >= 32 && s * pxPerMm <= 110) { chosen = s; break; }
    if (s * pxPerMm < 110) chosen = s;
  }
  $('extScaleLine').style.width = `${Math.max(22, Math.min(110, Math.round(chosen * pxPerMm)))}px`;
  $('extScaleLabel').textContent = `${chosen} mm`;
}

function applyVb() {
  const { x, y, w, h } = state.viewBox;
  svg.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
  updateScaleBar();
}

function clientToSvg(evt) {
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: 0, y: 0 };
  return {
    x: state.viewBox.x + ((evt.clientX - rect.left) / rect.width) * state.viewBox.w,
    y: state.viewBox.y + ((evt.clientY - rect.top) / rect.height) * state.viewBox.h,
  };
}

function zoomBy(factor, cx = null, cy = null) {
  const vb = state.viewBox;
  const mx = cx ?? vb.x + vb.w / 2;
  const my = cy ?? vb.y + vb.h / 2;
  const nw = vb.w * factor;
  const nh = vb.h * factor;
  state.viewBox = {
    x: mx - ((mx - vb.x) / vb.w) * nw,
    y: my - ((my - vb.y) / vb.h) * nh,
    w: nw,
    h: nh,
  };
  applyVb();
}

svg.addEventListener('wheel', (evt) => {
  evt.preventDefault();
  const pt = clientToSvg(evt);
  zoomBy(evt.deltaY > 0 ? 1.15 : 0.87, pt.x, pt.y);
});

svg.addEventListener('pointerdown', (evt) => {
  state.dragging = true;
  state.dragStart = { clientX: evt.clientX, clientY: evt.clientY, vb: { ...state.viewBox } };
  svg.setPointerCapture(evt.pointerId);
});

svg.addEventListener('pointermove', (evt) => {
  const pt = clientToSvg(evt);
  $('extCursor').textContent = `X: ${pt.x.toFixed(3)} · Y: ${(-pt.y).toFixed(3)} mm`;
  if (!state.dragging || !state.dragStart) return;
  const rect = svg.getBoundingClientRect();
  const dx = ((evt.clientX - state.dragStart.clientX) / rect.width) * state.dragStart.vb.w;
  const dy = ((evt.clientY - state.dragStart.clientY) / rect.height) * state.dragStart.vb.h;
  state.viewBox = {
    x: state.dragStart.vb.x - dx,
    y: state.dragStart.vb.y - dy,
    w: state.dragStart.vb.w,
    h: state.dragStart.vb.h,
  };
  applyVb();
});

svg.addEventListener('pointerup', () => {
  state.dragging = false;
  state.dragStart = null;
});

function toPath(pts) {
  if (!pts?.length) return '';
  return pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${-y}`).join(' ') + ' Z';
}

function renderSvg(resetZoom = false) {
  const out = state.output;
  const plot = out?.plot;
  if (!plot) return;
  $('cadPlaceholder').classList.add('hidden');
  if (resetZoom) {
    const all = [...(plot.baseline ?? []), ...(plot.candidate ?? []), ...(plot.cavity?.contour ?? [])];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [x, y] of all) {
      const sy = -y;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }
    const pad = Math.max(maxX - minX, maxY - minY, 2) * 0.22;
    state.fitBox = { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
    state.viewBox = { ...state.fitBox };
    applyVb();
  }

  const r = out.result;
  if (r?.baseline?.outline_size_mm && r?.candidate?.outline_size_mm) {
    $('extDimHud').classList.remove('hidden');
    $('extDimHud').textContent = `旧板 ${r.baseline.outline_size_mm[0]}×${r.baseline.outline_size_mm[1]} mm → 新板 ${r.candidate.outline_size_mm[0]}×${r.candidate.outline_size_mm[1]} mm`;
  }

  const passed = r?.status === 'pass';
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
    shapes.push(`<circle cx="${tx}" cy="${-ty}" r="${sw * 3.2}" fill="none" stroke="#38BDF8" stroke-width="${sw}" />`);
    if (h.candidate_xy_mm) {
      const [cx, cy] = h.candidate_xy_mm;
      shapes.push(`<circle cx="${cx}" cy="${-cy}" r="${sw * 2.1}" fill="${h.status === 'pass' ? '#10B981' : '#F59E0B'}" />`);
      if (h.status !== 'pass') {
        shapes.push(`<line x1="${tx}" y1="${-ty}" x2="${cx}" y2="${-cy}" stroke="#F59E0B" stroke-width="${sw}" stroke-dasharray="${sw * 2} ${sw}" />`);
      }
    }
  }
  if (state.focusPoint) {
    const [fx, fy] = state.focusPoint;
    const rr = sw * 6;
    shapes.push(`<circle cx="${fx}" cy="${-fy}" r="${rr}" fill="none" stroke="#38BDF8" stroke-width="${sw * 1.2}" stroke-dasharray="${sw * 3} ${sw * 2}" />`);
  }
  svg.innerHTML = shapes.join('');
}

function focusViewOn(xy) {
  if (!Array.isArray(xy) || xy.length < 2) return;
  state.focusPoint = xy;
  const span = Math.max(Math.min(state.fitBox.w, state.fitBox.h) * 0.45, 2.5);
  state.viewBox = { x: xy[0] - span / 2, y: -xy[1] - span / 2, w: span, h: span };
  renderSvg(false);
  applyVb();
}

$('btnZoomIn').addEventListener('click', () => zoomBy(0.8));
$('btnZoomOut').addEventListener('click', () => zoomBy(1.25));
$('btnZoomFit').addEventListener('click', () => {
  state.focusPoint = null;
  state.viewBox = { ...state.fitBox };
  renderSvg(false);
  applyVb();
});

async function highlightSpecificMarkers(markers) {
  const host = edaHost();
  if (!host?.dmt_EditorControl?.generateIndicatorMarkers) {
    toast('当前在独立浏览器中预览；请在嘉立创 EDA 专业版扩展内使用画布高亮');
    return;
  }
  try {
    await host.dmt_EditorControl.removeIndicatorMarkers();
    const ok = await host.dmt_EditorControl.generateIndicatorMarkers(
      markers,
      { r: 255, g: 60, b: 60, alpha: 1 },
      2,
      true
    );
    toast(ok ? `已在 PCB 画布高亮定位 ${markers.length} 处标记` : '当前画布不支持指示标记，请先切换到 PCB 标签页');
  } catch (err) {
    toast(`画布高亮失败：${err.message}`);
  }
}

function renderStructuredDetails(r) {
  const detailsEl = $('tab-details');
  const sections = [];

  if (r.error) {
    sections.push(`<div class="detail-section"><h4>错误提示</h4><div class="pill fail">${escapeHtml(r.error)}</div></div>`);
  }

  if (r.cavity_checks?.length) {
    const rows = r.cavity_checks
      .map(
        (c) => `
        <tr>
          <td class="mono">${c.z_mm} mm</td>
          <td><span class="pill ${c.status}">${c.status.toUpperCase()}</span></td>
          <td class="mono">${c.baseline?.clearance_mm ?? '—'} mm</td>
          <td class="mono">${c.candidate?.clearance_mm ?? '—'} mm</td>
          <td class="mono">${c.candidate?.outside_area_mm2 ?? '—'} mm²</td>
        </tr>`
      )
      .join('');
    sections.push(`
      <div class="detail-section">
        <h4>多截面内腔余量明细（门槛 ≥ ${r.rules?.cavity?.min_clearance_mm ?? '—'} mm）</h4>
        <table class="res-table">
          <thead><tr><th>截面 Z</th><th>结论</th><th>旧板余量</th><th>新板余量</th><th>越界面积</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`);
  }

  if (r.hole_checks?.length) {
    const rows = [];
    r.hole_checks.forEach((h) => {
      if (h.measurements?.length) {
        h.measurements.forEach((m, idx) => {
          const xyAttr = m.candidate_xy_mm ? `data-focus="${m.candidate_xy_mm.join(',')}"` : '';
          rows.push(`
            <tr>
              <td>${escapeHtml(h.name)} #${idx + 1}</td>
              <td><span class="pill ${m.status}">${m.status.toUpperCase()}</span></td>
              <td class="mono">${m.nearest_candidate_id ?? '—'}</td>
              <td class="mono">${m.offset_mm ?? '—'} mm</td>
              <td>${xyAttr ? `<button type="button" class="mini-btn" ${xyAttr}>定位</button>` : '—'}</td>
            </tr>`);
        });
      } else {
        rows.push(`
          <tr>
            <td>${escapeHtml(h.name)}</td>
            <td><span class="pill ${h.status}">${h.status.toUpperCase()}</span></td>
            <td class="mono" colspan="2">孔数 ${h.candidate_count ?? '—'} / 预期 ${h.expected_count ?? '—'}</td>
            <td>—</td>
          </tr>`);
      }
    });
    sections.push(`
      <div class="detail-section">
        <h4>圆孔与定位孔核验</h4>
        <table class="res-table">
          <thead><tr><th>孔组</th><th>结论</th><th>匹配孔 ID</th><th>偏移量</th><th>操作</th></tr></thead>
          <tbody>${rows.join('')}</tbody>
        </table>
      </div>`);
  }

  if (r.pad_net_check) {
    const pn = r.pad_net_check;
    const chRows = (pn.changes ?? [])
      .map((c) => `<tr><td class="mono">${escapeHtml(c.pin)}</td><td class="mono">${escapeHtml(c.before ?? 'NC')}</td><td class="mono">${escapeHtml(c.after ?? 'NC')}</td></tr>`)
      .join('');
    sections.push(`
      <div class="detail-section">
        <h4>专业版焊盘锁网（已查 ${pn.checked ?? 0} 引脚 · 结论 <span class="pill ${pn.status}">${pn.status.toUpperCase()}</span>）</h4>
        ${chRows ? `<table class="res-table"><thead><tr><th>引脚</th><th>旧版网络</th><th>新版网络</th></tr></thead><tbody>${chRows}</tbody></table>` : '<div class="file-meta">全部锁定焊盘网络 0 变动。</div>'}
      </div>`);
  }

  detailsEl.innerHTML = sections.join('') || '<div class="empty-msg">无明细项。</div>';
  detailsEl.querySelectorAll('[data-focus]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const xy = btn.dataset.focus.split(',').map(Number);
      focusViewOn(xy);
    });
  });

  // SHA-256 Fingerprints tab
  $('tab-fingerprints').innerHTML = `
    <table class="res-table">
      <thead><tr><th>输入项</th><th>尺寸 / 规格</th><th>SHA-256 校验指纹</th></tr></thead>
      <tbody>
        <tr><td>旧版基线 (${escapeHtml(r.baseline?.source)})</td><td class="mono">${r.baseline?.outline_size_mm?.join('×') ?? '—'} mm</td><td class="mono">${escapeHtml(r.baseline?.source_sha256)}</td></tr>
        <tr><td>新版候选 (${escapeHtml(r.candidate?.source)})</td><td class="mono">${r.candidate?.outline_size_mm?.join('×') ?? '—'} mm</td><td class="mono">${escapeHtml(r.candidate?.source_sha256)}</td></tr>
        <tr><td>外壳模型 (${escapeHtml(r.case_file)})</td><td class="mono">Z=${(r.stl_section_z_mm ?? []).join(',')} mm</td><td class="mono">${escapeHtml(r.case_sha256)}</td></tr>
      </tbody>
    </table>`;
}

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
    state.focusPoint = null;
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
    renderStructuredDetails(r);
    $('btnSaveHtml').disabled = false;
    $('btnSaveJson').disabled = false;
    $('btnHighlight').disabled = state.markers.length === 0;
    renderSvg(true);
    toast(`验收完成：${r.status.toUpperCase()}`);
  } catch (err) {
    toast(`验收出错：${err.message}`);
  }
});

$('btnSaveHtml').addEventListener('click', () => {
  if (!state.output) return;
  saveOutputFile('pcb-fit-report.html', offlineHtml(state.output.result), 'text/html;charset=utf-8');
});

$('btnSaveJson').addEventListener('click', () => {
  if (!state.output) return;
  saveOutputFile('pcb-fit-evidence.json', JSON.stringify(state.output.result, null, 2), 'application/json');
});

$('btnHighlight').addEventListener('click', () => highlightSpecificMarkers(state.markers));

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


// ===== v0.5 Live JLCEDA Pro AI Agent Copilot Controller =====
const copilotState = {
  baseUrl: 'http://127.0.0.1:4173',
  connected: false,
  lastPayload: null,
};

document.querySelectorAll('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.mode-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.mode-pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`mode-${btn.dataset.mode}`)?.classList.add('active');
  });
});

async function copilotRequest(endpoint, method = 'GET', bodyObj = null) {
  const base = ($('agentServerUrl')?.value || copilotState.baseUrl).replace(/\/+$/, '');
  const url = `${base}${endpoint}`;
  const bodyStr = bodyObj ? JSON.stringify(bodyObj) : undefined;
  const headers = bodyObj ? { 'Content-Type': 'application/json' } : {};
  try {
    const res = await fetch(url, { method, headers, body: bodyStr });
    return await res.json();
  } catch (fetchErr) {
    const host = edaHost();
    if (host?.sys_ClientUrl?.request) {
      const res = await host.sys_ClientUrl.request(url, method, bodyStr, { headers });
      return JSON.parse(await res.text());
    }
    throw fetchErr;
  }
}

async function refreshCanvasContext() {
  const box = $('canvasCtxBox');
  const host = edaHost();
  if (!host) {
    box.innerHTML = '当前在独立浏览器预览模式（导入 <code>.eext</code> 到嘉立创 EDA 专业版后可直接读取并选中真机画布图元）。';
    return;
  }
  try {
    const proj = (await host.dmt_Project?.getCurrentProjectInfo?.()) ?? null;
    const doc = (await host.dmt_SelectControl?.getCurrentDocumentInfo?.()) ?? null;
    let selIds = [];
    try {
      if (host.pcb_SelectControl?.getAllSelectedPrimitives_PrimitiveId) {
        selIds = (await host.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId()) ?? [];
      }
    } catch {
      selIds = [];
    }
    box.innerHTML =
      `<div><strong>当前工程</strong>：${escapeHtml(proj?.friendlyName || proj?.name || '未打开工程')}</div>` +
      `<div><strong>活动文档</strong>：${escapeHtml(doc?.name || doc?.title || '无活动 PCB')}</div>` +
      `<div><strong>画布选中图元</strong>：${selIds.length ? escapeHtml(selIds.slice(0, 6).join(', ')) : '无（可在画布点选后向 Agent 提问）'}</div>`;
  } catch (err) {
    box.textContent = `读取嘉立创画布状态失败：${err?.message || err}`;
  }
}

async function selectOnLiveCanvas({ primitiveId = '', netName = '', markers = [] } = {}) {
  const host = edaHost();
  if (!host) {
    toast('请在嘉立创 EDA 专业版客户端中使用画布选中定位');
    return;
  }
  try {
    if (markers?.length && host.dmt_EditorControl?.generateIndicatorMarkers) {
      await host.dmt_EditorControl.removeIndicatorMarkers?.();
      await host.dmt_EditorControl.generateIndicatorMarkers(
        markers,
        { r: 255, g: 60, b: 60, alpha: 1 },
        2,
        !primitiveId && !netName
      );
    }
    if (host.pcb_SelectControl) {
      await host.pcb_SelectControl.clearSelected?.();
      if (primitiveId && host.pcb_SelectControl.doSelectPrimitives) {
        await host.pcb_SelectControl.doSelectPrimitives([primitiveId]);
        await host.dmt_EditorControl?.zoomToSelectedPrimitives?.();
        toast(`已在嘉立创画布选中并缩放至图元 ${primitiveId}`);
        return;
      }
      if (netName && host.pcb_SelectControl.doCrossProbeSelect) {
        await host.pcb_SelectControl.doCrossProbeSelect([], [], [netName], true, true);
        toast(`已在嘉立创画布高亮网络 ${netName}`);
        return;
      }
    }
    toast('已在嘉立创画布刷新高亮标记');
  } catch (err) {
    toast(`画布定位失败：${err?.message || err}`);
  }
}

function renderCopilotResult(data) {
  copilotState.lastPayload = data;
  const vb = $('copilotVerdict');
  const st = data.finalStatus || 'done';
  const isPendingDrc = st === 'unknown' && data.repair?.committed === true;
  vb.className = `pill ${st === 'pass' || st === 'repaired' ? 'pass' : st === 'fail' ? 'fail' : 'neutral'}`;
  vb.textContent = isPendingDrc ? '待终验 DRC' : st.toUpperCase();
  $('btnCopilotHighlightAll').disabled = !(data.markers?.length > 0);

  const out = $('copilotOutput');
  const blocks = [];
  blocks.push(`
    <div class="copilot-card ${st === 'pass' || st === 'repaired' ? 'pass' : st === 'fail' ? 'fail' : 'warn'}">
      <div class="copilot-card-head">
        <span>Agent 综合结论</span>
        <span>${data.durationMs ?? 0} ms</span>
      </div>
      <div>${escapeHtml(data.summary || `执行完成：${st.toUpperCase()}`)}</div>
    </div>
  `);

  const ecos = data.ecoItems ?? [];
  if (ecos.length) {
    ecos.forEach((item, idx) => {
      const cleanId =
        item.primitiveId && !String(item.primitiveId).includes('OUTLINE') && !String(item.primitiveId).includes('.')
          ? item.primitiveId
          : '';
      const cleanNet =
        item.netName && item.netName !== '-' && item.netName !== '(无网络)'
          ? String(item.netName).split('→').at(-1).trim()
          : '';
      blocks.push(`
        <div class="copilot-card ${item.severity === 'critical' ? 'fail' : 'warn'}">
          <div class="copilot-card-head">
            <span>${escapeHtml(item.category || '人工复核项')}</span>
            <span>${escapeHtml(item.netName || '-')}</span>
          </div>
          <div class="copilot-card-meta">图元: ${escapeHtml(item.primitiveId || '-')} · 层: ${escapeHtml(String(item.layerId ?? '-'))}</div>
          <div>${escapeHtml(item.message || '')}</div>
          <div class="copilot-card-meta" style="margin-top:4px;">${escapeHtml(item.action || '')}</div>
          <div class="copilot-card-actions">
            <button type="button" class="mini-btn accent-mini" data-sel-idx="${idx}" data-prim="${escapeHtml(cleanId)}" data-net="${escapeHtml(cleanNet)}">🎯 在当前嘉立创画布选中并缩放</button>
          </div>
        </div>
      `);
    });
  } else {
    blocks.push('<div class="copilot-card pass">当前无阻断性人工 ECO 项，全部验收约束满足。</div>');
  }

  out.innerHTML = blocks.join('');
  out.querySelectorAll('[data-sel-idx]').forEach((btn) => {
    btn.addEventListener('click', () =>
      selectOnLiveCanvas({
        primitiveId: btn.dataset.prim || '',
        netName: btn.dataset.net || '',
        markers: data.markers ?? [],
      })
    );
  });
}

async function pingCopilotServer() {
  const txt = $('serverStatusText');
  try {
    const [st, pv, sc] = await Promise.all([
      copilotRequest('/api/status'),
      copilotRequest('/api/providers'),
      copilotRequest('/api/scenarios'),
    ]);
    copilotState.connected = Boolean(st?.ok);
    txt.textContent = `已连接 Fit-Agent v${st.version || '0.5.0'}（${(pv.providers || []).length} 厂商就绪）`;
    $('copilotProvider').innerHTML = (pv.providers || [])
      .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}</option>`)
      .join('');
    $('copilotScenarioSelect').innerHTML = (sc.scenarios || [])
      .map((s) => `<option value="${escapeHtml(s.id)}">[${escapeHtml(s.badge)}] ${escapeHtml(s.title)}</option>`)
      .join('');
    toast('已连接本地 Fit-Agent 服务');
  } catch {
    copilotState.connected = false;
    txt.textContent = '未连接到本地服务（请先在终端运行 npm run ui:start，或切换至「离线几何精测」模式）';
  }
}

$('btnRefreshCanvas')?.addEventListener('click', refreshCanvasContext);
$('btnPingServer')?.addEventListener('click', pingCopilotServer);
$('btnCopilotHighlightAll')?.addEventListener('click', () => {
  if (copilotState.lastPayload?.markers?.length) {
    selectOnLiveCanvas({ markers: copilotState.lastPayload.markers });
  }
});

$('btnRunCopilotScenario')?.addEventListener('click', async () => {
  const scenarioId = $('copilotScenarioSelect')?.value;
  if (!scenarioId) return toast('请先连接本地 Fit-Agent 服务');
  try {
    const data = await copilotRequest('/api/run-scenario', 'POST', { scenarioId });
    if (!data.ok) throw new Error(data.error || '执行失败');
    renderCopilotResult(data);
    toast(`场景执行完成：${data.finalStatus}`);
  } catch (err) {
    toast(`执行失败：${err.message}`);
  }
});

$('btnRunCopilotAgent')?.addEventListener('click', async () => {
  const btn = $('btnRunCopilotAgent');
  btn.disabled = true;
  btn.textContent = 'Fit-Agent 执行中...';
  try {
    const data = await copilotRequest('/api/run-agent', 'POST', {
      task: $('copilotTask').value.trim(),
      provider: $('copilotProvider').value,
      model: $('copilotModel').value.trim() || undefined,
      oldPath: $('copilotOldPath').value.trim(),
      newProjectDir: $('copilotNewDir').value.trim(),
      stlPath: $('copilotStlPath').value.trim(),
      rulesPath: $('copilotRulesPath').value.trim(),
      runLiveDrc: false,
    });
    if (!data.ok) throw new Error(data.error || '执行失败');
    renderCopilotResult(data);
    toast(`Fit-Agent 闭环完成：${data.finalStatus}`);
  } catch (err) {
    toast(`Agent 执行失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '启动 Fit-Agent 副驾执行';
  }
});

refreshCanvasContext();
pingCopilotServer();
