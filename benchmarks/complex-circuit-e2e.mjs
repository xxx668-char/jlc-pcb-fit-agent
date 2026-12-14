import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { extractPcbScene } from '../packages/core-geometry/src/pcb-scene.js';
import { readPatchDocument } from '../packages/core-geometry/src/epcb2.js';
import { planCopper } from '../packages/core-geometry/src/route-plans.js';
import { patchElectrical, lengthMm } from '../packages/core-geometry/src/electrical.js';
import { checkJlcDfm } from '../packages/core-geometry/src/jlc-dfm.js';
import { alignTwoMounts } from '../packages/ui-dashboard/public/mesh-fit.js';
import { createEdaCliClient } from '../packages/eda-bridge/src/cli-client.js';
import { executeGatedRepair } from '../packages/eda-bridge/src/transaction.js';
import { native3d } from '../packages/ui-dashboard/src/native-3d.js';
import { verifyElectricalReadback } from '../packages/eda-bridge/src/drc.js';
import { resolvedPath } from '../packages/fit-agent/src/evidence.js';

const project = path.join(import.meta.dirname, 'complex-mcu');
const tmp = path.resolve(import.meta.dirname, '../tmp');
assert.equal(path.relative(tmp, await resolvedPath(tmp)), '');
await mkdir(tmp, { recursive: true });
const workDir = await mkdtemp(path.join(tmp, 'complex-mcu-'));
const member = 'pcb/PCB1.epcb2';
const hash = (b) => createHash('sha256').update(b).digest('hex');
async function inventory(dir) {
  const result = {};
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    result[path.relative(dir, file).replaceAll('\\', '/')] = hash(await readFile(file));
  }
  return result;
}
const original = await inventory(project);
const sourceSha256 = original[member];
const text = await readFile(path.join(project, member), 'utf8');
const scene = extractPcbScene(text, { full: true });
const doc = readPatchDocument(text);
const options = {
  workDir,
  candidateProjectDir: project,
  baselinePath: project,
  stlPath: path.join(project, 'housing.stl'),
  rules: JSON.parse(await readFile(path.join(project, 'rules.json'), 'utf8')),
};
const evidence = async (name, data) =>
  writeFile(path.join(workDir, name + '.json'), JSON.stringify(data, null, 2), { flag: 'wx' });
console.log('Evidence', workDir, 'PCB', sourceSha256);
test.after(async () => assert.deepEqual(await inventory(project), original));

function preview(net, source = text) {
  const pads = extractPcbScene(source, { full: true }).pads.filter((p) => p.netName === net);
  const padIds = pads.map((p) => p.id);
  const sketch = { type: 'track', layer: 1, net, padIds, points: pads.map((p) => p.xy) };
  const result = planCopper(source, { sketch, selectedIds: padIds });
  assert.ok(result.choices.length, result.reason);
  const choice = result.choices[0];
  const patch = patchElectrical(source, choice.sketch);
  assert.ok(patch.applied, patch.reason);
  console.log(
    net,
    choice.label,
    patch.lines.map((l) => l.layer),
  );
  return { patch, action: { ...choice.sketch, sourceSha256 }, label: choice.label };
}
test('1 · alternating walls require a same-layer A* path', () => {
  const { action, label, patch } = preview('MAZE');
  assert.match(label, /A\*/);
  assert.ok(action.points.length > 6);
  assert.ok(!patch.vias.length && patch.lines.every((l) => l.layer === 1));
  for (let i = 1; i < action.points.length; i++) {
    const [x, y] = action.points[i].map((n, j) => Math.abs(n - action.points[i - 1][j]));
    assert.ok(!x || !y || Math.abs(x - y) < 1e-5);
  }
  assert.equal(
    patchElectrical(text, { ...action, points: [action.points[0], action.points.at(-1)] }).applied,
    false,
  );
});
test('2 · bus bridge, plated endpoints and single via compatibility', () => {
  const { action, patch } = preview('BRIDGE');
  assert.deepEqual(
    patch.lines.map((l) => l.layer),
    [1, 2, 1],
  );
  assert.equal(patch.vias.length, 2);
  const [x, y] = patch.vias[1].xy;
  const inner =
    JSON.stringify({ type: 'LINE', id: 'inner-conflict', ticket: 999 }) +
    '||' +
    JSON.stringify({
      layerId: 16,
      netName: '3V3',
      startX: x,
      startY: y - 20,
      endX: x,
      endY: y + 20,
      width: 10,
    }) +
    '|\n';
  assert.match(patchElectrical(text + inner, action).reason, /净距/);
  for (const viaIndices of [[0, 2], [2, 1], [1, 1], [1, 2, 3], [1]])
    assert.equal(patchElectrical(text, { ...action, viaIndices }).applied, false);
  const pth = preview('PTH');
  assert.ok(pth.patch.vias.length === 0);
  const nonplated = text.replace(/("id":"e14".*?"netName":"PTH".*?"plated":)true/, '$1false');
  assert.equal(patchElectrical(nonplated, pth.action).applied, false);
  const locked = text.replace(/("NET".*?PTH.*?\|\|\{)/, '$1"locked":true,');
  assert.equal(patchElectrical(locked, pth.action).applied, false);
  const cross = text.replace(/("id":"e13".*?"layerId":)1(?=.*?"netName":"BRIDGE")/, '$12');
  const one = preview('BRIDGE', cross);
  assert.equal(one.patch.vias.length, 1);
  const { viaIndices, ...legacy } = one.action;
  assert.equal(legacy.viaIndex, viaIndices[0]);
  assert.ok(patchElectrical(cross, legacy).applied);
});
test('3 · real diagonal USB tuning, length and clearance', () => {
  const selectedIds = scene.pads.filter((p) => /^USB_D[PM]$/.test(p.netName)).map((p) => p.id);
  const r = planCopper(text, { mode: 'pair', selectedIds });
  assert.ok(r.choices.length, r.reason);
  const action = r.choices[0].sketch;
  const p = patchElectrical(text, action);
  assert.ok(p.applied, p.reason);
  const curved = action.routes.find((route) => route.tuned);
  assert.ok(curved);
  const [a, b] = curved.points.slice(3, 5);
  assert.ok(curved.points.length === 10 && action.routes.some((r) => r.points.length === 6));
  assert.ok(
    Math.abs(Math.abs(action.routes[0].points[2][1] - action.routes[1].points[2][1]) - 0.45) < 0.00001,
  );
  assert.ok(Math.abs(Math.abs(b[0] - a[0]) - Math.abs(b[1] - a[1])) < 0.00001 && b[1] !== a[1]);
  assert.ok(
    p.deltaLengthMm <= 0.1 && p.lengthsMm.every((n) => Math.abs(n - (8 + 1.05 * (Math.SQRT2 - 1))) < 0.001),
  );
  const collision = structuredClone(action);
  const wave = collision.routes.find((r) => r.tuned).points;
  for (const i of [4, 5]) wave[i][1] = 2 * wave[3][1] - wave[i][1];
  assert.match(patchElectrical(text, collision).reason, /净距/);
  const straight = structuredClone(action);
  for (const r of straight.routes) r.points = [r.points[0], r.points.at(-1)];
  const before = straight.routes.map((r) => lengthMm(r.points));
  assert.equal(patchElectrical(text, straight).applied, false);
  console.log('USB mm', before, p.lengthsMm, p.deltaLengthMm);
});
test('4 · POLY follow keeps all interior vertices, rejects locked or colliding paths', () => {
  const id = scene.components.find((c) => c.designator === 'R1').id;
  const move = { type: 'move', target: [10.5, -9], id, follow: true };
  const result = patchElectrical(text, move);
  assert.ok(result.applied, result.reason);
  const pathOf = (d) =>
    d.board.entries.find((r) => r.type === 'POLY' && r.data.netName === 'FOLLOW').data.path;
  const next = pathOf(readPatchDocument(result.patchedText));
  assert.deepEqual(next.slice(2), pathOf(doc).slice(2));
  assert.ok(Math.hypot(next[0] * 0.0254 - 9.7, next[1] * 0.0254 + 9) < 0.00001);
  assert.equal(result.lines[0].xy.length, 8);
  assert.equal(
    patchElectrical(text.replace(/("id":"ac1300000000014a".*?"locked":)false/, '$1true'), move).applied,
    false,
  );
  const obstacle =
    '{"type":"LINE","id":"obs","ticket":700}||{"netName":"GND","layerId":1,"startX":200,"startY":-420,"endX":200,"endY":-500,"width":8}|\n';
  assert.equal(patchElectrical(text + obstacle, move).applied, false);
  const actual = {
    id,
    xy: result.after_xy_mm.map((v) => v / 0.0254),
    pins: result.pins.map((p) => ({
      primitiveId: p.id,
      net: p.net,
      x: p.xy[0] / 0.0254,
      y: p.xy[1] / 0.0254,
    })),
    lines: result.lines.map((l) => ({ ...l, width: l.widthMm / 0.0254, xy: l.xy.map((n) => +n.toFixed(4)) })),
  };
  assert.ok(verifyElectricalReadback(result, actual).verified);
  actual.lines[0].xy[4] += 0.001;
  assert.throws(() => verifyElectricalReadback(result, actual));
});
test('5 · four-layer DFM profile and complete manufacturing preflight', async () => {
  const r = checkJlcDfm(text);
  assert.equal(r.checks.find((c) => c.id === 'LAYERS').count, 4);
  for (const id of [
    'OUTLINE',
    'PTH_RING',
    'PTH_PROCESS',
    'EDGE',
    'TRACK_WIDTH',
    'TRACK_GAP',
    'PAD_GAP',
    'SMT_SIZE',
    'PITCH',
    'BOM',
  ])
    assert.ok(r.checks.some((c) => c.id === id));
  assert.equal(r.failCount, 0);
  const routed = checkJlcDfm(preview('BRIDGE').patch.patchedText);
  assert.equal(routed.checks.find((c) => c.id === 'VIA_RING').status, 'pass');
  console.log(
    r.summary,
    r.checks.filter((c) => c.status !== 'pass').map((c) => c.id),
  );
  await evidence('dfm', { baseline: r, bridge: routed });
});
test('6 · 3D part metadata, four mounts and arbitrary shell rotation', () => {
  assert.equal(scene.components.length, 12);
  assert.ok(scene.components.every((c) => /^[a-f0-9]{32}$/.test(c.modelUuid) && c.transform && c.modelTitle));
  const u = scene.components.find((c) => c.designator === 'U1');
  assert.equal(scene.pads.filter((p) => p.componentId === u.id).length, 48);
  assert.equal(u.packageKind, 'LQFP');
  assert.equal(u.sizeMm[2], 1.4);
  const holes = scene.pads.filter((p) => p.holeMm && !p.plated).map((p) => p.xy);
  assert.equal(holes.length, 4);
  const toShell = ([x, y]) => [
    x * Math.cos(0.73) - y * Math.sin(0.73) + 3,
    x * Math.sin(0.73) + y * Math.cos(0.73) - 5,
  ];
  const r = alignTwoMounts(holes[0], holes[1], toShell(holes[0]), toShell(holes[1]));
  const a = (r.rotationDeg * Math.PI) / 180;
  const error = Math.max(
    ...holes.map((p) => {
      const [x, y] = toShell(p);
      return Math.hypot(
        x * Math.cos(a) - y * Math.sin(a) + r.translationMm[0] - p[0],
        x * Math.sin(a) + y * Math.cos(a) + r.translationMm[1] - p[1],
      );
    }),
  );
  assert.ok(error < 0.001);
  console.log('U1', u.sizeMm, 'mount error mm', error);
});
test('7 · mock second via displacement triggers byte-exact rollback', async () => {
  const { action } = preview('BRIDGE');
  let copied;
  const client = {
    async formatValidate(file) {
      copied = file;
      return { ok: true, valueOk: true, summary: { error: 0, warning: 0, info: 0 }, problems: [] };
    },
    async openProject(file, flags) {
      assert.ok(flags.headless && !flags.fallbackToVisible);
      return { sessionId: 1, pcbs: [{ uuid: doc.board.uuid }], headless: true };
    },
    async invoke(id, code, { args }) {
      if (code.includes('pcb_Drc.check')) return { passed: true, details: [] };
      const rows = readPatchDocument(await readFile(copied, 'utf8')).board.entries.filter((r) =>
        args.ids.includes(r.id),
      );
      const lines = rows
        .filter((r) => r.type === 'LINE')
        .map(({ id, data: d }) => ({
          id,
          net: d.netName,
          layer: d.layerId,
          width: d.width,
          xy: [d.startX, d.startY, d.endX, d.endY],
        }));
      const vias = rows
        .filter((r) => r.type === 'VIA')
        .map(({ id, data: d }, i) => ({
          id,
          net: d.netName,
          hole: d.holeDiameter,
          diameter: d.viaDiameter,
          xy: [d.centerX + i, d.centerY],
        }));
      assert.equal(vias.length, 2);
      return { lines, vias };
    },
    async closeSession() {},
  };
  const result = await executeGatedRepair({ ...options, client, action });
  assert.ok(result.rolledBack && result.gates.format.passed && result.gates.geometry.passed);
  assert.match(result.gates.drc.error, /过孔/);
  assert.equal(result.restoredSha256, sourceSha256);
  assert.equal(await readFile(result.copyPcbPath, 'utf8'), text);
  await evidence('mock-rollback', result);
});
test('real 555 project · read only, all source hashes invariant', async (t) => {
  const dir = 'D:/Antigravity/PCB_Projects/锂电池555呼吸灯板';
  try {
    await realpath(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return t.skip('未找到 555 工程');
    throw e;
  }
  const before = await inventory(dir);
  try {
    const src = await readFile(path.join(dir, member), 'utf8');
    assert.equal(hash(src), before[member]);
    const { components } = extractPcbScene(src, { full: true });
    const models = components.filter((c) => c.modelUuid && c.modelTitle && c.transform);
    assert.ok(models.length && models.some((c) => c.lcscPart && c.sizeMm.every(Boolean)));
    const dfm = checkJlcDfm(src);
    assert.ok(dfm.checks.length >= 10);
    console.log(
      '555',
      before[member],
      models.length,
      '/',
      components.length,
      'models',
      new Set(models.map((m) => m.modelUuid)).size,
      'UUIDs',
      models.filter((c) => c.sizeMm.every(Boolean)).length,
      'complete XYZ',
      dfm.summary,
      dfm.checks.filter((c) => c.status !== 'pass').map((c) => c.id),
    );
  } finally {
    assert.deepEqual(await inventory(dir), before);
  }
});
test('live Pro · isolated native format, DRC, readback and OBJ', { timeout: 600000 }, async (t) => {
  const client = createEdaCliClient({ tempDir: workDir, isolatedProjectRoot: workDir });
  if (!client.detectExecutable()) return t.skip('未安装嘉立创 CLI');
  const { action } = preview('BRIDGE');
  const result = await executeGatedRepair({ ...options, client, action });
  await evidence('native-gates', result);
  const { format, geometry, drc } = result.gates;
  console.log(
    'native',
    result.status,
    format?.afterSummary,
    geometry?.status,
    'DRC',
    drc?.beforeTotal,
    drc?.afterTotal,
    drc?.addedCount,
    drc?.nativeReadback?.vias?.length,
    drc?.error,
  );
  if (result.rolledBack) assert.equal(hash(await readFile(result.copyPcbPath)), sourceSha256);
  let obj;
  try {
    obj = await native3d(
      { newProjectDir: project, newPcbMember: member, expectedSha256: sourceSha256 },
      workDir,
      client,
    );
    const report = {
      bytes: obj.bytes,
      materials: obj.materials, colorBytes: obj.colors?.length ?? 0,
      triangles: obj.mesh.length / 36,
      pcb: obj.sha256,
      meshSha256: hash(obj.mesh),
    };
    console.log('native OBJ', report);
    await evidence('native-obj', report);
  } catch (e) {
    await evidence('native-obj', { unavailable: e.message });
    console.log('native OBJ unavailable', e.message);
    throw e;
  }
  assert.equal(obj.cached, false);
  assert.ok(obj.bytes > 0 && obj.mesh.length > 0 && obj.mesh.length % 36 === 0);
  assert.ok(
    result.committed && format.passed && geometry.passed && drc.passed && drc.nativeReadback.verified,
  );
  assert.equal(drc.nativeReadback.vias.length, 2);
  assert.equal(drc.addedCount, 0);
});
