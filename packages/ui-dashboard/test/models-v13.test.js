import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, truncate, symlink } from 'node:fs/promises';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import path from 'node:path';
import JSZip from 'jszip';
import { component3d, parseModelTransform } from '../../core-geometry/src/component-3d-lib.js';
import { alignTwoMounts } from '../public/mesh-fit.js';
import { stepMesh } from '../src/step.js';
import { lookupModel, objMesh } from '../src/model-library.js';
import { native3d } from '../src/native-3d.js';
import { createDashboardServer } from '../src/server.js';
import { trackLegs } from '../public/studio-geometry.js';
import { runProjectPcbDrc, countDrcViolations, compareDrcSnapshots } from '../../eda-bridge/src/drc.js';

const cube = await readFile(
  new URL('../test/testfiles/cube-units/cube-mm.step', import.meta.resolve('occt-import-js')),
);
const obj = 'v 0 0 0\nv 0 1 0\nv 1 1 0\nv 1 0 0\nf -4 -3 -2 -1\n';
const scratch = async () => {
  const root = path.resolve('tmp');
  await mkdir(root, { recursive: true });
  return mkdtemp(path.join(root, 'models-test-'));
};
test('3D transform, title, nominal and invalid dimensions are distinguished', () => {
  const a = component3d({
    '3D Model Title': 'ESOP-8_L4.9-W3.9-H1.6-LS6.0-P1.27',
    '3D Model Transform': '100,200,0,90,7,-8,-1,2,3',
    FootprintName: '{"name":"SO8"}',
  });
  assert.deepEqual(a.sizeMm, [2.54, 5.08, 1.6]);
  assert.deepEqual(a.sizeSource, ['transform', 'transform', 'title']);
  assert.deepEqual(a.rotationDeg, [7, -8, 90]);
  assert.deepEqual(a.offsetMm, [-0.0254, 0.0508, 0.0762]);
  assert.equal(a.footprint, 'SO8');
  assert.equal(parseModelTransform('1,2,3,,0,0,0,0,0'), null);
  assert.equal(parseModelTransform('-1,2,3,4,5,6,7,8,9'), null);
  for (const [title, kind] of [
    ['QFN-32', 'QFN'],
    ['R0603', 'R'],
    ['C0805', 'C'],
    ['CAP-SMD_BD6.3', 'CAP-ELEC'],
    ['TYPE-C-31-M-17', 'TYPE-C'],
  ])
    assert.equal(component3d({ '3D Model Title': title }).packageKind, kind);
});
test('two-hole shell to PCB rotation and midpoint residual', () => {
  for (const angle of [0, 90, -37.263, 159.54]) {
    const rad = (angle * Math.PI) / 180;
    const place = ([x, y]) => [
      x * Math.cos(rad) - y * Math.sin(rad) + 7,
      x * Math.sin(rad) + y * Math.cos(rad) - 3,
    ];
    const a = [4, 3],
      b = [22, -9];
    const x = alignTwoMounts(place(a), place(b), a, b);
    assert.ok(
      Math.abs(x.rotationDeg - angle) < 1e-9 &&
        Math.hypot(x.translationMm[0] - 7, x.translationMm[1] + 3) < 0.001 &&
        x.residualMm < 0.001,
    );
  }
  assert.equal(alignTwoMounts([0, 0], [3, 0], [0, 0], [4, 0]).residualMm, 1);
  assert.throws(() => alignTwoMounts([0, 0], [0, 0], [0, 0], [1, 0]));
});
test('two STEP slots admit FIFO requests and release on failure', async () => {
  const entered = [],
    release = [];
  async function* input(i) {
    entered.push(i);
    await new Promise((r) => (release[i] = r));
    yield i === 1 ? Buffer.from('invalid') : cube;
  }
  const pending = Promise.allSettled([0, 1, 2].map((i) => stepMesh(input(i))));
  assert.deepEqual(entered, [0, 1]);
  release[1]();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(entered, [0, 1, 2]);
  release[0]();
  release[2]();
  const [a, b, c] = await pending;
  assert.equal(b.status, 'rejected');
  assert.equal(a.value.length, 12 * 36);
  assert.deepEqual(c.value, a.value);
});
test('library priority, local HTTP mesh, strict path and byte caps', async (t) => {
  const dir = await scratch();
  const manifest = (models) =>
    writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ version: 1, models }));
  await writeFile(path.join(dir, 'one.obj'), obj);
  await writeFile(path.join(dir, 'C123.stp'), cube);
  const entries = [
    { modelUuid: 'abc', file: 'one.obj' },
    { modelTitle: 'SOIC', file: 'one.obj' },
    { footprint: 'SO8', file: 'one.obj' },
  ];
  await manifest(entries);
  const q = { modelUuid: 'ABC', lcscPart: 'C123', modelTitle: 'SOIC', footprint: 'SO8' };
  for (const k of Object.keys(q)) {
    const item = await lookupModel(q, dir);
    assert.equal(item.matchedBy, k);
    assert.equal(item.mesh.length, k === 'lcscPart' ? 432 : 72);
    delete q[k];
  }
  const prev = process.env.JLC_3D_LIBRARY_DIR;
  process.env.JLC_3D_LIBRARY_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.JLC_3D_LIBRARY_DIR;
    else process.env.JLC_3D_LIBRARY_DIR = prev;
  });
  const server = createDashboardServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/api/studio/';
  const response = await fetch(base + '3d-library?modelUuid=abc');
  assert.equal(response.status, 200);
  assert.equal((await response.arrayBuffer()).byteLength, 72);
  assert.equal((await fetch(base + '3d-library?modelUuid=missing')).status, 404);
  assert.equal((await fetch(base + 'native-3d', { method: 'POST', body: '{}' })).status, 422);
  await assert.rejects(lookupModel({ modelTitle: '../one.obj' }, dir));
  assert.throws(() => objMesh(Buffer.from(obj + 'f 1 2 99')));
  for (const file of ['../one.obj', 'C:\\one.obj', 'one.obj:stream.obj', '/one.obj', 'one.exe']) {
    await manifest([{ modelUuid: 'abc', file }]);
    await assert.rejects(lookupModel({ modelUuid: 'abc' }, dir));
  }
  const outside = await scratch();
  await writeFile(path.join(outside, 'file.obj'), obj);
  await symlink(outside, path.join(dir, 'redirect'), 'junction');
  await manifest([{ file: 'redirect/file.obj', modelUuid: 'abc' }]);
  await assert.rejects(lookupModel({ modelUuid: 'abc' }, dir));
  await manifest(entries);
  await truncate(path.join(dir, 'one.obj'), 24 * 1024 ** 2 + 1);
  await assert.rejects(lookupModel({ modelUuid: 'abc' }, dir), /过大/);
});
test('mock native bridge rejects user sessions, hashes, serializes and caches ZIP by PCB digest', async () => {
  const newProjectDir = path.resolve('benchmarks/electrical');
  const expectedSha256 = createHash('sha256')
    .update(await readFile(path.join(newProjectDir, 'pcb/PCB1.epcb2')))
    .digest('hex');
  const source = { newProjectDir, expectedSha256 };
  let closed = 0,
    calls = 0,
    origin = 'user';
  const client = {
    async openProject(file, opts) {
      assert.equal(opts.headless, true);
      assert.equal(opts.fallbackToVisible, false);
      assert.ok(file.startsWith(path.resolve('tmp') + path.sep));
      return { origin, sessionId: 1, headless: true, pcbs: [{ uuid: 'ac11000000000002' }] };
    },
    async invoke(id, code) {
      calls++;
      assert.match(code, /get3DFile\('Board_3D', 'obj'/);
      const data = await new JSZip().file('x.obj', obj).generateAsync({ type: 'nodebuffer' });
      return { size: data.length, data: data.toString('base64') };
    },
    async closeSession() {
      closed++;
    },
  };
  await assert.rejects(native3d(source, await scratch(), client), /后台/);
  assert.deepEqual([closed, calls], [0, 0]);
  origin = 'cli';
  await assert.rejects(
    native3d({ ...source, expectedSha256: '0'.repeat(64) }, await scratch(), client),
    /版本/,
  );
  const dirs = await Promise.all([scratch(), scratch()]);
  const [a, b] = await Promise.all(dirs.map((d) => native3d(source, d, client)));
  assert.equal(a.cached, false);
  assert.equal(b.cached, true);
  assert.equal(a.mesh.length, 72);
  assert.deepEqual([closed, calls], [1, 1]);
});
test('Pro errN renumbering preserves identity, duplicate counts, object and position checks', () => {
  const snap = (index, id = 'p', x = 1, n = 1) =>
    countDrcViolations(
      Array(n).fill({
        globalIndex: index,
        objs: [id],
        pos: { x },
        errorType: 'Connection Error',
        explanation: { errData: { globalIndex: index } },
      }),
    );
  const base = snap('err1');
  assert.equal(base.items[0].globalIndex, 'err1');
  assert.ok(compareDrcSnapshots(base, snap('err2')).passed);
  for (const changed of [snap('err2', 'q'), snap('err2', 'p', 2), snap('err2', 'p', 1, 2)])
    assert.equal(compareDrcSnapshots(base, changed).passed, false);
});

test('DRC refuses a user window without invoking or closing it', async () => {
  let touches = 0;
  const client = {
    openProject: async () => ({ origin: 'user', sessionId: 9 }),
    invoke: () => touches++,
    closeSession: () => touches++,
  };
  await assert.rejects(runProjectPcbDrc(client, 'fixture.eprj3'), /拒绝/);
  assert.equal(touches, 0);
});
test('flat and assembly preview agree on layer and via positions', () => {
  const points = [
    [0, 0],
    [2, 0],
    [6, 0],
    [8, 0],
  ];
  const legs = trackLegs({ layer: 2, viaIndices: [1, 2], points });
  assert.deepEqual(
    legs.map((l) => l.layerId),
    [2, 1, 2],
  );
  assert.deepEqual(
    legs.map((l) => l.via),
    [points[1], points[2], null],
  );
  assert.deepEqual(
    trackLegs({ points, viaIndex: 1, layer: 1 }).map((l) => l.layerId),
    [1, 2],
  );
});
