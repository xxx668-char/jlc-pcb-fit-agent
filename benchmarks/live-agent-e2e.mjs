import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { createEdaCliClient } from '../packages/eda-bridge/src/index.js';
import { resolvedPath } from '../packages/fit-agent/src/evidence.js';
import { createRepairStore } from '../packages/ui-dashboard/src/repairs.js';
import { createDashboardServer } from '../packages/ui-dashboard/src/server.js';
import { verifyArchive } from '../packages/ui-dashboard/test/verify-archive.js';

const pro = path.join(import.meta.dirname, 'pro-datum');
const project = path.join(pro, 'RevA');
const pcbHash = async () => createHash('sha256').update(await readFile(path.join(project, 'pcb/PCB1.epcb2'))).digest('hex');

async function listen(server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

const edits = [
  { task: '右边内缩 0.25 mm', tool: 'gated_trim_edge', args: { edge: 'right', amountMm: 0.25 } },
  { task: '将安装孔 e2 移至 (-0.5, 0) mm', tool: 'gated_move_npth_hole', args: { holeId: 'e2', targetXyMm: [-0.5, 0] } },
];

// Only the model is scripted. Both native DRC snapshots, project delivery and canvas readback are live.
for (const edit of edits) test(edit.task, { timeout: 360000 }, async t => {
  const tmp = path.resolve(import.meta.dirname, '../tmp');
  assert.equal(path.relative(tmp, await resolvedPath(tmp)), '');
  await mkdir(tmp, { recursive: true });
  const root = await mkdtemp(path.join(tmp, 'live-agent-'));
  const client = createEdaCliClient({ tempDir: root, isolatedProjectRoot: root });
  const dashboard = createDashboardServer({ quietDelivery: true, repairs: createRepairStore(path.join(root, 'deliveries')), openClient: () => client });
  const calls = [];
  const reply = '副本检查完毕。';
  const relay = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    calls.push(messages);
    const name = calls.length === 1 ? 'analyze_enclosure_fit' : edit.tool;
    const message = calls.length > 2 ? { content: reply } : {
      reasoning_content: 'test-' + calls.length, content: null,
      tool_calls: [{ id: 'call-' + calls.length, type: 'function', function: {
        name, arguments: calls.length === 1 ? '' : JSON.stringify({ ...edit.args, note: 'regression' }),
      } }],
    };
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  const before = await pcbHash();
  t.after(async () => {
    for (const server of [dashboard, relay]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await client.closeOwnedSessions();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    assert.equal(await pcbHash(), before);
  });
  const baseUrl = await listen(relay);
  const base = await listen(dashboard);
  const post = async (api, data) => {
    const response = await fetch(base + api, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data) });
    const result = await response.json();
    assert.ok(response.ok && result.ok, result.error);
    return result;
  };
  const data = await post('/api/run-agent', {
    task: edit.task, provider: 'relay', model: 'test-reasoner', apiKey: 'fixture-only', baseUrl,
    oldPath: project, newProjectDir: project, stlPath: path.join(pro, 'housing.stl'), rulesPath: path.join(pro, 'fixed.json'),
    runLiveDrc: true,
  });
  const { repair, repairId, finalStatus, sourceUnchanged } = data;
  assert.equal(finalStatus, 'repaired', JSON.stringify(repair?.gates ?? data.summary));
  assert.equal(sourceUnchanged, true);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].filter(m => m.role === 'assistant').map(m => m.reasoning_content), ['test-1', 'test-2']);
  assert.equal(data.assistantMessage, reply);
  assert.equal(repair.beforeSha256, before);
  assert.equal(repair.action.directed, true);
  assert.equal(repair.gates.drc.addedCount, 0);
  assert.equal(repair.gates.drc.afterTotal, 0);
  if (edit.args.edge) assert.deepEqual(repair.patch.trimmed_sides, { maxX: edit.args.amountMm });
  else assert.deepEqual(repair.patch.after_xy_mm, edit.args.targetXyMm);
  const prefix = '/api/repairs/' + repairId;
  const download = await fetch(base + prefix + '/download.zip');
  assert.equal(download.status, 200);
  const archive = await verifyArchive(Buffer.from(await download.arrayBuffer()), repair);
  console.log(edit.tool, finalStatus, 'DRC', repair.gates.drc.beforeTotal, '->', repair.gates.drc.afterTotal, archive);
  const { sessionId, pcbUuid } = await post(prefix + '/open-in-eda', {});
  assert.ok(sessionId);
  assert.equal(pcbUuid, data.afterAnalysis.result.candidate.pcb_id);
  const context = await post('/api/eda-active-context', { sessionId });
  assert.ok(context.context.project?.uuid);
  console.log('Opened project', context.context.project.name, 'document', context.context.document);
  assert.equal(context.context.document?.uuid, pcbUuid);
  const selected = await post('/api/eda-locate', { sessionId, primitiveIds: ['e2'] });
  assert.equal(selected.result.select.selected, true);
  const { context: after } = await post('/api/eda-active-context', { sessionId });
  assert.ok(after.selectedIds.includes('e2'), JSON.stringify(after.selectedIds));
  const { binding } = await post('/api/studio/bind', { projectUuid: after.project.uuid, pcbUuid });
  assert.equal(binding.sessionId, sessionId);
  assert.equal(binding.expectedSha256, repair.afterSha256);
  assert.ok(binding.selectedIds.includes('e2'));
  const read = await post('/api/run-agent', { provider:'mock', task:'只读查看这个孔', binding,
    newProjectDir:'must-never-be-used', readOnly:true });
  assert.equal(read.selection[0].id,'e2');
  assert.equal(read.focusTarget.primitiveId,'e2');
  const stale = await fetch(base+'/api/run-agent', {method:'POST',body:JSON.stringify({
    binding:{...binding,expectedSha256:'0'.repeat(64)},provider:'mock',task:'读取画布'
  })});
  assert.equal(stale.status,409);
  console.log('Verified session, PCB UUID, selected hole and stale hash rejection');
  console.log('Selection read back from EDA:', after.selectedIds);
});
