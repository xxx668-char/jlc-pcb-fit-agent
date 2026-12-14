import { staleError, sameSelection as idsMatch } from '../../fit-agent/src/binding.js';
import { diagnose } from '../../fit-agent/src/diagnostics.js';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inspectEvidence, readInputSnapshot } from '../../fit-agent/src/evidence.js';
import { executeGatedRepair } from '../../eda-bridge/src/transaction.js';
import { extractPcbScene } from './pcb-preview.js';

function requireCurrent(test, message = '画板或工程已变更，请重新生成建议') {
  if (!test) throw staleError(message);
}

// The confirmation carries only a single-use identifier. Geometry, inputs and target come from the checked proposal.
export function pendingEdits() {
  const pending = new Map();
  function issue(run, body, paths, hashes) {
    const s = run.sketch;
    if (
      !s ||
      !run.sourceUnchanged ||
      run.modelError ||
      /只读|仅预览|仅供预览|不要改|禁止|不修改|不要写|只.*草图|preview only/i.test(body.task)
    )
      return null;
    const ids = s.type === 'move' ? [s.id] : s.padIds;
    if (['fill', 'pair'].includes(s.type) && body.copperMode !== s.type) return null;
    const chosen = body.selectedIds ?? [];
    if (chosen.length && !idsMatch(ids, chosen)) return null;
    if (s.type === 'track' && !/布线|走线|连线|routing/i.test(body.task)) return null;
    if (s.type === 'move' && !/移动|移至|移到|摆放|布局|move/i.test(body.task)) return null;
    if (!hashes?.candidateSha256 || hashes.candidateSha256 !== run.ledger.inputs.candidateSha256) return null;
    const key = randomUUID();
    if (pending.size >= 48) pending.delete(pending.keys().next().value);
    pending.set(key, {
      expires: Date.now() + 600000,
      action: { ...s, sourceSha256: hashes.candidateSha256 },
      paths,
      hashes,
      binding: body.binding,
      selectedIds: chosen,
      modelInfo: run.modelInfo,
      ledger: run.ledger,
    });
    return key;
  }
  async function commit(key, { workDir, client, bind, repairs, loadScene, readText, signal }) {
    const item = pending.get(key);
    pending.delete(key);
    if (item) for (const [id, entry] of pending) if (entry.ledger === item.ledger) pending.delete(id);
    requireCurrent(item && item.expires > Date.now(), '建议已使用或过期，请重新生成');
    const start = performance.now();
    const { paths, action, hashes, binding, selectedIds, modelInfo, ledger } = item;
    async function checkWindow() {
      signal.throwIfAborted();
      if (!binding) return;
      const now = await bind(binding);
      requireCurrent(
        now.newProjectDir === paths.newProjectDir &&
          now.newPcbMember === paths.newPcbMember &&
          idsMatch(selectedIds, now.selectedIds),
        '嘉立创选区或图页已变化，请重新生成建议',
      );
    }
    await checkWindow();
    if (paths.rulesJson) {
      paths.rulesPath = path.join(workDir, 'rules.json');
      await writeFile(paths.rulesPath, JSON.stringify(JSON.parse(paths.rulesJson), null, 2));
    }
    const snapshot = await readInputSnapshot(paths);
    requireCurrent(!snapshot.errors.length && JSON.stringify(snapshot.hashes) === JSON.stringify(hashes));
    const beforeText = await readText(paths.newProjectDir, paths.newPcbMember);
    const repair = await executeGatedRepair({
      baselinePath: paths.oldPath,
      candidateProjectDir: paths.newProjectDir,
      candidatePcbMember: paths.newPcbMember,
      stlPath: paths.stlPath,
      rules: snapshot.rules, expectedHashes: hashes,
      async verifyBeforeWrite() {
        requireCurrent((await inspectEvidence(paths, snapshot)).sourceUnchanged);
        await checkWindow();
      },
      action,
      client,
      workDir,
      runLiveDrc: true,
      headless: true,
      fallbackToVisible: false,
    });
    requireCurrent(!repair.stale);
    const proof = await inspectEvidence(paths, snapshot, repair);
    requireCurrent(proof.sourceUnchanged);
    const beforeAnalysis = repair.beforeAnalyze ?? null,
      afterAnalysis = repair.committed ? (repair.afterAnalyze ?? null) : null;
    const scene = (t, a) => (a ? loadScene(t, a, { isRawText: true }) : extractPcbScene(t, { full: true }));
    const beforePcbScene = await scene(beforeText, beforeAnalysis);
    const afterPcbScene = repair.committed
      ? await scene(await readFile(repair.copyPcbPath, 'utf8'), afterAnalysis)
      : null;
    await checkWindow();
    const repairId = repair.committed ? await repairs.save(repair) : null;
    if (repair.patch) delete repair.patch.patchedText;
    const gate = repair.gates[repair.failedGates?.[0]];
    const summary = repair.committed
      ? (action.type === 'pair'
          ? '已写入平行等长线对'
          : action.type === 'fill'
            ? '已写入 ' + action.net + ' 实心铜区'
            : action.type === 'track'
              ? '已连接 ' + action.net + ' 的两个焊盘'
              : '已移动 ' + action.designator + ' 及其焊盘和标注') +
        '，原工程未修改。' +
        (paths.stlPath ? '已核对装配规则。' : '未提供外壳，未检查装配。')
      : (repair.reason ?? gate?.error ?? gate?.reason ?? '检查未通过，修改已回滚');
    return {
      ok: true,
      electrical: true,
      guidance: diagnose(repair),
      mode: 'agent',
      sourceUnchanged: true,
      repairId,
      patchReview:repair.patchReview ?? null,
      repair,
      finalStatus: repair.status,
      beforePcbScene,
      afterPcbScene,
      pcbScene: afterPcbScene ?? beforePcbScene,
      analysis: afterAnalysis ?? beforeAnalysis,
      beforeAnalysis,
      afterAnalysis,
      summary,
      assistantMessage: summary,
      modelInfo,
      ledger,
      markers: [],
      ecoItems: [],
      trace: [
        ...ledger.trace,
        { phase: 'final', tool: 'electrical_' + action.type, status: repair.status, summary },
      ],
      durationMs: Math.round(performance.now() - start),
    };
  }
  return { issue, commit };
}
