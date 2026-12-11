import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze, distance, placePair, readBoard, scanPcbObstacles } from '../../core-geometry/src/index.js';
import { countDrcViolations, createEdaCliClient, executeGatedRepair } from '../../eda-bridge/src/index.js';
import { buildEco } from './eco.js';
import { inspectEvidence, prepareWorkDir, readInputSnapshot, writeEvidenceBundle } from './evidence.js';
import { createConstraintLedger } from './ledger.js';

const toolDefinitions = {
  analyze_enclosure_fit: {
    description: 'Analyze the fixed baseline, candidate PCB, STL slices, hole rules and locked pad nets. Start here before choosing a repair.',
  },
  scan_copper_obstacles: {
    description: 'Inventory the selected PCB member for copper, pads, vias, holes, components and unclassified copper primitives.',
  },
  gated_repair_outline: {
    description: 'Try only the permitted mechanical outline trim on a project copy. The tool determines cut coordinates, copper clearance and gates.',
  },
  gated_repair_hole: {
    description: 'Move a non-plated mounting hole on a project copy. Select holeId from holeRepairTargets. The tool obtains PCB coordinates from analysis.',
    properties: {
      holeId: { type: 'string', description: 'Hole ID from analyze_enclosure_fit.holeRepairTargets.' },
      targetXyMm: {
        type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2,
        description: 'Optional exact echo of the deterministic targetXyMm in original PCB mm. Prefer omitting it.',
      },
    },
    required: ['holeId'],
  },
  build_eco_checklist: {
    description: 'Generate manual ECO items and original PCB mil markers from measured violations, copper conflicts and gate results.',
  },
  export_evidence_bundle: {
    description: 'Write the HTML, JSON and trace evidence to the configured work directory. Final evidence is exported automatically.',
  },
};

function schemas() {
  return Object.entries(toolDefinitions).map(([name, { description, properties = {}, required = [] }]) => ({
    type: 'function',
    function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
  }));
}

function checkArgs(name, args) {
  if (!Object.hasOwn(toolDefinitions, name)) throw new Error('Unknown fit tool ' + name);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Tool arguments must be an object');
  const { properties = {} } = toolDefinitions[name];
  if (Object.keys(args).some((key) => !Object.hasOwn(properties, key))) {
    throw new Error('Unsupported arguments for ' + name);
  }
  if (name === 'gated_repair_hole' && (typeof args.holeId !== 'string' || !args.holeId.trim())) {
    throw new Error('Select a holeId from the deterministic analysis');
  }
}

function fromCaseMm([x, y], pose, origin) {
  const [tx, ty] = pose.case_origin_mm;
  const angle = pose.rotation_deg * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const dx = x - tx, dy = y - ty;
  return [origin[0] + dx * cos + dy * sin, origin[1] + (pose.flip_y ? -1 : 1) * (-dx * sin + dy * cos)];
}

function holeRepairTargets({ result }, { baseline, candidate }) {
  const associations = new Map();
  for (const check of result.hole_checks ?? []) {
    const rows = check.measurements ?? [];
    const distinctIds = new Set(rows.map((row) => row.nearest_candidate_id));
    const matched = check.candidate_count === check.expected_count && distinctIds.size === rows.length && !distinctIds.has(null);
    for (const row of rows) {
      const { nearest_candidate_id: id, target_xy_mm: target, offset_mm: offset } = row;
      if (id === null) continue;
      // A second equidistant candidate makes the target association ambiguous.
      const nearestCount = check.candidate_xy_mm.filter((xy) => Math.abs(distance(target, xy) - offset) < 0.000002).length;
      const unambiguous = matched && nearestCount === 1;
      const entry = { target, offset, unambiguous,
        needsMove: row.status === 'fail' && offset > check.position_limit_mm };
      const previous = associations.get(id) ?? [];
      associations.set(id, [...previous, entry]);
    }
  }
  const repairable = [...associations].filter(([, checks]) => checks.some((check) => check.needsMove)
    && checks.every((check) => check.unambiguous && distance(check.target, checks[0].target) === 0));
  if (!repairable.length) return [];
  const { outline_join_tolerance_mm: tolerance, placement } = result.rules;
  const [, placed] = placePair(readBoard(baseline, tolerance), readBoard(candidate, tolerance), placement);
  return repairable.map(([holeId, [{ target, offset }]]) => ({
    holeId, targetXyMm: fromCaseMm(target, placement, placed.origin), offsetMm: offset,
  }));
}

function edaWithBaseline(client, onBaseline) {
  return {
    formatValidate: (...args) => client.formatValidate(...args),
    openProject: (...args) => client.openProject(...args),
    closeSession: (...args) => client.closeSession(...args),
    async invoke(...args) {
      const result = await client.invoke(...args);
      if (typeof result?.passed === 'boolean' && Array.isArray(result.details)) {
        onBaseline(countDrcViolations(result.details).totalViolations);
      }
      return result;
    },
  };
}

function withoutPcbText(transaction) {
  if (!transaction.patch) return transaction;
  const { patchedText, ...patch } = transaction.patch;
  return { ...transaction, patch };
}

export function createFitToolRegistry(context) {
  const {
    task, oldPath, newProjectDir, newPcbMember, stlPath, rulesPath, workDir,
    runLiveDrc = false, minCopperClearanceMm = 0.3, minEdgeClearanceMm = 0.3,
    ledger = createConstraintLedger({ task, inputs: { oldPath, newProjectDir, stlPath, rulesPath } }), state = {},
  } = context;
  const paths = { oldPath, newProjectDir, newPcbMember, stlPath, rulesPath };
  const getInputs = () => (state.inputSnapshot ??= readInputSnapshot(paths));
  let runningAnalysis;

  async function analyzeFit() {
    if (!state.latestAnalysis) {
      runningAnalysis ??= (async () => {
        const inputs = await getInputs();
        const analysis = inputs.errors.length ? { result: {
          status: 'unknown', error: inputs.errors.map(({ input, error }) => input + ' · ' + error).join('\n'),
        }, plot: null } : await analyze(inputs.baseline, inputs.candidate, inputs.shell, inputs.rules);
        state.holeTargets = holeRepairTargets(analysis, inputs);
        state.initialAnalysis = state.latestAnalysis = analysis;
        ledger.updateFromAnalysis(analysis);
      })();
      await runningAnalysis;
    }
    return { status: state.latestAnalysis.result.status, ...state.latestAnalysis, holeRepairTargets: state.holeTargets };
  }

  async function scan() {
    const inputs = await getInputs();
    const fixed = state.repairResult?.committed ? state.repairResult : null;
    const { member, sha256 } = inputs.candidate ?? {};
    if (!member && !fixed) throw new Error('Select a professional PCB project member before scanning');
    const bytes = await readFile(fixed?.copyPcbPath ?? path.join(newProjectDir, member));
    const actualHash = createHash('sha256').update(bytes).digest('hex');
    if (actualHash !== (fixed?.afterSha256 ?? sha256)) throw new Error('The selected PCB changed before the copper scan');
    const inventory = scanPcbObstacles(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), {
      outlineJoinToleranceMm: inputs.rules?.outline_join_tolerance_mm,
    });
    state.scan = {
      status: 'scanned', pcbMember: member, sha256: actualHash,
      obstacles: inventory.obstacles.map(({ id, type, layerId, netName, center_mm, plated }) =>
        ({ id, type, layerId, netName, center_mm, ...(plated === undefined ? {} : { plated }) })),
      unknownCopperPrimitives: inventory.unknownCopperPrimitives,
      holes: inventory.holes,
      outline: inventory.outline && { boundsMm: inventory.outline.bounds, arcs: inventory.outline.arcs },
    };
    state.ecoBuilt = false;
    return state.scan;
  }

  async function repair(type, args) {
    const refuse = (reason) => ({ status: 'rejected', reason });
    if (state.repairAttempted) return refuse('Repair is already attempted for this run. Use the evidence and manual ECO.');
    const analysis = state.initialAnalysis;
    if (analysis?.result.status !== 'fail') return refuse('A deterministic analysis failure is required before repair');
    const { cavity_checks: cavity = [], hole_checks: holes = [], pad_net_check: padNet } = analysis.result;
    const netBlocked = padNet && padNet.status !== 'pass';
    if ([...cavity, ...holes].some((check) => check.status === 'unknown') && !netBlocked) {
      return refuse('An enclosure or hole measurement could not be verified');
    }
    let action = { type };
    if (!netBlocked) {
      if (type === 'patch-outline' && !cavity.some((check) => check.candidate?.status === 'fail')) {
        return refuse('Analyze a candidate outline violation before applying an outline repair');
      }
      if (type === 'patch-hole') {
        const target = state.holeTargets.find(({ holeId }) => holeId === args.holeId);
        if (!target) return refuse('Select an unambiguous holeId from the measured holeRepairTargets');
        if (Object.hasOwn(args, 'targetXyMm') && (!Array.isArray(args.targetXyMm) || args.targetXyMm.length !== 2
            || !target.targetXyMm.every((coordinate, index) => coordinate === args.targetXyMm[index]))) {
          return refuse('Any targetXyMm must exactly match the measured repair target');
        }
        action = { type, holeId: target.holeId, targetXyMm: target.targetXyMm };
      }
    }
    state.repairAttempted = true;
    const inputs = await getInputs();
    if (!(await inspectEvidence(paths, inputs)).sourceUnchanged) throw new Error('Original inputs changed after analysis');
    let transaction;
    let drcBaselineTotal = null;
    if (netBlocked) {
      const reason = '锁网验收存在变更或缺少证据，转人工 ECO';
      const pcbHash = inputs.hashes.candidateSha256;
      transaction = {
        ok: true, status: 'blocked', committed: false, rolledBack: false, beforeSha256: pcbHash,
        afterSha256: pcbHash, gates: { precheck: { passed: false, reason } }, reason, beforeAnalyze: analysis,
      };
    } else {
      const client = context.edaClient ?? createEdaCliClient();
      const destination = await prepareWorkDir(workDir ?? tmpdir(), paths);
      transaction = await executeGatedRepair({
        client: runLiveDrc ? edaWithBaseline(client, (count) => { drcBaselineTotal ??= count; }) : client,
        baselinePath: oldPath, candidateProjectDir: newProjectDir, candidatePcbMember: inputs.candidate.member ?? newPcbMember,
        stlPath, rules: inputs.rules, action, workDir: destination, runLiveDrc, minCopperClearanceMm, minEdgeClearanceMm,
      });
    }
    state.repairResult = {
      ...withoutPcbText(transaction), action, drcBaselineTotal,
      afterSha256: transaction.afterSha256 ?? transaction.restoredSha256 ?? null,
    };
    ledger.updateFromRepair(state.repairResult);
    if (transaction.committed && transaction.afterAnalyze) {
      state.latestAnalysis = transaction.afterAnalyze;
      state.holeTargets = [];
      state.scan = null;
    }
    if (state.ecoBuilt) {
      state.ecoBuilt = false;
      ledger.addEcoItems([], { replace: true });
      ledger.setMarkers([]);
    }
    const { beforeAnalyze, afterAnalyze, status, ...summary } = state.repairResult;
    return {
      ...summary, status: transaction.gates.drc?.skipped && status === 'repaired' ? 'unknown' : status,
      beforeStatus: beforeAnalyze?.result.status ?? null, afterStatus: afterAnalyze?.result.status ?? null,
    };
  }

  function eco() {
    if (!state.latestAnalysis) return { status: 'rejected', reason: 'Run deterministic analysis before building ECO' };
    const { items, markers, metadata } = buildEco(state.latestAnalysis, state.repairResult, state.scan);
    ledger.addEcoItems(items, { replace: true });
    ledger.setMarkers(markers);
    state.ecoBuilt = true;
    return { status: 'ready', ecoItems: ledger.toJSON().ecoItems, markers, markerMetadata: metadata };
  }

  async function exportBundle() {
    if (!workDir) return { status: 'skipped', reason: 'Configure a workDir to export evidence' };
    const evidence = state.finalEvidence ?? await inspectEvidence(paths, await getInputs(), state.repairResult);
    const run = state.finalRun ?? {
      ok: false, finalStatus: 'unknown', summary: 'Agent 运行中，最终判定尚待工具证据汇总',
      ledger: ledger.toJSON(), latestAnalysis: state.latestAnalysis ?? null, repairResult: state.repairResult ?? null,
    };
    return { status: 'exported', evidenceFiles: await writeEvidenceBundle(workDir, paths, run, evidence) };
  }

  const handlers = {
    analyze_enclosure_fit: analyzeFit,
    scan_copper_obstacles: scan,
    gated_repair_outline: (args) => repair('patch-outline', args),
    gated_repair_hole: (args) => repair('patch-hole', args),
    build_eco_checklist: eco,
    export_evidence_bundle: exportBundle,
  };
  return {
    listSchemas: () => structuredClone(schemas()),
    async execute(name, args = {}) {
      checkArgs(name, args);
      return structuredClone(await handlers[name](args));
    },
  };
}
