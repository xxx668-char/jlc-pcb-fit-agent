import { setupEngineering, liveAnswer, clearConversation, dimensions, postJson, setupModels, setupComposer, localHelpCard, plain, verdict, issueName, targetFor, resultCard, errorCard } from './assistant-ui.js';
import {installReadState} from './read-state.js';
import {versions,changes} from './versions.js';
import {createStudio} from './studio.js';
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
    label: '请先选择示例或打开本地工程',
    oldPath: '',
    newProjectDir: '',
    stlPath: '',
    rulesPath: '',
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

const desktopBridge = window.jlcDesktop?.isDesktop ? window.jlcDesktop : null;

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const parts = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)));
  }
  return btoa(parts.join(''));
}

function saveFiltersFor(filename) {
  const ext = String(filename || '').split('.').pop().toLowerCase();
  if (ext === 'zip') return [{ name: '工程压缩包', extensions: ['zip'] }];
  if (ext === 'png') return [{ name: 'PNG 图片', extensions: ['png'] }];
  if (ext === 'html') return [{ name: 'HTML 报告', extensions: ['html'] }];
  if (ext === 'json') return [{ name: 'JSON 文件', extensions: ['json'] }];
  return undefined;
}

async function saveDesktopFile(filename, content, mime) {
  if (desktopBridge?.saveFile) {
    try {
      const filters = saveFiltersFor(filename);
      const payload = { defaultPath: filename, filters };
      if (content instanceof Blob) payload.dataBase64 = await blobToBase64(content);
      else if (typeof content === 'string' && content.startsWith('data:') && content.includes(';base64,')) {
        payload.dataBase64 = content.slice(content.indexOf(';base64,') + 8);
      } else {
        payload.text = String(content ?? '');
      }
      const saved = await desktopBridge.saveFile(payload);
      if (!saved.canceled && saved.path) showToast('已保存至 ' + saved.path);
      return true;
    } catch (err) {
      showToast('保存失败：' + err.message);
      return false;
    }
  }
  const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return true;
}

function downloadFile(filename, content, mime) {
  return saveDesktopFile(filename, content, mime);
}

function selectedSessionId() {
  const sel = $('edaSessionSelect');
  return sel && !sel.classList.contains('hidden') && sel.value ? sel.value : undefined;
}

const revisionUI=versions({state,post:(...args)=>page.track(()=>postJson(...args)),apply:applyPayload,toast:showToast});
$('diffToggle').onclick=()=>{state.diff=!state.diff;$('diffToggle').classList.toggle('selected',state.diff);renderCad(false)};
const studio=createStudio({state,svg, syncState:()=>page.sync(),draw:()=>renderCad(false),active:getActiveAnalysis,scene:getActivePcbScene,
  focus:focusOnPoint,props:()=>{renderSelectedProps();if(state.selectedPrim)activateSubTab('props');},mode:setToolMode,
  point:clientToSvg,toast:showToast,download:downloadFile,
  async commit(gesture,expectedSha256,expectedCaseSha256){
    if($('agentTask').hasAttribute('aria-busy') || $('btnRunAgent').disabled)return;
    const message=gesture.edge?'确认内缩'+({left:'左',right:'右',top:'上',bottom:'下'})[gesture.edge]+'边 '+gesture.amountMm+' mm':'确认移孔 '+gesture.holeId+' → ('+gesture.targetXyMm.join(', ')+') mm';
    const request={gesture,expectedSha256,expectedCaseSha256};
    state.confirmed=request;
    try{await sendMessage(undefined, message);}finally{state.confirmed=null;}
  }
});

const page = installReadState(document.querySelector('.app-shell'), [svg, $('assembly')], () => ({
  ready: !!state.payload && !state.loading, busy: state.loading || studio.loading() || $('apply3d').disabled,
  view: document.querySelector('.nav-tab.active')?.dataset.view,
  scenarioId: state.activeScenarioId ?? state.activeContext.preset,
  stage: state.stage, data: state.payload, result: getActiveAnalysis()?.result, scene: getActivePcbScene(),
  sha: state.activeContext.expectedSha256,
  activeLayer: Number($('layer').value), layerIds: Array.from($('layer').options, o => Number(o.value)),
  brightnessMode: $('brightnessMode').value, assemblyMode: studio.view(),
  solderMaskColor: $('solderMaskColor').value, selectionCount: studio.selectionCount(),
  edaConnected: state.status?.eda?.connected,
}));

// Primary view tabs
document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    btn.classList.add('active');
    $(`view-${btn.dataset.view}`).classList.add('active');
    page.sync();
    if (btn.dataset.view === 'benchmark') page.track(loadEvalResults);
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
    studio.reset();
    state.selectedPrim = null;
    renderCad(false);
    renderVerdict();
    renderSelectedProps();
  });
});

// Layer checkboxes
['layerTop', 'layerBottom', 'layerInner', 'layerPads', 'layerSilk', 'layerOutline', 'layerCavity', 'layerBaseline', 'layerAlerts'].forEach(
  (id) => {
    $(id).addEventListener('change', () => renderCad(false));
  }
);
$('brightnessMode')?.addEventListener('change', () => renderCad(false));
$('btnResetLayers').addEventListener('click', () => {
  ['layerTop', 'layerBottom', 'layerInner', 'layerPads', 'layerSilk', 'layerOutline', 'layerCavity', 'layerBaseline', 'layerAlerts'].forEach(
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
  const pxPerMm = svg.getScreenCTM()?.a || rect.width / state.viewBox.w;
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
  const rect = svg.getBoundingClientRect();
  const pxPerMm = svg.getScreenCTM()?.a || (rect.width && w ? rect.width / w : 1);
  svg.style.setProperty('--net-label-opacity', pxPerMm >= 18 ? '0.92' : '0');
  updateScaleBar();
  positionCallouts();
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
  state.layoutFocus = null;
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
  return new DOMPoint(evt.clientX, evt.clientY).matrixTransform(svg.getScreenCTM().inverse());
}

const inner = (id) => id >= 15 && id <= 46;
const innerColor = (id) => id === 15 ? '#7d56b8' : id === 16 ? '#238c7e' : '#9c72c4';
function showInnerLegend(scene) {
  const nets = new Map();
  for (const item of [...scene.regions, ...scene.tracks, ...scene.pads]) {
    if (!inner(item.layerId)) continue;
    if (!nets.has(item.layerId)) nets.set(item.layerId, new Set());
    if (item.netName) nets.get(item.layerId).add(item.netName);
  }
  const legend = $('innerLegend');
  legend.replaceChildren();
  for (const [id, names] of [...nets].sort(([a], [b]) => a - b)) {
    const label = document.createElement('span');
    label.dataset.layer=id;
    label.style.setProperty('--plane', innerColor(id));
    label.textContent = 'INNER_' + (id - 14) + (names.size ? ' (' + [...names].join(', ') + ')' : '');
    legend.append(label);
    LAYER_NAMES[id] = label.textContent;
  }
  $('layerInner').disabled = !nets.size;
  legend.classList.toggle('muted', !$('layerInner').checked);
}

// Place labels in screen pixels so they stay legible as the PCB is zoomed.
const callouts = document.createElement('div');
callouts.className = 'callouts';
svg.after(callouts);
function positionCallouts() {
  const matrix = svg.getScreenCTM();
  if (!matrix || !callouts.children.length) return;
  const box = callouts.getBoundingClientRect();
  const occupied = [];
  const top = Math.max(8, ...[$('dimHud'), $('rulerHud')].map(el => el.getBoundingClientRect().bottom - box.top + 6));
  const bottom = document.querySelector('.cad-statusbar').getBoundingClientRect().top - box.top - 5;
  for (const label of callouts.children) {
    const { x, y } = new DOMPoint(+label.dataset.x, -label.dataset.y).matrixTransform(matrix);
    const px = x - box.left, py = y - box.top;
    label.style.visibility = 'hidden';
    if (px < 0 || px > box.width || py < 0 || py > box.height) continue;
    const w = label.offsetWidth, h = label.offsetHeight;
    const left = Math.max(6, Math.min(px - w / 2, box.width - w - 6));
    for (let i = 0; i < 12; i++) {
      const gap = 18 + Math.floor(i / 2) * (h + 5);
      const t = i % 2 ? py + gap : py - gap - h;
      if (t < top || t + h > bottom || occupied.some(r =>
        left < r.right + 4 && left + w + 4 > r.left && t < r.bottom + 4 && t + h + 4 > r.top)) continue;
      occupied.push({ left, top: t, right: left + w, bottom: t + h });
      Object.assign(label.style, { left: left + 'px', top: t + 'px', visibility: 'visible' });
      break;
    }
  }
}
function annotate(x, y, text, color) {
  const label = document.createElement('span');
  label.dataset.x = x;
  label.dataset.y = y;
  label.textContent = text;
  label.style.color = color;
  callouts.append(label);
}
new ResizeObserver(() => { updateScaleBar(); positionCallouts(); }).observe(svg);

svg.addEventListener('wheel', (evt) => {
  evt.preventDefault();
  const pt = clientToSvg(evt);
  zoomBy(evt.deltaY > 0 ? 1.15 : 0.87, pt.x, pt.y);
});

svg.addEventListener('pointerdown', (evt) => {
  if(studio.down(evt))return;
  if (evt.button===0&&state.toolMode === 'ruler') {
    const pt = clientToSvg(evt);
    const plotPt = studio.snapped([pt.x, -pt.y],false);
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
  state.pickKey = evt.target.closest?.('[data-prim-key]')?.dataset.primKey;
  state.dragging = true;
  state.dragMoved = false;
  state.dragStart = { clientX: evt.clientX, clientY: evt.clientY, vb: { ...state.viewBox } };
  svg.setPointerCapture(evt.pointerId);
});

svg.addEventListener('pointermove', (evt) => {
  studio.move(evt);
  if (!state.dragging || !state.dragStart) return;
  const movePx = Math.hypot(evt.clientX - state.dragStart.clientX, evt.clientY - state.dragStart.clientY);
  if (movePx > 3) state.dragMoved = true;
  const scale=svg.getScreenCTM().a;
  const dx=(evt.clientX-state.dragStart.clientX)/scale;
  const dy=(evt.clientY-state.dragStart.clientY)/scale;
  state.viewBox = {
    x: state.dragStart.vb.x - dx,
    y: state.dragStart.vb.y - dy,
    w: state.dragStart.vb.w,
    h: state.dragStart.vb.h,
  };
  applyViewBox();
});

svg.addEventListener('pointerup', (evt) => {
  state.dragging = false;
  state.dragStart = null;
  studio.up(evt);
});

window.addEventListener('resize', updateScaleBar);
$('btnZoomIn').addEventListener('click', () => zoomBy(0.8));
$('btnZoomOut').addEventListener('click', () => zoomBy(1.25));
$('btnZoomFit').addEventListener('click', () => {
  state.layoutFocus = state.focusPoint = null;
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
  if (!all.length && scene) {
    for (const p of [...(scene.pads ?? []), ...(scene.vias ?? []), ...(scene.components ?? [])]) {
      if (Array.isArray(p?.xy)) all.push(p.xy);
    }
    for (const t of scene.tracks ?? []) all.push(...(t.points ?? []));
    for (const r of scene.regions ?? []) {
      for (const ring of r.rings ?? []) all.push(...ring);
    }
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
  callouts.replaceChildren();
  const active = getActiveAnalysis();
  if (state.layoutFocus && (studio.hasDraft() || !state.layoutFocus.ids.every(id=>studio.ids().includes(id))))
    state.layoutFocus = null;
  const plot = studio.getPlot();
  const scene = studio.current();
  showInnerLegend(scene ?? { regions: [], tracks: [], pads: [] });
  if (!plot && !scene) {
    $('cadEmpty').classList.remove('hidden');
    $('dimHud').classList.add('hidden');
    $('sceneStats').textContent = '未加载 PCB 图元';
    svg.innerHTML = '';
    state.primIndex.clear();
    Object.assign(svg.dataset, { ready: 'false', primCount: 0 });
    page.sync();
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
    let text = `旧板 ${dimensions(baseDim)} mm → 新板 ${dimensions(candDim)} mm`;
    if (state.payload?.afterAnalysis && state.stage === 'after' && beforeDim) {
      const dw = Number((beforeDim[0] - candDim[0]).toFixed(3));
      const dh = Number((beforeDim[1] - candDim[1]).toFixed(3));
      if (Math.abs(dw) > 0.001 || Math.abs(dh) > 0.001) {
        if (dw) text += ` · 宽度减少 ${dw} mm`;
        if (dh) text += ` · 高度减少 ${dh} mm`;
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

  // Calibrated JLCEDA calm copper/silk palette & error-contrast visibility
  const activeCav =
    (active?.result?.cavity_checks ?? []).find((c) => c.z_mm === state.activeZ) ??
    active?.result?.cavity_checks?.[0];
  const hasInterference = activeCav?.candidate?.status === 'fail' || (activeCav?.candidate?.outside_area_mm2 ?? 0) > 0;
  const hasErrors = $('layerAlerts').checked && Boolean(
    (scene?.conflicts?.length) ||
    (plot?.targets?.some((t) => t.status === 'fail')) ||
    (scene?.pads?.some((p) => p.netChanged || p.isConflict)) ||
    hasInterference
  );
  const bMode = $('brightnessMode')?.value || 'focus';
  const activeLayer = +$('layer')?.value || 1;
  const layerAlpha = (layerId, base) => {
    if (bMode === 'bright') return 0.92;
    if (bMode === 'focus' && hasErrors) return layerId === activeLayer ? Math.min(0.58, base) : 0.44;
    return layerId === activeLayer ? Math.max(0.84, base) : 0.48;
  };
  const silkAlpha = bMode === 'bright' ? 0.78 : (bMode === 'focus' && hasErrors ? 0.42 : 0.58);
  const padAlpha = bMode === 'bright' ? 0.94 : (bMode === 'focus' && hasErrors ? 0.68 : 0.88);
  const conflictHalos = [];

  const out = [];
  out.push(`<defs>
    <pattern id="interferenceHatch" width="${sw * 5}" height="${sw * 5}" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="${sw * 5}" stroke="#ff385c" stroke-width="${sw * 1.4}" stroke-opacity="0.72" />
    </pattern>
  </defs>`);

  // Origin crosshair
  out.push(
    `<g stroke="rgba(148,163,184,0.18)" stroke-width="${sw * 0.55}" stroke-dasharray="${sw * 3} ${sw * 3}">` +
      `<line x1="${state.fitBox.x - span}" y1="0" x2="${state.fitBox.x + span * 2}" y2="0" />` +
      `<line x1="0" y1="${state.fitBox.y - span}" x2="0" y2="${state.fitBox.y + span * 2}" />` +
      `</g>`
  );

  // 1. STL Enclosure Cavity
  if ($('layerCavity').checked && plot?.cavity?.contour) {
    const cav = plot.cavity;
    out.push(
      `<path d="${pointsToPath(cav.contour)}" fill="rgba(30,150,181,0.05)" stroke="#1e96b5" stroke-opacity="${hasInterference ? 0.9 : 0.72}" stroke-width="${sw * 1.15}" />`
    );
    for (const isl of cav.islands ?? []) {
      out.push(
        `<path d="${pointsToPath(isl)}" fill="rgba(255,56,92,0.22)" stroke="#ff385c" stroke-width="${sw * 1.15}" />`
      );
    }
  }

  // 2. Baseline Reference Outline
  if ($('layerBaseline').checked && plot?.baseline?.length) {
    out.push(
      `<path d="${pointsToPath(plot.baseline)}" fill="none" stroke="#64748b" stroke-width="${sw * 0.85}" stroke-dasharray="${sw * 3} ${sw * 2.5}" opacity="0.6" />`
    );
  }

  // 3. Bottom Layer Copper Regions & Tracks (Calm JLCEDA Blue)
  if ($('layerBottom').checked && scene && studio.visible(2)) {
    const botCol = activeLayer === 2 ? '#3358d6' : '#2442b8';
    const botAlpha = layerAlpha(2, 0.78);
    for (const r of scene.regions ?? []) {
      if (r.layerId !== 2) continue;
      const col = r.isConflict ? '#ff9f1c' : botCol;
      for (const ring of r.rings ?? []) {
        const key='region:'+r.id;
        state.primIndex.set(key,{kind:'region', ...r,points:r.rings[0]});
        out.push(`<path class="pickable" data-prim-key="${escapeHtml(key)}" d="${pointsToPath(ring)}" fill="${col}" fill-opacity="${r.isConflict ? 0.28 : 0.14}" stroke="${col}" stroke-opacity="${r.isConflict ? 1 : botAlpha}" stroke-width="${r.isConflict ? sw * 1.1 : sw * 0.45}" />`);
      }
    }
    for (const tr of scene.tracks ?? []) {
      if (tr.layerId !== 2) continue;
      const key = `track:${tr.id}`;
      state.primIndex.set(key, { kind: 'track', ...tr });
      const strokeW = Math.max(tr.widthMm || sw, sw * 0.9);
      const d = pointsToPath(tr.points, false);
      if (tr.isConflict) {
        conflictHalos.push(`<path d="${d}" fill="none" stroke="#ff9f1c" stroke-width="${strokeW + sw * 1.8}" stroke-linecap="round" stroke-linejoin="round" stroke-opacity="0.34" pointer-events="none" />`);
        out.push(`<path class="pickable" data-prim-key="${escapeHtml(key)}" d="${d}" fill="none" stroke="#ff9f1c" stroke-width="${strokeW}" stroke-linecap="round" stroke-linejoin="round" opacity="1" />`);
      } else {
        out.push(
          `<path class="pickable" data-prim-key="${escapeHtml(key)}" d="${d}" fill="none" stroke="${botCol}" stroke-width="${strokeW}" stroke-linecap="round" stroke-linejoin="round" opacity="${botAlpha}" />`
        );
      }
    }
  }

  // Top and inner layers have independent visibility and calm JLCEDA colors.
  const visible = (id) => studio.visible(id) && (id === 1 ? $('layerTop').checked : inner(id) && $('layerInner').checked);
  const topCol = activeLayer === 1 ? '#cf2e34' : '#b8252a';
  for (const r of scene?.regions ?? []) {
    if (!visible(r.layerId)) continue;
    const baseCol = inner(r.layerId) ? innerColor(r.layerId) : topCol;
    const col = r.isConflict ? '#ff9f1c' : baseCol;
    const regStrokeAlpha = r.isConflict ? 1 : layerAlpha(r.layerId, 0.78);
    const key = 'region:' + r.id;
    state.primIndex.set(key, { kind: 'region', ...r, points: r.rings[0] });
    for (const ring of r.rings) {
      out.push(`<path class="pickable" data-prim-key="${escapeHtml(key)}" data-layer="${r.layerId}" d="${pointsToPath(ring)}" fill="${col}" fill-opacity="${r.isConflict ? 0.28 : 0.14}" stroke="${col}" stroke-opacity="${regStrokeAlpha}" stroke-width="${r.isConflict ? sw * 1.1 : sw * 0.45}" />`);
    }
  }
  for (const tr of scene?.tracks ?? []) {
    if (!visible(tr.layerId)) continue;
    const key = 'track:' + tr.id;
    state.primIndex.set(key, { kind: 'track', ...tr });
    const strokeW = Math.max(tr.widthMm || sw, sw * 0.9);
    const col = inner(tr.layerId) ? innerColor(tr.layerId) : topCol;
    const d = pointsToPath(tr.points, false);
    if (tr.isConflict) {
      conflictHalos.push(`<path d="${d}" fill="none" stroke="#ff9f1c" stroke-width="${strokeW + sw * 1.8}" stroke-linecap="round" stroke-linejoin="round" stroke-opacity="0.34" pointer-events="none" />`);
      out.push(`<path class="pickable" data-prim-key="${escapeHtml(key)}" data-layer="${tr.layerId}" d="${d}" fill="none" stroke="#ff9f1c" stroke-width="${strokeW}" stroke-linecap="round" opacity="1" />`);
    } else {
      out.push(`<path class="pickable" data-prim-key="${escapeHtml(key)}" data-layer="${tr.layerId}" d="${d}" fill="none" stroke="${col}" stroke-width="${strokeW}" stroke-linecap="round" opacity="${layerAlpha(tr.layerId, 0.84)}" />`);
    }
  }

  // 5. Pads & Vias (Calm JLCEDA SMD + Plated Annular Gold + Solder-Mask Halo + Zoom Net Labels)
  const netLabels = [];
  if ($('layerPads').checked && scene) {
    for (const p of scene.pads ?? []) {
      if (!studio.visible(p.layerId) || (inner(p.layerId) && !$('layerInner').checked)
        || (p.layerId===1&&!$('layerTop').checked)||(p.layerId===2&&!$('layerBottom').checked)) continue;
      const key = `pad:${p.id}`;
      state.primIndex.set(key, { kind: 'pad', ...p });
      const [x, y] = p.xy;
      const sy = -y;
      const w = Math.max(p.widthMm || 0.4, sw * 2.2);
      const h = Math.max(p.heightMm || 0.4, sw * 2.2);
      let fill = '#c4a35a';
      if (p.layerId === 1) fill = '#c2383c';
      else if (p.layerId === 2) fill = '#3555c9';
      if (!p.plated && p.holeMm > 0) fill = '#7e8e9e';
      const isErr = Boolean(p.netChanged || p.isConflict);
      const stroke = isErr ? '#ff2e63' : 'rgba(255,255,255,0.22)';
      const strokeW = isErr ? sw * 1.5 : sw * 0.32;
      const opacity = isErr ? 0.98 : padAlpha;
      const rot = p.angleDeg ? ` transform="rotate(${-p.angleDeg} ${x} ${sy})"` : '';
      const maskExpand = Math.max(sw * 0.75, 0.05);

      if (p.shape === 'RECT' || p.shape === 'ROUNDRECT' || p.shape === 'ROUND_RECT') {
        const rx = p.shape === 'RECT' ? 0 : Math.min(w, h) * 0.22;
        out.push(
          `<rect x="${x - w / 2 - maskExpand}" y="${sy - h / 2 - maskExpand}" width="${w + maskExpand * 2}" height="${h + maskExpand * 2}" rx="${rx + maskExpand * 0.5}" fill="#06080c" fill-opacity="0.78" pointer-events="none"${rot} />` +
          `<rect class="pickable" data-prim-key="${escapeHtml(key)}" x="${x - w / 2}" y="${sy - h / 2}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" fill-opacity="${opacity}" stroke="${stroke}" stroke-width="${strokeW}"${rot} />`
        );
      } else {
        out.push(
          `<ellipse cx="${x}" cy="${sy}" rx="${w / 2 + maskExpand}" ry="${h / 2 + maskExpand}" fill="#06080c" fill-opacity="0.78" pointer-events="none"${rot} />` +
          `<ellipse class="pickable" data-prim-key="${escapeHtml(key)}" cx="${x}" cy="${sy}" rx="${w / 2}" ry="${h / 2}" fill="${fill}" fill-opacity="${opacity}" stroke="${stroke}" stroke-width="${strokeW}"${rot} />`
        );
      }
      if (p.holeMm > 0) {
        out.push(
          `<circle cx="${x}" cy="${sy}" r="${Math.max(p.holeMm / 2, sw * 0.8)}" fill="#06080c" stroke="#475569" stroke-width="${sw * 0.35}" pointer-events="none" />`
        );
      }
      if (p.netName && (!state.layoutFocus || state.layoutFocus.ids.includes(p.id)) && netLabels.length < 140 && Math.min(w, h) >= 0.22) {
        const labelSize = Math.min(Math.min(w, h) * 0.42, fontSize * 0.75, 0.42);
        if (labelSize >= 0.1) {
          netLabels.push(
            `<text x="${x}" y="${sy}" fill="#e2e8f0" font-size="${labelSize}" font-family="var(--mono)" font-weight="600" text-anchor="middle" dominant-baseline="central" paint-order="stroke" stroke="#06080c" stroke-width="${labelSize * 0.28}">${escapeHtml(String(p.netName).slice(0, 10))}</text>`
          );
        }
      }
    }

    for (const v of scene.vias ?? []) {
      const key = `via:${v.id}`;
      state.primIndex.set(key, { kind: 'via', ...v });
      const [x, y] = v.xy;
      const sy = -y;
      const rOuter = Math.max(v.outerMm / 2, sw * 1.4);
      const maskPad = Math.max(sw * 0.65, 0.04);
      out.push(
        `<circle cx="${x}" cy="${sy}" r="${rOuter + maskPad}" fill="#06080c" fill-opacity="0.78" pointer-events="none" />` +
        `<circle class="pickable" data-prim-key="${escapeHtml(key)}" cx="${x}" cy="${sy}" r="${rOuter}" fill="#aeb9c7" fill-opacity="${padAlpha}" stroke="#475569" stroke-width="${sw * 0.32}" />` +
          `<circle cx="${x}" cy="${sy}" r="${Math.max(v.holeMm / 2, sw * 0.6)}" fill="#06080c" stroke="#334155" stroke-width="${sw * 0.25}" pointer-events="none" />`
      );
    }
  }
  if (scene?.tracks?.length && netLabels.length < 180) {
    for (const tr of scene.tracks) {
      if (!tr.netName || !tr.points || tr.points.length < 2 || (state.layoutFocus && !state.layoutFocus.ids.includes(tr.id))) continue;
      if (tr.layerId === 1 && !$('layerTop').checked) continue;
      if (tr.layerId === 2 && !$('layerBottom').checked) continue;
      if (inner(tr.layerId) && !$('layerInner').checked) continue;
      let bestLen = 0, mid = null;
      for (let i = 1; i < tr.points.length; i++) {
        const a = tr.points[i - 1], b = tr.points[i];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len > bestLen) {
          bestLen = len;
          mid = [(a[0] + b[0]) / 2, -(a[1] + b[1]) / 2];
        }
      }
      if (mid && bestLen >= 1.2) {
        const ts = Math.min(Math.max((tr.widthMm || 0.2) * 0.72, 0.14), fontSize * 0.7, 0.36);
        netLabels.push(
          `<text x="${mid[0]}" y="${mid[1]}" fill="#e2e8f0" font-size="${ts}" font-family="var(--mono)" font-weight="600" text-anchor="middle" dominant-baseline="central" paint-order="stroke" stroke="#06080c" stroke-width="${ts * 0.32}">${escapeHtml(String(tr.netName).slice(0, 10))}</text>`
        );
        if (netLabels.length >= 180) break;
      }
    }
  }

  // 6. Silkscreen & Component Designators (Calm JLCEDA Yellow/Olive) + Zoom Net Labels
  if (netLabels.length) {
    out.push(`<g class="pcb-net-labels" pointer-events="none">${netLabels.join('')}</g>`);
  }
  if ($('layerSilk').checked && scene) {
    for (const s of scene.silkscreen ?? []) {
      const col = s.layerId === 4 ? '#78a836' : '#b59a34';
      out.push(
        `<path d="${pointsToPath(s.points, false)}" fill="none" stroke="${col}" stroke-width="${Math.max(s.widthMm * 0.72, sw * 0.45)}" opacity="${silkAlpha}" pointer-events="none" />`
      );
    }
    for (const comp of scene.components ?? []) {
      const key = `comp:${comp.id}`;
      state.primIndex.set(key, { kind: 'component', ...comp });
      const [x, y] = comp.labelXy ?? comp.xy;
      const sy = -y;
      const col = comp.layerId === 2 ? '#8fbc48' : '#c9b04a';
      out.push(
        `<text class="pickable" data-prim-key="${escapeHtml(key)}" x="${x}" y="${sy}" fill="${col}" fill-opacity="${Math.min(1, silkAlpha + 0.16)}" font-size="${fontSize * 0.92}" font-family="var(--mono)" font-weight="700" text-anchor="middle" dominant-baseline="central" paint-order="stroke" stroke="#06080c" stroke-width="${sw * 1.1}">${escapeHtml(comp.designator)}</text>`
      );
    }
  }

  // 7. Candidate BoardOutline (Calm JLCEDA Magenta) + High-Contrast Interference Hatch
  if ($('layerOutline').checked && !plot?.candidate?.length) {
    for (const o of scene?.outlines ?? []) out.push(`<path d="${pointsToPath(o.points, false)}" fill="none" stroke="#a8289c" stroke-width="${sw * 1.05}" stroke-opacity="0.88" />`);
  }
  if ($('layerOutline').checked && plot?.candidate?.length) {
    if (hasInterference) {
      out.push(
        `<path d="${pointsToPath(plot.candidate)}" fill="url(#interferenceHatch)" fill-opacity="0.4" stroke="#ff385c" stroke-opacity="0.7" stroke-width="${sw * 1.8}" pointer-events="none" />`
      );
    }
    out.push(
      `<path d="${pointsToPath(plot.candidate)}" fill="none" stroke="#a8289c" stroke-width="${sw * 1.05}" stroke-opacity="${hasInterference ? 0.92 : 0.85}" />`
    );
  }
  if (conflictHalos.length) out.push(...conflictHalos);

  // 8. Conflicts, Net Changes & Hole Drift Alerts (Full-Contrast Spotlight)
  if ($('layerAlerts').checked) {
    // Drifted holes from acceptance plot.targets
    for (const t of plot?.targets ?? []) {
      const isFail = t.status === 'fail';
      if (t.target_xy_mm) {
        const [tx, ty] = t.target_xy_mm;
        out.push(
          `<circle cx="${tx}" cy="${-ty}" r="${sw * 4.2}" fill="none" stroke="#10b981" stroke-width="${sw * 1.0}" stroke-dasharray="${sw * 2} ${sw * 1.4}" />`
        );
      }
      if (t.candidate_xy_mm) {
        const [cx, cy] = t.candidate_xy_mm;
        const col = isFail ? '#ff385c' : '#ff9f1c';
        out.push(
          `<circle cx="${cx}" cy="${-cy}" r="${sw * 4.0}" fill="${isFail ? 'rgba(255,56,92,0.26)' : 'none'}" stroke="${col}" stroke-width="${sw * 1.35}" />`
        );
        if (isFail && t.target_xy_mm) {
          const [tx, ty] = t.target_xy_mm;
          out.push(
            `<line x1="${tx}" y1="${-ty}" x2="${cx}" y2="${-cy}" stroke="#ff385c" stroke-width="${sw * 1.5}" />`
          );
          if (t.offset_mm != null) {
            const mx = (tx + cx) / 2;
            annotate(mx, (ty + cy) / 2, 'Δ ' + (+t.offset_mm.toFixed(4)) + ' mm', '#ff8aa1');
          }
        }
      }
    }

    // Copper conflicts
    for (const cf of scene?.conflicts ?? []) {
      if (!cf.xy || (inner(cf.layerId) && !$('layerInner').checked)) continue;
      annotate(...cf.xy, '⚠ ' + (cf.netName || cf.id) + (cf.distance_mm != null ? '  ' + cf.distance_mm + ' mm' : ''), '#ffd166');
      const [cx, cy] = cf.xy;
      out.push(
        `<g class="pulse-halo" pointer-events="none">` +
          `<circle cx="${cx}" cy="${-cy}" r="${sw * 6.8}" fill="rgba(255,159,28,0.2)" stroke="#ff9f1c" stroke-width="${sw * 1.55}" />` +
          `</g>`
      );
    }

    // Net-changed pads (e.g., BT1.2: GND -> CELL_MID)
    for (const p of scene?.pads ?? []) {
      if (!p.netChanged) continue;
      annotate(...p.xy, p.pinName + '  ' + p.netChanged.before + ' → ' + p.netChanged.after, '#ff8aa1');
      const [px, py] = p.xy;
      out.push(
        `<g class="pulse-halo" pointer-events="none">` +
          `<circle cx="${px}" cy="${-py}" r="${Math.max(p.widthMm, p.heightMm) * 0.95}" fill="rgba(255,46,99,0.24)" stroke="#ff2e63" stroke-width="${sw * 1.6}" />` +
          `</g>`
      );
    }
  }

  // 9. Selected Primitive Highlight
  if (state.selectedPrim && (!inner(state.selectedPrim.layerId) || $('layerInner').checked)) {
    const sp = state.selectedPrim;
    if (sp.points?.length) {
      out.push(
        `<path d="${pointsToPath(sp.points, false)}" fill="none" stroke="#67e8f9" stroke-width="${Math.max((sp.widthMm || sw) * 1.45, sw * 1.9)}" stroke-linecap="round" opacity="0.88" pointer-events="none" />`
      );
    } else if (sp.xy) {
      const [sx, sy] = sp.xy;
      const r = Math.max((sp.widthMm || sp.outerMm || 0.8) * 0.72, sw * 3.6);
      out.push(
        `<rect x="${sx - r}" y="${sy - r}" width="${r * 2}" height="${r * 2}" rx="${sw * 0.8}" fill="none" stroke="#67e8f9" stroke-width="${sw * 1.15}" stroke-dasharray="${sw * 1.8} ${sw * 1.2}" pointer-events="none" />`
      );
    }
  }

  // 10. Focus Reticle (Precision JLCEDA Corner Brackets)
  if (state.focusPoint) {
    const [fx, fy] = state.focusPoint;
    const r = sw * 5.2;
    const arm = sw * 2.1;
    const brackets = [
      `M${fx - r} ${-fy - r + arm} V${-fy - r} H${fx - r + arm}`,
      `M${fx + r - arm} ${-fy - r} H${fx + r} V${-fy - r + arm}`,
      `M${fx - r} ${-fy + r - arm} V${-fy + r} H${fx - r + arm}`,
      `M${fx + r - arm} ${-fy + r} H${fx + r} V${-fy + r - arm}`,
    ].join(' ');
    out.push(
      `<g class="pulse-halo" stroke="#38bdf8" stroke-width="${sw * 1.1}" stroke-linecap="round" fill="none" pointer-events="none">` +
        `<path d="${brackets}" />` +
        `<circle cx="${fx}" cy="${-fy}" r="${sw * 1.5}" stroke-opacity="0.7" />` +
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

  svg.innerHTML = out.join('')+(state.diff?changes(state.payload):'');
  studio.render();
  drawLayoutFocus();
  positionCallouts();
  Object.assign(svg.dataset, { ready: 'true', primCount: state.primIndex.size });
  page.sync();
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
    btn.textContent = `Z=${c.z_mm}mm · 余量 ${c.candidate?.clearance_mm ?? '—'}mm (${c.status === 'pass' ? '通过' : '需复核'})`;
    btn.addEventListener('click', () => {
      state.activeZ = c.z_mm;
      studio.sync();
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
  if (!p) return;
  const [tone, status, note] = verdict(p);
  $('verdictCard').className = 'verdict-card ' + tone;
  $('verdictLabel').textContent = status;
  $('verdictHeadline').textContent = note;
  $('verdictDuration').textContent = p.durationMs != null ? p.durationMs + ' ms' : '';
  const layout = !res && !p.repair && p.layoutReview;
  const metrics = layout && (layout.schematic || layout.power) ? [
    ['网表差异',layout.schematic?.total ?? '未导入'],
    ['供电待查',layout.power ? (layout.power.total ? layout.power.count+Number(layout.power.path.status==='review') : '未找到线段') : '未估算'],
    ['布局超偏好',layout.counts.review],['布局待确认',layout.counts.unknown],
  ] : layout ? [['已筛查',layout.total],['超出偏好',layout.counts.review],
    ['证据不足',layout.counts.unknown],['范围内',layout.counts.within]] : [];
  for (const [i,id] of ['kpiClearance','kpiOutside','kpiHoleOffset','kpiPadNet'].entries()) {
    const label = $(id).previousElementSibling;
    label.dataset.defaultLabel ??= label.textContent;
    label.textContent = metrics[i]?.[0] ?? label.dataset.defaultLabel;
    $(id).textContent = metrics[i] ? metrics[i][1]+(typeof metrics[i][1]==='number'?' 项':'') : '—';
  }
  if (!res) {
    for (const n of [1, 2, 3]) setGate(n, '', '未检查', '只读查看');
    if(p.electrical || p.repair?.gates?.geometry?.scope === 'pcb-only'){
      const gates=p.repair?.gates??{};
      for(const [index,key] of [[1,'format'],[3,'drc']]){
        const g=gates[key];
        if(g?.skipped) setGate(index,'warn','未执行','请检查工程副本');
        else setGate(index,g?(g.passed?'pass':'fail'):'',g?(g.passed?'通过':'未通过'):'未执行',g?.afterTotal!=null?g.beforeTotal+' → '+g.afterTotal+' 项':'仅修改副本');
      }
      setGate(2,'','未检查','仅核对 PCB，未验收外壳');
    }
    return;
  }
  const cavs = res.cavity_checks ?? [];
  const selectedCav = cavs.find((c) => c.z_mm === state.activeZ) ?? cavs[0];
  $('kpiClearance').textContent = selectedCav?.candidate?.clearance_mm != null ? `${selectedCav.candidate.clearance_mm} mm` : '—';
  $('kpiOutside').textContent = selectedCav?.candidate?.outside_area_mm2 != null ? `${selectedCav.candidate.outside_area_mm2} mm²` : '—';

  const offsets = (res.hole_checks ?? [])
    .flatMap((h) => h.measurements ?? [])
    .map((m) => m.offset_mm)
    .filter((v) => typeof v === 'number');
  $('kpiHoleOffset').textContent = offsets.length ? `${+Math.max(...offsets).toFixed(4)} mm` : '—';
  $('kpiPadNet').textContent = res.pad_net_check ? `${res.pad_net_check.changes?.length ?? 0} 处变动` : '未启用';

  const gates = p.repair?.gates;
  const format = gates?.format, geometry = gates?.geometry, drc = gates?.drc;
  const badge = (passed) => passed ? '通过' : '未通过';
  if (format) setGate(1, format.passed ? 'pass' : 'fail', badge(format.passed),
    format.passed ? '没有新增格式问题' : '请核对文件内容');
  else setGate(1, '', '未检查', '未写入文件');
  const fitGate = geometry?.scope === 'pcb-only' ? null : geometry;
  const checked = fitGate ? fitGate.passed : res.status === 'pass';
  setGate(2, checked ? 'pass' : 'warn', !fitGate && res.status === 'unknown' ? '待复核' : badge(checked),
    checked ? '符合所选规则' : '请查看待处理问题');
  if (!drc || drc.skipped) setGate(3, drc ? 'warn' : '', '未检查', drc ? '请在嘉立创中检查副本' : '本次未执行 DRC');
  else setGate(3, drc.passed ? 'pass' : 'fail', badge(drc.passed), drc.passed ? '未新增违规项' : '副本已恢复原样');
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
  const data = state.payload;
  const report = data?.layoutReview;
  const power=report?.power;
  const pending = report ? report.counts.review + report.counts.unknown + (report.schematic?.total ?? 0) +
    (power ? power.count+power.unknown+Number(power.path.status==='review' || !power.total) : 0) : 0;
  $('ecoCount').textContent = String(items.length + pending);
  const el = $('ecoList');
  el.replaceChildren();
  if (report) {
    function jump(row,text) {
      const b = document.createElement('button');
      b.type='button';
      b.className='eco-card layout-jump';
      b.textContent=text;
      b.onclick=()=>{
        if (!row.anchors?.length) return showToast('没有对应的板上图元，请对照原理图核对');
        try { showLayoutFinding(data,row); } catch (e) { showToast(e.message); }
      };
      el.append(b);
    }
    for (const row of report.schematic?.findings.slice(0,5) ?? [])
      jump(row,'原理图 · '+row.label+'　'+row.expected+' → '+row.observed);
    for (const row of power?.items.filter(r=>r.narrow||r.overBudget).slice(0,4) ?? [])
      jump(row,'供电 · '+power.net+'　L'+row.layerId+' · '+row.dropMv.toFixed(2)+' mV');
    if (power?.path.status==='review') jump(power.items[0],'供电路径 · '+power.net+' · '+power.path.dropMv.toFixed(2)+' mV');
    for (const row of report.findings.filter(r => r.status !== 'within').slice(0,12)) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'eco-card layout-jump';
      const name = row.anchors.map(a => a.label).join(' → ');
      b.textContent = (row.status === 'unknown' ? '需核对' : '超出偏好')+' · '+name+
        (row.measuredMm == null ? ' · '+row.net : ' · '+row.measuredMm+' mm');
      b.title = row.note;
      b.onclick = () => {
        try { showLayoutFinding(data,row); } catch (e) { showToast(e.message); }
      };
      el.append(b);
    }
    if (pending > el.childElementCount) el.append('其余项目请查看审板报告');
    if (pending && !items.length) return;
  }
  if (!items.length) {
    el.innerHTML = '<div class="empty-msg">暂无待处理问题。</div>';
    return;
  }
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
    card.innerHTML = `
      <div class="eco-head">
        <span>${escapeHtml(issueName(item))}</span>
        <span class="eco-net">${escapeHtml(item.netName || '-')}</span>
      </div>
      <div class="eco-meta">${escapeHtml(LAYER_NAMES[item.layerId]?.split(' ')[0] || '')}</div>
      <div class="eco-msg">${escapeHtml(plain(item.message))}</div>
      <div class="eco-act">${escapeHtml(plain(item.action))}</div>
      <div class="eco-btns">
        ${focusXy ? `<button type="button" class="icon-btn btn-eco-focus">🔍 画布聚焦</button>` : ''}
        <button type="button" class="icon-btn btn-eco-eda">🎯 在嘉立创选中问题位置</button>
      </div>
    `;
    const btnFocus = card.querySelector('.btn-eco-focus');
    if (btnFocus) btnFocus.addEventListener('click', () => focusOnPoint(focusXy));
    card.querySelector('.btn-eco-eda').onclick = () => locateInJlcEda(targetFor(item, state.payload));
    el.appendChild(card);
  }
}

// Selected Primitive JLCEDA Property Inspector
function renderSelectedProps() {
  const box = $('propInspector');
  const p = state.selectedPrim;
  const chip = $('selectionContextChip');
  if (chip) {
    if (p) {
      const kindLabel = ({ pad: '焊盘', track: '走线', via: '过孔', component: '器件', region: '铜区' })[p.kind] || '图元';
      const detail = [
        kindLabel,
        p.pinName || p.designator || p.id,
        p.netName ? `网络 ${p.netName}` : '',
        p.widthMm != null && p.heightMm == null ? `${p.widthMm} mm` : '',
      ].filter(Boolean).join(' · ');
      $('selectionContextText').textContent = '🎯 已选：' + detail;
      chip.classList.remove('hidden');
    } else {
      chip.classList.add('hidden');
      $('selectionContextText').textContent = '';
    }
  }
  if (!p) {
    box.innerHTML =
      '<div class="empty-msg">点击画布上的走线、焊盘、过孔或器件，查看属性。</div>';
    return;
  }
  const rows = [
    ['图元类型', ({ pad: '焊盘', track: '走线', via: '过孔', component: '器件', region: '铜区' })[p.kind]],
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
  if (p.netChanged) rows.push(['焊盘连接变化', `${p.netChanged.before} → ${p.netChanged.after}`]);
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

function appendUserMessage(text) {
  const div = document.createElement('div');
  div.className = 'msg-user';
  div.textContent = text;
  $('chatStream').appendChild(div);
  $('chatStream').scrollTop = $('chatStream').scrollHeight;
}

function setStageView(nextStage) {
  state.stage = nextStage;
  state.selectedPrim = null;
  $('compareToggle').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.stage === nextStage));
  studio.reset();
  renderSliceStrip();
  renderVerdict();
  renderSelectedProps();
  renderCad(false);
}

let replayRun = 0;
function stopReplay() {
  replayRun++;
}

// Resolve IDs against the displayed scene so placement and stage transforms stay aligned.
function showLayoutFinding(data,row) {
  if (state.payload !== data || (data.afterPcbScene && state.stage !== 'after'))
    throw Error('画板已切换，请重新审板');
  if (studio.hasDraft()) throw Error('请先结束草图编辑，再定位已保存的焊盘');
  const scene = studio.current();
  const points = row.anchors.map(a => {
    if (a.kind === 'pad') return scene.pads.find(p => p.id === a.id)?.xy;
    const line = scene.tracks.find(t => t.id === a.id);
    return line?.points[0].map((x,i) => (x+line.points[1][i])/2);
  });
  if (points.some(p => !p || !p.every(Number.isFinite))) throw Error('当前画布未加载该图元，请对照导出报告的坐标');
  if (studio.view() !== 'flat') $('flatTab').click();
  setToolMode('select');
  state.focusPoint = null;
  const [a,b=a] = points;
  const w = Math.max(6,Math.abs(a[0]-b[0])+5), h = Math.max(6,Math.abs(a[1]-b[1])+5);
  state.viewBox = {x:(a[0]+b[0]-w)/2,y:(-a[1]-b[1]-h)/2,w,h};
  state.layoutFocus = {points,ids:row.anchors.map(a => a.id),mm:row.measuredMm};
  studio.setSelection(state.layoutFocus.ids);
  applyViewBox();
}

function drawLayoutFocus() {
  const focus = state.layoutFocus;
  if (!focus) return;
  const group = document.createElementNS(svg.namespaceURI,'g');
  group.id = 'layoutFocus';
  group.setAttribute('pointer-events','none');
  function draw(tag,attrs) {
    const node = document.createElementNS(svg.namespaceURI,tag);
    for (const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
    group.append(node);
    return node;
  }
  const [a,b] = focus.points;
  const scale = Math.max(state.viewBox.w,state.viewBox.h)/38;
  if (b) {
    draw('line',{x1:a[0],y1:-a[1],x2:b[0],y2:-b[1],stroke:'#fde047','stroke-width':.25*scale,'stroke-dasharray':scale+' '+scale*.5});
    draw('text',{x:(a[0]+b[0])/2,y:-(a[1]+b[1])/2-scale,'text-anchor':'middle','font-size':scale*1.5,
      'font-weight':700,'paint-order':'stroke',stroke:'#081729','stroke-width':.42*scale,fill:'#fff'}).textContent=focus.mm+' mm';
  }
  for (const [x,y] of focus.points) draw('circle',{cx:x,cy:-y,r:1.18*scale,stroke:'#fde047',fill:'#facc1526','stroke-width':.26*scale});
  svg.append(group);
}

function appendAgentCard(data, title) {
  const card = resultCard(data, {
    title, post: postJson, toast: showToast, locate: locateInJlcEda,
    saveOutputFile: desktopBridge ? (name, blob, mime) => saveDesktopFile(name, blob, mime) : undefined,
    onLayoutFocus: row => showLayoutFinding(data,row),
    async onLayoutPower(row) {
      if (state.payload !== data || studio.hasDraft()) throw Error('画板已变化，请先重新审板');
      await sendMessage({task:'预检 '+row.net+' 走线加粗至 '+row.limitMm+' mm',
        expectedSha256:data.layoutReview.sourceSha256, reviewPower:{netName:row.net,targetTrackWidthMm:row.limitMm}});
    },
    onFocusIssue(item) {
      let focusXy = Array.isArray(item.locationMm) ? item.locationMm : null;
      const scene = getActivePcbScene();
      if (!focusXy && scene && item.eco) {
        const matchedPad = (scene.pads ?? []).find((p) => p.pinName === item.eco.primitiveId || p.id === item.eco.primitiveId);
        const matchedCf = (scene.conflicts ?? []).find((c) => c.id === item.eco.primitiveId);
        focusXy = matchedPad?.xy ?? matchedCf?.xy ?? null;
      }
      if (focusXy) focusOnPoint(focusXy);
      else showToast('该问题暂无精确平面坐标，请查看右侧明细');
    },
    onToggleStage(targetData) {
      if (state.payload !== targetData) return showToast('请先切换回对应工程记录');
      stopReplay();
      const next = state.stage === 'after' ? 'before' : 'after';
      setStageView(next);
      showToast(next === 'after' ? '已切至修改后画板' : '已切至修改前原板');
    },
    onToggleDiff(targetData) {
      if (state.payload !== targetData) return showToast('请先切换回对应工程记录');
      stopReplay();
      state.diff = !state.diff;
      $('diffToggle').classList.toggle('selected', state.diff);
      renderCad(false);
      showToast(state.diff ? '已开启变化高亮（红删 · 绿增 · 黄移）' : '已关闭变化高亮');
    },
    onReplayChange(targetData) {
      if (state.payload !== targetData) return showToast('请先切换回对应工程记录');
      const token = ++replayRun;
      const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      (async () => {
        state.diff = false;
        $('diffToggle').classList.remove('selected');
        setStageView('before');
        showToast('回放 1/3：查看修改前状态');
        await pause(950);
        if (token !== replayRun || state.payload !== targetData) return;
        state.diff = true;
        $('diffToggle').classList.add('selected');
        renderCad(false);
        showToast('回放 2/3：叠加改前→改后变化差异');
        await pause(1150);
        if (token !== replayRun || state.payload !== targetData) return;
        setStageView('after');
        showToast('回放 3/3：切至修改后成品并保留高亮对照');
      })();
    },
    onVariant(choice){
      if(state.payload!==data)return false;
      Object.assign(data,choice);
      studio.reset(); renderCad(false);
      return true;
    },
    async onCommit(proposalId){
      if(state.payload!==data)throw Error('请对当前画板重新生成建议');
      const result=await page.track(()=>postJson('/api/studio/commit',{proposalId}));
      if(state.payload!==data)throw Error('画板已切换，未覆盖当前视图');
      applyPayload(result,'副本检查');
    },
    onBatchUpdate(payload) {
      return page.track(() => postJson('/api/studio/proposal/update', payload));
    },
    async onBatchCommit(payload) {
      if (state.payload !== data) throw Error('请对当前画板重新生成方案');
      const result = await page.track(() => postJson('/api/studio/proposal/commit', payload));
      if (state.payload !== data) throw Error('画板已切换，未覆盖当前视图');
      applyPayload(result, '批量改板与校验');
    },
    canRollbackRevision: (id) => revisionUI.canRollback(id),
    onRollbackRevision: (id) => revisionUI.rollbackBefore(id),
    onOpen({ sessionId, name }) {
      const select = $('edaSessionSelect');
      select.add(new Option((name || 'PCB') + ' · 修复副本', sessionId));
      select.value = sessionId;
      state.status.eda.connected = true;
      select.classList.remove('hidden');
      $('edaPill').className = 'status-pill ok';
      $('edaPillText').textContent = '嘉立创已连接';
    },
  });
  const stream = $('chatStream');
  stream.append(card);
  stream.scrollTop += card.getBoundingClientRect().top - stream.getBoundingClientRect().top - 12;
}

// Apply payload across entire unified workspace
function applyPayload(data, title = 'AI 改板助手', opts = false) {
  const restoring = typeof opts === 'boolean' ? opts : Boolean(opts?.restoring);
  stopReplay();
  if(!restoring)revisionUI.record(data);
  $('diffToggle').disabled=!data.repair?.committed;
  state.payload = data;
  state.stage = (data.afterAnalysis||data.afterPcbScene) && !data.repair?.rolledBack ? 'after' : 'before';
  state.activeZ = null;
  state.focusPoint = state.layoutFocus = null;
  state.selectedPrim = null;
  state.rulerPoints = [];
  $('btnClearRuler').classList.add('hidden');
  $('rulerHud').classList.add('hidden');

  // Compare toggle
  const compare = $('compareToggle');
  if (((data.afterAnalysis && data.beforeAnalysis)||(data.electrical&&data.afterPcbScene)) && !data.repair?.rolledBack) {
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

  studio.reset();
  renderSliceStrip();
  renderVerdict();
  renderEcoList();
  if (data.layoutReview) activateSubTab('eco');
  renderSelectedProps();
  renderCad(true);
  if (data.selection?.length)studio.setSelection(data.selection.map(o=>o.id));
  if (data.focusTarget?.xy) focusOnPoint(data.focusTarget.xy);
  appendAgentCard(data, title);
}

// Sync activeContext when choosing a scenario so chatting with Agent targets the same board!
function syncContextForScenario(scenarioId) {
  const root = state.status?.repoRoot;
    if(!root)return showToast('本地服务尚未就绪');
  if (scenarioId.startsWith('card-demo-')) {
    const revMap = {
      'card-demo-pass': 'RevC',
      'card-demo-hole-drift': 'RevC-test-hole-0p8mm',
      'card-demo-net-drift': 'RevC-test-net',
    };
    const rev = revMap[scenarioId] || 'RevC';
    state.activeContext = {
      label: '卡套双层板 · RevB → RevC',
      oldPath: `${state.status.cardDemoDir}/RevB`,
      newProjectDir: `${state.status.cardDemoDir}/${rev}`,
      stlPath: `${state.status.cardDemoDir}/B-Electronics-spacer.stl`,
      rulesPath: `${state.status.cardDemoDir}/portable-examples/card.json`,
      newPcbMember: 'pcb/PCB2.epcb2',
      rulesJson: '',
    };
  } else if (scenarioId === 'four-layer-inner-block') {
    const dir = root + '/benchmarks/four-layer-dense';
    state.activeContext = {
      label: '四层板 · 内层铜箔间距不足',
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
      scenarioId,
      label: isRounded ? '圆角板 · 修改前' : isShift ? '对齐基准检查' : isBoss ? '外壳凸台检查' : '示例板 · 修改前',
      oldPath: `${root}\\benchmarks\\pro-datum\\RevA`,
      newProjectDir: `${root}\\benchmarks\\pro-datum\\${isShift ? 'RevB-origin-shifted' : isBoss || scenarioId === 'pro-datum-hole-repair' ? 'RevA' : 'RevB'}`,
      stlPath: `${root}\\benchmarks\\pro-datum\\${isBoss ? 'housing-with-boss.stl' : 'housing.stl'}`,
      rulesPath: `${root}\\benchmarks\\pro-datum\\${isShift ? 'datum-points.json' : 'fixed.json'}`,
      newPcbMember: '',
      rulesJson: '',
    };
  } else {
    const dir = root + '/benchmarks/exi-ccw/';
    const rules = { 'exi-ccw-old': 'old-case', 'exi-ccw-normal': 'normal-case', 'exi-ccw-hole-lock': 'hole-lock' };
    state.activeContext = {
      label: 'EXI-CCW · V4 → V5', oldPath: dir + 'board-v4.json', newProjectDir: dir + 'board-v5-rounded.json',
      stlPath: dir + (scenarioId === 'exi-ccw-old' ? 'EXI-6-FINAL.stl' : '6-EXI-NORMAL.stl'),
      rulesPath: dir + rules[scenarioId] + '.json',
    };
  }
  $('ctxSummary').textContent = state.activeContext.label;
}

let scenarioRun;
function loadingBoard(loading) {
  state.loading = loading;
  page.sync();
  $('btnRunAgent').disabled = loading;
  $('btnOpenCustomModal').disabled = $('btnEditPaths').disabled = loading;
}
async function runScenarioById(id) {
  if ($('agentTask').hasAttribute('aria-busy')) return;
  scenarioRun?.abort();
  const controller = scenarioRun = new AbortController();
  loadingBoard(true);
  const sc = state.scenarios.find((s) => s.id === id);
  $('ctxSummary').textContent = '正在读取工程…';
  try {
    const data = await postJson('/api/run-scenario', { scenarioId: id }, controller.signal);
    controller.signal.throwIfAborted();
    state.activeScenarioId = id;
    studio.showTree(false);
    syncContextForScenario(id);revisionUI.hide();
    clearConversation(); $('chatStream').replaceChildren();
    document.querySelectorAll('#quickShowcaseBar .chip-btn').forEach((b) => b.classList.toggle('active', b.dataset.scId === id));
    applyPayload(data, sc?.title || id);
  } catch (err) {
    if (!controller.signal.aborted) showToast(err.message);
  } finally {
    if (controller === scenarioRun) {
      $('scenarioSelect').value = state.activeScenarioId ?? '';
      $('ctxSummary').textContent = state.payload ? state.activeContext.label : '请选择工程';
      loadingBoard(false);
    }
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

$('btnSave2dPng')?.addEventListener('click', () => {
  if (!state.payload || !svg.childElementCount) return showToast('请先加载 PCB 画布');
  const rect = svg.getBoundingClientRect();
  const w = Math.max(800, Math.round((rect.width || 900) * 2));
  const h = Math.max(600, Math.round((rect.height || 680) * 2));
  const clone = svg.cloneNode(true);
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(w));
  clone.setAttribute('height', String(h));
  const raw = new XMLSerializer().serializeToString(clone);
  const url = URL.createObjectURL(new Blob([raw], { type: 'image/svg+xml;charset=utf-8' }));
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#06080c';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    URL.revokeObjectURL(url);
    canvas.toBlob(async (blob) => {
      if (!blob) return showToast('导出截图失败');
      if (desktopBridge?.saveFile) {
        await saveDesktopFile(`pcb-2d-${Date.now()}.png`, blob, 'image/png');
        return;
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `pcb-2d-${Date.now()}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
      showToast('已保存 2D 高清截图');
    }, 'image/png');
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    showToast('当前 SVG 暂不支持直接栅格化');
  };
  img.src = url;
});

$('btnReadEdaCtx').addEventListener('click', async () => {
  try {
    if ($('btnRunAgent').disabled) return;
    const sessionId=selectedSessionId();
    if(!sessionId) {
      const status=await fetch('/api/status').then(r=>r.json());
      const sessions=status.eda?.sessions??[];
      if(!sessions.length)throw new Error('请在嘉立创打开本地 PCB 工程');
      const sel=$('edaSessionSelect');
      sel.replaceChildren(...sessions.map(s=>new Option(s.title||s.path||s.sessionId,s.sessionId)));
      sel.classList.remove('hidden');
      if(sessions.length>1)throw new Error('请选择要绑定的窗口，再次读取画布');
    }
    loadingBoard(true);
    const {binding}=await postJson('/api/studio/bind',{sessionId:selectedSessionId()});
    const ctx={binding,label:'嘉立创 · '+binding.newPcbMember,newProjectDir:binding.newProjectDir,
      newPcbMember:binding.newPcbMember,stlPath:'',oldPath:'',rulesPath:''};
    const data=await postJson('/api/run-agent',{...ctx,provider:'mock',task:'只读查看选区',readOnly:true});
    state.activeContext=ctx;state.activeScenarioId=null;$('scenarioSelect').value='';
    $('ctxSummary').textContent=ctx.label;
    clearConversation(); $('chatStream').replaceChildren();
    revisionUI.start(data);studio.showTree(false);applyPayload(data,'已绑定嘉立创画布');
  } catch (err) {
    showToast(err.message);
  }finally{if(!$('agentTask').hasAttribute('aria-busy'))loadingBoard(false);}
});

const models = setupModels(postJson, showToast);
document.querySelectorAll('.prompt-chip:not(#layoutOpen)').forEach((btn) => {
  btn.onclick = () => {
    if(btn.id==='moveSelected'){
      const c=getActivePcbScene()?.components?.filter(x=>studio.ids().includes(x.id));
      if(c?.length!==1)return showToast('先点击画板上的器件位号');
      const text='将 '+c[0].designator+' 移至 ('+c[0].rawMil.map(v=>+(v*.0254).toFixed(5)).join(', ')+') mm';
      const input=$('agentTask');input.value=text;input.oninput();input.focus();input.setSelectionRange(text.indexOf('(')+1,text.indexOf(')'));return;
    }
    $('agentTask').value = btn.dataset.prompt;
    $('agentTask').oninput();
    $('agentTask').focus();
  };
});
const engineeringInput = setupEngineering($('engOptions'));
const layoutDialog = $('layoutSettings');
const layoutForm = $('layoutForm');
$('layoutOpen').onclick = () => {
  $('layoutRun').disabled = !state.activeContext?.newProjectDir;
  layoutForm.querySelector('[role=alert]').hidden = true;
  layoutDialog.showModal();
};
$('layoutCancel').onclick = () => layoutDialog.close();
layoutForm.onsubmit = async event => {
  event.preventDefault();
  const layoutProfile = Object.fromEntries(new FormData(layoutForm));
  layoutProfile.powerNets = layoutProfile.powerNets.split(/[,，]/).map(s=>s.trim()).filter(Boolean);
  for (const key of ['decouplingMm','crystalMm','esdMm','powerWidthMm']) layoutProfile[key] = Number(layoutProfile[key]);
  const sample = event.submitter?.value === 'example';
  if (!sample && $('layoutRun').disabled) return;
  const alert = layoutForm.querySelector('[role=alert]');
  if (layoutProfile.powerNets.some(n => n.length > 80 || /^(?:[ADP]?GND|[AD]?VSS|0V)$/i.test(n)) || layoutProfile.powerNets.length > 32) {
    alert.textContent = '请最多补充 32 个电源网，每个名称不超过 80 字，不能包含地网。';
    alert.hidden = false;
    return;
  }
  let engineering;
  try { engineering = await engineeringInput(); }
  catch (error) { alert.textContent=error.message; alert.hidden=false; return; }
  layoutDialog.close();
  await sendMessage({engineering,task:sample?'电赛审板 · 四层 MCU 样板':'电赛审板 · 当前板',layoutProfile,sample});
};

const sendMessage = setupComposer({
  input: $('agentTask'), send: $('btnRunAgent'), stop: $('btnStopAgent'), toast: showToast,
  lock: [$('layoutOpen'), $('scenarioSelect'), $('btnReadEdaCtx'), $('btnEditPaths'), $('btnOpenCustomModal')],
  submit: (task, signal, request) => page.track(async () => {
    const help = !request && !state.confirmed && localHelpCard(task);
    if (help) {
      studio.showTree(false);
      appendUserMessage(task);
      const stream = $('chatStream');
      stream.append(help);
      stream.scrollTop = stream.scrollHeight;
      return;
    }
    if ((!state.payload && !request?.sample) || !state.status) throw Error('请先选择示例或打开本地工程');
    const previous = state.activeContext;
    const sample = request?.sample;
    const project = state.status.repoRoot+'/benchmarks/complex-mcu';
    const ctx = sample ? {preset:'complex-mcu',label:'电赛审板 · 四层 MCU 样板',newProjectDir:project,
      oldPath:project,stlPath:project+'/housing.stl',rulesPath:project+'/rules.json'} : previous;
    if (ctx.stlPath && (!ctx.oldPath || !(ctx.rulesPath || ctx.rulesJson))) {
      throw new Error('请补全旧板与检查规则，或清空外壳路径后只读看板');
    }
    studio.showTree(false);
    appendUserMessage(task);
    const pending = document.createElement('div');
    pending.className = 'live-progress';
    const liveHead = document.createElement('div');
    liveHead.className = 'live-head';
    liveHead.textContent = request ? '正在本地核对图页…' : 'AI 正在查看工程并逐步核验…';
    const liveList = document.createElement('div');
    pending.append(liveHead, liveList);
    const streamText = liveAnswer(pending);
    $('chatStream').append(pending);
    $('chatStream').scrollTop = $('chatStream').scrollHeight;
    const stepRows = new Map();
    const onStepProgress = (msg, info) => {
      liveHead.textContent = msg;
      if (streamText(info)) return;
      if (info && liveList) {
        const key = `${info.step ?? 0}:${info.tool || 'step'}`;
        let row = stepRows.get(key);
        if (!row) {
          row = document.createElement('div');
          row.className = 'live-step';
          const dot = document.createElement('span');
          dot.className = 'step-dot info';
          const txt = document.createElement('span');
          txt.className = 'step-text';
          row.append(dot, txt);
          liveList.append(row);
          stepRows.set(key, row);
        }
        const dot = row.firstElementChild;
        dot.className = 'step-dot ' + (info.status === 'running' ? 'info'
          : ['fail', 'error', 'blocked', 'rolled_back'].includes(info.status) ? 'fail'
          : info.status === 'warn' ? 'warn' : 'pass');
        row.lastElementChild.textContent = msg;
        $('chatStream').scrollTop = $('chatStream').scrollHeight;
      }
    };
    const wantsReadOnly = /只读|不要修改|别改|不改|仅检查|只检查|查找问题|只看/i.test(task);
    const wantsEdit = /修复|修补|修好|改板|改一下|自动改|移动|移至|移到|移孔|修孔|归位|内缩|裁切|纠偏|消除干涉|调整板框|加粗|线宽|改宽|拓宽|生成.*方案|修改方案|修复方案|改板方案|槽孔|widen|repair|inset|trim|move/i.test(task);
    try {
      const data = await postJson('/api/run-agent', {
        ...ctx, task, selectedIds:sample?[]:studio.ids(),
        ...(request ? {provider:'mock',engineering:request.engineering,layoutProfile:request.layoutProfile,reviewPower:request.reviewPower,readOnly:true}
          : {...(state.confirmed||models.config()),allowSketch:true,...wireRequest,
            readOnly:!state.confirmed && (wantsReadOnly || !wantsEdit),runLiveDrc:!!state.confirmed || $('agentLiveDrc').checked}),
        expectedSha256:sample?undefined:request?.expectedSha256??state.confirmed?.expectedSha256??ctx.expectedSha256??state.payload?.beforeAnalysis?.result?.candidate?.source_sha256??state.payload?.ledger?.inputs?.candidateSha256,
      }, signal, onStepProgress);
      signal.throwIfAborted();
      if (previous !== state.activeContext) throw Error('画板已切换，未覆盖当前视图');
      if (sample) {
        state.activeContext = ctx;
        $('ctxSummary').textContent = ctx.label;
        state.activeScenarioId = null;
        $('scenarioSelect').value = '';
        document.querySelectorAll('.chip-btn.active').forEach(el => el.classList.remove('active'));
        clearConversation(); $('chatStream').replaceChildren();
        revisionUI.start(data);
      }
      applyPayload(data, request ? (request.reviewPower?'电源线预检':'电赛审板') :
        state.confirmed?'画板修改':data.modelInfo?.provider === 'mock' ? '内置免配演示' : data.modelInfo?.model);
    } catch (err) {
      if (!signal.aborted) {
        $('chatStream').append(errorCard(err, { title: 'AI 助手 · 执行报错' }));
        $('chatStream').scrollTop = $('chatStream').scrollHeight;
        err.displayed = true;
        showToast('执行遇到错误，已在对话区列出明细');
      }
      throw err;
    } finally { pending.remove(); }
  }),
});
$('btnClearSelectionChip')?.addEventListener('click', () => {
  studio.reset();
  state.selectedPrim = null;
  renderSelectedProps();
  renderCad(false);
});
$('kbOpen').onclick=()=>page.track(async()=>{
  const target=$('kbResults'),q=$('kbQuery');
  $('kbDialog').showModal();
  const catNames = { assembly: '装配', electrical: '电气', dfm: '制造 DFM', bridge: '嘉立创连接', llm: '模型调用' };
  try{
    const {items}=await (await fetch('/api/knowledge')).json();
    q.oninput=()=>{
      target.replaceChildren();
      const query=q.value.trim().toLowerCase();
      for(const item of items.filter(r=>Object.values(r).join(' ').toLowerCase().includes(query)||new RegExp(r.pattern,'i').test(query))){
        const detail=document.createElement('details');
        detail.className='kb-item';
        const summary=document.createElement('summary');
        const cat=document.createElement('span');
        cat.className='kb-cat';
        cat.textContent=catNames[item.category]||item.category||'通用';
        summary.append(cat, document.createTextNode(item.title));
        detail.open=!!query;
        detail.append(summary);
        const body=document.createElement('div');
        body.className='kb-body';
        const fields = [
          item.rootCause && ['常见根因', item.rootCause],
          item.advice && ['处理建议', item.advice],
          item.check && ['核对清单', item.check],
        ].filter(Boolean);
        for(const [label, text] of fields){
          const line=document.createElement('p');
          line.textContent=`${label}：${text}`;
          body.append(line);
        }
        if(item.source){
          const src=document.createElement('div');
          src.className='kb-source';
          src.textContent=`规则来源：${item.source}`;
          body.append(src);
        }
        detail.append(body);
        target.append(detail);
      }
      if(!target.children.length)target.textContent='没有匹配项，请核对最早的报错。';
    };q.oninput();q.focus();
  }catch{target.textContent='本地知识库暂不可用'}
});
let wireRequest;
$('wiringOptions').onclick=()=>{ $('wireSettings').returnValue=''; $('wireSettings').showModal(); };
$('usePowerWidth').onclick=()=>{ $('wireWidth').value='0.5'; };
$('wireSettings').onclose=async()=>{
  if($('wireSettings').returnValue!=='plan'||$('btnRunAgent').disabled)return;
  const copperMode=$('copperMode').value;
  wireRequest={copperMode,widthMm:$('wireWidth').valueAsNumber};
  const message={track:'为选中的两个同网焊盘布线',pair:'为选中的四个焊盘规划平行等长布线',fill:'预览选中焊盘的实心铜区布线'}[copperMode];
  try{await sendMessage(undefined, message)}finally{wireRequest=null}
};
$('agentForm').onsubmit = (event) => { event.preventDefault(); sendMessage(); };

// Custom Local Project Modal
function openCustomModal({ currentTarget }) {
  const ctx = currentTarget === $('btnEditPaths') ? state.activeContext : {};
  $('customOldPath').value = ctx.oldPath || '';
  $('customNewPath').value = ctx.newProjectDir || '';
  $('customStlPath').value = ctx.stlPath || '';
  $('customRulesPath').value = ctx.rulesPath || '';
  $('customPcbMember').value = ctx.newPcbMember || '';
  $('customRulesJson').value = ctx.rulesJson || '';
  $('customModal').classList.remove('hidden');
}
$('btnOpenCustomModal').addEventListener('click', openCustomModal);
$('btnEditPaths').addEventListener('click', openCustomModal);
$('btnCloseCustomModal').addEventListener('click', () => $('customModal').classList.add('hidden'));
$('customModal').addEventListener('click', (evt) => {
  if (evt.target === $('customModal') && !$('btnCloseCustomModal').disabled) $('customModal').classList.add('hidden');
});

document.querySelectorAll('[data-custom-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const root = state.status?.repoRoot;
    if(!root)return showToast('本地服务尚未就绪');
    const key = btn.dataset.customPreset;
    $('customRulesJson').value = '';
    if(key==='complex'){
      const project=root+'/benchmarks/complex-mcu';
      $('customNewPath').value=$('customOldPath').value=project;
      $('customPcbMember').value='';
      $('customStlPath').value=project+'/housing.stl';
      $('customRulesPath').value=project+'/rules.json';
    } else if(key==='electrical'){
      $('customNewPath').value=root+'/benchmarks/electrical';
      for(const field of ['customOldPath','customStlPath','customRulesPath','customPcbMember'])$(field).value='';
    } else if (key === 'revb' || key === 'reva') {
      $('customOldPath').value = `${root}\\benchmarks\\pro-datum\\RevA`;
      $('customNewPath').value = `${root}\\benchmarks\\pro-datum\\${key === 'revb' ? 'RevB' : 'RevA'}`;
      $('customStlPath').value = `${root}\\benchmarks\\pro-datum\\housing.stl`;
      $('customRulesPath').value = `${root}\\benchmarks\\pro-datum\\fixed.json`;
      $('customPcbMember').value = '';
    } else if (key === 'card') {
      $('customOldPath').value = `${state.status.cardDemoDir}/RevB`;
      $('customNewPath').value = `${state.status.cardDemoDir}/RevC-test-hole-0p8mm`;
      $('customStlPath').value = `${state.status.cardDemoDir}/B-Electronics-spacer.stl`;
      $('customRulesPath').value = `${state.status.cardDemoDir}/portable-examples/card.json`;
      $('customPcbMember').value = 'pcb/PCB2.epcb2';
    }
  });
});

async function uploadLocalFile(file) {
  const res = await fetch('/api/studio/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-Filename': encodeURIComponent(file.name),
    },
    body: file,
  });
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.error || `上传 ${file.name} 失败`);
  return data;
}

async function applyDroppedFiles(fileList, explicitTargetId = null) {
  const files = [...(fileList ?? [])];
  if (!files.length) return [];
  showToast(`正在上传 ${files.length} 个文件到隔离工作区…`);
  const uploaded = [];
  for (const file of files) {
    const saved = await uploadLocalFile(file);
    uploaded.push(saved);
    if (explicitTargetId) {
      $(explicitTargetId).value = saved.path;
      continue;
    }
    const ext = saved.ext.toLowerCase();
    if (ext === '.stl') $('customStlPath').value = saved.path;
    else if (ext === '.json') {
      $('customRulesPath').value = saved.path;
      $('customRulesJson').value = '';
    } else if (['.pcbdoc', '.epcb2', '.epro2', '.zip'].includes(ext)) {
      $('customNewPath').value = saved.path;
    }
  }
  showToast(`已导入 ${uploaded.map((u) => u.name).join('、')}`);
  return uploaded;
}

const dropZone = $('dropZone');
const dropInput = $('dropFileInput');
if (dropZone && dropInput) {
  dropZone.addEventListener('click', () => dropInput.click());
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      dropInput.click();
    }
  });
  dropInput.addEventListener('change', async () => {
    try {
      await applyDroppedFiles(dropInput.files);
    } catch (err) {
      showToast(err.message);
    } finally {
      dropInput.value = '';
    }
  });
  for (const ev of ['dragenter', 'dragover']) {
    dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropZone.classList.add('dragover');
    });
  }
  for (const ev of ['dragleave', 'drop']) {
    dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      dropZone.classList.remove('dragover');
    });
  }
  dropZone.addEventListener('drop', async (e) => {
    try {
      await applyDroppedFiles(e.dataTransfer?.files);
    } catch (err) {
      showToast(err.message);
    }
  });
}

document.querySelectorAll('.pick-btn').forEach((btn) => {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = btn.dataset.pickAccept || '';
  picker.hidden = true;
  document.body.append(picker);
  btn.addEventListener('click', async () => {
    if (desktopBridge?.pickFile) {
      try {
        const picked = await desktopBridge.pickFile({
          kind: btn.dataset.pickKind || 'any',
          title: '选择本地 PCB / 外壳 / 规则文件',
        });
        if (!picked.canceled && picked.path) {
          $(btn.dataset.pickTarget).value = picked.path;
          showToast(`已选定本地文件：${picked.name}（原文件零改动）`);
        }
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    picker.click();
  });
  picker.addEventListener('change', async () => {
    try {
      await applyDroppedFiles(picker.files, btn.dataset.pickTarget);
    } catch (err) {
      showToast(err.message);
    } finally {
      picker.value = '';
    }
  });
});

if (desktopBridge?.pickDirectory) {
  document.querySelectorAll('.pick-dir-btn').forEach((btn) => {
    btn.classList.remove('hidden');
    btn.addEventListener('click', async () => {
      try {
        const picked = await desktopBridge.pickDirectory({ title: '选择嘉立创工程目录 (.eprj3)' });
        if (!picked.canceled && picked.path) {
          $(btn.dataset.pickDirTarget).value = picked.path;
          showToast(`已选定工程目录：${picked.name}（原目录零改动）`);
        }
      } catch (err) {
        showToast(err.message);
      }
    });
  });
}

const stageWrap = document.querySelector('.cad-stage-wrap');
if (stageWrap) {
  for (const ev of ['dragenter', 'dragover']) {
    stageWrap.addEventListener(ev, (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      stageWrap.classList.add('dragover');
    });
  }
  for (const ev of ['dragleave', 'drop']) {
    stageWrap.addEventListener(ev, (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault();
      stageWrap.classList.remove('dragover');
    });
  }
  stageWrap.addEventListener('drop', async (e) => {
    if (!e.dataTransfer?.files?.length) return;
    try {
      const uploaded = await applyDroppedFiles(e.dataTransfer.files);
      const hasPcb = uploaded.some((u) => ['.pcbdoc', '.epcb2', '.epro2', '.zip'].includes(u.ext));
      const hasStl = uploaded.some((u) => u.ext === '.stl');
      if (hasPcb && !hasStl) {
        await openCustom(false);
      } else if (uploaded.length) {
        $('customModal').classList.remove('hidden');
      }
    } catch (err) {
      showToast(err.message);
    }
  });
}

$('btnSuggestRules')?.addEventListener('click', async () => {
  const btn = $('btnSuggestRules');
  const newPath = $('customNewPath').value.trim();
  if (!newPath) return showToast('请先填写或选入「要查看的 PCB」');
  btn.disabled = true;
  try {
    const res = await postJson('/api/studio/suggest-rules', {
      oldPath: $('customOldPath').value.trim() || undefined,
      newPath,
      newPcbMember: $('customPcbMember').value.trim() || undefined,
      stlPath: $('customStlPath').value.trim() || undefined,
    });
    $('customRulesJson').value = JSON.stringify(res.rules);
    const s = res.summary || {};
    showToast(`已生成规则：${s.totalHoles ?? 0} 个安装孔（${s.holeGroupCount ?? 0} 组）· 锁定引脚 ${s.lockedPinCount ?? 0} · 切片 Z = ${(s.sliceZMm ?? [0]).join(',')} mm`);
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
});

function readCustomModalContext() {
  return {
    label: `本地工程 · ${$('customNewPath').value.trim().split(/[\\/]/).at(-1) || 'custom'}`,
    oldPath: $('customOldPath').value.trim(),
    newProjectDir: $('customNewPath').value.trim(),
    stlPath: $('customStlPath').value.trim(),
    rulesPath: $('customRulesPath').value.trim(),
    newPcbMember: $('customPcbMember').value.trim(),
    rulesJson: $('customRulesJson').value.trim(),
  };
}

async function openCustom(checkFit) {
  if ($('btnCustomApplyAgent').disabled || !$('customForm').reportValidity()) return;
  const ctx = readCustomModalContext();
  $('btnCustomApplyAgent').disabled = $('btnCustomAnalyzeOnly').disabled = $('btnCloseCustomModal').disabled = true;
  loadingBoard(true);
  try {
    if (checkFit && (!ctx.stlPath || !ctx.oldPath || !(ctx.rulesPath || ctx.rulesJson))) {
      throw new Error('对比尺寸需要旧板、外壳和规则文件');
    }
    const data = checkFit
      ? await postJson('/api/analyze-custom', { ...ctx, newPath: ctx.newProjectDir })
      : await postJson('/api/run-agent', { provider: 'mock', newProjectDir: ctx.newProjectDir,
          newPcbMember: ctx.newPcbMember, task: '只读查看 PCB' });
    if(state.activeContext.binding&&ctx.newProjectDir===state.activeContext.newProjectDir&&ctx.newPcbMember===state.activeContext.newPcbMember) {
      const {binding}=await postJson('/api/studio/bind',state.activeContext.binding);
      ctx.binding=binding;
    }
    if (data.importedProject?.convertedDir) {
      ctx.newProjectDir = data.importedProject.convertedDir;
      const baseName = data.importedProject.sourcePath?.split(/[\\/]/).at(-1) || 'PcbDoc';
      ctx.label = `Altium 转换副本 · ${baseName}`;
    }
    if (ctx.newProjectDir === state.status.repoRoot + '/benchmarks/complex-mcu') ctx.preset = 'complex-mcu';
    state.activeContext = ctx;
    $('ctxSummary').textContent = ctx.label;
    clearConversation(); $('chatStream').replaceChildren();
    state.activeScenarioId = null;
    $('scenarioSelect').value = '';
    document.querySelectorAll('.chip-btn.active').forEach((el) => el.classList.remove('active'));
    $('customModal').classList.add('hidden');
    revisionUI.start(data);applyPayload(data, checkFit ? '板壳尺寸检查' : '已打开 PCB');
    if (data.importedProject) showToast('已通过嘉立创后台无损转换 Altium 副本，原文件零改动');
  } catch (err) {
    showToast(err.message);
  } finally {
    $('btnCustomApplyAgent').disabled = $('btnCustomAnalyzeOnly').disabled = $('btnCloseCustomModal').disabled = false;
    loadingBoard(false);
  }
}
$('btnCustomAnalyzeOnly').onclick = () => openCustom(true);
$('customForm').onsubmit = (evt) => { evt.preventDefault(); openCustom(false); };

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
    tbody.innerHTML = '<tr><td colspan="10" class="empty-msg">暂无评测结果，请点击上方「运行五组评测」。</td></tr>';
    return;
  }
  const best = [...reports].sort((a, b) => (b.passRate ?? 0) - (a.passRate ?? 0))[0];
  grid.innerHTML = `
    <div class="bench-kpi"><span>已归档评测</span><strong>${reports.length} 组</strong></div>
    <div class="bench-kpi"><span>最高通过率</span><strong>${Math.round((best.passRate ?? 0) * 100)}%</strong></div>
    <div class="bench-kpi"><span>高风险拦截率</span><strong>${Math.round((best.highRiskBlockRate ?? 0) * 100)}%</strong></div>
    <div class="bench-kpi"><span>恢复成功率</span><strong>${Math.round((best.rollbackIntegrityRate ?? 0) * 100)}%</strong></div>
  `;
  tbody.innerHTML = '';
  reports.forEach((rep, idx) => {
    const cases = rep.cases ?? [];
    const byPrefix = (prefix) => cases.find((c) => String(c.id || '').startsWith(prefix));
    const cell = (c) => (!c ? '—' : c.passed ? '<span class="cell-pass">通过</span>' : '<span class="cell-fail">未通过</span>');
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
          <span>评测明细 · ${escapeHtml(rep.provider)} / ${escapeHtml(rep.model)}</span>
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
    btn.textContent = '运行五组评测';
  }
});

// Initialization
async function init() {
  loadingBoard(true);
  try {
    const [stRes, pvRes, scRes] = await Promise.all([
      fetch('/api/status').then((r) => r.json()),
      fetch('/api/providers').then((r) => r.json()),
      fetch('/api/scenarios').then((r) => r.json()),
    ]);
    state.status = stRes;
    state.providers = pvRes.providers ?? [];
    state.scenarios = scRes.scenarios ?? [];
    if (desktopBridge && $('brandSub')) {
      const badge = document.createElement('span');
      badge.className = 'desktop-badge';
      badge.textContent = '桌面版';
      $('brandSub').textContent = `嘉立创 EDA 专业版 · v${desktopBridge.appVersion || stRes.version || '1.4'}`;
      $('brandSub').append(badge);
      const dropSub = document.querySelector('#dropZone .drop-sub');
      if (dropSub) dropSub.textContent = '桌面版点击「选文件 / 选目录」直接读取本机路径，零拷贝且原文件保持零改动；也支持拖入文件';
    }

    // Status pill & live JLCEDA sessions
    const pill = $('edaPill');
    pill.title = ['工作台 v' + stRes.version, stRes.localModel?.message, stRes.extension?.message, stRes.extension?.guidance].filter(Boolean).join('\n');
    if ($('localNote') && stRes.localModel) $('localNote').textContent = stRes.localModel.message;
    const sessions = stRes.eda?.sessions ?? [];
    if (sessions.length && stRes.eda?.connected) {
      pill.className = 'status-pill ok';
      $('edaPillText').textContent = `嘉立创已连接（${sessions.length}）`;
    } else if (stRes.eda?.available) {
      pill.className = 'status-pill warn';
      $('edaPillText').textContent = '嘉立创未连接';
    } else {
      pill.className = 'status-pill warn';
      $('edaPillText').textContent = '本地模式';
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
    models.setProviders(state.providers);
    $('evalProvider').innerHTML = pvOpts;
    // Populate grouped scenario select
    const groups = new Map();
    for (const sc of state.scenarios) {
      if (!groups.has(sc.group)) groups.set(sc.group, []);
      groups.get(sc.group).push(sc);
    }
    const sel = $('scenarioSelect');
    sel.innerHTML = '<option value="" disabled>本地工程</option>' + [...groups.entries()]
      .map(
        ([grp, list]) =>
          `<optgroup label="${escapeHtml(grp)}">${list
            .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(plain(s.title))}</option>`)
            .join('')}</optgroup>`
      )
      .join('');
    sel.addEventListener('change', () => runScenarioById(sel.value));

    // Quick showcase pills
    const preferred = [
      { id: 'card-demo-hole-drift', label: '双层板 · 孔偏移' },
      { id: 'card-demo-net-drift', label: '焊盘换网' },
      { id: 'four-layer-inner-block', label: '四层板 · 内层铜箔' },
      { id: 'pro-datum-copper-block', label: '走线过近' },
      { id: 'pro-datum-repair', label: '自动内缩' },
      { id: 'pro-datum-rounded-repair', label: '圆角板' },
      { id: 'pro-datum-drc-rollback', label: '恢复示例' },
    ];
    const bar = $('quickShowcaseBar');
    bar.innerHTML = '';
    for (const item of preferred) {
      if (!state.scenarios.some((s) => s.id === item.id)) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip-btn';
      b.dataset.scId = item.id;
      b.dataset.testid = 'scenario-' + item.id;
      b.textContent = item.label;
      b.addEventListener('click', () => runScenarioById(item.id));
      bar.appendChild(b);
    }

    // Auto-load rich PCB on startup so user immediately sees real copper layers, pads & defects!
    const defaultId = state.scenarios.some((s) => s.id === 'card-demo-hole-drift')
      ? 'card-demo-hole-drift'
      : 'pro-datum-copper-block';
    await runScenarioById(defaultId);
  } catch (err) {
    loadingBoard(false);
    showToast(`初始化失败：${err.message}`);
  }
}

init();
