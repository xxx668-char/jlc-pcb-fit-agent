import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, cp } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { patchElectrical } from '../../core-geometry/src/electrical.js';
import { readPatchDocument } from '../../core-geometry/src/epcb2.js';
import { verifyElectricalReadback } from '../../eda-bridge/src/drc.js';
import { executeGatedRepair } from '../../eda-bridge/src/transaction.js';
import { createDashboardServer } from '../src/server.js';

const base = path.resolve(import.meta.dirname, '../../../benchmarks/electrical');
const member = 'pcb/PCB1.epcb2';
const src = await readFile(path.join(base, member), 'utf8');
const sourceSha256 = createHash('sha256').update(src).digest('hex');
const move = { type: 'move', id: 'ac11000000000001', target: [3, 0.3], sourceSha256 };
const track = {
  type: 'track',
  net: 'GND',
  layer: 1,
  padIds: ['e5', 'e6'],
  points: [
    [-3.683, -0.8128],
    [-1.651, -0.8128],
    [-1.651, 0.0762],
  ],
  sourceSha256,
};
const refuse = (action, text = src) => assert.equal(patchElectrical(text, action).applied, false);
const entries = (t) => readPatchDocument(t).board.entries;
async function scratch(t) {
  const tmp = path.resolve(base, '../../tmp');
  await mkdir(tmp, { recursive: true });
  const dir = await mkdtemp(path.join(tmp, 'electrical-test-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('writes real 0.2 mm copper while preserving all prior records, including library and nets', () => {
  const p = patchElectrical(src, track);
  assert.ok(p.applied, p.reason);
  assert.equal(
    p.patchedText
      .split(/\r?\n/)
      .filter((l) => !l.startsWith('{"type":"LINE"'))
      .join('\n'),
    src.replaceAll('\r\n', '\n')
  );
  const added = entries(p.patchedText).filter((r) => r.type === 'LINE');
  assert.equal(added.length, 2);
  for (const r of added) {
    assert.equal(r.data.netName, 'GND');
    assert.equal(r.data.layerId, 1);
    assert.ok(Math.abs(r.data.width * 0.0254 - 0.2) < 1e-6);
  }
  assert.deepEqual([added[0].data.endX, added[0].data.endY], [added[1].data.startX, added[1].data.startY]);
  refuse(track, p.patchedText);
});
test('rejects wrong pads, layers, nets, forged endpoints, crossings, hole and board edge', () => {
  for (const change of [
    { padIds: ['e5', 'e5'] },
    { padIds: ['e5', 'e2'] },
    { layer: 2 },
    { layer: 11 },
    { net: '3V3' },
    { points: [[0, 0], track.points.at(-1)] },
    ...[
      [[0, 0]],
      [[6, 1]],
      [[0, 1.9]],
      [
        [-1, -0.2],
        [-3, -0.2],
        [-2, -1],
      ],
    ].map((bends) => ({ points: [track.points[0], ...bends, track.points.at(-1)] })),
  ]) {
    refuse({ ...track, ...change });
  }
  refuse(track, src.replace('"netName":"GND"', '"netName":"3V3"'));
});
test('moves full footprint and visible label, leaves pad mapping and hidden attrs intact', () => {
  const patch = patchElectrical(src, move);
  assert.ok(patch.applied, patch.reason);
  const before = entries(src),
    after = entries(patch.patchedText);
  assert.equal(patch.padCount, 2);
  for (const [n, r] of after.entries()) {
    if (patch.recordIds.includes(r.id)) {
      assert.ok(Math.abs((r.data.x - before[n].data.x) * 0.0254 - 0.333) < 1e-6);
      assert.ok(Math.abs((r.data.y - before[n].data.y) * 0.0254 - 0.3) < 1e-6);
    } else assert.equal(r.payload, before[n].payload);
  }
});
test('never drags a locked, grouped, attached, missing, or colliding part', () => {
  for (const change of [
    { target: [0, 0] },
    { target: [4.7, 0] },
    { target: [-1.8, 0] },
    { id: 'unknown' },
    { target: [Infinity, 2] },
  ])
    refuse({ ...move, ...change });
  for (const flag of [{ locked: true }, { groupId: 'locked' }, { pinSwap: true }]) {
    const part = entries(src).find((r) => r.id === move.id);
    refuse(move, src.replace(part.payload, JSON.stringify({ ...part.data, ...flag })));
  }
  const trace = entries(patchElectrical(src, track).patchedText).find((r) => r.type === 'LINE');
  refuse(
    move,
    src.trimEnd() +
      '\n' +
      JSON.stringify({ type: 'LINE', ticket: 30, id: 'touched' }) +
      '||' +
      JSON.stringify({ ...trace.data, startX: 89, startY: 0, endX: 35, endY: 0 }) +
      '|\n'
  );
});
test('native readback rejects lost copper, wrong width, displaced pads and network changes', () => {
  const p = patchElectrical(src, track);
  const lines = p.recordIds.map((id, i) => ({
    id,
    net: 'GND',
    layer: 1,
    width: 7.874016,
    xy: [...p.pathMil[i], ...p.pathMil[i + 1]],
  }));
  assert.ok(verifyElectricalReadback(p, { lines }).verified);
  for (const change of [{ width: 10 }, { layer: 2 }, { net: '3V3' }, { id: 'other' }, { xy: [0, 0, 0, 0] }])
    assert.throws(() => verifyElectricalReadback(p, { lines: [{ ...lines[0], ...change }, lines[1]] }));
  const m = patchElectrical(src, move);
  const native = {
    id: move.id,
    xy: [118.110236, 11.811024],
    pins: m.pins.map((p, i) => ({ primitiveId: p.id, net: '', x: i ? 134.1 : 102.1, y: 11.8 })),
  };
  assert.ok(verifyElectricalReadback(m, native).verified);
  native.pins[0].net = 'GND';
  assert.throws(() => verifyElectricalReadback(m, native));
  native.pins[0].net = '';
  native.pins[1].x += 0.2;
  assert.throws(() => verifyElectricalReadback(m, native));
});
test('mandatory native DRC, tamper rejection and exact rollback after a failed native readback', async (t) => {
  const workDir = await scratch(t);
  const client = {
    formatValidate: async () => ({
      ok: true,
      valueOk: true,
      summary: { error: 0, warning: 0, info: 0 },
      problems: [],
    }),
    openProject: async () => ({ sessionId: 1, pcbs: [{ uuid: 'ac11000000000002' }] }),
    invoke: async (_, code) => (code.includes('pcb_Drc.check') ? { passed: true, details: [] } : { lines: [] }),
    closeSession: async () => {},
  };
  const opts = { client, candidateProjectDir: base, action: track, workDir };
  await assert.rejects(executeGatedRepair({ ...opts, runLiveDrc: false }), /live DRC/);
  const stale = await executeGatedRepair({ ...opts, action: { ...track, sourceSha256: 'stale' } });
  assert.equal(stale.committed, false);
  const result = await executeGatedRepair(opts);
  assert.equal(result.rolledBack, true);
  assert.ok(result.gates.format.passed);
  assert.match(result.gates.drc.error, /实际导线/);
  assert.equal(await readFile(result.copyPcbPath, 'utf8'), src);
  assert.equal(await readFile(path.join(base, member), 'utf8'), src);
});
test('server binds the proposal to the saved version, rejects tampering, preview-only and replay', async (t) => {
  const root = await scratch(t),
    project = path.join(root, 'input');
  await cp(base, project, { recursive: true });
  const server = createDashboardServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const post = (api, body) =>
    fetch('http://127.0.0.1:' + server.address().port + '/api/' + api, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const plan = async (task) =>
    (
      await post('run-agent', {
        task,
        provider: 'mock',
        newProjectDir: project,
        selectedIds: ['e5', 'e6'],
        allowSketch: true,
      })
    ).json();
  const preview = await plan('请为选中焊盘布线，仅预览');
  assert.equal(preview.proposalId, null);
  assert.equal(preview.sketch.type, 'track');
  const { proposalId, repairId } = await plan('请为选中焊盘布线');
  assert.ok(proposalId);
  assert.equal(repairId, null);
  assert.equal((await post('studio/commit', { proposalId, net: '3V3' })).status, 400);
  await writeFile(path.join(project, member), src + '\n');
  assert.equal((await post('studio/commit', { proposalId })).status, 409);
  await writeFile(path.join(project, member), src);
  assert.equal((await post('studio/commit', { proposalId })).status, 409);
});
