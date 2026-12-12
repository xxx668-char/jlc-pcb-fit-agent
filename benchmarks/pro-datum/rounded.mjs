import { readFile, writeFile } from 'node:fs/promises';
import { readPatchDocument, replaceRecordArrayField } from '../../packages/core-geometry/src/epcb2.js';
import { createProjectCopy } from '../../packages/eda-bridge/src/transaction.js';

function roundedPath() {
  const left = -196.8504, right = 216.5354, top = 78.7402, bottom = -78.7402, radius = 24;
  const centers = [[right - radius, bottom + radius], [right - radius, top - radius],
    [left + radius, top - radius], [left + radius, bottom + radius]];
  const points = [];
  for (const [i, [cx, cy]] of centers.entries()) {
    for (let step = 0; step <= 12; step++) {
      const angle = (i - 1 + step / 12) * Math.PI / 2;
      points.push(Number((cx + radius * Math.cos(angle)).toFixed(6)), Number((cy + radius * Math.sin(angle)).toFixed(6)));
    }
  }
  points.push(points[0], points[1]);
  points.splice(2, 0, 'L');
  return points;
}

export function roundedRevBText(source) {
  const { board, lines } = readPatchDocument(source);
  const outline = board.entries.find(({ type, id, data }) => type === 'POLY' && id === 'e1' && data.layerId === 11);
  if (!outline) throw new Error('RevB 未找到板框 e1');
  replaceRecordArrayField(lines, outline, 'path', JSON.stringify(roundedPath()));
  // Keep the track clear of both the centre drill and the trimmed edge.
  const track = { partitionId: null, groupId: '', layerId: 1, locked: false, zIndex: 4,
    netName: 'VCC_SAFE', width: 8, path: [-96, 42, 'L', 96, 42], polyType: 'NORMAL' };
  const newline = lines[1];
  return lines.join('').trimEnd() + newline + '{"type":"POLY","id":"e3","ticket":6}||' + JSON.stringify(track) + '|' + newline;
}

export async function createRoundedRevB(sourceDir, targetDir) {
  const copy = await createProjectCopy(sourceDir, targetDir);
  await writeFile(copy.pcbPath, roundedRevBText(await readFile(copy.pcbPath, 'utf8')));
  return copy.copyDir;
}
