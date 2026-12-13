import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { resolvedPath } from '../packages/fit-agent/src/evidence.js';
import { countDrcViolations, createEdaCliClient, createIsolatedFormatClient, createProjectCopy, executeGatedRepair } from '../packages/eda-bridge/src/index.js';
import { createFitToolRegistry } from '../packages/fit-agent/src/tools.js';
import { createRoundedRevB } from './pro-datum/rounded.mjs';

const { values } = parseArgs({ options: {
  'live-drc': { type: 'boolean', default: false },
  visible: {type:'boolean',default:false},
  out: { type: 'string', default: path.join(import.meta.dirname, 'results/live-eda-e2e-latest.json') },
} });
const runLiveDrc = values['live-drc'];
const out = path.resolve(values.out);
const pro = path.join(import.meta.dirname, 'pro-datum');
const dense = path.join(import.meta.dirname, 'four-layer-dense');
const card = path.resolve(process.env.PCB_CARD_DEMO || 'D:/ptu建模/work/pcb-revision-regression-demo');
const report = { schema: 'jlc-pcb-fit-live-eda/v1', timestamp: new Date().toISOString(), runLiveDrc, headless:!values.visible, cases: [] };
const sha256 = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

async function protectSources(target) {
  const output = await resolvedPath(target);
  for (const root of [pro, dense, card, 'D:/ptu建模', 'D:/Antigravity/pcb-assembly-acceptance-v0.2.0']) {
    const relative = path.relative(await resolvedPath(root), output);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
      throw new Error('拒绝向源目录写入 ' + target);
    }
  }
}

async function snapshot(root, files) {
  return Object.fromEntries(await Promise.all(files.map(async (file) => [file, await sha256(path.join(root, file))])));
}

async function cardAction(row, { baselinePath, candidateProjectDir, member, rulesPath, stlPath, workDir, client, candidatePath }, netOnly) {
  const tools = createFitToolRegistry({
    oldPath: baselinePath, newProjectDir: candidateProjectDir, newPcbMember: member,
    rulesPath, stlPath, workDir, edaClient: client, runLiveDrc,
  });
  const analysis = await tools.execute('analyze_enclosure_fit');
  const { status, pad_net_check: nets, hole_checks: holes } = analysis.result;
  row.padNet = nets;
  assert.equal(status, 'fail');
  assert.ok(nets?.checked > 0);
  if (netOnly) {
    assert.ok(holes.length && holes.every((check) => check.status === 'pass'));
    assert.equal(nets.status, 'fail');
    assert.deepEqual(nets.changes, [{ pin: 'BT1.2', before: 'GND', after: 'CELL_MID' }]);
    const block = await tools.execute('gated_repair_outline');
    row.status = block.status;
    row.reason = block.reason;
    row.committed = block.committed;
    row.gates = block.gates;
    assert.equal(block.status, 'blocked');
    assert.equal(block.committed, false);
    assert.equal(block.gates.precheck.passed, false);
    assert.equal(await sha256(candidatePath), row.candidateSha256);
    return null;
  }
  assert.equal(nets.status, 'pass');
  const targets = analysis.holeRepairTargets;
  assert.equal(targets.length, 1, '预期唯一可归位安装孔');
  const [{ holeId, targetXyMm, offsetMm }] = targets;
  row.beforeOffsetMm = offsetMm;
  assert.ok(Math.abs(offsetMm - 0.8) < 0.001, '未复现 0.8 mm 偏移');
  return { type: 'patch-hole', holeId, targetXyMm };
}

async function verifyRepair(row, repair, { candidatePath, action, rules, rounded }) {
  const { status, committed, rolledBack, beforeSha256, afterSha256, restoredSha256, gates, reason } = repair;
  Object.assign(row, { status, committed, rolledBack, beforeSha256, afterSha256, restoredSha256, gates, reason });
  row.copySha256 = await sha256(repair.copyPcbPath);
  assert.equal(await sha256(candidatePath), row.candidateSha256);
  assert.equal(beforeSha256, row.candidateSha256);
  if (rolledBack) {
    assert.equal(restoredSha256, beforeSha256);
    assert.equal(row.copySha256, beforeSha256);
  }
  assert.equal(status, 'repaired', reason ?? gates.drc?.error ?? JSON.stringify(gates));
  assert.ok(committed && !rolledBack && gates.precheck.passed);
  assert.equal(row.copySha256, afterSha256);
  assert.notEqual(afterSha256, beforeSha256);
  assert.equal(repair.beforeAnalyze.result.status, 'fail');
  assert.equal(gates.format.passed, true);
  assert.equal(gates.format.addedErrors.length, 0);
  assert.equal(gates.format.addedWarnings.length, 0);
  assert.equal(gates.geometry.passed, true);
  assert.equal(gates.geometry.status, 'pass');
  assert.equal(gates.drc.passed, true);
  assert.equal(Boolean(gates.drc.skipped), !runLiveDrc);
  if (runLiveDrc) assert.equal(gates.drc.addedCount, 0);
  const after = repair.afterAnalyze.result;
  if (action.type === 'patch-hole') {
    row.afterOffsetMm = after.hole_checks.flatMap((check) => check.measurements ?? [])
      .find((hole) => hole.nearest_candidate_id === action.holeId)?.offset_mm;
    assert.ok(Number.isFinite(row.afterOffsetMm) && row.afterOffsetMm <= 1e-5);
    assert.equal(after.pad_net_check.status, 'pass');
    assert.equal(after.pad_net_check.checked, row.padNet.checked);
  } else {
    assert.equal(gates.format.afterSummary.error, 0);
    if (rounded) assert.equal(repair.patch.outline_kind, 'polygon');
    assert.deepEqual(gates.precheck.patchedRecordIds, ['e1']);
    row.clearanceMm = after.cavity_checks.map((check) => check.candidate.clearance_mm);
    assert.ok(row.clearanceMm.length && row.clearanceMm.every((mm) => mm >= rules.cavity.min_clearance_mm + 0.02 - 1e-9));
  }
}

async function exerciseCopy(row, { id, root, oldRev, newRev, member, config, stl, rounded, netOnly }, client, temp) {
  const workDir = path.join(temp, id);
  const copy = (rev) => createProjectCopy(path.join(root, rev), path.join(workDir, rev));
  const baseline = await copy(oldRev);
  const candidate = await copy(newRev);
  const stlPath = path.join(workDir, stl);
  const rulesPath = path.join(workDir, 'rules.json');
  await copyFile(path.join(root, stl), stlPath);
  await copyFile(path.join(root, config), rulesPath);
  const rules = JSON.parse(await readFile(rulesPath, 'utf8'));
  const candidateProjectDir = rounded
    ? await createRoundedRevB(candidate.copyDir, path.join(workDir, 'rounded'))
    : candidate.copyDir;
  const baselinePath = path.join(baseline.copyDir, member);
  const candidatePath = path.join(candidateProjectDir, member);
  row.candidateSha256 = await sha256(candidatePath);
  const inputs = { baselinePath, candidateProjectDir, candidatePath, member, rulesPath, stlPath, workDir, client };
  const action = root === card ? await cardAction(row, inputs, netOnly) : { type: 'patch-outline' };
  if (!action) return;
  row.action = action;
  const repair = await executeGatedRepair({
    baselinePath, candidateProjectDir, candidatePcbMember: member, stlPath, rules, action, client, workDir,
    runLiveDrc, headless: !values.visible, fallbackToVisible: false,
  });
  if (root === dense && newRev === 'RevB-inner-conflict') {
    const { status, committed, rolledBack, beforeSha256, afterSha256, conflicts, gates, reason } = repair;
    Object.assign(row, { status, committed, rolledBack, beforeSha256, afterSha256, conflicts, gates, reason });
    row.copySha256 = await sha256(repair.copyPcbPath);
    assert.equal(status, 'blocked', reason ?? gates.drc?.error);
    assert.equal(gates.precheck.passed, false);
    assert.equal(committed, false);
    assert.equal(rolledBack, false);
    for (const hash of [beforeSha256, afterSha256, row.copySha256, await sha256(candidatePath)]) {
      assert.equal(hash, row.candidateSha256);
    }
    assert.deepEqual(conflicts.map(c => [c.id, c.layerId, c.netName, c.distance_mm]),
      [['plane_3v3', 16, '3V3', 0.0984]]);
    return;
  }
  await verifyRepair(row, repair, { candidatePath, action, rules, rounded });
}

async function runCase(spec, client, temp) {
  const { id, root, oldRev, newRev, member, config, stl } = spec;
  const row = { id, passed: false, drcSnapshots: [] };
  report.cases.push(row);
  const start = Date.now();
  try {
    const files = [config, stl];
    for (const rev of [oldRev, newRev]) {
      const manifests = (await readdir(path.join(root, rev))).filter((file) => /\.eprj3$/i.test(file));
      assert.equal(manifests.length, 1, rev + ' 缺少唯一工程清单');
      files.push(rev + '/' + manifests[0], rev + '/' + member);
    }
    row.sourceBefore = await snapshot(root, files);
    try {
      // Record the native boolean independently from the no-regression verdict.
      const observed = {
        ...client,
        async invoke(session, code, options) {
          const result = await client.invoke(session, code, options);
          if (options?.args?.pcbUuid && typeof result?.passed === 'boolean') {
            const { totalViolations, categories } = countDrcViolations(result.details);
            row.drcSnapshots.push({ pcbUuid: options.args.pcbUuid, passed: result.passed, totalViolations, categories });
          }
          return result;
        },
      };
      await exerciseCopy(row, spec, observed, temp);
      const expected = !runLiveDrc || spec.netOnly ? 0 : row.committed ? 2 : 1;
      assert.equal(row.drcSnapshots.length, expected, '缺少原生 DRC 检查记录');
      if (expected === 2) {
        const [before, after] = row.drcSnapshots;
        assert.equal(before.pcbUuid, after.pcbUuid);
        assert.equal(before.totalViolations, row.gates.drc.beforeTotal);
        assert.equal(after.totalViolations, row.gates.drc.afterTotal);
      }
      row.passed = true;
    } finally {
      row.sourceAfter = await snapshot(root, files);
      row.sourceUnchanged = isDeepStrictEqual(row.sourceBefore, row.sourceAfter);
      assert.ok(row.sourceUnchanged, '源工程 SHA-256 不一致');
    }
  } catch (error) {
    row.passed = false;
    row.error = error.message;
    console.error(id, error.message);
  } finally {
    try {
      await client.closeOwnedSessions();
    } catch (error) {
      row.passed = false;
      row.cleanupError = error.message;
      console.error(id, '会话清理失败', error.message);
    }
    row.durationMs = Date.now() - start;
    console.log(id, row.passed ? 'PASS' : 'FAIL', row.durationMs + ' ms', 'DRC',
      row.drcSnapshots.map(s => s.totalViolations).join(' -> ') || '-');
  }
}

async function run(temp, cli) {
  const executable = cli.detectExecutable();
  report.cli = { executable, available: Boolean(executable) };
  if (!executable) throw new Error('未检测到嘉立创 CLI，请检查 JLCEDA_CLI');
  const validator = await createIsolatedFormatClient(executable, temp);
  report.cli.version = validator.version ?? (await cli.doctor()).value?.bridgeVersion ?? 'unknown';
  console.log('嘉立创 CLI', executable, report.cli.version, runLiveDrc ? '启用真机 PCB_Drc' : '跳过 PCB_Drc');
  const client = { ...cli, formatValidate: validator.formatValidate };
  const datum = { root: pro, oldRev: 'RevA', newRev: 'RevB', member: 'pcb/PCB1.epcb2', config: 'fixed.json', stl: 'housing.stl' };
  await runCase({ ...datum, id: 'pro-datum-repair' }, client, temp);
  await runCase({ ...datum, id: 'pro-datum-rounded-repair', rounded: true }, client, temp);
  for (const variant of ['safe', 'conflict']) {
    await runCase({ ...datum, root: dense, id: 'four-layer-inner-' + variant, newRev: 'RevB-inner-' + variant }, client, temp);
  }
  const demo = { root: card, oldRev: 'RevB', member: 'pcb/PCB2.epcb2', config: 'portable-examples/card.json', stl: 'B-Electronics-spacer.stl' };
  const present = await stat(card).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  for (const newRev of ['RevC-test-hole-0p8mm', 'RevC-test-net']) {
    if (!present) report.cases.push({ id: newRev, skipped: true, reason: '未安装本地卡套灯板夹具' });
    else await runCase({ ...demo, id: newRev, newRev, netOnly: newRev === 'RevC-test-net' }, client, temp);
  }
}

await protectSources(out);
try {
  await protectSources(os.tmpdir());
  const temp = await mkdtemp(path.join(os.tmpdir(), 'jlc-live-eda-'));
  try {
    const cli = createEdaCliClient({ tempDir: temp, isolatedProjectRoot: temp });
    try {
      await run(temp, cli);
    } finally {
      await cli.closeOwnedSessions();
    }
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
} catch (error) {
  report.error = error.message;
  console.error(report.error);
}
report.passedCases = report.cases.filter((row) => row.passed).length;
report.drcSnapshotCount = report.cases.reduce((total, row) => total + (row.drcSnapshots?.length ?? 0), 0);
report.skippedCases = report.cases.filter((row) => row.skipped).length;
report.ok = !report.error && report.cases.length === 6 && report.cases.every((row) => row.passed || row.skipped);
report.failedCases = report.cases.filter(row => !row.passed && !row.skipped).length;
console.log('通过', report.passedCases, '失败', report.failedCases, '跳过', report.skippedCases);
console.table(report.cases.map(({ id, skipped, passed, status, gates, sourceUnchanged, reason, error, cleanupError, conflicts }) => ({
  id, result: skipped ? 'SKIP' : passed ? 'PASS' : 'FAIL', status: status ?? reason ?? '-',
  format: gates?.format?.passed ?? '-', geometry: gates?.geometry?.status ?? '-',
  drc: gates?.drc?.skipped ? 'SKIP' : gates?.drc?.passed ?? '-', sourceUnchanged,
  detail: cleanupError ?? error?.split('\n')[0] ?? conflicts?.map(c => c.netName + ' / ' + c.id + ' / ' + c.distance_mm + ' mm').join(', ') ?? '',
})));
await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, JSON.stringify(report, null, 2) + '\n');
console.log('JSON', out);
if (!report.ok) process.exitCode = 1;
