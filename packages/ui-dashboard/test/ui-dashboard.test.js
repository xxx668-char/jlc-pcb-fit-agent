import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDashboardServer } from '../src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

test('UI Dashboard 服务与全部核心场景 API 端到端通过', async (t) => {
  const srv = createDashboardServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;

  await t.test('静态资源 HTML / CSS / JS 与 CORS 预检正常返回', async () => {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.headers.get('access-control-allow-origin'), '*');
    const html = await htmlRes.text();
    assert.match(html, /JLC-PCB-Fit-Agent/);
    assert.match(html, /AI Agent 硬件副驾/);
    const css = await (await fetch(`${base}/styles.css`)).text();
    assert.match(css, /--cad-bg/);
    const js = await (await fetch(`${base}/app.js`)).text();
    assert.match(js, /renderCad/);

    const opt = await fetch(`${base}/api/run-agent`, { method: 'OPTIONS' });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get('access-control-allow-origin'), '*');
  });

  await t.test('/api/status、/api/providers 与 /api/scenarios 返回有效目录', async () => {
    const stRes = await fetch(`${base}/api/status`);
    assert.equal(stRes.headers.get('access-control-allow-origin'), '*');
    const st = await stRes.json();
    assert.equal(st.ok, true);
    assert.equal(st.version, '0.5.0');
    assert.equal(st.project, 'JLC-PCB-Fit-Agent');
    assert.equal(st.fitAgentReady, true);

    const pv = await (await fetch(`${base}/api/providers`)).json();
    assert.equal(pv.ok, true);
    assert.ok(Array.isArray(pv.providers) && pv.providers.length >= 9);
    assert.equal(pv.providers[0].id, 'mock');
    assert.equal(pv.providers[0].configured, true);
    for (const item of pv.providers) {
      assert.equal('apiKey' in item, false, 'provider 目录绝不泄露明文 API Key');
    }

    const sc = await (await fetch(`${base}/api/scenarios`)).json();
    assert.equal(sc.ok, true);
    assert.ok(sc.scenarios.length >= 6);
    assert.equal(sc.scenarios.find((s) => s.id === 'pro-datum-rounded-repair')?.expected, 'repaired');
    assert.equal(sc.scenarios.find((s) => s.id === 'four-layer-inner-block')?.expected, 'blocked');
    const simScenario = sc.scenarios.find((s) => s.id === 'pro-datum-drc-rollback');
    assert.equal(simScenario?.simulated, true);
    assert.ok(simScenario?.simulationNote?.length > 10);
  });

  await t.test('四层板内层铜区与 ECO 定位一致', async () => {
    const res = await (await fetch(base + '/api/run-scenario', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarioId: 'four-layer-inner-block' }),
    })).json();
    assert.equal(res.finalStatus, 'blocked', res.error);
    assert.ok(res.pcbScene.regions.some(r => r.layerId === 16 && r.id === 'plane_3v3'
      && r.isConflict && r.conflictDistanceMm === 0.0984 && r.rings[0].length >= 4));
    assert.ok(res.pcbScene.tracks.some(t => t.layerId === 16));
    assert.ok(res.ecoItems.some(e => e.netName === '3V3' && e.primitiveId === 'plane_3v3' && e.layerId === 16));
  });

  await t.test('RevB 自动内缩安全修复场景返回 repaired 且余量达标', async () => {
    const res = await (
      await fetch(`${base}/api/run-scenario`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenarioId: 'pro-datum-repair' }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.simulated, false);
    assert.equal(res.finalStatus, 'repaired');
    assert.equal(res.repair.committed, true);
    assert.ok(Array.isArray(res.markers) && res.markers.length > 0);
    assert.ok(res.afterAnalysis.result.cavity_checks[0].candidate.clearance_mm >= 0.1);
    assert.match(res.htmlReport, /PCB 改版装配验收报告/);
  });

  await t.test('圆角板自动内缩保留顶层走线并返回前后场景', async () => {
    const res = await (await fetch(base + '/api/run-scenario', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarioId: 'pro-datum-rounded-repair' }),
    })).json();
    assert.equal(res.ok, true, res.error);
    assert.equal(res.finalStatus, 'repaired');
    assert.equal(res.repair.committed, true);
    assert.equal(res.repair.patch.outline_kind, 'polygon');
    assert.equal(res.repair.gates.drc.skipped, true);
    assert.equal(res.beforeAnalysis.result.status, 'fail');
    assert.equal(res.afterAnalysis.result.status, 'pass');
    for (const scene of [res.beforePcbScene, res.afterPcbScene]) {
      assert.ok(scene.outlines[0].points.length > 5);
      assert.ok(scene.tracks.some((tr) => tr.netName === 'VCC_SAFE' && tr.layerId === 1));
    }
    assert.notDeepEqual(res.beforePcbScene.outlines, res.afterPcbScene.outlines);
    assert.deepEqual(res.pcbScene, res.afterPcbScene);
    assert.ok(res.markers.length && res.markerMeta.length && res.trace.length && res.htmlReport);
  });

  await t.test('圆角场景继续对话时重建同一圆角板，跳过 DRC 时不宣告放行', async () => {
    const pro = path.join(repoRoot, 'benchmarks', 'pro-datum');
    const data = await (await fetch(base + '/api/run-agent', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scenarioId: 'pro-datum-rounded-repair', provider: 'mock', runLiveDrc: false,
        oldPath: path.join(pro, 'RevA'), newProjectDir: path.join(pro, 'RevB'),
        stlPath: path.join(pro, 'housing.stl'), rulesPath: path.join(pro, 'fixed.json'),
      }),
    })).json();
    assert.equal(data.finalStatus, 'unknown', data.error);
    assert.equal(data.repair.patch.outline_kind, 'polygon');
    assert.equal(data.afterAnalysis.result.status, 'pass');
    assert.ok(data.afterPcbScene.tracks.some((tr) => tr.netName === 'VCC_SAFE'));
  });

  await t.test('SIG_EDGE 涉铜冲突场景触发高风险拦截并输出多铜层 pcbScene 与 ECO', async () => {
    const res = await (
      await fetch(`${base}/api/run-scenario`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenarioId: 'pro-datum-copper-block' }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.finalStatus, 'blocked');
    assert.equal(res.repair.committed, false);
    assert.ok(res.ecoItems.some((e) => String(e.netName).includes('SIG_EDGE')));
    assert.ok(res.pcbScene, '应提取真实 .epcb2 多铜层场景');
    assert.ok(
      res.pcbScene.tracks.some((tr) => tr.netName === 'SIG_EDGE' && tr.isConflict === true),
      '应在 pcbScene.tracks 中高亮标记 SIG_EDGE 涉铜走线'
    );
    assert.ok(res.pcbScene.pads.length >= 1);
    assert.ok(res.pcbScene.outlines.length >= 1);
  });

  await t.test('Gate 3 DRC 退化场景显式标注 simulated 并触发原子回滚', async () => {
    const res = await (
      await fetch(`${base}/api/run-scenario`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenarioId: 'pro-datum-drc-rollback' }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.simulated, true);
    assert.ok(typeof res.simulationNote === 'string' && res.simulationNote.includes('模拟'));
    assert.equal(res.finalStatus, 'rolled_back');
    assert.equal(res.repair.rolledBack, true);
    assert.equal(res.repair.restoredSha256, res.repair.beforeSha256);
  });

  await t.test('/api/run-agent (mock) 在 RevA→RevA 返回 pass 并生成完整账本', async () => {
    const proDir = path.join(repoRoot, 'benchmarks', 'pro-datum');
    const res = await (
      await fetch(`${base}/api/run-agent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'mock',
          oldPath: path.join(proDir, 'RevA'),
          newProjectDir: path.join(proDir, 'RevA'),
          stlPath: path.join(proDir, 'housing.stl'),
          rulesPath: path.join(proDir, 'fixed.json'),
          runLiveDrc: false,
        }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'agent');
    assert.equal(res.finalStatus, 'pass');
    assert.ok(Array.isArray(res.ledger?.plan) && res.ledger.plan.length >= 4);
    assert.ok(Array.isArray(res.ledger?.trace) && res.ledger.trace.length >= 1);
  });

  await t.test('/api/run-agent (mock) 在 RevA→RevB 执行自动修复并遵守严格 DRC 语义', async () => {
    const proDir = path.join(repoRoot, 'benchmarks', 'pro-datum');
    const res = await (
      await fetch(`${base}/api/run-agent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'mock',
          oldPath: path.join(proDir, 'RevA'),
          newProjectDir: path.join(proDir, 'RevB'),
          stlPath: path.join(proDir, 'housing.stl'),
          rulesPath: path.join(proDir, 'fixed.json'),
          runLiveDrc: false,
        }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.repair?.committed, true);
    assert.equal(res.finalStatus, 'unknown');
    assert.match(res.summary, /PCB DRC 待验证/);
    assert.ok(res.afterAnalysis?.result?.cavity_checks?.[0]?.candidate?.clearance_mm >= 0.1);
    assert.ok(res.beforePcbScene && res.afterPcbScene, 'Agent 修补前后均应附带多铜层 pcbScene');
  });

  await t.test('/api/run-eval (mock, save:false) 返回 5/5 基准评测通过', async () => {
    const res = await (
      await fetch(`${base}/api/run-eval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'mock', save: false }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.savedFile, null);
    assert.equal(res.report?.passedCases, 5);
    assert.equal(res.report?.totalCases, 5);
    assert.equal(res.report?.passRate, 1);
  });

  await t.test('/api/eval-results 发现已保存的基准报告', async () => {
    const res = await (await fetch(`${base}/api/eval-results`)).json();
    assert.equal(res.ok, true);
    assert.ok(Array.isArray(res.reports) && res.reports.length >= 1);
  });
});
