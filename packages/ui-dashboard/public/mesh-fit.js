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

// Rigid transform from shell coordinates to PCB. The midpoint minimizes squared residual.
export function alignTwoMounts(pcbA, pcbB, shellA, shellB) {
  const points = [pcbA, pcbB, shellA, shellB];
  if (!points.every((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)))
    throw Error('孔位坐标无效');
  const segment = (a, b) => b.map((v, i) => v - a[i]);
  const p = segment(pcbA, pcbB),
    s = segment(shellA, shellB);
  if (Math.min(Math.hypot(...p), Math.hypot(...s)) < 1e-8) throw Error('两个孔位不能重合');
  const angle = Math.atan2(s[0] * p[1] - s[1] * p[0], s[0] * p[0] + s[1] * p[1]);
  const [x, y] = shellA.map((v, i) => (v + shellB[i]) / 2);
  const rot = [x * Math.cos(angle) - y * Math.sin(angle), x * Math.sin(angle) + y * Math.cos(angle)];
  return {
    rotationDeg: (angle * 180) / Math.PI,
    translationMm: pcbA.map((v, i) => (v + pcbB[i]) / 2 - rot[i]),
    residualMm: Math.abs(Math.hypot(...p) - Math.hypot(...s)),
  };
}
