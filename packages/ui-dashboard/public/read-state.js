// Only canonical labels and scalar observations cross this boundary. Never copy a context or UI text.
const scenarios = {
  'exi-ccw-normal': 'EXI-CCW 常规外壳', 'exi-ccw-old': 'EXI-CCW 旧外壳', 'exi-ccw-hole-lock': 'EXI-CCW 孔位锁定',
  'card-demo-pass': '双层板', 'card-demo-hole-drift': '双层板 · 孔偏移', 'card-demo-net-drift': '焊盘换网',
  'four-layer-inner-block': '四层板 · 内层铜箔', 'complex-mcu': '四层 MCU 示例',
  'pro-datum-copper-block': '走线过近', 'pro-datum-repair': '自动内缩', 'pro-datum-rounded-repair': '圆角板',
  'pro-datum-hole-repair': '孔位修复', 'pro-datum-drc-rollback': '恢复示例',
  'pro-datum-origin-shift': '基准偏移', 'pro-datum-boss': '外壳凸台',
};
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const oneOf = (v, values) => values.includes(v) ? v : null;
const layerName = id => id === 1 ? 'TOP' : id === 2 ? 'BOTTOM' :
  Number.isInteger(id) && id >= 15 && id <= 46 ? 'INNER_' + (id - 14) : null;

export function readPageState({ ready, busy, view, scenarioId, data, scene, result, sha, stage,
  layerIds = [], activeLayer, brightnessMode, assemblyMode, solderMaskColor, selectionCount, edaConnected }) {
  const s = scene?.summary;
  const after = stage === 'after';
  const hash = (after ? data?.repair?.afterSha256 : data?.repair?.beforeSha256)
    ?? result?.candidate?.source_sha256 ?? data?.ledger?.inputs?.candidateSha256 ?? sha;
  const boardSha256 = typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash) ? hash : null;
  const id = typeof scenarioId === 'string' && Object.hasOwn(scenarios, scenarioId) ? scenarioId : null;
  return {
    version: '1.5.0', ready: !!ready, busy: !!busy,
    view: oneOf(view, ['workbench','benchmark','copilot','offline']), scenarioId: id,
    label: id ? scenarios[id] : boardSha256 ? '本地工程' : '', boardSha256,
    stage: after ? 'after' : 'before', activeLayer: layerName(activeLayer) ? activeLayer : null,
    brightnessMode: oneOf(brightnessMode, ['focus','normal','bright']),
    layers: layerIds.map(layerName).filter(Boolean),
    assemblyMode: oneOf(assemblyMode, ['flat','dual','assembly','cut']),
    solderMaskColor: oneOf(solderMaskColor, ['green','blue','red','black','white','purple','yellow']),
    stats: {
      tracks: count(s?.trackCount), pads: count(s?.padCount), vias: count(s?.viaCount),
      components: count(s?.componentCount), conflicts: count(scene?.conflicts?.length ?? s?.conflictCount),
      ecoCount: count(data?.ecoItems?.length),
    },
    selectionCount: count(selectionCount),
    verdict: data?.sourceUnchanged === false ? 'stale' : oneOf(data?.finalStatus ?? result?.status,
      ['pass','fail','unknown','blocked','blocked_with_eco','rolled_back','rolled_back_with_eco','repaired']),
    edaConnected: !!edaConnected,
  };
}

export function installReadState(shell, stages, observe) {
  let pending = 0;
  function read() {
    const state = observe();
    return readPageState({ ...state, busy: pending > 0 || state.busy });
  }
  function sync() {
    const s = read();
    Object.assign(shell.dataset, {
      ready: s.ready ? 'ready' : 'loading', busy: String(s.busy), view: s.view,
      scenario: s.scenarioId ?? '', boardSha: s.boardSha256 ?? '',
    });
    for (const stage of stages) Object.assign(stage.dataset, {
      stage: s.stage, brightness: s.brightnessMode ?? '', layer: s.activeLayer ?? '',
      primCount: stage.id === 'extSvg' ? stage.childElementCount : stages[0].dataset.primCount,
      conflictCount: s.stats.conflicts,
    });
  }
  async function track(action) {
    pending++;
    sync();
    try { return await action(); }
    finally { pending--; sync(); }
  }
  Object.defineProperty(window, 'jlcFitReadState', { value: read });
  sync();
  return { sync, track };
}
