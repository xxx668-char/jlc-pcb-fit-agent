import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { bindCanvas, gestureRequest, explicitEdit, shellPositions } from '../src/studio.js';
import {
  bend,
  bounds,
  edgeEstimate,
  history,
  rectangle,
  routeWarnings,
  snap,
  toPcb,
  toScene,
  transformScene,
} from '../public/studio-geometry.js';
import { createFitToolRegistry, createMockLlmClient, runFitAgent } from '../../fit-agent/src/index.js';
import { extractPcbScene } from '../src/pcb-preview.js';
import { BoxGeometry, Float32BufferAttribute, Mesh } from 'three';
import { surfaceContacts } from '../public/assembly-fit.js';
const fixtures = path.resolve(import.meta.dirname, '../../../benchmarks');
const project = path.join(fixtures, 'four-layer-dense/RevB-inner-conflict');
const board = await readFile(path.join(project, 'pcb/PCB1.epcb2'));
const scene = extractPcbScene(board.toString());
const pro = path.join(fixtures, 'pro-datum');
const base = { task: '为选中焊盘画布线草图', newProjectDir: project, allowSketch: true, readOnly: true };
const track = { kind: 'track', startPadId: 'pad_g0', endPadId: 'pad_g1', points: [[-4, 0.8]], layer: 1 };
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('STL surface contact follows an estimated component when its Z position changes', () => {
  const parts = [new Mesh(new BoxGeometry(1, 1, 1))];
  const surface = new Float32BufferAttribute([-2, -2, 0, 2, -2, 0, 0, 2, 0], 3);
  assert.deepEqual(surfaceContacts(parts, surface), parts);
  parts[0].position.z = 1;
  assert.deepEqual(surfaceContacts(parts, surface), []);
  parts[0].position.set(1.8, 1.8, 0);
  assert.deepEqual(surfaceContacts(parts, surface), []);
});

test('STL triangles are available only for the checked shell version', async () => {
  const stlPath = path.join(pro, 'housing.stl');
  const sha256 = hash(await readFile(stlPath));
  const bytes = await shellPositions({ stlPath, sha256 });
  assert.ok(bytes.length > 0);
  assert.equal(bytes.length % 36, 0);
  await assert.rejects(shellPositions({ stlPath, sha256: '0'.repeat(64) }), { status: 409 });
  await assert.rejects(shellPositions({ stlPath: 'error.txt', sha256 }), { status: 409 });
});
test('Binding rejects wrong tab, project, duplicate and changed PCB', async () => {
  const context = { projectUuid: 'p', pcbUuid: '4deaebc712aa4492', parent: 'p', selectedIds: ['e2'] };
  const client = { invoke: async () => context };
  const session = { sessionId: 'abc', path: path.join(project, 'RevB-inner-conflict.eprj3') };
  const valid = await bindCanvas(client, [session], context);
  assert.equal(valid.newPcbMember, 'pcb/PCB1.epcb2');
  assert.equal(valid.expectedSha256, hash(board));
  for (const changes of [
    { sessionId: 'x' },
    { projectUuid: 'another' },
    { pcbUuid: 'wrong' },
    { selectedIds: ['other'] },
    { expectedSha256: hash('different') },
  ]) {
    await assert.rejects(bindCanvas(client, [session], { ...valid, ...changes }), { status: 409, stale: true, rebindRequired: true });
  }
  await assert.rejects(bindCanvas(client, [session, session], context), { status: 409 });
});
test('Gesture requires a real distance or pair of finite coordinates and a single target', () => {
  for (const cmd of [
    { edge: 'x', amountMm: 0.2 },
    { edge: 'top', amountMm: -1 },
    { holeId: 'e2', targetXyMm: [0, Infinity] },
    { holeId: 'e2\n', targetXyMm: [0, 0] },
    { edge: 'right', amountMm: 0.0000001 },
  ]) {
    assert.throws(() => gestureRequest(cmd), { status: 409 });
  }
  assert.equal(gestureRequest({ holeId: 'e2', targetXyMm: [0, -0.5] }).task, '将安装孔 e2 移至 (0, -0.5) mm');
  assert.deepEqual(explicitEdit('右边内缩 0.25 mm').args, { edge: 'right', amountMm: 0.25 });
  assert.equal(explicitEdit('不要将右边内缩 0.2 mm'), undefined);
  assert.equal(explicitEdit('上边内缩 0.2 mm 下边内缩 0.2 mm'), undefined);
});
test('Board placement round trips flipped and rotated frames', () => {
  for (const rotation_deg of [0, 90, 180, -90, 31])
    for (const flip_y of [false, true]) {
      const result = {
        rules: { placement: { rotation_deg, flip_y, case_origin_mm: [51, 64] } },
        candidate: { raw_datum_xy_mm: [10, 20] },
      };
      const p = [-0.4, 3.25];
      const back = toPcb(toScene(p, result), result);
      assert.ok(Math.hypot(back[0] - p[0], back[1] - p[1]) < 0.000002);
    }
});
test('Projection finds the 3V3 plane even if the active layer is top copper', () => {
  const plot = {
    candidate: scene.outlines[0].points,
    cavity: {
      contour: [
        [-5.4, -4],
        [5.4, 4],
      ],
    },
  };
  const est = edgeEstimate(scene, plot, 'right', 0.22);
  assert.equal(est.gap, 0.0984);
  assert.equal(est.maxTrim, 0.0184);
  assert.equal(est.wallGap, 0.12);
  assert.equal(est.obstacle.id, 'plane_3v3');
});
test('Nearest snap, 45 and 90 degree routing, rounded rectangle and crossing warnings', () => {
  assert.deepEqual(
    snap(
      [1, 2],
      [
        [0.9, 2],
        [1.01, 2],
      ],
      0.3,
      0.5
    ),
    [1.01, 2]
  );
  assert.deepEqual(snap([1.12, 1.51], [], 0.1, 0.5), [1, 1.5]);
  assert.deepEqual(bend([0, 0], [4, 2], 45), [
    [2, 2],
    [4, 2],
  ]);
  assert.deepEqual(bend([0, 0], [4, 2], 90), [
    [4, 0],
    [4, 2],
  ]);
  assert.deepEqual(bounds(rectangle([2, 3], [0, -1], 5)), [0, -1, 2, 3]);
  const test = {
    tracks: [
      {
        points: [
          [-1, 0],
          [1, 0],
        ],
        layerId: 1,
        netName: 'VCC',
      },
    ],
    regions: [],
    pads: [],
    vias: [],
  };
  assert.deepEqual(
    routeWarnings(
      [
        [0, -2],
        [0, 2],
      ],
      test,
      1,
      'GND',
      0.2
    ),
    ['VCC']
  );
  assert.deepEqual(
    routeWarnings(
      [
        [0, -2],
        [0, 2],
      ],
      test,
      2,
      'GND',
      0.2
    ),
    []
  );
  assert.deepEqual(
    routeWarnings(
      [
        [0, -2],
        [0, 2],
      ],
      test,
      1,
      'VCC',
      0.2
    ),
    []
  );
  assert.deepEqual(
    routeWarnings(
      [
        [0, -2],
        [0, 2],
      ],
      test,
      2,
      'VCC',
      0.2,
      [{ rings: [rectangle([-0.1, -0.1], [0.1, 0.1])] }]
    ),
    ['禁布区']
  );
});
test('Moving a footprint moves its pads in preview only, redo branches are discarded', () => {
  const draft = history(),
    s = { components: [{ id: 'a', xy: [0, 0] }], pads: [{ componentId: 'a', xy: [2, 1] }], silkscreen: [] };
  draft.add({ type: 'move', id: 'a', target: [3, 1] });
  assert.deepEqual(transformScene(s, draft.commands).pads[0].xy, [5, 2]);
  draft.undo();
  assert.equal(transformScene(s, draft.commands), s);
  draft.redo();
  assert.equal(draft.commands.length, 1);
  draft.undo();
  draft.add({ type: 'track' });
  assert.equal(draft.canRedo, false);
  assert.deepEqual(s.pads[0].xy, [2, 1]);
});
test('AI draft tools refuse missing IDs, wrong nets and out of bounds data; no gated writes', async () => {
  const registry = createFitToolRegistry(base);
  const propose = (args) => registry.execute('propose_pcb_sketch', { ...track, ...args });
  assert.ok(!registry.listSchemas().some((t) => t.function.name.startsWith('gated_')));
  for (const cmd of [
    { endPadId: 'pad_v0' },
    { layer: 16 },
    { endPadId: 'pad_g0' },
    { points: [[0, 3]] },
    { points: [[NaN, 0]] },
    { startPadId: 'missing' },
  ]) {
    assert.equal((await propose(cmd)).status, 'rejected');
  }
  const answer = await propose({});
  assert.equal(answer.status, 'draft');
  assert.equal(answer.sketch.net, 'GND');
  assert.equal(answer.sketch.points.length, 3);
  assert.equal((await propose({})).status, 'rejected');
});
test('Agent includes verified selections in model input, preserves draft separately from approval', async () => {
  const llmClient = createMockLlmClient([
    ({ messages }) => {
      assert.match(messages[0].content, /pad_g1/);
      return { toolCalls: [{ name: 'propose_pcb_sketch', arguments: track }] };
    },
    { content: '已建议一条走线草图。' },
  ]);
  const run = await runFitAgent({ ...base, selectedIds: ['pad_g0', 'pad_g1'], llmClient });
  assert.equal(run.sketch.net, 'GND');
  assert.equal(run.repairResult, null);
  assert.equal(run.sourceUnchanged, true);
  assert.equal(run.finalStatus, 'unknown');
  assert.equal(run.assistantMessage, '已建议一条走线草图。');
});
test('Stale source hash fails before inference', async () => {
  await assert.rejects(
    runFitAgent({ ...base, expectedSha256: hash('old'), llmClient: createMockLlmClient([]) }),
    { status: 409 }
  );
});
