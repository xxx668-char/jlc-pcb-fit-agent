import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { analyze, buildLineHunks, checkJlcDfm, loadBoardFromPath, offlineHtml } from '../../core-geometry/src/index.js';
import { buildPatchReview, buildViolationMarkers, createProjectCopy, executeGatedDfmRepair, executeGatedRepair } from '../../eda-bridge/src/index.js';
import { checkBinding, staleError } from '../../fit-agent/src/binding.js';
import { diagnoseDetailed } from '../../fit-agent/src/diagnostics.js';
import { inspectEvidence, readInputSnapshot } from '../../fit-agent/src/evidence.js';
import { extractPcbScene } from './pcb-preview.js';
import { buildBatchProposal } from './proposals.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const changed = () => staleError('输入工程、规则或图页已变化');
const mechanical = item => item.kind === 'patch-hole' || item.kind === 'patch-outline';

async function proposalInputs(context) {
  const {paths,hashes,importedProject} = context;
  try {
    if (importedProject && hash(await readFile(importedProject.sourcePath)) !== importedProject.sourceSha256) throw changed();
    const snapshot = await readInputSnapshot(paths);
    if (snapshot.errors.length || Object.keys(hashes).some(k => snapshot.hashes[k] !== hashes[k])) throw changed();
    const text = await readFile(path.join(paths.newProjectDir,paths.newPcbMember),'utf8');
    if (hash(text) !== hashes.candidateSha256) throw changed();
    return {snapshot,text};
  } catch { throw changed(); }
}

async function preview(context,{snapshot,text}) {
  const {analysis,task,selectedIds,holeRepairTargets,overrides} = context;
  return buildBatchProposal({epcb2Text:text,task,selectedIds,pcbScene:extractPcbScene(text,{full:true}),analysis,holeRepairTargets,
    powerIntent:context.powerIntent, overrides, baselineBoard:snapshot.baseline,rules:snapshot.rules,shellBytes:await snapshot.shell?.arrayBuffer()});
}

export async function issueBatch(store,run,body,paths,importedProject,fixtureDir,powerIntent) {
  const context = {powerIntent,task:body.task,selectedIds:body.selectedIds ?? [],binding:body.binding,paths,importedProject,
    hashes:run.inputHashes,analysis:run.latestAnalysis,holeRepairTargets:run.holeRepairTargets,modelInfo:run.modelInfo,
    trace:run.ledger.trace,ledger:run.ledger};
  const inputs = await proposalInputs(context);
  const plan = await preview(context,inputs);
  // Synthetic rounded/drifted demos disappear with the request directory. Recreate just
  // their deterministic PCB member from the pinned benchmark on subsequent requests.
  if (fixtureDir) {
    context.fixture = {dir:fixtureDir,text:inputs.text,sha256:hash(await readFile(path.join(fixtureDir,paths.newPcbMember)))};
  }
  return store.issue({...context,plan});
}

export async function runProposal(input,{store,commit,workDir,bind,repairs,signal,makeClient,loadScene,buildEco}) {
  const start = performance.now();
  const context = store.validate(input,commit);
  const {binding,hashes,fixture,modelInfo,ledger} = context;
  const paths = {...context.paths};
  if (paths.rulesJson) {
    paths.rulesPath = path.join(workDir,'rules.json');
    await writeFile(paths.rulesPath,JSON.stringify(JSON.parse(paths.rulesJson),null,2));
  }
  if (fixture) {
    const copy = await createProjectCopy(fixture.dir,path.join(workDir,'fixture'),paths.newPcbMember);
    if (copy.beforeSha256 !== fixture.sha256) throw changed();
    await writeFile(copy.pcbPath,fixture.text);
    paths.newProjectDir = copy.copyDir;
  }
  async function checkWindow() {
    signal.throwIfAborted();
    if (binding) {
      const now = await bind(binding);
      checkBinding(binding,now);
      if (now.newProjectDir !== paths.newProjectDir || now.newPcbMember !== paths.newPcbMember) throw changed();
    }
  }
  await checkWindow();
  const inputs = await proposalInputs({...context,paths});
  const {snapshot,text} = inputs;
  if (!commit) {
    const plan = await preview(context,inputs);
    return {ok:true,batchProposal:store.update(input,plan,context.overrides)};
  }
  const selected = store.consume(input);
  const runLiveDrc = input.runLiveDrc ?? true;
  const client = await makeClient(runLiveDrc);
  async function verifyBeforeWrite() {
    await checkWindow();
    if (!(await inspectEvidence(paths,snapshot)).sourceUnchanged) throw changed();
    if (context.importedProject && hash(await readFile(context.importedProject.sourcePath)) !== context.importedProject.sourceSha256) throw changed();
    if (fixture && hash(await readFile(path.join(fixture.dir,paths.newPcbMember))) !== fixture.sha256) throw changed();
    signal.throwIfAborted();
  }
  const dfmItems = selected.filter(i => !mechanical(i));
  const steps = [...(dfmItems.length ? [null] : []), ...selected.filter(mechanical)];
  const stages = [], trace = [...context.trace];
  let repair, repoured = false;
  for (const item of steps) {
    const candidateSha256 = repair?.afterSha256 ?? hashes.candidateSha256;
    const common = {candidateProjectDir:repair?.copyDir ?? paths.newProjectDir,candidatePcbMember:paths.newPcbMember,
      runLiveDrc,client,verifyBeforeWrite,workDir,headless:true,fallbackToVisible:false};
    repair = item ? await executeGatedRepair({...common,action:item.params,baselinePath:paths.oldPath,stlPath:paths.stlPath,
      rules:snapshot.rules,expectedHashes:{...hashes,candidateSha256}})
      : await executeGatedDfmRepair({...common,selectedItems:dfmItems,options:context.plan.params,expectedSha256:candidateSha256});
    if (repair.stale) throw changed();
    const kind = item?.kind ?? 'dfm-batch';
    stages.push({kind,beforeSha256:repair.beforeSha256,afterSha256:repair.afterSha256,gates:repair.gates,status:repair.status});
    trace.push({phase:'gate',tool:kind,status:repair.status,summary:repair.reason ?? (repair.committed ? '隔离副本复验通过' : '检查未通过')});
    repoured ||= !!repair.repoured;
    if (!repair.committed) break;
  }
  await verifyBeforeWrite();
  const beforeAnalysis = context.analysis ?? null;
  const afterText = repair.committed ? await readFile(repair.copyPcbPath,'utf8') : null;
  const dfm = checkJlcDfm(afterText ?? text);
  const afterAnalysis = afterText && snapshot.shell ? repair.afterAnalyze ??
    await analyze(snapshot.baseline,await loadBoardFromPath(repair.copyDir,{pcbMember:paths.newPcbMember}),
      snapshot.shell,snapshot.rules) : null;
  const analysis = afterAnalysis ?? beforeAnalysis;
  const scene = (raw,fit) => fit ? loadScene(raw,fit,{isRawText:true}) : extractPcbScene(raw,{full:true});
  const beforePcbScene = await scene(text,beforeAnalysis);
  const afterPcbScene = afterText ? await scene(afterText,afterAnalysis) : null;
  const diagnosis = diagnoseDetailed({...repair,dfm});
  if (repair.patch) delete repair.patch.patchedText;
  let patchReview = null, repairId = null;
  if (repair.committed) {
    if (hash(afterText) !== repair.afterSha256) throw changed();
    const summaryItems = selected.map(({id,kind,title,beforeText,afterText,meta}) => ({id,kind,title,beforeText,afterText,meta}));
    const kind = selected.length === 1 ? selected[0].kind : 'dfm-batch';
    repair.beforeSha256 = hashes.candidateSha256;
    repair.beforeAnalyze = beforeAnalysis;
    repair.afterAnalyze = afterAnalysis;
    repair.repoured = repoured;
    repair.patch = {...repair.patch,kind,summaryItems};
    if (stages.length > 1) {
      repair.stages = stages;
      const hunks = buildLineHunks(text,afterText,Infinity);
      repair.patch.changedLines = hunks.map(h => h.lineNo);
      repair.patch.recordIds = hunks.map(h => h.recordId);
      repair.patch.requiresRepour = dfmItems.some(i => i.requiresRepour);
      repair.dfmBefore = checkJlcDfm(text);
      repair.dfmAfter = dfm;
      // Keep individual stage evidence intact while reporting the whole transition.
      repair.gates = structuredClone(repair.gates);
      repair.gates.precheck.patchedRecordIds = repair.patch.recordIds;
      repair.gates.format.beforeSummary = stages[0].gates.format.beforeSummary;
      if (runLiveDrc) {
        repair.gates.drc.beforeTotal = stages[0].gates.drc.beforeTotal;
        repair.gates.drc.removedCount = stages.reduce((n,s) => n+s.gates.drc.removedCount,0);
      }
    }
    patchReview = buildPatchReview(text,afterText,{summaryItems,gates:repair.gates,repoured});
    repair.patchReview = patchReview;
    await verifyBeforeWrite();
    repairId = await repairs.save(repair);
  } else {
    delete repair.copyDir;
    delete repair.copyPcbPath;
    repair.stages = stages;
  }
  const finalStatus = repair.committed && !runLiveDrc ? 'unknown' : repair.status;
  const summary = repair.committed ? '已在隔离副本完成 '+selected.length+' 项修改，原工程未变。'+
    (runLiveDrc ? '嘉立创原生 DRC 零新增违例。' : 'PCB DRC 待验证。') + (repair.patch.requiresRepour && !repoured ? '铜箔缓存待重铺。' : '')
    : '没有保存新版本。'+(repair.reason ?? '门禁未通过。')+(repair.rolledBack ? '副本已回滚并核对哈希。' : '');
  const markers = analysis ? buildViolationMarkers({acceptanceResult:analysis,conflicts:repair.conflicts ?? []}).markers : [];
  trace.push({phase:'final',tool:'proposal_commit',status:finalStatus,summary});
  return {ok:true,mode:'agent',finalStatus,sourceUnchanged:true,repair,repairId,patchReview,beforeAnalysis,afterAnalysis,analysis,
    beforePcbScene,afterPcbScene,pcbScene:afterPcbScene ?? beforePcbScene,dfm,diagnosis,markers,trace,modelInfo,
    ledger:{...ledger,trace},summary,assistantMessage:summary,ecoItems:analysis ? buildEco(analysis.result,repair.conflicts) : [],
    htmlReport:analysis ? offlineHtml(analysis.result) : null,durationMs:Math.round(performance.now()-start)};
}
