import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDashboardServer } from '../src/server.js';
import { createRepairStore } from '../src/repairs.js';
import { verifyArchive } from './verify-archive.js';
import { verdict } from '../public/assistant-ui.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

test('UI distinguishes no new violations from a clean PCB and from skipped DRC', () => {
  const gates = { format: { passed: true, afterSummary: { error: 4 } }, drc: { passed: true, afterTotal: 24 } };
  const data = { finalStatus: 'repaired', repair: { committed: true, gates } };
  const [tone, , note] = verdict(data);
  assert.equal(tone, 'warn');
  assert.match(note, /4 项原有格式错误/);
  assert.match(note, /24 项原有 DRC 问题/);
  gates.drc = { passed: true, skipped: true };
  assert.equal(verdict(data)[1], '待检查 DRC');
  gates.drc = { passed: true, afterTotal: 0 };
  gates.format.afterSummary.error = 0;
  assert.equal(verdict(data)[0], 'pass');
});

async function listen(t, server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

const post = (url, body) => fetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('dashboard passes through relay errors, model list and final answer without leaking the key', async t => {
  const requests = [];
  const baseUrl = await listen(t, createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { model } = JSON.parse(raw || '{}');
    requests.push([req.method, req.url, req.headers.authorization]);
    if (model === 'bad-key' || model === 'bad-model') {
      res.statusCode = model === 'bad-key' ? 401 : 400;
      res.end(JSON.stringify({ error: { message: model + ' ' + req.headers.authorization } }));
    } else if (req.method === 'GET') {
      res.end(JSON.stringify({ data: [{ id: 'test-chat' }] }));
    } else {
      res.end(JSON.stringify({ choices: [{ message: { content: '测试回复 <pcb>' } }] }));
    }
  }));
  const base = await listen(t, createDashboardServer());
  const config = { baseUrl, provider: 'relay', apiKey: 'test-secret', model: 'test-chat' };
  const pcb = { newProjectDir: path.join(repoRoot, 'benchmarks', 'pro-datum', 'RevB'), task: '只读打开' };
  const models = await (await post(base + '/api/llm/models', config)).json();
  assert.deepEqual(models.models, ['test-chat']);
  const probe = await (await post(base + '/api/llm/test', config)).json();
  assert.equal(probe.model, 'test-chat');
  const answer = await (await post(base + '/api/run-agent', { ...config, ...pcb })).json();
  assert.equal(answer.assistantMessage, '测试回复 <pcb>');
  assert.equal(answer.boardInspection.status, 'inspected');
  assert.equal(answer.finalStatus, 'unknown');
  assert.equal(answer.repairId, null);
  assert.doesNotMatch(JSON.stringify([probe, models, answer]), /test-secret/);
  for (const [model, status] of [['bad-key', 401], ['bad-model', 400]]) {
    for (const api of ['/api/llm/test', '/api/run-agent']) {
      const response = await post(base + api, { ...config, ...pcb, model });
      assert.equal(response.status, status);
      const { error } = await response.json();
      assert.ok(error.includes(model));
      assert.doesNotMatch(error, /test-secret/);
    }
  }
  assert.deepEqual(requests, [['GET', '/v1/models', 'Bearer test-secret'],
    ...Array(6).fill(['POST', '/v1/chat/completions', 'Bearer test-secret'])]);
});

test('canvas ignores closed and hidden sessions and reads the unwrapped active document', async t => {
  const context = { project: { name: 'opened' }, document: { name: 'PCB1' }, selectedIds: ['e2'] };
  const calls = [];
  const base = await listen(t, createDashboardServer({ openClient: () => ({
    doctor: async () => ({ value: { connected: true } }), detectExecutable: () => 'test',
    sessionList: async () => ({ value: [
      { sessionId: 'previous', status: 'closed' }, { sessionId: 'hidden', status: 'alive', headless: true },
      { sessionId: 'current', status: 'alive', origin: 'user' },
    ] }),
    invoke: async id => { calls.push(id); return context; },
  }) }));
  const { eda } = await (await fetch(base + '/api/status')).json();
  assert.deepEqual(eda.sessions.map(s => s.sessionId), ['current']);
  assert.deepEqual((await (await post(base + '/api/eda-active-context', {})).json()).context, context);
  assert.equal((await post(base + '/api/eda-locate', { sessionId: 'previous', primitiveIds: ['e2'] })).status, 400);
  assert.deepEqual(calls, ['current']);
});

test('reopening a repair targets the verified PCB and closes a session that fails to load it', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fit-open-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createRepairStore(root, 1);
  const base = await listen(t, createDashboardServer({ repairs: store }));
  const create = async () => (await post(base + '/api/run-scenario', { scenarioId: 'pro-datum-repair' })).json();
  const old = await create();
  const data = await create();
  assert.ok(old.repairId && data.repairId);
  await assert.rejects(store.download(old.repairId), { code: 'ENOENT' });
  const expected = data.afterAnalysis.result.candidate.pcb_id;
  const events = [];
  const client = {
    async openProject(file, options) {
      assert.equal(path.dirname(file), data.repair.copyDir);
      assert.equal(options.headless, false);
      return { sessionId: 'mine', pcbs: [{ uuid: 'wrong' }, { uuid: expected }] };
    },
    async invoke(id, code, { args }) {
      events.push([id, args.uuid]);
      assert.match(code, /waitForDocumentReady/);
      return false;
    },
    async closeSession(id) { events.push(['close', id]); },
  };
  await assert.rejects(store.open(data.repairId, client), /PCB 图页/);
  assert.deepEqual(events, [['mine', expected], ['close', 'mine']]);
});

test('UI Dashboard 服务与全部核心场景 API 端到端通过', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'fit-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const srv = createDashboardServer({ repairs: createRepairStore(root, 2) });
  const base = await listen(t, srv);

  async function checkDownload({ repairId, repair }) {
    const prefix = base + '/api/repairs/' + repairId;
    const download = await fetch(prefix + '/download.zip');
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'application/zip');
    assert.ok(download.headers.get('content-disposition').includes('repaired-' + repairId + '.zip'));
    const bytes = Buffer.from(await download.arrayBuffer());
    assert.equal(bytes.length, Number(download.headers.get('content-length')));
    await verifyArchive(bytes, repair);
    const inline = await fetch(prefix + '/archive');
    assert.equal(inline.status, 200);
    await verifyArchive(Buffer.from(await inline.arrayBuffer()), repair);
  }

  await t.test('静态资源 HTML / CSS / JS 与 CORS 预检正常返回', async () => {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.headers.get('access-control-allow-origin'), null);
    const html = await htmlRes.text();
    assert.match(html, /JLC-PCB-Fit-Agent/);
    assert.match(html, /AI 改板助手/);
    assert.match(html, /模型设置/);
    assert.match(html, /layerInner/);
    const css = await (await fetch(`${base}/styles.css`)).text();
    assert.match(css, /--cad-bg/);
    const js = await (await fetch(`${base}/app.js`)).text();
    assert.match(js, /renderCad/);
    const shared = await (await fetch(base + '/assistant-ui.js')).text();
    assert.match(shared, /查看执行过程与技术校验/);
    assert.match(shared, /AbortController/);
    assert.doesNotMatch(shared, /from ['"]node:/);
    assert.equal((await fetch(base + '/assistant-ui.css')).status, 200);

    const opt = await fetch(`${base}/api/run-agent`, { method: 'OPTIONS' });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get('access-control-allow-origin'), null);
  });

  await t.test('/api/status、/api/providers 与 /api/scenarios 返回有效目录', async () => {
    const stRes = await fetch(`${base}/api/status`);
    assert.equal(stRes.headers.get('access-control-allow-origin'), null);
    const st = await stRes.json();
    assert.equal(st.ok, true);
    assert.match(st.version, /^\d+\.\d+\.\d+$/);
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
    assert.ok(res.repairId && res.repairId === res.repair.repairId);
    assert.equal(await readFile(res.repair.copyPcbPath, 'utf8'), res.repair.patch.patchedText);
    await checkDownload(res);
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

  for (const [scenarioId, rev] of [['pro-datum-hole-repair', 'RevA'], ['pro-datum-copper-block', 'RevB']]) {
    await t.test(scenarioId + ' 预览和后续对话读取同一块修改前的板子', async () => {
      const pro = path.join(repoRoot, 'benchmarks', 'pro-datum');
      const post = async (api, body) => (await fetch(base + '/api/' + api, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })).json();
      const preview = await post('run-scenario', { scenarioId });
      assert.equal(preview.ok, true, preview.error);
      const chat = await post('run-agent', {
        scenarioId, provider: 'mock', oldPath: path.join(pro, 'RevA'), newProjectDir: path.join(pro, rev),
        stlPath: path.join(pro, 'housing.stl'), rulesPath: path.join(pro, 'fixed.json'),
      });
      assert.equal(chat.ok, true, chat.error);
      const hash = preview.beforeAnalysis.result.candidate.source_sha256;
      assert.match(hash, /^[a-f0-9]{64}$/);
      assert.equal(chat.beforeAnalysis.result.candidate.source_sha256, hash);
      assert.equal(chat.sourceUnchanged, true);
      if (rev === 'RevB') assert.equal(chat.repair.committed, false);
      else assert.deepEqual(chat.beforeAnalysis.result.hole_checks, preview.beforeAnalysis.result.hole_checks);
    });
  }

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
    assert.ok(!res.repairId);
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
    assert.ok(!res.repairId);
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
    assert.ok(res.repairId && res.repairId === res.repair.repairId);
    await checkDownload(res);
    await writeFile(res.repair.copyPcbPath, 'changed after verification');
    assert.equal((await fetch(base + '/api/repairs/' + res.repairId + '/download.zip')).status, 409);
    assert.equal((await fetch(base + '/api/repairs/' + res.repairId + '/open-in-eda', { method: 'POST' })).status, 409);
    assert.equal((await fetch(base + '/api/repairs/invalid/download.zip')).status, 404);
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
