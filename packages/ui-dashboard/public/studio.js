import {
  bend,
  bounds,
  center,
  edgeEstimate,
  history,
  rectangle,
  round,
  routeWarnings,
  snap,
  toPcb,
  toScene,
  transformScene,
  trackLegs,
} from './studio-geometry.js';

const $ = (id) => document.getElementById(id);
const toolNames = {
  box: '拖框选择',
  move: '拖动器件位号、焊盘或安装孔',
  rect: '单击两个对角点',
  round: '单击两个对角点',
  polygon: '逐点画板框，双击闭合',
  track: '走线草图 · 双击结束，V 加过孔',
  via: '点击放置过孔草图',
  fill: '逐点画铜区，双击闭合',
  keepout: '逐点画禁布区，双击闭合',
};
const kinds = { components: 'component', pads: 'pad', vias: 'via', tracks: 'track', regions: 'region' };
const color = (id) => ({ 1: '#ff5757', 2: '#398bff', 15: '#c699ff', 16: '#34ccb1' })[id] ?? '#ebbd66';
const hole = (o) => o && !o.netName && !o.componentId && o.holeMm > 0 && o.plated === false;
const pass = (n, min) => (n == null ? '未计算' : (n >= min ? '✓ ' : '× ') + n + ' mm');
export function createStudio({
  state,
  svg,
  draw,
  active,
  scene,
  focus,
  props,
  mode,
  point,
  toast,
  commit,
  syncState,
  download,
}) {
  const hist = history(),
    selected = new Set(),
    hiddenLayers = new Set();
  let layer = 1,
    solo = false,
    unit = 'mm',
    angle = 45,
    tool = '',
    pending = [],
    net = '',
    drag = null,
    lastTap,
    overlay = false;
  let edge = null,
    redoEdge = null,
    gesture = null,
    assembly,
    view = 'flat',
    sceneKey,
    stageKey,
    base,
    anchors = [],
    items = [],
    token = 0;
  const getPlot = () => {
    const plot = active()?.plot;
    const cavity = plot?.sections?.find((s) => s.z === state.activeZ) ?? plot?.cavity;
    return plot && { ...plot, cavity };
  };
  const visible = (id) => id === 12 || !id || (!hiddenLayers.has(id) && (!solo || id === layer));
  const current = () => transformScene(scene(), hist.commands);
  function reset() {
    token++;
    hist.clear();
    selected.clear();
    hiddenLayers.clear();
    state.selectedPrim = null;
    edge = redoEdge = gesture = null;
    lastTap = drag = null;
    net = tool = '';
    pending = [];
    solo = overlay = false;
    mode('select');
    svg.classList.remove('editing');
    $('editTools').hidden = true;
    $('overlap').disabled = !state.payload?.afterPcbScene || !!state.payload?.repair?.rolledBack;
    $('overlap').classList.remove('selected');
    $('sketchTool').value = '';
    $('objectSearch').value = '';
    $('solo').classList.remove('selected');
    base = scene();
    sceneKey = state.payload;
    stageKey = state.stage;
    const layers = new Set([1, 2]);
    items = [];
    for (const [k, kind] of Object.entries(kinds))
      for (const o of base?.[k] ?? []) {
        if (o.layerId >= 15 && o.layerId <= 46) layers.add(o.layerId);
        items.push({ ...o, kind });
      }
    $('layer').replaceChildren(
      ...[...layers]
        .sort((a, b) => a - b)
        .map((id) => new Option(id === 1 ? '顶层  T' : id === 2 ? '底层  B' : '内层 ' + (id - 14), id))
    );
    const suggestion = state.payload?.sketch;
    if (suggestion) {
      const place = (p) => toScene(p, active()?.result);
      for(const suggestion of state.payload.sketch.routes??[state.payload.sketch])hist.add(
        suggestion.type === 'move'
          ? { ...suggestion, target: place(suggestion.target) }
          : { ...suggestion, points: suggestion.points.map(place) }
      );
    }
    layer = 1;
    $('layer').value = '1';
    $('drift').hidden = !drift();
    $('trial').disabled = !base || !getPlot()?.candidate?.length;
    $('dualTab').disabled =
      $('cutTab').disabled =
      $('assemblyTab').disabled =
        !getPlot()?.candidate?.length && !base?.outlines?.length;
    renderTree();
    selection();
    if (view !== 'flat') switchView($('assemblyTab').disabled ? 'flat' : view);
  }
  function drift() {
    return getPlot()?.targets?.find(
      (t) =>
        t.status === 'fail' &&
        t.target_xy_mm &&
        base?.pads.some((p) => p.id === t.nearest_candidate_id && hole(p))
    );
  }
  function renderTree() {
    const q = $('objectSearch').value.trim().toLowerCase(),
      list = $('objects');
    list.replaceChildren();
    const row = (title, click, marked = false) => {
      const btn = document.createElement('button');
      btn.textContent = title;
      btn.onclick = click;
      btn.classList.toggle('selected', marked);
      list.append(btn);
    };
    function title(text) {
      const el = document.createElement('strong');
      el.textContent = text;
      list.append(el);
    }
    const nets = new Map();
    for (const o of items) if (o.netName) nets.set(o.netName, (nets.get(o.netName) || 0) + 1);
    title('网络　' + nets.size);
    for (const [n, count] of nets)
      if (n.toLowerCase().includes(q))
        row(
          '◇　' + n + '  ·  ' + count,
          () => {
            net = net === n ? '' : n;
            select(net ? items.filter((p) => p.netName === n) : [], false, true);
            renderTree();
          },
          net === n
        );
    title(q ? '图元' : '器件与安装孔');
    for (const o of items
      .filter((o) =>
        q
          ? [o.id, o.designator, o.pinName, o.netName].some((v) => v?.toLowerCase().includes(q))
          : o.kind === 'component' || hole(o)
      )
      .slice(0, 160)) {
      row((hole(o) ? '◎　' : '▣　') + (o.pinName || o.designator || o.id), () => {
        select([o]);
        focus(center(o));
      });
    }
  }
  function selection() {
    const el = $('selectionBar');
    el.hidden = !selected.size;
    const label = net || state.selectedPrim?.designator || state.selectedPrim?.pinName || [...selected][0] || '';
    el.textContent = '选中 ' + selected.size + ' 项 · ' + label;
    const clear = document.createElement('button');
    clear.textContent = '×';
    clear.onclick = () => select([]);
    el.append(clear);
  }
  function select(objs, add = false, keepNet = false) {
    if (!add) selected.clear();
    if (!keepNet) net = '';
    for (const o of objs) {
      if (add && selected.has(o.id)) selected.delete(o.id);
      else selected.add(o.id);
    }
    state.selectedPrim = items.find((o) => o.id === [...selected][0]) ?? null;
    selection();
    props();
    draw();
  }
  function showTree(show) {
    $('tree').hidden = !show;
    $('chatStream').hidden = show;
    $('treeTab').classList.toggle('selected', show);
    $('chatTab').classList.toggle('selected', !show);
    if (show) renderTree();
  }
  $('objectSearch').oninput = renderTree;
  $('treeTab').onclick = () => showTree(true);
  $('chatTab').onclick = () => showTree(false);
  $('hotkeys').onclick = () => $('keyHelp').showModal();
  for (const side of ['Left', 'Right', 'Bottom'])
    $('toggle' + side).onclick = () => document.body.classList.toggle('hide' + side);
  $('overlap').onclick = () => {
    overlay = !overlay;
    $('overlap').classList.toggle('selected', overlay);
    draw();
  };
  function activate(id) {
    if (![...$('layer').options].some((o) => +o.value === id)) return;
    if (id !== layer && tool === 'track' && pending.length) addVia(pending.at(-1));
    layer = id;
    hiddenLayers.delete(id);
    $('layer').value = String(id);
    $(id === 1 ? 'layerTop' : id === 2 ? 'layerBottom' : 'layerInner').checked = true;
    draw();
  }
  $('layer').onchange = () => activate(+$('layer').value);
  $('solo').onclick = () => {
    solo = !solo;
    $('solo').classList.toggle('selected', solo);
    activate(layer);
  };
  $('btnResetLayers').addEventListener('click', () => {
    solo = false;
    hiddenLayers.clear();
    $('solo').classList.remove('selected');
    draw();
  });
  function setTool(name) {
    tool = name;
    pending = [];
    drag = null;
    lastTap = null;
    $('sketchTool').value = name;
    mode('select');
    svg.classList.toggle('editing', !!name);
    draw();
  }
  $('sketchTool').onchange = (e) => setTool(e.target.value);
  $('toolSelect').addEventListener('click', () => setTool(''));
  $('toolRuler').addEventListener('click', () => {
    setTool('');
    mode('ruler');
  });
  $('unit').onclick = () => {
    unit = unit === 'mm' ? 'mil' : 'mm';
    $('unit').textContent = unit;
    draw();
  };
  $('bend').onclick = () => {
    angle = angle === 45 ? 90 : 45;
    $('bend').textContent = angle + '°';
  };
  const length = (n) => (unit === 'mm' ? round(n) + ' mm' : +(n / 0.0254).toFixed(2) + ' mil');
  function undo(redo = false) {
    if (redo && redoEdge) {
      edge = redoEdge;
      redoEdge = null;
    } else if (edge && !redo) {
      redoEdge = edge;
      edge = null;
      gesture = null;
    } else if (!redo && pending.length) pending.pop();
    else if (redo) hist.redo();
    else hist.undo();
    refreshDraft();
  }
  function refreshDraft() {
    draw();
    if (view !== 'flat') switchView(view);
  }
  $('undo').onclick = () => undo();
  $('redo').onclick = () => undo(true);
  $('saveDraft').onclick = () =>
    download(
      'pcb-sketch.json',
      JSON.stringify(
        {
          schema: 'pcb-fit-sketch/v1',
          sourceSha256: sourceHash(),
          frame: 'case_mm',
          placement: active()?.result?.rules?.placement,
          commands: hist.commands,
        },
        null,
        2
      ),
      'application/json'
    );
  const sourceHash = () => state.activeContext?.expectedSha256 ??
    state.payload?.beforeAnalysis?.result?.candidate?.source_sha256 ??
    state.payload?.ledger?.inputs?.candidateSha256;
  function add(command) {
    hist.add(command);
    edge = redoEdge = null;
    gesture = null;
    pending = [];
    refreshDraft();
  }
  function addVia(p) {
    const route = pending.slice();
    if (route.length > 1) add({ type: 'track', points: route, layer, net });
    add({ type: 'via', target: p, net });
    pending = [p];
  }
  function plotLine(pts, stroke, width, dashed = false, fill = 'none') {
    return (
      '<polyline points="' +
      pts.map((p) => p[0] + ',' + -p[1]).join(' ') +
      '" fill="' +
      fill +
      '" stroke="' +
      stroke +
      '" stroke-width="' +
      width +
      '" stroke-linejoin="round" stroke-linecap="round" ' +
      (dashed ? 'stroke-dasharray="' + 4 * width + ' ' + 3 * width + '"' : '') +
      '/>'
    );
  }
  const dot = (p, r, c, w) =>
    '<circle cx="' +
    p[0] +
    '" cy="' +
    -p[1] +
    '" r="' +
    r +
    '" stroke="' +
    c +
    '" fill="none" stroke-width="' +
    w +
    '"/>';
  function drawTrial(px) {
    const cmd = hist.commands.at(-1);
    const label = $('editLabel'),
      result = active()?.result;
    let out = '';
    gesture = null;
    $('edgeTools').hidden = !edge;
    if (edge) {
      const inset = +$('inset').value;
      const est = edgeEstimate(base, getPlot(), edge, inset);
      const min = result?.rules?.cavity?.min_clearance_mm ?? 0;
      const minTrim = est.wall ? round(inset - est.wallGap + min) : null;
      const ok = (est.gap == null || est.gap >= 0.3) && (est.wallGap == null || est.wallGap >= min);
      if (est.wall) out += plotLine(est.wall, '#5dc7ff', 2 * px, true);
      out += plotLine(est.line, ok ? '#37e9a6' : '#ffab53', 3 * px);
      label.textContent =
        '估算 · ' +
        (est.obstacle?.netName || '') +
        ' 铜距 ' +
        pass(est.gap, 0.3) +
        '　壳距 ' +
        pass(est.wallGap, min);
      $('cuLimit').disabled = est.maxTrim == null || est.maxTrim < 0;
      $('shellLimit').disabled = minTrim == null || minTrim < 0;
      $('cuLimit').onclick = () => setInset(est.maxTrim);
      $('shellLimit').onclick = () => setInset(minTrim);
      if (inset > 0 && inset < est.length) {
        // Determine which raw board axis maps to the displayed normal.
        const p = toPcb([0, 0], result),
          q = toPcb({ left: [-1, 0], right: [1, 0], top: [0, 1], bottom: [0, -1] }[edge], result);
        const v = q.map((n, i) => round(n - p[i]));
        if (v.includes(0))
          gesture = { edge: v[0] ? (v[0] > 0 ? 'right' : 'left') : v[1] > 0 ? 'top' : 'bottom', amountMm: inset };
        else label.textContent += ' · 斜向基准仅预览';
      }
    } else if (cmd?.type === 'move' && hole(items.find((o) => o.id === cmd.id))) {
      gesture = { holeId: cmd.id, targetXyMm: toPcb(cmd.target, result) };
      label.textContent = '安装孔 ' + cmd.id + ' → PCB (' + gesture.targetXyMm.join(', ') + ') mm';
    }
    const edits = hist.commands;
    $('editTools').hidden = !edge && !gesture;
    const original = state.activeContext?.expectedSha256 ? state.stage==='after'||!state.payload?.afterAnalysis : state.stage === 'before' || !state.payload?.afterAnalysis;
    const oneAction = edge ? !edits.length : edits.every((c) => c.type === 'move' && c.id === cmd?.id);
    $('applyEdit').disabled =
      !original ||
      !oneAction ||
      !gesture ||
      !result?.case_sha256 ||
      !sourceHash() ||
      $('agentTask').hasAttribute('aria-busy');
    if (!$('editTools').hidden) {
      if (!original) label.textContent += ' · 请切至修补前';
      else if (!oneAction) label.textContent += ' · 请撤销其他草图后单独提交';
      else if (!result?.case_sha256) label.textContent += ' · 需先对比外壳';
    }
    return out;
  }
  function setInset(n) {
    if (!Number.isFinite(n) || !edge) return;
    const est = edgeEstimate(base, getPlot(), edge, 0);
    $('inset').max = Math.max(0.0001, Math.min(est.length - 0.0001, Math.max(1, n)));
    $('inset').value = n;
    $('insetValue').value = $('inset').value;
    refreshDraft();
  }
  $('inset').oninput = () => setInset(+$('inset').value);
  $('insetValue').onchange = () => setInset(+$('insetValue').value);
  $('edge').onchange = () => {
    edge = $('edge').value;
    setInset(+$('inset').value);
  };
  $('trial').onclick = () => {
    setTool('');
    redoEdge = null;
    edge = edge ? null : $('edge').value;
    if (edge) setInset(+$('inset').value);
    else refreshDraft();
  };
  $('drift').onclick = () => {
    const t = drift();
    if (!t) return;
    setTool('');
    add({ type: 'move', id: t.nearest_candidate_id, target: t.target_xy_mm });
    focus(t.target_xy_mm);
  };
  $('discardEdit').onclick = () => undo();
  $('applyEdit').onclick = async () => {
    if (!gesture || $('applyEdit').disabled) return;
    $('applyEdit').disabled = true;
    showTree(false);
    try {
      await commit(gesture, sourceHash(), active().result.case_sha256);
    } catch (e) {
      toast(e.message);
    } finally {
      draw();
    }
  };
  $('issueJump').onclick = () => {
    const conflict = base?.conflicts?.[0];
    const pt =
      drift()?.candidate_xy_mm ??
      conflict?.xy ??
      state.payload?.focusTarget?.xy ??
      items.find((o) => o.isConflict)?.xy;
    if (pt) {
      if (conflict?.layerId) activate(conflict.layerId);
      focus(pt);
    } else toast('当前没有可定位的图元，请查看待处理问题');
  };
  function render() {
    if (sceneKey !== state.payload || stageKey !== state.stage) reset();
    const px = 1 / (svg.getScreenCTM()?.a || 1),
      commands = hist.commands;
    anchors = [];
    for (const [key, o] of state.primIndex) {
      if (o.xy) anchors.push(o.xy);
      else if (o.points?.length) anchors.push(o.points[0], o.points.at(-1));
    }
    for (const c of commands) anchors.push(...(c.points ?? [c.target]));
    for (const el of svg.querySelectorAll('[data-prim-key]')) {
      const o = state.primIndex.get(el.dataset.primKey);
      if (!o) continue;
      if (selected.has(o.id) || selected.has(o.componentId)) {
        el.style.stroke = '#72ffeb';
        el.style.filter = 'drop-shadow(0 0 3px #25dadd)';
      } else if (net) el.style.opacity = '.22';
    }
    let html = '';
    if (overlay) {
      const old = state.stage === 'before' ? state.payload.afterPcbScene : state.payload.beforePcbScene;
      for (const o of old?.outlines ?? []) html += plotLine(o.points, '#82f9ff', 2 * px, true);
      for (const p of old?.pads ?? []) if (hole(p)) html += dot(p.xy, p.holeMm / 2, '#82f9ff', 2 * px);
    }
    const shown = current();
    for (const c of commands) {
      if (c.type === 'move') {
        const old = items.find((o) => o.id === c.id);
        if (old)
          html +=
            dot(old.xy, old.holeMm / 2 || 8 * px, '#ffbb65', 1.6 * px) +
            plotLine([old.xy, c.target], '#fbbf55', 2 * px, true) +
            dot(c.target, 10 * px, '#54efb0', 2 * px);
      } else if (c.type === 'via') html += dot(c.target, 0.225, '#fad971', 0.15);
      else if (c.type === 'track') {
        for (const leg of trackLegs(c)) {
          if (visible(leg.layerId)) html += plotLine(leg.points, color(leg.layerId), leg.widthMm);
          if (leg.via) html += dot(leg.via, 0.25, '#fad971', 0.2);
        }
      } else {
        const fill = c.type === 'fill' ? color(c.layer) + '66' : c.type === 'keepout' ? '#ff395244' : 'none';
        html += plotLine(
          c.points.concat([c.points[0]]),
          c.type === 'keepout' ? '#fe7692' : '#61efae',
          2 * px,
          true,
          fill
        );
      }
    }
    if (pending.length)
      html += plotLine(pending, '#9cffab', 2 * px) + pending.map((p) => dot(p, 3 * px, '#9cffab', px)).join('');
    html += drawTrial(px);
    svg.insertAdjacentHTML(
      'beforeend',
      '<g id="sketch" pointer-events="none">' + html + '</g><g id="guide" pointer-events="none"></g>'
    );
    $('undo').disabled = !edge && !commands.length && !pending.length;
    $('redo').disabled = !!edge || (!redoEdge && !hist.canRedo);
    $('saveDraft').disabled = !commands.length;
    $('drawHint').textContent =
      (toolNames[tool] || '右键平移 · 滚轮缩放') +
      (commands.length ? '　草图 ' + commands.length + ' 项 · 未写入' : '');
    const last = commands.at(-1);
    if (last?.type === 'track' && shown) {
      const issues = routeWarnings(
        last.points,
        shown,
        last.layer,
        last.net,
        0.2,
        commands.filter((c) => c.type === 'keepout').map((c) => ({ rings: [c.points] }))
      );
      if (issues.length) $('drawHint').textContent += ' · 可能过近 ' + issues.slice(0, 3).join('、');
    }
    document.querySelectorAll('#innerLegend span').forEach((el) => {
      const id = +el.dataset.layer;
      el.classList.toggle('off', !visible(id));
      el.onclick = () => {
        solo = false;
        $('solo').classList.remove('selected');
        hiddenLayers.has(id) ? hiddenLayers.delete(id) : hiddenLayers.add(id);
        draw();
      };
    });
  }
  const coords = (e) => {
    const p = point(e);
    return [p.x, -p.y];
  };
  const snapped = (pt, grid = true) =>
    snap(pt, anchors, 8 / (svg.getScreenCTM()?.a || 1), grid ? +$('grid').value : 0);
  const segment = (p) => (tool === 'track' && pending.length ? bend(pending.at(-1), p, angle) : [p]);
  function shape(p) {
    if (pending.length && ['rect', 'round'].includes(tool))
      return rectangle(pending[0], p, tool === 'round' ? 1 : 0);
    return pending.concat(segment(p));
  }
  function finish(p, twice) {
    if (tool === 'via') {
      add({ type: 'via', target: p, net });
      return;
    }
    if (twice && pending.length >= (tool === 'track' ? 2 : 3)) {
      add({ type: tool, points: pending, layer, net });
      return;
    }
    if (pending.length && Math.hypot(...p.map((v, i) => v - pending.at(-1)[i])) < 1e-7) return;
    if (pending.length && ['rect', 'round'].includes(tool)) {
      if (pending[0].some((v, i) => v === p[i])) return toast('请选择不同的对角点');
      add({ type: tool, points: shape(p), layer });
      return;
    }
    pending.push(...segment(p));
    draw();
  }
  svg.oncontextmenu = (e) => e.preventDefault();
  function down(e) {
    if (e.button !== 0 || (!tool && state.toolMode === 'ruler')) return false;
    const key = e.target.closest('[data-prim-key]')?.dataset.primKey;
    let o = state.primIndex.get(key);
    if (tool === 'move' && o?.componentId) o = current().components.find((a) => a.id === o.componentId);
    if (o && tool === 'move' && o.designator && !o.kind) o = { ...o, kind: 'component' };
    if (tool === 'move' && !hole(o) && o?.kind !== 'component') {
      toast('请选择器件或无网非金属化安装孔');
      return true;
    }
    drag = { pt: coords(e), x: e.clientX, y: e.clientY, o };
    svg.setPointerCapture(e.pointerId);
    return true;
  }
  function move(e) {
    const pt = coords(e);
    $('cursorCoords').textContent = 'X ' + length(pt[0]) + '　Y ' + length(pt[1]);
    if (!drag && !pending.length) return;
    const width = 2 / (svg.getScreenCTM()?.a || 1);
    let html = '';
    if (drag && (!tool || tool === 'box')) {
      const box = rectangle(drag.pt, pt);
      html = plotLine([...box, box[0]], '#6ab8ff', width, false, '#52baff29');
    } else if (tool === 'move' && drag)
      html =
        plotLine([drag.o.xy, snapped(pt)], '#6cffad', width, true) +
        dot(snapped(pt), drag.o.holeMm / 2 || width * 7, '#6cffad', width);
    else if (pending.length) html = plotLine(shape(snapped(pt)), '#a6ffd8', width, true);
    if ($('guide')) $('guide').innerHTML = html;
  }
  function up(e) {
    if (!drag) return;
    const d = drag;
    drag = null;
    const pt = coords(e),
      moved = Math.hypot(d.x - e.clientX, d.y - e.clientY) > 4;
    const twice =
      lastTap && e.timeStamp - lastTap.t < 440 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 4;
    lastTap = twice ? null : { x: e.clientX, y: e.clientY, t: e.timeStamp };
    if (tool === 'move') {
      if (!moved) return select([d.o]);
      const target = snapped(pt);
      add({ type: 'move', id: d.o.id, target });
    } else if (!tool || tool === 'box') {
      if (moved) {
        const [x, y, u, v] = bounds([d.pt, pt]);
        select(
          [...state.primIndex.values()].filter((o) => {
            const [a, b] = center(o);
            return a >= x && a <= u && b >= y && b <= v;
          }),
          e.shiftKey
        );
      } else if (twice && !d.o) $('btnZoomFit').click();
      else if (twice && ['pad', 'via'].includes(d.o?.kind)) {
        setTool('track');
        net = d.o.netName || '';
        pending = [d.o.xy];
        draw();
      } else select(d.o ? [d.o] : [], e.shiftKey || e.ctrlKey);
    } else finish(snapped(pt), twice);
  }
  svg.addEventListener('pointercancel', () => {
    drag = null;
    state.dragging = false;
    draw();
  });
  document.addEventListener('keydown', (e) => {
    if (
      !document.querySelector('#view-workbench.active') ||
      document.querySelector('dialog[open],#customModal:not(.hidden)') ||
      /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) ||
      e.isComposing
    )
      return;
    const k = e.key.toLowerCase();
    if (e.ctrlKey || e.metaKey) {
      if (['z', 'y'].includes(k)) {
        e.preventDefault();
        undo(k === 'y' || e.shiftKey);
      } else if (k === 'f') {
        e.preventDefault();
        showTree(true);
        $('objectSearch')?.focus();
      } else if (k === '0') {
        e.preventDefault();
        if (view === 'flat' || view === 'dual') $('btnZoomFit').click();
        else $('home3d')?.click();
      }
      return;
    }
    if (e.altKey) {
      const viewTab = { '2': 'flatTab', '3': 'assemblyTab', '4': 'dualTab', '5': 'cutTab' }[k];
      if (viewTab) {
        e.preventDefault();
        const tab = $(viewTab);
        if (tab && !tab.disabled) tab.click();
        else toast('当前工程无可用 3D/剖面数据');
        return;
      }
      if (view !== 'flat' && view !== 'dual') return;
      if (k === 'w') { e.preventDefault(); setTool('track'); }
      else if (k === 'v') { e.preventDefault(); if (tool === 'track' && pending.length) addVia(pending.at(-1)); else setTool('via'); }
      else if (k === 'p') { e.preventDefault(); setTool('fill'); }
      else if (k === 'r') { e.preventDefault(); setTool('rect'); }
      else if (k === 'k') { e.preventDefault(); setTool('keepout'); }
      else if (k === 'm') { e.preventDefault(); $('toolRuler').click(); }
      return;
    }
    if (k === '?') return $('hotkeys').click();
    const pane = { '[': 'Left', ']': 'Right', '\\': 'Bottom' }[k];
    if (pane) return $('toggle' + pane).click();
    if (k === 'k' || e.key === 'Home') {
      e.preventDefault();
      if (view === 'flat' || view === 'dual') $('btnZoomFit').click();
      else $('home3d')?.click();
      return;
    }
    if (view !== 'flat' && view !== 'dual') return;
    if (k === 'escape') {
      setTool('');
      select([]);
      return;
    }
    if (k === 'q') $('unit').click();
    if (e.shiftKey && k === 's') $('solo').click();
    if (e.shiftKey && k === 'm') {
      if (!$('btnClearRuler')?.classList.contains('hidden')) $('btnClearRuler').click();
      return;
    }
    if (k === 'l') $('bend').click();
    if (e.code === 'Space' && tool === 'track' && !e.target.closest('button,a,select,input,textarea')) {
      e.preventDefault();
      $('bend').click();
      return;
    }
    if (k === 'm') $('toolRuler').click();
    if (k === '+' || k === '=') return $('btnZoomIn').click();
    if (k === '-') return $('btnZoomOut').click();
    if (k === 'g') {
      const gridSel = $('grid');
      if (gridSel) {
        gridSel.selectedIndex = (gridSel.selectedIndex + 1) % gridSel.options.length;
        gridSel.dispatchEvent(new Event('change'));
        toast('吸附网格：' + gridSel.options[gridSel.selectedIndex].text);
      }
      return;
    }
    if (k === 'h') {
      const bm = $('brightnessMode');
      if (bm) {
        bm.selectedIndex = (bm.selectedIndex + 1) % bm.options.length;
        bm.dispatchEvent(new Event('change'));
        toast('画布亮度：' + bm.options[bm.selectedIndex].text);
      }
      return;
    }
    if (k === 'd' && $('diffToggle') && !$('diffToggle').disabled) return $('diffToggle').click();
    if (k === 'w') {
      e.preventDefault();
      setTool('track');
    }
    if (k === 'v') {
      if (tool === 'track' && pending.length) addVia(pending.at(-1));
      else setTool('via');
    }
    const id = { t: 1, b: 2, 1: 15, 2: 16 }[k];
    if (id) activate(id);
  });
  let loading = false;
  async function switchView(name) {
    const generation = ++token;
    view = name;
    loading = name !== 'flat';
    $('assembly').dataset.ready = 'false';
    syncState();
    const flat = name === 'flat' || name === 'dual';
    $('boardPanes').classList.toggle('dual', name === 'dual');
    for (const id of ['flat', 'dual', 'assembly', 'cut']) $(id + 'Tab').classList.toggle('selected', id === name);
    document.querySelector('.cad-stage-wrap').hidden = flat === false;
    document.querySelector('.canvas-toolbar').hidden = !flat;
    $('sketchTools').hidden = !flat;
    $('assemblyTools').hidden = flat;
    $('assembly').hidden = name === 'flat';
    $('editTools').hidden = !flat || (!gesture && !edge);
    $('clip').disabled = name !== 'cut';
    $('drawingStatus').hidden = !flat;
    if (name === 'flat') {
      assembly?.dispose();
      assembly = null;
      draw();
      return;
    }
    const oldCanvas = $('assembly').querySelector('canvas');
    if (oldCanvas && name !== 'dual') oldCanvas.hidden = true;
    $('assemblyInfo').textContent = '正在读取网格…';
    try {
      const { createAssembly } = await import('./assembly.js');
      if (generation !== token) return;
      assembly ??= createAssembly($, syncState);
      await assembly.update({owner:state.payload,
        scene: current(),
        source: {newProjectDir:state.activeContext.newProjectDir,
          newPcbMember:state.activeContext.newPcbMember || state.payload?.ledger?.inputs?.newPcbMember,
          expectedSha256:active()?.result?.candidate?.source_sha256 || sourceHash()},
        plot: getPlot(),
        result: active()?.result,
        stlPath: state.activeContext.stlPath,
        cut: name === 'cut',
        commands: hist.commands,
        edge: edge && edgeEstimate(base, getPlot(), edge, +$('inset').value),
        valid: () => generation === token,
      });
      if (generation === token) $('assembly').querySelector('canvas').hidden = false;
    } catch (e) {
      if (generation === token) $('assemblyInfo').textContent = '装配视图不可用 · ' + e.message;
    } finally {
      if (generation === token) {
        loading = false;
        syncState();
      }
    }
  }
  for (const name of ['flat', 'dual', 'assembly', 'cut']) $(name + 'Tab').onclick = () => switchView(name);
  if ($('btnNative3d')) {
    $('btnNative3d').onclick = async () => {
      if (!assembly) return toast('请先切换到 3D 视图');
      const btn = $('btnNative3d');
      btn.disabled = true;
      try {
        await assembly.loadNative3d();
        toast('已叠加嘉立创真实 3D 模型');
      } catch (err) {
        toast(err.message);
        $('assemblyInfo').textContent = '原生 3D 不可用 · ' + err.message;
      } finally {
        btn.disabled = false;
      }
    };
  }
  if ($('btnSave3dPng')) {
    $('btnSave3dPng').onclick = async () => {
      if (!assembly) return toast('请先切换到 3D 视图');
      try {
        const pngDataUrl = assembly.capturePng();
        const filename = 'pcb-3d-' + Date.now() + '.png';
        if (window.jlcDesktop?.isDesktop) {
          await download(filename, pngDataUrl, 'image/png');
          return;
        }
        const a = document.createElement('a');
        a.href = pngDataUrl;
        a.download = filename;
        a.click();
        toast('已保存 3D 高清截图');
      } catch (err) {
        toast(err.message);
      }
    };
  }
  return {
    reset,
    render,
    visible,
    current,
    down,
    move,
    up,
    snapped,
    getPlot,
    showTree,
    view: () => view,
    loading: () => loading,
    hasDraft: () => !!hist.commands.length || !!edge,
    selectionCount: () => selected.size,
    ids: () => [...selected].slice(0, 64),
    setSelection: (ids) => select(items.filter((o) => ids.includes(o.id))),
    sync: () => {
      if (view !== 'flat') switchView(view);
    },
  };
}
