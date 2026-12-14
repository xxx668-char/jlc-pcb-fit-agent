import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { patchMoveNpthHole, patchTrimOutline, planDfmFixes } from '../../core-geometry/src/index.js';
import { staleError } from '../../fit-agent/src/binding.js';

const readOnly = /只读|不要改|不要修改|别改|不改|不修改|仅检查|只检查|只看|禁止修改|read.only|do not (?:edit|modify)/i;
const explicitPlan = /生成.*方案|修改方案|修复方案|改板方案/i;
const power = /^(?:VCC\w*|VDD\w*|VSS|GND|AGND|DGND|VIN|VBUS|[+-]?\d+(?:\.\d+)?V\d*)$/i;
const invalid = reason => Object.assign(Error(reason),{status:400});

export function readOnlyTask(task) {
  return readOnly.test(task) && !explicitPlan.test(task);
}

export function parseBatchIntent(task, {selectedIds = [], pcbScene = null} = {}) {
  const text = String(task ?? '').normalize('NFKC');
  if (readOnlyTask(text)) return null;
  const hasTrackWiden = /加粗|线宽|改宽|拓宽|widen/i.test(text);
  const includeDfm = explicitPlan.test(text) || /全部修|逐一修|修好|槽孔|slot|npth|过孔过小|细线|线宽不够|dfm|制造错误/i.test(text);
  if (!hasTrackWiden && !includeDfm) return null;
  if (!hasTrackWiden) return {hasTrackWiden,includeDfm,primitiveIds:[]};
  const traces = pcbScene?.tracks ?? [];
  const all = [...traces,...(pcbScene?.pads ?? [])];
  const names = new Map(all.filter(p => p.netName).map(p => [p.netName.toUpperCase(),p.netName]));
  const tokens = text.match(/[+-]?(?:[a-z_][\w.-]*|\d+(?:\.\d+)?V\d*)/gi) ?? [];
  const token = tokens.find(t => power.test(t) || names.has(t.toUpperCase())) ??
    tokens.find(t => !/^(?:mm|mil|mils|dfm|pcb|widen|net|trace|tracks?|to|the|width|slot|npth)$/i.test(t));
  const selected = new Set(all.filter(p => selectedIds.includes(p.id) && p.netName).map(p => p.netName));
  const netName = token ? names.get(token.toUpperCase()) ?? token : selected.size === 1 ? [...selected][0] : undefined;
  const primitiveIds = token ? [] : selectedIds.filter(id => traces.some(t => t.id === id));
  const width = text.match(/([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(mm|毫米|mils?)/i);
  const targetTrackWidthMm = width ? Number((Number(width[1]) * (/mil/i.test(width[2]) ? 0.0254 : 1)).toFixed(8))
    : power.test(netName) ? 0.40 : undefined;
  if (width && !(targetTrackWidthMm > 0 && Number.isFinite(targetTrackWidthMm))) throw invalid('目标线宽须为正数');
  return {hasTrackWiden,includeDfm,netName,primitiveIds,targetTrackWidthMm};
}

function mechanical(action, patch) {
  const hole = action.type === 'patch-hole';
  const coords = values => '['+values.join(', ')+'] mm';
  return {id:hole ? 'hole:'+action.holeId : 'outline',kind:action.type,params:action,
    title:hole ? '移动定位孔 '+action.holeId : '内缩板框', meta:hole ? 'PCB 坐标' : '板框范围',
    beforeText:coords(hole ? patch.before_xy_mm : patch.before_bounds_mm),
    afterText:coords(hole ? patch.after_xy_mm : patch.after_bounds_mm),
    safe:true,checked:true,reason:null,supportsWidthEdit:false};
}

export function buildBatchProposal({epcb2Text,task,selectedIds,pcbScene,analysis,holeRepairTargets = [],
  baselineBoard,shellBytes,rules,powerIntent,overrides = {}}) {
  const intent = powerIntent ?? parseBatchIntent(task,{selectedIds,pcbScene});
  if (powerIntent) {
    const matches = new Set(pcbScene.tracks.map(t => t.netName).filter(n =>
      n && n.toUpperCase() === powerIntent.netName.toUpperCase()));
    if (matches.size !== 1 || !matches.has(powerIntent.netName)) throw invalid('电源网不存在或大小写有歧义，请重新审板');
  }
  if (!intent) return null;
  const params = {...intent,...overrides};
  if (overrides.targetTrackWidthMm != null) params.targetNarrowTrackMm = overrides.targetTrackWidthMm;
  const plan = planDfmFixes(epcb2Text,params);
  if (powerIntent && plan.items.some(item => item.kind !== 'widen-net-tracks' || item.netName !== powerIntent.netName))
    throw invalid('预检范围超出目标电源网');
  if (!powerIntent && analysis?.result?.status === 'fail' && !analysis.result.pad_net_check?.changes?.length) {
    if (analysis.result.cavity_checks?.some(c => c.candidate?.status === 'fail')) {
      const trim = patchTrimOutline({epcb2Text,baselineBoard,shellBytes,rules:rules ?? analysis.result.rules});
      if (trim.safe && trim.applied) plan.items.push(mechanical({type:'patch-outline'},trim));
    }
    for (const {holeId, targetXyMm} of holeRepairTargets) {
      const action = {type:'patch-hole',holeId,targetXyMm};
      const moved = patchMoveNpthHole({epcb2Text,...action});
      if (moved.safe && moved.applied && moved.patchedText !== epcb2Text) plan.items.push(mechanical(action,moved));
    }
  }
  return {...plan, ...(powerIntent && {requireLiveDrc:true}), params, targetTrackWidthMm:plan.targetWidthMm, targetSlotMm:params.targetSlotMm ?? 1.05};
}

export function proposalMessage({items}) {
  if (!items.length) return '本次未找到符合条件的修改项。请核对网络、线宽或选区，原工程未改动。';
  return ['已预检 '+items.length+' 项，原工程未改动。', ...items.map((i,n) =>
    (n+1)+'. '+i.title+'（'+i.meta+'） '+i.beforeText+' → '+i.afterText+(i.safe ? '' : '，已拦截，'+i.reason)+
    (i.warnings?.length ? '。注意，'+i.warnings.join('。')+'。提交时保留原有规则。' : '')),
    items.some(i => i.safe) ? '请勾选要执行的项目，点击确认后将只修改隔离副本。' : '所有项目均受限，请人工复核。'].join('\n');
}

export function createProposalStore({ttlMs = 600000} = {}) {
  const records = new Map();
  const stale = () => staleError('方案已过期、已使用或版本已变化，请重新预检');
  function publish(entry) {
    const {proposalId,revision,sourceSha256,expires,plan} = entry;
    return structuredClone({schema:'jlc-batch-proposal/v1',proposalId,revision,sourceSha256,expires,...plan,
      selectedItemIds:plan.items.filter(i => i.safe && i.checked).map(i => i.id)});
  }
  function issue(context) {
    const {paths,hashes,plan} = context;
    const sourceSha256 = hashes?.candidateSha256;
    if (!/^[0-9a-f]{64}$/.test(sourceSha256) || !path.isAbsolute(paths.newProjectDir) ||
        !/^pcb\/[^:]+\.epcb2$/i.test(paths.newPcbMember) || paths.newPcbMember.split(/[\\/]/).includes('..') ||
        new Set(plan.items.map(i => i.id)).size !== plan.items.length) throw invalid('请先打开有效的专业版工程及图页');
    for (const [id,e] of records) if (Date.now() >= e.expires) records.delete(id);
    if (records.size >= 48) records.delete(records.keys().next().value);
    const entry = structuredClone({...context,sourceSha256,proposalId:randomUUID(),revision:1,expires:Date.now()+ttlMs,overrides:{}});
    records.set(entry.proposalId,entry);
    return publish(entry);
  }
  function current(input) {
    const entry = records.get(input.proposalId);
    if (!entry || entry.expires <= Date.now() || entry.revision !== input.revision ||
        (input.sourceSha256 !== undefined && input.sourceSha256 !== entry.sourceSha256)) throw stale();
    return entry;
  }
  function validate(input,commit) {
    const allowed = ['proposalId','revision','selectedItemIds','sourceSha256',
      ...(commit ? ['runLiveDrc'] : ['targetTrackWidthMm','targetSlotMm'])];
    if (!input || Object.keys(input).some(k => !allowed.includes(k)) || !Number.isSafeInteger(input.revision) ||
        typeof input.proposalId !== 'string' || (input.runLiveDrc !== undefined && typeof input.runLiveDrc !== 'boolean'))
      throw invalid('方案编号、版本或提交参数无效');
    const entry = current(input), ids = input.selectedItemIds;
    if (entry.powerIntent && (input.runLiveDrc === false || input.targetSlotMm !== undefined ||
        input.targetTrackWidthMm < .01 || input.targetTrackWidthMm > 5)) throw invalid('电源网方案只允许调整线宽并执行真机 DRC');
    if (commit || ids !== undefined) {
      if (!Array.isArray(ids) || (commit && !ids.length) || new Set(ids).size !== ids.length ||
          ids.some(id => !entry.plan.items.some(i => i.id === id && (!commit || i.safe)))) throw invalid('请选择有效、可执行且不重复的项目');
    }
    const overrides = {...entry.overrides};
    for (const k of ['targetTrackWidthMm','targetSlotMm']) {
      if (input[k] === undefined) continue;
      if (!Number.isFinite(input[k]) || input[k] <= 0 || (k === 'targetSlotMm' && input[k] < 1)) throw invalid('请核对目标线宽或槽宽');
      overrides[k] = input[k];
    }
    return {...entry,overrides};
  }
  function update(input,plan,overrides) {
    const entry = current(input);
    const keep = input.selectedItemIds ?? entry.plan.items.filter(i => i.checked).map(i => i.id);
    for (const item of plan.items) item.checked = item.safe && keep.includes(item.id);
    Object.assign(entry,{plan,overrides,revision:entry.revision+1});
    return publish(entry);
  }
  function consume(input) {
    // Compare again after asynchronous source/binding validation, then consume without yielding.
    const entry = current(input);
    records.delete(entry.proposalId);
    return entry.plan.items.filter(i => input.selectedItemIds.includes(i.id)).map(i => ({...i,checked:true}));
  }
  return {issue,validate,update,consume};
}
