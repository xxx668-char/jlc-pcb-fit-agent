import * as T from 'three';
import { MeshBVH } from 'three-mesh-bvh';

export function meshContact(shell, part) {
  shell.updateWorldMatrix(true, false);
  part.updateWorldMatrix(true, false);
  const relative = shell.matrixWorld.clone().invert().multiply(part.matrixWorld);
  const tree = (shell.geometry.boundsTree ??= new MeshBVH(shell.geometry));
  return tree.intersectsGeometry(part.geometry, relative);
}
export function mountDelta(xy, reference) {
  if (!xy || !reference || ![...xy, ...reference].every(Number.isFinite)) throw Error('请填入两个基准坐标');
  return xy.map((v, i) => +(v - reference[i]).toFixed(5));
}
export async function importStep(input, signal) {
  const file = input.files[0];
  if (!file) return;
  if (file.size > 24 * 1024 ** 2) throw Error('STEP 文件超过 24 MB');
  const res = await fetch('/api/studio/step', { method: 'POST', body: file, signal });
  if (!res.ok) throw Error((await res.json()).error);
  return new Float32Array(await res.arrayBuffer());
}
