const phases = new Set(['plan', 'act', 'observe', 'reflect', 'gate', 'rollback', 'final']);
const copy = (value) => structuredClone(value);
const tail = (entries, count) => entries.slice(-count);
const truncate = (value, length) => String(value).slice(0, length);

export function createConstraintLedger(initial = {}) {
  const state = {
    task: initial.task ?? '',
    inputs: {
      oldPath: null, newProjectDir: null, stlPath: null, rulesPath: null,
      baselineSha256: null, candidateSha256: null, ...copy(initial.inputs ?? {}),
    },
    constraints: {
      pcbOrigin: null, sliceZMm: null, minClearanceMm: null,
      lockedPadNets: null, padNetPins: null, drcBaselineTotal: null, ...copy(initial.constraints ?? {}),
    },
    plan: [],
    trace: [],
    repairOutcome: copy(initial.repairOutcome ?? null),
    ecoItems: [],
    markers: copy(initial.markers ?? []),
  };

  function setPlan(steps) {
    state.plan = steps.map((step, index) => typeof step === 'string'
      ? { id: String(index + 1), title: step, status: 'pending' }
      : { id: String(index + 1), status: 'pending', ...copy(step) });
  }

  function recordTrace({ step = 0, phase, tool = null, summary = '', status = null, data = null,
    timestamp = new Date().toISOString() }) {
    if (!phases.has(phase)) throw new Error('Unknown trace phase ' + phase);
    state.trace.push({ step, phase, tool, summary, status, data: copy(data), timestamp });
  }

  function updateFromAnalysis(analysis) {
    const result = analysis?.result ?? analysis;
    if (!result) return;
    const { rules } = result;
    state.inputs.baselineSha256 ??= result.baseline?.source_sha256 ?? null;
    state.inputs.candidateSha256 ??= result.candidate?.source_sha256 ?? null;
    state.constraints.pcbOrigin ??= rules?.placement?.pcb_origin ?? null;
    if (state.constraints.sliceZMm === null && (result.stl_section_z_mm || rules)) {
      state.constraints.sliceZMm = copy(result.stl_section_z_mm ?? [...new Set([
        ...(rules.cavity?.slice_z_mm ?? []),
        ...(rules.holes ?? []).filter((hole) => hole.reference === 'case').map((hole) => hole.slice_z_mm),
      ])].sort((left, right) => left - right));
    }
    state.constraints.minClearanceMm ??= rules?.cavity?.min_clearance_mm ?? null;
    state.constraints.lockedPadNets ??= rules?.lock_professional_pad_nets ?? null;
    state.constraints.padNetPins ??= copy(rules?.pad_net_pins ?? null);
  }

  function updateFromRepair(result) {
    const { status, gates = {}, beforeSha256 = null, restoredSha256 = null,
      afterSha256 = restoredSha256, rolledBack = false, committed = false } = result;
    state.repairOutcome = copy({ status, gates, beforeSha256, afterSha256, restoredSha256, rolledBack, committed });
    state.constraints.drcBaselineTotal ??= gates.drc?.beforeTotal ?? result.drcBaselineTotal ?? null;
  }

  function addEcoItems(items, { replace = false } = {}) {
    const entries = replace ? [] : state.ecoItems;
    const known = new Set(entries.map((item) => JSON.stringify(item)));
    for (const item of items) {
      const normalized = {
        severity: item.severity ?? 'high', category: item.category ?? 'manual_review',
        primitiveId: item.primitiveId ?? null, layerId: item.layerId ?? null, netName: item.netName ?? null,
        locationMm: item.locationMm ?? null, message: item.message ?? '', action: item.action ?? '',
      };
      const key = JSON.stringify(normalized);
      if (known.has(key)) continue;
      known.add(key);
      entries.push(copy(normalized));
    }
    state.ecoItems = entries;
  }

  function toPromptContext() {
    const outcome = state.repairOutcome;
    return JSON.stringify({
      task: truncate(state.task, 500),
        inputs: { candidateSha256: state.inputs.candidateSha256, baselineSha256: state.inputs.baselineSha256 },
      constraints: state.constraints,
      plan: state.plan.map(({ id, title, status }) => ({ id, title: truncate(title, 120), status })),
      traceCount: state.trace.length,
      recentTrace: tail(state.trace, 5).map(({ step, phase, tool, summary, status }) =>
        ({ step, phase, tool, summary: truncate(summary, 200), status })),
      repairOutcome: outcome && {
        ...outcome,
        gates: Object.fromEntries(Object.entries(outcome.gates ?? {}).map(([name, gate]) =>
          [name, { passed: gate.passed, skipped: gate.skipped, beforeTotal: gate.beforeTotal, afterTotal: gate.afterTotal }])),
      },
      ecoCount: state.ecoItems.length,
      recentEco: tail(state.ecoItems, 4).map(({ severity, category, primitiveId, netName, message }) =>
        ({ severity, category, primitiveId, netName, message: truncate(message, 200) })),
      markerCount: state.markers.length,
    });
  }

  setPlan(initial.plan ?? []);
  for (const entry of initial.trace ?? []) recordTrace(entry);
  addEcoItems(initial.ecoItems ?? []);

  return {
    setPlan, recordTrace, updateFromAnalysis, updateFromRepair, addEcoItems, toPromptContext,
    setMarkers(markers) { state.markers = copy(markers); },
    toJSON() { return copy(state); },
  };
}
