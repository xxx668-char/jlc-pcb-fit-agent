import { performance } from 'node:perf_hooks';
import { inspectEvidence, readInputSnapshot } from './evidence.js';
import { createConstraintLedger } from './ledger.js';
import { createLlmClient } from './llm-client.js';
import { createFitToolRegistry } from './tools.js';

const planSteps = [
  ['analyze_enclosure_fit', '核验固定基准、截面、孔位和焊盘锁网'],
  ['scan_copper_obstacles', '按需扫描候选板铜箔、焊盘和器件'],
  ['repair', '按白名单在工程副本中修补并检查门禁'],
  ['build_eco_checklist', '为未解决问题生成人工 ECO 和原始 mil 标记'],
  ['export_evidence_bundle', '保存报告、轨迹和 SHA-256 证据'],
];

const systemPrompt = [
  '你负责 PCB 改版装配验收。先给出简短计划并调用 analyze_enclosure_fit，再根据工具结果选择后续工具。',
  '所有几何计算、坐标变换、铜距预检、PCB 写入和验收必须交给确定性工具。严禁口算或自行指定坐标与净距。',
  '修补仅允许在副本中内缩板框或移回已测得唯一目标的非金属化安装孔。移孔只传工具提供的 holeId。',
  '遇到 blocked 或 rolled_back，立即进入 Reflection，禁止重复或换方式强改。调用 build_eco_checklist 取得人工 ECO 和画布标记。',
  '只有工具证据可以决定通过。格式、几何与 PCB DRC 三重门禁齐备才可确认修复，导出由运行器收尾。',
].join('\n');

const reflectionPrompt = '进入 Reflection。检查工具报告的拦截或回滚原因，调用 build_eco_checklist 获取人工 ECO 与原始 mil 标记。禁止再次调用任何修补工具。';
const repairTool = (name) => name === 'gated_repair_outline' || name === 'gated_repair_hole';
const errorText = (error) => (error instanceof Error ? error.message : String(error)).slice(0, 1000);
const preview = (items, count = 8) => items?.slice(0, count);

function compactGates(gates) {
  return Object.fromEntries(Object.entries(gates).map(([name, gate]) => [name, {
    passed: gate.passed, skipped: gate.skipped, reason: gate.reason ?? gate.error, status: gate.status,
    beforeTotal: gate.beforeTotal, afterTotal: gate.afterTotal, addedCount: gate.addedCount,
    padNetChanges: preview(gate.padNetChanges), patchedRecordIds: preview(gate.patchedRecordIds),
  }]));
}

function compactResult(name, result) {
  if (name === 'analyze_enclosure_fit' && result.result) {
    const { status, result: fit, holeRepairTargets } = result;
    return {
      status, error: fit.error,
      cavityChecks: preview(fit.cavity_checks),
      holeChecks: preview(fit.hole_checks)?.map(({ measurements, baseline_xy_mm, candidate_xy_mm, ...check }) =>
        ({ ...check, measurements: preview(measurements) })),
      padNetCheck: fit.pad_net_check && {
        ...fit.pad_net_check, changes: preview(fit.pad_net_check.changes),
        missing_baseline_pins: preview(fit.pad_net_check.missing_baseline_pins),
      },
      holeRepairTargets: preview(holeRepairTargets), holeRepairTargetCount: holeRepairTargets.length,
    };
  }
  if (name === 'scan_copper_obstacles' && result.status === 'scanned') {
    return {
      status: result.status, pcbMember: result.pcbMember, sha256: result.sha256,
      obstacleCount: result.obstacles.length, obstacles: preview(result.obstacles),
      unknownCount: result.unknownCopperPrimitives.length, unknownCopperPrimitives: preview(result.unknownCopperPrimitives),
      holeCount: result.holes.length, outline: result.outline,
    };
  }
  if (repairTool(name) && result.gates) {
    const { gates, conflicts, ...details } = result;
    return { ...details, gates: compactGates(gates), conflictCount: conflicts?.length ?? 0, conflicts: preview(conflicts) };
  }
  if (name === 'build_eco_checklist' && result.status === 'ready') {
    return {
      status: result.status, ecoCount: result.ecoItems.length, ecoItems: preview(result.ecoItems), markerCount: result.markers.length,
    };
  }
  return result;
}

function assistantToolMessage(response) {
  const original = response.raw?.choices?.[0]?.message;
  const message = {
    role: 'assistant',
    content: response.content || null,
    tool_calls: response.toolCalls.map(({ id, name, argumentsJson, arguments: args }, index) => {
      const extra = original?.tool_calls?.[index]?.extra_content;
      return {
        id, type: 'function', function: { name, arguments: argumentsJson ?? JSON.stringify(args ?? {}) },
        ...(extra !== undefined ? { extra_content: extra } : {}),
      };
    }),
  };
  for (const field of ['reasoning_content', 'reasoning_details', 'extra_content']) {
    if (original?.[field] != null) message[field] = original[field];
  }
  return message;
}

function finalStatusFor(state, evidence, ledger) {
  if (!evidence.sourceUnchanged) return 'unknown';
  const repair = state.repairResult;
  if (!repair) return !state.repairAttempted && state.initialAnalysis?.result.status === 'pass' ? 'pass' : 'unknown';
  const { beforeSha256, afterSha256, status, gates, committed, rolledBack, beforeAnalyze } = repair;
  const { inputs, outputs } = evidence;
  if (beforeSha256 !== inputs.candidateSha256
      || beforeAnalyze?.result?.baseline?.source_sha256 !== inputs.baselineSha256
      || beforeAnalyze.result.candidate?.source_sha256 !== inputs.candidateSha256
      || beforeAnalyze.result.case_sha256 !== inputs.stlSha256) return 'unknown';
  if (status === 'repaired' && committed === true && !rolledBack && gates.precheck?.passed === true
      && ['format', 'geometry', 'drc'].every((name) => gates[name]?.passed === true && !gates[name].skipped)
      && afterSha256 && afterSha256 !== beforeSha256 && afterSha256 === outputs.copyPcbSha256
      && repair.afterAnalyze?.result.status === 'pass'
      && repair.afterAnalyze.result.candidate?.source_sha256 === afterSha256) return 'repaired';
  if (committed !== false || !ledger.ecoItems.length) return 'unknown';
  if (status === 'blocked' && !rolledBack && gates.precheck?.passed === false && afterSha256 === beforeSha256
      && (!repair.copyPcbPath || outputs.copyPcbSha256 === beforeSha256)) return 'blocked_with_eco';
  if (status === 'rolled_back' && rolledBack === true && repair.restoredSha256 === beforeSha256
      && outputs.copyPcbSha256 === beforeSha256 && Object.values(gates).some((gate) => gate.passed === false)) {
    return 'rolled_back_with_eco';
  }
  return 'unknown';
}

function summarize(finalStatus, state, evidence) {
  const messages = {
    pass: '候选板满足所选装配及锁网验收规则，输入文件哈希一致。',
    repaired: '工程副本的修补通过格式、几何及 DRC 门禁，输入文件哈希一致。',
    blocked_with_eco: '安全预检拦截了修补，原始文件哈希一致，已生成人工 ECO。',
    rolled_back_with_eco: '修补未通过门禁，副本已恢复至改前 SHA-256，已生成人工 ECO。',
  };
  if (finalStatus !== 'unknown') return messages[finalStatus];
  if (!evidence.sourceUnchanged) return '输入文件无法完整读取或 SHA-256 校验不一致，验收待确认。';
  if (state.repairResult?.committed && state.repairResult.gates.drc?.skipped) {
    return '副本通过格式及几何门禁，PCB DRC 待验证。';
  }
  if (state.latestAnalysis?.result.status === 'fail') return '确定性验收存在未通过项，详见验证结果和人工 ECO。';
  return '工具证据不足，验收待确认。';
}

export async function runFitAgent(options = {}) {
  const start = performance.now();
  const {
    task, oldPath, newProjectDir, stlPath, rulesPath, workDir, llmClient = createLlmClient(),
    maxSteps = 8, minCopperClearanceMm = 0.3, minEdgeClearanceMm = 0.3,
  } = options;
  for (const [name, value] of Object.entries({ task, oldPath, newProjectDir, stlPath, rulesPath })) {
    if (typeof value !== 'string' || !value.trim()) throw new TypeError(name + ' must be a nonempty string');
  }
  if (typeof llmClient?.chat !== 'function') throw new TypeError('llmClient must expose chat');
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 0) throw new RangeError('maxSteps must be a nonnegative integer');
  for (const value of [minCopperClearanceMm, minEdgeClearanceMm]) {
    if (!Number.isFinite(value) || value < 0) throw new RangeError('Repair clearances must be finite and nonnegative');
  }
  const snapshot = await readInputSnapshot(options);
  const ledger = createConstraintLedger({
    task, inputs: {
      oldPath, newProjectDir, newPcbMember: snapshot.candidate?.member ?? options.newPcbMember ?? null, stlPath, rulesPath,
      baselineSha256: snapshot.hashes.baselineSha256, candidateSha256: snapshot.hashes.candidateSha256,
    },
  });
  ledger.updateFromAnalysis({ rules: snapshot.rules });
  const state = { inputSnapshot: snapshot };
  const registry = createFitToolRegistry({ ...options, ledger, state });
  const tools = registry.listSchemas();
  const plan = planSteps.map(([id, title]) => ({ id, title, status: 'pending' }));
  ledger.setPlan(plan);
  ledger.recordTrace({ phase: 'plan', status: 'ready', summary: '先执行确定性验收，再依据检查结果修补、生成 ECO 或导出证据' });
  const history = [{ role: 'user', content: task }];
  const modelInfo = { provider: llmClient.provider ?? null, model: llmClient.model ?? null };

  function updatePlan(name, status) {
    const entry = plan.find(({ id }) => id === (repairTool(name) ? 'repair' : name));
    if (!entry || ['completed', 'blocked'].includes(entry.status)) return;
    entry.status = status;
    ledger.setPlan(plan);
  }

  async function act(step, name, args) {
    updatePlan(name, 'running');
    ledger.recordTrace({ step, phase: 'act', tool: name, summary: '执行 ' + name, status: 'running', data: args });
    let result;
    try {
      result = await registry.execute(name, args);
    } catch (error) {
      result = { status: 'error', reason: errorText(error) };
    }
    const { status } = result;
    const compact = compactResult(name, result);
    const summary = result.reason ?? result.result?.error ?? status;
    const planStatus = status === 'blocked' || status === 'rolled_back' ? 'blocked'
      : status === 'skipped' ? 'skipped' : ['unknown', 'error', 'rejected'].includes(status) ? 'failed' : 'completed';
    updatePlan(name, planStatus);
    ledger.recordTrace({ step, phase: 'observe', tool: name, summary, status, data: compact });
    if (repairTool(name)) {
      for (const [gate, details] of Object.entries(result.gates ?? {})) {
        ledger.recordTrace({ step, phase: 'gate', tool: name, summary: gate, data: details,
          status: details.skipped ? 'skipped' : details.passed ? 'pass' : 'fail' });
      }
      if (status === 'rolled_back') ledger.recordTrace({
        step, phase: 'rollback', tool: name, summary: '已恢复修补前的工程副本', status,
        data: { beforeSha256: result.beforeSha256, restoredSha256: result.restoredSha256, failedGates: result.failedGates },
      });
      if (status === 'blocked' || status === 'rolled_back') ledger.recordTrace({
        step, phase: 'reflect', tool: name, status, summary: reflectionPrompt + ' ' + summary,
      });
    }
    return compact;
  }

  let step = 0;
  while (step < maxSteps) {
    step++;
    let response;
    try {
      response = await llmClient.chat({
        messages: [{ role: 'system', content: systemPrompt + '\n约束账本\n' + ledger.toPromptContext() }, ...history],
        tools,
      });
      if (!Array.isArray(response?.toolCalls)) throw new Error('LLM response has no normalized toolCalls array');
    } catch (error) {
      ledger.recordTrace({ step, phase: 'observe', tool: 'llm', summary: errorText(error), status: 'error' });
      break;
    }
    modelInfo.provider = response.provider ?? modelInfo.provider;
    modelInfo.model = response.model ?? modelInfo.model;
    if (!response.toolCalls.length) break;
    history.push(assistantToolMessage(response));
    let reflect = false;
    for (const call of response.toolCalls) {
      const result = await act(step, call.name, call.arguments);
      history.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      reflect ||= result.status === 'blocked' || result.status === 'rolled_back';
    }
    if (reflect) history.push({ role: 'user', content: reflectionPrompt });
  }

  if (!state.ecoBuilt && state.latestAnalysis && (state.latestAnalysis.result.status !== 'pass'
      || state.repairResult?.status === 'blocked' || state.repairResult?.status === 'rolled_back')) {
    await act(step, 'build_eco_checklist', {});
  }
  const evidence = await inspectEvidence(options, snapshot, state.repairResult);
  const finalStatus = finalStatusFor(state, evidence, ledger.toJSON());
  const summary = summarize(finalStatus, state, evidence);
  for (const entry of plan) if (entry.status === 'pending') entry.status = 'skipped';
  if (workDir) plan.at(-1).status = 'completed';
  ledger.setPlan(plan);
  ledger.recordTrace({
    step, phase: 'final', summary, status: finalStatus,
    data: { sourceUnchanged: evidence.sourceUnchanged, ...evidence.outputs, errors: [...snapshot.errors, ...evidence.errors] },
  });

  const run = {
    ok: finalStatus !== 'unknown', finalStatus, summary, modelInfo, durationMs: Math.round(performance.now() - start),
    evidenceFiles: null, ledger: ledger.toJSON(), latestAnalysis: state.latestAnalysis ?? null, repairResult: state.repairResult ?? null,
  };
  if (!workDir) return run;
  state.finalRun = run;
  state.finalEvidence = evidence;
  try {
    const { evidenceFiles } = await registry.execute('export_evidence_bundle');
    return { ...run, evidenceFiles };
  } catch (error) {
    plan.at(-1).status = 'failed';
    ledger.setPlan(plan);
    const failure = '证据包写出失败 · ' + errorText(error);
    ledger.recordTrace({ step, phase: 'observe', tool: 'export_evidence_bundle', summary: failure, status: 'error' });
    return { ...run, ok: false, summary: summary + ' ' + failure, ledger: ledger.toJSON() };
  }
}
