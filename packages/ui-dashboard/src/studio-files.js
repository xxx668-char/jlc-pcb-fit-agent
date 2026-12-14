import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadBoardFromPath, loadStlFromPath, padNets, readBoard, readMesh, round } from '../../core-geometry/src/index.js';
import { resolvedPath } from '../../fit-agent/src/evidence.js';

const extensions = new Set(['.epcb2', '.epro2', '.zip', '.pcbdoc', '.stl', '.step', '.stp', '.json']);
const invalid = (message, status = 400) => Object.assign(new Error(message), { status });
const round3 = value => round(value, 3);

export async function saveUploadedFile({ filename, bytes, uploadRoot, repoRoot, workRoot, maxBytes = 48 * 1024 * 1024 } = {}) {
  if (typeof filename !== 'string' || !filename.trim() || /[\\/:<>"|?*\x00-\x1f\x7f-\x9f]|\.\./.test(filename)) {
    throw invalid('请提供不含路径的有效文件名');
  }
  const safeName = path.basename(filename.trim());
  const ext = path.extname(safeName).toLowerCase();
  if (!extensions.has(ext) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *\./i.test(safeName)) {
    throw invalid('不支持该文件名或文件类型');
  }
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw invalid('上传内容必须为非空二进制文件');
  if (bytes.length > maxBytes) throw invalid('上传文件超过大小限制', 413);

  const tmp = workRoot ? path.resolve(workRoot) : path.join(await resolvedPath(repoRoot), 'tmp');
  const root = await resolvedPath(uploadRoot);
  const relative = path.relative(tmp, root);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw invalid('上传目录必须位于工作目录内');
  }
  await mkdir(root, { recursive: true });
  if (path.relative(root, await resolvedPath(root))) throw invalid('上传目录不能包含路径链接');
  const dir = path.join(root, randomUUID().slice(0, 12));
  await mkdir(dir);
  const savedPath = path.join(dir, safeName);
  await writeFile(savedPath, bytes, { flag: 'wx' });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { path: savedPath, name: safeName, ext, bytes: bytes.length, sha256 };
}

// Keep the wizard and the subsequent fit check on the same project and PCB member.
export async function loadAssemblyBoards({ oldPath, newPath, newPcbMember, resolveAltium }) {
  if (typeof newPath !== 'string' || !newPath.trim()) throw invalid('请提供新版 PCB 路径');
  if (newPcbMember && typeof newPcbMember !== 'string') throw invalid('PCB 成员名必须是字符串');
  async function boardPath(input) {
    if (typeof input !== 'string') throw invalid('PCB 路径必须是字符串');
    const file = input.trim();
    if (!resolveAltium || !/\.pcbdoc$/i.test(file)) return file;
    return (await resolveAltium(file))?.convertedDir ?? file;
  }
  const resolvedNewPath = await boardPath(newPath);
  const resolvedOldPath = oldPath ? await boardPath(oldPath) : undefined;
  const candidate = await loadBoardFromPath(resolvedNewPath, { pcbMember: newPcbMember || undefined });
  const baseline = await loadBoardFromPath(resolvedOldPath || resolvedNewPath, {
    pcbMember: !resolvedOldPath ? (newPcbMember || undefined) : undefined,
  });
  return { baseline, candidate, resolvedNewPath };
}

function boardSize({ outline }) {
  const [x0, y0, x1, y1] = outline.bounds;
  return [round3(x1 - x0), round3(y1 - y0)];
}

function holeRules(holes) {
  const groups = [];
  // Compare against the smallest diameter so a chain of near matches cannot grow a bucket.
  for (const diameter of holes.map(hole => hole.diameter).sort((a, b) => a - b)) {
    const group = groups.at(-1);
    if (!group || diameter - group[0] > 0.15 + 1e-9) groups.push([diameter]);
    else group.push(diameter);
  }
  return groups.map((group, index) => ({
    name: '安装孔组 ' + (index + 1),
    reference: 'baseline',
    count: group.length,
    pcb_diameter_mm: round3(group.reduce((sum, diameter) => sum + diameter, 0) / group.length),
    diameter_tolerance_mm: 0.1,
    position_tolerance_mm: 0.15,
  }));
}

async function shellSlice(stlPath) {
  if (stlPath != null && typeof stlPath !== 'string') throw invalid('STL 路径必须是字符串');
  if (!stlPath || !stlPath.trim()) return { stlZRangeMm: null, sliceZMm: [0] };
  const stlFile = await loadStlFromPath(stlPath.trim());
  const triangles = readMesh(new Uint8Array(await stlFile.arrayBuffer()));
  let minZ = Infinity, maxZ = -Infinity;
  triangles(vertices => {
    for (const [, , z] of vertices) {
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
  });
  if (!Number.isFinite(minZ) || !Number.isFinite(maxZ)) throw invalid('STL 高度无效');
  const z = minZ + 0.05 <= 0 && maxZ - 0.05 >= 0 ? 0 : round3((minZ + maxZ) / 2);
  return { stlZRangeMm: [round3(minZ), round3(maxZ)], sliceZMm: [z] };
}

export async function suggestAssemblyRules({ oldPath, newPath, newPcbMember, stlPath, resolveAltium } = {}) {
  const boards = await loadAssemblyBoards({ oldPath, newPath, newPcbMember, resolveAltium });
  const tolerance = 0.02;
  const baseline = readBoard(boards.baseline, tolerance);
  const candidate = readBoard(boards.candidate, tolerance);
  const referenceHoles = baseline.holes.length ? baseline.holes : candidate.holes;
  const holes = holeRules(referenceHoles);
  const lockedPinCount = baseline.kind === 'professional' && candidate.kind === 'professional'
    ? padNets(baseline.entries).size : 0;
  const { stlZRangeMm, sliceZMm } = await shellSlice(stlPath);
  const rules = {
    outline_join_tolerance_mm: tolerance,
    placement: { pcb_origin: 'baseline_center', case_origin_mm: [0, 0], rotation_deg: 0, flip_y: false },
    cavity: { slice_z_mm: sliceZMm, probe_mm: [0, 0], min_clearance_mm: 0.1 },
    holes,
    lock_professional_pad_nets: lockedPinCount > 0,
  };
  return {
    rules,
    summary: {
      baselineSizeMm: boardSize(baseline), candidateSizeMm: boardSize(candidate),
      holeGroupCount: holes.length, totalHoles: referenceHoles.length, lockedPinCount, stlZRangeMm, sliceZMm,
    },
  };
}
