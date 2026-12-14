import { jointEvidence } from './joint-review.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze, distance, fromCaseMm, placePair, readBoard, scanPcbObstacles } from '../../core-geometry/src/index.js';
import { countDrcViolations, createEdaCliClient, executeGatedRepair } from '../../eda-bridge/src/index.js';
import { buildEco } from './eco.js';
import { inspectBoard, focusBoard } from './board.js';
import { createEcosystemRegistry } from './ecosystem/index.js';
import { inspectEvidence, prepareWorkDir, readInputSnapshot, writeEvidenceBundle } from './evidence.js';
import { createConstraintLedger } from './ledger.js';

import { reviewBoard } from './ecosystem/production.js';
import { reviewPcbLayout } from '../../core-geometry/src/layout-review.js';
import { extractPcbScene } from '../../core-geometry/src/pcb-scene.js';
import { planDfmFixes } from '../../core-geometry/src/dfm-repair.js';
import { checkBinding, recovery, staleError, staleResult } from './binding.js';
import { checkJlcDfm, calcTraceAmpacity, calcViaAmpacity, calcTransmissionLineLimit, calcSkinDepth } from '../../core-geometry/src/jlc-dfm.js';
import { diagnoseDetailed } from './diagnostics.js';

const calculators = { trace:calcTraceAmpacity, via:calcViaAmpacity, transmission:calcTransmissionLineLimit, skin:calcSkinDepth };
const copper = { type:'string', enum:['1oz','2oz'] };
const positive = { type:'number', exclusiveMinimum:0 };
const profileFields = { copper, smt:{ type:'string', enum:['economic','standard'] } };
const toolDefinitions = {
  review_pcb_layout: {
    description:'电赛审板。只读筛查供电脚与共地去耦电容、晶振、接口保护的距离及电源线宽。单位 mm。仅传用户指定的阈值和额外电源网。',
    properties:{decouplingMm:positive, crystalMm:positive, esdMm:positive, powerWidthMm:positive,
      powerNets:{type:'array',maxItems:32,items:{type:'string'}}},
  },
  propose_pcb_fixes: {
    description:'只读预检槽孔、过孔和走线改板方案，返回可勾选项。仅提出建议，必须由用户另行确认。',
    properties:{netName:{type:'string'},targetTrackWidthMm:positive,includeDfm:{type:'boolean'}},
  },
  batch_inspect_pcb: {
    description: '一次只读综合巡检。合并读板、完整嘉立创 DFM 预检、问题诊断与 3D 尺寸元数据统计，不改板，不批准生产。',
    properties: profileFields,
  },
  diagnose_pcb_issues: {
    description:'只读，诊断当前 PCB 制造、贴片、铜距冲突和上次检查失败的根因，返回安全界限与修复建议。',
    properties: profileFields,
  },
  calculate_pcb_engineering: {
    description:'只读工程估算。trace 输入 currentA 或 widthMm，via 输入成品 holeMm，transmission 输入 riseTimeNs，skin 输入 frequencyHz。温升默认 10°C，铜厚 1oz，过孔镀层 20μm。不要猜测输入。',
    required:['kind'],
    properties:{
      kind:{ type:'string', enum:Object.keys(calculators) }, copper,
      layer:{ type:'string', enum:['external','internal'] }, type:{ type:'string', enum:['microstrip','stripline'] },
      currentA:positive, widthMm:positive, tempRiseC:positive, holeMm:positive, platingUm:positive,
      riseTimeNs:positive, er:positive, frequencyHz:positive,
    },
  },
  inspect_pcb_board: {
    description: 'Read PCB layers, size, component designators and footprints, nets, NPTH holes and copper counts. No STL required. Coordinates in raw PCB mm.',
  },
  focus_pcb_target: {
    description: 'Locate and highlight a PCB target by exactly one designator, netName or primitiveId. No edits.',
    properties: { designator: { type: 'string' }, netName: { type: 'string' }, primitiveId: { type: 'string' } },
  },
  gated_trim_edge: {
    description: 'Only for explicit user instructions. Inset one raw PCB edge by the specified mm after analysis. Requires DRC.',
    properties: { edge: { type: 'string', enum: ['left', 'right', 'top', 'bottom'] },
      amountMm: { type: 'number', exclusiveMinimum: 0 } },
    required: ['edge', 'amountMm'],
  },
  gated_move_npth_hole: {
    description: 'Only for explicit user instructions. Move one unconnected NPTH to the user-specified absolute PCB coordinates in mm after analysis. Requires DRC.',
    properties: { holeId: { type: 'string' }, targetXyMm: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 } },
    required: ['holeId', 'targetXyMm'],
  },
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
  if (name === 'propose_pcb_fixes' && Object.entries(args).some(([k,v]) =>
    !Object.hasOwn(properties,k) || typeof v !== properties[k].type ||
    (k === 'targetTrackWidthMm' && !(Number.isFinite(v) && v > 0)) || (k === 'netName' && !v.trim()))) {
    throw new TypeError('请核对网络、目标线宽和制造预检参数');
  }
  const extra = Object.keys(args).filter((key) => !Object.hasOwn(properties, key));
  if ((extra.length && ['review_pcb_layout','batch_inspect_pcb','diagnose_pcb_issues','calculate_pcb_engineering'].includes(name)) || extra.some((key) => /path|dir|member|file|clearance|drc|gate|force|skip|override|action|target|edge|amount|holeId|__proto__|constructor/i.test(key))) {
    throw new Error('Unsupported arguments for ' + name);
  }
  if (name === 'gated_repair_hole' && (typeof args.holeId !== 'string' || !args.holeId.trim())) {
    throw new Error('Select a holeId from the deterministic analysis');
  }
  return Object.fromEntries(Object.entries(args).filter(([key]) => Object.hasOwn(properties, key)));
}

const readOnlyTools = new Set(['review_pcb_layout','propose_pcb_fixes', 'batch_inspect_pcb', 'diagnose_pcb_issues', 'calculate_pcb_engineering', 'inspect_pcb_board', 'focus_pcb_target', 'scan_copper_obstacles']);
const edgeNames = { left: /左|left/i, right: /右|right/i, top: /上边|上侧|顶|上沿|上方|top/i, bottom: /下边|下侧|底|下沿|下方|bottom/i };
const readOnlyRequest = /只读|只(?:看|查|扫描|检查|分析|定位)|(?:不要|禁止|勿|别|不允许|无需|不)(?:进行)?(?:修改|改板|移动|修补|修复|内缩|写入)|do not (?:edit|modify|change)|read.only/i;
const hasExplicitTarget = (text) => (/(缩|裁|切|收|trim|inset)/i.test(text) && /\d\s*(mm|毫米)/i.test(text))
  || (/(移|挪|调|move)/i.test(text) && /\d\s*[,，]\s*(?:[yY]\s*=?)?\s*[-+.\d]/.test(text));

// The model selects a tool, but cannot invent a distance, target coordinate or hole ID.
function requestedAction(task, type, { edge, amountMm, holeId, targetXyMm }) {
  const text = String(task).normalize('NFKC').replaceAll('−', '-');
  const numbers = (value) => [...value.matchAll(/[+-]?(?:\d+(?:\.\d+)?|\.\d+)/g)].map(([n]) => Number(n));
  if (type === 'patch-outline') {
    const amounts = [...text.matchAll(/([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(?:mm|毫米)/gi)];
    if (!Object.hasOwn(edgeNames, edge) || !edgeNames[edge].test(text) || !/缩|裁|切|收|trim|inset/i.test(text)
        || Object.values(edgeNames).filter((pattern) => pattern.test(text)).length !== 1
        || amounts.length !== 1 || Number(amounts[0][1]) !== amountMm || !(amountMm > 0) || !Number.isFinite(amountMm)) return null;
    return { type, directed: true, edgeTrim: { edge, amountMm } };
  }
  if (typeof holeId !== 'string' || !holeId.trim() || !text.split(/[^a-z0-9_.-]+/i).includes(holeId)
      || !/移|挪|调|move/i.test(text) || !Array.isArray(targetXyMm) || targetXyMm.length !== 2) return null;
  const coords = numbers(text.replace(holeId, ''));
  if (coords.length !== 2 || !targetXyMm.every((v, i) => Number.isFinite(v) && v === coords[i])) return null;
  return { type, directed: true, holeId, targetXyMm: [...targetXyMm] };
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
  const ecosystem = createEcosystemRegistry(context.ecosystemModules, Object.keys(toolDefinitions));
  const boardOnly = !stlPath;
  const expected = structuredClone({ ...context.binding, selectedIds: context.selectedIds ?? context.binding?.selectedIds });
  async function verifyCurrent(name) {
    const cached = !!state.inputSnapshot;
    const inputs = await getInputs();
    if (cached && !boardOnly && !inputs.errors.length &&
        ['analyze_enclosure_fit','review_pcb_layout','propose_pcb_fixes','batch_inspect_pcb','diagnose_pcb_issues','beforeWrite'].includes(name) &&
        !(await inspectEvidence(paths, inputs)).sourceUnchanged)
      throw staleError('分析后输入文件已变化');
    if ((context.expectedSha256 && context.expectedSha256 !== inputs.hashes.candidateSha256) ||
        (context.expectedCaseSha256 && context.expectedCaseSha256 !== inputs.hashes.stlSha256))
      throw staleError('输入版本不匹配');
    if (expected.expectedSha256 && expected.expectedSha256 !== inputs.hashes.candidateSha256)
      throw staleError('绑定版本已变化');
    if (name.startsWith('gated_') && expected.selectedIds?.length && !state.board) await inspect();
    if (context.binding && !context.verifyBinding) throw staleError('缺少当前图页复核');
    if (context.verifyBinding) {
      let active;
      try { active = await context.verifyBinding(); }
      catch (error) {
        if (error.stale) throw error;
        context.signal?.throwIfAborted();
        throw staleError('无法复核当前图页或选区');
      }
      checkBinding(expected, active);
      if (active.expectedSha256 && active.expectedSha256 !== inputs.hashes.candidateSha256)
        throw staleError('图页与当前 PCB 哈希不匹配');
    }
  }
  function bindBoard(text, inventory) {
    const board = state.board ?? inspectBoard(text, inventory);
    if (expected.selectedIds?.some(id => !board.items.some(item => item.primitive.id === id)))
      throw staleError('当前图页找不到选中的图元');
    state.board = board;
    return board.summary;
  }
  const sketch = {
    type:'function', function:{name:'propose_pcb_sketch',
      description:'Draft only. Suggest moving a component by designator to one raw PCB mm point, or a route between two same-net pads with optional bend points. Never writes the PCB.',
      parameters:{ type:'object',additionalProperties:false,required:['kind','points'],
        properties:{kind:{type:'string',enum:['component','track']},designator:{type:'string'},
          startPadId:{type:'string'},endPadId:{type:'string'},layer:{type:'integer'},
          points:{type:'array',maxItems:32,items:{type:'array',minItems:2,maxItems:2,items:{type:'number'}}}}}
    }
  };
  async function propose(args) {
    const reject=reason=>({status:'rejected',reason});
    if(state.repairAttempted||state.sketch)return reject('请单独发起一次草图请求');
    await inspect();
    const find=(kind,predicate)=>state.board.items.filter(x=>x.kind===kind&&predicate(x.primitive)).map(x=>x.primitive);
    const points=args?.points;
    const outline=find('outlines',()=>true).flatMap(o=>o.points);
    if(!outline.length||!Array.isArray(points)||points.length>32)return reject('缺少板框或有效坐标');
    const limits=[0,1].map(i=>outline.reduce(([lo,hi],p)=>[Math.min(lo,p[i]),Math.max(hi,p[i])],[Infinity,-Infinity]));
    if(!points.every(p=>Array.isArray(p)&&p.length===2&&p.every((v,i)=>Number.isFinite(v)&&v>=limits[i][0]&&v<=limits[i][1])))
      return reject('坐标超出板框范围');
    if(args.kind==='component'&&points.length===1&&args.designator) {
      const parts=find('components',p=>p.designator===args.designator);
      if(parts.length!==1)return reject('未能唯一识别器件');
      state.sketch={type:'move',id:parts[0].id,designator:args.designator,target:points[0]};
    } else if(args.kind==='track'&&state.board.summary.layerIds.includes(args.layer)){
      const pads=[args.startPadId,args.endPadId].map(id=>find('pads',p=>p.id===id));
      const [[a],[b]]=pads;
      if(pads.some(p=>p.length!==1)||a===b||!a.netName||a.netName!==b.netName||
          !(a.layerId===12||a.layerId===args.layer)||![1,2,12,args.layer].includes(b.layerId))return reject('请选择两个同网焊盘和有效起始铜层');
      state.sketch={type:'track',layer:args.layer,net:a.netName,padIds:[a.id,b.id],points:[a.xy,...points,b.xy]};
    } else return reject('草图只支持单个器件位置或同网走线');
    return {status:'draft',sketch:state.sketch,reason:'仅供预览，未写入或完成电气检查'};
  }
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

  async function readPcb() {
    const inputs = await getInputs();
    const fixed = state.repairResult?.committed ? state.repairResult : null;
    const { member, sha256 } = inputs.candidate ?? {};
    if (!member && !/\.(epcb2|epru)$/i.test(newProjectDir)) throw new Error('Select a professional PCB project member before scanning');
    const root = /\.eprj3$/i.test(newProjectDir) ? path.dirname(newProjectDir) : newProjectDir;
    const bytes = await readFile(fixed?.copyPcbPath ?? (member ? path.join(root, member) : newProjectDir))
      .catch(() => { throw staleError('无法重读已绑定的 PCB'); });
    const actualHash = createHash('sha256').update(bytes).digest('hex');
    if (actualHash !== (fixed?.afterSha256 ?? sha256)) throw staleError('已加载的 PCB 文件已变化');
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const inventory = scanPcbObstacles(text, {
      outlineJoinToleranceMm: inputs.rules?.outline_join_tolerance_mm,
    });
    return { text, inventory, member, actualHash };
  }

  async function inspect() {
    const { text, inventory } = await readPcb();
    return bindBoard(text, inventory);
  }

  async function focus(args) {
    await inspect();
    const result = focusBoard(state.board, args, state.latestAnalysis);
    state.focusTarget = result.status === 'focused' ? result : null;
    return result;
  }

  async function scan() {
    const { inventory, member, actualHash } = await readPcb();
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

  async function repair(type, args, directed = false) {
    const refuse = (reason) => ({ status: 'rejected', reason });
    if (state.repairAttempted) return refuse('Repair is already attempted for this run. Use the evidence and manual ECO.');
    if (context.readOnly) return refuse('本次请求只读，未生成修改副本');
    if (state.sketch) return refuse('草图请求不能同时改板');
    const instruction = String(task).replace(/(?:不要|禁止|勿|别|不)(?:修改|写入|改动)原(?:始)?(?:工程|文件|板)/g, '');
    if (readOnlyRequest.test(instruction)) return refuse('用户已指定只读，未执行改板');
    if (!directed && (state.directedRequested || hasExplicitTarget(task))) return refuse('定向修改不能改用自动纠偏');
    if (directed) state.directedRequested = true;
    const analysis = state.initialAnalysis;
    if (directed ? !['pass', 'fail'].includes(analysis?.result.status) : analysis?.result.status !== 'fail') {
      return refuse('Run deterministic analysis first. Automatic repair requires a measured failure.');
    }
    const { cavity_checks: cavity = [], hole_checks: holes = [], pad_net_check: padNet } = analysis.result;
    const netBlocked = padNet && padNet.status !== 'pass';
    if ([...cavity, ...holes].some((check) => check.status === 'unknown') && !netBlocked) {
      return refuse('An enclosure or hole measurement could not be verified');
    }
    let action = { type };
    if (directed) {
      action = requestedAction(task, type, args);
      if (!action) return refuse('请明确指定单边及内缩毫米数，或孔 ID 与目标 PCB 毫米坐标，工具参数必须与指令一致');
    } else if (!netBlocked) {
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
    if (!(await inspectEvidence(paths, inputs)).sourceUnchanged) throw staleError('分析后输入文件已变化');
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
      context.signal?.throwIfAborted();
      const requireDrc = directed || runLiveDrc;
      const destination = await prepareWorkDir(workDir ?? tmpdir(), paths);
      transaction = await executeGatedRepair({
        client: requireDrc ? edaWithBaseline(client, (count) => { drcBaselineTotal ??= count; }) : client,
        baselinePath: oldPath, candidateProjectDir: newProjectDir, candidatePcbMember: inputs.candidate.member ?? newPcbMember,
        headless: true, fallbackToVisible: false, verifyBeforeWrite: () => verifyCurrent('beforeWrite'),
        stlPath, rules: inputs.rules, expectedHashes: inputs.hashes, action, workDir: destination, runLiveDrc: requireDrc, minCopperClearanceMm, minEdgeClearanceMm,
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
      state.layoutReview = state.board = state.focusTarget = null;
      state.dfm = state.diagnosis = state.batchProposalPlan = null;
    }
    if (state.ecoBuilt) {
      state.ecoBuilt = false;
      ledger.addEcoItems([], { replace: true });
      ledger.setMarkers([]);
    }
    const { beforeAnalyze, afterAnalyze, copyDir, copyPcbPath, status, ...summary } = state.repairResult;
    return {
      ...summary, formatSimulated: context.edaClient?.offlineFallback === true,
      ...(transaction.gates.geometry?.passed === false && afterAnalyze && { failedFit: afterAnalyze.result }),
      status: transaction.gates.drc?.skipped && status === 'repaired' ? 'unknown' : status,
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

  async function diagnoseBoard(profile, batch = false) {
    const { text, inventory, actualHash } = await readPcb();
    const review = batch ? reviewBoard(text, { profile }) : null;
    const dfm = review?.dfm ?? checkJlcDfm(text, { profile });
    const board = bindBoard(text, inventory);
    const centers = new Map(state.board.items.map(({ primitive, center }) => [primitive.id, center]));
    for (const check of dfm.checks) {
      if (check.status === 'pass') continue;
      if (centers.has(check.primitiveId)) check.centerMm = centers.get(check.primitiveId);
      if (check.other && centers.has(check.other.id)) check.other.centerMm = centers.get(check.other.id);
    }
    const failed = dfm.checks.filter(c => ['TRACK_GAP','EDGE','PAD_GAP'].includes(c.id) && c.status !== 'pass');
    // Keep independent obstacles separate from the DFM rows mirrored into diagnosis.
    const conflicts = [...(state.repairResult?.conflicts ?? []), ...inventory.unknownCopperPrimitives];
    const diagnosis = diagnoseDetailed({ ...state.repairResult, status:state.repairResult?.status ?? 'diagnosed',
      dfm, conflicts:[...conflicts, ...failed.map(c => ({ ...c, distanceMm:c.valueMm, reason:c.title }))],
      safetyLimits:{minCopperClearanceMm,minEdgeClearanceMm} });
    state.dfm = dfm;
    state.diagnosis = diagnosis;
    if (!batch) return { status:'diagnosed', dfm, diagnosis, conflicts };
    const { warnings, minimumTrackMm, minimumHoleMm, items } = review;
    const parts = state.board.items.filter(item => item.kind === 'components').map(item => item.primitive);
    const resolved = parts.filter(p => p.sizeMm?.length === 3 && p.sizeMm.every(n => n > 0));
    return {
      status: 'inspected', sha256: actualHash, board, dfm, diagnosis, conflicts,
      manufacturing: { minimumTrackMm, minimumHoleMm, warnings, bomGroups: items.length },
      models3d: {
        total: parts.length, resolvedDimensions: resolved.length, missingDimensions: parts.length - resolved.length,
        nominalEstimates: resolved.filter(p => p.sizeSource.includes('nominal')).length,
        missingModels: parts.filter(p => !p.modelUuid && !p.modelTitle).length,
      },
    };
  }

  const handlers = {
    async review_pcb_layout(args) {
      const {text,inventory,actualHash} = await readPcb();
      bindBoard(text,inventory);
      const scene = extractPcbScene(text,{full:true,manufacturing:true});
      const review = reviewPcbLayout(scene,args);
      state.layoutReview = {status:'reviewed',sourceSha256:actualHash,...review,...jointEvidence(scene,context.engineering)};
      return state.layoutReview;
    },
    async propose_pcb_fixes(args) {
      const {text,actualHash} = await readPcb();
      const params = {...args, primitiveIds:args.netName ? [] : expected.selectedIds ?? []};
      const plan = planDfmFixes(text,params);
      state.batchProposalPlan = {status:'proposed',sourceSha256:actualHash,...plan};
      return state.batchProposalPlan;
    },
    batch_inspect_pcb: profile => diagnoseBoard(profile, true),
    diagnose_pcb_issues: diagnoseBoard,
    calculate_pcb_engineering: ({kind,...args}) => {
      if (!Object.hasOwn(calculators,kind)) throw Error('请选择计算类型');
      return { status:'calculated', kind, result:calculators[kind](args), note:'工程估算，需按实际叠层、散热和工艺复核。' };
    },
    inspect_pcb_board: inspect,
    focus_pcb_target: focus,
    gated_trim_edge: (args) => repair('patch-outline', args, true),
    gated_move_npth_hole: (args) => repair('patch-hole', args, true),
    analyze_enclosure_fit: analyzeFit,
    scan_copper_obstacles: scan,
    gated_repair_outline: (args) => repair('patch-outline', args),
    gated_repair_hole: (args) => repair('patch-hole', args),
    build_eco_checklist: eco,
    export_evidence_bundle: exportBundle,
  };
  return {
    listSchemas: () => structuredClone([...(context.allowSketch?[sketch]:[]), ...(boardOnly
      ? schemas().filter((schema) => readOnlyTools.has(schema.function.name))
      : context.readOnly ? schemas().filter(schema => !schema.function.name.startsWith('gated_'))
      : [...schemas(), ...ecosystem.listSchemas()])]),
    async execute(name, args = {}) {
      // Only the runner may finish an evidence report after a stale observation.
      if (state.stale && !(name === 'export_evidence_bundle' && state.finalRun)) return structuredClone(state.stale);
      const sketchRequest = context.allowSketch && name === 'propose_pcb_sketch';
      if (boardOnly && !readOnlyTools.has(name) && !sketchRequest) return { status: 'rejected', reason: '无 STL 时仅支持只读看板' };
      if (state.writeLocked && (sketchRequest || name.startsWith('gated_') || ecosystem.has(name)))
        return { status: 'rejected', reason: recovery };
      if (ecosystem.has(name) && context.readOnly) return { status: 'rejected', reason: '本次请求只读' };
      const external = ecosystem.has(name);
      const clean = sketchRequest || external ? args : checkArgs(name, args);
      try {
        if (!['export_evidence_bundle','calculate_pcb_engineering','build_eco_checklist'].includes(name)) await verifyCurrent(name);
        const result = sketchRequest ? await propose(clean) : external ? await ecosystem.execute(name, clean)
          : await handlers[name](clean);
        if (result?.stale || result?.status === 'stale') {
          state.stale = staleResult(result.reason ?? '状态失效');
          return structuredClone(state.stale);
        }
        if (result?.status === 'blocked' || result?.status === 'rolled_back') {
          state.writeLocked = true;
          return structuredClone({ ...result, recovery });
        }
        return structuredClone(result);
      } catch (error) {
        if (!error.stale) throw error;
        state.stale = staleResult(error.reason);
        return structuredClone(state.stale);
      }
    },
  };
}
