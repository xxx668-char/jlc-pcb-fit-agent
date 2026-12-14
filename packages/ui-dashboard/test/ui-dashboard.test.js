import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDashboardServer } from '../src/server.js';
import { resolveAltiumProject } from '../src/altium-import.js';
import { saveUploadedFile, suggestAssemblyRules } from '../src/studio-files.js';
import { createProjectCopy } from '../../eda-bridge/src/index.js';
import { createRepairStore } from '../src/repairs.js';
import { verifyArchive } from './verify-archive.js';
import { verdict } from '../public/assistant-ui.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

test('UI distinguishes no new violations from a clean PCB and from skipped DRC', () => {
  const gates = { format: { passed: true, afterSummary: { error: 4 } }, drc: { passed: true, afterTotal: 24 } };
  const data = { finalStatus: 'repaired', repair: { committed: true, gates } };
  const [tone, , note] = verdict(data);
  assert.equal(tone, 'warn');
  assert.match(note, /4 项原有格式错误/);
  assert.match(note, /24 项原有 DRC 问题/);
  gates.drc = { passed: true, skipped: true };
  assert.equal(verdict(data)[1], '待检查 DRC');
  gates.drc = { passed: true, afterTotal: 0 };
  gates.format.afterSummary.error = 0;
  assert.equal(verdict(data)[0], 'pass');
  gates.geometry = {passed:true,scope:'pcb-only'};
  assert.match(verdict(data)[2],/未验收外壳/);
  assert.equal(verdict({...data,afterAnalysis:{result:{status:'fail'}}})[0],'warn');
  assert.equal(verdict({batchProposal:{items:[{safe:false}]}})[1],'暂无可执行项');
});

async function listen(t, server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

const post = (url, body) => fetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

const internalTerms = /Gate\s*[123]|ECO|SHA-256|ReAct|离线策略基线/;
const readOnlyBoard = {
  provider: 'mock', readOnly: true, task: '请查找问题',
  newProjectDir: path.join(repoRoot, 'benchmarks', 'four-layer-dense', 'RevB-inner-conflict'),
};

test('只读看板仅在请求巡检时增加一次综合检查，并逐项解释制造预警', async t => {
  const url = await listen(t, createDashboardServer()) + '/api/run-agent';
  const open = await (await post(url, { ...readOnlyBoard, task: '只读查看 PCB' })).json();
  assert.deepEqual(open.trace.filter(e => e.phase === 'act').map(e => e.tool), ['inspect_pcb_board']);
  assert.equal(open.dfm, null);
  const data = await (await post(url, readOnlyBoard)).json();
  assert.equal(data.ok, true, data.error);
  assert.deepEqual(data.trace.filter(e => e.phase === 'act').map(e => e.tool), ['inspect_pcb_board', 'batch_inspect_pcb']);
  assert.equal(data.dfm.warnCount, 2);
  assert.equal(data.diagnosis.findings.length, 2);
  for (const finding of data.diagnosis.findings) {
    for (const value of [finding.title, finding.primitiveId, finding.netName, finding.valueMm, finding.recommendedMm])
      assert.ok(data.assistantMessage.includes(String(value)), data.assistantMessage);
  }
  for (const cause of data.diagnosis.causes) assert.ok(data.assistantMessage.includes(cause.advice));
  assert.match(data.assistantMessage, /10\.5.*4.*mm.*4 层.*器件.*网络.*3D/);
  assert.doesNotMatch(data.assistantMessage, internalTerms);
  assert.equal(data.repair, null);
});

const pro = path.join(repoRoot, 'benchmarks', 'pro-datum');
const readOnlyFit = { ...readOnlyBoard, task: '查找问题', oldPath: path.join(pro, 'RevA'),
  newProjectDir: path.join(pro, 'RevB'), stlPath: path.join(pro, 'housing.stl'), rulesPath: path.join(pro, 'fixed.json') };

test('POST /api/studio/upload 隔离保存原始 PCB 和 base64 STL，拒绝非法名称及空文件', async t => {
  const base = await listen(t, createDashboardServer());
  const url = base + '/api/studio/upload';
  const root = path.join(repoRoot, 'tmp', 'uploads');
  const raw = (filename, body) => fetch(url, {
    method: 'POST', headers: { 'X-Filename': encodeURIComponent(filename) }, body,
  });
  const board = await readFile(path.join(pro, 'RevA', 'pcb', 'PCB1.epcb2'));
  const shell = await readFile(readOnlyFit.stlPath);
  const uploads = [];
  for (const [filename, bytes] of [['样板.epcb2', board], ['housing.STL', shell], ['样板.epcb2', board]]) {
    const response = bytes === board ? await raw(filename, bytes)
      : await post(url, { filename, base64: bytes.toString('base64') });
    const saved = await response.json();
    assert.equal(response.status, 200, saved.error);
    assert.equal(saved.ok, true);
    const dir = path.dirname(saved.path);
    assert.equal(path.dirname(dir), root);
    assert.match(path.basename(dir), /^[0-9a-f]{8}-[0-9a-f]{3}$/);
    t.after(() => rm(dir, { recursive: true, force: true }));
    uploads.push(saved.path);
    assert.equal(saved.path, path.join(dir, filename));
    assert.equal(saved.name, filename);
    assert.equal(saved.ext, path.extname(filename).toLowerCase());
    assert.equal(saved.bytes, bytes.length);
    assert.equal(saved.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.deepEqual(await readFile(saved.path), bytes);
  }
  assert.equal(new Set(uploads.map(file => path.dirname(file))).size, 3);
  const [oldPath, stlPath, newPath] = uploads;
  const suggested = await post(base + '/api/studio/suggest-rules', { oldPath, stlPath, newPath });
  assert.equal(suggested.status, 200);
  assert.deepEqual((await suggested.json()).summary.stlZRangeMm, [-1, 1]);
  for (const filename of ['', 'bad.exe', '../bad.epcb2', 'sub\\bad.stl', 'a..b.zip', 'a:b.json', 'a\0b.stp', 'a\nb.step']) {
    assert.equal((await raw(filename, board)).status, 400, filename);
  }
  assert.equal((await raw('empty.epcb2', Buffer.alloc(0))).status, 400);
  assert.equal((await post(url, { filename: 'bad.stl', base64: '%%%' })).status, 400);
  const invalidHeader = await fetch(url, { method: 'POST', headers: { 'X-Filename': '%ZZ.stl' }, body: shell });
  assert.equal(invalidHeader.status, 400);
});

test('POST /api/studio/upload 超过 48 MiB 时客户端能读到 413 响应', async t => {
  const server = createDashboardServer();
  t.after(() => server.closeAllConnections());
  const url = await listen(t, server) + '/api/studio/upload';
  const response = await fetch(url, {
    method: 'POST', headers: { 'X-Filename': 'large.stl' }, body: Buffer.alloc(48 * 1024 * 1024 + 1),
  });
  assert.equal(response.status, 413);
  assert.equal((await response.json()).ok, false);
});

test('saveUploadedFile 按字节限流，拒绝错误类型和指向 tmp 以外的目录链接', async t => {
  const root = await mkdtemp(path.join(repoRoot, 'tmp', 'upload-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const uploadRoot = path.join(root, 'tmp', 'uploads');
  const input = { filename: 'test.stp', repoRoot: root, uploadRoot, bytes: new Uint8Array([1, 2]), maxBytes: 2 };
  await assert.rejects(saveUploadedFile({ ...input, maxBytes: 1 }), { status: 413 });
  await assert.rejects(saveUploadedFile({ ...input, filename: 123 }), { status: 400 });
  await assert.rejects(saveUploadedFile({ ...input, bytes: 'ab' }), { status: 400 });
  assert.deepEqual(await readdir(root), []);
  const saved = await saveUploadedFile(input);
  assert.equal(saved.bytes, 2);
  const outside = path.join(root, 'tmp-other');
  const link = path.join(root, 'tmp', 'link');
  await mkdir(outside);
  await symlink(outside, link, 'junction');
  await assert.rejects(saveUploadedFile({ ...input, uploadRoot: link }), { status: 400 });
  assert.deepEqual(await readdir(outside), []);
});

test('POST /api/studio/suggest-rules 生成的规则直接检出 RevB 内腔干涉并放行 RevA', async t => {
  const base = await listen(t, createDashboardServer());
  const url = base + '/api/studio/suggest-rules';
  const input = { oldPath: readOnlyFit.oldPath, newPath: readOnlyFit.newProjectDir, stlPath: readOnlyFit.stlPath };
  for (const newPath of [undefined, '  ', 42]) assert.equal((await post(url, { newPath })).status, 400);
  const response = await post(url, input);
  const { ok, rules, summary, error } = await response.json();
  assert.equal(response.status, 200, error);
  assert.equal(ok, true);
  assert.deepEqual(rules, {
    outline_join_tolerance_mm: 0.02,
    placement: { pcb_origin: 'baseline_center', case_origin_mm: [0, 0], rotation_deg: 0, flip_y: false },
    cavity: { slice_z_mm: [0], probe_mm: [0, 0], min_clearance_mm: 0.1 },
    holes: [{ name: '安装孔组 1', reference: 'baseline', count: 1, pcb_diameter_mm: 1,
      diameter_tolerance_mm: 0.1, position_tolerance_mm: 0.15 }],
    lock_professional_pad_nets: false,
  });
  assert.deepEqual(summary, {
    baselineSizeMm: [10, 4], candidateSizeMm: [10.5, 4], holeGroupCount: 1, totalHoles: 1,
    lockedPinCount: 0, stlZRangeMm: [-1, 1], sliceZMm: [0],
  });
  for (const [newPath, expected] of [[input.newPath, 'fail'], [input.oldPath, 'pass']]) {
    const checked = await post(base + '/api/analyze-custom', { ...input, newPath, rulesJson: rules });
    const data = await checked.json();
    assert.equal(checked.status, 200, data.error);
    assert.equal(data.finalStatus, expected);
    const { result } = data.analysis;
    assert.equal(result.status, expected);
    assert.equal(result.hole_checks[0].status, 'pass');
    assert.equal(result.cavity_checks[0].baseline.status, 'pass');
    assert.equal(result.cavity_checks[0].candidate.status, expected);
    assert.equal(result.cavity_checks[0].candidate.outside_area_mm2, expected === 'fail' ? 0.4 : 0);
  }
});

test('suggestAssemblyRules 缺省旧板沿用所选成员及锁网，按孔径分组并在偏移的 STL 中间切片', async t => {
  const root = await mkdtemp(path.join(repoRoot, 'tmp', 'rules-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { copyDir } = await createProjectCopy(readOnlyFit.oldPath, path.join(root, 'multi'));
  const newPcbMember = 'pcb/PCB2.epcb2';
  await writeFile(path.join(copyDir, newPcbMember), await readFile(path.join(repoRoot, 'benchmarks/complex-mcu/pcb/PCB1.epcb2')));
  const selected = await suggestAssemblyRules({ newPath: copyDir, newPcbMember });
  assert.equal(selected.rules.lock_professional_pad_nets, true);
  assert.deepEqual(selected.summary, {
    baselineSizeMm: [60, 40], candidateSizeMm: [60, 40], holeGroupCount: 1, totalHoles: 4,
    lockedPinCount: 87, stlZRangeMm: null, sliceZMm: [0],
  });

  const oldPath = path.join(root, 'plain.json'), newPath = path.join(root, 'holes.json');
  const standard = holes => JSON.stringify({ head: { docType: 3 }, shape: ['RECT~0~0~40~20~10',
    ...holes.map((mm, i) => 'HOLE~' + (5 + 10 * i) + '~10~' + mm / 0.508 + '~h' + i)] });
  await writeFile(oldPath, standard([]));
  await writeFile(newPath, standard([2, 1.15, 1]));
  const stlPath = path.join(root, 'offset.stl');
  await writeFile(stlPath, 'solid test\nvertex 0 0 2\nvertex 1 0 3\nvertex 0 1 5\nendsolid test\n');
  const fallback = await suggestAssemblyRules({ oldPath, newPath, stlPath });
  assert.deepEqual(fallback.rules.holes.map(h => [h.count, h.pcb_diameter_mm]), [[2, 1.075], [1, 2]]);
  assert.equal(fallback.summary.totalHoles, 3);
  assert.deepEqual(fallback.summary.stlZRangeMm, [2, 5]);
  assert.deepEqual(fallback.rules.cavity.slice_z_mm, [3.5]);
});

async function altiumFixture(t) {
  const root = await mkdtemp(path.join(repoRoot, 'tmp', 'altium-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fileName = "样板'1.PcbDoc";
  const sourcePath = path.join(root, fileName);
  const bytes = randomBytes(128);
  const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(sourcePath, bytes);
  return { root, sourcePath, bytes, fileName, sourceSha256, cacheRoot: path.join(root, 'cache') };
}

test('Altium 跳过原生工程、非工程文件和不存在的路径，明确拒绝多板目录与缺失 CLI', async t => {
  const { root, sourcePath, cacheRoot } = await altiumFixture(t);
  const options = { cacheRoot, executablePath: path.join(root, 'missing.exe') };
  assert.equal(await resolveAltiumProject(path.join(root, 'missing.PcbDoc'), options), null);
  assert.equal(await resolveAltiumProject(readOnlyFit.oldPath, options), null);
  await assert.rejects(resolveAltiumProject(root, options), { status: 422, message: /未检测到嘉立创.*CLI.*\.eprj3/ });
  const other = path.join(root, 'other.PCBDOC');
  await writeFile(other, 'other');
  await assert.rejects(resolveAltiumProject(root, options), { status: 400, message: /多个 .*PcbDoc.*完整路径/ });
  await assert.rejects(resolveAltiumProject(sourcePath, options), { status: 422 });
  for (const ext of ['.eprj3', '.epcb2']) {
    const native = path.join(root, 'board' + ext);
    await writeFile(native, '');
    assert.equal(await resolveAltiumProject(native, options), null);
    assert.equal(await resolveAltiumProject(root, options), null);
    await rm(native);
  }
});

test('Altium 只读导入按源字节缓存，复用根目录和一级子目录的工程', async t => {
  const { root, sourcePath, bytes, fileName, sourceSha256, cacheRoot } = await altiumFixture(t);
  const cacheDir = path.join(cacheRoot, sourceSha256.slice(0, 16));
  const expected = { format: 'altium', sourcePath, sourceSha256, convertedDir: cacheDir };
  const imported = await resolveAltiumProject(root, { cacheRoot, async runImport(input) {
    assert.deepEqual(input, { pcbDocPath: sourcePath, pcbBytes: bytes, cacheDir, fileName });
    await writeFile(path.join(cacheDir, 'board.eprj3'), 'project');
  } });
  assert.deepEqual(imported, { ...expected, cached: false });
  const options = { cacheRoot, executablePath: '' };
  assert.deepEqual(await resolveAltiumProject(sourcePath, options), { ...expected, cached: true });
  const convertedDir = path.join(cacheDir, 'nested');
  await mkdir(convertedDir);
  await rename(path.join(cacheDir, 'board.eprj3'), path.join(convertedDir, 'board.EPRJ3'));
  assert.deepEqual(await resolveAltiumProject(root, options), { ...expected, convertedDir, cached: true });
  assert.deepEqual(await readFile(sourcePath), bytes);
});

test('Altium 未生成工程或导入期间源文件变化时拒绝使用结果', async t => {
  const { sourcePath, cacheRoot } = await altiumFixture(t);
  await assert.rejects(resolveAltiumProject(sourcePath, { cacheRoot, runImport: async () => {} }), /未生成 .*eprj3/);
  await assert.rejects(resolveAltiumProject(sourcePath, {
    cacheRoot, runImport: () => writeFile(sourcePath, 'simulated concurrent save'),
  }), { status: 409, message: /源文件发生变化/ });
});

test('Altium 拒绝接管已有会话及用户窗口，打开失败仅销毁本次新建的后台会话', async t => {
  const { sourcePath, cacheRoot } = await altiumFixture(t);
  const options = { cacheRoot, executablePath: process.execPath };
  const existing = { sessionId: 'old', origin: 'cli', headless: true };
  let opened;
  const operations = [];
  t.mock.method(childProcess, 'execFile', (exe, argv, opts, done) => {
    if (argv[0] === 'session' && argv[1] === 'list') return done(null, JSON.stringify({ ok: true, value: [existing] }));
    if (argv[0] === 'open') return done(null, JSON.stringify(opened));
    operations.push(argv);
    done(null, '{"ok":true}');
  });
  for (const value of [existing, { sessionId: 'person', origin: 'user', headless: false }]) {
    opened = { ok: true, value };
    await assert.rejects(resolveAltiumProject(sourcePath, options), /独立的嘉立创后台会话/);
  }
  assert.deepEqual(operations, []);
  opened = { ok: false, error: { message: 'mount failed', data: { ...existing, sessionId: 'new' } } };
  await assert.rejects(resolveAltiumProject(sourcePath, options), /mount failed/);
  assert.deepEqual(operations, [['session', 'close', '--session', 'new', '--destroy']]);
});

test('Altium 模拟后台 CLI 导入，失败清理、单次回环取件和看板、装配检查缓存复用', async t => {
  const { sourcePath, bytes, fileName, sourceSha256 } = await altiumFixture(t);
  const cacheRoot = path.join(repoRoot, 'tmp', 'altium-imports');
  const cacheDir = path.join(cacheRoot, sourceSha256.slice(0, 16));
  await mkdir(cacheRoot, { recursive: true });
  await mkdir(cacheDir);
  t.after(() => rm(cacheDir, { recursive: true, force: true }));
  const options = { cacheRoot, executablePath: process.execPath };
  const session = { sessionId: 'new', origin: 'cli', headless: true };
  let active = false, fail = true, closed = 0, url, codeFile;
  async function simulate(argv) {
    const arg = flag => argv[argv.indexOf(flag) + 1];
    if (argv[0] === 'session' && argv[1] === 'list') return active ? [session] : [];
    if (argv[0] === 'open') {
      assert.deepEqual(argv, ['open', '--headless', '--timeout', '45000']);
      active = true;
      return session;
    }
    if (argv[0] === 'session') {
      assert.deepEqual(argv, ['session', 'close', '--session', 'new', '--destroy']);
      active = false;
      closed++;
      return true;
    }
    assert.equal(argv[0], 'invoke');
    assert.equal(arg('--ext-uuid'), 'eda');
    assert.equal(arg('--timeout'), '120000');
    assert.equal(arg('--session'), 'new');
    codeFile = arg('--code-file');
    const script = await readFile(codeFile, 'utf8');
    const args = JSON.parse(arg('--args'));
    assert.equal(args.fileName, fileName);
    assert.equal(path.dirname(path.dirname(args.outDir)), cacheDir);
    url = args.url;
    assert.equal(new URL(url).hostname, '127.0.0.1');
    assert.equal((await fetch(new URL('/', url))).status, 404);
    const response = await fetch(url);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    assert.equal((await fetch(url)).status, 404);
    assert.match(script, /boardOutlineSource: 'keepout'/);
    await createProjectCopy(readOnlyFit.oldPath, path.join(args.outDir, 'converted'));
    if (fail) throw new Error('simulated CLI failure');
    return true;
  }
  t.mock.method(childProcess, 'execFile', (exe, argv, opts, done) => {
    simulate(argv).then(value => done(null, JSON.stringify({ ok: true, value })), error => done(error, ''));
  });
  await assert.rejects(resolveAltiumProject(sourcePath, options), /simulated CLI failure/);
  assert.equal(closed, 1);
  assert.deepEqual(await readdir(cacheDir), []);
  await assert.rejects(fetch(url));
  fail = false;
  const result = await resolveAltiumProject(sourcePath, options);
  assert.equal(result.cached, false);
  assert.equal(closed, 2);
  await assert.rejects(readFile(codeFile), { code: 'ENOENT' });
  await assert.rejects(fetch(url));
  const base = await listen(t, createDashboardServer());
  const reply = await (await post(base + '/api/run-agent', {
    ...readOnlyBoard, newProjectDir: sourcePath, task: '只读查看 PCB',
  })).json();
  assert.equal(reply.ok, true, reply.error);
  assert.deepEqual(reply.importedProject, { ...result, cached: true });
  assert.equal(reply.ledger.inputs.newProjectDir, result.convertedDir);
  assert.ok(reply.pcbScene.outlines.length);
  const input = { oldPath: sourcePath, newPath: sourcePath, stlPath: readOnlyFit.stlPath };
  const suggested = await (await post(base + '/api/studio/suggest-rules', input)).json();
  assert.equal(suggested.ok, true, suggested.error);
  const checked = await (await post(base + '/api/analyze-custom', {
    ...input, rulesJson: JSON.stringify(suggested.rules),
  })).json();
  assert.equal(checked.finalStatus, 'pass', checked.error);
  assert.ok(checked.pcbScene.outlines.length);
  assert.deepEqual(await readFile(sourcePath), bytes);
  assert.equal(closed, 2);
});

test('只读板壳诊断同时解释截面干涉和制造预警，禁止执行改板', async t => {
  const url = await listen(t, createDashboardServer()) + '/api/run-agent';
  const data = await (await post(url, readOnlyFit)).json();
  assert.equal(data.ok, true, data.error);
  assert.deepEqual(data.trace.filter(e => e.phase === 'act').map(e => e.tool),
    ['analyze_enclosure_fit', 'diagnose_pcb_issues', 'build_eco_checklist']);
  assert.equal(data.repair, null);
  assert.ok(data.ecoItems.length && data.dfm.warnCount && data.diagnosis.causes.length);
  assert.match(data.assistantMessage, /板框.*Z\s*=\s*0.*0\.4 mm².*0\.1 mm/);
  assert.match(data.assistantMessage, /预警.*铜层数/);
  assert.doesNotMatch(data.assistantMessage, internalTerms);
});

test('同一副本从检查通过到锁网变化和异网间距不足，回答随实测结果变化', async t => {
  const url = await listen(t, createDashboardServer()) + '/api/run-agent';
  const work = await mkdtemp(path.join(repoRoot, 'tmp', 'ui-diagnosis-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const original = await createProjectCopy(readOnlyFit.oldPath, path.join(work, 'original'));
  const candidate = await createProjectCopy(readOnlyFit.oldPath, path.join(work, 'candidate'));
  const row = (type, id, data) => JSON.stringify({ type, id, ticket: 90 }) + '||' + JSON.stringify(data) + '|\n';
  const board = (await readFile(original.pcbPath, 'utf8')).trimEnd() + '\n'
    + row('LAYER', 'top', { layerId: 1 }) + row('LAYER', 'bottom', { layerId: 2 })
    + row('ATTR', 'ref', { parentId: 'part', key: 'Designator', value: 'U1' });
  const pin = padNet => row('PAD_NET', JSON.stringify(['PAD_NET', 'part', '3']), { padNet });
  const rules = JSON.parse(await readFile(readOnlyFit.rulesPath, 'utf8'));
  const body = { ...readOnlyFit, oldPath: original.copyDir, newProjectDir: candidate.copyDir,
    rulesJson: JSON.stringify({ ...rules, lock_professional_pad_nets: true, pad_net_pins: ['U1.3'] }) };
  await writeFile(original.pcbPath, board + pin('VCC'));
  await writeFile(candidate.pcbPath, board + pin('VCC'));
  const clean = await (await post(url, body)).json();
  assert.match(clean.assistantMessage, /未发现板框干涉、孔位偏移、焊盘连接或制造规则错误/);
  assert.equal(clean.ecoItems.length, 0);

  const track = (id, y, netName) => row('POLY', id, { layerId: 1, width: 8, netName, path: [-90,y,'L',90,y] });
  const changed = board + pin('GND') + track('lineA', 40, 'VCC') + track('lineB', 50, 'GND');
  await writeFile(candidate.pcbPath, changed);
  const data = await (await post(url, body)).json();
  assert.match(data.assistantMessage, /锁定焊盘 U1\.3.*VCC → GND.*原理图/);
  assert.match(data.assistantMessage, /制造错误.*异网线距.*图层 1.*中心.*0\.0508 mm.*0\.1 mm/);
  assert.doesNotMatch(data.assistantMessage, internalTerms);
  assert.equal(data.dfm.failCount, 1);
  assert.equal(data.diagnosis.conflicts.length, 1);
  assert.equal(data.repair, null);
  assert.equal(await readFile(candidate.pcbPath, 'utf8'), changed);
});

test('分行响应按执行顺序报告每个工具的中文摘要和最终诊断', async t => {
  const url = await listen(t, createDashboardServer()) + '/api/run-agent';
  const response = await fetch(url, { method: 'POST', headers: {
    'Content-Type': 'application/json', Accept: 'application/x-ndjson',
  }, body: JSON.stringify(readOnlyFit) });
  assert.match(response.headers.get('content-type'), /application\/x-ndjson/);
  const rows = (await response.text()).trim().split('\n').map(JSON.parse);
  const { result } = rows.pop();
  assert.equal(result.ok, true);
  const done = rows.map(r => r.progress).filter(p => p.status !== 'running');
  assert.deepEqual(done.map(p => p.tool), ['analyze_enclosure_fit', 'diagnose_pcb_issues', 'build_eco_checklist']);
  for (const p of done) assert.match(p.summary, /[\u4e00-\u9fff]/);
  assert.match(done[0].summary, /1 项未通过/);
  assert.match(done[1].summary, /1 项预警/);
  assert.match(done[2].summary, /1 条待处理问题/);
  assert.equal(result.diagnosis.findings.length, 1);
});

test('provider catalog exposes CLI availability and curated models', async t => {
  const base = await listen(t, createDashboardServer());
  const { providers } = await (await fetch(base + '/api/providers')).json();
  const get = id => providers.find(p => p.id === id);
  assert.equal(get('openrouter').transport, 'http');
  assert.equal(get('openrouter').authMode, 'api-key');
  assert.equal(get('deepseek').authMode, 'api-key');
  assert.equal(get('local-qwen').authMode, 'none');
  for (const provider of ['codex-cli', 'gemini-cli']) {
    const item = get(provider);
    assert.equal(item.apiKeyEnv, null);
    assert.equal(item.requiresApiKey, false);
    assert.equal(item.transport, 'cli');
    assert.equal(item.authMode, 'cli-account');
    assert.equal(item.configured, item.cliStatus.available);
    assert.match(item.label, /账号免 Key/);
    const result = await (await post(base + '/api/llm/models', { provider })).json();
    assert.equal(result.models[0], item.defaultModel);
    assert.equal(result.models.length, 4);
    if (!item.configured) {
      const res = await post(base + '/api/llm/test', { provider, executable: process.execPath });
      assert.equal(res.status, 502);
      assert.equal((await res.json()).code, 'CLI_NOT_FOUND');
    }
  }
});

test('CLI account bridge uses a local executable for test, read-only agent and all five evaluation fixtures', async t => {
  const root = await mkdtemp(path.join(repoRoot, 'tmp', 'cli fixture-'));
  const previous = process.env.GEMINI_CLI_PATH;
  t.after(async () => {
    if (previous === undefined) delete process.env.GEMINI_CLI_PATH;
    else process.env.GEMINI_CLI_PATH = previous;
    await rm(root, { recursive: true, force: true });
  });
  const script = path.join(root, 'fixture.cjs');
  // A real stdin/stdout subprocess with scripted turns. No external account or EDA session.
  await writeFile(script, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const { messages, tools } = JSON.parse(fs.readFileSync(0, 'utf8').trim().split('\\n').at(-1));",
    "const task = messages.find(m => m.role === 'user').content;",
    "const calls = messages.filter(m => m.role === 'tool').length;",
    "const plan = ['analyze_enclosure_fit'];",
    "if (!task.includes('通过即可')) plan.push('scan_copper_obstacles', task.includes('安装孔') ? 'gated_repair_hole' : 'gated_repair_outline');",
    "if (task.includes('人工 ECO')) plan.push('build_eco_checklist');",
    "const name = tools.some(t => t.function.name === plan[0]) && plan[calls];",
    "if (!process.argv.includes('--admin-policy') || process.env.GEMINI_API_KEY) process.exit(1);",
    "const args = name === 'gated_repair_hole' ? { holeId: 'e2' } : {};",
    "console.log(JSON.stringify(name ? { content: '', toolCalls: [{ name, arguments: args }] } : { content: 'OK', toolCalls: [] }));",
  ].join('\n'), { mode: 0o700 });
  if (process.platform === 'win32') {
    const shim = path.join(root, 'gemini.cmd');
    await writeFile(shim, '@"' + process.execPath + '" "%~dp0fixture.cjs" %*\r\n');
    process.env.GEMINI_CLI_PATH = shim;
  } else process.env.GEMINI_CLI_PATH = script;
  const base = await listen(t, createDashboardServer());
  const config = { provider: 'gemini-cli', model: 'fixture', executable: 'ignored', baseUrl: 'cli://gemini' };
  const probe = await (await post(base + '/api/llm/test', config)).json();
  assert.deepEqual(probe, { ok: true, provider: config.provider, model: config.model });
  const answer = await (await post(base + '/api/run-agent', { ...readOnlyBoard, ...config, task: '只读查看' })).json();
  assert.equal(answer.assistantMessage, 'OK', answer.error);
  assert.equal(answer.sourceUnchanged, true);
  const { report, savedFile } = await (await post(base + '/api/run-eval', { ...config, save: false })).json();
  assert.equal(savedFile, null);
  assert.equal(report.vendor, config.provider);
  assert.equal(report.model, config.model);
  assert.equal(report.passedCases, 5, JSON.stringify(report.cases.map(c => c.error || c.summary)));
});

test('dashboard passes through relay errors, model list and final answer without leaking the key', async t => {
  const requests = [];
  const baseUrl = await listen(t, createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { model } = JSON.parse(raw || '{}');
    requests.push([req.method, req.url, req.headers.authorization]);
    if (model === 'bad-key' || model === 'bad-model') {
      res.statusCode = model === 'bad-key' ? 401 : 400;
      res.end(JSON.stringify({ error: { message: model + ' ' + req.headers.authorization } }));
    } else if (req.method === 'GET') {
      res.end(JSON.stringify({ data: [{ id: 'test-chat' }] }));
    } else {
      res.end(JSON.stringify({ choices: [{ message: { content: '测试回复 <pcb>' } }] }));
    }
  }));
  const base = await listen(t, createDashboardServer());
  const config = { baseUrl, provider: 'relay', apiKey: 'test-secret', model: 'test-chat' };
  const pcb = { newProjectDir: path.join(repoRoot, 'benchmarks', 'pro-datum', 'RevB'), task: '只读打开' };
  const models = await (await post(base + '/api/llm/models', config)).json();
  assert.deepEqual(models.models, ['test-chat']);
  const probe = await (await post(base + '/api/llm/test', config)).json();
  assert.equal(probe.model, 'test-chat');
  const answer = await (await post(base + '/api/run-agent', { ...config, ...pcb })).json();
  assert.equal(answer.assistantMessage, '测试回复 <pcb>');
  assert.equal(answer.boardInspection.status, 'inspected');
  assert.equal(answer.finalStatus, 'unknown');
  assert.equal(answer.repairId, null);
  assert.doesNotMatch(JSON.stringify([probe, models, answer]), /test-secret/);
  for (const [model, status] of [['bad-key', 401], ['bad-model', 400]]) {
    for (const api of ['/api/llm/test', '/api/run-agent']) {
      const response = await post(base + api, { ...config, ...pcb, model });
      assert.equal(response.status, status);
      const { error } = await response.json();
      assert.ok(error.includes(model));
      assert.doesNotMatch(error, /test-secret/);
    }
  }
  assert.deepEqual(requests, [['GET', '/v1/models', 'Bearer test-secret'],
    ...Array(6).fill(['POST', '/v1/chat/completions', 'Bearer test-secret'])]);
});

test('canvas ignores closed and hidden sessions and reads the unwrapped active document', async t => {
  const context = { project: { name: 'opened' }, document: { name: 'PCB1' }, selectedIds: ['e2'] };
  const calls = [];
  const base = await listen(t, createDashboardServer({ openClient: () => ({
    doctor: async () => ({ value: { connected: true } }), detectExecutable: () => 'test',
    sessionList: async () => ({ value: [
      { sessionId: 'previous', status: 'closed' }, { sessionId: 'hidden', status: 'alive', headless: true },
      { sessionId: 'current', status: 'alive', origin: 'user' },
    ] }),
    invoke: async id => { calls.push(id); return context; },
  }) }));
  const { eda } = await (await fetch(base + '/api/status')).json();
  assert.deepEqual(eda.sessions.map(s => s.sessionId), ['current']);
  assert.deepEqual((await (await post(base + '/api/eda-active-context', {})).json()).context, context);
  assert.equal((await post(base + '/api/eda-locate', { sessionId: 'previous', primitiveIds: ['e2'] })).status, 400);
  assert.deepEqual(calls, ['current']);
});

test('reopening a repair targets the verified PCB and closes a session that fails to load it', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'fit-open-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createRepairStore(root, 1);
  const base = await listen(t, createDashboardServer({ repairs: store }));
  const create = async () => (await post(base + '/api/run-scenario', { scenarioId: 'pro-datum-repair' })).json();
  const old = await create();
  const data = await create();
  assert.ok(old.repairId && data.repairId);
  await assert.rejects(store.download(old.repairId), { code: 'ENOENT' });
  const expected = data.afterAnalysis.result.candidate.pcb_id;
  const events = [];
  const client = {
    async openProject(file, options) {
      assert.equal(path.dirname(file), data.repair.copyDir);
      assert.deepEqual(options, {headless:true, fallbackToVisible:false});
      return { sessionId: 'mine', pcbs: [{ uuid: 'wrong' }, { uuid: expected }] };
    },
    async invoke(id, code, { args }) {
      events.push([id, args.uuid]);
      assert.match(code, /waitForDocumentReady/);
      return false;
    },
    async closeSession(id) { events.push(['close', id]); },
  };
  await assert.rejects(store.open(data.repairId, client), /PCB 图页/);
  assert.deepEqual(events, [['mine', expected], ['close', 'mine']]);
  const verified = await store.open(data.repairId, {...client,invoke:async () => true});
  assert.equal(verified.closed,true);
  assert.equal(verified.sessionId,undefined);
  assert.deepEqual(events.slice(2), [['close','mine']]);
});

test('UI Dashboard 服务与全部核心场景 API 端到端通过', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'fit-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const srv = createDashboardServer({ repairs: createRepairStore(root, 2) });
  const base = await listen(t, srv);

  async function checkDownload({ repairId, repair }) {
    const prefix = base + '/api/repairs/' + repairId;
    const download = await fetch(prefix + '/download.zip');
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'application/zip');
    assert.ok(download.headers.get('content-disposition').includes('repaired-' + repairId + '.zip'));
    const bytes = Buffer.from(await download.arrayBuffer());
    assert.equal(bytes.length, Number(download.headers.get('content-length')));
    await verifyArchive(bytes, repair);
    const inline = await fetch(prefix + '/archive');
    assert.equal(inline.status, 200);
    await verifyArchive(Buffer.from(await inline.arrayBuffer()), repair);
  }

  await t.test('静态资源 HTML / CSS / JS 与 CORS 预检正常返回', async () => {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.headers.get('access-control-allow-origin'), null);
    const html = await htmlRes.text();
    assert.match(html, /JLC-PCB-Fit-Agent/);
    assert.match(html, /AI 改板助手/);
    assert.match(html, /模型设置/);
    assert.match(html, /layerInner/);
    const css = await (await fetch(`${base}/styles.css`)).text();
    assert.match(css, /--cad-bg/);
    const js = await (await fetch(`${base}/app.js`)).text();
    assert.match(js, /renderCad/);
    const shared = await (await fetch(base + '/assistant-ui.js')).text();
    assert.match(shared, /查看执行过程与技术校验/);
    assert.match(shared, /AbortController/);
    assert.doesNotMatch(shared, /from ['"]node:/);
    assert.equal((await fetch(base + '/assistant-ui.css')).status, 200);

    const opt = await fetch(`${base}/api/run-agent`, { method: 'OPTIONS' });
    assert.equal(opt.status, 204);
    assert.equal(opt.headers.get('access-control-allow-origin'), null);
  });

  await t.test('/api/status、/api/providers 与 /api/scenarios 返回有效目录', async () => {
    const stRes = await fetch(`${base}/api/status`);
    assert.equal(stRes.headers.get('access-control-allow-origin'), null);
    const st = await stRes.json();
    assert.equal(st.ok, true);
    assert.match(st.version, /^\d+\.\d+\.\d+$/);
    assert.equal(st.project, 'JLC-PCB-Fit-Agent');
    assert.equal(st.fitAgentReady, true);

    const pv = await (await fetch(`${base}/api/providers`)).json();
    assert.equal(pv.ok, true);
    assert.ok(Array.isArray(pv.providers) && pv.providers.length >= 9);
    assert.equal(pv.providers[0].id, 'mock');
    assert.equal(pv.providers[0].configured, true);
    for (const item of pv.providers) {
      assert.equal('apiKey' in item, false, 'provider 目录绝不泄露明文 API Key');
    }

    const sc = await (await fetch(`${base}/api/scenarios`)).json();
    assert.equal(sc.ok, true);
    assert.ok(sc.scenarios.length >= 6);
    assert.equal(sc.scenarios.find((s) => s.id === 'pro-datum-rounded-repair')?.expected, 'repaired');
    assert.equal(sc.scenarios.find((s) => s.id === 'four-layer-inner-block')?.expected, 'blocked');
    const simScenario = sc.scenarios.find((s) => s.id === 'pro-datum-drc-rollback');
    assert.equal(simScenario?.simulated, true);
    assert.ok(simScenario?.simulationNote?.length > 10);
  });

  await t.test('四层板内层铜区与 ECO 定位一致', async () => {
    const res = await (await fetch(base + '/api/run-scenario', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarioId: 'four-layer-inner-block' }),
    })).json();
    assert.equal(res.finalStatus, 'blocked', res.error);
    assert.ok(res.diagnosis.conflicts.some(c => c.layerId === 16 && c.distanceMm === 0.0984));
    assert.ok(res.pcbScene.regions.some(r => r.layerId === 16 && r.id === 'plane_3v3'
      && r.isConflict && r.conflictDistanceMm === 0.0984 && r.rings[0].length >= 4));
    assert.ok(res.pcbScene.tracks.some(t => t.layerId === 16));
    assert.ok(res.ecoItems.some(e => e.netName === '3V3' && e.primitiveId === 'plane_3v3' && e.layerId === 16));
  });

  await t.test('RevB 自动内缩安全修复场景返回 repaired 且余量达标', async () => {
    const res = await (
      await fetch(`${base}/api/run-scenario`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenarioId: 'pro-datum-repair' }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.simulated, false);
    assert.equal(res.finalStatus, 'repaired');
    assert.equal(res.repair.committed, true);
    assert.ok(res.repairId && res.repairId === res.repair.repairId);
    assert.equal(await readFile(res.repair.copyPcbPath, 'utf8'), res.repair.patch.patchedText);
    await checkDownload(res);
    assert.ok(Array.isArray(res.markers) && res.markers.length > 0);
    assert.ok(res.afterAnalysis.result.cavity_checks[0].candidate.clearance_mm >= 0.1);
    assert.match(res.htmlReport, /PCB 改版装配验收报告/);
  });

  await t.test('圆角板自动内缩保留顶层走线并返回前后场景', async () => {
    const res = await (await fetch(base + '/api/run-scenario', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenarioId: 'pro-datum-rounded-repair' }),
    })).json();
    assert.equal(res.ok, true, res.error);
    assert.equal(res.finalStatus, 'repaired');
    assert.equal(res.repair.committed, true);
    assert.equal(res.repair.patch.outline_kind, 'polygon');
    assert.equal(res.repair.gates.drc.skipped, true);
    assert.equal(res.beforeAnalysis.result.status, 'fail');
    assert.equal(res.afterAnalysis.result.status, 'pass');
    for (const scene of [res.beforePcbScene, res.afterPcbScene]) {
      assert.ok(scene.outlines[0].points.length > 5);
      assert.ok(scene.tracks.some((tr) => tr.netName === 'VCC_SAFE' && tr.layerId === 1));
    }
    assert.notDeepEqual(res.beforePcbScene.outlines, res.afterPcbScene.outlines);
    assert.deepEqual(res.pcbScene, res.afterPcbScene);
    assert.ok(res.markers.length && res.markerMeta.length && res.trace.length && res.htmlReport);
  });

  await t.test('圆角场景继续对话时重建同一圆角板，跳过 DRC 时不宣告放行', async () => {
    const pro = path.join(repoRoot, 'benchmarks', 'pro-datum');
    const data = await (await fetch(base + '/api/run-agent', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scenarioId: 'pro-datum-rounded-repair', provider: 'mock', runLiveDrc: false,
        oldPath: path.join(pro, 'RevA'), newProjectDir: path.join(pro, 'RevB'),
        stlPath: path.join(pro, 'housing.stl'), rulesPath: path.join(pro, 'fixed.json'),
      }),
    })).json();
    assert.equal(data.finalStatus, 'unknown', data.error);
    assert.equal(data.repair.patch.outline_kind, 'polygon');
    assert.equal(data.afterAnalysis.result.status, 'pass');
    assert.ok(data.afterPcbScene.tracks.some((tr) => tr.netName === 'VCC_SAFE'));
  });

  for (const [scenarioId, rev] of [['pro-datum-hole-repair', 'RevA'], ['pro-datum-copper-block', 'RevB']]) {
    await t.test(scenarioId + ' 预览和后续对话读取同一块修改前的板子', async () => {
      const pro = path.join(repoRoot, 'benchmarks', 'pro-datum');
      const post = async (api, body) => (await fetch(base + '/api/' + api, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      })).json();
      const preview = await post('run-scenario', { scenarioId });
      assert.equal(preview.ok, true, preview.error);
      const chat = await post('run-agent', {
        scenarioId, provider: 'mock', oldPath: path.join(pro, 'RevA'), newProjectDir: path.join(pro, rev),
        stlPath: path.join(pro, 'housing.stl'), rulesPath: path.join(pro, 'fixed.json'),
      });
      assert.equal(chat.ok, true, chat.error);
      const hash = preview.beforeAnalysis.result.candidate.source_sha256;
      assert.match(hash, /^[a-f0-9]{64}$/);
      assert.equal(chat.beforeAnalysis.result.candidate.source_sha256, hash);
      assert.equal(chat.sourceUnchanged, true);
      assert.doesNotMatch(chat.assistantMessage, internalTerms);
      if (rev === 'RevB') {
        assert.equal(chat.repair.committed, false);
        assert.match(chat.assistantMessage, /SIG_EDGE.*净距.*0\.3 mm/);
        assert.ok(chat.diagnosis.conflicts.length);
      } else {
        assert.deepEqual(chat.beforeAnalysis.result.hole_checks, preview.beforeAnalysis.result.hole_checks);
        assert.match(chat.assistantMessage, /安装孔.*→/);
      }
    });
  }

  await t.test('SIG_EDGE 涉铜冲突场景触发高风险拦截并输出多铜层 pcbScene 与 ECO', async () => {
    const res = await (
      await fetch(`${base}/api/run-scenario`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenarioId: 'pro-datum-copper-block' }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.finalStatus, 'blocked');
    assert.ok(res.diagnosis.causes.some(c => c.id === 'COPPER'));
    assert.equal(res.repair.committed, false);
    assert.ok(!res.repairId);
    assert.ok(res.ecoItems.some((e) => String(e.netName).includes('SIG_EDGE')));
    assert.ok(res.pcbScene, '应提取真实 .epcb2 多铜层场景');
    assert.ok(
      res.pcbScene.tracks.some((tr) => tr.netName === 'SIG_EDGE' && tr.isConflict === true),
      '应在 pcbScene.tracks 中高亮标记 SIG_EDGE 涉铜走线'
    );
    assert.ok(res.pcbScene.pads.length >= 1);
    assert.ok(res.pcbScene.outlines.length >= 1);
  });

  await t.test('Gate 3 DRC 退化场景显式标注 simulated 并触发原子回滚', async () => {
    const res = await (
      await fetch(`${base}/api/run-scenario`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenarioId: 'pro-datum-drc-rollback' }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.simulated, true);
    assert.ok(typeof res.simulationNote === 'string' && res.simulationNote.includes('模拟'));
    assert.equal(res.finalStatus, 'rolled_back');
    assert.equal(res.diagnosis.drc.addedSignatures.length, 1);
    assert.equal(res.diagnosis.drc.beforeTotal, 0);
    assert.equal(res.diagnosis.drc.afterTotal, 1);
    assert.ok(res.diagnosis.causes.some(c => c.id === 'DRC'));
    assert.equal(res.repair.rolledBack, true);
    assert.ok(!res.repairId);
    assert.equal(res.repair.restoredSha256, res.repair.beforeSha256);
  });

  await t.test('/api/run-agent (mock) 在 RevA→RevA 返回 pass 并生成完整账本', async () => {
    const proDir = path.join(repoRoot, 'benchmarks', 'pro-datum');
    const res = await (
      await fetch(`${base}/api/run-agent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'mock',
          oldPath: path.join(proDir, 'RevA'),
          newProjectDir: path.join(proDir, 'RevA'),
          stlPath: path.join(proDir, 'housing.stl'),
          rulesPath: path.join(proDir, 'fixed.json'),
          runLiveDrc: false,
        }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'agent');
    assert.equal(res.finalStatus, 'pass');
    assert.ok(Array.isArray(res.ledger?.plan) && res.ledger.plan.length >= 4);
    assert.ok(Array.isArray(res.ledger?.trace) && res.ledger.trace.length >= 1);
  });

  await t.test('/api/run-agent (mock) 在 RevA→RevB 执行自动修复并遵守严格 DRC 语义', async () => {
    const proDir = path.join(repoRoot, 'benchmarks', 'pro-datum');
    const res = await (
      await fetch(`${base}/api/run-agent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'mock',
          oldPath: path.join(proDir, 'RevA'),
          newProjectDir: path.join(proDir, 'RevB'),
          stlPath: path.join(proDir, 'housing.stl'),
          rulesPath: path.join(proDir, 'fixed.json'),
          runLiveDrc: false,
        }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.repair?.committed, true);
    assert.ok(res.repairId && res.repairId === res.repair.repairId);
    await checkDownload(res);
    await writeFile(res.repair.copyPcbPath, 'changed after verification');
    assert.equal((await fetch(base + '/api/repairs/' + res.repairId + '/download.zip')).status, 409);
    assert.equal((await fetch(base + '/api/repairs/' + res.repairId + '/open-in-eda', { method: 'POST' })).status, 409);
    assert.equal((await fetch(base + '/api/repairs/invalid/download.zip')).status, 404);
    assert.equal(res.finalStatus, 'unknown');
    assert.match(res.summary, /PCB DRC 待验证/);
    assert.match(res.assistantMessage, /10\.5.*→.*10\.28/);
    assert.match(res.assistantMessage, /未执行嘉立创 DRC 检查/);
    assert.doesNotMatch(res.assistantMessage, internalTerms);
    assert.ok(res.afterAnalysis?.result?.cavity_checks?.[0]?.candidate?.clearance_mm >= 0.1);
    assert.ok(res.beforePcbScene && res.afterPcbScene, 'Agent 修补前后均应附带多铜层 pcbScene');
  });

  await t.test('/api/run-eval (mock, save:false) 返回 5/5 基准评测通过', async () => {
    const res = await (
      await fetch(`${base}/api/run-eval`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'mock', save: false }),
      })
    ).json();
    assert.equal(res.ok, true);
    assert.equal(res.savedFile, null);
    assert.equal(res.report?.passedCases, 5);
    assert.equal(res.report?.totalCases, 5);
    assert.equal(res.report?.passRate, 1);
  });

  await t.test('/api/eval-results 发现已保存的基准报告', async () => {
    const res = await (await fetch(`${base}/api/eval-results`)).json();
    assert.equal(res.ok, true);
    assert.ok(Array.isArray(res.reports) && res.reports.length >= 1);
  });
});

test('批量方案只写确认的隔离版本，重新预检后拒绝旧版本、重复提交及源文件变更', async t => {
  const root = await mkdtemp(path.join(repoRoot,'tmp','batch-test-'));
  t.after(() => rm(root,{recursive:true,force:true,maxRetries:3}));
  const base = await listen(t,createDashboardServer({repairs:createRepairStore(path.join(root,'repairs'))}));
  const copy = await createProjectCopy(readOnlyFit.oldPath,path.join(root,'board'));
  const data = {partitionId:null,groupId:'',layerId:1,locked:false,zIndex:4,netName:'VCC',width:8,
    path:[-96,42,'L',96,42],polyType:'NORMAL'};
  const original = (await readFile(copy.pcbPath,'utf8')).trimEnd()+'\n'+
    '{"type":"POLY","id":"e3","ticket":6}||'+JSON.stringify(data)+'|\n';
  await writeFile(copy.pcbPath,original);
  const agent = {newProjectDir:copy.copyDir,provider:'mock',task:'将 VCC 走线加粗到 0.4 mm',allowSketch:true};
  const ask = async body => (await post(base+'/api/run-agent',{...agent,...body})).json();
  const command = (op,body) => post(base+'/api/studio/proposal/'+op,body);
  assert.equal((await ask({task:'只读检查 VCC 线宽'})).batchProposal,null);
  const initial = await ask();
  assert.equal(initial.ok,true,initial.error);
  assert.equal(initial.repair,null);
  assert.match(initial.assistantMessage,/VCC.*→.*0.40 mm/);
  assert.ok(initial.trace.some(row=>row.tool==='propose_pcb_fixes' && row.summary.includes('共 1 项')));
  const {proposalId,revision,items,selectedItemIds} = initial.batchProposal;
  assert.equal(items[0].supportsWidthEdit,true);
  const first = {proposalId,revision,selectedItemIds};
  assert.equal((await command('update',{...first,targetTrackWidthMm:-1})).status,400);
  assert.equal((await command('commit',{...first,newProjectDir:root})).status,400);
  assert.equal((await command('commit',{...first,selectedItemIds:['invalid']})).status,400);
  const update = await (await command('update',{...first,targetTrackWidthMm:0.45})).json();
  assert.equal(update.batchProposal.revision,revision+1);
  assert.equal(update.batchProposal.items[0].afterWidthMm,.45);
  assert.equal((await command('commit',first)).status,409);
  const second = {...first,revision:revision+1,runLiveDrc:false};
  const saved = await (await command('commit',second)).json();
  assert.ok(saved.repairId,JSON.stringify(saved.repair?.gates ?? saved.error));
  assert.equal(saved.finalStatus,'unknown');
  assert.equal(saved.repair.committed,true);
  assert.equal(saved.repair.gates.format.passed,true);
  assert.equal(saved.repair.patch.kind,'widen-net-tracks');
  assert.equal(saved.patchReview.hunks.length,1);
  assert.equal(saved.patchReview.hunks[0].recordId,'e3');
  assert.ok(saved.patchReview.checks.includes('嘉立创 DRC 待验证'));
  assert.ok(saved.beforePcbScene && saved.afterPcbScene && saved.diagnosis && saved.dfm);
  assert.ok(Math.abs(saved.pcbScene.tracks[0].widthMm-.45)<.0001);
  assert.equal(await readFile(copy.pcbPath,'utf8'),original);
  assert.equal((await command('commit',second)).status,409);
  const checked = await (await post(base+'/api/versions/checkout',{repairId:saved.repairId})).json();
  assert.equal(checked.expectedSha256,saved.repair.afterSha256);
  assert.equal(checked.newProjectDir,saved.repair.copyDir);
  const fresh = (await ask()).batchProposal;
  await writeFile(copy.pcbPath,original+'\n');
  const stale = {...first,proposalId:fresh.proposalId};
  for (const op of ['update','commit']) assert.equal((await command(op,stale)).status,409);
});

test('批量方案支持 STL 板框以及预览定位孔，确认前不执行自动修复', async t => {
  const root = await mkdtemp(path.join(repoRoot,'tmp','proposal-mech-'));
  t.after(() => rm(root,{recursive:true,force:true,maxRetries:3}));
  const base = await listen(t,createDashboardServer({repairs:createRepairStore(path.join(root,'repairs'))}));
  for (const [kind,extra] of [['patch-outline',{}],['patch-hole',{newProjectDir:readOnlyFit.oldPath,scenarioId:'pro-datum-hole-repair'}]]) {
    const preview = await (await post(base+'/api/run-agent',{...readOnlyFit,...extra,task:'请生成修改方案'})).json();
    assert.equal(preview.repair,null);
    assert.ok(preview.batchProposal,preview.error);
    const {proposalId,revision,items,selectedItemIds} = preview.batchProposal;
    assert.equal(items[0].kind,kind);
    const saved = await (await post(base+'/api/studio/proposal/commit',{proposalId,revision,selectedItemIds,runLiveDrc:false})).json();
    assert.ok(saved.repairId,saved.error ?? saved.repair?.reason);
    assert.equal(saved.afterAnalysis.result.status,'pass');
    assert.equal(saved.patchReview.items[0].kind,kind);
  }
});

test('意图解析支持电源网、选区、mil 和明确的只读边界', async () => {
  const {parseBatchIntent,createProposalStore} = await import('../src/proposals.js');
  assert.equal(parseBatchIntent('只看 VCC 线宽'),null);
  assert.equal(parseBatchIntent('不要修改，只生成修复方案').includeDfm,true);
  assert.equal(parseBatchIntent('将 +5V 加粗到 16 mil').targetTrackWidthMm,.4064);
  assert.equal(parseBatchIntent('将 +5V 加粗到 16 mil').netName,'+5V');
  assert.equal(parseBatchIntent('拓宽3V3').targetTrackWidthMm,.4);
  assert.equal(parseBatchIntent('加粗选中的走线',{selectedIds:['p'],pcbScene:{pads:[{id:'p',netName:'GND'}]}}).netName,'GND');
  const store=createProposalStore({ttlMs:0});
  const p=store.issue({paths:{newProjectDir:pro,newPcbMember:'pcb/a.epcb2'},hashes:{candidateSha256:'a'.repeat(64)},plan:{items:[]}});
  assert.throws(()=>store.validate({proposalId:p.proposalId,revision:p.revision},false),{status:409});
});

test('批量确认串联加粗与板框修复，保存最终副本并保留两段门禁证据',async t => {
  const root=await mkdtemp(path.join(repoRoot,'tmp','mixed-fix-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:3}));
  const repairs=path.join(root,'repairs');
  const base=await listen(t,createDashboardServer({repairs:createRepairStore(repairs)}));
  const source={...readOnlyFit,scenarioId:'pro-datum-rounded-repair',task:'生成修改方案，VCC_SAFE 走线加粗到 0.4 mm'};
  const proposed=await (await post(base+'/api/run-agent',source)).json();
  assert.ok(proposed.batchProposal,proposed.error);
  const {proposalId,revision,selectedItemIds}=proposed.batchProposal;
  assert.deepEqual(selectedItemIds,['track:VCC_SAFE','outline']);
  const saved=await (await post(base+'/api/studio/proposal/commit',{proposalId,revision,selectedItemIds,runLiveDrc:false})).json();
  assert.ok(saved.repairId,saved.error ?? saved.repair?.reason);
  assert.equal(saved.patchReview.items.length,2);
  assert.equal(saved.repair.stages[1].beforeSha256,saved.repair.stages[0].afterSha256);
  assert.equal(saved.repair.beforeSha256,proposed.batchProposal.sourceSha256);
  assert.equal(saved.afterAnalysis.result.status,'pass');
  assert.equal(saved.repair.patch.changedLines.length,2);
  assert.equal(saved.afterPcbScene.tracks[0].widthMm,.4);
  assert.deepEqual(await readdir(repairs),[saved.repairId]);
});
