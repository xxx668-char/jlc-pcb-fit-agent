import { readFileSync } from 'node:fs';
import { readPatchDocument } from '../packages/core-geometry/src/epcb2.js';
export const input = readFileSync(new URL('./electrical/pcb/PCB1.epcb2', import.meta.url), 'utf8');
const pad = (id) => readPatchDocument(input).board.entries.find((r) => r.id === id).data;
const row = (type, id, ticket, data) =>
  JSON.stringify({ type, id, ticket }) + '||' + JSON.stringify(data) + '|\n';
export const track = {
  type: 'track',
  layer: 1,
  net: 'GND',
  widthMm: 0.25,
  padIds: ['e5', 'e6'],
  points: [
    [-3.683, -0.8128],
    [-1.651, 0.0762],
  ],
};
const bottom = input.replace(/("id":"e6".*?"layerId":)1/, '$12');
const pair =
  input.replace('"centerY":3,', '"centerY":-32,') +
  row('NET', JSON.stringify(['NET', 'DN']), 20, {
    netType: null,
    specialColor: null,
    retLine: true,
    differentialName: null,
    isPositiveNet: false,
    equalLengthGroupName: null,
  }) +
  ['e5', 'e6']
    .map((id, i) =>
      row('PAD', 'f' + i, 21 + i, { ...pad(id), num: String(7 + i), centerY: 12, netName: 'DN' }),
    )
    .join('');
const wired =
  input.replace('"padNet":""', '"padNet":"TEST"') +
  row('NET', JSON.stringify(['NET', 'TEST']), 21, {
    netType: null,
    specialColor: null,
    retLine: true,
    differentialName: null,
    isPositiveNet: false,
    equalLengthGroupName: null,
  }) +
  row('PAD', 'e7', 22, { ...pad('e5'), num: '7', centerX: 49, centerY: 0, netName: 'TEST' }) +
  row('LINE', 'a112233445566777', 20, {
    partitionId: null,
    groupId: 0,
    netName: 'TEST',
    layerId: 1,
    locked: false,
    zIndex: 7,
    startX: 89,
    startY: 0,
    endX: 49,
    endY: 0,
    width: 8,
  });
const dangling =
  input.replace('"padNet":""', '"padNet":"GND"') +
  row('LINE', 'a112233445566777', 20, {
    partitionId: null,
    groupId: 0,
    netName: 'GND',
    layerId: 1,
    locked: false,
    zIndex: 7,
    startX: 89,
    startY: 0,
    endX: 54,
    endY: 0,
    width: 8,
  });
export const samples = [
  ['via', bottom, { ...track, viaIndex: 1, points: [track.points[0], [-2.667, -0.3683], track.points[1]] }],
  [
    'fill',
    input,
    {
      type: 'fill',
      net: 'GND',
      layer: 1,
      points: [
        [-4.2, -1.2],
        [-1.2, -1.2],
        [-1.2, 0.5],
        [-4.2, 0.5],
      ],
    },
  ],
  [
    'pair',
    pair,
    {
      type: 'pair',
      layer: 1,
      routes: [
        {
          ...track,
          points: [
            [-3.683, -0.8128],
            [-1.651, -0.8128],
          ],
        },
        {
          ...track,
          padIds: ['f0', 'f1'],
          net: 'DN',
          points: [
            [-3.683, 0.3048],
            [-1.651, 0.3048],
          ],
        },
      ],
    },
  ],
  ['dangling', dangling, { type: 'move', id: 'ac11000000000001', target: [2.95, 0.22], follow: true }],
  ['follow', wired, { type: 'move', id: 'ac11000000000001', target: [2.95, 0.22], follow: true }],
];
