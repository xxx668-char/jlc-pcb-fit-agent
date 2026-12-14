// A document owns its revision list. Undo switches the active input, never overwrites an older project.
export function versions({ state, post, apply, toast }) {
  const $ = (id) => document.getElementById(id);
  const tabs = [],
    bar = $('documentBar');
  let tab,
    switching = false;
  function draw() {
    bar.hidden = !tab;
    if (!tab) return;
    $('documents').replaceChildren(
      ...tabs.map((t, i) => {
        const b = document.createElement('button');
        b.textContent = t.title;
        b.title = t.entries[0].ctx.newProjectDir;
        b.classList.toggle('selected', t === tab);
        b.onclick = () => restore(t, t.index);
        return b;
      }),
    );
    $('revisions').replaceChildren(
      ...tab.entries.map((v, i) => new Option(i ? 'V' + i + ' · ' + v.label : '原始输入', i)),
    );
    $('revisions').value = String(tab.index);
    $('older').disabled = tab.index === 0;
    $('newer').disabled = tab.index >= tab.entries.length - 1;
  }
  function start(data) {
    const ctx = { ...state.activeContext };
    const name = ctx.newProjectDir.split(/[\\/]/).filter(Boolean).at(-1);
    tab = { title: name === 'project' ? '工程副本' : name, index: 0, entries: [{ data, ctx, id: null }] };
    tabs.push(tab);
    if (tabs.length > 8) tabs.shift();
    draw();
  }
  function record(data) {
    if (!data.repairId || !data.repair?.committed || !data.sourceUnchanged) return;
    if (!tab && state.activeContext?.newProjectDir) {
      start({ ...data, repair: null, afterAnalysis: null, afterPcbScene: null, pcbScene: data.beforePcbScene });
    }
    if (!tab) return;
    const repair = data.repair;
    const ctx = {
      ...state.activeContext,
      binding: undefined,
      scenarioId: undefined,
      newProjectDir: repair.copyDir,
      expectedSha256: repair.afterSha256,
      newPcbMember: repair.copyPcbPath.slice(repair.copyDir.length + 1).replaceAll('\\', '/'),
    };
    const label =
      {
        track: '布线',
        move: '移件',
        pair: '等长线对',
        fill: '实心铜区',
        'widen-npth-slots': '槽孔修复',
        'widen-net-tracks': '走线加粗',
        'resize-vias': '过孔放大',
        'dfm-batch': '批量修复',
      }[repair.patch?.kind] ?? (repair.patch?.holeId ? '移孔' : '板框');
    tab.entries.splice(tab.index + 1, Infinity, { ctx, data, id: data.repairId, label });
    tab.index++;
    state.activeContext = ctx;
    $('ctxSummary').textContent = tab.title + ' · V' + tab.index + ' · 新修改将基于此副本';
    draw();
  }
  async function restore(next, i, { keepChat = true } = {}) {
    if (switching || $('btnRunAgent').disabled) return draw();
    const v = next.entries[i];
    if (!v) return;
    switching = true;
    try {
      const ctx = { ...v.ctx };
      if (v.id) Object.assign(ctx, await post('/api/versions/checkout', { repairId: v.id }));
      else
        await post('/api/run-agent', {
          provider: 'mock',
          ...ctx,
          readOnly: true,
          task: '只读打开',
          expectedSha256:
            v.data.ledger?.inputs?.candidateSha256 ?? v.data.beforeAnalysis?.result?.candidate?.source_sha256,
        });
      tab = next;
      tab.index = i;
      state.activeContext = ctx;
      state.activeScenarioId = null;
      const versionLabel = i ? 'V' + i + ' · ' + v.label : '原始输入';
      $('ctxSummary').textContent = tab.title + ' · ' + versionLabel;
      $('scenarioSelect').value = '';
      if (!keepChat) $('chatStream').replaceChildren();
      apply(
        v.data,
        keepChat ? `↩ 已切回「${versionLabel}」` : '已切换版本',
        { restoring: true, keepChat },
      );
      toast(`已切回 ${versionLabel}，后续修改将基于此版本`);
    } catch (e) {
      toast(e.message);
    } finally {
      switching = false;
      draw();
    }
  }
  $('revisions').onchange = (e) => restore(tab, +e.target.value);
  $('older').onclick = () => restore(tab, tab.index - 1);
  $('newer').onclick = () => restore(tab, tab.index + 1);
  $('closeDoc').onclick = () => {
    if (tabs.length > 1) {
      const prev = tab;
      const next = tabs.find((t) => t !== tab);
      restore(next, next.index, { keepChat: false }).then(() => {
        if (tab === next) {
          tabs.splice(tabs.indexOf(prev), 1);
          draw();
        }
      });
    } else toast('请先打开其他工程');
  };
  return {
    start,
    record,
    canRollback(repairId) {
      if (!tab || !repairId) return false;
      const idx = tab.entries.findIndex((e) => e.id === repairId);
      return idx > 0;
    },
    rollbackBefore(repairId) {
      if (!tab || !repairId) return Promise.resolve();
      const idx = tab.entries.findIndex((e) => e.id === repairId);
      if (idx > 0) return restore(tab, idx - 1, { keepChat: true });
      return Promise.resolve();
    },
    hide() {
      tab = null;
      draw();
    },
  };
}
export function changes(data) {
  if (!data?.afterPcbScene || !data.repair?.committed) return '';
  const before = data.beforePcbScene,
    after = data.afterPcbScene;
  const svg = [];
  for (const kind of ['components', 'pads', 'vias', 'tracks', 'regions', 'outlines']) {
    const old = new Map((before?.[kind] ?? []).map((p) => [p.id, p]));
    const line = (p, color) =>
      svg.push(
        '<polyline points="' +
          p.map(([x, y]) => Number(x) + ',' + -y).join(' ') +
          '" fill="none" stroke="' +
          color +
          '" stroke-width="2.5" vector-effect="non-scaling-stroke"/>',
      );
    const mark = (o, color) =>
      o.rings
        ? o.rings.forEach((r) => line(r, color))
        : o.points
          ? line(o.points, color)
          : o.xy &&
            svg.push(
              '<circle cx="' +
                Number(o.xy[0]) +
                '" cy="' +
                -o.xy[1] +
                '" r="0.24" fill="none" stroke="' +
                color +
                '" stroke-width="2" vector-effect="non-scaling-stroke"/>',
            );
    for (const o of after[kind] ?? []) {
      const prev = old.get(o.id);
      old.delete(o.id);
      if (!prev) mark(o, '#37e69e');
      else if (o.xy && prev.xy && o.xy.some((n, j) => n !== prev.xy[j])) {
        line([prev.xy, o.xy], '#ffd351');
        mark(o, '#ffd351');
      } else if (o.points && JSON.stringify(o.points) !== JSON.stringify(prev.points)) {
        mark(prev, '#ff586c');
        mark(o, '#37e69e');
      }
    }
    for (const o of old.values()) mark(o, '#ff586c');
  }
  return '<g pointer-events="none" id="changeOverlay">' + svg.join('') + '</g>';
}
