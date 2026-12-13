import { staleError, sameSelection } from '../../fit-agent/src/binding.js';
import path from 'node:path';
import { readFile, readdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { readMesh } from '../../core-geometry/src/geometry.js';
import { loadBoardFromPath } from '../../core-geometry/src/node-io.js';

const stale = (message) => Object.assign(new Error(message), { status: 409 });
export async function shellPositions({ stlPath, sha256 }) {
  if (!/\.stl$/i.test(stlPath) || !/^[a-f0-9]{64}$/.test(sha256)) throw stale('请先读取外壳并检查装配基准');
  if ((await stat(stlPath)).size > 128 * 1024 ** 2) throw stale('外壳超过 128 MB，请先简化网格');
  const bytes = await readFile(stlPath);
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw staleError('外壳已变更，请重新读取');
  const visit = readMesh(bytes);
  let size = 0;
  visit(() => {
    size += 9;
  });
  const positions = new Float32Array(size);
  let n = 0;
  visit((face) => {
    for (const point of face)
      for (const value of point) {
        if (!Number.isFinite(Math.fround(value))) throw stale('STL 网格坐标无效');
        positions[n++] = value;
      }
  });
  return Buffer.from(positions.buffer);
}

// Resolve the saved PCB from the editor session, never from a display title.
export async function bindCanvas(client, sessions, expected) {
  const { sessionId, projectUuid, pcbUuid } = expected;
  if (!sessionId && (!projectUuid || !pcbUuid)) throw staleError('请先在嘉立创打开 PCB 图页');
  const matches = [];
  for (const s of sessions) {
    if (sessionId && String(sessionId) !== String(s.sessionId)) continue;
    const file = s.projectPath ?? s.path;
    if (!file || !/\.eprj3$/i.test(file)) continue;
    const context = await client.invoke(
      s.sessionId,
      `
      const document = await eda.dmt_SelectControl.getCurrentDocumentInfo();
      if (document?.documentType !== 3) return null;
      const project = await eda.dmt_Project.getCurrentProjectInfo();
      return { projectUuid: project?.uuid, pcbUuid: document.uuid, parent: document.parentProjectUuid,
        selectedIds: await eda.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId() };
    `
    );
    if (
      !context?.pcbUuid ||
      !context.projectUuid ||
      context.parent !== context.projectUuid ||
      (projectUuid && projectUuid !== context.projectUuid) ||
      (pcbUuid && pcbUuid !== context.pcbUuid)
    )
      continue;
    const dir = path.dirname(file);
    const members = await readdir(path.join(dir, 'pcb'), { recursive: true, withFileTypes: true });
    for (const m of members.filter((m) => m.isFile() && /\.epcb2$/i.test(m.name))) {
      const member = path.relative(dir, path.join(m.parentPath, m.name)).replaceAll('\\', '/');
      const board = await loadBoardFromPath(dir, { pcbMember: member });
      if (board.id === context.pcbUuid)
        matches.push({
          sessionId: s.sessionId,
          ...context,
          newProjectDir: dir,
          newPcbMember: member,
          expectedSha256: board.sha256,
        });
    }
  }
  if (matches.length !== 1) throw staleError('活动图页与本地工程无法唯一匹配，请检查是否已保存并重新绑定');
  const found = matches[0];
  if (expected.expectedSha256 && expected.expectedSha256 !== found.expectedSha256)
    throw staleError('工程已改变，请刷新画板');
  if (expected.selectedIds != null && !sameSelection(expected.selectedIds, found.selectedIds))
    throw staleError('嘉立创选区已变化');
  return found;
}

// Only a fully specified, user-confirmed gesture can use the local edit path.
export function gestureRequest(action) {
  const fields = Object.keys(action).sort().join(',');
  if (!['amountMm,edge', 'holeId,targetXyMm'].includes(fields)) throw stale('每次只能确认一项板框或孔位修改');
  const sides = { left: '左', right: '右', top: '上', bottom: '下' };
  const mm = (v) => Number.isFinite(v) && Math.abs(v) < 1e5 && Number(v.toFixed(6)) === v;
  const literal = (n) => n.toFixed(6).replace(/\.?0+$/, '');
  if (Object.hasOwn(sides, action.edge) && mm(action.amountMm) && action.amountMm > 0) {
    const { edge, amountMm } = action;
    return {
      name: 'gated_trim_edge',
      args: { edge, amountMm },
      task: '将' + sides[edge] + '边内缩 ' + literal(amountMm) + ' mm',
    };
  }
  const { holeId, targetXyMm } = action;
  if (
    typeof holeId === 'string' &&
    /^[\w.-]{1,128}$/.test(holeId) &&
    Array.isArray(targetXyMm) &&
    targetXyMm.length === 2 &&
    targetXyMm.every(mm)
  ) {
    return {
      name: 'gated_move_npth_hole',
      args: { holeId, targetXyMm },
      task: '将安装孔 ' + holeId + ' 移至 (' + targetXyMm.map(literal).join(', ') + ') mm',
    };
  }
  throw stale('只允许单边内缩或指定无网安装孔的目标坐标');
}

export function componentRequest(text, selection) {
  const m=text.normalize('NFKC').trim().match(/^(?:请)?(?:把|将)?\s*(?:器件|元件)?\s*([a-z][\w.-]*)\s*(?:移动到|移动至|移到|移至|摆放到)\s*\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)\s*(?:mm|毫米)[。! ]*$/i);
  if(!m)return null;
  const designator=m[1].toUpperCase();
  if(selection.length && (selection.length!==1 || selection[0].kind!=='components'||selection[0].designator!==designator)) return null;
  return {kind:'component',designator,points:[[+m[2],+m[3]]]};
}

export function explicitEdit(text) {
  const edge = text
    .normalize('NFKC')
    .match(
      /^(?:请|把|将|请把|请将)?\s*([左右上下])(?:侧|边|板边)?(?:向内缩|内缩|收缩)\s*(\d*\.?\d+)\s*(?:mm|毫米)[。! ]*$/i
    );
  if (edge)
    return gestureRequest({
      edge: ['left', 'right', 'top', 'bottom']['左右上下'.indexOf(edge[1])],
      amountMm: +edge[2],
    });
  const hole = text
    .normalize('NFKC')
    .match(
      /^(?:请)?(?:把|将)?(?:安装)?孔\s*([\w.-]+)\s*移(?:动)?(?:至|到)\s*\(?\s*(-?\d*\.?\d+)\s*,\s*(-?\d*\.?\d+)\s*\)?\s*(?:mm|毫米)[。! ]*$/i
    );
  if (hole) return gestureRequest({ holeId: hole[1], targetXyMm: [+hole[2], +hole[3]] });
}
