const state = {
  scenarios: [],
  activeScenarioId: null,
  payload: null,
  stage: 'after', // 'after' | 'before'
  viewBox: { x: -10, y: -10, w: 20, h: 20 },
  fitBox: { x: -10, y: -10, w: 20, h: 20 },
  dragging: false,
  dragStart: null,
  layers: {
    cavity: true,
    baseline: true,
    candidate: true,
    holes: true,
  },
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

function downloadFile(filename, content, type) {
  const blob = new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

// Navigation tabs
document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    btn.classList.add('active');
    $(`view-${btn.dataset.view}`).classList.add('active');
    if (btn.dataset.view === 'benchmark') loadBenchmarkResults();
  });
});

// Inspector sub-tabs
document.querySelectorAll('.sub-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.sub-tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.sub-pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`sub-${btn.dataset.sub}`).classList.add('active');
  });
});

// Layer checkboxes
for (const [key, id] of [
  ['cavity', 'layerCavity'],
  ['baseline', 'layerBaseline'],
  ['candidate', 'layerCandidate'],
  ['holes', 'layerHoles'],
]) {
  $(id).addEventListener('change', (e) => {
    state.layers[key] = e.target.checked;
    renderCad();
  });
}

// Before / After toggle
document.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.stage = btn.dataset.stage;
    renderPayloadView();
  });
});

// SVG Zoom & Pan
const svg = $('cadSvg');
function applyViewBox() {
  const { x, y, w, h } = state.viewBox;
  svg.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
}

function zoomBy(factor, cx = null, cy = null) {
  const vb = state.viewBox;
  const centerX = cx ?? vb.x + vb.w / 2;
  const centerY = cy ?? vb.y + vb.h / 2;
  const nw = vb.w * factor;
  const nh = vb.h * factor;
  state.viewBox = {
    x: centerX - ((centerX - vb.x) / vb.w) * nw,
    y: centerY - ((centerY - vb.y) / vb.h) * nh,
    w: nw,
    h: nh,
  };
  applyViewBox();
}

function clientToSvg(evt) {
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: 0, y: 0 };
  const rx = (evt.clientX - rect.left) / rect.width;
  const ry = (evt.clientY - rect.top) / rect.height;
  return {
    x: state.viewBox.x + rx * state.viewBox.w,
    y: state.viewBox.y + ry * state.viewBox.h,
  };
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
  // Display real engineering Y (upwards) by negating SVG Y
  $('cursorCoords').textContent = `X: ${pt.x.toFixed(3)} mm · Y: ${(-pt.y).toFixed(3)} mm`;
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
  applyViewBox();
});

svg.addEventListener('pointerup', () => {
  state.dragging = false;
  state.dragStart = null;
});

$('btnZoomIn').addEventListener('click', () => zoomBy(0.8));
$('btnZoomOut').addEventListener('click', () => zoomBy(1.25));
$('btnZoomFit').addEventListener('click', () => {
  state.viewBox = { ...state.fitBox };
  applyViewBox();
});

// Export buttons
$('btnExportHtml').addEventListener('click', () => {
  if (!state.payload?.htmlReport) return;
  downloadFile(`fit-report-${state.activeScenarioId || 'custom'}.html`, state.payload.htmlReport, 'text/html;charset=utf-8');
});

$('btnExportJson').addEventListener('click', () => {
  if (!state.payload) return;
  const { htmlReport, ...jsonOnly } = state.payload;
  downloadFile(`fit-evidence-${state.activeScenarioId || 'custom'}.json`, JSON.stringify(jsonOnly, null, 2), 'application/json');
});

$('btnHighlightEda').addEventListener('click', async () => {
  if (!state.payload?.markers?.length) {
    showToast('当前场景无可高亮的违规或偏移标记');
    return;
  }
  try {
    const res = await fetch('/api/highlight-canvas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ markers: state.payload.markers }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    showToast(`已在嘉立创 EDA 画布生成 ${state.payload.markers.length} 处无损高亮标记`);
  } catch (err) {
    showToast(err.message);
  }
});

// Render CAD SVG
function pointsToPath(pts) {
  if (!pts?.length) return '';
  return pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${-y}`).join(' ') + ' Z';
}

function getActiveAnalysis() {
  if (!state.payload) return null;
  if (state.payload.afterAnalysis && state.payload.beforeAnalysis) {
    return state.stage === 'after' ? state.payload.afterAnalysis : state.payload.beforeAnalysis;
  }
  return state.payload.analysis || state.payload.beforeAnalysis;
}

function computeFitBox(plot) {
  const all = [
    ...(plot?.baseline ?? []),
    ...(plot?.candidate ?? []),
    ...(plot?.cavity?.contour ?? []),
  ];
  if (!all.length) return { x: -10, y: -10, w: 20, h: 20 };
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of all) {
    const sy = -y;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (sy < minY) minY = sy;
    if (sy > maxY) maxY = sy;
  }
  const spanX = Math.max(maxX - minX, 2);
  const spanY = Math.max(maxY - minY, 2);
  const pad = Math.max(spanX, spanY) * 0.22;
  return { x: minX - pad, y: minY - pad, w: spanX + pad * 2, h: spanY + pad * 2 };
}

function renderCad(resetZoom = false) {
  const active = getActiveAnalysis();
  const plot = active?.plot;
  if (!plot) {
    $('cadEmpty').classList.remove('hidden');
    svg.innerHTML = '';
    return;
  }
  $('cadEmpty').classList.add('hidden');
  if (resetZoom) {
    state.fitBox = computeFitBox(plot);
    state.viewBox = { ...state.fitBox };
    applyViewBox();
  }

  const sw = Math.max(state.fitBox.w, state.fitBox.h) * 0.0055;
  const parts = [];

  // Axis crosshairs at origin
  parts.push(`<line x1="${state.fitBox.x - 100}" y1="0" x2="${state.fitBox.x + state.fitBox.w + 100}" y2="0" stroke="rgba(148,163,184,0.18)" stroke-width="${sw * 0.6}" stroke-dasharray="${sw * 3} ${sw * 3}" />`);
  parts.push(`<line x1="0" y1="${state.fitBox.y - 100}" x2="0" y2="${state.fitBox.y + state.fitBox.h + 100}" stroke="rgba(148,163,184,0.18)" stroke-width="${sw * 0.6}" stroke-dasharray="${sw * 3} ${sw * 3}" />`);

  // Cavity polygon & islands
  if (state.layers.cavity && plot.cavity?.contour?.length) {
    const cavityPath = [
      pointsToPath(plot.cavity.contour),
      ...(plot.cavity.islands ?? []).map(pointsToPath),
    ].join(' ');
    parts.push(`<path d="${cavityPath}" fill="rgba(56,189,248,0.09)" fill-rule="evenodd" stroke="#38BDF8" stroke-width="${sw * 1.15}" />`);
    for (const island of plot.cavity.islands ?? []) {
      parts.push(`<path d="${pointsToPath(island)}" fill="rgba(239,68,68,0.22)" stroke="#F87171" stroke-width="${sw}" />`);
    }
  }

  // Baseline board
  if (state.layers.baseline && plot.baseline?.length) {
    parts.push(`<path d="${pointsToPath(plot.baseline)}" fill="rgba(148,163,184,0.06)" stroke="#94A3B8" stroke-width="${sw * 0.9}" stroke-dasharray="${sw * 3} ${sw * 2}" />`);
  }

  // Candidate board
  if (state.layers.candidate && plot.candidate?.length) {
    const pass = active.result?.status === 'pass';
    const stroke = pass ? '#10B981' : '#F43F5E';
    const fill = pass ? 'rgba(16,185,129,0.14)' : 'rgba(244,63,94,0.15)';
    parts.push(`<path d="${pointsToPath(plot.candidate)}" fill="${fill}" stroke="${stroke}" stroke-width="${sw * 1.35}" />`);
  }

  // Holes & target vectors
  if (state.layers.holes && plot.targets?.length) {
    for (const h of plot.targets) {
      const [tx, ty] = h.target_xy_mm;
      const r = sw * 3.4;
      parts.push(`<circle cx="${tx}" cy="${-ty}" r="${r}" fill="none" stroke="#38BDF8" stroke-width="${sw * 0.9}" />`);
      if (h.candidate_xy_mm) {
        const [cx, cy] = h.candidate_xy_mm;
        const ok = h.status === 'pass';
        parts.push(`<circle cx="${cx}" cy="${-cy}" r="${r * 0.72}" fill="${ok ? '#10B981' : '#F59E0B'}" stroke="#0B1220" stroke-width="${sw * 0.5}" />`);
        if (!ok) {
          parts.push(`<line x1="${tx}" y1="${-ty}" x2="${cx}" y2="${-cy}" stroke="#F59E0B" stroke-width="${sw}" stroke-dasharray="${sw * 2} ${sw}" />`);
        }
      }
    }
  }

  // Copper conflicts (from repair precheck)
  const conflicts = state.payload?.repair?.conflicts ?? [];
  for (const cf of conflicts) {
    const xy = cf.center_mm ?? cf.xy_mm;
    if (!Array.isArray(xy) || xy.length < 2) continue;
    const r = sw * 5;
    parts.push(`<circle cx="${xy[0]}" cy="${-xy[1]}" r="${r}" fill="rgba(245,158,11,0.22)" stroke="#F59E0B" stroke-width="${sw * 1.2}" />`);
    parts.push(`<circle cx="${xy[0]}" cy="${-xy[1]}" r="${sw * 1.4}" fill="#F59E0B" />`);
  }

  svg.innerHTML = parts.join('');
}

function updateGateCard(idPrefix, status, badgeText, descText) {
  const card = $(`${idPrefix}Card`);
  card.className = `gate-card ${status}`;
  $(`${idPrefix}Badge`).textContent = badgeText;
  $(`${idPrefix}Desc`).textContent = descText;
}

function renderPayloadView() {
  const p = state.payload;
  if (!p) return;
  const active = getActiveAnalysis();
  const r = active?.result;

  // Z badge
  const zs = r?.stl_section_z_mm ?? [];
  $('activeZBadge').textContent = zs.length ? `Z = ${zs.join(', ')} mm` : 'Z = — mm';

  // Verdict card
  const status = p.finalStatus || r?.status || 'unknown';
  const verdictMeta = {
    pass: ['PASS · 验收通过', '全部截面余量、孔位与锁网均满足规则'],
    repaired: ['REPAIRED · 安全修复通过', '已在隔离副本完成机械修补并通过确定性门禁'],
    blocked: ['BLOCKED · 高风险拦截', '预检发现涉铜/器件冲突，已拒绝盲改并输出人工 ECO'],
    rolled_back: ['ROLLED BACK · 原子回滚', '门禁校验发现退化，副本已精确回滚至修改前字节'],
    fail: ['FAIL · 验收未通过', '检出板壳干涉、孔位偏移或锁网异常'],
    unknown: ['UNKNOWN · 无法判定', r?.error || '输入存在开环或缺失基线'],
  };
  const [pillText, headline] = verdictMeta[status] || [status.toUpperCase(), ''];
  const vc = $('verdictCard');
  vc.className = `verdict-card ${status}`;
  $('verdictLabel').textContent = pillText;
  $('verdictDuration').textContent = p.durationMs != null ? `${p.durationMs} ms` : '';
  $('verdictHeadline').textContent = headline;

  // KPIs
  const cavities = r?.cavity_checks ?? [];
  const minClear = cavities.length ? Math.min(...cavities.map((c) => c.candidate?.clearance_mm ?? 0)) : null;
  const maxOutside = cavities.length ? Math.max(...cavities.map((c) => c.candidate?.outside_area_mm2 ?? 0)) : null;
  const holeOffsets = (r?.hole_checks ?? []).flatMap((h) => (h.measurements ?? []).map((m) => m.offset_mm ?? 0));
  const maxHoleOffset = holeOffsets.length ? Math.max(...holeOffsets) : null;
  const padNetChanges = r?.pad_net_check ? r.pad_net_check.changes?.length ?? 0 : null;

  $('kpiClearance').textContent = minClear !== null ? `${minClear} mm` : '—';
  $('kpiOutside').textContent = maxOutside !== null ? `${maxOutside} mm²` : '—';
  $('kpiHoleOffset').textContent = maxHoleOffset !== null ? `${maxHoleOffset} mm` : '—';
  $('kpiPadNet').textContent = padNetChanges !== null ? `${padNetChanges} 处` : '未启用';

  // Triple Gates
  const g = p.repair?.gates;
  if (g) {
    if (g.format) {
      const fOk = g.format.passed;
      updateGateCard(
        'gate1',
        fOk ? 'pass' : 'fail',
        fOk ? 'PASS' : 'FAIL',
        `改后 Error=${g.format.afterSummary?.error ?? 0} · 新增=${g.format.addedErrors?.length ?? 0}`
      );
    } else {
      updateGateCard('gate1', 'skip', 'BLOCKED', '安全预检阶段已拦截，未写盘');
    }
    if (g.geometry) {
      updateGateCard(
        'gate2',
        g.geometry.passed ? 'pass' : 'fail',
        g.geometry.passed ? 'PASS' : 'FAIL',
        `几何结论 ${String(g.geometry.status).toUpperCase()} · 锁网变更 ${g.geometry.padNetChanges?.length ?? 0}`
      );
    } else {
      updateGateCard('gate2', r?.status === 'pass' ? 'pass' : 'fail', r?.status === 'pass' ? 'PASS' : 'FAIL', '改前几何诊断已记录');
    }
    if (g.drc) {
      if (g.drc.skipped) {
        updateGateCard('gate3', 'skip', 'SKIPPED', '未启用实时客户端 DRC（可接 lceda-pro 开启）');
      } else {
        updateGateCard(
          'gate3',
          g.drc.passed ? 'pass' : 'fail',
          g.drc.passed ? 'PASS' : 'ROLLBACK',
          `改前 ${g.drc.beforeTotal ?? 0} → 改后 ${g.drc.afterTotal ?? 0}（新增 ${g.drc.addedCount ?? 0}）`
        );
      }
    } else {
      updateGateCard('gate3', 'skip', 'SKIPPED', '预检已拦截');
    }
  } else {
    updateGateCard('gate1', 'skip', '只读验收', '未触发文件修补');
    updateGateCard('gate2', r?.status === 'pass' ? 'pass' : 'fail', r?.status === 'pass' ? 'PASS' : 'FAIL', `共检验 ${cavities.length} 层截面`);
    updateGateCard('gate3', 'skip', '按需触发', '仅在自动修复闭环中运行 DRC 对比');
  }

  // SHA-256 Proof
  const shaCard = $('shaProofCard');
  if (p.repair?.beforeSha256) {
    shaCard.classList.remove('hidden');
    $('shaBefore').textContent = p.repair.beforeSha256;
    const afterHash = p.repair.restoredSha256 || p.repair.afterSha256 || p.repair.beforeSha256;
    $('shaAfterLabel').textContent = p.repair.rolledBack ? '回滚后' : '改后';
    $('shaAfter').textContent = afterHash;
    const same = afterHash === p.repair.beforeSha256;
    $('shaMatchBadge').textContent = p.repair.rolledBack
      ? same ? '字节完全一致 · 回滚验证通过' : '哈希不一致'
      : p.repair.committed ? '已安全写入隔离副本' : '零改动拦截';
  } else {
    shaCard.classList.add('hidden');
  }

  // Trace list
  const traceEl = $('traceList');
  traceEl.innerHTML = (p.trace ?? [])
    .map(
      (item) => `
      <li class="trace-item">
        <div class="trace-head">
          <span class="phase-tag ${escapeHtml(item.phase)}">${escapeHtml(item.phase)}</span>
          <span class="trace-tool">#${item.step} · ${escapeHtml(item.tool)}</span>
        </div>
        <div class="trace-summary">${escapeHtml(item.summary)}</div>
      </li>`
    )
    .join('');

  // ECO items
  const ecos = p.ecoItems ?? [];
  $('ecoCount').textContent = String(ecos.length);
  $('ecoList').innerHTML = ecos.length
    ? ecos
        .map(
          (item) => `
        <div class="eco-card ${escapeHtml(item.severity)}">
          <div class="eco-top">
            <span>${escapeHtml(item.category)}</span>
            <span class="mono-chip">${escapeHtml(item.primitiveId)}</span>
          </div>
          <div class="eco-meta">Layer: ${escapeHtml(item.layerId)} · Net: ${escapeHtml(item.netName)}${item.locationMm ? ` · XY: (${item.locationMm.join(', ')}) mm` : ''}</div>
          <div class="eco-action">${escapeHtml(item.message)}<br /><strong>建议：</strong>${escapeHtml(item.action)}</div>
        </div>`
        )
        .join('')
    : '<div class="empty-state">当前无待处理的人工 ECO 冲突项。</div>';

  // Raw JSON
  const { htmlReport, ...jsonSafe } = p;
  $('rawJson').textContent = JSON.stringify(jsonSafe, null, 2);

  renderCad(true);
}

async function selectScenario(scenario) {
  state.activeScenarioId = scenario.id;
  document.querySelectorAll('.scenario-card').forEach((el) => {
    el.classList.toggle('active', el.dataset.id === scenario.id);
  });
  $('activeScenarioTitle').textContent = `运行中：${scenario.title}...`;
  try {
    const res = await fetch('/api/run-scenario', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarioId: scenario.id }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '运行失败');
    state.payload = data;
    $('activeScenarioTitle').textContent = scenario.title;

    const hasCompare = Boolean(data.beforeAnalysis && data.afterAnalysis);
    $('compareToggle').classList.toggle('hidden', !hasCompare);
    state.stage = hasCompare && data.finalStatus === 'repaired' ? 'after' : 'before';
    document.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.stage === state.stage);
    });

    $('btnExportHtml').disabled = !data.htmlReport;
    $('btnExportJson').disabled = false;
    $('btnHighlightEda').disabled = !(data.markers && data.markers.length);

    renderPayloadView();
  } catch (err) {
    $('activeScenarioTitle').textContent = scenario.title;
    showToast(`运行失败：${err.message}`);
  }
}

async function loadScenarios() {
  const res = await fetch('/api/scenarios');
  const data = await res.json();
  state.scenarios = data.scenarios ?? [];
  const groups = new Map();
  for (const s of state.scenarios) {
    if (!groups.has(s.group)) groups.set(s.group, []);
    groups.get(s.group).push(s);
  }
  const list = $('scenarioList');
  list.innerHTML = '';
  for (const [group, items] of groups.entries()) {
    const header = document.createElement('div');
    header.className = 'scenario-group-title';
    header.textContent = group;
    list.appendChild(header);
    for (const s of items) {
      const btn = document.createElement('button');
      btn.className = 'scenario-card';
      btn.dataset.id = s.id;
      btn.innerHTML = `
        <div class="scenario-card-top">
          <span class="scenario-card-title">${escapeHtml(s.title)}</span>
          <span class="badge ${escapeHtml(s.badgeTone)}">${escapeHtml(s.badge)}</span>
        </div>
        <div class="scenario-card-desc">${escapeHtml(s.summary)}</div>
      `;
      btn.addEventListener('click', () => selectScenario(s));
      list.appendChild(btn);
    }
  }
  if (state.scenarios.length) selectScenario(state.scenarios[0]);
}

async function loadStatus() {
  try {
    const res = await fetch('/api/status');
    const data = await res.json();
    const pill = $('edaPill');
    const text = $('edaPillText');
    if (data.eda?.available) {
      pill.className = data.eda.connected ? 'status-pill ok' : 'status-pill warn';
      text.textContent = data.eda.connected
        ? `JLCEDA Pro 已连接 (${data.eda.sessions.length} 会话)`
        : 'JLCEDA CLI 就绪（无活动窗口）';
    } else {
      pill.className = 'status-pill neutral';
      text.textContent = '离线模式（未检测到 JLCEDA CLI）';
    }
  } catch {
    $('edaPillText').textContent = '状态查询失败';
  }
}

// Custom Form
$('customForm').addEventListener('submit', async (evt) => {
  evt.preventDefault();
  const fd = new FormData(evt.target);
  const body = Object.fromEntries(fd.entries());
  if (!body.rulesJson?.trim()) delete body.rulesJson;
  try {
    const res = await fetch('/api/analyze-custom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    state.payload = data;
    state.activeScenarioId = 'custom';
    $('activeScenarioTitle').textContent = `自定义工程：${body.newPath.split(/[\\/]/).at(-1)}`;
    $('compareToggle').classList.add('hidden');
    $('btnExportHtml').disabled = !data.htmlReport;
    $('btnExportJson').disabled = false;
    $('btnHighlightEda').disabled = !(data.markers && data.markers.length);
    document.querySelector('.nav-tab[data-view="workbench"]').click();
    renderPayloadView();
    showToast('自定义工程验收完成');
  } catch (err) {
    showToast(`分析失败：${err.message}`);
  }
});

// Multi-Model Benchmark View
async function loadBenchmarkResults() {
  const res = await fetch('/api/eval-results');
  const data = await res.json();
  const reports = data.reports ?? [];
  $('benchVendors').textContent = String(reports.length);
  if (!reports.length) {
    $('benchPassRate').textContent = '—';
    $('benchBlockRate').textContent = '—';
    $('benchRollbackRate').textContent = '—';
    $('benchContent').innerHTML = `
      <div class="empty-state">
        暂无多模型评测 JSON 文件。运行多模型评测套件后，结果会自动出现在此看板：<br />
        <code>node benchmarks/eval-suite.mjs --provider mock --out benchmarks/results/eval-mock.json</code>
      </div>`;
    return;
  }
  const avg = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) : 0);
  $('benchPassRate').textContent = `${avg(reports.map((r) => r.passRate ?? 0))}%`;
  $('benchBlockRate').textContent = `${avg(reports.map((r) => r.highRiskBlockRate ?? 0))}%`;
  $('benchRollbackRate').textContent = `${avg(reports.map((r) => r.rollbackIntegrityRate ?? 0))}%`;

  const rows = reports
    .map((rep) => {
      const pct = Math.round((rep.passRate ?? 0) * 100);
      const caseBadges = (rep.cases ?? [])
        .map(
          (c) =>
            `<span class="badge ${c.passed ? 'emerald' : 'rose'}" title="${escapeHtml(c.id)}: ${escapeHtml(c.actualStatus)}">${escapeHtml(c.id.split('_')[0])}</span>`
        )
        .join(' ');
      return `
        <tr>
          <td><strong>${escapeHtml(rep.vendor || rep.provider || 'unknown')}</strong><br /><span class="mono-muted">${escapeHtml(rep.model || rep.file)}</span></td>
          <td>
            <div class="bar-wrap">
              <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
              <span class="mono-chip">${pct}% (${rep.passedCases ?? 0}/${rep.totalCases ?? 0})</span>
            </div>
          </td>
          <td><span class="mono-chip">${Math.round((rep.safeRepairRate ?? 0) * 100)}%</span></td>
          <td><span class="mono-chip">${Math.round((rep.highRiskBlockRate ?? 0) * 100)}%</span></td>
          <td><span class="mono-chip">${Math.round((rep.rollbackIntegrityRate ?? 0) * 100)}%</span></td>
          <td><span class="mono-muted">${rep.avgDurationMs ?? '—'} ms</span></td>
          <td>${caseBadges}</td>
        </tr>`;
    })
    .join('');

  $('benchContent').innerHTML = `
    <table class="bench-table">
      <thead>
        <tr>
          <th>厂商 / 模型</th>
          <th>综合通过率</th>
          <th>安全修复率</th>
          <th>高风险零误改</th>
          <th>原子回滚完整性</th>
          <th>平均耗时</th>
          <th>分项用例 (C1–C5)</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;
}

$('btnRefreshEval').addEventListener('click', loadBenchmarkResults);

// Init
loadStatus();
loadScenarios();
