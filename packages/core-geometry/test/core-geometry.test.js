import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import { roundedRevBText } from '../../../benchmarks/pro-datum/rounded.mjs';
import { loadBoardFromPath, loadStlFromPath, patchMoveNpthHole, patchTrimAxisAlignedOutline, patchTrimOutline, scanPcbObstacles } from '../src/index.js';
import { analyze } from '../src/acceptance.js';
import { digest, loadFile, loadFolder, readBoard } from '../src/inputs.js';
import { extractPcbScene } from '../src/pcb-scene.js';
import { checkJlcDfm } from '../src/jlc-dfm.js';
import { offlineHtml } from '../src/report.js';

const example = fileURLToPath(new URL('../../../benchmarks/exi-ccw/', import.meta.url));
const datum = fileURLToPath(new URL('../../../benchmarks/pro-datum/', import.meta.url));
const card = process.env.PCB_CARD_DEMO || 'D:/ptu建模/work/pcb-revision-regression-demo';
const asJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const asFile = async (file) => new File([await readFile(file)], path.basename(file));

async function firstBoard(file) {
  return (await loadFile(await asFile(file))).boards[0];
}

async function projectBoard(directory, pcb) {
  const name = (await readdir(directory)).find((file) => file.endsWith('.eprj3'));
  const entries = await Promise.all([name, `pcb/${pcb}`].map(async (relativePath) => ({
    relativePath: `${path.basename(directory)}/${relativePath}`, file: await asFile(path.join(directory, relativePath)),
  })));
  return (await loadFolder(entries)).boards[0];
}

test('公开 EXI-CCW 的固定版本和外壳可重复计算', async (t) => {
  const source = await asJson(path.join(example, 'sources.json'));
  for (const file of source.files) assert.equal(await digest(await readFile(path.join(example, file.file))), file.sha256);
  const oldBoard = await firstBoard(path.join(example, 'board-v4.json'));
  const newBoard = await firstBoard(path.join(example, 'board-v5-rounded.json'));
  async function run(rulesFile) {
    const rules = await asJson(path.join(example, rulesFile));
    return (await analyze(oldBoard, newBoard, await asFile(path.join(example, rules.case_stl)), rules)).result;
  }
  for (const [rulesFile, expected, clearance] of [['normal-case.json', 'pass', 0.33157], ['old-case.json', 'fail', 0.03157], ['hole-lock.json', 'fail', 0.33157]]) {
    await t.test(rulesFile, async () => {
      const result = await run(rulesFile);
      assert.equal(result.status, expected, JSON.stringify(result));
      assert.deepEqual(result.cavity_checks.map((row) => row.candidate.clearance_mm), Array(3).fill(clearance));
      assert.equal(result.candidate.outline_arc_count, 4);
      assert.equal(result.candidate.round_hole_count, 1);
      if (rulesFile === 'hole-lock.json') assert.equal(result.hole_checks[0].measurements[0].offset_mm, 0.493078);
      assert.match(offlineHtml(result), /<title>PCB 改版装配验收报告<\/title>/);
    });
  }
  await t.test('严格板框连接容差保留无法判定', async () => {
    const rules = await asJson(path.join(example, 'normal-case.json'));
    const { result } = await analyze(oldBoard, newBoard, await asFile(path.join(example, rules.case_stl)), { ...rules, outline_join_tolerance_mm: 0.02 });
    assert.equal(result.status, 'unknown');
    assert.match(result.error, /板框/);
  });
});

test('卡套灯板原生工程及两个对照故障', async (t) => {
  const rulesPath = path.join(card, 'portable-examples', 'card.json');
  try {
    await access(rulesPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('找不到本地卡套灯板工程，可用 PCB_CARD_DEMO 指定');
    return;
  }
  const folder = (revision) => projectBoard(path.join(card, revision), 'PCB2.epcb2');
  const old = await folder('RevB');
  const stl = await asFile(path.join(card, 'B-Electronics-spacer.stl'));
  const rules = await asJson(rulesPath);
  for (const [revision, expected] of [['RevC', 'pass'], ['RevC-test-hole-0p8mm', 'fail'], ['RevC-test-net', 'fail']]) {
    await t.test(revision, async () => {
      const { result } = await analyze(old, await folder(revision), stl, rules);
      assert.equal(result.status, expected, JSON.stringify(result));
      assert.equal(result.hole_checks[0].candidate_count, 4);
      assert.deepEqual(result.stl_section_z_mm, [3.7]);
      assert.equal(result.pad_net_check.checked, 16);
      if (revision.includes('hole')) assert.equal(result.hole_checks[0].measurements[0].offset_mm, 0.800001);
      if (revision.includes('net')) assert.deepEqual(result.pad_net_check.changes, [{ pin: 'BT1.2', before: 'GND', after: 'CELL_MID' }]);
    });
  }
  await t.test('只锁定指定焊盘，区分旧板找不到和新板丢失', async () => {
    const changed = await folder('RevC-test-net');
    const run = async (candidate, pins) => (await analyze(old, candidate, stl, { ...rules, pad_net_pins: pins })).result;
    const exact = await run(changed, ['BT1.2']);
    assert.deepEqual(exact.pad_net_check, { scope: 'selected', status: 'fail', checked: 1,
      missing_baseline_pins: [], changes: [{ pin: 'BT1.2', before: 'GND', after: 'CELL_MID' }] });
    assert.equal((await run(changed, ['BT1.1'])).status, 'pass');
    const missing = await run(changed, ['XY404.7']);
    assert.equal(missing.status, 'unknown');
    assert.deepEqual(missing.pad_net_check.missing_baseline_pins, ['XY404.7']);
    const withoutNets = { ...changed, entries: changed.entries.filter(({ type }) => type !== 'PAD_NET') };
    const removed = await run(withoutNets, ['BT1.2']);
    assert.equal(removed.status, 'fail');
    assert.deepEqual(removed.pad_net_check.changes, [{ pin: 'BT1.2', before: 'GND', after: null }]);
  });
});

test('专业版公开样例复现固定装配基准和截面高度', async (t) => {
  const folder = (revision) => projectBoard(path.join(datum, revision), 'PCB1.epcb2');
  const [baseline, candidate, shifted] = await Promise.all(['RevA', 'RevB', 'RevB-origin-shifted'].map(folder));
  const rules = await asJson(path.join(datum, 'fixed.json'));
  const shell = await asFile(path.join(datum, rules.case_stl));

  await t.test('固定旧板装配点检出越界，重居中掩盖越界', async () => {
    const fixed = (await analyze(baseline, candidate, shell, rules)).result;
    assert.equal(fixed.status, 'fail');
    assert.deepEqual(fixed.candidate.raw_datum_xy_mm, [0, 0]);
    assert.equal(fixed.cavity_checks[0].candidate.outside_area_mm2, 0.4);
    const recentered = (await analyze(baseline, candidate, shell, {
      ...rules, placement: { ...rules.placement, pcb_origin: 'outline_center' },
    })).result;
    assert.equal(recentered.status, 'pass');
    assert.equal(recentered.cavity_checks[0].candidate.clearance_mm, 0.15);
  });

  await t.test('导入新旧文件中同一定位孔的两组坐标', async () => {
    const placement = await asJson(path.join(datum, 'datum-points.json'));
    const { result } = await analyze(baseline, shifted, shell, placement);
    assert.equal(result.status, 'fail');
    assert.deepEqual(result.candidate.raw_datum_xy_mm, [12, -7]);
    assert.equal(result.cavity_checks[0].candidate.outside_area_mm2, 0.4);
    assert.equal(result.hole_checks[0].measurements[0].offset_mm, 0);
  });

  await t.test('报告限定所选截面，加查 Z=0.5 后检出壳内薄障碍', async () => {
    const boss = await asFile(path.join(datum, 'housing-with-boss.stl'));
    const earlier = (await analyze(baseline, baseline, boss, rules)).result;
    assert.equal(earlier.status, 'pass');
    const more = (await analyze(baseline, baseline, boss, { ...rules, cavity: { ...rules.cavity, slice_z_mm: [0, 0.5] } })).result;
    assert.equal(more.status, 'fail');
    assert.deepEqual(more.stl_section_z_mm, [0, 0.5]);
    assert.equal(more.cavity_checks[1].candidate.outside_area_mm2, 1);
    assert.match(offlineHtml(more), /所选 STL 截面 Z = <span class="number">0, 0\.5<\/span> mm/);
  });
});


const revAPath = path.join(datum, 'RevA');
const revBPath = path.join(datum, 'RevB');
const pcbPath = (directory) => path.join(directory, 'pcb', 'PCB1.epcb2');
const shellPath = path.join(datum, 'housing.stl');
const fixedPath = path.join(datum, 'fixed.json');
const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const packageDirectory = fileURLToPath(new URL('../', import.meta.url));
const runNode = promisify(execFile);
const toMil = (mm) => mm / 0.0254;
const frame = (type, id, data, ticket = 100) => `${JSON.stringify({ type, id, ticket })}||${JSON.stringify(data)}|`;
const dochead = (docType, uuid) => '{"type":"DOCHEAD","ticket":1}||' + JSON.stringify({ docType, uuid }) + '|';
const appendRows = (source, ...rows) => source.trimEnd() + '\n' + rows.join('\n') + '\n';
const asBoard = async (source) => (await loadFile(new File([source], 'PCB1.epcb2'))).boards[0];
const trace = (id, netName, x, ticket) => frame('POLY', id, {
  layerId: 1, netName, width: toMil(0.2), path: [toMil(x), toMil(-1), 'L', toMil(x), toMil(1)],
}, ticket);

async function tempDirectory(t) {
  const directory = await mkdtemp(path.join(packageDirectory, '.core-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function outlineFixture() {
  const [baselineBoard, epcb2Text, shell, shellBytes, rules] = await Promise.all([
    loadBoardFromPath(revAPath), readFile(pcbPath(revBPath), 'utf8'), loadStlFromPath(shellPath),
    readFile(shellPath), asJson(fixedPath),
  ]);
  rules.cavity.min_clearance_mm = 0.25;
  return { baselineBoard, epcb2Text, shell, shellBytes, rules };
}

test('Node 加载 .eprj3 目录、清单、直接 PCB、标准版 JSON 和 STL', async () => {
  const [folder, manifest, direct, standard, shell] = await Promise.all([
    loadBoardFromPath(revAPath),
    loadBoardFromPath(path.join(revAPath, 'RevA.eprj3'), { pcbMember: 'PCB1.epcb2' }),
    loadBoardFromPath(pcbPath(revAPath)),
    loadBoardFromPath(path.join(example, 'board-v4.json')),
    loadStlFromPath(shellPath),
  ]);
  assert.deepEqual(folder, manifest);
  assert.equal(folder.member, 'pcb/PCB1.epcb2');
  assert.equal(folder.sha256, direct.sha256);
  assert.deepEqual(folder.entries, direct.entries);
  assert.equal(standard.kind, 'standard');
  assert.equal(standard.sha256, await digest(await readFile(path.join(example, 'board-v4.json'))));
  assert.equal(shell.name, 'housing.stl');
  assert.equal(await digest(await shell.arrayBuffer()), await digest(await readFile(shellPath)));
});

test('Node 多板目录、.epro2 和 .zip 支持完整成员名、短名和确定的默认板', async (t) => {
  const project = await tempDirectory(t);
  const archive = new JSZip();
  await mkdir(path.join(project, 'pcb'));
  await writeFile(path.join(project, 'test.eprj3'), '{}');
  for (const [member, source] of [['A.epcb2', revAPath], ['B.epcb2', revBPath]]) {
    const bytes = await readFile(pcbPath(source));
    await writeFile(path.join(project, 'pcb', member), bytes);
    archive.file('pcb/' + member, bytes);
  }
  const baseline = await loadBoardFromPath(revAPath);
  const candidate = await loadBoardFromPath(revBPath);
  const zipBytes = await archive.generateAsync({ type: 'nodebuffer' });
  for (const extension of ['epro2', 'zip']) await writeFile(path.join(project, 'archive.' + extension), zipBytes);
  for (const target of [project, path.join(project, 'test.eprj3'), path.join(project, 'archive.zip'), path.join(project, 'archive.epro2')]) {
    assert.equal((await loadBoardFromPath(target)).id, baseline.id);
    assert.equal((await loadBoardFromPath(target, { pcbMember: 'B.epcb2' })).id, candidate.id);
    assert.equal((await loadBoardFromPath(target, { pcbMember: 'pcb\\B.epcb2' })).member, 'pcb/B.epcb2');
    await assert.rejects(loadBoardFromPath(target, { pcbMember: 'missing.epcb2' }), /未找到 PCB 成员/);
  }
});

test('安装孔移回后恢复验收，只改写 PCB 有效 PAD 坐标和原始小数格式', async () => {
  const original = await readFile(pcbPath(revAPath), 'utf8');
  const baseline = await loadBoardFromPath(revAPath);
  const shell = await loadStlFromPath(shellPath);
  const rules = await asJson(path.join(datum, 'datum-points.json'));
  rules.placement.candidate_datum_mm = [0, 0];
  const shifted = original.replace('"centerX":0,"centerY":0', `"centerX" : ${toMil(0.5)}, "centerY":0`)
    .replace('"padAngle":0', '"padAngle":0e0, "comment":"centerX || reserved", "aux":{"centerY":17.0000}');
  const [pad] = original.trimEnd().split(/\r?\n/).slice(-1);
  const padPayload = JSON.parse(pad.split('||')[1].slice(0, -1));
  const source = '\ufeff' + appendRows(shifted, frame('PAD', 'e2', padPayload, 4),
    dochead('FOOTPRINT', 'fp'), frame('PAD', 'e2', padPayload, 500)).replace(/\r?\n/g, '\r\n');
  const before = (await analyze(baseline, await asBoard(source), shell, rules)).result;
  assert.equal(before.status, 'fail');
  assert.equal(before.hole_checks[0].measurements[0].offset_mm, 0.5);
  const moved = patchMoveNpthHole({ epcb2Text: source, holeId: 'e2', targetXyMm: [0, 0] });
  assert.equal(moved.safe, true, JSON.stringify(moved));
  assert.equal(moved.applied, true);
  assert.deepEqual(moved.before_xy_mm, [0.5, 0]);
  assert.deepEqual(moved.after_xy_mm, [0, 0]);
  assert.equal(moved.min_observed_copper_clearance_mm, null);
  assert.equal(moved.min_observed_edge_clearance_mm, 1.5);
  const expected = source.replace(`"centerX" : ${toMil(0.5)}, "centerY":0`, '"centerX" : 0.000000, "centerY":0.000000');
  assert.equal(moved.patchedText, expected);
  assert.equal((await analyze(baseline, await asBoard(moved.patchedText), shell, rules)).result.status, 'pass');
});

test('移孔拒绝 VCC 铜箔、临界板边以及失效或带网络的孔', async () => {
  const epcb2Text = await readFile(pcbPath(revAPath), 'utf8');
  const move = (source, target = [0, 0], options = {}) =>
    patchMoveNpthHole({ epcb2Text: source, holeId: 'e2', targetXyMm: target, ...options });
  const blocked = move(appendRows(epcb2Text, trace('vcc-trace', 'VCC', 0.75)));
  assert.equal(blocked.safe, false);
  assert.equal(blocked.applied, false);
  assert.deepEqual(blocked.conflicts, [{
    id: 'vcc-trace', type: 'POLY', layerId: 1, netName: 'VCC', center_mm: [0.75, 0], distance_mm: 0.15,
  }]);
  const via = frame('VIA', 'vcc-via', { centerX: 0, centerY: 0, viaDiameter: 12, netName: 'VCC' });
  assert.equal(move(appendRows(epcb2Text, via), [0, 0], { minCopperClearanceMm: 0 }).conflicts[0].id, 'vcc-via');
  const edge = move(epcb2Text, [0, 1.21]);
  assert.equal(edge.safe, false);
  assert.equal(edge.conflicts[0].distance_mm, 0.29);
  assert.equal(move(epcb2Text, [0, 2.75], { minEdgeClearanceMm: 0 }).safe, false);
  assert.equal(move(epcb2Text, [0, 0], { minCopperClearanceMm: -1 }).safe, false);
  assert.equal(move(appendRows(epcb2Text, frame('PAD', 'e2', null))).safe, false);
  assert.equal(move(epcb2Text.replace('"plated":false', '"plated":true')).safe, false);
  assert.equal(move(epcb2Text.replace('"netName":"","num"', '"netName":"VCC","num"')).safe, false);
});

test('记录最高 ticket、删除记录、铜层图元、区域和关联封装均参与预检', async () => {
  const source = await readFile(pcbPath(revAPath), 'utf8');
  const board = appendRows(source, trace('deleted', 'OLD', 0, 15), frame('POLY', 'deleted', null, 16), trace('deleted', 'OLD', 0, 14),
    frame('LINE', 'inner', { layerId: 46, netName: 'INNER', startX: 10, startY: 20, endX: 20, endY: 20, width: 2 }),
    frame('ARC', 'arc', { layerId: 15, netName: 'ARC', startX: 20, startY: 20, endX: 30, endY: 20, angle: 90, width: 2 }),
    frame('CARC', 'carc', { layerId: 2, netName: 'CARC', startX: 20, startY: 20, endX: 30, endY: 20, angle: -90, width: 2 }),
    frame('POLY', 'mixed', { layerId: 1, netName: 'MIXED', path: [20, 20, 'L', 30, 20, 'CARC', 90, 40, 20, 'L', 50, 20], width: 2 }),
    frame('FILL', 'zone', { layerId: 1, netName: 'GROUND', path: [['R', 70, 10, 20, 20], ['CIRCLE', 110, 10, 10]] }),
    frame('POUR', 'pour', { layerId: 2, netName: 'POWER', path: [30, 30, 'L', 40, 30, 40, 50, 30, 50] }),
    frame('REGION', 'region', { layerId: 12, path: ['R', 80, 30, 20, 20] }),
    frame('COMPONENT', 'Q1', { layerId: 1, x: 40, y: 0 }),
    frame('ATTR', 'ref1', { layerId: 3, parentId: 'Q1', key: 'Footprint', value: 'fp' }),
    dochead('FOOTPRINT', 'fp'),
    frame('PAD', 'local', { centerX: 20, centerY: 0, defaultPad: { width: 20, height: 20 } }));
  const scan = scanPcbObstacles(board, { excludePadId: 'e2' });
  const byId = new Map(scan.obstacles.map((item) => [item.id, item]));
  assert.deepEqual(scan.unknownCopperPrimitives, []);
  assert.deepEqual(scan.holes.map(({ id, diameter }) => [id, Math.round(diameter)]), [['e2', 1]]);
  assert.ok(scan.outline.shape.getArea() > 39.99);
  assert.deepEqual([...byId.keys()], ['inner', 'arc', 'carc', 'mixed', 'zone', 'pour', 'region', 'Q1']);
  for (const obstacle of byId.values()) assert.ok(obstacle.geometry.getArea() > 0);
  assert.deepEqual(byId.get('Q1').center_mm, [1.016, 0]);
  assert.ok(byId.get('Q1').geometry.getEnvelopeInternal().getMinX() < 0.26);
  const blocked = patchMoveNpthHole({ epcb2Text: board, holeId: 'e2', targetXyMm: [0, 0] });
  assert.equal(blocked.conflicts.find(({ id }) => id === 'Q1')?.distance_mm, 0);
});

test('Altium BOARD 单环尺寸与显示、制造和障碍扫描一致，多环只可显示', async () => {
  const rect = ['R', 0, 0, 1000, 500];
  const source = path => appendRows(dochead('PCB', 'ad'), frame('BOARD', 'border', { path }));
  const load = async text => (await loadFile(new File([text], 'ad.epcb2'))).boards[0];
  const text = source([rect]);
  const bounds = [0, 0, 25.4, 12.7];
  assert.deepEqual(readBoard(await load(text), 0.02).outline.bounds, bounds);
  assert.deepEqual(scanPcbObstacles(text).outline.bounds, bounds);
  for (const manufacturing of [false, true]) {
    for (const data of [text, source(rect)]) {
      assert.deepEqual(extractPcbScene(data, { manufacturing }).outlines, [{
        id: 'border', layerId: 11, points: [[0, 0], [25.4, 0], [25.4, 12.7], [0, 12.7], [0, 0]],
      }]);
    }
  }
  const checks = checkJlcDfm(text).checks;
  assert.equal(checks.find(c => c.id === 'OUTLINE').status, 'pass');
  assert.deepEqual(['SIZE_X', 'SIZE_Y'].map(id => checks.find(c => c.id === id).valueMm), bounds.slice(2));

  const multi = source([rect, ['R', 100, 100, 50, 50]]);
  const board = await load(multi);
  assert.throws(() => readBoard(board, 0.02), /板框/);
  assert.equal(scanPcbObstacles(multi).outline, null);
  assert.equal(checkJlcDfm(multi).checks.find(c => c.id === 'OUTLINE').status, 'fail');
  assert.deepEqual(extractPcbScene(multi).outlines.map(o => o.id), ['border', 'border:1']);
});

test('Altium POURED 仅匹配可解析的铜层 POUR，拒绝孤立、非法或自带层的缓存', () => {
  const id = '["POURED","ie0"]';
  const pour = { layerId: 1, path: [['R', 50, 50, 100, 100]] };
  const scan = (key, data, parent = pour) => scanPcbObstacles(appendRows(dochead('PCB', 'ad'),
    frame('POURED', key, data), frame('POUR', 'ie0', parent)));
  const fill = { pourFill: [] };
  const valid = scan(id, fill);
  assert.deepEqual(valid.unknownCopperPrimitives, []);
  assert.deepEqual(valid.obstacles.map(o => o.id), ['ie0']);
  for (const [key, data, parent] of [
    ['["POURED","missing"]', fill], ['bad', fill], ['["OTHER","ie0"]', fill],
    ['["POURED","ie0",1]', fill], [id, {}], [id, { pourFill: 'bad' }],
    [id, { ...fill, layerId: 1 }], [id, { ...fill, layerId: 3 }],
    [id, fill, { ...pour, layerId: 3 }], [id, fill, null],
  ]) {
    assert.deepEqual(scan(key, data, parent).unknownCopperPrimitives.map(o => o.id), [key]);
  }
  assert.deepEqual(scan(id, fill, { ...pour, path: [] }).unknownCopperPrimitives.map(o => o.id), [id, 'ie0']);
});

test('未知铜区和铜图元让两种修补拒绝写出，并给出具体图元', async () => {
  const fixture = await outlineFixture();
  const source = appendRows(fixture.epcb2Text,
    frame('REGION', 'bad-region', { layerId: 15, netName: 'BAD', path: [0, 0, 'C', 20, 20] }),
    frame('UNSUPPORTED', 'unknown-shape', { layerId: 46, netName: 'OTHER' }));
  const scan = scanPcbObstacles(source);
  assert.deepEqual(scan.unknownCopperPrimitives.map(({ id }) => id), ['bad-region', 'unknown-shape']);
  for (const result of [
    patchMoveNpthHole({ epcb2Text: source, holeId: 'e2', targetXyMm: [0, 0] }),
    patchTrimAxisAlignedOutline({ ...fixture, epcb2Text: source }),
  ]) {
    assert.equal(result.safe, false);
    assert.equal(result.applied, false);
    assert.equal(result.patchedText, undefined);
    assert.deepEqual(result.conflicts, scan.unknownCopperPrimitives);
  }
});

test('RevB 内缩后板框验收由 fail 变为 pass，保留至少 0.25 mm 余量', async () => {
  const fixture = await outlineFixture();
  const { baselineBoard, epcb2Text, shell, rules } = fixture;
  const before = (await analyze(baselineBoard, await asBoard(epcb2Text), shell, rules)).result;
  assert.equal(before.status, 'fail');
  assert.equal(before.cavity_checks[0].candidate.outside_area_mm2, 0.4);
  const patch = patchTrimAxisAlignedOutline(fixture);
  assert.equal(patch.safe, true, JSON.stringify(patch));
  assert.equal(patch.applied, true);
  assert.deepEqual(patch.before_bounds_mm, [-5, -2, 5.5, 2]);
  assert.deepEqual(patch.after_bounds_mm, [-5, -2, 5.13, 2]);
  assert.deepEqual(Object.keys(patch.trimmed_sides), ['maxX']);
  const originalLines = epcb2Text.split(/\r?\n/);
  const modifiedLines = patch.patchedText.split(/\r?\n/);
  assert.deepEqual(modifiedLines.flatMap((line, i) => line === originalLines[i] ? [] : [i]), [3]);
  assert.equal(modifiedLines[3].split('||')[0], originalLines[3].split('||')[0]);
  const after = (await analyze(baselineBoard, await asBoard(patch.patchedText), shell, rules)).result;
  assert.equal(after.status, 'pass');
  assert.ok(after.cavity_checks[0].candidate.clearance_mm >= 0.25);
  assert.equal(patchTrimAxisAlignedOutline({ ...fixture, epcb2Text: patch.patchedText }).applied, false);
});

test('RevB 内缩拦截 SIG_EDGE、越过候选边缘的器件与未达净距的钻孔', async () => {
  const fixture = await outlineFixture();
  const epcb2Text = appendRows(fixture.epcb2Text,
    trace('edge-trace', 'SIG_EDGE', 5.35),
    frame('COMPONENT', 'U_EDGE', { x: toMil(5.6), y: 0, layerId: 2 }),
    frame('PAD', 'edge-hole', { layerId: 12, centerX: toMil(4.7), centerY: 0, plated: false,
      hole: { holeType: 'ROUND', width: toMil(0.5), height: toMil(0.5) } }));
  const blocked = patchTrimAxisAlignedOutline({ ...fixture, epcb2Text });
  assert.equal(blocked.safe, false);
  assert.equal(blocked.applied, false);
  assert.equal(blocked.patchedText, undefined);
  assert.deepEqual(blocked.conflicts.map(({ id, netName }) => [id, netName]),
    [['edge-trace', 'SIG_EDGE'], ['U_EDGE', null], ['edge-hole', null]]);
  assert.equal(blocked.conflicts[0].distance_mm, 0.12);
  assert.ok(blocked.conflicts[2].distance_mm < 0.3);
});

test('Altium BOARD 内缩保留单环嵌套、拒绝多环及铜距不足', async () => {
  const fixture = await outlineFixture();
  const [x, y, X, Y] = [-5, -2, 5.5, 2].map(toMil);
  const ring = [x, Y, 'L', x, y, X, y, X, Y, x, Y];
  const source = path => appendRows(fixture.epcb2Text.split(/\r?\n/).filter(line => !line.includes('"id":"e1"')).join('\n'),
    frame('BOARD', 'border', { path }));
  const epcb2Text = source([ring]);
  const result = patchTrimOutline({ ...fixture, epcb2Text });
  assert.equal(result.applied, true, result.reason);
  assert.deepEqual(result.after_bounds_mm, [-5, -2, 5.13, 2]);
  assert.match(result.patchedText, /"path":\[\[/);
  assert.equal(patchTrimOutline({ ...fixture, epcb2Text: source([ring, ring]) }).safe, false);
  const pour = frame('POUR', 'plane', { layerId: 2, netName: 'GND', width: 0.2, path: [[x+20, y+20, 'L',
    X-20, y+20, X-20, Y-20, x+20, Y-20, x+20, y+20]] });
  const blocked = patchTrimOutline({ ...fixture, epcb2Text: appendRows(epcb2Text, pour) });
  assert.equal(blocked.safe, false);
  assert.equal(blocked.conflicts[0].id, 'plane');
});

test('支持四点 POLY、R 矩形和四条 LINE，拒绝非矩形及任意角度旋转', async (t) => {
  const fixture = await outlineFixture();
  const [x0, y0, x1, y1] = [-5, -2, 5.5, 2].map(toMil);
  const edges = [[[x1, y0], [x1, y1]], [[x0, y1], [x1, y1]], [[x0, y0], [x0, y1]], [[x1, y0], [x0, y0]]];
  const outlines = {
    '四点 POLY': [frame('POLY', 'poly', { layerId: 11, path: [x1, y0, 'L', x1, y1, x0, y1, x0, y0] })],
    'R 矩形': [frame('POLY', 'rect', { layerId: 11, path: ['R', x1, y0, y1 - y0, x1 - x0, 90, 0] })],
    '四条 LINE': edges.map(([[startX, startY], [endX, endY]], i) =>
      frame('LINE', 'edge-' + i, { layerId: 11, startX, startY, endX, endY })),
  };
  const noOutline = fixture.epcb2Text.split(/\r?\n/).filter((line) => !line.includes('"id":"e1"')).join('\n');
  for (const [label, rows] of Object.entries(outlines)) {
    await t.test(label, async () => {
      const epcb2Text = appendRows(noOutline, ...rows);
      const output = patchTrimAxisAlignedOutline({ ...fixture, epcb2Text });
      assert.equal(output.applied, true, JSON.stringify(output));
      assert.deepEqual(output.after_bounds_mm, [-5, -2, 5.13, 2]);
      assert.equal((await analyze(fixture.baselineBoard, await asBoard(output.patchedText), fixture.shell, fixture.rules)).result.status, 'pass');
    });
  }
  const rotated = patchTrimAxisAlignedOutline({
    ...fixture, rules: { ...fixture.rules, placement: { ...fixture.rules.placement, rotation_deg: 45 } },
  });
  assert.match(rotated.reason, /90°/);
  const circle = appendRows(noOutline, frame('POLY', 'circle', { layerId: 11, path: ['CIRCLE', 0, 0, 150] }));
  const unsupported = patchTrimAxisAlignedOutline({ ...fixture, epcb2Text: circle });
  assert.deepEqual(unsupported, {
    safe: false, applied: false,
    reason: '当前仅对轴对齐矩形板框外扩边开放自动内缩，异形/圆弧板框请走人工 ECO',
    conflicts: [],
  });
});

test('板框预检核对全部切片，内部薄障碍超出白名单时拒绝修补', async () => {
  const fixture = await outlineFixture();
  const rules = { ...fixture.rules, cavity: { ...fixture.rules.cavity, slice_z_mm: [0, 0.5] } };
  const shellBytes = await readFile(path.join(datum, 'housing-with-boss.stl'));
  const epcb2Text = appendRows(fixture.epcb2Text, frame('COMPONENT', 'behind-boss', { x: toMil(4.2), y: toMil(0.9) }));
  assert.equal(patchTrimAxisAlignedOutline({ ...fixture, rules, shellBytes, epcb2Text }).applied, false);
});

test('JSON CLI analyze 复现 0.40 mm² 越界，导出离线报告并支持严格退出', async (t) => {
  const directory = await tempDirectory(t);
  const json = path.join(directory, 'result.json'), html = path.join(directory, 'result.html');
  const args = [cliPath, 'analyze', '--old', revAPath, '--new', revBPath, '--stl', shellPath, '--rules', fixedPath,
    '--old-pcb', 'pcb/PCB1.epcb2', '--new-pcb', 'PCB1.epcb2'];
  const run = await runNode(process.execPath, [...args, '--out-json', json, '--out-html', html]);
  assert.equal(run.stderr, '');
  const output = JSON.parse(run.stdout);
  assert.equal(output.ok, true);
  assert.equal(output.command, 'analyze');
  assert.equal(output.result.status, 'fail');
  assert.equal(output.result.cavity_checks[0].candidate.outside_area_mm2, 0.4);
  assert.deepEqual(await asJson(json), output);
  assert.match(await readFile(html, 'utf8'), /<title>PCB 改版装配验收报告<\/title>/);
  await assert.rejects(runNode(process.execPath, [...args, '--strict-exit']), (error) => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stdout).result.status, 'fail');
    assert.equal(error.stderr, '');
    return true;
  });
});

test('JSON CLI 修补子命令仅写出已应用结果，失败仍输出 JSON', async (t) => {
  const directory = await tempDirectory(t);
  const holeOut = path.join(directory, 'hole.epcb2'), outlineOut = path.join(directory, 'outline.epcb2');
  const holeArgs = [cliPath, 'patch-hole', '--pcb', pcbPath(revAPath), '--hole-id', 'e2', '--target-x'];
  const hole = await runNode(process.execPath, [...holeArgs, '-0.1', '--target-y', '0', '--out', holeOut]);
  assert.equal(hole.stderr, '');
  const moved = JSON.parse(hole.stdout);
  assert.equal(moved.applied, true);
  assert.equal(moved.patchedText, await readFile(holeOut, 'utf8'));
  const outline = await runNode(process.execPath, [cliPath, 'patch-outline', '--old', revAPath, '--new-pcb-file',
    pcbPath(revBPath), '--stl', shellPath, '--rules', fixedPath, '--out', outlineOut]);
  assert.equal(outline.stderr, '');
  const trimmed = JSON.parse(outline.stdout);
  assert.equal(trimmed.applied, true);
  assert.equal(trimmed.patchedText, await readFile(outlineOut, 'utf8'));
  const unsafe = await runNode(process.execPath, [...holeArgs, '10', '--target-y', '0', '--out', holeOut]);
  assert.equal(JSON.parse(unsafe.stdout).applied, false);
  assert.equal(await readFile(holeOut, 'utf8'), moved.patchedText);
  await assert.rejects(runNode(process.execPath, [...holeArgs, 'NaN', '--target-y', '0']),
    (error) => JSON.parse(error.stdout).ok === false && !error.stderr);
});


test('末行省略分隔符的原生记录可安全移孔并保持原始帧', async () => {
  const fixture = (await readFile(pcbPath(revAPath), 'utf8')).trimEnd().slice(0, -1);
  const moved = patchMoveNpthHole({ epcb2Text: fixture, holeId: 'e2', targetXyMm: [0.1, 0] });
  assert.equal(moved.applied, true, JSON.stringify(moved));
  assert.equal(moved.patchedText.at(-1), '}');
  assert.equal(moved.patchedText.split(/\r?\n/).length, fixture.split(/\r?\n/).length);
});

test('移孔同时保护矩形焊盘角部和无内嵌封装的器件中心', async () => {
  const board = await readFile(pcbPath(revAPath), 'utf8');
  const source = appendRows(board,
    frame('PAD', 'rect-pad', { layerId: 1, netName: 'CORNERS', plated: true, centerX: toMil(1), centerY: toMil(1),
      defaultPad: { padType: 'RECT', width: toMil(1), height: toMil(1) } }),
    frame('COMPONENT', 'fallback', { layerId: 2, x: toMil(-0.9), y: 0 }));
  const output = patchMoveNpthHole({ epcb2Text: source, holeId: 'e2', targetXyMm: [0, 0] });
  assert.equal(output.safe, false);
  assert.deepEqual(output.conflicts.map(({ id, distance_mm }) => [id, distance_mm]),
    [['rect-pad', 0.207107], ['fallback', 0]]);
});

test('内缩逆变换处理旋转、翻转和偏移，并按最终板框重算随板基准', async (t) => {
  const fixture = await outlineFixture();
  const shell = Buffer.from(fixture.shellBytes);
  const triangleCount = shell.readUInt32LE(80);
  for (let index = 0; index < triangleCount; index++) {
    for (let vertex = 0; vertex < 3; vertex++) {
      const at = 96 + 50 * index + 12 * vertex;
      const x = shell.readFloatLE(at), y = shell.readFloatLE(at + 4);
      shell.writeFloatLE(y + 12, at);
      shell.writeFloatLE(x - 7, at + 4);
    }
  }
  for (const [name, placement, bytes, expected] of [
    ['90°、翻转和平移', { pcb_origin: 'raw_origin', rotation_deg: 90, flip_y: true, case_origin_mm: [12, -7] },
      shell, [-5, -2, 5.13, 2]],
    ['板框中心', { pcb_origin: 'outline_center', rotation_deg: 0, flip_y: false, case_origin_mm: [0, 0] },
      fixture.shellBytes, [-4.88, -2, 5.38, 2]],
    ['左上角板框基准', { pcb_origin: 'min_x_max_y', rotation_deg: 0, flip_y: false, case_origin_mm: [-5, 2] },
      fixture.shellBytes, [-5, -2, 5.13, 2]],
  ]) {
    await t.test(name, async () => {
      const rules = { ...fixture.rules, placement, cavity: {
        ...fixture.rules.cavity, probe_mm: name === '90°、翻转和平移' ? [12, -7] : [0, 0],
      } };
      const stl = new File([bytes], 'test.stl');
      const output = patchTrimAxisAlignedOutline({ ...fixture, rules, shellBytes: bytes });
      assert.equal(output.applied, true, JSON.stringify(output));
      assert.deepEqual(output.after_bounds_mm, expected);
      const { result } = await analyze(fixture.baselineBoard, await asBoard(output.patchedText), stl, rules);
      assert.equal(result.status, 'pass', JSON.stringify(result));
      assert.equal(result.cavity_checks[0].candidate.clearance_mm, 0.27);
    });
  }
});


function shellWalls(z, contours) {
  function vertex([x, y], height) {
    return `vertex ${x} ${y} ${height}`;
  }
  let text = '';
  for (const contour of contours) {
    for (let index = 0; index < contour.length; index++) {
      const a = contour[index], b = contour[(index + 1) % contour.length];
      const bottom = z - 0.2, top = z + 0.2;
      for (const vertices of [
        [vertex(a, bottom), vertex(b, bottom), vertex(b, top)],
        [vertex(a, bottom), vertex(b, top), vertex(a, top)],
      ]) text += 'facet normal 0 0 0\nouter loop\n' + vertices.join('\n') + '\nendloop\nendfacet\n';
    }
  }
  return text;
}

test('多层内腔的凹边决定最小内缩量，即使旧板余量不足以覆盖附加裕量', async () => {
  const fixture = await outlineFixture();
  const outer = [[-6, -3], [6, -3], [6, 3], [-6, 3]];
  const first = [[-5.4, -2.4], [5.4, -2.4], [5.4, 2.4], [-5.4, 2.4]];
  const second = [[-5.4, -2.4], [5.4, -2.4], [5.4, -0.5], [5.26, -0.5], [5.26, 0.5],
    [5.4, 0.5], [5.4, 2.4], [-5.4, 2.4]];
  const bytes = Buffer.from('solid shell\n' + shellWalls(0, [outer, first]) + shellWalls(0.5, [outer, second]) + 'endsolid shell\n');
  const shell = new File([bytes], 'notch.stl');
  const rules = { ...fixture.rules, cavity: { ...fixture.rules.cavity, slice_z_mm: [0, 0.5] } };
  const repaired = patchTrimAxisAlignedOutline({ ...fixture, shellBytes: bytes, rules });
  assert.equal(repaired.applied, true, JSON.stringify(repaired));
  assert.deepEqual(repaired.after_bounds_mm, [-5, -2, 4.99, 2]);
  const { result } = await analyze(fixture.baselineBoard, await asBoard(repaired.patchedText), shell, rules);
  assert.equal(result.status, 'pass', JSON.stringify(result));
  assert.equal(result.cavity_checks[1].candidate.clearance_mm, 0.27);
});

test('圆角折线、ARC/CARC 与 R 圆角矩形均从 fail 修至 pass，只替换活动记录的顶层 path', async () => {
  const fixture = await outlineFixture();
  const { baselineBoard, shell, rules } = fixture;
  assert.equal(patchTrimOutline, patchTrimAxisAlignedOutline);
  const rounded = roundedRevBText(fixture.epcb2Text);
  const arc = [-176, -78, 'L', 192, -78, 'ARC', 90, 216, -54, 'L', 216, 54, 'CARC', 90, 192, 78,
    'L', -176, 78, 'ARC', 90, -200, 54, 'L', -200, -54, 'CARC', 90, -176, -78];
  for (const [type, outline, arcs] of [
    ['POLY', null, 0], ['POLY', arc, 4], ['POLY', ['R', -200, -78, 416, 156, 0, 24], 4],
    ['BOARD', ['R', 216, -78, 156, 416, 90, 24], 4],
  ]) {
    const original = outline ? rounded.replace(/"path":\[[^\]]+\]/, '"path":' + JSON.stringify(outline)) : rounded;
    const epcb2Text = original.replace('{"type":"POLY","id":"e1"', '{"type":"' + type + '","id":"e1"')
      .replace('"layerId":11,', type === 'BOARD' ? '' : '"layerId":11,')
      .replace('"path":', '"extra":{"path":[[1,2],"]"]}, "path" :  ')
      .replace(/\r?\n/g, '\r\n') + frame(type, 'e1', { path: ['history'] }, 2);
    const before = (await analyze(baselineBoard, await asBoard(epcb2Text), shell, rules)).result;
    assert.equal(before.status, 'fail', JSON.stringify(before));
    assert.equal(before.candidate.outline_arc_count, arcs);
    const patch = patchTrimOutline({ ...fixture, epcb2Text });
    assert.equal(patch.safe && patch.applied, true, JSON.stringify(patch));
    assert.equal(patch.outline_kind, 'polygon');
    assert.ok(patch.trimmed_sides.maxX > 0);
    const mask = (source) => source.replace(/"path" :  \[[^\]]+\]/, 'PATH');
    assert.equal(mask(patch.patchedText), mask(epcb2Text));
    const board = await asBoard(patch.patchedText);
    const path = board.entries.find(({ id }) => id === 'e1').data.path;
    assert.deepEqual(path.filter((item) => typeof item === 'string'), ['L']);
    assert.deepEqual(path.slice(-2), path.slice(0, 2));
    assert.ok(path.length > 11);
    const after = (await analyze(baselineBoard, board, shell, rules)).result;
    assert.equal(after.status, 'pass');
    assert.ok(after.cavity_checks[0].candidate.clearance_mm >= 0.27);
    assert.equal(patchTrimOutline({ ...fixture, epcb2Text: patch.patchedText }).applied, false);
  }
});

test('圆角内缩拦截 SIG_EDGE，含板框包围盒内、圆角外的过孔', async () => {
  const fixture = await outlineFixture();
  const epcb2Text = appendRows(roundedRevBText(fixture.epcb2Text), trace('edge-trace', 'SIG_EDGE', 5.35),
    frame('VIA', 'corner', { layerId: 12, centerX: toMil(-4.99), centerY: toMil(1.99), viaDiameter: 2 }));
  const blocked = patchTrimOutline({ ...fixture, epcb2Text });
  assert.equal(blocked.safe, false);
  assert.equal(blocked.applied, false);
  assert.equal(blocked.patchedText, undefined);
  assert.deepEqual(blocked.conflicts[0], {
    id: 'edge-trace', type: 'POLY', layerId: 1, netName: 'SIG_EDGE', center_mm: [5.35, 0], distance_mm: 0.120281,
  });
  assert.equal(blocked.conflicts[1].id, 'corner');
  const outside = patchTrimOutline({ ...fixture, epcb2Text, minCopperClearanceMm: 0 });
  assert.deepEqual(outside.conflicts.map(({ id }) => id), ['edge-trace', 'corner']);
});

test('圆角板拒绝漂移基准、重复顶层 path、开口及无效交集，绝不返回修补文本', async () => {
  const fixture = await outlineFixture();
  const epcb2Text = roundedRevBText(fixture.epcb2Text);
  function refuse(options, pattern) {
    const result = patchTrimOutline({ ...fixture, epcb2Text, ...options });
    assert.equal(result.safe, false);
    assert.equal(result.applied, false);
    assert.equal(result.patchedText, undefined);
    assert.match(result.reason, pattern);
  }
  for (const pcb_origin of ['outline_center', 'min_x_max_y']) {
    refuse({ rules: { ...fixture.rules, placement: { ...fixture.rules.placement, pcb_origin } } }, /固定基准/);
  }
  refuse({ epcb2Text: epcb2Text.replace('"path":', '"path":[],"path":') }, /重复/);
  refuse({ epcb2Text: epcb2Text.replace('"path":[', '"path":[0,0,"L",') }, /开口/);
  refuse({ extraMarginMm: 20 }, /退化/);
  const outer = [[-6, -3], [6, -3], [6, 3], [-6, 3]];
  const cavity = [[-5.4, -2.5], [5.4, -2.5], [5.4, 2.5], [-5.4, 2.5]];
  for (const h of [0.4, 2.1]) {
    const island = [[2, -h], [3, -h], [3, h], [2, h]];
    const shellBytes = Buffer.from('solid shell\n' + shellWalls(0, [outer, cavity])
      + shellWalls(0.5, [outer, cavity, island]) + 'endsolid shell\n');
    const rules = { ...fixture.rules, cavity: { ...fixture.rules.cavity, slice_z_mm: [0, 0.5] } };
    refuse({ rules, shellBytes }, /Z=0.5.*分裂.*孔洞/);
  }
});

test('凹多边形按偏移基准反变换并逐片裁剪，保留凹口', async () => {
  const fixture = await outlineFixture();
  const path = [[-5, -2], [5.5, -2], [5.5, 2], [-1, 2], [-1, 1], [-2, 1], [-2, 2], [-5, 2], [-5, -2]]
    .flatMap(([x, y]) => [toMil(x + 12), toMil(7 - y)]);
  path.splice(2, 0, 'L');
  const epcb2Text = fixture.epcb2Text.replace(/"path":\[[^\]]+\]/, '"path":' + JSON.stringify(path))
    .replace('"centerX":0,"centerY":0', '"centerX":' + toMil(12) + ',"centerY":' + toMil(7));
  const rules = { ...fixture.rules, placement: { ...fixture.rules.placement, pcb_origin: 'datum_points',
    baseline_datum_mm: [0, 0], candidate_datum_mm: [12, 7], flip_y: true },
    cavity: { ...fixture.rules.cavity, slice_z_mm: [0, 0.5] } };
  const result = patchTrimOutline({ ...fixture, rules, epcb2Text });
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.equal(result.outline_kind, 'polygon');
  const after = await analyze(fixture.baselineBoard, await asBoard(result.patchedText), fixture.shell, rules);
  assert.equal(after.result.status, 'pass');
  assert.ok(after.result.cavity_checks.every((check) => check.candidate.clearance_mm >= 0.27));
  assert.ok(after.plot.candidate.some(([x, y]) => Math.abs(x + 1) < 1e-6 && Math.abs(y - 1) < 1e-6));
});

test('raw_origin 旋转后第二片岛屿切出凹口，即使包围盒不变也要保护旋转焊盘角部', async () => {
  const fixture = await outlineFixture();
  const epcb2Text = roundedRevBText(fixture.epcb2Text);
  const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => [10 - y, 4 + x]);
  const walls = [rect(-7, -3, 7, 3), rect(-6.1, -2.5, 6.1, 2.5)];
  const island = rect(5.3, -0.4, 5.8, 0.4);
  const shellBytes = Buffer.from('solid shell\n' + shellWalls(0, walls)
    + shellWalls(0.5, [...walls, island]) + 'endsolid shell\n');
  const rules = { ...fixture.rules, placement: { pcb_origin: 'raw_origin', rotation_deg: 90, case_origin_mm: [10, 4] },
    cavity: { ...fixture.rules.cavity, probe_mm: [10, 4], slice_z_mm: [0, 0.5] } };
  const options = { ...fixture, epcb2Text, rules, shellBytes };
  const patch = patchTrimOutline(options);
  assert.equal(patch.applied, true, JSON.stringify(patch));
  assert.deepEqual(patch.before_bounds_mm, patch.after_bounds_mm);
  const after = await analyze(fixture.baselineBoard, await asBoard(patch.patchedText), new File([shellBytes], 'island.stl'), rules);
  assert.equal(after.result.status, 'pass');
  assert.ok(after.result.cavity_checks[1].candidate.clearance_mm >= 0.27);

  const pad = frame('PAD', 'corner-pad', { layerId: 2, netName: 'GND', centerX: toMil(4.4), centerY: 0,
    padAngle: 45, defaultPad: { padType: 'RECT', width: toMil(0.6), height: toMil(0.6) } });
  const blocked = patchTrimOutline({ ...options, epcb2Text: appendRows(epcb2Text, pad) });
  assert.equal(blocked.safe, false);
  assert.equal(blocked.conflicts[0].id, 'corner-pad');
  assert.ok(Math.abs(blocked.conflicts[0].distance_mm - 0.20545) < 0.0001);
});

test('四层板只拦截 INNER_2 的 3V3 铜区，退让后可内缩', async () => {
  const root = path.resolve(datum, '../four-layer-dense');
  const baselineBoard = await loadBoardFromPath(path.join(root, 'RevA'));
  const rules = await asJson(path.join(root, 'fixed.json'));
  const shell = await loadStlFromPath(path.join(root, rules.case_stl));
  const shellBytes = await shell.arrayBuffer();
  assert.equal((await analyze(baselineBoard, baselineBoard, shell, rules)).result.status, 'pass');
  for (const variant of ['conflict', 'safe']) {
    const epcb2Text = await readFile(pcbPath(path.join(root, 'RevB-inner-' + variant)), 'utf8');
    const scan = scanPcbObstacles(epcb2Text);
    assert.deepEqual(scan.unknownCopperPrimitives, []);
    assert.ok(scan.holes.some(h => !h.plated));
    assert.equal(scan.obstacles.filter(o => o.type === 'VIA').length, 12);
    for (const layer of [1, 15, 16, 2]) {
      assert.ok(scan.obstacles.some(o => o.type === 'POLY' && o.layerId === layer));
    }
    const planes = scan.obstacles.filter(o => o.type === 'FILL');
    assert.deepEqual(planes.map(o => [o.layerId, o.netName]), [[15, 'GND'], [16, '3V3']]);
    const patch = patchTrimOutline({ baselineBoard, epcb2Text, shellBytes, rules });
    if (variant === 'conflict') {
      assert.equal(patch.safe, false);
      assert.equal(patch.applied, false);
      assert.deepEqual(patch.conflicts, [{
        id: 'plane_3v3', type: 'FILL', layerId: 16, netName: '3V3', distance_mm: 0.0984, center_mm: [3.0734, 0],
      }]);
    } else {
      assert.ok(patch.safe && patch.applied);
      const right = scanPcbObstacles(patch.patchedText).outline.shape.getEnvelopeInternal().getMaxX();
      assert.ok(planes.every(p => right - p.geometry.getEnvelopeInternal().getMaxX() >= 0.8));
      assert.equal((await analyze(baselineBoard, await asBoard(patch.patchedText), shell, rules)).result.status, 'pass');
    }
  }
});
