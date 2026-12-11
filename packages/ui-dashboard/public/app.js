const state = {
  scenarios: [],
  providers: [],
  activeScenarioId: null,
  payload: null,
  lastAgentPayload: null,
  stage: 'after', // 'after' | 'before'
  focusPoint: null, // [x, y] in mm for pulsing reticle
  viewBox: { x: -10, y: -10, w: 20, h: 20 },
  fitBox: { x: -10, y: -10, w: 20, h: 20 },
  dragging: false,
  dragStart: null,
  expandedEvalIdx: null,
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
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3400);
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

function switchView(viewName) {
  document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b.dataset.view === viewName));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${viewName}`));
  if (viewName === 'benchmark') loadBenchmarkResults();
}

// Navigation tabs
document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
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
    state.focusPoint = null;
    renderPayloadView();
  });
});

// SVG Zoom, Pan & Dynamic Scale Bar
const svg = $('cadSvg');

function updateScaleBar() {
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !state.viewBox.w) return;
  const pxPerMm = rect.width / state.viewBox.w;
  const niceSteps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100];
  let chosen = niceSteps[0];
  for (const step of niceSteps) {
    if (step * pxPerMm >= 36 && step * pxPerMm <= 120) {
      chosen = step;
      break;
    }
    if (step * pxPerMm < 120) chosen = step;
  }
  const widthPx = Math.max(24, Math.min(130, Math.round(chosen * pxPerMm)));
  $('scaleLine').style.width = `${widthPx}px`;
  $('scaleLabel').textContent = `${chosen} mm`;
}

function applyViewBox() {
  const { x, y, w, h } = state.viewBox;
  svg.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
  updateScaleBar();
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

function focusCadPoint(xyMm, label = '') {
  if (!Array.isArray(xyMm) || xyMm.length < 2 || !Number.isFinite(xyMm[0]) || !Number.isFinite(xyMm[1])) return;
  state.focusPoint = xyMm;
  const span = Math.max(Math.min(state.fitBox.w, state.fitBox.h) * 0.42, 2.5);
  state.viewBox = {
    x: xyMm[0] - span / 2,
    y: -xyMm[1] - span / 2,
    w: span,
    h: span,
  };
  renderCad(false);
  applyViewBox();
  if (label) showToast(`已定位到 ${label} (${xyMm[0].toFixed(2)}, ${xyMm[1].toFixed(2)}) mm`);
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

window.addEventListener('resize', updateScaleBar);

$('btnZoomIn').addEventListener('click', () => zoomBy(0.8));
$('btnZoomOut').addEventListener('click', () => zoomBy(1.25));
$('btnZoomFit').addEventListener('click', () => {
  state.focusPoint = null;
  state.viewBox = { ...state.fitBox };
  renderCad(false);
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
  const pad = Math.max(spanX, spanY) * 0.24;
  return { x: minX - pad, y: minY - pad, w: spanX + pad * 2, h: spanY + pad * 2 };
}

function renderCad(resetZoom = false) {
  const active = getActiveAnalysis();
  const plot = active?.plot;
  if (!plot) {
    $('cadEmpty').classList.remove('hidden');
    $('dimHud').classList.add('hidden');
    svg.innerHTML = '';
    return;
  }
  $('cadEmpty').classList.add('hidden');
  if (resetZoom) {
    state.fitBox = computeFitBox(plot);
    state.viewBox = { ...state.fitBox };
    applyViewBox();
  }

  // Board dimensions HUD
  const baseDim = active.result?.baseline?.outline_size_mm;
  const candDim = active.result?.candidate?.outline_size_mm;
  if (baseDim && candDim) {
    $('dimHud').classList.remove('hidden');
    $('dimHud').textContent = `旧板 ${baseDim[0]}×${baseDim[1]} mm  →  新版 ${candDim[0]}×${candDim[1]} mm`;
  } else {
    $('dimHud').classList.add('hidden');
  }

  const sw = Math.max(state.fitBox.w, state.fitBox.h) * 0.0055;
  const parts = [];

  // Origin crosshair
  parts.push(`<line x1="${state.fitBox.x - 100}" y1="0" x2="${state.fitBox.x + state.fitBox.w + 100}" y2="0" stroke="rgba(148,163,184,0.16)" stroke-width="${sw * 0.6}" stroke-dasharray="${sw * 3} ${sw * 3}" />`);
  parts.push(`<line x1="0" y1="${state.fitBox.y - 100}" x2="0" y2="${state.fitBox.y + state.fitBox.h + 100}" stroke="rgba(148,163,184,0.16)" stroke-width="${sw * 0.6}" stroke-dasharray="${sw * 3} ${sw * 3}" />`);

  // Cavity polygon & islands
  if (state.layers.cavity && plot.cavity?.contour?.length) {
    const cavityPath = [
      pointsToPath(plot.cavity.contour),
      ...(plot.cavity.islands ?? []).map(pointsToPath),
    ].join(' ');
    parts.push(`<path d="${cavityPath}" fill="rgba(56,189,248,0.09)" fill-rule="evenodd" stroke="#38BDF8" stroke-width="${sw * 1.15}" />`);
    for (const island of plot.cavity.islands ?? []) {
      parts.push(`<path d="${pointsToPath(island)}" fill="rgba(239,68,68,0.24)" stroke="#F87171" stroke-width="${sw}" />`);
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
    const fill = pass ? 'rgba(16,185,129,0.14)' : 'rgba(244,63,94,0.17)';
    if (!pass) {
      parts.push(`<path d="${pointsToPath(plot.candidate)}" fill="none" stroke="rgba(244,63,94,0.35)" stroke-width="${sw * 3.2}" />`);
    }
    parts.push(`<path d="${pointsToPath(plot.candidate)}" fill="${fill}" stroke="${stroke}" stroke-width="${sw * 1.35}" />`);
  }

  // Holes & drift vectors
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
          parts.push(`<text x="${(tx + cx) / 2}" y="${-(ty + cy) / 2 - sw * 2.4}" fill="#FCD34D" font-size="${sw * 5.2}" font-family="monospace" text-anchor="middle">Δ${h.offset_mm}mm</text>`);
        }
      }
    }
  }

  // Copper conflicts
  const conflicts = state.payload?.repair?.conflicts ?? [];
  for (const cf of conflicts) {
    const xy = cf.center_mm ?? cf.xy_mm;
    if (!Array.isArray(xy) || xy.length < 2) continue;
    const r = sw * 5;
    parts.push(`<circle cx="${xy[0]}" cy="${-xy[1]}" r="${r}" fill="rgba(245,158,11,0.22)" stroke="#F59E0B" stroke-width="${sw * 1.2}" />`);
    parts.push(`<circle cx="${xy[0]}" cy="${-xy[1]}" r="${sw * 1.4}" fill="#F59E0B" />`);
  }

  // Focus reticle
  if (state.focusPoint) {
    const [fx, fy] = state.focusPoint;
    const rr = sw * 6.5;
    parts.push(`
      <g class="focus-reticle">
        <circle cx="${fx}" cy="${-fy}" r="${rr}" fill="none" stroke="#38BDF8" stroke-width="${sw * 1.2}" stroke-dasharray="${sw * 3} ${sw * 2}" />
        <line x1="${fx - rr * 1.5}" y1="${-fy}" x2="${fx + rr * 1.5}" y2="${-fy}" stroke="#38BDF8" stroke-width="${sw * 0.8}" />
        <line x1="${fx}" y1="${-fy - rr * 1.5}" x2="${fx}" y2="${-fy + rr * 1.5}" stroke="#38BDF8" stroke-width="${sw * 0.8}" />
      </g>
    `);
  }

  svg.innerHTML = parts.join('');
}

function updateGateCard(idPrefix, status, badgeText, descText) {
  const card = $(`${idPrefix}Card`);
  card.className = `gate-card ${status}`;
  $(`${idPrefix}Badge`).textContent = badgeText;
  $(`${idPrefix}Desc`).textContent = descText;
}

function renderEcoCards(container, ecos, enableFocus = false) {
  if (!ecos.length) {
    container.innerHTML = '<div class="empty-state">当前无待处理的人工 ECO 冲突项。</div>';
    return;
  }
  container.innerHTML = '';
  for (const item of ecos) {
    const hasLoc = Array.isArray(item.locationMm) && item.locationMm.length >= 2;
    const card = document.createElement('div');
    card.className = `eco-card ${item.severity || 'high'}${enableFocus && hasLoc ? ' clickable' : ''}`;
    card.innerHTML = `
      <div class="eco-top">
        <span>${escapeHtml(item.category)}</span>
        <span class="mono-chip">${escapeHtml(item.primitiveId || '—')}</span>
      </div>
      <div class="eco-meta">Layer: ${escapeHtml(item.layerId ?? '—')} · Net: ${escapeHtml(item.netName ?? '—')}${hasLoc ? ` · XY: (${item.locationMm.join(', ')}) mm` : ''}</div>
      <div class="eco-action">${escapeHtml(item.message)}<br /><strong>建议：</strong>${escapeHtml(item.action)}${enableFocus && hasLoc ? ' <span class="focus-hint">[点击定位视图]</span>' : ''}</div>
    `;
    if (enableFocus && hasLoc) {
      card.addEventListener('click', () => focusCadPoint(item.locationMm, item.primitiveId || item.category));
    }
    container.appendChild(card);
  }
}

function renderPayloadView() {
  const p = state.payload;
  if (!p) return;
  const active = getActiveAnalysis();
  const r = active?.result;

  // Honest Simulation Banner
  const simBanner = $('simBanner');
  if (p.simulated && p.simulationNote) {
    simBanner.textContent = p.simulationNote;
    simBanner.classList.remove('hidden');
  } else {
    simBanner.classList.add('hidden');
  }

  // Z badge & Multi-Z slice status strip
  const zs = r?.stl_section_z_mm ?? [];
  $('activeZBadge').textContent = zs.length ? `Z = ${zs.join(', ')} mm` : 'Z = — mm';
  const cavities = r?.cavity_checks ?? [];
  const sliceStrip = $('sliceStrip');
  if (cavities.length) {
    sliceStrip.classList.remove('hidden');
    sliceStrip.innerHTML = cavities
      .map((c) => {
        const ok = c.status === 'pass';
        const cand = c.candidate || {};
        const metric = cand.outside_area_mm2 > 0 ? `越界 ${cand.outside_area_mm2} mm²` : `余量 ${cand.clearance_mm ?? '—'} mm`;
        return `<span class="slice-pill ${ok ? 'pass' : 'fail'}">Z=${c.z_mm}mm · ${metric} · ${ok ? 'PASS' : 'FAIL'}</span>`;
      })
      .join('');
  } else {
    sliceStrip.classList.add('hidden');
  }

  // Verdict card
  const status = p.finalStatus || r?.status || 'unknown';
  const verdictMeta = {
    pass: ['PASS · 验收通过', '全部截面余量、孔位与锁网均满足规则'],
    repaired: ['REPAIRED · 安全修复通过', '已在隔离副本完成机械修补并通过确定性门禁'],
    blocked: ['BLOCKED · 高风险拦截', '预检发现涉铜/器件冲突，已拒绝盲改并输出人工 ECO'],
    blocked_with_eco: ['BLOCKED · 高风险拦截', '预检发现涉铜/器件冲突，已拒绝盲改并输出人工 ECO'],
    rolled_back: ['ROLLED BACK · 原子回滚', '门禁校验发现退化，副本已精确回滚至修改前字节'],
    rolled_back_with_eco: ['ROLLED BACK · 原子回滚', '门禁校验发现退化，副本已精确回滚至修改前字节'],
    fail: ['FAIL · 验收未通过', '检出板壳干涉、孔位偏移或锁网异常'],
    unknown: ['UNKNOWN · 待确认', p.summary || r?.error || '输入存在开环或门禁待补齐'],
  };
  const [pillText, headline] = verdictMeta[status] || [status.toUpperCase(), p.summary || ''];
  const vc = $('verdictCard');
  vc.className = `verdict-card ${status}`;
  $('verdictLabel').textContent = pillText;
  $('verdictDuration').textContent = p.durationMs != null ? `${p.durationMs} ms` : '';
  $('verdictHeadline').textContent = p.summary || headline;

  // KPIs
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
        updateGateCard('gate3', 'skip', 'SKIPPED', '未启用实时客户端 DRC（可在驾驶舱勾选 --live-drc）');
      } else {
        updateGateCard(
          'gate3',
          g.drc.passed ? 'pass' : 'fail',
          g.drc.passed ? 'PASS' : 'ROLLBACK',
          `${p.simulated ? '[模拟] ' : ''}改前 ${g.drc.beforeTotal ?? 0} → 改后 ${g.drc.afterTotal ?? 0}（新增 ${g.drc.addedCount ?? 0}）`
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
  $('traceList').innerHTML = (p.trace ?? [])
    .map(
      (item) => `
      <li class="trace-item">
        <div class="trace-head">
          <span class="phase-tag ${escapeHtml(item.phase)}">${escapeHtml(item.phase)}</span>
          <span class="trace-tool">#${item.step} · ${escapeHtml(item.tool || 'agent')}</span>
        </div>
        <div class="trace-summary">${escapeHtml(item.summary)}</div>
      </li>`
    )
    .join('');

  // ECO items (clickable to focus CAD!)
  const ecos = p.ecoItems ?? [];
  $('ecoCount').textContent = String(ecos.length);
  renderEcoCards($('ecoList'), ecos, true);

  // Raw JSON
  const { htmlReport, ...jsonSafe } = p;
  $('rawJson').textContent = JSON.stringify(jsonSafe, null, 2);

  renderCad(true);
}

async function selectScenario(scenario) {
  state.activeScenarioId = scenario.id;
  state.focusPoint = null;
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

async function loadProviders() {
  const res = await fetch('/api/providers');
  const data = await res.json();
  state.providers = data.providers ?? [];
  const optionsHtml = state.providers
    .map((p) => {
      const tag = p.id === 'mock' ? '' : p.configured ? ' (已配环境变量)' : ' (需填 Key)';
      return `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}${tag}</option>`;
    })
    .join('');
  $('agentProvider').innerHTML = optionsHtml;
  $('evalProvider').innerHTML = optionsHtml;

  const syncAgentProvider = () => {
    const p = state.providers.find((x) => x.id === $('agentProvider').value);
    $('agentModel').placeholder = p?.defaultModel || '';
    $('agentApiWrap').classList.toggle('hidden', !p || p.id === 'mock');
  };
  $('agentProvider').addEventListener('change', syncAgentProvider);
  syncAgentProvider();

  const syncEvalProvider = () => {
    const p = state.providers.find((x) => x.id === $('evalProvider').value);
    $('evalModel').placeholder = p?.defaultModel || '默认模型';
    $('evalApiKey').classList.toggle('hidden', !p || p.id === 'mock' || !p.requiresApiKey);
  };
  $('evalProvider').addEventListener('change', syncEvalProvider);
  syncEvalProvider();
}

async function loadStatus() {
  try {
    const res = await fetch('/api/status');
    const data = await res.json();
    const pill = $('edaPill');
    const text = $('edaPillText');
    if (data.cardDemoAvailable) $('btnPresetCard').classList.remove('hidden');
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

// View 2: AI Agent Cockpit
const agentPresets = {
  revb: {
    oldPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\RevA',
    newDir: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\RevB',
    stlPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\housing.stl',
    rulesPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\fixed.json',
    pcbMember: '',
  },
  reva: {
    oldPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\RevA',
    newDir: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\RevA',
    stlPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\housing.stl',
    rulesPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\fixed.json',
    pcbMember: '',
  },
  card: {
    oldPath: 'D:\\ptu建模\\work\\pcb-revision-regression-demo\\RevB',
    newDir: 'D:\\ptu建模\\work\\pcb-revision-regression-demo\\RevC-test-hole-0p8mm',
    stlPath: 'D:\\ptu建模\\work\\pcb-revision-regression-demo\\B-Electronics-spacer.stl',
    rulesPath: 'D:\\ptu建模\\work\\pcb-revision-regression-demo\\portable-examples\\card.json',
    pcbMember: 'pcb/PCB2.epcb2',
  },
};

document.querySelectorAll('[data-agent-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = agentPresets[btn.dataset.agentPreset];
    if (!preset) return;
    $('agentOldPath').value = preset.oldPath;
    $('agentNewDir').value = preset.newDir;
    $('agentStlPath').value = preset.stlPath;
    $('agentRulesPath').value = preset.rulesPath;
    $('agentPcbMember').value = preset.pcbMember;
    showToast('已填入工程预设参数');
  });
});

function renderAgentCockpit(data) {
  state.lastAgentPayload = data;
  $('btnSendToCad').disabled = !data.analysis;
  const status = data.finalStatus || 'unknown';
  const badge = $('agentStatusBadge');
  badge.className = `verdict-pill ${status}`;
  badge.textContent = status.toUpperCase();
  $('agentModelBadge').textContent = `${data.modelInfo?.provider || 'mock'} / ${data.modelInfo?.model || 'default'} · ${data.durationMs ?? 0} ms`;
  $('agentSummaryBox').textContent = data.summary || '执行完毕。';

  // Plan stepper
  const plan = data.ledger?.plan ?? [];
  $('agentPlanStepper').innerHTML = plan
    .map(
      (step, i) => `
      <div class="plan-step ${escapeHtml(step.status || 'pending')}">
        <span class="plan-step-id">STEP ${i + 1} · ${escapeHtml((step.status || 'pending').toUpperCase())}</span>
        <span class="plan-step-title">${escapeHtml(step.title)}</span>
      </div>`
    )
    .join('');

  // Constraint ledger
  const c = data.ledger?.constraints ?? {};
  const inp = data.ledger?.inputs ?? {};
  const cards = [
    ['装配基准模式', c.pcbOrigin || '—'],
    ['STL 切片高度 Z', Array.isArray(c.sliceZMm) ? `${c.sliceZMm.join(', ')} mm` : '—'],
    ['最小内腔余量', c.minClearanceMm != null ? `${c.minClearanceMm} mm` : '—'],
    ['焊盘锁网范围', c.lockedPadNets ? (c.padNetPins?.length ? c.padNetPins.join(', ') : '全板锁定') : '未开启'],
    ['基线 SHA-256', inp.baselineSha256 ? `${inp.baselineSha256.slice(0, 16)}…` : '—'],
    ['候选板 SHA-256', inp.candidateSha256 ? `${inp.candidateSha256.slice(0, 16)}…` : '—'],
  ];
  $('agentLedgerGrid').innerHTML = cards
    .map(([k, v]) => `<div class="ledger-item"><span>${escapeHtml(k)}</span><strong>${escapeHtml(v)}</strong></div>`)
    .join('');

  // ReAct & Reflection Trace
  $('agentTraceList').innerHTML = (data.ledger?.trace ?? [])
    .map(
      (item) => `
      <li class="trace-item">
        <div class="trace-head">
          <span class="phase-tag ${escapeHtml(item.phase)}">${escapeHtml(item.phase)}</span>
          <span class="trace-tool">#${item.step} · ${escapeHtml(item.tool || 'orchestrator')}</span>
        </div>
        <div class="trace-summary">${escapeHtml(item.summary)}</div>
      </li>`
    )
    .join('');

  renderEcoCards($('agentEcoList'), data.ledger?.ecoItems ?? [], false);
}

$('agentForm').addEventListener('submit', async (evt) => {
  evt.preventDefault();
  const btn = $('btnRunAgent');
  btn.disabled = true;
  btn.textContent = 'Fit-Agent 执行中...';
  try {
    const body = {
      provider: $('agentProvider').value,
      model: $('agentModel').value.trim(),
      apiKey: $('agentApiKey').value.trim(),
      baseUrl: $('agentBaseUrl').value.trim(),
      task: $('agentTask').value.trim(),
      oldPath: $('agentOldPath').value.trim(),
      newProjectDir: $('agentNewDir').value.trim(),
      stlPath: $('agentStlPath').value.trim(),
      rulesPath: $('agentRulesPath').value.trim(),
      newPcbMember: $('agentPcbMember').value.trim(),
      runLiveDrc: $('agentLiveDrc').checked,
    };
    const res = await fetch('/api/run-agent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Agent 执行失败');
    renderAgentCockpit(data);
    showToast(`Fit-Agent 完成：${data.finalStatus}`);
  } catch (err) {
    showToast(`执行出错：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '启动 Fit-Agent 闭环执行';
  }
});

$('btnSendToCad').addEventListener('click', () => {
  if (!state.lastAgentPayload) return;
  state.payload = state.lastAgentPayload;
  state.activeScenarioId = 'agent-run';
  state.focusPoint = null;
  $('activeScenarioTitle').textContent = `Fit-Agent 闭环结果 (${state.payload.modelInfo?.provider}/${state.payload.modelInfo?.model})`;
  const hasCompare = Boolean(state.payload.beforeAnalysis && state.payload.afterAnalysis);
  $('compareToggle').classList.toggle('hidden', !hasCompare);
  state.stage = hasCompare ? 'after' : 'before';
  $('btnExportHtml').disabled = !state.payload.htmlReport;
  $('btnExportJson').disabled = false;
  $('btnHighlightEda').disabled = !(state.payload.markers && state.payload.markers.length);
  switchView('workbench');
  renderPayloadView();
});

// View 3: Multi-Model Benchmark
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
        暂无多模型评测 JSON 文件。点击右上角「运行 C1–C5 评测」，或在终端运行：<br />
        <code>npm run eval:models -- --provider mock --out benchmarks/results/eval-mock.json</code>
      </div>`;
    return;
  }
  const avg = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) : 0);
  $('benchPassRate').textContent = `${avg(reports.map((r) => r.passRate ?? 0))}%`;
  $('benchBlockRate').textContent = `${avg(reports.map((r) => r.highRiskBlockRate ?? 0))}%`;
  $('benchRollbackRate').textContent = `${avg(reports.map((r) => r.rollbackIntegrityRate ?? 0))}%`;

  const tbody = reports
    .map((rep, idx) => {
      const pct = Math.round((rep.passRate ?? 0) * 100);
      const caseBadges = (rep.cases ?? [])
        .map(
          (c) =>
            `<span class="badge ${c.passed ? 'emerald' : 'rose'}" title="${escapeHtml(c.id)}: ${escapeHtml(c.actualStatus)}">${escapeHtml(c.id.split('_')[0])}</span>`
        )
        .join(' ');
      const expanded = state.expandedEvalIdx === idx;
      const drawerHtml = expanded
        ? `<tr class="case-drawer-row"><td colspan="7">
            <div class="case-audit-grid">
              ${(rep.cases ?? [])
                .map((c) => {
                  const checksHtml = Object.entries(c.checks ?? {})
                    .map(([k, v]) => `<span class="check-chip ${v ? '' : 'bad'}">${escapeHtml(k)} ${v ? '✓' : '✕'}</span>`)
                    .join('');
                  return `
                    <div class="case-audit-card ${c.passed ? 'pass' : 'fail'}">
                      <div class="scenario-card-top">
                        <strong>${escapeHtml(c.id)}</strong>
                        <span class="badge ${c.passed ? 'emerald' : 'rose'}">${escapeHtml(c.actualStatus)}</span>
                      </div>
                      <div class="mono-muted" style="margin-top:3px;">预期: ${escapeHtml(c.expected?.finalStatus)} · ${c.durationMs ?? 0} ms</div>
                      <div style="font-size:11.6px;margin-top:4px;color:#334155;">${escapeHtml(c.summary || c.error || '')}</div>
                      <div class="case-checks">${checksHtml}</div>
                    </div>`;
                })
                .join('')}
            </div>
          </td></tr>`
        : '';
      return `
        <tr class="bench-row" data-eval-idx="${idx}">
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
          <td><span class="mono-muted">${rep.avgDurationMs != null ? `${Math.round(rep.avgDurationMs)} ms` : '—'}</span></td>
          <td>${caseBadges}</td>
        </tr>${drawerHtml}`;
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
      <tbody>${tbody}</tbody>
    </table>`;

  $('benchContent').querySelectorAll('.bench-row').forEach((tr) => {
    tr.addEventListener('click', () => {
      const idx = Number(tr.dataset.evalIdx);
      state.expandedEvalIdx = state.expandedEvalIdx === idx ? null : idx;
      loadBenchmarkResults();
    });
  });
}

$('btnRunEvalNow').addEventListener('click', async () => {
  const btn = $('btnRunEvalNow');
  btn.disabled = true;
  btn.textContent = '评测中 (C1–C5)...';
  try {
    const res = await fetch('/api/run-eval', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: $('evalProvider').value,
        model: $('evalModel').value.trim(),
        apiKey: $('evalApiKey').value.trim(),
        save: true,
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '评测失败');
    state.expandedEvalIdx = 0;
    await loadBenchmarkResults();
    showToast(`评测完成：${data.report.passedCases}/${data.report.totalCases} 通过，已保存 ${data.savedFile}`);
  } catch (err) {
    showToast(`评测失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '运行 C1–C5 评测';
  }
});

$('btnRefreshEval').addEventListener('click', loadBenchmarkResults);

// View 4: Custom Local Project
const customPresets = {
  revb: {
    oldPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\RevA',
    newPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\RevB',
    stlPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\housing.stl',
    rulesPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\fixed.json',
    rulesJson: '',
  },
  shifted: {
    oldPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\RevA',
    newPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\RevB-origin-shifted',
    stlPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\housing.stl',
    rulesPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\datum-points.json',
    rulesJson: '',
  },
  boss: {
    oldPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\RevA',
    newPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\RevA',
    stlPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\housing-with-boss.stl',
    rulesPath: '',
    rulesJson: JSON.stringify({
      placement: { pcb_origin: 'baseline_center', case_origin_mm: [0, 0], rotation_deg: 0, flip_y: false },
      cavity: { slice_z_mm: [0, 0.5], probe_mm: [0, 0], min_clearance_mm: 0.1 },
    }, null, 2),
  },
};

document.querySelectorAll('[data-custom-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const p = customPresets[btn.dataset.customPreset];
    if (!p) return;
    const form = $('customForm');
    form.elements.oldPath.value = p.oldPath;
    form.elements.newPath.value = p.newPath;
    form.elements.stlPath.value = p.stlPath;
    form.elements.rulesPath.value = p.rulesPath;
    form.elements.rulesJson.value = p.rulesJson;
  });
});

$('btnCustomToAgent').addEventListener('click', () => {
  const form = $('customForm');
  $('agentOldPath').value = form.elements.oldPath.value;
  $('agentNewDir').value = form.elements.newPath.value;
  $('agentStlPath').value = form.elements.stlPath.value;
  $('agentRulesPath').value = form.elements.rulesPath.value;
  switchView('agent');
  showToast('已将自定义工程路径带入 AI Agent 驾驶舱');
});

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
    state.focusPoint = null;
    $('activeScenarioTitle').textContent = `自定义工程：${body.newPath.split(/[\\/]/).at(-1)}`;
    $('compareToggle').classList.add('hidden');
    $('btnExportHtml').disabled = !data.htmlReport;
    $('btnExportJson').disabled = false;
    $('btnHighlightEda').disabled = !(data.markers && data.markers.length);
    switchView('workbench');
    renderPayloadView();
    showToast('自定义工程验收完成');
  } catch (err) {
    showToast(`分析失败：${err.message}`);
  }
});

// Init
loadStatus();
loadProviders();
loadScenarios();
