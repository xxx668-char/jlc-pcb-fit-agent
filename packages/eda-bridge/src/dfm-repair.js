import { createHash, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { applyDfmFixes, buildLineHunks, checkJlcDfm, loadBoardFromPath } from '../../core-geometry/src/index.js';
import { readPatchDocument, replaceRecordArrayField } from '../../core-geometry/src/epcb2.js';
import { checkRunning, serializedRepair } from './background.js';
import { compareDrcSnapshots, compareFormatValidation, runProjectPcbDrc } from './drc.js';
import { completeValidation, createProjectCopy, replaceFile, restoreFile } from './transaction.js';

import { buildPatchReview } from './patch-review.js';
export { buildPatchReview };

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const headless = { headless:true, fallbackToVisible:false, mountTimeoutMs:30000 };

const rebuildCode = `
  const tab = await eda.dmt_EditorControl.openDocument(__CLI__.args.pcbUuid);
  if (!tab || await eda.dmt_EditorControl.waitForDocumentReady(tab,15000) !== true)
    throw Error('PCB document not ready');
  if (await eda.pcb_PrimitivePour.rebuildAllCopperRegions() === false) throw Error('Copper rebuild failed');
  if (await eda.pcb_Document.save() === false) throw Error('PCB save failed');
  await eda.pcb_Document.waitForAllDocsConsistent?.({timeoutMs:30000});
  return true;
`;

async function rebuildCopper(copy, patchedText, client, workDir) {
  const doc = readPatchDocument(patchedText);
  const caches = doc.board.entries.filter(r => r.type === 'POURED');
  const parents = doc.board.entries.filter(r => r.type === 'POUR');
  if (!parents.every(p => caches.some(c => JSON.parse(c.id)[1] === p.id))) throw Error('缺少对应的 POURED 缓存，无法保留原始行结构');
  const stage = await createProjectCopy(copy.copyDir, path.join(workDir,'.eda-repour-'+randomUUID()), copy.pcbMember);
  try {
    await replaceFile(stage.pcbPath,patchedText);
    const opened = await client.openProject(stage.manifestPath,headless);
    try {
      if (opened.headless === false || (opened.origin != null && opened.origin !== 'cli') ||
          !opened.pcbs.some(p => p.uuid === doc.board.uuid)) throw Error('无法核实后台重铺图页');
      const result = await client.invoke(opened.sessionId,rebuildCode,{args:{pcbUuid:doc.board.uuid},timeoutMs:100000});
      if (result !== true) throw Error('嘉立创未确认重铺');
    } finally {
      await client.closeSession(opened.sessionId);
    }
    const rebuilt = readPatchDocument(await readFile(stage.pcbPath,'utf8'));
    const fresh = rebuilt.board.entries.filter(r => r.type === 'POURED');
    if (rebuilt.board.uuid !== doc.board.uuid || fresh.length !== caches.length) throw Error('重铺图页或铜区数量不一致');
    for (const old of caches) {
      const fill = fresh.find(r => r.id === old.id)?.data.pourFill;
      if (!Array.isArray(fill) || !fill.length) throw Error('重铺缓存缺失或为空');
      if (JSON.stringify(old.data.pourFill) !== JSON.stringify(fill)) {
        replaceRecordArrayField(doc.lines,old,'pourFill',JSON.stringify(fill));
      }
    }
    return doc.lines.join('');
  } finally {
    await rm(stage.copyDir,{recursive:true,force:true,maxRetries:4});
  }
}

export async function executeGatedDfmRepair(input = {}) {
  if (input.headless === false || input.fallbackToVisible) throw Error('自动改板只允许后台会话');
  return input.runLiveDrc === false ? repair(input) : serializedRepair(() => repair(input));
}

async function repair({candidateProjectDir,candidatePcbMember,selectedItems,options,client,expectedSha256,
  verifyBeforeWrite,workDir = process.cwd(),runLiveDrc = true}) {
  const copy = await createProjectCopy(candidateProjectDir,path.join(workDir,'.eda-dfm-'+randomUUID()),candidatePcbMember);
  const { copyDir, pcbPath:copyPcbPath, beforeSha256, manifestPath, pcbMember } = copy;
  const beforeBytes = await readFile(copyPcbPath);
  const gates = runLiveDrc ? {} : {drc:{skipped:true,passed:true}};
  const output = {copyDir, copyPcbPath, beforeSha256, gates};
  let active = 'precheck', patch, repoured = false;
  function requireGate(name, gate) {
    gates[name] = gate;
    if (!gate.passed) throw Error(gate.reason ?? name+' 门禁未通过');
  }
  try {
    if (digest(beforeBytes) !== beforeSha256 || (expectedSha256 != null && beforeSha256 !== expectedSha256)) {
      throw Object.assign(Error('排队期间输入版本已变化'),{stale:true});
    }
    const text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(beforeBytes);
    const board = await loadBoardFromPath(manifestPath,{pcbMember});
    output.pcbUuid = board.id;
    active = 'format';
    const beforeFormat = await completeValidation(client,copyPcbPath);
    const baseline = compareFormatValidation(beforeFormat,beforeFormat);
    if (!baseline.passed) requireGate(active,baseline);
    const readDrc = () => runProjectPcbDrc(client,manifestPath,{...headless,pcbUuid:board.id,timeoutMs:120000});
    active = 'drc';
    const beforeDrc = runLiveDrc ? await readDrc() : null;
    active = 'precheck';
    patch = applyDfmFixes(text,selectedItems,options);
    if (!patch.safe || !patch.applied) throw Error(patch.reason);
    if (patch.requiresRepour && runLiveDrc) {
      active = 'repour';
      patch.patchedText = await rebuildCopper(copy,patch.patchedText,client,workDir);
      repoured = true;
    }
    active = 'precheck';
    if (text.split(/(\r\n|\r|\n)/).length !== patch.patchedText.split(/(\r\n|\r|\n)/).length) throw Error('修补改变了原始行结构');
    const hunks = buildLineHunks(text,patch.patchedText,Infinity);
    patch.changedLines = hunks.map(h => h.lineNo);
    patch.recordIds = hunks.map(h => h.recordId);
    if (!hunks.length || !(await readFile(copyPcbPath)).equals(beforeBytes)) throw Error('没有有效改动或预检期间副本发生变化');
    await verifyBeforeWrite?.();
    gates.precheck = {passed:true, patchedRecordIds:patch.recordIds};
    checkRunning();
    active = 'format';
    await replaceFile(copyPcbPath,patch.patchedText);
    const afterFormat = await completeValidation(client,copyPcbPath);
    // Record IDs are local to each document. A footprint PAD and PCB VIA can share an ID.
    const format = compareFormatValidation(beforeFormat,afterFormat);
    const lines = new Set(patch.changedLines);
    format.patchedProblems = (afterFormat.problems ?? afterFormat.value?.problems ?? []).filter(p => lines.has(Number(p.fileLine)));
    format.passed &&= format.patchedProblems.length === 0;
    if (client.offlineFallback) format.simulated = true;
    requireGate(active,format);
    active = 'geometry';
    const afterBoard = await loadBoardFromPath(manifestPath,{pcbMember});
    const dfmBefore = checkJlcDfm(text), dfmAfter = checkJlcDfm(await readFile(copyPcbPath,'utf8'));
    requireGate(active,{passed:board.id === afterBoard.id && dfmAfter.failCount <= dfmBefore.failCount,
      scope:'pcb-only', beforeFailures:dfmBefore.failCount, afterFailures:dfmAfter.failCount});
    if (runLiveDrc) {
      active = 'drc';
      const compared = compareDrcSnapshots(beforeDrc,await readDrc());
      if (!compared.passed) {
        const warnings = selectedItems.flatMap(i => i.warnings ?? []);
        compared.reason = '嘉立创原生 DRC 未通过，新增 '+compared.addedCount+' 项违例。'+warnings.join('。');
      }
      requireGate(active,compared);
    }
    active = 'integrity';
    const afterSha256 = digest(await readFile(copyPcbPath));
    if (afterSha256 !== digest(patch.patchedText)) throw Error('核验期间副本发生变化');
    checkRunning();
    const patchReview = buildPatchReview(text,patch.patchedText,{summaryItems:patch.summaryItems,gates,repoured});
    return {...output,ok:true,status:'repaired',committed:true,rolledBack:false,afterSha256,
      patch,patchReview,dfmBefore,dfmAfter,repoured};
  } catch (error) {
    if (gates[active]?.passed !== false) gates[active] = {passed:false,error:error.message};
    const restoredSha256 = await restoreFile(copyPcbPath,beforeBytes,beforeSha256);
    return {...output,ok:false,status:'rolled_back',committed:false,rolledBack:true,failedGates:[active],
      reason:error.message,stale:error.stale,restoredSha256,patch,repoured};
  }
}
