const $ = (id) => document.getElementById(id);
const svg = $('cadSvg');
const MM_PER_MIL = 0.0254;

const LAYER_NAMES = {
  15: 'INNER_1 (15)', 16: 'INNER_2 (16)',
  1: '顶层 TopLayer (1)',
  2: '底层 BottomLayer (2)',
  3: '顶层丝印 TopSilk (3)',
  4: '底层丝印 BottomSilk (4)',
  11: '板框层 BoardOutline (11)',
  12: '多层通孔 Multi-Layer (12)',
  13: '文档层 Document (13)',
  48: '元件外形层 (48)',
  49: '元件标识层 (49)',
};

const state = {
  status: null,
  providers: [],
  scenarios: [],
  activeScenarioId: null,
  activeContext: {
    label: 'RevA → RevB · housing.stl',
    oldPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\RevA',
    newProjectDir: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\RevB',
    stlPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\housing.stl',
    rulesPath: 'D:\\Antigravity\\jlc-pcb-fit-agent\\benchmarks\\pro-datum\\fixed.json',
    newPcbMember: '',
    rulesJson: '',
  },
  payload: null,
  stage: 'after',
  activeZ: null,
  toolMode: 'select', // 'select' | 'ruler'
  rulerPoints: [],
  selectedPrim: null,
  primIndex: new Map(),
  focusPoint: null,
  viewBox: { x: -10, y: -10, w: 20, h: 20 },
  fitBox: { x: -10, y: -10, w: 20, h: 20 },
  dragging: false,
  dragMoved: false,
  dragStart: null,
  evalReports: [],
  selectedEvalIdx: null,
};

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function selectedSessionId() {
  const sel = $('edaSessionSelect');
  return sel && !sel.classList.contains('hidden') && sel.value ? sel.value : undefined;
}

// Primary view tabs
document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    btn.classList.add('active');
    $(`view-${btn.dataset.view}`).classList.add('active');
    if (btn.dataset.view === 'benchmark') loadEvalResults();
  });
});

// Inspector sub-tabs
function activateSubTab(name) {
  document.querySelectorAll('.sub-tab').forEach((b) => b.classList.toggle('active', b.dataset.sub === name));
  document.querySelectorAll('.sub-pane').forEach((p) => p.classList.toggle('active', p.id === `sub-${name}`));
}
document.querySelectorAll('.sub-tab').forEach((btn) => {
  btn.addEventListener('click', () => activateSubTab(btn.dataset.sub));
});

// Stage toggle (Before / After)
document.querySelectorAll('#compareToggle .seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#compareToggle .seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.stage = btn.dataset.stage;
    state.selectedPrim = null;
    renderCad(false);
    renderVerdict();
    renderSelectedProps();
  });
});

// Layer checkboxes
['layerTop', 'layerBottom', 'layerPads', 'layerSilk', 'layerOutline', 'layerCavity', 'layerBaseline', 'layerAlerts'].forEach(
  (id) => {
    $(id).addEventListener('change', () => renderCad(false));
  }
);
$('btnResetLayers').addEventListener('click', () => {
  ['layerTop', 'layerBottom', 'layerPads', 'layerSilk', 'layerOutline', 'layerCavity', 'layerBaseline', 'layerAlerts'].forEach(
    (id) => {
      $(id).checked = true;
    }
  );
  renderCad(false);
});

// Tool mode (Select vs Ruler)
function setToolMode(mode) {
  state.toolMode = mode;
  $('toolSelect').classList.toggle('active', mode === 'select');
  $('toolRuler').classList.toggle('active', mode === 'ruler');
  document.querySelector('.cad-stage-wrap').classList.toggle('ruler-mode', mode === 'ruler');
  if (mode === 'ruler' && state.rulerPoints.length === 0) {
    $('rulerHud').textContent = '测距尺：点击画布两点测量精确余量 (mm / mil)';
    $('rulerHud').classList.remove('hidden');
  } else if (mode === 'select' && state.rulerPoints.length === 0) {
    $('rulerHud').classList.add('hidden');
  }
}
$('toolSelect').addEventListener('click', () => setToolMode('select'));
$('toolRuler').addEventListener('click', () => setToolMode('ruler'));
$('btnClearRuler').addEventListener('click', () => {
  state.rulerPoints = [];
  $('btnClearRuler').classList.add('hidden');
  $('rulerHud').classList.add('hidden');
  renderCad(false);
});

// ViewBox & ScaleBar
function updateScaleBar() {
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !state.viewBox.w) return;
  const pxPerMm = rect.width / state.viewBox.w;
  const steps = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50];
  let chosen = steps[0];
  for (const s of steps) {
    if (s * pxPerMm <= 78) chosen = s;
  }
  const widthPx = Math.max(18, Math.round(chosen * pxPerMm));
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
  const nw = Math.max(0.4, Math.min(400, vb.w * factor));
  const nh = Math.max(0.4, Math.min(400, vb.h * factor));
  state.viewBox = {
    x: centerX - ((centerX - vb.x) / vb.w) * nw,
    y: centerY - ((centerY - vb.y) / vb.h) * nh,
    w: nw,
    h: nh,
  };
  applyViewBox();
}

function focusOnPoint(xy) {
  if (!Array.isArray(xy) || xy.length < 2) return;
  state.focusPoint = xy;
  const span = Math.max(Math.min(state.fitBox.w, state.fitBox.h) * 0.28, 3.2);
  const aspect = state.fitBox.w / Math.max(state.fitBox.h, 0.1);
  const w = span * Math.max(aspect, 1);
  const h = w / Math.max(aspect, 0.5);
  state.viewBox = { x: xy[0] - w / 2, y: -xy[1] - h / 2, w, h };
  renderCad(false);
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
  if (state.toolMode === 'ruler') {
    const pt = clientToSvg(evt);
    const plotPt = [pt.x, -pt.y];
    if (state.rulerPoints.length >= 2) state.rulerPoints = [plotPt];
    else state.rulerPoints.push(plotPt);
    $('btnClearRuler').classList.remove('hidden');
    if (state.rulerPoints.length === 1) {
      $('rulerHud').textContent = `起点 (${plotPt[0].toFixed(3)}, ${plotPt[1].toFixed(3)}) mm — 点击第二点测量`;
      $('rulerHud').classList.remove('hidden');
    } else {
      const [p1, p2] = state.rulerPoints;
      const dx = p2[0] - p1[0];
      const dy = p2[1] - p1[1];
      const dist = Math.hypot(dx, dy);
      $('rulerHud').textContent = `距离 ${dist.toFixed(3)} mm (${(dist / MM_PER_MIL).toFixed(1)} mil) · ΔX=${Math.abs(dx).toFixed(3)} · ΔY=${Math.abs(dy).toFixed(3)}`;
      $('rulerHud').classList.remove('hidden');
    }
    renderCad(false);
    return;
  }
  state.dragging = true;
  state.dragMoved = false;
  state.dragStart = { clientX: evt.clientX, clientY: evt.clientY, vb: { ...state.viewBox } };
  svg.setPointerCapture(evt.pointerId);
});

svg.addEventListener('pointermove', (evt) => {
  const pt = clientToSvg(evt);
  const mmX = pt.x;
  const mmY = -pt.y;
  $('cursorCoords').textContent = `X: ${mmX.toFixed(3)} mm (${(mmX / MM_PER_MIL).toFixed(1)} mil) · Y: ${mmY.toFixed(3)} mm (${(mmY / MM_PER_MIL).toFixed(1)} mil)`;
  if (!state.dragging || !state.dragStart) return;
  const movePx = Math.hypot(evt.clientX - state.dragStart.clientX, evt.clientY - state.dragStart.clientY);
  if (movePx > 3) state.dragMoved = true;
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

svg.addEventListener('pointerup', (evt) => {
  const wasClick = state.dragging && !state.dragMoved;
  state.dragging = false;
  state.dragStart = null;
  if (wasClick && state.toolMode === 'select') {
    const target = evt.target?.closest?.('[data-prim-key]');
    if (target) {
      const prim = state.primIndex.get(target.dataset.primKey);
      if (prim) {
        state.selectedPrim = prim;
        renderCad(false);
        renderSelectedProps();
        activateSubTab('props');
      }
    }
  }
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

// Active analysis & pcbScene helpers
function getActiveAnalysis() {
  if (!state.payload) return null;
  if (state.payload.afterAnalysis && state.payload.beforeAnalysis) {
    return state.stage === 'after' ? state.payload.afterAnalysis : state.payload.beforeAnalysis;
  }
  return state.payload.analysis || state.payload.beforeAnalysis;
}

function getActivePcbScene() {
  if (!state.payload) return null;
  if (state.payload.afterPcbScene && state.payload.beforePcbScene) {
    return state.stage === 'after' ? state.payload.afterPcbScene : state.payload.beforePcbScene;
  }
  return state.payload.pcbScene || state.payload.beforePcbScene || null;
}

function pointsToPath(pts, closed = true) {
  if (!pts?.length) return '';
  return pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${-y}`).join(' ') + (closed ? ' Z' : '');
}

function computeFitBox(plot, scene) {
  const all = [
    ...(plot?.baseline ?? []),
    ...(plot?.candidate ?? []),
    ...(plot?.cavity?.contour ?? []),
  ];
  if (scene?.outlines?.length) {
    for (const o of scene.outlines) all.push(...(o.points ?? []));
  }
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
  const pad = Math.max(spanX, spanY) * 0.2;
  return { x: minX - pad, y: minY - pad, w: spanX + pad * 2, h: spanY + pad * 2 };
}

function renderCad(resetZoom = false) {
  const active = getActiveAnalysis();
  const plot = active?.plot;
  const scene = getActivePcbScene();
  if (!plot && !scene) {
    $('cadEmpty').classList.remove('hidden');
    $('dimHud').classList.add('hidden');
    $('sceneStats').textContent = '未加载 PCB 图元';
    svg.innerHTML = '';
    return;
  }
  $('cadEmpty').classList.add('hidden');

  if (resetZoom) {
    state.fitBox = computeFitBox(plot, scene);
    state.viewBox = { ...state.fitBox };
    applyViewBox();
  }

  // Board dimensions + trim delta HUD
  const baseDim = active?.result?.baseline?.outline_size_mm;
  const candDim = active?.result?.candidate?.outline_size_mm;
  const beforeDim = state.payload?.beforeAnalysis?.result?.candidate?.outline_size_mm;
  if (baseDim && candDim) {
    let text = `旧板 ${baseDim[0]}×${baseDim[1]} mm → 新板 ${candDim[0]}×${candDim[1]} mm`;
    if (state.payload?.afterAnalysis && state.stage === 'after' && beforeDim) {
      const dw = Number((beforeDim[0] - candDim[0]).toFixed(3));
      const dh = Number((beforeDim[1] - candDim[1]).toFixed(3));
      if (Math.abs(dw) > 0.001 || Math.abs(dh) > 0.001) {
        text += `  |  已安全内缩 ΔW=${dw}mm ΔH=${dh}mm`;
      }
    }
    $('dimHud').textContent = text;
    $('dimHud').classList.remove('hidden');
  } else {
    $('dimHud').classList.add('hidden');
  }

  // Scene primitive stats
  if (scene?.summary) {
    const s = scene.summary;
    $('sceneStats').textContent = `走线 ${s.trackCount} · 铜区 ${s.regionCount} · 焊盘 ${s.padCount} · 过孔 ${s.viaCount} · 器件 ${s.componentCount}${s.conflictCount ? ` · 冲突 ${s.conflictCount}` : ''}`;
  } else {
    $('sceneStats').textContent = '轮廓模式（标准版 JSON / 无 .epcb2 铜层源码）';
  }

  const span = Math.max(state.fitBox.w, state.fitBox.h);
  const sw = Math.max(span * 0.0045, 0.045);
  const fontSize = Math.max(span * 0.022, 0.34);
  state.primIndex.clear();

  const out = [];
  out.push(`<defs>
    <pattern id="interferenceHatch" width="${sw * 5}" height="${sw * 5}" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="${sw * 5}" stroke="#f43f5e" stroke-width="${sw * 1.4}" stroke-opacity="0.65" />
    </pattern>
  </defs>`);

  // Origin crosshair
  out.push(
    `<g stroke="rgba(148,163,184,0.22)" stroke-width="${sw * 0.6}" stroke-dasharray="${sw * 3} ${sw * 3}">` +
      `<line x1="${state.fitBox.x - span}" y1="0" x2="${state.fitBox.x + span * 2}" y2="0" />` +
      `<line x1="0" y1="${state.fitBox.y - span}" x2="0" y2="${state.fitBox.y + span * 2}" />` +
      `</g>`
  );

  // 1. STL Enclosure Cavity
  if ($('layerCavity').checked && plot?.cavity?.contour) {
    const cav = plot.cavity;
    out.push(
      `<path d="${pointsToPath(cav.contour)}" fill="rgba(34,211,238,0.06)" stroke="#22d3ee" stroke-width="${sw * 1.3}" />`
    );
    for (const isl of cav.islands ?? []) {
      out.push(
        `<path d="${pointsToPath(isl)}" fill="rgba(244,63,94,0.24)" stroke="#f43f5e" stroke-width="${sw * 1.15}" />`
      );
    }
  }

  // 2. Baseline Reference Outline
  if ($('layerBaseline').checked && plot?.baseline?.length) {
    out.push(
      `<path d="${pointsToPath(plot.baseline)}" fill="none" stroke="#94a3b8" stroke-width="${sw * 0.9}" stroke-dasharray="${sw * 3} ${sw * 2.5}" opacity="0.7" />`
    );
  }

  // 3. Bottom Layer Copper Regions & Tracks (#3b82f6)
  if ($('layerBottom').checked && scene) {
    for (const r of scene.regions ?? []) {
      if (r.layerId !== 2) continue;
      for (const ring of r.rings ?? []) {
        out.push(`<path d="${pointsToPath(ring)}" fill="rgba(59,130,246,0.24)" stroke="#3b82f6" stroke-width="${sw * 0.5}" />`);
      }
    }
    for (const tr of scene.tracks ?? []) {
      if (tr.layerId !== 2) continue;
      const key = `track:${tr.id}`;
      state.primIndex.set(key, { kind: 'track', ...tr });
      const strokeW = Math.max(tr.widthMm || sw, sw * 0.95);
      const col = tr.isConflict ? '#fbbf24' : '#3b82f6';
      out.push(
        `<path class="pickable" data-prim-key="${escapeHtml(key)}" d="${pointsToPath(tr.points, false)}" fill="none" stroke="${col}" stroke-width="${strokeW}" stroke-linecap="round" stroke-linejoin="round" opacity="0.9" />`
      );
    }
  }

  // 4. Top Layer Copper Regions & Tracks (#ff3333)
  if ($('layerTop').checked && scene) {
    for (const r of scene.regions ?? []) {
      if (r.layerId !== 1 && !(r.layerId >= 15 && r.layerId <= 46)) continue;
      const col = r.layerId === 1 ? '#ff3333' : '#a855f7';
      for (const ring of r.rings ?? []) {
        out.push(`<path d="${pointsToPath(ring)}" fill="${col}" fill-opacity="0.22" stroke="${col}" stroke-width="${sw * 0.5}" />`);
      }
    }
    for (const tr of scene.tracks ?? []) {
      if (tr.layerId !== 1 && !(tr.layerId >= 15 && tr.layerId <= 46)) continue;
      const key = `track:${tr.id}`;
      state.primIndex.set(key, { kind: 'track', ...tr });
      const strokeW = Math.max(tr.widthMm || sw, sw * 0.95);
      const col = tr.isConflict ? '#fbbf24' : tr.layerId === 1 ? '#ff3333' : '#a855f7';
      out.push(
        `<path class="pickable" data-prim-key="${escapeHtml(key)}" d="${pointsToPath(tr.points, false)}" fill="none" stroke="${col}" stroke-width="${strokeW}" stroke-linecap="round" stroke-linejoin="round" opacity="0.94" />`
      );
    }
  }

  // 5. Pads & Vias (JLCEDA Red/Blue SMD + Gold/Silver Multi-Layer + Dark Drill)
  if ($('layerPads').checked && scene) {
    for (const p of scene.pads ?? []) {
      const key = `pad:${p.id}`;
      state.primIndex.set(key, { kind: 'pad', ...p });
      const [x, y] = p.xy;
      const sy = -y;
      const w = Math.max(p.widthMm || 0.4, sw * 2.2);
      const h = Math.max(p.heightMm || 0.4, sw * 2.2);
      let fill = '#e5c07b';
      if (p.layerId === 1) fill = '#ff4d4f';
      else if (p.layerId === 2) fill = '#3b82f6';
      if (!p.plated && p.holeMm > 0) fill = '#94a3b8';
      const stroke = p.netChanged || p.isConflict ? '#f43f5e' : 'rgba(255,255,255,0.28)';
      const strokeW = p.netChanged || p.isConflict ? sw * 1.4 : sw * 0.35;
      const rot = p.angleDeg ? ` transform="rotate(${-p.angleDeg} ${x} ${sy})"` : '';

      if (p.shape === 'RECT' || p.shape === 'ROUNDRECT' || p.shape === 'ROUND_RECT') {
        const rx = p.shape === 'RECT' ? 0 : Math.min(w, h) * 0.2;
        out.push(
          `<rect class="pickable" data-prim-key="${escapeHtml(key)}" x="${x - w / 2}" y="${sy - h / 2}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" fill-opacity="0.9" stroke="${stroke}" stroke-width="${strokeW}"${rot} />`
        );
      } else {
        out.push(
          `<ellipse class="pickable" data-prim-key="${escapeHtml(key)}" cx="${x}" cy="${sy}" rx="${w / 2}" ry="${h / 2}" fill="${fill}" fill-opacity="0.9" stroke="${stroke}" stroke-width="${strokeW}"${rot} />`
        );
      }
      if (p.holeMm > 0) {
        out.push(
          `<circle cx="${x}" cy="${sy}" r="${Math.max(p.holeMm / 2, sw * 0.8)}" fill="#0a0d12" stroke="#475569" stroke-width="${sw * 0.3}" pointer-events="none" />`
        );
      }
    }

    for (const v of scene.vias ?? []) {
      const key = `via:${v.id}`;
      state.primIndex.set(key, { kind: 'via', ...v });
      const [x, y] = v.xy;
      const sy = -y;
      out.push(
        `<circle class="pickable" data-prim-key="${escapeHtml(key)}" cx="${x}" cy="${sy}" r="${Math.max(v.outerMm / 2, sw * 1.4)}" fill="#cbd5e1" stroke="#475569" stroke-width="${sw * 0.3}" />` +
          `<circle cx="${x}" cy="${sy}" r="${Math.max(v.holeMm / 2, sw * 0.6)}" fill="#0a0d12" pointer-events="none" />`
      );
    }
  }

  // 6. Silkscreen & Component Designators (#facc15)
  if ($('layerSilk').checked && scene) {
    for (const s of scene.silkscreen ?? []) {
      const col = s.layerId === 4 ? '#a3e635' : '#facc15';
      out.push(
        `<path d="${pointsToPath(s.points, false)}" fill="none" stroke="${col}" stroke-width="${Math.max(s.widthMm * 0.8, sw * 0.55)}" opacity="0.72" pointer-events="none" />`
      );
    }
    for (const comp of scene.components ?? []) {
      const key = `comp:${comp.id}`;
      state.primIndex.set(key, { kind: 'component', ...comp });
      const [x, y] = comp.labelXy ?? comp.xy;
      const sy = -y;
      const col = comp.layerId === 2 ? '#bef264' : '#fde047';
      out.push(
        `<text class="pickable" data-prim-key="${escapeHtml(key)}" x="${x}" y="${sy}" fill="${col}" font-size="${fontSize * 0.95}" font-family="var(--mono)" font-weight="700" text-anchor="middle" dominant-baseline="central" paint-order="stroke" stroke="#0a0d12" stroke-width="${sw * 1.1}">${escapeHtml(comp.designator)}</text>`
      );
    }
  }

  // 7. Candidate BoardOutline (#ff00ff JLCEDA Magenta) + Interference Hatch
  if ($('layerOutline').checked && plot?.candidate?.length) {
    const activeCav =
      (active?.result?.cavity_checks ?? []).find((c) => c.z_mm === state.activeZ) ??
      active?.result?.cavity_checks?.[0];
    const hasInterference = activeCav?.candidate?.status === 'fail' || (activeCav?.candidate?.outside_area_mm2 ?? 0) > 0;
    if (hasInterference) {
      out.push(
        `<path d="${pointsToPath(plot.candidate)}" fill="url(#interferenceHatch)" fill-opacity="0.35" stroke="none" pointer-events="none" />`
      );
    }
    out.push(
      `<path d="${pointsToPath(plot.candidate)}" fill="none" stroke="#ff00ff" stroke-width="${sw * 1.4}" />`
    );
  }

  // 8. Conflicts, Net Changes & Hole Drift Alerts
  if ($('layerAlerts').checked) {
    // Drifted holes from acceptance plot.targets
    for (const t of plot?.targets ?? []) {
      const isFail = t.status === 'fail';
      if (t.target_xy_mm) {
        const [tx, ty] = t.target_xy_mm;
        out.push(
          `<circle cx="${tx}" cy="${-ty}" r="${sw * 4.2}" fill="none" stroke="#10b981" stroke-width="${sw * 0.9}" stroke-dasharray="${sw * 2} ${sw * 1.5}" />`
        );
      }
      if (t.candidate_xy_mm) {
        const [cx, cy] = t.candidate_xy_mm;
        const col = isFail ? '#f43f5e' : '#f59e0b';
        out.push(
          `<circle cx="${cx}" cy="${-cy}" r="${sw * 3.8}" fill="${isFail ? 'rgba(244,63,94,0.22)' : 'none'}" stroke="${col}" stroke-width="${sw * 1.2}" />`
        );
        if (isFail && t.target_xy_mm) {
          const [tx, ty] = t.target_xy_mm;
          out.push(
            `<line x1="${tx}" y1="${-ty}" x2="${cx}" y2="${-cy}" stroke="#f43f5e" stroke-width="${sw * 1.2}" />`
          );
          if (t.offset_mm != null) {
            const mx = (tx + cx) / 2;
            const my = -(ty + cy) / 2 - sw * 3.5;
            out.push(
              `<text x="${mx}" y="${my}" fill="#fda4af" font-size="${fontSize * 0.9}" font-family="var(--mono)" font-weight="700" text-anchor="middle" paint-order="stroke" stroke="#0a0d12" stroke-width="${sw * 1.4}">Δ ${t.offset_mm}mm</text>`
            );
          }
        }
      }
    }

    // Copper conflicts
    for (const cf of scene?.conflicts ?? []) {
      if (!cf.xy) continue;
      const [cx, cy] = cf.xy;
      out.push(
        `<g class="pulse-halo" pointer-events="none">` +
          `<circle cx="${cx}" cy="${-cy}" r="${sw * 6.5}" fill="rgba(245,158,11,0.16)" stroke="#fbbf24" stroke-width="${sw * 1.4}" />` +
          `<text x="${cx}" y="${-cy - sw * 8}" fill="#fde68a" font-size="${fontSize * 0.92}" font-family="var(--mono)" font-weight="700" text-anchor="middle" paint-order="stroke" stroke="#0a0d12" stroke-width="${sw * 1.5}">⚡ ${escapeHtml(cf.netName || cf.id)}${cf.distance_mm != null ? ` (${cf.distance_mm}mm)` : ''}</text>` +
          `</g>`
      );
    }

    // Net-changed pads (e.g., BT1.2: GND -> CELL_MID)
    for (const p of scene?.pads ?? []) {
      if (!p.netChanged) continue;
      const [px, py] = p.xy;
      out.push(
        `<g class="pulse-halo" pointer-events="none">` +
          `<circle cx="${px}" cy="${-py}" r="${Math.max(p.widthMm, p.heightMm) * 0.9}" fill="rgba(244,63,94,0.18)" stroke="#f43f5e" stroke-width="${sw * 1.5}" />` +
          `<text x="${px}" y="${-py - Math.max(p.heightMm, sw * 8)}" fill="#fda4af" font-size="${fontSize * 0.95}" font-family="var(--mono)" font-weight="700" text-anchor="middle" paint-order="stroke" stroke="#0a0d12" stroke-width="${sw * 1.6}">⚡ ${escapeHtml(p.pinName)}: ${escapeHtml(p.netChanged.before)} → ${escapeHtml(p.netChanged.after)}</text>` +
          `</g>`
      );
    }
  }

  // 9. Selected Primitive Highlight
  if (state.selectedPrim) {
    const sp = state.selectedPrim;
    if (sp.points?.length) {
      out.push(
        `<path d="${pointsToPath(sp.points, false)}" fill="none" stroke="#38bdf8" stroke-width="${Math.max((sp.widthMm || sw) * 1.6, sw * 2.2)}" stroke-linecap="round" opacity="0.85" pointer-events="none" />`
      );
    } else if (sp.xy) {
      const [sx, sy] = sp.xy;
      const r = Math.max((sp.widthMm || sp.outerMm || 1) * 0.75, sw * 5);
      out.push(
        `<circle cx="${sx}" cy="${-sy}" r="${r}" fill="none" stroke="#38bdf8" stroke-width="${sw * 1.5}" stroke-dasharray="${sw * 2} ${sw * 1.5}" pointer-events="none" />`
      );
    }
  }

  // 10. Focus Reticle
  if (state.focusPoint) {
    const [fx, fy] = state.focusPoint;
    const r = sw * 7.5;
    out.push(
      `<g class="pulse-halo" stroke="#38bdf8" stroke-width="${sw * 1.2}" fill="none" pointer-events="none">` +
        `<circle cx="${fx}" cy="${-fy}" r="${r}" />` +
        `<line x1="${fx - r * 1.5}" y1="${-fy}" x2="${fx + r * 1.5}" y2="${-fy}" />` +
        `<line x1="${fx}" y1="${-fy - r * 1.5}" x2="${fx}" y2="${-fy + r * 1.5}" />` +
        `</g>`
    );
  }

  // 11. 2-Point Ruler Overlay
  if (state.rulerPoints.length > 0) {
    const [p1, p2] = state.rulerPoints;
    out.push(`<circle cx="${p1[0]}" cy="${-p1[1]}" r="${sw * 2.6}" fill="#38bdf8" pointer-events="none" />`);
    if (p2) {
      const dist = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
      const mx = (p1[0] + p2[0]) / 2;
      const my = -(p1[1] + p2[1]) / 2 - sw * 3.5;
      out.push(
        `<line x1="${p1[0]}" y1="${-p1[1]}" x2="${p2[0]}" y2="${-p2[1]}" stroke="#38bdf8" stroke-width="${sw * 1.2}" stroke-dasharray="${sw * 2.5} ${sw * 1.5}" pointer-events="none" />` +
          `<circle cx="${p2[0]}" cy="${-p2[1]}" r="${sw * 2.6}" fill="#38bdf8" pointer-events="none" />` +
          `<text x="${mx}" y="${my}" fill="#e0f2fe" font-size="${fontSize * 0.95}" font-family="var(--mono)" font-weight="700" text-anchor="middle" paint-order="stroke" stroke="#0a0d12" stroke-width="${sw * 1.5}">${dist.toFixed(3)} mm</text>`
      );
    }
  }

  svg.innerHTML = out.join('');
}

// Slice strip
function renderSliceStrip() {
  const active = getActiveAnalysis();
  const cavs = active?.result?.cavity_checks ?? [];
  const strip = $('sliceStrip');
  if (cavs.length <= 1) {
    strip.classList.add('hidden');
    const z = cavs[0]?.z_mm ?? active?.plot?.cavity?.z;
    $('activeZBadge').textContent = z != null ? `Z = ${z} mm` : 'Z = — mm';
    state.activeZ = z ?? null;
    return;
  }
  if (state.activeZ == null || !cavs.some((c) => c.z_mm === state.activeZ)) {
    state.activeZ = (cavs.find((c) => c.status === 'fail') ?? cavs[0]).z_mm;
  }
  strip.classList.remove('hidden');
  strip.innerHTML = '<span class="mono-tag">多截面 Z：</span>';
  for (const c of cavs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `slice-pill ${c.status === 'fail' ? 'fail' : 'pass'}${c.z_mm === state.activeZ ? ' active' : ''}`;
    btn.textContent = `Z=${c.z_mm}mm · 余量 ${c.candidate?.clearance_mm ?? '—'}mm (${c.status.toUpperCase()})`;
    btn.addEventListener('click', () => {
      state.activeZ = c.z_mm;
      renderSliceStrip();
      renderVerdict();
      renderCad(false);
    });
    strip.appendChild(btn);
  }
  $('activeZBadge').textContent = `Z = ${state.activeZ} mm`;
}

// Gates & Verdict
function setGate(n, status, badgeText, desc) {
  const card = $(`gate${n}Card`);
  card.className = `gate-card ${status}`;
  $(`gate${n}Badge`).textContent = badgeText;
  $(`gate${n}Desc`).textContent = desc;
}

function renderVerdict() {
  const p = state.payload;
  const active = getActiveAnalysis();
  const res = active?.result;
  if (!p || !res) return;

  const isPendingDrc = p.finalStatus === 'unknown' && p.repair?.committed === true;
  const card = $('verdictCard');
  const map = {
    pass: { cls: 'pass', pill: 'PASS · 验收通过', headline: '板壳余量、定位孔与焊盘锁网全项通过' },
    repaired: { cls: 'pass', pill: 'REPAIRED · 安全修复', headline: '已在隔离副本完成机械修补并通过门禁' },
    blocked: { cls: 'warn', pill: 'BLOCKED · 高风险拦截', headline: '检测到涉铜/器件冲突，已保护源码并输出 ECO' },
    rolled_back: { cls: 'rollback', pill: 'ROLLED BACK · 原子回滚', headline: '门禁复验未通过，副本已恢复至改前 SHA-256' },
    fail: { cls: 'fail', pill: 'FAIL · 验收不通过', headline: '检测到板壳干涉、孔位偏移或锁网变动' },
    unknown: isPendingDrc
      ? { cls: 'warn', pill: '待终验 DRC (2/3 已过)', headline: '隔离副本已修好并通过格式与几何门禁，待跑真机 PCB_Drc' }
      : { cls: 'warn', pill: 'UNKNOWN · 待复核', headline: p.summary || '请人工复核关键约束项' },
  };
  const meta = map[p.finalStatus] || map.unknown;
  card.className = `verdict-card ${meta.cls}`;
  $('verdictLabel').textContent = meta.pill;
  $('verdictHeadline').textContent = meta.headline;
  $('verdictDuration').textContent = p.durationMs != null ? `${p.durationMs} ms` : '— ms';

  const cavs = res.cavity_checks ?? [];
  const selectedCav = cavs.find((c) => c.z_mm === state.activeZ) ?? cavs[0];
  $('kpiClearance').textContent = selectedCav?.candidate?.clearance_mm != null ? `${selectedCav.candidate.clearance_mm} mm` : '—';
  $('kpiOutside').textContent = selectedCav?.candidate?.outside_area_mm2 != null ? `${selectedCav.candidate.outside_area_mm2} mm²` : '—';

  const offsets = (res.hole_checks ?? [])
    .flatMap((h) => h.measurements ?? [])
    .map((m) => m.offset_mm)
    .filter((v) => typeof v === 'number');
  $('kpiHoleOffset').textContent = offsets.length ? `${Math.max(...offsets)} mm` : '—';
  $('kpiPadNet').textContent = res.pad_net_check ? `${res.pad_net_check.changes?.length ?? 0} 处变动` : '未启用';

  // Gates
  const g = p.repair?.gates;
  if (g) {
    if (g.format) {
      setGate(1, g.format.passed ? 'pass' : 'fail', g.format.passed ? 'PASS' : 'FAIL',
        `Error=${g.format.afterSummary?.error ?? 0} · 新增=${g.format.addedErrors ?? 0}`);
    } else {
      setGate(1, 'warn', 'SKIP', '预检阶段已拦截，未改写文件');
    }
    if (g.geometry) {
      setGate(2, g.geometry.passed ? 'pass' : 'fail', g.geometry.passed ? 'PASS' : 'FAIL',
        `几何 ${String(g.geometry.status || '').toUpperCase()} · 锁网变 ${res.pad_net_check?.changes?.length ?? 0}`);
    } else {
      setGate(2, res.status === 'pass' ? 'pass' : 'fail', res.status.toUpperCase(), '基于原始候选工程判定');
    }
    if (g.drc) {
      const skipped = g.drc.skipped;
      setGate(3, skipped ? 'warn' : g.drc.passed ? 'pass' : 'fail',
        skipped ? '待终验' : g.drc.passed ? 'PASS' : 'ROLLBACK',
        skipped ? '未勾选真机 PCB_Drc（可左栏一键补跑）' : g.drc.passed ? '真机 PCB_Drc 新增 0 违例' : `新增 ${g.drc.addedViolations ?? 1} 违例已回滚`);
    } else {
      setGate(3, 'warn', 'SKIP', '未进入改后 DRC 阶段');
    }
  } else {
    setGate(1, 'pass', 'READ-ONLY', '只读检测未修改源码');
    setGate(2, res.status === 'pass' ? 'pass' : 'fail', res.status.toUpperCase(), '多截面几何与锁网核验');
    setGate(3, 'warn', 'N/A', '纯分析场景未触发修补');
  }

  // SHA Proof
  const shaCard = $('shaProofCard');
  if (p.repair?.beforeSha256) {
    shaCard.classList.remove('hidden');
    $('shaBefore').textContent = p.repair.beforeSha256;
    const afterSha = p.repair.restoredSha256 || p.repair.afterSha256 || p.repair.beforeSha256;
    $('shaAfter').textContent = afterSha;
    if (p.repair.rolledBack) {
      $('shaAfterLabel').textContent = '回滚';
      $('shaMatchBadge').textContent = afterSha === p.repair.beforeSha256 ? 'SHA-256 100% 还原' : '校验异常';
    } else if (!p.repair.committed) {
      $('shaAfterLabel').textContent = '源码';
      $('shaMatchBadge').textContent = '源码 0 改动';
    } else {
      $('shaAfterLabel').textContent = '副本';
      $('shaMatchBadge').textContent = '已安全写入隔离副本';
    }
  } else {
    shaCard.classList.add('hidden');
  }
}

// Live JLCEDA Pro Locate helper
async function locateInJlcEda({ primitiveIds = [], netName = '', markers = [] } = {}) {
  try {
    const res = await fetch('/api/eda-locate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: selectedSessionId(),
        primitiveIds,
        netName,
        markers,
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '定位失败');
    const parts = [];
    if (primitiveIds.length) parts.push(`选中图元 ${primitiveIds.join(',')}`);
    if (netName) parts.push(`高亮网络 ${netName}`);
    if (markers.length) parts.push(`打标 ${markers.length} 处`);
    showToast(`已同步到嘉立创 EDA 画布：${parts.join(' + ') || '完成'}`);
  } catch (err) {
    showToast(err.message);
  }
}

// ECO & Defect List
function renderEcoList() {
  const items = state.payload?.ecoItems ?? [];
  $('ecoCount').textContent = String(items.length);
  const el = $('ecoList');
  if (!items.length) {
    el.innerHTML = '<div class="empty-msg">当前无待处理的人工 ECO 冲突项，所有检查均满足约束。</div>';
    return;
  }
  el.innerHTML = '';
  const scene = getActivePcbScene();
  for (const item of items) {
    const card = document.createElement('div');
    card.className = `eco-card ${item.severity === 'critical' ? 'critical' : ''}`;
    // Try to resolve plot xy for this ECO item (from conflict or pad or locationMm)
    let focusXy = Array.isArray(item.locationMm) ? item.locationMm : null;
    if (!focusXy && scene) {
      const matchedPad = (scene.pads ?? []).find((p) => p.pinName === item.primitiveId || p.id === item.primitiveId);
      const matchedCf = (scene.conflicts ?? []).find((c) => c.id === item.primitiveId);
      focusXy = matchedPad?.xy ?? matchedCf?.xy ?? null;
    }
    const cleanPrimId =
      item.primitiveId && !String(item.primitiveId).includes('OUTLINE') && !String(item.primitiveId).includes('.')
        ? item.primitiveId
        : null;
    const cleanNet =
      item.netName && item.netName !== '-' && item.netName !== '(无网络)'
        ? String(item.netName).split('→').at(-1).trim()
        : '';

    card.innerHTML = `
      <div class="eco-head">
        <span>${escapeHtml(item.category || '人工复核项')}</span>
        <span class="eco-net">${escapeHtml(item.netName || '-')}</span>
      </div>
      <div class="eco-meta">图元: ${escapeHtml(item.primitiveId || '-')} · 层: ${escapeHtml(LAYER_NAMES[item.layerId] || item.layerId || '-')}</div>
      <div class="eco-msg">${escapeHtml(item.message || '')}</div>
      <div class="eco-act">${escapeHtml(item.action || '')}</div>
      <div class="eco-btns">
        ${focusXy ? `<button type="button" class="icon-btn btn-eco-focus">🔍 画布聚焦</button>` : ''}
        <button type="button" class="icon-btn btn-eco-eda">🎯 在嘉立创选中修线</button>
      </div>
    `;
    const btnFocus = card.querySelector('.btn-eco-focus');
    if (btnFocus) btnFocus.addEventListener('click', () => focusOnPoint(focusXy));
    card.querySelector('.btn-eco-eda').addEventListener('click', () =>
      locateInJlcEda({
        primitiveIds: cleanPrimId ? [cleanPrimId] : [],
        netName: cleanNet,
        markers: state.payload?.markers ?? [],
      })
    );
    el.appendChild(card);
  }
}

// Selected Primitive JLCEDA Property Inspector
function renderSelectedProps() {
  const box = $('propInspector');
  const p = state.selectedPrim;
  if (!p) {
    box.innerHTML =
      '<div class="empty-msg">在中间画布点击任意铜线、焊盘、过孔或器件，即可查看其嘉立创图元属性并一键同步到真机画布选中。</div>';
    return;
  }
  const rows = [
    ['图元类型', p.kind.toUpperCase()],
    ['图元 ID', p.id],
    ['所在图层', LAYER_NAMES[p.layerId] || String(p.layerId ?? '-')],
    ['所属网络', p.netName || '(无网络)'],
  ];
  if (p.pinName) rows.push(['器件引脚', p.pinName]);
  if (p.designator) rows.push(['器件位号', p.designator]);
  if (p.modelName) rows.push(['器件型号', p.modelName]);
  if (p.xy) rows.push(['装配坐标 (mm)', `${p.xy[0]}, ${p.xy[1]}`]);
  if (p.rawMil || p.rawCenterMil) {
    const rm = p.rawMil || p.rawCenterMil;
    rows.push(['PCB 坐标 (mil)', `${rm[0]}, ${rm[1]}`]);
  }
  if (p.widthMm != null && p.heightMm != null) rows.push(['焊盘尺寸 (mm)', `${p.widthMm} × ${p.heightMm}`]);
  else if (p.widthMm != null) rows.push(['走线线宽 (mm)', `${p.widthMm} mm`]);
  if (p.holeMm) rows.push(['钻孔直径 (mm)', `${p.holeMm} mm (${p.plated ? '金属化' : '非金属化'})`]);
  if (p.outerMm) rows.push(['过孔外径 (mm)', `${p.outerMm} mm`]);
  if (p.netChanged) rows.push(['锁网变更告警', `${p.netChanged.before} → ${p.netChanged.after}`]);
  if (p.isConflict && p.conflictDistanceMm != null) rows.push(['距裁切区净距', `${p.conflictDistanceMm} mm（触发安全拦截）`]);

  box.innerHTML = `
    <table class="prop-table">
      <tbody>
        ${rows.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join('')}
      </tbody>
    </table>
    <div class="prop-actions">
      <button type="button" id="btnLocateSelectedPrim" class="btn btn-accent btn-sm">🎯 在嘉立创画布选中并缩放</button>
      ${p.xy ? `<button type="button" id="btnFocusSelectedPrim" class="icon-btn">画布居中</button>` : ''}
    </div>
  `;
  $('btnLocateSelectedPrim').addEventListener('click', () =>
    locateInJlcEda({
      primitiveIds: [p.id],
      netName: p.netName || '',
    })
  );
  const btnFocus = $('btnFocusSelectedPrim');
  if (btnFocus) btnFocus.addEventListener('click', () => focusOnPoint(p.xy));
}

// Human-readable engineering step cards inside AI Agent Chat Stream
function formatHumanTraceStep(item) {
  const tool = item.tool || item.phase || 'step';
  const raw = String(item.summary || '');
  if (tool === 'analyze_enclosure_fit' && raw === 'fail') {
    return { cls: 'fail', text: '确定性几何/孔位/锁网检出不合格项，进入障碍预检与决策。' };
  }
  if (tool === 'analyze_enclosure_fit' && raw === 'pass') {
    return { cls: 'pass', text: '多截面内腔余量、安装孔与焊盘锁网全部达标。' };
  }
  if (tool === 'scan_copper_obstacles') {
    return { cls: item.status === 'warn' ? 'warn' : 'pass', text: raw === 'scanned' ? '已完成铜箔、过孔与器件安全净距扫描。' : raw };
  }
  if (tool === 'gated_repair_outline' || tool === 'gated_repair_hole') {
    if (raw === 'unknown') {
      return { cls: 'warn', text: '已在隔离副本完成修补且通过 Gate 1 格式 + Gate 2 几何锁网；真机 PCB_Drc 待终验。' };
    }
    if (raw === 'repaired') {
      return { cls: 'pass', text: '隔离副本修补已通过全部三重确定性门禁并安全提交。' };
    }
    if (raw === 'blocked') {
      return { cls: 'warn', text: '白名单安全预检拦截：存在涉铜或器件干涉，拒绝盲改源码。' };
    }
  }
  return {
    cls: item.status === 'pass' ? 'pass' : item.status === 'fail' ? 'fail' : item.status === 'warn' ? 'warn' : '',
    text: raw,
  };
}

function appendUserMessage(text) {
  const div = document.createElement('div');
  div.className = 'msg-user';
  div.textContent = text;
  $('chatStream').appendChild(div);
  $('chatStream').scrollTop = $('chatStream').scrollHeight;
}

function appendAgentCard(payload, titleLabel = 'Fit-Agent 硬件副驾') {
  const card = document.createElement('div');
  card.className = 'msg-agent';
  const res = (payload.afterAnalysis || payload.analysis || payload.beforeAnalysis)?.result;
  const isPendingDrc = payload.finalStatus === 'unknown' && payload.repair?.committed === true;

  const badgeText = isPendingDrc
    ? '待终验 DRC (2/3 已过)'
    : String(payload.finalStatus || 'done').toUpperCase();
  const badgeCls =
    payload.finalStatus === 'pass' || payload.finalStatus === 'repaired'
      ? 'done'
      : payload.finalStatus === 'fail'
        ? 'fail'
        : 'warn';

  // Engineering summary sentence
  const findings = [];
  const cav = res?.cavity_checks?.find((c) => c.status === 'fail') ?? res?.cavity_checks?.[0];
  if (cav?.candidate) {
    if (cav.candidate.outside_area_mm2 > 0) {
      findings.push(`Z=${cav.z_mm}mm 越界 ${cav.candidate.outside_area_mm2} mm²（余量 ${cav.candidate.clearance_mm} mm）`);
    } else {
      findings.push(`Z=${cav.z_mm}mm 最小余量 ${cav.candidate.clearance_mm} mm`);
    }
  }
  const holeFails = (res?.hole_checks ?? []).flatMap((h) => (h.measurements ?? []).filter((m) => m.status === 'fail'));
  if (holeFails.length) {
    findings.push(`${holeFails.length} 处安装孔偏移（最大 Δ ${Math.max(...holeFails.map((h) => h.offset_mm || 0))} mm）`);
  }
  if (res?.pad_net_check?.changes?.length) {
    const ch = res.pad_net_check.changes[0];
    findings.push(`锁网异常 ${ch.pin}: ${ch.before} → ${ch.after}`);
  }
  if (payload.repair?.conflicts?.length) {
    const cf = payload.repair.conflicts[0];
    findings.push(`涉铜拦截 ${cf.netName || cf.id}（净距 ${cf.distance_mm ?? 0} mm）`);
  }

  const planHtml = (payload.ledger?.plan ?? [])
    .map((s) => {
      const cls =
        s.status === 'completed'
          ? 'done'
          : isPendingDrc && s.status === 'failed'
            ? 'warn'
            : s.status === 'failed'
              ? 'fail'
              : '';
      const shortStatus = isPendingDrc && s.status === 'failed' ? '待DRC' : s.status;
      return `<span class="plan-pill ${cls}" title="${escapeHtml(s.goal)}">#${s.step} ${escapeHtml(shortStatus)}</span>`;
    })
    .join('');

  const traceItems = (payload.trace ?? []).filter((t) => t.summary && t.phase !== 'observe' || t.summary !== 'fail' || payload.trace.length <= 6);
  const stepsHtml = traceItems
    .slice(0, 8)
    .map((t) => {
      const h = formatHumanTraceStep(t);
      return `<div class="step-item ${h.cls}"><div class="step-head"><span>${escapeHtml((t.phase || 'step').toUpperCase())}</span><span>${escapeHtml(t.tool || '')}</span></div><div class="step-text">${escapeHtml(h.text)}</div></div>`;
    })
    .join('');

  card.innerHTML = `
    <div class="msg-agent-head">
      <span class="agent-role">🤖 ${escapeHtml(titleLabel)}</span>
      <span class="plan-pill ${badgeCls}">${escapeHtml(badgeText)}</span>
    </div>
    <div class="msg-summary">${escapeHtml(payload.summary || findings.join(' · ') || '已完成板壳装配与安全门禁分析。')}</div>
    ${planHtml ? `<div class="plan-mini-list">${planHtml}</div>` : ''}
    ${stepsHtml ? `<div class="step-cards">${stepsHtml}</div>` : ''}
    <div class="msg-actions"></div>
  `;

  const actRow = card.querySelector('.msg-actions');
  if (isPendingDrc) {
    const btnDrc = document.createElement('button');
    btnDrc.type = 'button';
    btnDrc.className = 'btn btn-amber btn-sm';
    btnDrc.textContent = '▶ 调用嘉立创执行真机 PCB_Drc 终验';
    btnDrc.addEventListener('click', () => {
      $('agentLiveDrc').checked = true;
      $('agentForm').requestSubmit();
    });
    actRow.appendChild(btnDrc);
  }
  if ((payload.ecoItems ?? []).length) {
    const btnEco = document.createElement('button');
    btnEco.type = 'button';
    btnEco.className = 'icon-btn';
    btnEco.textContent = `查看 ${payload.ecoItems.length} 项人工 ECO`;
    btnEco.addEventListener('click', () => activateSubTab('eco'));
    actRow.appendChild(btnEco);
  }
  if ((payload.markers ?? []).length) {
    const btnMark = document.createElement('button');
    btnMark.type = 'button';
    btnMark.className = 'icon-btn';
    btnMark.textContent = '🎯 高亮到嘉立创真机';
    btnMark.addEventListener('click', () => locateInJlcEda({ markers: payload.markers }));
    actRow.appendChild(btnMark);
  }

  $('chatStream').appendChild(card);
  $('chatStream').scrollTop = $('chatStream').scrollHeight;
}

// Apply payload across entire unified workspace
function applyPayload(data, title = 'Fit-Agent 硬件副驾') {
  state.payload = data;
  state.stage = data.afterAnalysis ? 'after' : 'before';
  state.activeZ = null;
  state.focusPoint = null;
  state.selectedPrim = null;
  state.rulerPoints = [];
  $('btnClearRuler').classList.add('hidden');
  $('rulerHud').classList.add('hidden');

  // Compare toggle
  const compare = $('compareToggle');
  if (data.afterAnalysis && data.beforeAnalysis) {
    compare.classList.remove('hidden');
    compare.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.stage === 'after'));
  } else {
    compare.classList.add('hidden');
  }

  // Honest simulation banner
  const simBanner = $('simBanner');
  if (data.simulated && data.simulationNote) {
    simBanner.textContent = data.simulationNote;
    simBanner.classList.remove('hidden');
  } else {
    simBanner.classList.add('hidden');
  }

  $('btnExportHtml').disabled = !data.htmlReport;
  $('btnExportJson').disabled = false;
  $('btnHighlightEda').disabled = !(data.markers?.length > 0);

  const { htmlReport, ...jsonOnly } = data;
  $('rawJson').textContent = JSON.stringify(jsonOnly, null, 2);

  renderSliceStrip();
  renderVerdict();
  renderEcoList();
  renderSelectedProps();
  renderCad(true);
  appendAgentCard(data, title);
}

// Sync activeContext when choosing a scenario so chatting with Agent targets the same board!
function syncContextForScenario(scenarioId) {
  const root = state.status?.repoRoot || 'D:\\Antigravity\\jlc-pcb-fit-agent';
  if (scenarioId.startsWith('card-demo-')) {
    const revMap = {
      'card-demo-pass': 'RevC',
      'card-demo-hole-drift': 'RevC-test-hole-0p8mm',
      'card-demo-net-drift': 'RevC-test-net',
    };
    const rev = revMap[scenarioId] || 'RevC';
    state.activeContext = {
      label: `卡套双层板 RevB → ${rev} · B-Electronics-spacer.stl`,
      oldPath: 'D:\\ptu建模\\work\\pcb-revision-regression-demo\\RevB',
      newProjectDir: `D:\\ptu建模\\work\\pcb-revision-regression-demo\\${rev}`,
      stlPath: 'D:\\ptu建模\\work\\pcb-revision-regression-demo\\B-Electronics-spacer.stl',
      rulesPath: 'D:\\ptu建模\\work\\pcb-revision-regression-demo\\portable-examples\\card.json',
      newPcbMember: 'pcb/PCB2.epcb2',
      rulesJson: '',
    };
  } else if (scenarioId === 'four-layer-inner-block') {
    const dir = root + '/benchmarks/four-layer-dense';
    state.activeContext = {
      label: '四层板 RevA → RevB-inner-conflict · housing.stl',
      oldPath: dir + '/RevA',
      newProjectDir: dir + '/RevB-inner-conflict',
      stlPath: dir + '/housing.stl',
      rulesPath: dir + '/fixed.json',
      newPcbMember: 'pcb/PCB1.epcb2',
      rulesJson: '',
    };
  } else if (scenarioId.startsWith('pro-datum-')) {
    const isShift = scenarioId === 'pro-datum-origin-shift';
    const isRounded = scenarioId === 'pro-datum-rounded-repair';
    const isBoss = scenarioId === 'pro-datum-boss';
    state.activeContext = {
      scenarioId: isRounded ? scenarioId : undefined,
      label: isRounded ? 'pro-datum RevB 圆角副本 · housing.stl' : `pro-datum ${isShift ? 'RevA → RevB-origin-shifted' : isBoss ? 'RevA · housing-with-boss.stl' : 'RevA → RevB · housing.stl'}`,
      oldPath: `${root}\\benchmarks\\pro-datum\\RevA`,
      newProjectDir: `${root}\\benchmarks\\pro-datum\\${isShift ? 'RevB-origin-shifted' : isBoss ? 'RevA' : 'RevB'}`,
      stlPath: `${root}\\benchmarks\\pro-datum\\${isBoss ? 'housing-with-boss.stl' : 'housing.stl'}`,
      rulesPath: `${root}\\benchmarks\\pro-datum\\${isShift ? 'datum-points.json' : 'fixed.json'}`,
      newPcbMember: '',
      rulesJson: '',
    };
  } else {
    state.activeContext.scenarioId = undefined;
    state.activeContext.label = scenarioId;
  }
  $('ctxSummary').textContent = state.activeContext.label;
}

async function runScenarioById(id, silentUserMsg = false) {
  state.activeScenarioId = id;
  $('scenarioSelect').value = id;
  document.querySelectorAll('#quickShowcaseBar .chip-btn').forEach((b) => b.classList.toggle('active', b.dataset.scId === id));
  syncContextForScenario(id);
  const sc = state.scenarios.find((s) => s.id === id);
  if (!silentUserMsg && sc) {
    appendUserMessage(`加载工程场景：${sc.title}`);
  }
  try {
    const res = await fetch('/api/run-scenario', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarioId: id }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '场景运行失败');
    applyPayload(data, sc?.title || id);
  } catch (err) {
    showToast(`执行失败：${err.message}`);
  }
}

// Exports & Header Actions
$('btnExportHtml').addEventListener('click', () => {
  if (!state.payload?.htmlReport) return;
  downloadFile(`fit-report-${state.activeScenarioId || 'agent'}.html`, state.payload.htmlReport, 'text/html;charset=utf-8');
});
$('btnExportJson').addEventListener('click', () => {
  if (!state.payload) return;
  const { htmlReport, ...jsonOnly } = state.payload;
  downloadFile(`fit-evidence-${state.activeScenarioId || 'agent'}.json`, JSON.stringify(jsonOnly, null, 2), 'application/json');
});
$('btnCopyJson').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('rawJson').textContent);
    showToast('已复制 JSON 证据');
  } catch {
    showToast('复制失败，请手动选中复制');
  }
});
$('btnHighlightEda').addEventListener('click', () => {
  if (!state.payload?.markers?.length) {
    showToast('当前场景无可高亮的违规或偏移标记');
    return;
  }
  locateInJlcEda({ markers: state.payload.markers });
});

$('btnReadEdaCtx').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/eda-active-context', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: selectedSessionId() }),
    });
    const data = await res.json();
    if (!data.ok) {
      showToast(data.error || '未读取到打开的嘉立创工程');
      return;
    }
    const projName = data.context?.project?.friendlyName || data.context?.project?.name || '未打开工程';
    const docTitle = data.context?.document?.name || data.context?.document?.title || '无活动文档';
    const selCount = data.context?.selectedIds?.length ?? 0;
    appendUserMessage('读取当前嘉立创 EDA 专业版活动画布状态');
    const div = document.createElement('div');
    div.className = 'msg-agent';
    div.innerHTML = `
      <div class="msg-agent-head"><span class="agent-role">🔗 嘉立创真机上下文</span><span class="plan-pill done">CONNECTED</span></div>
      <div class="msg-summary">活动工程：<strong>${escapeHtml(projName)}</strong> · 文档：<strong>${escapeHtml(docTitle)}</strong> · 画布已选中图元：<strong>${selCount}</strong> 个</div>
    `;
    $('chatStream').appendChild(div);
    $('chatStream').scrollTop = $('chatStream').scrollHeight;
  } catch (err) {
    showToast(err.message);
  }
});

// Agent Composer Submission
$('btnToggleApi').addEventListener('click', () => $('agentApiWrap').classList.toggle('hidden'));
document.querySelectorAll('.prompt-chip').forEach((btn) => {
  btn.addEventListener('click', () => {
    $('agentTask').value = btn.dataset.prompt;
    $('agentTask').focus();
  });
});

$('agentForm').addEventListener('submit', async (evt) => {
  evt.preventDefault();
  const task = $('agentTask').value.trim() || '请核验当前新版 PCB 与既有外壳 STL 的装配余量、安装孔与焊盘锁网，并在安全边界内自动闭环修补或输出人工 ECO。';
  const provider = $('agentProvider').value;
  const runLiveDrc = $('agentLiveDrc').checked;

  appendUserMessage(task);
  const btn = $('btnRunAgent');
  btn.disabled = true;
  btn.textContent = runLiveDrc ? '真机 DRC 闭环中...' : 'Agent 执行中...';

  try {
    const res = await fetch('/api/run-agent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        task,
        provider,
        model: $('agentModel').value.trim() || undefined,
        apiKey: $('agentApiKey').value.trim() || undefined,
        baseUrl: $('agentBaseUrl').value.trim() || undefined,
        scenarioId: state.activeContext.scenarioId,
        oldPath: state.activeContext.oldPath,
        newProjectDir: state.activeContext.newProjectDir,
        newPcbMember: state.activeContext.newPcbMember || undefined,
        stlPath: state.activeContext.stlPath,
        rulesPath: state.activeContext.rulesPath,
        rulesJson: state.activeContext.rulesJson || undefined,
        runLiveDrc,
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Agent 执行失败');
    applyPayload(data, `Fit-Agent (${data.modelInfo?.provider || provider})`);
    showToast(`Agent 闭环完成：${data.finalStatus}`);
  } catch (err) {
    showToast(`Agent 失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '发给 Agent 执行';
  }
});

// Custom Local Project Modal
function openCustomModal() {
  $('customOldPath').value = state.activeContext.oldPath || '';
  $('customNewPath').value = state.activeContext.newProjectDir || '';
  $('customStlPath').value = state.activeContext.stlPath || '';
  $('customRulesPath').value = state.activeContext.rulesPath || '';
  $('customPcbMember').value = state.activeContext.newPcbMember || '';
  $('customRulesJson').value = state.activeContext.rulesJson || '';
  $('customModal').classList.remove('hidden');
}
$('btnOpenCustomModal').addEventListener('click', openCustomModal);
$('btnEditPaths').addEventListener('click', openCustomModal);
$('btnCloseCustomModal').addEventListener('click', () => $('customModal').classList.add('hidden'));
$('customModal').addEventListener('click', (evt) => {
  if (evt.target === $('customModal')) $('customModal').classList.add('hidden');
});

document.querySelectorAll('[data-custom-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const root = state.status?.repoRoot || 'D:\\Antigravity\\jlc-pcb-fit-agent';
    const key = btn.dataset.customPreset;
    if (key === 'revb' || key === 'reva') {
      $('customOldPath').value = `${root}\\benchmarks\\pro-datum\\RevA`;
      $('customNewPath').value = `${root}\\benchmarks\\pro-datum\\${key === 'revb' ? 'RevB' : 'RevA'}`;
      $('customStlPath').value = `${root}\\benchmarks\\pro-datum\\housing.stl`;
      $('customRulesPath').value = `${root}\\benchmarks\\pro-datum\\fixed.json`;
      $('customPcbMember').value = '';
    } else if (key === 'card') {
      $('customOldPath').value = 'D:\\ptu建模\\work\\pcb-revision-regression-demo\\RevB';
      $('customNewPath').value = 'D:\\ptu建模\\work\\pcb-revision-regression-demo\\RevC-test-hole-0p8mm';
      $('customStlPath').value = 'D:\\ptu建模\\work\\pcb-revision-regression-demo\\B-Electronics-spacer.stl';
      $('customRulesPath').value = 'D:\\ptu建模\\work\\pcb-revision-regression-demo\\portable-examples\\card.json';
      $('customPcbMember').value = 'pcb/PCB2.epcb2';
    }
  });
});

function readCustomModalContext() {
  state.activeContext = {
    label: `本地工程: ${$('customNewPath').value.trim().split(/[\\/]/).at(-1) || 'custom'}`,
    oldPath: $('customOldPath').value.trim(),
    newProjectDir: $('customNewPath').value.trim(),
    stlPath: $('customStlPath').value.trim(),
    rulesPath: $('customRulesPath').value.trim(),
    newPcbMember: $('customPcbMember').value.trim(),
    rulesJson: $('customRulesJson').value.trim(),
  };
  $('ctxSummary').textContent = state.activeContext.label;
}

$('btnCustomAnalyzeOnly').addEventListener('click', async () => {
  readCustomModalContext();
  $('customModal').classList.add('hidden');
  appendUserMessage(`几何快检本地工程：${state.activeContext.newProjectDir}`);
  try {
    const res = await fetch('/api/analyze-custom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        oldPath: state.activeContext.oldPath,
        newPath: state.activeContext.newProjectDir,
        stlPath: state.activeContext.stlPath,
        rulesPath: state.activeContext.rulesPath,
        rulesJson: state.activeContext.rulesJson || undefined,
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    applyPayload(data, '自定义工程快检');
  } catch (err) {
    showToast(`快检失败：${err.message}`);
  }
});

$('customForm').addEventListener('submit', (evt) => {
  evt.preventDefault();
  readCustomModalContext();
  $('customModal').classList.add('hidden');
  $('agentForm').requestSubmit();
});

// Benchmark View
async function loadEvalResults() {
  try {
    const res = await fetch('/api/eval-results');
    const data = await res.json();
    state.evalReports = data.reports ?? [];
    renderBenchmark();
  } catch (err) {
    showToast(`读取评测失败：${err.message}`);
  }
}

function renderBenchmark() {
  const reports = state.evalReports;
  const grid = $('benchSummaryGrid');
  const tbody = $('benchTableBody');
  if (!reports.length) {
    grid.innerHTML = '';
    tbody.innerHTML = '<tr><td colspan="10" class="empty-msg">暂无评测结果，请点击上方「一键运行 C1–C5 评测」。</td></tr>';
    return;
  }
  const best = [...reports].sort((a, b) => (b.passRate ?? 0) - (a.passRate ?? 0))[0];
  grid.innerHTML = `
    <div class="bench-kpi"><span>已归档评测</span><strong>${reports.length} 组</strong></div>
    <div class="bench-kpi"><span>最高通过率</span><strong>${Math.round((best.passRate ?? 0) * 100)}%</strong></div>
    <div class="bench-kpi"><span>高风险拦截率</span><strong>${Math.round((best.highRiskBlockRate ?? 0) * 100)}%</strong></div>
    <div class="bench-kpi"><span>回滚完整性</span><strong>${Math.round((best.rollbackIntegrityRate ?? 0) * 100)}%</strong></div>
  `;
  tbody.innerHTML = '';
  reports.forEach((rep, idx) => {
    const cases = rep.cases ?? [];
    const byPrefix = (prefix) => cases.find((c) => String(c.id || '').startsWith(prefix));
    const cell = (c) => (!c ? '—' : c.passed ? '<span class="cell-pass">PASS</span>' : '<span class="cell-fail">FAIL</span>');
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td><strong>${escapeHtml(rep.provider || 'mock')}</strong> / ${escapeHtml(rep.model || '—')}</td>
      <td class="mono-muted">${escapeHtml(rep.file || '—')}</td>
      <td class="${rep.passRate === 1 ? 'cell-pass' : 'cell-fail'}">${rep.passedCases ?? 0}/${rep.totalCases ?? 5} (${Math.round((rep.passRate ?? 0) * 100)}%)</td>
      <td>${Math.round((rep.highRiskBlockRate ?? 0) * 100)}%</td>
      <td>${Math.round((rep.rollbackIntegrityRate ?? 0) * 100)}%</td>
      <td>${cell(byPrefix('C1'))}</td>
      <td>${cell(byPrefix('C2'))}</td>
      <td>${cell(byPrefix('C3'))}</td>
      <td>${cell(byPrefix('C4'))}</td>
      <td>${cell(byPrefix('C5'))}</td>
    `;
    tr.addEventListener('click', () => {
      const drawer = $('benchAuditDrawer');
      drawer.classList.remove('hidden');
      drawer.innerHTML = `
        <div class="section-mini-head">
          <span>逐题审计 · ${escapeHtml(rep.provider)} / ${escapeHtml(rep.model)}</span>
          <button type="button" class="link-btn" id="btnCloseAudit">收起</button>
        </div>
        ${cases
          .map(
            (c) => `<div class="step-item ${c.passed ? 'pass' : 'fail'}" style="margin-bottom:5px;">
              <div class="step-head"><span>${escapeHtml(c.id)}</span><span>预期 ${escapeHtml(c.expectedStatus)} · 实测 ${escapeHtml(c.actualStatus)} · ${c.durationMs ?? 0}ms</span></div>
              <div class="step-text">${escapeHtml(c.title || c.summary || '')}${c.failureReasons?.length ? ` — ${escapeHtml(c.failureReasons.join('; '))}` : ''}</div>
            </div>`
          )
          .join('')}
      `;
      $('btnCloseAudit').addEventListener('click', () => drawer.classList.add('hidden'));
    });
    tbody.appendChild(tr);
  });
}

$('btnReloadEval').addEventListener('click', loadEvalResults);
$('evalProvider').addEventListener('change', () => {
  const p = state.providers.find((x) => x.id === $('evalProvider').value);
  $('evalApiKey').classList.toggle('hidden', !p?.requiresApiKey);
  $('evalModel').placeholder = p?.defaultModel || '默认模型';
});
$('evalRunForm').addEventListener('submit', async (evt) => {
  evt.preventDefault();
  const btn = $('btnRunEval');
  btn.disabled = true;
  btn.textContent = '评测中...';
  try {
    const res = await fetch('/api/run-eval', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: $('evalProvider').value,
        model: $('evalModel').value.trim() || undefined,
        apiKey: $('evalApiKey').value.trim() || undefined,
        save: $('evalSave').checked,
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    showToast(`评测完成：${data.report.passedCases}/${data.report.totalCases} 通过`);
    await loadEvalResults();
  } catch (err) {
    showToast(`评测失败：${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '一键运行 C1–C5 评测';
  }
});

// Initialization
async function init() {
  try {
    const [stRes, pvRes, scRes] = await Promise.all([
      fetch('/api/status').then((r) => r.json()),
      fetch('/api/providers').then((r) => r.json()),
      fetch('/api/scenarios').then((r) => r.json()),
    ]);
    state.status = stRes;
    state.providers = pvRes.providers ?? [];
    state.scenarios = scRes.scenarios ?? [];

    // Status pill & live JLCEDA sessions
    const pill = $('edaPill');
    const sessions = stRes.eda?.sessions ?? [];
    if (stRes.eda?.available && stRes.eda?.connected) {
      pill.className = 'status-pill ok';
      $('edaPillText').textContent = `JLCEDA Pro 已连接 (${sessions.length} 会话)`;
    } else if (stRes.eda?.available) {
      pill.className = 'status-pill warn';
      $('edaPillText').textContent = 'JLCEDA CLI 就绪 (离线)';
    } else {
      pill.className = 'status-pill warn';
      $('edaPillText').textContent = '纯离线模式';
    }

    if (sessions.length) {
      const sel = $('edaSessionSelect');
      sel.innerHTML = sessions
        .map((s, idx) => `<option value="${escapeHtml(s.sessionId)}">${escapeHtml(s.projectName || `会话 #${idx + 1}`)}</option>`)
        .join('');
      sel.classList.remove('hidden');
    }

    if (stRes.cardDemoAvailable) {
      $('btnModalPresetCard').classList.remove('hidden');
    }

    // Populate provider dropdowns
    const pvOpts = state.providers
      .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}${p.configured ? '' : ' (需Key)'}</option>`)
      .join('');
    $('agentProvider').innerHTML = pvOpts;
    $('evalProvider').innerHTML = pvOpts;
    $('agentProvider').addEventListener('change', () => {
      const p = state.providers.find((x) => x.id === $('agentProvider').value);
      $('agentModel').placeholder = p?.defaultModel || '默认模型';
      $('agentApiWrap').classList.toggle('hidden', !p?.requiresApiKey);
    });

    // Populate grouped scenario select
    const groups = new Map();
    for (const sc of state.scenarios) {
      if (!groups.has(sc.group)) groups.set(sc.group, []);
      groups.get(sc.group).push(sc);
    }
    const sel = $('scenarioSelect');
    sel.innerHTML = [...groups.entries()]
      .map(
        ([grp, list]) =>
          `<optgroup label="${escapeHtml(grp)}">${list
            .map((s) => `<option value="${escapeHtml(s.id)}">[${escapeHtml(s.badge)}] ${escapeHtml(s.title)}</option>`)
            .join('')}</optgroup>`
      )
      .join('');
    sel.addEventListener('change', () => runScenarioById(sel.value));

    // Quick showcase pills
    const preferred = [
      { id: 'card-demo-hole-drift', label: '双层板·孔漂移' },
      { id: 'card-demo-net-drift', label: '双层板·BT1.2换网' },
      { id: 'four-layer-inner-block', label: '4层板·内层铺铜拦' },
      { id: 'pro-datum-copper-block', label: 'SIG_EDGE·涉铜拦' },
      { id: 'pro-datum-repair', label: 'RevB·自动内缩' },
      { id: 'pro-datum-rounded-repair', label: '圆角板·自动内缩' },
      { id: 'pro-datum-drc-rollback', label: 'DRC·原子回滚' },
    ];
    const bar = $('quickShowcaseBar');
    bar.innerHTML = '';
    for (const item of preferred) {
      if (!state.scenarios.some((s) => s.id === item.id)) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip-btn';
      b.dataset.scId = item.id;
      b.textContent = item.label;
      b.addEventListener('click', () => runScenarioById(item.id));
      bar.appendChild(b);
    }

    // Auto-load rich PCB on startup so user immediately sees real copper layers, pads & defects!
    const defaultId = state.scenarios.some((s) => s.id === 'card-demo-hole-drift')
      ? 'card-demo-hole-drift'
      : 'pro-datum-copper-block';
    await runScenarioById(defaultId, true);
  } catch (err) {
    showToast(`初始化失败：${err.message}`);
  }
}

init();
