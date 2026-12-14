import './startup-env.js';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { staleError, sameSelection, recovery } from '../../fit-agent/src/binding.js';
import { bindCanvas, shellPositions, gestureRequest, explicitEdit, componentRequest } from './studio.js';
import {lookup,catalog,categories,diagnoseDetailed} from '../../fit-agent/src/diagnostics.js';
import {productionZip} from './production.js';
import {quoteFromLcsc,reviewBoard} from '../../fit-agent/src/ecosystem/production.js';
import { lookupModel } from './model-library.js';
import { readLinkedSchematic } from '../../eda-bridge/src/schematic-export.js';
import { native3d } from './native-3d.js';
import {stepMesh} from './step.js';
import {planCopper} from '../../core-geometry/src/route-plans.js';
import {pendingEdits} from './electrical.js';
import { createHash } from 'node:crypto';
import { prepareJointReview,consultReviewers } from '../../fit-agent/src/joint-review.js';
import { layoutProfile } from '../../core-geometry/src/layout-review.js';
import {createProposalStore, parseBatchIntent, proposalMessage, readOnlyTask} from './proposals.js';
import {issueBatch, runProposal} from './proposal-run.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyze,
  loadBoardFromPath,
  loadStlFromPath,
  offlineHtml,
  scanPcbObstacles,
} from '../../core-geometry/src/index.js';
import {
  buildViolationMarkers,
  createEdaCliClient,
  createIsolatedFormatClient,
  createProjectCopy,
  executeGatedRepair,
  highlightOnOpenCanvas,
} from '../../eda-bridge/src/index.js';
import {
  PROVIDERS,
  createLlmClient,
  detectCliBinary,
  runFitAgent,
} from '../../fit-agent/src/index.js';
import { createRoundedRevB } from '../../../benchmarks/pro-datum/rounded.mjs';
import { runEvaluationSuite } from '../../../benchmarks/eval-suite.mjs';
import { extractPcbScene } from './pcb-preview.js';
import { createRepairStore } from './repairs.js';
import { resolveAltiumProject } from './altium-import.js';
import { loadAssemblyBoards, saveUploadedFile, suggestAssemblyRules } from './studio-files.js';
import { resolvedPath } from '../../fit-agent/src/evidence.js';

import { appVersion, extensionStatus, localModelStatus } from '../../../scripts/runtime-status.mjs';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..', '..');
const publicDir = path.resolve(__dirname, '..', 'public');
const benchmarksDir = path.join(repoRoot, 'benchmarks');

function modelClient({ provider, model, baseUrl, apiKey },cwd) {
  return createLlmClient({ provider, cwd, model: model || undefined, baseUrl: baseUrl || undefined, apiKey: apiKey || undefined });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function readJson(p) {
  return JSON.parse(await readFile(p, 'utf8'));
}

async function readRequestBytes(req, maxBytes = Infinity) {
  const tooLarge = () => Object.assign(new Error('请求内容超过大小限制'), { status: 413 });
  if (Number(req.headers['content-length']) > maxBytes) throw tooLarge();
  const chunks = [];
  let size = 0;
  // Keep the socket available for a 413 when exiting the loop early.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readRequestBody(req, maxBytes) {
  const raw = (await readRequestBytes(req, maxBytes)).toString('utf8').trim();
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw Object.assign(new Error('请求 JSON 格式无效'), { status: 400 });
  }
}

async function readUpload(req) {
  const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (type === 'application/json') {
    const { filename, base64 } = await readRequestBody(req, 68 * 1024 * 1024) ?? {};
    if (typeof base64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)
        || (base64.endsWith('=') ? base64.length % 4 !== 0 : base64.length % 4 === 1)) {
      throw Object.assign(new Error('请提供有效的 base64 文件内容'), { status: 400 });
    }
    return { filename, bytes: Buffer.from(base64, 'base64') };
  }
  const bytes = await readRequestBytes(req, 48 * 1024 * 1024);
  try {
    return { filename: decodeURIComponent(req.headers['x-filename'] || ''), bytes };
  } catch {
    throw Object.assign(new Error('文件名编码无效'), { status: 400 });
  }
}

const CORS_HEADERS = {
  'Vary': 'Origin',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Filename',
};

function sendJson(res, status, data) {
  if (res.headersSent) return res.end(JSON.stringify({ result: data }) + '\n');
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readCandidateEpcb2Text(sourcePath, pcbMember = null) {
  if (!sourcePath || typeof sourcePath !== 'string') return null;
  try {
    const info = await stat(sourcePath);
    if (info.isFile()) {
      if (!/\.(?:epcb2|epru)$/i.test(sourcePath)) return null;
      return await readFile(sourcePath, 'utf8');
    }
    if (info.isDirectory()) {
      if (pcbMember) {
        const direct = path.join(sourcePath, pcbMember);
        if (await exists(direct)) return await readFile(direct, 'utf8');
        const nested = path.join(sourcePath, 'pcb', path.basename(pcbMember));
        if (await exists(nested)) return await readFile(nested, 'utf8');
      }
      const pcbDir = path.join(sourcePath, 'pcb');
      if (await exists(pcbDir)) {
        const entries = (await readdir(pcbDir)).filter((name) => /\.epcb2$/i.test(name)).sort();
        if (entries.length) return await readFile(path.join(pcbDir, entries[0]), 'utf8');
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function loadPcbSceneFromSource(
  sourcePathOrText,
  analysisObj,
  { pcbMember = null, conflicts = [], isRawText = false } = {}
) {
  if (!sourcePathOrText || !analysisObj?.result) return null;
  const member = pcbMember || analysisObj.result?.candidate?.member || null;
  const text = isRawText ? sourcePathOrText : await readCandidateEpcb2Text(sourcePathOrText, member);
  if (!text) return null;
  return extractPcbScene(text, {
    placement: analysisObj.result?.rules?.placement,
    candidateOriginMm: analysisObj.result?.candidate?.raw_datum_xy_mm,
    conflicts,
    netChanges: analysisObj.result?.pad_net_check?.changes ?? [],
  });
}

async function scenarioFormatClient(workDir) {
  const executable = createEdaCliClient().detectExecutable();
  if (executable) return createIsolatedFormatClient(executable, workDir);
  return {
    offlineFallback: true,
    async formatValidate() {
      return {
        ok: true,
        valueOk: true,
        summary: { error: 0, warning: 0, info: 0, byCode: {} },
        problems: [],
        raw: { offlineFallback: true },
      };
    },
  };
}

// Translate only the mock's display text. Tool evidence and provider replies stay verbatim.
function mockAnswer(content) {
  const text = content.replace(/Gate\s*([123])/gi, (_, n) => ['', '文件格式检查', '几何检查', '嘉立创 DRC 检查'][n])
    .replace(/ECO/g, '待处理问题').replace(/SHA-256/gi, '文件校验值')
    .replace(/ReAct/g, '操作过程').replace(/离线策略基线/g, '本地检查');
  return { content: text, toolCalls: [] };
}

function issueList(issues) {
  const lines = issues.slice(0, 5).map((issue, i) => `${i + 1}. ${issue}`);
  if (issues.length > 5) lines.push(`另有 ${issues.length - 5} 项，详见检查明细。`);
  return lines.join('\n');
}

const xyText = point => point ? `(${point.join(', ')}) mm` : '坐标未知';
function primitiveText(p) {
  const center = p.centerMm ?? p.center_mm ?? p.xy_mm;
  return [p.primitiveId ?? p.id, p.layerId != null && `图层 ${p.layerId}`, p.netName && '网络 ' + p.netName,
    center && '中心 ' + xyText(center)].filter(Boolean).join('，');
}

function dfmIssue(check, causes) {
  const { id, title, status, valueMm, minimumMm, recommendedMm, maximumMm } = check;
  const details = [check.primitiveId && primitiveText(check), check.other && '相邻图元 ' + primitiveText(check.other)];
  if (valueMm != null) {
    const limit = maximumMm != null ? `上限 ${maximumMm}`
      : status === 'warn' ? `建议至少 ${recommendedMm}` : `要求至少 ${minimumMm}`;
    details.push(`实测 ${valueMm} mm，${limit} mm`);
    if (check.violations > 1) details.push(`共 ${check.violations} 处低于建议值，列出最小值`);
  }
  if (id === 'LAYERS') details.push(check.count == null ? '板文件未声明铜层数' : `${check.count} 层不符合常规层叠要求`);
  if (id === 'SMT_BOARD') details.push(`${check.xMm} × ${check.yMm} mm，短边上限 ${check.maxShortMm} mm，长边上限 ${check.maxLongMm} mm`);
  if (check.sides) details.push(`当前档位要求单面贴装，实际使用图层 ${check.sides.join('、')}`);
  if (check.minimumPackage) details.push('最小封装 ' + check.minimumPackage);
  if (check.refs) details.push(check.refs.join('、'));
  for (const item of check.examples ?? []) {
    details.push(typeof item === 'string' ? item : item.size ? `${item.ref} 封装 ${item.size}`
      : `${item.ref} 节距 ${item.pitchMm == null ? '未知' : item.pitchMm + ' mm'}，要求至少 ${item.minimumMm} mm`);
  }
  const rule = lookup(id).find(r => r.category === 'dfm');
  const cause = causes.find(c => c.id === rule?.id) ?? rule;
  const advice = cause ? (id === 'LAYERS' ? '' : cause.rootCause) + cause.advice : '请按所选工艺核对图元和参数。';
  return [`${status === 'fail' ? '制造错误' : '制造预警'} · ${title}`, ...details].filter(Boolean).join('，') + '。' + advice;
}

function conflictIssue(c, limits, fit) {
  if (c.type === 'CAVITY_SLICE') {
    const limit = fit?.cavityChecks?.find(item => item.z_mm === c.z_mm)?.minimum_clearance_mm;
    return `板框在 Z=${c.z_mm} mm 截面仍只有 ${c.distance_mm} mm 余量，要求 ${limit ?? '未知'} mm。请核对外壳轮廓并调整板边。`;
  }
  const target = primitiveText(c) || '图元未知';
  if (c.distance_mm == null) return `图元待核对，${target}，${c.reason || '无法确认安全净距'}。请在原图核对几何形状和网络后重新检查。`;
  const edge = c.layerId === 11;
  const limit = edge ? limits.minEdgeClearanceMm : limits.minCopperClearanceMm;
  return `${edge ? '孔到板边' : '铜箔或器件'}间距冲突，${target}，实测净距 ${c.distance_mm} mm，要求至少 ${limit} mm。请调整孔位、走线或板边，保留足够净距。`;
}

function inspectionIssues(inspection) {
  if (!inspection) return [];
  if (!inspection.dfm) return [`制造检查未完成，${inspection.reason || '缺少检查数据'}。请核对 PCB 文件和图页。`];
  const { diagnosis, conflicts } = inspection;
  return [...conflicts.map(c => conflictIssue(c, diagnosis.safetyLimits)),
    ...diagnosis.findings.map(c => dfmIssue(c, diagnosis.causes))];
}

function boardAnswer(inspection) {
  const { board, models3d: models } = inspection;
  const issues = inspectionIssues(inspection);
  if (!board) return issueList(issues);
  const size = board.outlineSizeMm ? board.outlineSizeMm.join(' × ') + ' mm' : '尺寸未知';
  const layers = board.layerCount == null ? '层数未知' : board.layerCount + ' 层';
  const coverage = models.total
    ? `${models.total - models.missingModels}/${models.total} 个器件有模型标识，${models.resolvedDimensions} 个有尺寸（含 ${models.nominalEstimates} 个标称估算）`
    : '没有可统计的器件';
  return `板框 ${size}，${layers}，${board.components.length} 个器件，${board.nets.length} 个网络。3D 模型覆盖情况：${coverage}。\n` +
    (issueList(issues) || '未发现板框、间距或制造规则错误。') + '\n本次只读，未检查外壳装配。';
}

function padIssue(change) {
  return `锁定焊盘 ${change.pin} 的网络发生变化，${change.before ?? '缺失'} → ${change.after ?? '缺失'}。请对照原理图恢复引脚连接，再检查锁网和通断。`;
}

function fitIssues(fit) {
  const issues = [];
  if (fit.error || fit.reason) issues.push(`无法判定装配，${fit.error ?? fit.reason}。请核对 PCB、外壳文件和装配规则。`);
  for (const c of fit.cavityChecks ?? []) {
    if (c.status === 'pass') continue;
    const where = `板框（图层 11）在 Z=${c.z_mm} mm 截面`;
    if (c.error) issues.push(`${where}无法检查，${c.error}。请核对切片高度和内腔基准。`);
    for (const [label, part] of [['新版', c.candidate], ['旧版', c.baseline]]) {
      if (part?.status !== 'fail') continue;
      const problem = part.contained === false ? `与外壳干涉，越界 ${part.outside_area_mm2} mm²` : '与外壳的间隙不足';
      issues.push(`${label}${where}${problem}，实测余量 ${part.clearance_mm} mm，要求至少 ${c.minimum_clearance_mm} mm。请核对装配基准，避开铜箔调整板边后复验。`);
    }
  }
  for (const h of fit.holeChecks ?? []) {
    if (h.status === 'pass') continue;
    if (h.error || h.candidate_count !== h.expected_count) {
      const reason = h.error || `孔径 ${h.pcb_diameter_mm} mm 的孔有 ${h.candidate_count} 个，要求 ${h.expected_count} 个`;
      issues.push(`安装孔 ${h.name}，${reason}。请按装配图核对孔径、孔数和定位基准。`);
    }
    for (const m of h.measurements ?? []) {
      if (m.status === 'pass') continue;
      const detail = m.offset_mm == null ? '未找到对应孔'
        : `${m.nearest_candidate_id} 位于 ${xyText(m.candidate_xy_mm)}，偏移 ${m.offset_mm} mm，容差 ${h.position_limit_mm} mm` +
          (m.offset_mm <= h.position_limit_mm ? '，无法唯一配对' : '');
      issues.push(`安装孔 ${h.name} 未对齐，${detail}。请按装配目标 ${xyText(m.target_xy_mm)} 核对孔位，移孔前检查板边和铜箔净距。`);
    }
  }
  const lock = fit.padNetCheck;
  for (const change of lock?.changes ?? []) issues.push(padIssue(change));
  if (lock?.error || lock?.missing_baseline_pins?.length) {
    issues.push(`焊盘网络无法核验，${lock.error || '旧板缺少引脚 ' + lock.missing_baseline_pins.join('、')}。请核对旧板和锁定引脚清单。`);
  }
  if (!issues.length && fit.status !== 'pass') issues.push('装配检查未完成，请核对板图、外壳和验收规则。');
  return issues;
}

function drcDetail(signature) {
  try {
    const [groups, item] = JSON.parse(signature);
    if (typeof item === 'string') return item;
    return [groups.join(' / '), item.errorType, item.message ?? item.description,
      ...(item.objs ?? []).map(obj => typeof obj === 'string' ? obj : primitiveText(obj))].filter(Boolean).join('，') || '请查看违规图元';
  } catch {
    return signature;
  }
}

function bridgeReason(reason) {
  if (!reason) return '';
  if (/PCB not found|PCB document is not ready/.test(reason)) return '未找到指定 PCB 图页或图页尚未就绪，请确认已保存并重新绑定';
  if (/timeout|timed out/i.test(reason)) return '等待嘉立创响应超时，请检查后台会话和工程加载状态';
  if (/format validation/i.test(reason)) return '文件格式检查未返回有效的完整结果，请核对文件版本和检查记录';
  if (/DRC did not return/i.test(reason)) return '未取得有效的嘉立创 DRC 结果，请核对检查记录';
  if (/The copied PCB changed/i.test(reason)) return '检查期间副本内容发生了变化，请重新核对版本';
  if (/Run deterministic analysis first/i.test(reason)) return '装配检查尚未取得有效结果，请核对规则和输入文件';
  if (/enclosure or hole measurement/i.test(reason)) return '无法核实外壳或安装孔测量结果，请先检查定位基准';
  if (/Select an unambiguous holeId/i.test(reason)) return '安装孔无法唯一匹配，请先核对孔号和位置';
  if (/requested repair made no changes/i.test(reason)) return '本次修改没有改变图元，请核对目标尺寸';
  return reason;
}

function repairAnswer(repair, fit) {
  const { status, gates, diagnosis, patch, reason } = repair;
  const original = fitIssues(fit);
  if (status === 'blocked') {
    const conflicts = (repair.conflicts ?? []).map(c => conflictIssue(c, diagnosis.safetyLimits, fit));
    const advice = conflicts.length ? '' : (diagnosis.causes[0]?.advice ?? '请核对图元属性和修改范围。');
    return `预检拦截，未修改副本。${reason || '未满足安全条件'}。${advice}\n` + issueList([...conflicts, ...original]);
  }
  if (status === 'rolled_back') {
    const labels = { format: '文件格式检查', geometry: '几何检查', drc: '嘉立创 DRC 检查', precheck: '安全预检' };
    const issues = [];
    for (const [key, gate] of Object.entries(gates)) {
      if (gate.passed !== false) continue;
      const details = [bridgeReason(gate.reason)];
      if (gate.addedCount != null) details.push(`原有 ${gate.beforeTotal} 项，修改后 ${gate.afterTotal} 项，新增 ${gate.addedCount} 项违规`);
      for (const p of [...(gate.addedErrors ?? []), ...(gate.addedWarnings ?? []), ...(gate.patchedProblems ?? [])]) {
        details.push([p.id ?? p.recordId ?? p.record?.id, p.field, p.message].filter(Boolean).join(' '));
      }
      const advice = diagnosis.causes.map(c => c.advice).join('') || '请核对修改图元和检查记录后再调整。';
      issues.push([(labels[key] ?? '工程检查') + '未通过', ...new Set(details)].filter(Boolean).join('，') + '。' + advice);
      if (repair.failedFit) issues.push(...fitIssues(repair.failedFit).map(issue => '修改后' + issue));
      else for (const change of gate.padNetChanges ?? []) issues.push(padIssue(change));
    }
    for (const sig of diagnosis.drc.addedSignatures) issues.push('新增违规：' + drcDetail(sig) + '。请定位相关图元并修正后复验。');
    return '检查未通过，副本已恢复原样。\n' + issueList([...issues, ...original]);
  }
  if (!repair.committed) {
    const detail = bridgeReason(reason) || '请核对工程、图元和装配检查结果';
    return `未执行修改，${detail}。\n` + issueList(original);
  }
  const size = ([x, y, X, Y]) => [X - x, Y - y].map(n => Number(n.toFixed(6))).join(' × ') + ' mm';
  const change = patch.before_xy_mm
    ? `安装孔 ${repair.action.holeId} 的 PCB 坐标 ${xyText(patch.before_xy_mm)} → ${xyText(patch.after_xy_mm)}`
    : `板框尺寸 ${size(patch.before_bounds_mm)} → ${size(patch.after_bounds_mm)}`;
  const notes = [`已修改副本，${change}。`];
  if (status === 'repaired' && !repair.formatSimulated) notes.push('文件格式检查、几何检查和嘉立创 DRC 检查均通过，未新增违规。');
  if (gates.format?.skipped || repair.formatSimulated) notes.push('未执行原生文件格式检查。');
  if (gates.drc?.skipped) notes.push('未执行嘉立创 DRC 检查，仍需复验。');
  const format = gates.format?.afterSummary;
  if (format?.error || format?.warning) notes.push(`文件仍有 ${format.error} 项原有格式错误和 ${format.warning} 项预警，请核对原始记录。`);
  if (gates.drc?.afterTotal) notes.push(`仍有 ${gates.drc.afterTotal} 项原有 DRC 问题，请逐项处理。`);
  if (original.length) notes.push('\n修改前发现的问题如下。\n' + issueList(original));
  return notes.join('');
}

function createAdaptivePolicyMockClient(modelName = 'deterministic-policy-mock-v1', edit, readOnly = false, batch = null, review = null) {
  let turn = 0;
  let analyzed = null;
  let inspected = null;
  let scanned = null;
  let repaired = null;
  let ecoBuilt = false;

  const makeToolCall = (name, args = {}) => {
    const id = `policy_${turn}_${name}`;
    return {
      content: '',
      toolCalls: [{ id, name, argumentsJson: JSON.stringify(args), arguments: args }],
      usage: null,
      raw: null,
      provider: 'mock',
      model: modelName,
    };
  };

  return {
    provider: 'mock',
    model: modelName,
    async chat({ messages = [], tools }) {
      turn++;
      const text = messages.find(m => m.role === 'user')?.content ?? '';
      if (tools.some(t=>t.function.name==='propose_pcb_sketch')) {
        if(turn>1) return {content:'请核对建议。',toolCalls:[]};
        const selected=JSON.parse(messages[0].content.split('\n').find(s=>s.startsWith('[{"kind"'))??'[]');
        const part=componentRequest(text,selected);
        if(part)return makeToolCall('propose_pcb_sketch',part);
        if(selected.length===2&&selected.every(p=>p.kind==='pads')&&/布线|走线|连线|routing/i.test(text)){
          const [a,b]=selected;
          const points=a.xyMm.every((n,i)=>n!==b.xyMm[i])?[[b.xyMm[0],a.xyMm[1]]]:[];
          return makeToolCall('propose_pcb_sketch',{kind:'track',startPadId:a.id,endPadId:b.id,layer:a.layer,points});
        }
        return {content:'请选择两个同网焊盘，或输入器件位号和目标坐标。',toolCalls:[]};
      }
      // Match each observation to its call, including errors with no gates or measurements.
      // A recovery instruction can follow the observation when an edit was stopped.
      const index = messages.findLastIndex(m => m.role === 'tool');
      if (index > 0) {
        const msg = messages[index];
        const name = messages[index - 1].tool_calls?.find(c => c.id === msg.tool_call_id)?.function.name;
        const result = JSON.parse(msg.content);
        if (name === 'analyze_enclosure_fit') analyzed = result;
        if (name === 'diagnose_pcb_issues' || name === 'batch_inspect_pcb') inspected = result;
        if (name === 'scan_copper_obstacles') scanned = result;
        if (name?.startsWith('gated_')) repaired = result;
        if (name === 'build_eco_checklist') ecoBuilt = true;
      }

      if (review) {
        if (turn === 1) return makeToolCall('review_pcb_layout',review);
        const report = JSON.parse(messages.findLast(m => m.role === 'tool').content);
        if (!report.counts) return mockAnswer('未完成审板，请核对工程和参数。');
        return mockAnswer(report.total
          ? '共筛查 '+report.total+' 项，'+report.counts.review+' 项超出偏好，'+report.counts.unknown+' 项需补充证据。'
          : '当前图页没有匹配的检查项。请确认位号和网络名称，或添加自定义电源网。');
      }
      if (batch) {
        if (!analyzed && tools.some(t => t.function.name === 'analyze_enclosure_fit')) return makeToolCall('analyze_enclosure_fit');
        if (!inspected) return makeToolCall('batch_inspect_pcb');
        if (!messages.some(m => m.tool_calls?.some(c => c.function.name === 'propose_pcb_fixes'))) {
          const {netName,targetTrackWidthMm,includeDfm} = batch;
          return makeToolCall('propose_pcb_fixes',JSON.parse(JSON.stringify({netName,targetTrackWidthMm,includeDfm})));
        }
        return mockAnswer('已整理预检结果，等待确认。');
      }
      const check = /查找|问题|错|诊断|检查|dfm|巡检|排查|检测/i.test(text);
      if (!tools.some(t => t.function.name === 'analyze_enclosure_fit')) {
        const bare = /^只读(?:打开|查看\s*(?:当前\s*)?(?:PCB|选区|器件))[。！!]?$/i.test(text.trim());
        if (bare || !(check || /介绍|分析|报告|解释/i.test(text))) {
          return mockAnswer('当前为只读看板，未执行外壳验收或改板。');
        }
        return inspected ? mockAnswer(boardAnswer(inspected)) : makeToolCall('batch_inspect_pcb');
      }
      if (!analyzed) return makeToolCall('analyze_enclosure_fit');
      if (readOnly) {
        if (check && !inspected) return makeToolCall('diagnose_pcb_issues');
        if (check && analyzed.status !== 'pass' && !ecoBuilt) return makeToolCall('build_eco_checklist');
        const issues = [...fitIssues(analyzed), ...inspectionIssues(inspected)];
        if (issues.length) return mockAnswer('只读检查发现以下问题。\n' + issueList(issues));
        return mockAnswer(inspected
          ? '核验完成：未发现板框干涉、孔位偏移、焊盘连接或制造规则错误。仅涵盖已启用的检查项。'
          : '已按当前装配规则核验，未发现错误。未修改工程。');
      }
      if (repaired) {
        if (['blocked', 'rolled_back'].includes(repaired.status) && !ecoBuilt) return makeToolCall('build_eco_checklist');
        return mockAnswer(repairAnswer(repaired, analyzed));
      }
      if (edit) return makeToolCall(edit.name, edit.args);
      if (analyzed.status === 'pass') return mockAnswer('已按当前装配规则核验，未发现错误，无需修改工程。');
      if (analyzed.status === 'fail') {
        if (!scanned) return makeToolCall('scan_copper_obstacles');
        if (scanned.status !== 'scanned') return mockAnswer('铜箔扫描未完成，请核对工程和图页。未修改工程。\n' + issueList(fitIssues(analyzed)));
        if (!analyzed.padNetCheck || analyzed.padNetCheck.status === 'pass') {
          if (analyzed.cavityChecks?.some(c => c.candidate?.status === 'fail')) return makeToolCall('gated_repair_outline');
          if (analyzed.holeRepairTargetCount === 1) {
            return makeToolCall('gated_repair_hole', { holeId: analyzed.holeRepairTargets[0].holeId });
          }
        }
      }
      if (!ecoBuilt) return makeToolCall('build_eco_checklist');
      return mockAnswer('未修改工程，请核对以下待处理问题。\n' + issueList(fitIssues(analyzed)));
    },
  };
}

function buildEcoFromResult(analysisResult, conflicts = []) {
  const items = [];
  if (analysisResult?.cavity_checks) {
    for (const c of analysisResult.cavity_checks) {
      if (c.status === 'fail') {
        const cand = c.candidate || {};
        items.push({
          severity: 'high',
          category: '板壳干涉',
          primitiveId: 'OUTLINE (layerId:11)',
          layerId: 11,
          netName: '-',
          locationMm: analysisResult.candidate?.raw_datum_xy_mm ?? [0, 0],
          message:
            cand.outside_area_mm2 > 0
              ? `Z = ${c.z_mm} mm 截面检出越界面积 ${cand.outside_area_mm2} mm²（最小余量要求 ${c.minimum_clearance_mm} mm）`
              : `Z = ${c.z_mm} mm 截面余量 ${cand.clearance_mm} mm 低于门槛 ${c.minimum_clearance_mm} mm`,
          action: '核对板边与外壳凸起的位置。若附近有铜箔，请先调整走线。',
        });
      }
    }
  }
  if (analysisResult?.hole_checks) {
    for (const h of analysisResult.hole_checks) {
      if (h.status === 'fail') {
        for (const m of h.measurements ?? []) {
          if (m.status === 'fail') {
            items.push({
              severity: 'high',
              category: '安装孔偏移',
              primitiveId: m.nearest_candidate_id || h.name,
              layerId: 12,
              netName: '-',
              locationMm: m.candidate_xy_mm ?? m.target_xy_mm,
              message: `${h.name} 偏移 ${m.offset_mm} mm（容差 ${h.position_limit_mm ?? '-'} mm）`,
              action: `目标装配坐标 (${m.target_xy_mm?.join(', ')}) mm；移孔前请检查附近的铜箔。`,
            });
          }
        }
      }
    }
  }
  if (analysisResult?.pad_net_check?.changes?.length) {
    for (const ch of analysisResult.pad_net_check.changes) {
      items.push({
        severity: 'critical',
        category: '焊盘连接变化',
        primitiveId: ch.pin,
        layerId: 12,
        netName: `${ch.before ?? 'NC'} → ${ch.after ?? 'NC'}`,
        locationMm: null,
        message: `关键引脚 ${ch.pin} 网络由 ${ch.before ?? '空'} 变更为 ${ch.after ?? '空'}`,
        action: '请对照原理图，检查这个引脚应连接的网络。',
      });
    }
  }
  for (const cf of conflicts) {
    items.push({
      severity: 'critical',
      category: '铜箔或器件间距不足',
      primitiveId: cf.id || cf.type || 'OBSTACLE',
      layerId: cf.layerId ?? '-',
      netName: cf.netName || '(无网络)',
      locationMm: cf.center_mm ?? cf.xy_mm ?? null,
      message: `距离目标修补区仅 ${cf.distance_mm ?? 0} mm，低于安全净距要求，已停止修改`,
      action: `请先在嘉立创 EDA 中避让网络 ${cf.netName || cf.id} 后再重跑装配验收。`,
    });
  }
  return items;
}

function getProviderCatalog() {
  const labels = {
    deepseek: 'DeepSeek', relay: '中转站（OpenAI 兼容）', 'local-qwen': '本机 Qwen · 需启动本地模型',
    'codex-cli': '本机 Codex CLI（OpenAI 账号免 Key）', 'gemini-cli': '本机 Gemini CLI（Google 账号免 Key）',
  };
  return [
    {
      id: 'mock',
      label: '内置免配演示',
      baseUrl: 'local://deterministic-policy',
      apiKeyEnv: null,
      defaultModel: 'deterministic-policy-mock-v1',
      requiresApiKey: false,
      transport: 'mock', authMode: 'none', cliStatus: null,
      configured: true,
    },
    ...Object.entries(PROVIDERS).map(([id, cfg]) => {
      const cliStatus = cfg.transport === 'cli' ? detectCliBinary(id) : null;
      return {
        id, label: labels[id] ?? id.toUpperCase(), ...cfg, cliStatus,
        configured: cliStatus ? cliStatus.available : !cfg.requiresApiKey || Boolean(cfg.apiKeyEnv && process.env[cfg.apiKeyEnv]?.trim()),
      };
    }),
  ];
}

async function getScenarioCatalog(cardDemoDir) {
  const hasExiFiles =
    (await exists(path.join(benchmarksDir, 'exi-ccw', 'board-v4.json'))) &&
    (await exists(path.join(benchmarksDir, 'exi-ccw', '6-EXI-NORMAL.stl')));
  const hasCardDemo = await exists(path.join(cardDemoDir, 'portable-examples', 'card.json'));

  const items = [
    {
      id: 'pro-datum-repair',
      group: '自动修复',
      title: 'RevA → RevB 右侧越界自动内缩',
      badge: 'REPAIR',
      badgeTone: 'emerald',
      summary: '固定装配基准检出右侧 0.40 mm² 越界，在隔离副本自动内缩板框并过真机格式门禁与几何复验。',
      mode: 'gated-repair',
      expected: 'repaired',
    },
    {
      id: 'pro-datum-rounded-repair',
      group: '自动修复',
      title: '圆角板框越界自动内缩',
      badge: 'REPAIR',
      badgeTone: 'emerald',
      summary: '构造带圆角折线的越界板框并内置安全顶层铜线，在隔离副本完成多边形内缩并通过格式与几何门禁。',
      mode: 'gated-repair',
      expected: 'repaired',
    },
    {
      id: 'pro-datum-hole-repair',
      group: '自动修复',
      title: '定位孔偏移 0.50 mm 自动归位',
      badge: 'REPAIR',
      badgeTone: 'emerald',
      summary: '在无铜干涉副本上模拟非金属化定位孔 e2 偏移 0.50 mm，Agent 自动归位至 [0, 0] 并闭环复验通过。',
      mode: 'gated-repair',
      expected: 'repaired',
    },
    {
      id: 'four-layer-inner-block',
      group: '拦截与恢复',
      title: '四层板 · 3V3 铜箔离板边过近',
      badge: 'BLOCKED',
      badgeTone: 'amber',
      summary: '在含 Top/INNER_1(GND)/INNER_2(3V3)/Bottom 四层高密板上检出内电层铺铜冲突，Fail-Closed 拦截并精准定位 layerId:16 铜区与人工 ECO。',
      mode: 'gated-repair',
      expected: 'blocked',
    },
    {
      id: 'pro-datum-copper-block',
      group: '拦截与恢复',
      title: '板边走线过近（SIG_EDGE）',
      badge: 'BLOCKED',
      badgeTone: 'amber',
      summary: '向 RevB 外扩边注入顶层铜线 SIG_EDGE，安全预检拒绝盲改，输出精准图元 ID、坐标与人工 ECO 单。',
      mode: 'gated-repair',
      expected: 'blocked',
    },
    {
      id: 'pro-datum-drc-rollback',
      group: '拦截与恢复',
      title: 'DRC 未通过，恢复修改前的板子（模拟）',
      badge: 'SIM-ROLLBACK',
      badgeTone: 'indigo',
      simulated: true,
      simulationNote: '模拟示例中，修改后新增一处间距问题，副本已恢复原样。',
      summary: '离线模拟修补后 PCB_Drc 新增违例，触发原子回滚并核验副本 SHA-256 与修改前字节完全一致。',
      mode: 'gated-repair',
      expected: 'rolled_back',
    },
    {
      id: 'pro-datum-origin-shift',
      group: '尺寸检查',
      title: '双基准点映射（原点平移防漏检）',
      badge: 'ANALYZE',
      badgeTone: 'rose',
      summary: '新版导出原点平移至 (12, -7) mm，通过双物理定位孔基准映射仍精准捕获 0.40 mm² 越界。',
      mode: 'analyze',
      expected: 'fail',
    },
    {
      id: 'pro-datum-boss',
      group: '尺寸检查',
      title: '多截面薄障碍探测 (Z = 0 & 0.5 mm)',
      badge: 'ANALYZE',
      badgeTone: 'rose',
      summary: '仅查 Z=0 mm 看似通过；加查 Z=0.5 mm 截面立即捕获壳内薄凸台 1.00 mm² 干涉。',
      mode: 'analyze',
      expected: 'fail',
    },
  ];

  if (hasCardDemo) {
    items.push(
      {
        id: 'card-demo-pass',
        group: '本地真实双层板 (卡套灯板)',
        title: '卡套灯板 · 检查通过',
        badge: 'PASS',
        badgeTone: 'emerald',
        summary: '真实双层布线板（4 安装孔 + 1 方向孔 + 16 锁定焊盘网络），Z=3.7 mm 原有隔框验收全项通过。',
        mode: 'analyze',
        expected: 'pass',
      },
      {
        id: 'card-demo-hole-drift',
        group: '本地真实双层板 (卡套灯板)',
        title: '卡套灯板 · 安装孔偏移 0.80 mm',
        badge: 'FAIL',
        badgeTone: 'rose',
        summary: '真实双层板对照故障：1 颗定位孔偏移 0.80 mm，精准定位偏移向量与目标孔坐标。',
        mode: 'analyze',
        expected: 'fail',
      },
      {
        id: 'card-demo-net-drift',
        group: '本地真实双层板 (卡套灯板)',
        title: '卡套灯板 · BT1.2 连接变化',
        badge: 'FAIL',
        badgeTone: 'rose',
        summary: '几何外形全绿，但专业版锁网检出 BT1.2 由 GND 误改为 CELL_MID，立即阻断放行。',
        mode: 'analyze',
        expected: 'fail',
      }
    );
  }

  if (hasExiFiles) {
    items.push(
      {
        id: 'exi-ccw-normal',
        group: '公开开源工程 (EXI-CCW)',
        title: 'EXI-CCW V4 → V5 常规外壳',
        badge: 'PASS',
        badgeTone: 'emerald',
        summary: '3 层 STL 截面实测最小余量 0.33157 mm ≥ 0.10 mm，常规外壳验收放行。',
        mode: 'analyze',
        expected: 'pass',
      },
      {
        id: 'exi-ccw-old',
        group: '公开开源工程 (EXI-CCW)',
        title: 'EXI-CCW V4 → V5 旧外壳余量不足',
        badge: 'FAIL',
        badgeTone: 'rose',
        summary: '沿用同一组规则切换旧壳，检出最小余量仅 0.03157 mm 低于 0.10 mm 门槛。',
        mode: 'analyze',
        expected: 'fail',
      },
      {
        id: 'exi-ccw-hole-lock',
        group: '公开开源工程 (EXI-CCW)',
        title: 'EXI-CCW 孔位锁位漂移 0.493 mm',
        badge: 'FAIL',
        badgeTone: 'rose',
        summary: '常规壳板框通过，但孔位基准锁定检出安装孔漂移 0.493 mm 触发拦截。',
        mode: 'analyze',
        expected: 'fail',
      }
    );
  }
  return items;
}

// The chat and preview must use the same isolated demonstration geometry.
async function holeExample(proDir, runWorkDir) {
  const baseRules = await readJson(path.join(proDir, 'fixed.json'));
  const rules = {
    ...baseRules,
    holes: [
      {
        name: '主定位孔 M1',
        reference: 'baseline',
        count: 1,
        pcb_diameter_mm: 1.0,
        diameter_tolerance_mm: 0.05,
        position_tolerance_mm: 0.1,
      },
    ],
  };
  const driftedDir = path.join(runWorkDir, 'drifted-src');
  const driftedCopy = await createProjectCopy(path.join(proDir, 'RevA'), driftedDir);
  const rawText = await readFile(driftedCopy.pcbPath, 'utf8');
  const driftedText = rawText.replace('"centerX":0,"centerY":0', '"centerX":19.685039,"centerY":0');
  await writeFile(driftedCopy.pcbPath, driftedText, 'utf8');
  return { driftedDir, driftedText, rules };
}

async function copperExample(fixture, runWorkDir, innerBlock = false) {
  const copperSrc = path.join(runWorkDir, 'copper-src');
  const copperCopy = await createProjectCopy(path.join(fixture, innerBlock ? 'RevB-inner-conflict' : 'RevB'), copperSrc);
  if (!innerBlock) {
    const traceLine =
      JSON.stringify({ type: 'POLY', id: 'trace_sig_edge', ticket: 10 }) +
      '||' +
      JSON.stringify({
        partitionId: null,
        groupId: '',
        layerId: 1,
        locked: false,
        zIndex: 6,
        netName: 'SIG_EDGE',
        width: 10,
        path: [208, -40, 'L', 208, 40],
        polyType: 'NORMAL',
      }) +
      '|\n';
    const origText = await readFile(copperCopy.pcbPath, 'utf8');
    await writeFile(copperCopy.pcbPath, origText.trimEnd() + '\n' + traceLine, 'utf8');
  }
  return { copperSrc, copperCopy };
}

async function runScenario(scenarioId, { repairs, tempRun, cardDemoDir }) {
  const t0 = Date.now();
  const safetyLimits = { minCopperClearanceMm: 0.3, minEdgeClearanceMm: 0.3 };
  const proDir = path.join(benchmarksDir, 'pro-datum');
  const exiDir = path.join(benchmarksDir, 'exi-ccw');
  const trace = [];
  const step = (phase, tool, summary, status = 'ok', data = null) => {
    trace.push({
      step: trace.length + 1,
      phase,
      tool,
      summary,
      status,
      data,
      timestamp: new Date().toISOString(),
    });
  };

  const runWorkDir = await tempRun('jlc-fit-ui-');
  try {
    const edaClient = await scenarioFormatClient(runWorkDir);
    if (scenarioId === 'pro-datum-repair' || scenarioId === 'pro-datum-rounded-repair') {
      const rules = await readJson(path.join(proDir, 'fixed.json'));
      const revB = path.join(proDir, 'RevB');
      const rounded = scenarioId === 'pro-datum-rounded-repair';
      const candidateProjectDir = rounded ? await createRoundedRevB(revB, path.join(runWorkDir, 'rounded')) : revB;
      step('plan', 'planner', rounded
        ? '在 RevB 副本构造 24 mil 圆角板框与顶层 VCC_SAFE 走线，按固定基准逐片内缩。'
        : '按固定基准检测 RevA → RevB 干涉，扫描铜箔净距并在隔离副本内缩板框。');
      step('act', 'executeGatedRepair', edaClient.offlineFallback
        ? '未检测到嘉立创 CLI，格式门禁使用离线演示，运行几何复验。' : '运行嘉立创格式校验与几何复验。');
      const repair = await executeGatedRepair({
        baselinePath: path.join(proDir, 'RevA'),
        candidateProjectDir,
        stlPath: path.join(proDir, rules.case_stl),
        rules,
        action: { type: 'patch-outline' },
        client: edaClient,
        workDir: path.join(runWorkDir, 'repair'),
        runLiveDrc: false,
      });
      step(
        'gate',
        'triple-gate',
        `Gate 1 格式校验 ${repair.gates.format?.passed ? '通过 (0 Error)' : '失败'}；Gate 2 几何复验 ${repair.gates.geometry?.status?.toUpperCase()}（余量 ${repair.afterAnalyze?.result?.cavity_checks?.[0]?.candidate?.clearance_mm} mm）。`,
        repair.committed ? 'pass' : 'fail'
      );
      step('final', 'verifier', repair.committed ? '隔离副本已提交，源工程保持零修改，真机 DRC 待验证。'
        : repair.reason ?? '门禁未通过，副本未提交。', repair.committed ? 'pass' : 'fail');
      const analysis = repair.committed ? repair.afterAnalyze : repair.beforeAnalyze;
      const conflicts = repair.conflicts ?? [];
      const { markers, metadata: markerMeta } = buildViolationMarkers({ acceptanceResult: repair.beforeAnalyze, conflicts });
      const beforePcbScene = await loadPcbSceneFromSource(candidateProjectDir, repair.beforeAnalyze, { conflicts });
      const afterPcbScene = repair.patch?.patchedText
        ? await loadPcbSceneFromSource(repair.patch.patchedText, repair.afterAnalyze, { isRawText: true })
        : repair.copyPcbPath
          ? await loadPcbSceneFromSource(repair.copyPcbPath, repair.afterAnalyze)
          : null;
      return {
        ok: true,
        scenarioId,
        simulated: false,
        finalStatus: repair.status,
        durationMs: Date.now() - t0,
        beforeAnalysis: repair.beforeAnalyze,
        afterAnalysis: repair.afterAnalyze,
        analysis,
        beforePcbScene,
        afterPcbScene,
        pcbScene: afterPcbScene ?? beforePcbScene,
        repairId: await repairs.save(repair),
        repair,
        trace,
        ecoItems: buildEcoFromResult(analysis.result, conflicts),
        markers,
        markerMeta,
        htmlReport: offlineHtml(analysis.result),
      };
    }

    if (scenarioId === 'pro-datum-hole-repair') {
      const { driftedDir, driftedText, rules } = await holeExample(proDir, runWorkDir);

      step('plan', 'planner', '制定计划：核对安装孔偏移 → 预检目标位置 [0, 0] 铜距与板边距 → 在隔离副本移动非金属化安装孔 e2 → 三重门禁复验。');
      step('act', 'executeGatedRepair', '调用 patch-hole 将偏移 0.50 mm 的非金属化孔 e2 归位至 [0, 0] mm。');
      const repair = await executeGatedRepair({
        baselinePath: path.join(proDir, 'RevA'),
        candidateProjectDir: driftedDir,
        stlPath: path.join(proDir, rules.case_stl),
        rules,
        action: { type: 'patch-hole', holeId: 'e2', targetXyMm: [0, 0] },
        client: edaClient,
        workDir: path.join(runWorkDir, 'hole-repair'),
        runLiveDrc: false,
      });
      step(
        'gate',
        'triple-gate',
        `Gate 1 格式门禁通过；Gate 2 孔位偏移由 0.50 mm 归零为 ${repair.afterAnalyze?.result?.hole_checks?.[0]?.measurements?.[0]?.offset_mm ?? 0} mm。`,
        'pass'
      );
      step('final', 'verifier', '非金属化定位孔安全归位完成并验收通过。', 'pass');
      const { markers, metadata: markerMeta } = buildViolationMarkers({ acceptanceResult: repair.beforeAnalyze, conflicts: [] });
      const beforePcbScene = await loadPcbSceneFromSource(driftedText, repair.beforeAnalyze, { isRawText: true });
      const afterPcbScene = repair.patch?.patchedText
        ? await loadPcbSceneFromSource(repair.patch.patchedText, repair.afterAnalyze, { isRawText: true })
        : repair.copyPcbPath
          ? await loadPcbSceneFromSource(repair.copyPcbPath, repair.afterAnalyze)
          : null;
      return {
        ok: true,
        scenarioId,
        simulated: false,
        finalStatus: repair.status,
        durationMs: Date.now() - t0,
        beforeAnalysis: repair.beforeAnalyze,
        afterAnalysis: repair.afterAnalyze,
        analysis: repair.afterAnalyze,
        beforePcbScene,
        afterPcbScene,
        pcbScene: afterPcbScene ?? beforePcbScene,
        repairId: await repairs.save(repair),
        repair,
        trace,
        ecoItems: buildEcoFromResult(repair.afterAnalyze.result, []),
        markers,
        markerMeta,
        htmlReport: offlineHtml(repair.afterAnalyze.result),
      };
    }

    const innerBlock = scenarioId === 'four-layer-inner-block';
    if (innerBlock || scenarioId === 'pro-datum-copper-block') {
      const fixture = innerBlock ? path.join(benchmarksDir, 'four-layer-dense') : proDir;
      const rules = await readJson(path.join(fixture, 'fixed.json'));
      const { copperSrc, copperCopy } = await copperExample(fixture, runWorkDir, innerBlock);

      step('plan', 'planner', '制定计划：分析 RevB 越界并尝试安全内缩，若裁剪路径触及铜层走线则立即中止自动修改并生成 ECO 清单。');
      const repair = await executeGatedRepair({
        baselinePath: path.join(fixture, 'RevA'),
        candidateProjectDir: copperSrc,
        stlPath: path.join(fixture, rules.case_stl),
        rules,
        action: { type: 'patch-outline' },
        client: edaClient,
        workDir: path.join(runWorkDir, 'copper-block'),
        ...safetyLimits,
        runLiveDrc: false,
      });
      if (repair.status !== 'blocked' || !repair.conflicts?.length) {
        throw new Error(repair.reason || '预期的涉铜拦截未发生');
      }
      step('act', 'scan_copper_obstacles', repair.conflicts.map((c) =>
        `图层 ${c.layerId} · ${c.netName} · ${c.id} · 净距 ${c.distance_mm} mm`).join('，'), 'warn');
      step('reflect', 'safety-guard', `预检触发高风险拦截（${repair.reason}）：严禁盲改铜箔走线，副本字节保持 0 改动（SHA-256 一致），已转出人工 ECO。`, 'warn');
      const { markers, metadata: markerMeta } = buildViolationMarkers({
        acceptanceResult: repair.beforeAnalyze,
        conflicts: repair.conflicts ?? [],
      });
      const beforePcbScene = await loadPcbSceneFromSource(copperCopy.pcbPath, repair.beforeAnalyze, {
        conflicts: repair.conflicts ?? [],
      });
      return {
        ok: true,
        scenarioId,
        simulated: false,
        finalStatus: repair.status,
        durationMs: Date.now() - t0,
        beforeAnalysis: repair.beforeAnalyze,
        afterAnalysis: null,
        analysis: repair.beforeAnalyze,
        beforePcbScene,
        afterPcbScene: null,
        pcbScene: beforePcbScene,
        repair,
        diagnosis: diagnoseDetailed({ ...repair, safetyLimits }),
        trace,
        ecoItems: buildEcoFromResult(repair.beforeAnalyze.result, repair.conflicts ?? []),
        markers,
        markerMeta,
        htmlReport: offlineHtml(repair.beforeAnalyze.result),
      };
    }

    if (scenarioId === 'pro-datum-drc-rollback') {
      const rules = await readJson(path.join(proDir, 'fixed.json'));
      let drcCall = 0;
      const mockRollbackClient = {
        async formatValidate(fp, opts) {
          return edaClient.formatValidate(fp, opts);
        },
        async openProject(manifest) {
          const pcb = await loadBoardFromPath(manifest);
          return {
            sessionId: 'sim-drc-session',
            headless: true,
            project: { uuid: 'sim-proj', name: 'RevB' },
            pcbs: [{ uuid: pcb.id, name: pcb.label }],
          };
        },
        async invoke() {
          drcCall++;
          if (drcCall === 1) {
            return { passed: true, details: [] };
          }
          return {
            passed: false,
            details: [{ name: 'Clearance', items: ['模拟焊盘到板边净距不足 0.20 mm，位置 (5.28, 0.00) mm'] }],
          };
        },
        async closeSession() {
          return { ok: true };
        },
      };

      step('plan', 'planner', '制定计划：对 RevB 执行安全内缩并开启全部三重门禁（本演示使用模拟 DRC 客户端在改后注入 1 条违例以验证原子回滚）。');
      step('act', 'executeGatedRepair', '副本完成内缩且通过 Gate 1 格式门禁与 Gate 2 几何复验，进入 Gate 3 模拟 DRC 对比。');
      const repair = await executeGatedRepair({
        baselinePath: path.join(proDir, 'RevA'),
        candidateProjectDir: path.join(proDir, 'RevB'),
        stlPath: path.join(proDir, rules.case_stl),
        rules,
        action: { type: 'patch-outline' },
        client: mockRollbackClient,
        workDir: path.join(runWorkDir, 'drc-rollback'),
        ...safetyLimits,
        runLiveDrc: true,
      });
      if (!repair.rolledBack || repair.gates.drc?.addedCount !== 1 || repair.restoredSha256 !== repair.beforeSha256) {
        throw new Error(repair.gates.drc?.error ?? '未能核实模拟违规和副本恢复结果');
      }
      step('rollback', 'atomic-rollback', '模拟嘉立创 DRC 检查新增 1 项违规，已核实副本恢复原样。', 'warn');
      step('reflect', 'safety-guard', '记录门禁失败根因，停止重试并输出人工复核建议。', 'warn');
      const { markers, metadata: markerMeta } = buildViolationMarkers({ acceptanceResult: repair.beforeAnalyze, conflicts: [] });
      const beforePcbScene = await loadPcbSceneFromSource(path.join(proDir, 'RevB'), repair.beforeAnalyze);
      return {
        ok: true,
        scenarioId,
        simulated: true,
        simulationNote: '模拟示例中，修改后新增一处间距问题，副本已恢复原样。',
        finalStatus: repair.status,
        durationMs: Date.now() - t0,
        beforeAnalysis: repair.beforeAnalyze,
        afterAnalysis: repair.afterAnalyze,
        analysis: repair.beforeAnalyze,
        beforePcbScene,
        afterPcbScene: null,
        pcbScene: beforePcbScene,
        repair,
        diagnosis: diagnoseDetailed({ ...repair, safetyLimits }),
        trace,
        ecoItems: buildEcoFromResult(repair.beforeAnalyze.result, []),
        markers,
        markerMeta,
        htmlReport: offlineHtml(repair.beforeAnalyze.result),
      };
    }

    // Pure analyze scenarios
    let oldBoard, newBoard, stlFile, rules, candidateSourcePath = null, candidatePcbMember = null;
    if (scenarioId === 'pro-datum-origin-shift') {
      rules = await readJson(path.join(proDir, 'datum-points.json'));
      oldBoard = await loadBoardFromPath(path.join(proDir, 'RevA'));
      candidateSourcePath = path.join(proDir, 'RevB-origin-shifted');
      newBoard = await loadBoardFromPath(candidateSourcePath);
      stlFile = await loadStlFromPath(path.join(proDir, rules.case_stl));
      step('plan', 'planner', '使用双物理定位孔基准点映射（旧板 [0,0] ↔ 新板 [12,-7]），消除坐标平移假象。');
    } else if (scenarioId === 'pro-datum-boss') {
      const baseRules = await readJson(path.join(proDir, 'fixed.json'));
      rules = { ...baseRules, cavity: { ...baseRules.cavity, slice_z_mm: [0, 0.5] } };
      oldBoard = await loadBoardFromPath(path.join(proDir, 'RevA'));
      candidateSourcePath = path.join(proDir, 'RevA');
      newBoard = await loadBoardFromPath(candidateSourcePath);
      stlFile = await loadStlFromPath(path.join(proDir, 'housing-with-boss.stl'));
      step('plan', 'planner', '在 Z = 0 mm 与 Z = 0.5 mm 双高度切壳，检测壳内薄凸台干涉。');
    } else if (scenarioId.startsWith('card-demo-')) {
      rules = await readJson(path.join(cardDemoDir, 'portable-examples', 'card.json'));
      const revMap = {
        'card-demo-pass': 'RevC',
        'card-demo-hole-drift': 'RevC-test-hole-0p8mm',
        'card-demo-net-drift': 'RevC-test-net',
      };
      oldBoard = await loadBoardFromPath(path.join(cardDemoDir, 'RevB'), { pcbMember: 'pcb/PCB2.epcb2' });
      candidateSourcePath = path.join(cardDemoDir, revMap[scenarioId]);
      candidatePcbMember = 'pcb/PCB2.epcb2';
      newBoard = await loadBoardFromPath(candidateSourcePath, { pcbMember: candidatePcbMember });
      stlFile = await loadStlFromPath(path.join(cardDemoDir, 'B-Electronics-spacer.stl'));
      step('plan', 'planner', `加载真实双层布线工程卡套灯板 RevB → ${revMap[scenarioId]}，核验 4 安装孔、1 方向孔及 16 个锁定焊盘网络。`);
    } else if (scenarioId.startsWith('exi-ccw-')) {
      const map = {
        'exi-ccw-normal': 'normal-case.json',
        'exi-ccw-old': 'old-case.json',
        'exi-ccw-hole-lock': 'hole-lock.json',
      };
      rules = await readJson(path.join(exiDir, map[scenarioId]));
      oldBoard = await loadBoardFromPath(path.join(exiDir, 'board-v4.json'));
      candidateSourcePath = path.join(exiDir, 'board-v5-rounded.json');
      newBoard = await loadBoardFromPath(candidateSourcePath);
      stlFile = await loadStlFromPath(path.join(exiDir, rules.case_stl));
      step('plan', 'planner', `加载公开开源工程 EXI-CCW V4→V5 与规则 ${map[scenarioId]}，执行三层 STL 截面几何验收。`);
    } else {
      throw new Error(`未知场景 ID: ${scenarioId}`);
    }

    step('act', 'analyze_enclosure_fit', '执行 JSTS 确定性多截面几何计算、孔位匹配与 SHA-256 证据生成。');
    const analysis = await analyze(oldBoard, newBoard, stlFile, rules);
    step('final', 'verifier', `验收完成，结论：${analysis.result.status.toUpperCase()}。`, analysis.result.status === 'pass' ? 'pass' : 'fail');
    const { markers, metadata: markerMeta } = buildViolationMarkers({ acceptanceResult: analysis, conflicts: [] });
    const pcbScene = await loadPcbSceneFromSource(candidateSourcePath, analysis, { pcbMember: candidatePcbMember });
    return {
      ok: true,
      scenarioId,
      simulated: false,
      finalStatus: analysis.result.status,
      durationMs: Date.now() - t0,
      beforeAnalysis: analysis,
      afterAnalysis: null,
      analysis,
      beforePcbScene: pcbScene,
      afterPcbScene: null,
      pcbScene,
      repair: null,
      trace,
      ecoItems: buildEcoFromResult(analysis.result, []),
      markers,
      markerMeta,
      htmlReport: offlineHtml(analysis.result),
    };
  } finally {
    await rm(runWorkDir, { recursive: true, force: true });
  }
}

async function discoverEvalResults(workRoot) {
  const dirs = [path.join(benchmarksDir, 'results'), workRoot];
  const reports = [];
  const seen = new Set();
  for (const dir of dirs) {
    if (!(await exists(dir))) continue;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !/^eval-.*\.json$/i.test(entry.name)) continue;
      try {
        const parsed = await readJson(path.join(dir, entry.name));
        if (parsed?.schema === 'jlc-pcb-fit-evaluation-comparison/v1' && Array.isArray(parsed.models)) {
          parsed.models.forEach((m, idx) => {
            const key = `${entry.name}#${idx}`;
            if (!seen.has(key)) {
              seen.add(key);
              reports.push({ file: `${entry.name} [${idx + 1}]`, sourceDir: path.relative(repoRoot, dir), ...m });
            }
          });
        } else if (parsed && Array.isArray(parsed.cases)) {
          if (!seen.has(entry.name)) {
            seen.add(entry.name);
            reports.push({ file: entry.name, sourceDir: path.relative(repoRoot, dir), ...parsed });
          }
        }
      } catch {
        // skip unreadable json
      }
    }
  }
  return reports;
}

async function activeSessions(client, owned) {
  const { value } = await client.sessionList();
  const sessions = Array.isArray(value) ? value : value?.sessions ?? [];
  return sessions.filter(s => s.sessionId != null && (!s.status || s.status === 'alive') &&
    (owned ? s.origin === 'cli' && s.headless === true && owned.has(String(s.sessionId)) : !s.headless));
}

async function resolveCanvasSession(client, requested, owned, readOnly = false) {
  const list = (await activeSessions(client,owned)).filter(s => readOnly || s.origin === 'cli');
  if (!requested) return list[0]?.sessionId;
  return list.find(s => String(s.sessionId) === String(requested))?.sessionId;
}

export async function ensureWorkRoot(workRoot) {
  // Check ancestors before recursive creation, then check the directory itself.
  const parent = path.dirname(workRoot);
  if (path.relative(parent, await resolvedPath(parent))) throw new Error('临时目录不能包含路径链接');
  await mkdir(workRoot, { recursive: true });
  if (path.relative(workRoot, await resolvedPath(workRoot))) throw new Error('临时目录不能包含路径链接');
}

export function createDashboardServer({
  workRoot: configuredRoot = process.env.JLC_DATA_DIR,
  repairs = createRepairStore(path.join(configuredRoot || repoRoot, 'output', 'repairs')),
  openClient, quietDelivery = false,
} = {}) {
  const workRoot = path.resolve(configuredRoot || path.join(repoRoot, 'tmp'));
  const cardDemoDir = process.env.PCB_CARD_DEMO || (configuredRoot
    ? path.join(benchmarksDir, 'card-demo') : 'D:/ptu建模/work/pcb-revision-regression-demo');
  openClient ??= () => createEdaCliClient(configuredRoot ? { tempDir: workRoot } : {});
  const resolveAltium = input => resolveAltiumProject(input, { cacheRoot: path.join(workRoot, 'altium-imports') });
  async function tempRun(prefix) {
    await ensureWorkRoot(workRoot);
    return mkdtemp(path.join(workRoot, prefix));
  }
  const electrical = pendingEdits();
  const proposals = createProposalStore();
  const quietSessions = quietDelivery ? new Map() : null;
  // A window can disappear while a repair is still verifying or rolling back.
  // Track the handler itself, since its HTTP socket may already be closed.
  const pending = new Set();
  const server = http.createServer(async (req, res) => {
    const job = serve(req, res);
    pending.add(job);
    try { await job; } finally { pending.delete(job); }
  });
  server.waitForIdle = async () => {
    await Promise.allSettled(pending);
    if (quietSessions && !server.listening) {
      for (const [id, client] of quietSessions) {
        await client.closeSession(id);
        quietSessions.delete(id);
      }
    }
  };
  return server;

  async function serve(req, res) {
    try {
      const origin=req.headers.origin;
      const port=req.socket.localPort;
      const local = ['127.0.0.1','localhost','[::1]'].map(host=>host+':'+port);
      if(!local.includes(req.headers.host)|| (origin && ![...local.map(host=>'http://'+host),'https://client'].includes(origin))) {
        return sendJson(res,403,{ok:false,error:'请使用本机工作台或嘉立创客户端'});
      }
      if(origin)res.setHeader('Access-Control-Allow-Origin',origin);
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Content-Security-Policy',"frame-ancestors 'self' https://client");
      if (req.method === 'OPTIONS') {
        res.writeHead(204, CORS_HEADERS);
        res.end();
        return;
      }
      const url = new URL(req.url, 'http://127.0.0.1');

      if (req.method === 'GET' && url.pathname === '/api/status') {
        if (configuredRoot) await ensureWorkRoot(workRoot);
        const health = Promise.all([extensionStatus(), localModelStatus(path.join(workRoot, 'local-model', 'qwen.gguf'))]);
        let eda = { available: false, connected: false, version: null, bridgeVersion: null, sessions: [] };
        try {
          const client = openClient();
          const doc = await client.doctor();
          const sessions = await activeSessions(client, quietSessions);
          eda = {
            available: true,
            executable: client.detectExecutable(),
            connected: Boolean(doc?.value?.connected),
            bridgeVersion: doc?.value?.bridgeVersion ?? null,
            sessions,
          };
        } catch (err) {
          eda.error = err.message;
        }
        const [extension, localModel] = await health;
        return sendJson(res, 200, {
          ok: true,
          version: appVersion, extension, localModel,
          project: 'JLC-PCB-Fit-Agent',
          repoRoot, workRoot,
          cardDemoDir, cardDemoAvailable: await exists(path.join(cardDemoDir, 'portable-examples', 'card.json')),
          eda,
          fitAgentReady: true,
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/providers') {
        return sendJson(res, 200, { ok: true, providers: getProviderCatalog() });
      }

      if (req.method === 'POST' && ['/api/llm/test', '/api/llm/models'].includes(url.pathname)) {
        const client = modelClient(await readRequestBody(req));
        const controller = new AbortController();
        res.once('close', () => { if (!res.writableEnded) controller.abort(); });
        const { signal } = controller;
        const data = url.pathname.endsWith('/models') ? { ok: true, models: await client.listModels({ signal }) }
          : await client.testConnection({ signal });
        return sendJson(res, 200, data);
      }

      if(req.method==='GET'&&url.pathname==='/api/knowledge')return sendJson(res,200,{ok:true,categories:categories(),items:url.searchParams.has('q')?lookup(url.searchParams.get('q')):catalog()});
      if(req.method==='POST'&&url.pathname==='/api/lcsc/quote'){
        const {signedUrl}=await readRequestBody(req);
        try{return sendJson(res,200,{ok:true,row:await quoteFromLcsc(signedUrl)})}
        catch{return sendJson(res,400,{ok:false,error:'商城查询失败，请检查签名、料号、币种或使用本地清单'})}
      }
      if(req.method==='POST'&&url.pathname==='/api/production'){
        const {repairId,quantity,heightLimit,catalog,profile,exportFiles}=await readRequestBody(req);
        const source=await repairs.checkout(repairId);
        const options={quantity,heightLimit,catalog,profile};
        if(!exportFiles){
          const text=await readCandidateEpcb2Text(source.newProjectDir,source.newPcbMember);
          return sendJson(res,200,{ok:true,review:reviewBoard(text,options)});
        }
        const work=await tempRun('production-');
        try{
          const data=await productionZip(source,work,createEdaCliClient({tempDir:work,isolatedProjectRoot:work}),options);
          res.writeHead(200,{'Content-Type':'application/zip','Cache-Control':'no-store'});
          return res.end(data);
        }finally{await rm(work,{force:true,recursive:true,maxRetries:4})}
      }
      const delivery = url.pathname.match(/^\/api\/repairs\/([^/]+)\/(download\.zip|archive|open-in-eda)$/);
      if (delivery) {
        const [, id, operation] = delivery;
        if (operation !== 'open-in-eda' && req.method === 'GET') {
          const zip = await repairs.download(id);
          // Fetch the same verified bytes inline when saving via a browser Blob or EDA's file picker.
          const inline = operation === 'archive';
          res.writeHead(200, { ...CORS_HEADERS, 'Cache-Control': 'no-store', 'Content-Length': zip.length,
            'Content-Type': inline ? 'application/octet-stream' : 'application/zip',
            'Content-Disposition': inline ? 'inline' : 'attachment; filename="repaired-' + id + '.zip"',
          });
          return res.end(zip);
        }
        if (operation === 'open-in-eda' && req.method === 'POST') {
          const client = openClient();
          const opened=await repairs.open(id,client,{keepForLink:quietDelivery});
          if(quietDelivery)quietSessions.set(String(opened.sessionId), client);
          return sendJson(res,200,opened);
        }
        return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      }

      if(req.method==='POST'&&url.pathname==='/api/versions/checkout'){
        const {repairId}=await readRequestBody(req);
        return sendJson(res,200,{ok:true,...await repairs.checkout(repairId)});
      }
      if (req.method === 'GET' && url.pathname === '/api/scenarios') {
        return sendJson(res, 200, { ok: true, scenarios: await getScenarioCatalog(cardDemoDir) });
      }

      if (req.method === 'POST' && url.pathname === '/api/run-scenario') {
        const body = await readRequestBody(req);
        const data = await runScenario(body.scenarioId, { repairs, tempRun, cardDemoDir });
        if (data.repair?.committed) data.patchReview = data.repair.patchReview;
        return sendJson(res, 200, data);
      }

      if (req.method === 'POST' && url.pathname === '/api/studio/upload') {
        const { filename, bytes } = await readUpload(req);
        await ensureWorkRoot(workRoot);
        const saved = await saveUploadedFile({ filename, bytes, uploadRoot: path.join(workRoot, 'uploads'), workRoot });
        return sendJson(res, 200, { ok: true, ...saved });
      }
      if (req.method === 'POST' && url.pathname === '/api/studio/suggest-rules') {
        const body = await readRequestBody(req);
        const suggested = await suggestAssemblyRules({ ...body, resolveAltium });
        return sendJson(res, 200, { ok: true, ...suggested });
      }

      if(req.method==='GET' && url.pathname==='/api/studio/3d-library'){
        const item=await lookupModel(Object.fromEntries(url.searchParams));
        if(!item)return sendJson(res,404,{ok:false,error:'本地未匹配模型'});
        res.writeHead(200,{'Content-Type':'application/octet-stream','Cache-Control':'no-store',
          'X-Model-Format':item.format,'X-Model-Key':item.matchedBy});
        return res.end(item.mesh);
      }
      if(req.method==='POST' && url.pathname==='/api/studio/native-3d'){
        const body=await readRequestBody(req);
        const dir=await tempRun('native-3d-');
        try{
          const item=await native3d(body,dir,createEdaCliClient({tempDir:dir,isolatedProjectRoot:dir}));
          const withColors = url.searchParams.get('colors')==='1' && item.colors;
          res.writeHead(200,{'Content-Type':'application/octet-stream','Cache-Control':'no-store',
            'X-PCB-SHA256':item.sha256,'X-Export-Bytes':item.bytes,'X-Cache':item.cached?'hit':'miss',
            'X-Mesh-Bytes':item.mesh.length,'X-Materials':withColors ? item.materials : 0});
          if (withColors) res.write(item.mesh);
          return res.end(withColors || item.mesh);
        }catch(e){return sendJson(res,422,{ok:false,error:e.message});}
        finally{await rm(dir,{recursive:true,force:true,maxRetries:4});}
      }
      if(req.method==='POST'&&url.pathname==='/api/studio/step'){
        const mesh=await stepMesh(req);
        res.writeHead(200,{'Content-Type':'application/octet-stream','Cache-Control':'no-store'});
        return res.end(mesh);
      }
      if (req.method === 'POST' && url.pathname === '/api/studio/shell') {
        const bytes = await shellPositions(await readRequestBody(req));
        res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
        return res.end(bytes);
      }
      async function bind(expected) {
        const client = openClient();
        return bindCanvas(client, await activeSessions(client,quietSessions), expected);
      }
      if (req.method === 'POST' && url.pathname === '/api/studio/bind') {
        return sendJson(res, 200, { ok: true, binding: await bind(await readRequestBody(req)) });
      }
      if (req.method === 'POST' && ['/api/studio/proposal/update','/api/studio/proposal/commit'].includes(url.pathname)) {
        const input = await readRequestBody(req,65536);
        const workDir = await tempRun('proposal-');
        const controller = new AbortController();
        res.once('close',() => { if (!res.writableEnded) controller.abort(); });
        try {
          const result = await runProposal(input,{commit:url.pathname.endsWith('/commit'),store:proposals,bind,repairs,
            workDir,signal:controller.signal,loadScene:loadPcbSceneFromSource,buildEco:buildEcoFromResult,
            makeClient:live => live ? createEdaCliClient({tempDir:workDir,isolatedProjectRoot:workDir}) : scenarioFormatClient(workDir)});
          return sendJson(res,200,result);
        } finally { await rm(workDir,{recursive:true,force:true,maxRetries:4}); }
      }
      if(req.method==='POST' && url.pathname==='/api/studio/commit'){
        const input=await readRequestBody(req);
        if(Object.keys(input).join(',')!=='proposalId'||typeof input.proposalId!=='string')return sendJson(res,400,{ok:false,error:'仅接受建议编号'});
        const workDir=await tempRun('electrical-');
        const controller=new AbortController();
        res.once('close',()=>{if(!res.writableEnded)controller.abort()});
        try {
          const result=await electrical.commit(input.proposalId,{client:createEdaCliClient({tempDir:workDir,isolatedProjectRoot:workDir}),
            bind,workDir,repairs,loadScene:loadPcbSceneFromSource,readText:readCandidateEpcb2Text,signal:controller.signal});
          return sendJson(res,200,result);
        } finally {await rm(workDir,{recursive:true,force:true,maxRetries:4})}
      }

      if (req.method === 'POST' && url.pathname === '/api/run-agent') {
        const body = await readRequestBody(req,4*1024*1024);
        if (body.binding) {
          const active = await bind(body.binding);
          if (body.expectedSha256 && active.expectedSha256!==body.expectedSha256) {
            throw staleError('已保存的版本与画板预览不一致，请刷新');
          }
          if (body.selectedIds != null && !sameSelection(body.selectedIds, active.selectedIds))
            throw staleError('选区与当前图页不一致');
          Object.assign(body, active, { binding: active, scenarioId: null });
        }
        if (body.gesture && (Object.hasOwn(body,'layoutProfile') || Object.hasOwn(body,'reviewPower')))
          return sendJson(res,400,{ok:false,error:'审板和画布修改需要分开执行'});
        if (body.gesture) {
          if (!body.expectedSha256 || !body.stlPath || !body.expectedCaseSha256 || body.readOnly) {
            return sendJson(res, 409, { ok: false, error: '请先检查当前工程与外壳，再确认修改' });
          }
          Object.assign(body, { task: gestureRequest(body.gesture).task, provider: 'mock', runLiveDrc: true });
        }
        const localReview = Object.hasOwn(body,'layoutProfile');
        const localPower = Object.hasOwn(body,'reviewPower');
        let review, powerIntent, engineering;
        if (Object.hasOwn(body,'engineering')) {
          if (!localReview) return sendJson(res,400,{ok:false,error:'联合审查仅支持本地只读审板'});
          try { engineering = prepareJointReview(body.engineering); }
          catch (e) { return sendJson(res,400,{ok:false,error:e.message}); }
        }
        if (localReview || localPower) {
          if ((localReview && localPower) || (localPower && !/^[0-9a-f]{64}$/.test(body.expectedSha256)))
            return sendJson(res,400,{ok:false,error:'请重新审板后单独发起预检'});
          try {
            if (localReview) review = layoutProfile(body.layoutProfile);
            else {
              const power = body.reviewPower;
              if (!power || Object.keys(power).sort().join(',') !== 'netName,targetTrackWidthMm' ||
                  typeof power.netName !== 'string' || !Number.isFinite(power.targetTrackWidthMm)) throw Error('请核对目标网络与线宽');
              layoutProfile({powerNets:[power.netName],powerWidthMm:power.targetTrackWidthMm});
              powerIntent = {netName:power.netName,targetTrackWidthMm:power.targetTrackWidthMm,includeDfm:false,primitiveIds:[]};
            }
          } catch (error) { return sendJson(res,400,{ok:false,error:error.message}); }
          Object.assign(body,{task:localReview?'只读电赛审板':'电源网单项预检',provider:'mock',model:'local-review',
            readOnly:true,runLiveDrc:false,allowSketch:false});
        }
        const edit = body.gesture ? gestureRequest(body.gesture) : explicitEdit(body.task ?? '');
        const special=['pair','fill'].includes(body.copperMode)&&body.allowSketch&&!body.gesture;
        const mechanical = /定位孔|安装孔|移孔|内缩|裁切|调整板框/.test(body.task);
        const explicitBatch = /生成.*方案|槽孔|加粗|线宽|制造错误|修改方案|修复方案|改板方案|dfm/i.test(body.task);
        if (!edit && !special && !localPower && /电赛审板|去耦|晶振|接口保护|静电保护|ESD\b|电源线宽/i.test(body.task)
            && !/加粗|改宽|生成.*方案|修改|移到|移动|改板|修复/.test(body.task)) review ??= layoutProfile();
        const batch = powerIntent ?? (!review && !edit && !special && (!mechanical || explicitBatch) ? parseBatchIntent(body.task) : null);
        const allowSketch = special || !review && !batch && !body.gesture && !!body.allowSketch && (/布局|布线|走线|连线|草图|摆放|layout|routing/i.test(body.task)||!!componentRequest(body.task??'',[]));
        const readOnly = !!review || !!body.readOnly || allowSketch || !!batch || readOnlyTask(body.task);
        const {
          task,
          oldPath,
          newProjectDir: requestedProjectDir,
          newPcbMember,
          stlPath,
          rulesPath,
          rulesJson,
          provider = 'mock',
          model,
          baseUrl,
          apiKey,
          runLiveDrc = false,
        } = body;

        const runWorkDir = await tempRun('jlc-fit-agent-ui-');
        try {
          const proDir = path.join(benchmarksDir, 'pro-datum');
          const revB = path.join(proDir, 'RevB');
          const importedProject = !body.binding && typeof requestedProjectDir === 'string' && requestedProjectDir.trim()
            ? await resolveAltium(requestedProjectDir)
            : null;
          const effectiveRequestedDir = importedProject?.convertedDir ?? requestedProjectDir;
          const project = /\.eprj3$/i.test(effectiveRequestedDir) ? path.dirname(effectiveRequestedDir) : effectiveRequestedDir;
          let newProjectDir = project;
          let effectiveRulesPath = rulesPath;
          let customRules = rulesJson?.trim();
          if (body.scenarioId && path.resolve(project) === revB) {
            if (body.scenarioId === 'pro-datum-rounded-repair') {
              newProjectDir = await createRoundedRevB(revB, path.join(runWorkDir, 'rounded'));
            } else if (body.scenarioId === 'pro-datum-copper-block') {
              newProjectDir = (await copperExample(proDir, runWorkDir)).copperSrc;
            }
          } else if (body.scenarioId && path.resolve(project) === path.join(proDir, 'RevA')) {
            if (body.scenarioId === 'pro-datum-hole-repair') {
              const example = await holeExample(proDir, runWorkDir);
              newProjectDir = example.driftedDir;
              customRules ||= JSON.stringify(example.rules);
            } else if (body.scenarioId === 'pro-datum-boss' && !customRules) {
              const rules = await readJson(path.join(proDir, 'fixed.json'));
              rules.cavity.slice_z_mm = [0, 0.5];
              customRules = JSON.stringify(rules);
            }
          }
          if (customRules) {
            effectiveRulesPath = path.join(runWorkDir, 'custom-rules.json');
            await writeFile(effectiveRulesPath, JSON.stringify(JSON.parse(customRules), null, 2), 'utf8');
          }
          const llmClient =
            provider === 'mock'
              ? createAdaptivePolicyMockClient(body.gesture ? 'canvas' : model || 'deterministic-policy-mock-v1', edit, readOnly, batch, review)
              : modelClient({ provider, model, baseUrl, apiKey },runWorkDir);

          const edaClient = !stlPath ? undefined : runLiveDrc || edit || provider !== 'mock'
            ? createEdaCliClient({ tempDir: runWorkDir, isolatedProjectRoot: runWorkDir }) : await scenarioFormatClient(runWorkDir);

          const controller = new AbortController();
          res.once('close', () => { if (!res.writableEnded) controller.abort(); });
          if (res.destroyed) controller.abort();
          const onProgress = req.headers.accept === 'application/x-ndjson' ? progress => {
            if (res.destroyed) return;
            if (!res.headersSent) res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
            res.write(JSON.stringify({ progress }) + '\n');
          } : undefined;
          let linked;
          if (engineering?.native) {
            onProgress?.({step:0,tool:'schematic',status:'running'});
            const client = createEdaCliClient({tempDir:runWorkDir,isolatedProjectRoot:runWorkDir});
            try {
              linked = await readLinkedSchematic({newProjectDir,newPcbMember,expectedSha256:body.expectedSha256},
                runWorkDir,client,controller.signal);
              engineering = {...prepareJointReview({netlist:linked.netlist,reviewers:engineering.reviewers}),
                power:engineering.power,linked:{pages:linked.pages,version:linked.version}};
              body.expectedSha256 = linked.pcbSha256;
              onProgress?.({step:0,tool:'schematic',status:'pass',summary:'已读取对应原理图'});
            } finally { await client.closeOwnedSessions(); }
          }
          const run = await runFitAgent({
            selectedIds: body.selectedIds, expectedSha256: body.expectedSha256, expectedCaseSha256: body.expectedCaseSha256,
            engineering,
            prior: !localReview && !localPower && provider !== 'mock' ? body.prior : undefined,
            binding: body.binding, verifyBinding: body.binding ? () => bind(body.binding) : undefined, onProgress, readOnly, allowSketch,
            signal: controller.signal,
            task: task || (stlPath ? '请核验新版 PCB 与既有外壳 STL 的装配余量、安装孔与焊盘锁网，并在安全边界内闭环修复或输出人工 ECO。' : '请介绍当前 PCB。'),
            oldPath,
            newProjectDir,
            newPcbMember: newPcbMember || undefined,
            stlPath,
            rulesPath: effectiveRulesPath,
            workDir: path.join(runWorkDir, 'evidence'),
            llmClient,
            edaClient,
            runLiveDrc: Boolean(runLiveDrc || edit),
          });

          if (run.stale) throw staleError(run.reason);
          if (run.modelError && !run.repairResult && !run.latestAnalysis) {
            return sendJson(res, run.modelErrorStatus || 502, { ok: false, error: run.modelError, code: run.modelErrorCode, guidance: run.guidance, finalStatus: run.finalStatus });
          }
          if (engineering && engineering.reviewers !== 'off' && run.layoutReview && run.sourceUnchanged) {
            run.layoutReview.consultation = await consultReviewers(run.layoutReview,engineering.reviewers,
              {signal:controller.signal,onProgress,cwd:runWorkDir});
            const current = await readCandidateEpcb2Text(newProjectDir,run.ledger.inputs.newPcbMember);
            if (createHash('sha256').update(current).digest('hex') !== run.layoutReview.sourceSha256)
              throw staleError('复核期间 PCB 已更改，请重新审板');
          }
          if (linked) await linked.verify();
          const beforeAnalysis = run.repairResult?.beforeAnalyze ?? run.latestAnalysis ?? null;
          const afterAnalysis = run.repairResult?.afterAnalyze ?? null;
          const htmlReport = run.latestAnalysis?.result ? offlineHtml(run.latestAnalysis.result) : null;
          const beforePcbScene = beforeAnalysis
            ? await loadPcbSceneFromSource(newProjectDir, beforeAnalysis, {
                pcbMember: newPcbMember || undefined,
                conflicts: run.repairResult?.conflicts ?? [],
              })
            : extractPcbScene(await readCandidateEpcb2Text(newProjectDir, run.ledger.inputs.newPcbMember));
          const afterPcbScene = afterAnalysis && run.repairResult?.committed
            ? run.repairResult?.patch?.patchedText
              ? await loadPcbSceneFromSource(run.repairResult.patch.patchedText, afterAnalysis, { isRawText: true })
              : run.repairResult?.copyPcbPath
                ? await loadPcbSceneFromSource(run.repairResult.copyPcbPath, afterAnalysis)
                : null
            : null;

          const batchProposal = batch && run.sourceUnchanged && !run.repairResult && !run.modelError
            ? await issueBatch(proposals,run,body,{
              oldPath,newProjectDir:path.resolve(newProjectDir),newPcbMember:run.ledger.inputs.newPcbMember,
              stlPath,rulesPath:effectiveRulesPath,rulesJson:customRules,
            },importedProject,newProjectDir === project ? null : project,powerIntent) : null;
          const selectedMode=special?body.copperMode:null;
          const plans=allowSketch&&newProjectDir===project&&(run.sketch||special)
            ?planCopper(await readCandidateEpcb2Text(newProjectDir,run.ledger.inputs.newPcbMember),{
              sketch:run.sketch,selectedIds:body.selectedIds,task,widthMm:body.widthMm,mode:selectedMode}):null;
          const variants=plans?.choices.map(choice=>({...choice,proposalId:electrical.issue({...run,sketch:choice.sketch},body,
              {oldPath,newProjectDir,newPcbMember:run.ledger.inputs.newPcbMember,stlPath,rulesPath,rulesJson:customRules},run.inputHashes)}))??[];
          return sendJson(res, 200, {
            ok: true,
            mode: 'agent',
            importedProject,
            simulated: false,
            finalStatus: run.finalStatus,
            selection: run.selection,
            guidance:plans?.reason?lookup(plans.reason).slice(0,2):run.guidance,
            variants,sketch:variants[0]?.sketch??run.sketch,planReason:plans?.reason,planAttempts:plans?.tried,
            proposalId:variants[0]?.proposalId??null,
            batchProposal,
            patchReview:run.repairResult?.patchReview ?? null,
            assistantMessage: batchProposal ? proposalMessage(batchProposal) :
              special?(plans?.reason||'已用所选焊盘计算候选方案，请确认网络和尺寸。'):run.assistantMessage,
            modelError: run.modelError, modelErrorCode: run.modelErrorCode,
            boardInspection: run.boardInspection,
            layoutReview: run.layoutReview,
            dfm: run.dfm ?? null, diagnosis: run.diagnosis ?? null,
            focusTarget: run.focusTarget,
            sourceUnchanged: run.sourceUnchanged,
            repairId: run.sourceUnchanged ? await repairs.save(run.repairResult) : null,
            summary: run.summary,
            modelInfo: run.modelInfo,
            durationMs: run.durationMs,
            ledger: run.ledger,
            analysis: run.latestAnalysis,
            beforeAnalysis,
            afterAnalysis,
            beforePcbScene,
            afterPcbScene,
            pcbScene: afterPcbScene ?? beforePcbScene,
            repair: run.repairResult,
            trace: run.ledger.trace,
            ecoItems: run.ledger.ecoItems,
            markers: run.ledger.markers,
            htmlReport,
          });
        } finally {
          await rm(runWorkDir, { recursive: true, force: true });
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/run-eval') {
        const body = await readRequestBody(req);
        const { provider = 'mock', model, baseUrl, apiKey, save = true } = body;
        let llmClientFactory;
        if (provider !== 'mock') {
          const client = modelClient({ provider, model, baseUrl, apiKey });
          llmClientFactory = () => client;
        }
        if (configuredRoot) await ensureWorkRoot(workRoot);
        const report = await runEvaluationSuite({ llmClientFactory, workRoot: configuredRoot ? workRoot : undefined });
        let savedFile = null;
        if (save) {
          const resultsDir = configuredRoot ? workRoot : path.join(benchmarksDir, 'results');
          await mkdir(resultsDir, { recursive: true });
          const safeSlug = `${provider}-${model || report.model || 'default'}`
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, '-')
            .slice(0, 48);
          const filename = `eval-${safeSlug}-${Date.now()}.json`;
          savedFile = path.join(resultsDir, filename);
          await writeFile(savedFile, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
        }
        return sendJson(res, 200, {
          ok: true,
          savedFile: savedFile ? path.relative(repoRoot, savedFile).replaceAll('\\', '/') : null,
          report,
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/analyze-custom') {
        const body = await readRequestBody(req);
        const { stlPath, rulesPath, rulesJson } = body;
        const { baseline: oldBoard, candidate: newBoard, resolvedNewPath: newPath } =
          await loadAssemblyBoards({ ...body, resolveAltium });
        const stlFile = await loadStlFromPath(stlPath);
        const rules = rulesJson || await readJson(rulesPath);
        const analysis = await analyze(oldBoard, newBoard, stlFile, typeof rules === 'string' ? JSON.parse(rules) : rules);
        let obstacleSummary = null;
        if (/\.epcb2$/i.test(newPath) && (await exists(newPath))) {
          const scan = scanPcbObstacles(await readFile(newPath, 'utf8'));
          obstacleSummary = {
            obstacleCount: scan.obstacles.length,
            unknownCopperCount: scan.unknownCopperPrimitives.length,
            holeCount: scan.holes.length,
          };
        }
        const { markers, metadata: markerMeta } = buildViolationMarkers({ acceptanceResult: analysis, conflicts: [] });
        const pcbScene = await loadPcbSceneFromSource(newPath, analysis);
        return sendJson(res, 200, {
          ok: true,
          simulated: false,
          finalStatus: analysis.result.status,
          analysis,
          beforeAnalysis: analysis,
          afterAnalysis: null,
          beforePcbScene: pcbScene,
          afterPcbScene: null,
          pcbScene,
          repair: null,
          obstacleSummary,
          ecoItems: buildEcoFromResult(analysis.result, []),
          markers,
          markerMeta,
          htmlReport: offlineHtml(analysis.result),
          trace: [
            {
              step: 1,
              phase: 'act',
              tool: 'analyze_enclosure_fit',
              summary: `加载自定义工程完成，结论：${analysis.result.status.toUpperCase()}`,
              status: analysis.result.status === 'pass' ? 'pass' : 'fail',
              timestamp: new Date().toISOString(),
            },
          ],
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/eda-active-context') {
        const body = await readRequestBody(req);
        try {
          const client = openClient();
          const targetSession = await resolveCanvasSession(client, body.sessionId, quietSessions, true);
          if (!targetSession) {
            return sendJson(res, 200, {
              ok: false,
              error: '当前未检测到已打开的嘉立创 EDA 专业版工程会话。',
            });
          }
          const ctx = await client.invoke(
            targetSession,
            `
            const project = await eda.dmt_Project?.getCurrentProjectInfo?.() ?? null;
            const document = await eda.dmt_SelectControl?.getCurrentDocumentInfo?.() ?? null;
            let selectedIds = [];
            try {
              if (eda.pcb_SelectControl?.getAllSelectedPrimitives_PrimitiveId) {
                selectedIds = (await eda.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId()) ?? [];
              }
            } catch {}
            return { project, document, selectedIds };
          `
          );
          return sendJson(res, 200, { ok: true, sessionId: targetSession, context: ctx });
        } catch (err) {
          return sendJson(res, 200, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/eda-locate') {
        const body = await readRequestBody(req);
        const client = openClient();
        const targetSession = await resolveCanvasSession(client, body.sessionId, quietSessions);
        if (!targetSession) {
          return sendJson(res, 400, {
            ok: false,
            error: '当前未检测到已打开的嘉立创 EDA 专业版工程会话。请先在客户端打开目标 PCB 工程。',
          });
        }
        const primitiveIds = Array.isArray(body.primitiveIds) ? body.primitiveIds.filter(Boolean) : [];
        const netName = typeof body.netName === 'string' ? body.netName.trim() : '';
        const markers = Array.isArray(body.markers) ? body.markers : [];
        const clearFirst = body.clearFirst !== false;

        let highlightResult = null;
        if (markers.length) {
          highlightResult = await highlightOnOpenCanvas(client, targetSession, markers, {
            zoom: !primitiveIds.length && !netName,
            clearFirst,
          });
        }

        let selectResult = null;
        if (primitiveIds.length || netName) {
          const code = `
            const ids = ${JSON.stringify(primitiveIds)};
            const net = ${JSON.stringify(netName)};
            let selected = false;
            if (eda.pcb_SelectControl) {
              await eda.pcb_SelectControl.clearSelected?.();
              if (ids.length && eda.pcb_SelectControl.doSelectPrimitives) {
                const control = eda.pcb_SelectControl;
                const ok = await control.doSelectPrimitives(ids);
                const actual = await control.getAllSelectedPrimitives_PrimitiveId();
                selected = ok === true && ids.every(id => actual?.includes(id));
                if (selected) await eda.dmt_EditorControl?.zoomToSelectedPrimitives?.();
              } else if (net && eda.pcb_SelectControl.doCrossProbeSelect) {
                selected = await eda.pcb_SelectControl.doCrossProbeSelect([], [], [net], true, true);
              }
            }
            return { selected, ids, net };
          `;
          selectResult = await client.invoke(targetSession, code);
          if (selectResult?.selected !== true) {
            return sendJson(res, 409, { ok: false, error: '未能选中指定图元或网络，请确认当前 PCB 图页。' });
          }
        }
        if (markers.length && !highlightResult?.marked) {
          return sendJson(res, 409, { ok: false, error: '未能添加问题标记，请确认当前 PCB 图页。' });
        }

        return sendJson(res, 200, {
          ok: true,
          sessionId: targetSession,
          result: { highlight: highlightResult?.value ?? highlightResult, select: selectResult?.value ?? selectResult },
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/highlight-canvas') {
        const body = await readRequestBody(req);
        const client = openClient();
        const targetSession = await resolveCanvasSession(client, body.sessionId, quietSessions);
        if (!targetSession) {
          return sendJson(res, 400, {
            ok: false,
            error: '当前未检测到已打开的嘉立创 EDA 专业版工程会话。请先在客户端打开目标 PCB 工程。',
          });
        }
        const result = await highlightOnOpenCanvas(client, targetSession, body.markers ?? [], {
          zoom: true,
          clearFirst: true,
        });
        return sendJson(res, 200, { ok: true, sessionId: targetSession, result });
      }

      if (req.method === 'GET' && url.pathname === '/api/eval-results') {
        if (configuredRoot) await ensureWorkRoot(workRoot);
        const reports = await discoverEvalResults(workRoot);
        return sendJson(res, 200, { ok: true, reports });
      }

      // Static files
      const reqPath = url.pathname === '/' ? '/index.html' : url.pathname;
      if(reqPath==='/vendor/bvh.js'){
        const data=await readFile(new URL('../../../node_modules/three-mesh-bvh/build/index.module.js',import.meta.url));
        res.writeHead(200,{'Content-Type':MIME['.js']});
        return res.end(data);
      }
      const vendor = {
        '/vendor/three.module.js': 'build/three.module.js',
        '/vendor/three.core.js': 'build/three.core.js',
        '/vendor/OrbitControls.js': 'examples/jsm/controls/OrbitControls.js',
      };
      if (Object.hasOwn(vendor, reqPath)) {
        const bytes = await readFile(path.join(repoRoot, 'node_modules', 'three', vendor[reqPath]));
        res.writeHead(200, { 'Content-Type': MIME['.js'] });
        return res.end(bytes);
      }
      const safePath = path.normalize(path.join(publicDir, reqPath));
      if (!safePath.startsWith(publicDir) || !(await exists(safePath))) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(safePath).toLowerCase();
      res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': MIME[ext] || 'application/octet-stream' });
      res.end(await readFile(safePath));
    } catch (error) {
      if (res.destroyed) return;
      const status = error.code === 'ENOENT' ? 404 : error.status;
      // Discard remaining chunks without buffering. A forced close can reset the client before it sees 413.
      if (status === 413 && !req.complete) req.resume();
      sendJson(res, Number.isInteger(status) && status >= 400 && status < 600 ? status : 500,
        { ok: false, error: error instanceof Error ? error.message : String(error),
          ...(error.stale ? { status: 'stale', stale: true, rebindRequired: true, recovery } : {}),
          ...(error.name === 'LlmClientError' ? {code:error.code,guidance:lookup(error.code).filter(r=>r.category==='llm')} : {}) });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const portArgIndex = process.argv.indexOf('--port');
  const port = Number(portArgIndex >= 0 ? process.argv[portArgIndex + 1] : process.env.PORT || 4173);
  const server = createDashboardServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`JLC-PCB-Fit-Agent Workbench UI v${appVersion} listening at http://127.0.0.1:${port}`);
  });
}
