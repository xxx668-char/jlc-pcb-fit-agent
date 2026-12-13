import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as T from 'three';
import { stepMesh } from '../src/step.js';
import { meshContact, mountDelta } from '../public/mesh-fit.js';
test('STEP units, actual triangle contacts, alignment and invalid input', async () => {
  const data = await readFile(
    new URL('../test/testfiles/cube-units/cube-mm.step', import.meta.resolve('occt-import-js')),
  );
  const bytes = await stepMesh([data]);
  assert.equal(bytes.length, 12 * 9 * 4);
  const g = new T.BufferGeometry().setAttribute(
    'position',
    new T.BufferAttribute(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4), 3),
  );
  const a = new T.Mesh(g),
    b = new T.Mesh(g.clone());
  assert.ok(meshContact(a, b));
  b.position.set(1e4, 0, 0);
  assert.ok(!meshContact(a, b));
  assert.deepEqual(mountDelta([10, 20], [6, 22]), [4, -2]);
  await assert.rejects(stepMesh([Buffer.from('bad')]), /STEP/);
});
