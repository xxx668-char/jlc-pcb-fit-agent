import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDashboardServer } from '../src/server.js';

test('UI Dashboard 服务与全部核心场景 API 端到端通过', async (t) => {
  const srv = createDashboardServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const { port } = srv.address();
  const base = `http://127.0.0.1:${port}`;

  await t.test('静态资源 HTML / CSS / JS 正常返回', async () => {
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /JLC-PCB-Fit-Agent/);
    const css = await (await fetch(`${base}/styles.css`)).text();
    assert.match(css, /--cad-bg/);
    const js = await (await fetch(`${base}/app.js`)).text();
    assert.match(js, /renderCad/);
  });

  await t.test('/api/status 与 /api/scenarios 返回有效目录', async () => {
    const st = await (await fetch(`${base}/api/status`)).json();
    assert.equal(st.ok, true);
    assert.equal(st.project, 'JLC-PCB-Fit-Agent');

    const sc = await (await fetch(`${base}/api/scenarios`)).json();
    assert.equal(sc.ok, true);
    assert.ok(sc.scenarios.length >= 6);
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
    assert.equal(res.finalStatus, 'repaired');
    assert.equal(res.repair.committed, true);
    assert.ok(Array.isArray(res.markers) && res.markers.length > 0);
    assert.ok(res.afterAnalysis.result.cavity_checks[0].candidate.clearance_mm >= 0.1);
    assert.match(res.htmlReport, /PCB 改版装配验收报告/);
  });

  await t.test('SIG_EDGE 涉铜冲突场景触发高风险拦截并输出 ECO', async () => {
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
  });

  await t.test('Gate 3 DRC 退化场景触发原子回滚且 SHA-256 一致', async () => {
    const res = await (
      await fetch(`${base}/api/run-scenario`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenarioId: 'pro-datum-drc-rollback' }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.finalStatus, 'rolled_back');
    assert.equal(res.repair.rolledBack, true);
    assert.equal(res.repair.restoredSha256, res.repair.beforeSha256);
  });
});
