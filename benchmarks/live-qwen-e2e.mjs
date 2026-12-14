import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { startLocalModel } from '../scripts/local-qwen.mjs';
import { createDashboardServer } from '../packages/ui-dashboard/src/server.js';
import { createRepairStore } from '../packages/ui-dashboard/src/repairs.js';
import { verifyArchive } from '../packages/ui-dashboard/test/verify-archive.js';

test('Local Qwen inference and live DRC', { timeout: 360000 }, async (t) => {
  const root = await mkdtemp(path.resolve('tmp/qwen-'));
  const local = await startLocalModel(0);
  const server = createDashboardServer({ repairs: createRepairStore(path.join(root, 'repairs')) });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = 'http://127.0.0.1:' + server.address().port;
  const pro = path.resolve('benchmarks/pro-datum'),
    project = path.join(pro, 'RevA');
  const read = () => readFile(path.join(project, 'pcb/PCB1.epcb2'));
  const before = await read();
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await local.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    assert.deepEqual(await read(), before);
  });
  async function post(extra) {
    const res = await fetch(base + '/api/run-agent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      body: JSON.stringify({
        newProjectDir: project,
        provider: 'local-qwen',
        baseUrl: local.baseUrl,
        model: local.id,
        ...extra,
      }),
    });
    const records = (await res.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const result = records.at(-1).result;
    const chunks = records.map(row=>row.progress).filter(p=>p?.phase==='delta').map(p=>p.text);
    if (extra.task.includes('选中安装孔')) {
      console.log('Qwen answer chunks',chunks.length);
      assert.ok(chunks.length>0);
      assert.equal(chunks.join('').trim(),result.assistantMessage.trim());
    }
    console.log(
      result?.modelInfo,
      records.map((e) => e.progress?.tool).filter(Boolean),
      result?.assistantMessage,
      result?.modelError,
      local.decisions
    );
    assert.ok(result?.ok && !result.modelError, result?.modelError ?? result?.error);
    return result;
  }
  await t.test('Ask about selected NPTH', async () => {
    const data = await post({
      task: '选中安装孔 e2 的孔径是多少？只回答数字和 mm。',
      selectedIds: ['e2'],
      readOnly: true,
    });
    assert.match(data.assistantMessage, /1(?:\.0+)?\s*(mm|毫米)/i);
    assert.equal(data.focusTarget.primitiveId, 'e2');
    assert.equal(data.repairId, null);
  });
  await t.test('Bounded routing suggestion for two selected pads leaves saved files untouched', async () => {
    const data = await post({
      newProjectDir: path.resolve('benchmarks/four-layer-dense/RevB-inner-safe'),
      task: '为选中焊盘建议一条布线草图',
      selectedIds: ['pad_g0', 'pad_g1'],
      readOnly: true,
      allowSketch: true,
    });
    assert.equal(data.sketch.type, 'track');
    assert.equal(data.sketch.net, 'GND');
    assert.equal(data.sourceUnchanged, true);
    assert.equal(data.repairId, null);
  });
  await t.test('Local inference ranks crystal evidence without writing a board',async()=>{
    const newProjectDir = path.resolve('benchmarks/complex-mcu');
    const file = path.join(newProjectDir,'pcb/PCB1.epcb2');
    const original = await readFile(file);
    const out = await post({newProjectDir,readOnly:true,task:'请检查晶振，晶振到芯片的距离是多少？'});
    assert.equal(local.decisions.at(-1),'layout:crystal');
    assert.equal(out.layoutReview.byCategory.crystal,2);
    assert.match(out.assistantMessage,/Y1\.1.*U1\.7.*4\.96009 mm/);
    assert.equal(out.repairId,null);
    assert.deepEqual(await readFile(file),original);
  });
  await t.test('Real intent classification triggers a gated live repair', async () => {
    const result = await post({
      task: '右边内缩 0.25 mm',
      oldPath: project,
      stlPath: path.join(pro, 'housing.stl'),
      rulesPath: path.join(pro, 'fixed.json'),
      runLiveDrc: true,
    });
    assert.deepEqual(local.decisions, ['layout:crystal','trim']);
    console.log('Native checks',JSON.stringify({status:result.finalStatus,reason:result.repair?.reason,
      failedGates:result.repair?.failedGates,checks:result.repair?.gates,advice:result.guidance}).slice(-2200));
    assert.equal(result.finalStatus, 'repaired', result.summary);
    assert.equal(result.sourceUnchanged, true);
    assert.equal(result.repair.gates.drc.addedCount, 0);
    assert.deepEqual(result.repair.patch.trimmed_sides, { maxX: 0.25 });
    const download = await fetch(base + '/api/repairs/' + result.repairId + '/download.zip');
    console.log(
      'DRC',
      result.repair.gates.drc.beforeTotal,
      '->',
      result.repair.gates.drc.afterTotal,
      await verifyArchive(Buffer.from(await download.arrayBuffer()), result.repair)
    );
  });
});
