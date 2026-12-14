import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { analyze, loadBoardFromPath, loadStlFromPath, patchMoveNpthHole, patchTrimOutline } from '../../core-geometry/src/index.js';
import { readPatchDocument } from '../../core-geometry/src/epcb2.js';
import { patchElectrical } from '../../core-geometry/src/electrical.js';
import { compareDrcSnapshots, compareFormatValidation, runProjectPcbDrc } from './drc.js';
import { checkRunning, serializedRepair } from './background.js';
import { reviewExistingPatch } from './patch-review.js';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const portable = (filename) => filename.replaceAll('\\', '/');

async function resolveTarget(filename) {
  const resolved = path.resolve(filename);
  try {
    return await realpath(resolved);
  } catch (error) {
    const parent = path.dirname(resolved);
    if (error.code !== 'ENOENT' || parent === resolved) throw error;
    return path.join(await resolveTarget(parent), path.basename(resolved));
  }
}

function requireOutsideSource(source, target) {
  const relative = path.relative(source, target);
  if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
    throw new Error('Project copy must be outside the source project directory');
  }
}

async function locateProjectFiles(copyDir, wantedMember) {
  const manifests = (await readdir(copyDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.eprj3$/i.test(entry.name));
  if (manifests.length !== 1) throw new Error('Expected one .eprj3 manifest in the project directory');
  const pcbDirectory = path.join(copyDir, 'pcb');
  const members = (await readdir(pcbDirectory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.epcb2$/i.test(entry.name))
    .map((entry) => portable(path.relative(copyDir, path.join(entry.parentPath, entry.name))))
    .sort();
  if (!members.length) throw new Error('The project has no pcb/*.epcb2 member');
  const wanted = wantedMember === undefined ? members[0] : portable(wantedMember).replace(/^\.\//, '');
  const matches = members.includes(wanted) ? [wanted] : members.filter((member) =>
    !wanted.includes('/') && path.posix.basename(member) === wanted);
  if (matches.length !== 1) throw new Error(`Expected one PCB member matching ${wanted}`);
  const [pcbMember] = matches;
  return { manifestPath: path.join(copyDir, manifests[0].name), pcbPath: path.join(copyDir, pcbMember), pcbMember };
}

async function populateProjectCopy(source, copyDir, wantedMember) {
  try {
    await cp(source, copyDir, {
      recursive: true, force: false,
      async filter(filename) {
        if ((await lstat(filename)).isSymbolicLink()) throw new Error(`Project copy cannot contain linked paths: ${filename}`);
        return true;
      },
    });
    const files = await locateProjectFiles(copyDir, wantedMember);
    const beforeBytes = await readFile(files.pcbPath);
    return { copyDir, ...files, beforeSha256: digest(beforeBytes), beforeBytes };
  } catch (error) {
    await rm(copyDir, { recursive: true, force: true });
    throw error;
  }
}

export async function createProjectCopy(sourceProjectDir, targetCopyDir, wantedMember) {
  const source = await realpath(sourceProjectDir);
  const target = await resolveTarget(targetCopyDir);
  requireOutsideSource(source, target);
  await mkdir(path.dirname(target), { recursive: true });
  await mkdir(target);
  const { beforeBytes, ...copy } = await populateProjectCopy(source, target,wantedMember);
  return copy;
}

export async function replaceFile(filename, bytes) {
  // Stage on the same volume and replace the complete file with a single rename.
  const staging = await mkdtemp(path.join(path.dirname(filename), '.eda-stage-'));
  const staged = path.join(staging, path.basename(filename));
  try {
    await writeFile(staged, bytes, { flag: 'wx' });
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(staged, filename);
        break;
      } catch (error) {
        if (attempt === 2 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
        await delay(50 * (attempt + 1));
      }
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function restoreFile(filename, beforeBytes, beforeSha256) {
  let current;
  try {
    current = await readFile(filename);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!current?.equals(beforeBytes)) await replaceFile(filename, beforeBytes);
  const restoredSha256 = digest(await readFile(filename));
  if (restoredSha256 !== beforeSha256) throw new Error(`Rollback hash mismatch for ${filename}`);
  return restoredSha256;
}

function changedRecordIds(beforeText, afterText) {
  const { board, lines } = readPatchDocument(beforeText);
  const idsByLine = new Map(board.entries.map(({ index, id }) => [index, id]));
  const modified = afterText.split(/(\r\n|\n|\r)/);
  if (lines.length !== modified.length) throw new Error('The patch changed PCB record framing');
  const ids = new Set();
  for (const [index, line] of lines.entries()) {
    if (line === modified[index]) continue;
    if (!idsByLine.has(index)) throw new Error('The patch changed a line outside the active PCB records');
    ids.add(idsByLine.get(index));
  }
  return [...ids];
}

export async function completeValidation(client, filename) {
  const report = await client.formatValidate(filename);
  const { summary, problems } = report;
  const total = summary?.error + summary?.warning + summary?.info;
  if (report.ok && Array.isArray(problems) && Number.isSafeInteger(total) && total > problems.length) {
    return client.formatValidate(filename, { maxProblems: total });
  }
  return report;
}

function requireGate(gates, name, result) {
  gates[name] = result;
  if (!result.passed) throw new Error(result.reason ?? `${name} gate failed`);
}

export async function executeGatedRepair(options = {}) {
  if (options.headless === false || options.fallbackToVisible) throw Error('自动改板只允许后台会话');
  return options.runLiveDrc === false ? repair(options) : serializedRepair(() => repair(options));
}

async function repair({
  baselinePath, candidateProjectDir, candidatePcbMember, stlPath, rules, action, client, expectedHashes, verifyBeforeWrite, workDir = process.cwd(),
  runLiveDrc = true, minCopperClearanceMm = 0.3,
  minEdgeClearanceMm = 0.3, extraMarginMm = 0.02,
} = {}) {
  const electrical = ['track','move','pair','fill'].includes(action?.type);
  if (!electrical && !['patch-hole', 'patch-outline'].includes(action?.type)) throw new Error('Expected a patch-hole or patch-outline action');
  if (electrical && !runLiveDrc) throw new Error('Electrical edits require live DRC');
  const pcbOnly = electrical && !stlPath;
  if ((action.directed || action.edgeTrim) && !runLiveDrc) throw new Error('Directed edits require live DRC');
  const source = await realpath(candidateProjectDir);
  const root = await resolveTarget(workDir);
  requireOutsideSource(source, root);
  await mkdir(root, { recursive: true });
  const target = await mkdtemp(path.join(root, '.eda-repair-'));
  const { copyDir, pcbPath: copyPcbPath, manifestPath, pcbMember, beforeBytes, beforeSha256 } =
    await populateProjectCopy(source, target, candidatePcbMember);
  const output = { ok: true, copyDir, copyPcbPath, beforeSha256 };
  const gates = {};
  if (!runLiveDrc) gates.drc = { skipped: true, passed: true };
  let activeGate = 'geometry';
  let beforeAnalyze, afterAnalyze, patch;
  function staleInput(reason) {
    return { ...output, status: 'blocked', stale: true, rebindRequired: true, reason,
      gates: { ...gates, precheck: { passed: false, reason } }, committed: false, rolledBack: false,
      afterSha256: beforeSha256, beforeAnalyze };
  }

  try {
    const [baselineBoard, candidate, shell] = await Promise.all([
      pcbOnly ? null : loadBoardFromPath(baselinePath), loadBoardFromPath(manifestPath, { pcbMember }), pcbOnly ? null : loadStlFromPath(stlPath),
    ]);
    if (!pcbOnly) beforeAnalyze = await analyze(baselineBoard, candidate, shell, rules);
    if (expectedHashes && (expectedHashes.candidateSha256 !== beforeSha256 ||
        (!pcbOnly && (expectedHashes.baselineSha256 !== baselineBoard.sha256 ||
          expectedHashes.stlSha256 !== beforeAnalyze.result.case_sha256)))) {
      return staleInput('排队期间输入版本已变化');
    }
    const epcb2Text = textDecoder.decode(beforeBytes);
    if (electrical) {
      activeGate = 'precheck';
      if (action.sourceSha256 !== beforeSha256) throw new Error('工程版本与修改建议不一致');
      patch = patchElectrical(epcb2Text,action);
      if (!patch.safe || !patch.applied) return { ...output, status:'blocked',committed:false,rolledBack:false,
        reason:patch.reason,afterSha256:beforeSha256,gates:{precheck:{passed:false,reason:patch.reason}},beforeAnalyze };
    }
    activeGate = 'format';
    const beforeFormat = await completeValidation(client, copyPcbPath);
    const baselineFormat = compareFormatValidation(beforeFormat, beforeFormat);
    if (!baselineFormat.passed) requireGate(gates, activeGate, baselineFormat);

    output.pcbUuid = candidate.id;
    const complex = beforeBytes.length >= 1024 * 1024 || /"layerType"\s*:\s*"INNER_|"layerId"\s*:\s*(?:1[5-9]|[23]\d|4[0-6])\b/.test(epcb2Text);
    const readDrc = (expectedPatch) => runProjectPcbDrc(client, manifestPath, {
      pcbUuid: candidate.id, headless: true, fallbackToVisible: false, expectedPatch,
      mountTimeoutMs: complex ? 30000 : 25000,
    });
    if (runLiveDrc) activeGate = 'drc';
    const beforeDrc = runLiveDrc ? await readDrc() : null;
    if (!(await readFile(copyPcbPath)).equals(beforeBytes)) {
      throw new Error('The copied PCB changed during baseline collection');
    }

    activeGate = 'precheck';
    patch ??= action.type === 'patch-hole'
      ? patchMoveNpthHole({ epcb2Text, holeId: action.holeId, targetXyMm: action.targetXyMm,
        minCopperClearanceMm, minEdgeClearanceMm, directed: action.directed })
      : patchTrimOutline({ epcb2Text, baselineBoard, shellBytes: await shell.arrayBuffer(),
        rules, minCopperClearanceMm, extraMarginMm, edgeTrim: action.edgeTrim });
    if (!patch.safe || !patch.applied || (action.directed && patch.patchedText === epcb2Text)) {
      const reason = patch.reason ?? 'The requested repair made no changes';
      return {
        ...output, status: 'blocked', committed: false, rolledBack: false, reason, conflicts: patch.conflicts ?? [],
        afterSha256: beforeSha256, gates: { precheck: { passed: false, reason } }, beforeAnalyze,
      };
    }
    // Baseline collection may take seconds. Recheck the live binding before replacing any bytes.
    if (verifyBeforeWrite) {
      try { await verifyBeforeWrite(); }
      catch (error) {
        if (error.stale) return staleInput(error.reason);
        throw error;
      }
    }
    const patchedRecordIds = electrical&&action.type!=='move' ? patch.recordIds : changedRecordIds(epcb2Text, patch.patchedText);
    gates.precheck = { passed: true, patchedRecordIds };
    const patchedBytes = Buffer.from(patch.patchedText, 'utf8');
    checkRunning();
    activeGate = 'format';
    await replaceFile(copyPcbPath, patchedBytes);
    const afterFormat = await completeValidation(client, copyPcbPath);
    requireGate(gates, activeGate, compareFormatValidation(beforeFormat, afterFormat, patchedRecordIds));

    activeGate = 'geometry';
    if (pcbOnly) {
      const afterBoard=await loadBoardFromPath(manifestPath, { pcbMember });
      requireGate(gates,activeGate,{passed:afterBoard.id===candidate.id && patch.safe,scope:'pcb-only',enclosureChecked:false});
    } else {
    afterAnalyze = await analyze(baselineBoard, await loadBoardFromPath(manifestPath, { pcbMember }), shell, rules);
    const { status, pad_net_check: padNet } = afterAnalyze.result;
    const lockEnabled = afterAnalyze.result.rules?.lock_professional_pad_nets;
    requireGate(gates, activeGate, {
      passed: status === 'pass' && (!lockEnabled || padNet?.changes?.length === 0),
      status, padNetChanges: padNet?.changes ?? null,
    });
    }

    if (runLiveDrc) {
      activeGate = 'drc';
      const afterDrc = await readDrc(electrical ? patch : undefined);
      const compared=compareDrcSnapshots(beforeDrc,afterDrc);
      if(electrical)compared.nativeReadback=afterDrc.nativeReadback;
      requireGate(gates, activeGate, compared);
    }
    const afterSha256 = digest(await readFile(copyPcbPath));
    checkRunning();
    if (afterSha256 !== digest(patchedBytes)) throw new Error('The copied PCB changed during gate verification');
    if (client.offlineFallback) gates.format.simulated = true;
    const patchReview = reviewExistingPatch(epcb2Text,patch,gates);
    return {
      ...output, status: 'repaired', committed: true, rolledBack: false, afterSha256, patch, gates, beforeAnalyze, afterAnalyze, patchReview,
    };
  } catch (error) {
    if (gates[activeGate]?.passed !== false) {
      gates[activeGate] = { ...gates[activeGate], passed: false, error: error.message };
    }
    let restoredSha256;
    try {
      restoredSha256 = await restoreFile(copyPcbPath, beforeBytes, beforeSha256);
    } catch (restoreError) {
      throw new AggregateError([error, restoreError], `Could not verify PCB rollback at ${copyPcbPath}: ${restoreError.message}`);
    }
    return {
      ...output, status: 'rolled_back', committed: false, rolledBack: true, failedGates: [activeGate],
      restoredSha256, patch, gates, beforeAnalyze, afterAnalyze,
    };
  }
}
