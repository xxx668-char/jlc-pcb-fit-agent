import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createRoundedRevB } from '../../../benchmarks/pro-datum/rounded.mjs';
import { analyze, loadBoardFromPath, loadStlFromPath } from '../../core-geometry/src/index.js';
import {
  buildViolationMarkers, clearCanvasMarkers, compareDrcSnapshots, compareFormatValidation,
  countDrcViolations, createEdaCliClient, createIsolatedFormatClient, createProjectCopy, executeGatedRepair,
  highlightOnOpenCanvas, runProjectPcbDrc,
} from '../src/index.js';

const exec = promisify(execFile);
const packageDir = fileURLToPath(new URL('../', import.meta.url));
const benchmarkDir = fileURLToPath(new URL('../../../benchmarks/pro-datum/', import.meta.url));
const revA = path.join(benchmarkDir, 'RevA');
const revB = path.join(benchmarkDir, 'RevB');
const pcbMember = 'pcb/PCB1.epcb2';
const stlPath = path.join(benchmarkDir, 'housing.stl');
const fixedRules = JSON.parse(await readFile(path.join(benchmarkDir, 'fixed.json'), 'utf8'));
const holeRules = {
  ...fixedRules,
  holes: [{
    name: '安装孔', reference: 'baseline', count: 1, pcb_diameter_mm: 1,
    diameter_tolerance_mm: 0.01, position_tolerance_mm: 0.01,
  }],
};
const outlineAction = { type: 'patch-outline' };
const holeAction = { type: 'patch-hole', holeId: 'e2', targetXyMm: [0, 0] };
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const envelope = (value) => ({ ok: true, value, logs: [], durationMs: 1 });
const resultFor = (value) => ({ stdout: JSON.stringify(envelope(value)), stderr: '' });
const flag = (argv, name) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;
// Supply the native session inventory independently of the command assertions.
function mockSessionClient({ execRunner, ...options }) {
  const rows = new Map();
  return createEdaCliClient({ ...options, async execRunner(exe, argv, opts) {
    if (argv[1] === 'list') return resultFor([...rows.values()]);
    let result;
    try { result = await execRunner(exe, argv, opts); }
    catch (error) { result = error; throw error; }
    finally {
      if (argv[0] === 'open' && result?.stdout) {
        const row = JSON.parse(result.stdout).value;
        if (row) rows.set(row.sessionId, { origin: 'cli', path: flag(argv, '--path'),
          headless: flag(argv, '--headless') === 'true', ...row });
      }
    }
    if (argv[1] === 'close') rows.delete(flag(argv, '--session'));
    return result;
  } });
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

async function temp(t) {
  const directory = await mkdtemp(path.join(packageDir, '.eda-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function snapshot(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(directory, file), sha256(await readFile(file))];
  })));
}

function formatValue(problems = [], maxProblems = problems.length) {
  const summary = { error: 0, warning: 0, info: 0 };
  for (const problem of problems) summary[problem.severity]++;
  return { ok: summary.error === 0, summary, problems: problems.slice(0, maxProblems) };
}

const validation = (problems) => {
  const { ok: valueOk, summary, problems: found } = formatValue(problems);
  return { ok: true, valueOk, summary, problems: found };
};

function problem(id, severity = 'error', overrides = {}) {
  return {
    severity, code: 'SCHEMA_REQUIRED', message: 'Missing required field', type: 'PREFERENCE',
    id, field: 'theme', docUuid: 'pcb-id', fileLine: 9, offset: 600, ...overrides,
  };
}

async function evalInvoke(argv, eda, { setTimer = setTimeout, date = Date } = {}) {
  const filename = flag(argv, '--code-file');
  assert.equal(argv.includes('--code'), false);
  assert.ok(filename);
  assert.ok(Number(flag(argv, '--timeout')) > 0);
  const source = await readFile(filename, 'utf8');
  const args = flag(argv, '--args');
  return new AsyncFunction('eda', '__CLI__', 'setTimeout', 'Date', source)(
    eda, { args: args === undefined ? undefined : JSON.parse(args) }, setTimer, date,
  );
}

test('DRC 递归统计所有受支持的分组和字符串叶子', () => {
  const literal = { id: 'pad-9', message: 'Unconnected', children: null };
  const details = [
    { title: 'Spacing', children: [
      { name: 'Top', items: [{ errors: [{ list: [{ violations: ['track-1', 'track-2'] }] }] }] },
      { name: 'Bottom', children: [] },
    ] },
    { category: 'Connections', list: [literal] },
  ];
  const counted = countDrcViolations(details);
  assert.equal(counted.categoryCount, 2);
  assert.equal(counted.totalViolations, 3);
  assert.deepEqual(counted.categories, [{ name: 'Spacing', totalViolations: 2 }, { name: 'Connections', totalViolations: 1 }]);
  assert.deepEqual(counted.items, ['track-1', 'track-2', literal]);
  assert.equal(new Set(counted.signatures).size, 3);
  assert.equal(countDrcViolations([]).totalViolations, 0);
  assert.throws(() => countDrcViolations(false), /group array/);
});

test('DRC 按重复次数比较签名，阻止等量替换和布尔结果退化', () => {
  const snap = (items, passed = false) => ({ passed, ...countDrcViolations([{ name: 'Spacing', items }]) });
  const item = { id: 'p1', message: 'Legacy spacing' };
  const reordered = { message: 'Legacy spacing', id: 'p1' };
  const before = snap([item, 'duplicate', 'duplicate']);
  assert.deepEqual(compareDrcSnapshots(before, snap(['duplicate', reordered])), {
    passed: true, beforeTotal: 3, afterTotal: 2, addedCount: 0, removedCount: 1, addedSignatures: [],
  });
  const replacement = compareDrcSnapshots(before, snap([item, 'duplicate', 'new']));
  assert.equal(replacement.passed, false);
  assert.equal(replacement.addedCount, 1);
  assert.equal(replacement.removedCount, 1);
  assert.equal(compareDrcSnapshots(before, snap([item, 'duplicate', 'duplicate', 'duplicate'])).addedCount, 1);
  assert.equal(compareDrcSnapshots(snap([], true), snap([])).passed, false);
});

test('格式基线忽略旧记录的位置变化，拦截新增错误、警告和修补记录信息', () => {
  const preference = problem('PREFERENCE');
  const primitive = problem('PRIMITIVE', 'warning', { type: 'PRIMITIVE', field: 'zIndex' });
  const before = validation([preference, primitive]);
  const moved = { ...preference, fileLine: 10, offset: 640 };
  const info = problem('another', 'info');
  assert.equal(compareFormatValidation(before, validation([primitive, moved, info]), ['e1']).passed, true);
  for (const [severity, property] of [['error', 'addedErrors'], ['warning', 'addedWarnings']]) {
    const extra = problem('new-record', severity);
    const comparison = compareFormatValidation(before, validation([moved, primitive, extra]), ['e1']);
    assert.equal(comparison.passed, false);
    assert.deepEqual(comparison[property], [extra]);
  }
  const touched = problem('e1', 'info');
  const unchanged = validation([touched]);
  const gate = compareFormatValidation(unchanged, unchanged, ['e1']);
  assert.equal(gate.passed, false);
  assert.deepEqual(gate.patchedProblems, [touched]);
  assert.equal(compareFormatValidation(before, validation([primitive, moved, moved])).addedErrors.length, 1);
});

test('格式对比拒绝传输失败、截断明细及不一致的嵌套状态', () => {
  const valid = validation([]);
  assert.match(compareFormatValidation(valid, { ok: false, error: { message: 'unavailable' } }).reason, /unavailable/);
  const truncated = { ...valid, valueOk: false, summary: { error: 3, warning: 0, info: 0 } };
  assert.match(compareFormatValidation(truncated, valid).reason, /missing problem details/);
  assert.match(compareFormatValidation(valid, { ...valid, valueOk: false }).reason, /nested result/);
});

test('检测显式执行器和 JLCEDA_CLI，CLI 查询返回原始包络', async (t) => {
  const directory = await temp(t);
  const override = path.join(directory, process.platform === 'win32' ? 'override.exe' : 'override');
  await writeFile(override, '', { mode: 0o755 });
  const previous = process.env.JLCEDA_CLI;
  process.env.JLCEDA_CLI = override;
  t.after(() => {
    if (previous === undefined) delete process.env.JLCEDA_CLI;
    else process.env.JLCEDA_CLI = previous;
  });
  assert.equal(createEdaCliClient().detectExecutable(), override);
  const queries = new Map([
    ['doctor', { connected: true }],
    ['mode query', { mode: 'OFFLINE' }],
    ['session list', [{ sessionId: 'user', origin: 'user' }]],
  ]);
  const client = createEdaCliClient({ executable: 'offline-fake', execRunner: async (exe, argv) => {
    assert.equal(exe, 'offline-fake');
    assert.ok(queries.has(argv.join(' ')));
    return resultFor(queries.get(argv.join(' ')));
  } });
  assert.equal(client.detectExecutable(), 'offline-fake');
  assert.deepEqual(await client.doctor(), envelope({ connected: true }));
  assert.deepEqual((await client.modeQuery()).value, { mode: 'OFFLINE' });
  assert.equal((await client.sessionList()).value[0].origin, 'user');
});

test('formatValidate 保留外层、内层、汇总、问题以及完整原始结果', async () => {
  const legacy = problem('PRIMITIVE');
  const value = formatValue([legacy]);
  const client = createEdaCliClient({ executable: 'fake', execRunner: async (exe, argv) => {
    assert.deepEqual(argv, ['format', 'validate', '--file', path.join(revB, pcbMember),
      '--lenient', 'true', '--max-problems', '5']);
    return resultFor(value);
  } });
  assert.deepEqual(await client.formatValidate(path.join(revB, pcbMember), { lenient: true, maxProblems: 5 }), {
    ok: true, valueOk: false, summary: value.summary, problems: [legacy], raw: envelope(value),
  });
});

test('invoke 使用 code-file 传递超过 32KB 的脚本，成功和失败后均清理', async (t) => {
  const directory = await temp(t);
  let filename;
  let call = 0;
  const client = createEdaCliClient({ executable: 'fake', tempDir: directory, execRunner: async (exe, argv) => {
    filename = flag(argv, '--code-file');
    assert.equal(flag(argv, '--session'), 'session-1');
    if (++call === 1) {
      assert.ok((await readFile(filename)).length > 32000);
      return resultFor(await evalInvoke(argv, {}));
    }
    const raw = { ok: false, error: { code: 'REQUEST_TIMEOUT', message: 'Test timeout' } };
    throw Object.assign(new Error('Exited'), { stdout: JSON.stringify(raw) });
  } });
  const value = await client.invoke('session-1', '/*' + 'x'.repeat(40000) + '*/\nreturn __CLI__.args;', { args: { x: 1 } });
  assert.deepEqual(value, { x: 1 });
  assert.equal(existsSync(filename), false);
  await assert.rejects(client.invoke('session-1', 'return null;'), { code: 'REQUEST_TIMEOUT' });
  assert.equal(existsSync(filename), false);
  assert.deepEqual(await readdir(directory), []);
});

test('open 轮询工程挂载，取得 UUID 后等待工程树就绪', async (t) => {
  const directory = await temp(t);
  const observed = [];
  let calls = 0;
  let now = 0;
  const project = { uuid: 'mounted-project', name: 'test' };
  const pcbs = [{ uuid: 'pcb-1', name: 'PCB1' }];
  const client = mockSessionClient({ executable: 'fake', tempDir: directory, execRunner: async (exe, argv) => {
    if (argv[0] === 'open') return resultFor({ sessionId: 'one' });
    if (argv[0] === 'session') {
      assert.deepEqual(argv, ['session', 'close', '--session', 'one', '--destroy']);
      return resultFor({ status: 'closed' });
    }
    return resultFor(await evalInvoke(argv, {
      dmt_Project: {
        async getCurrentProjectInfo() {
          observed.push('get');
          return [null, undefined, project][calls++];
        },
        async waitForReady(uuid, timeoutMs) {
          observed.push(['ready', uuid, timeoutMs]);
          return true;
        },
      },
      dmt_Pcb: { async getAllPcbsInfo() { observed.push('pcbs'); return pcbs; } },
    }, {
      setTimer(callback, ms) { observed.push(['sleep', ms]); now += ms; callback(); },
      date: { now: () => now },
    }));
  } });
  assert.deepEqual(await client.openProject(path.join(revB, 'RevB.eprj3')), {
    sessionId: 'one', headless: true, project, pcbs,
  });
  await client.closeSession('one');
  assert.deepEqual(observed, ['get', ['sleep', 500], 'get', ['sleep', 500], 'get',
    ['ready', 'mounted-project', 15000], 'pcbs']);
});

test('visible cold start retries only the read-only readiness check once, on the original session', async (t) => {
  const directory = await temp(t);
  for (const recover of [true, false]) {
    const calls = [];
    const client = mockSessionClient({ executable: 'fake', tempDir: directory, execRunner: async (_, argv) => {
      calls.push(argv[0]);
      if (argv[0] === 'open') return resultFor({ sessionId: 'test-cold', origin: 'cli' });
      assert.equal(flag(argv, '--session'), 'test-cold');
      if (argv[0] === 'session') {
        assert.equal(argv[1], 'close');
        assert.equal(argv.at(-1), '--destroy');
        return resultFor({ status: 'closed' });
      }
      assert.match(await readFile(flag(argv, '--code-file'), 'utf8'), /dmt_Project.waitForReady/);
      if (recover && calls.length === 3) return resultFor({ ready: true, project: { uuid: 'p1' }, pcbs: [] });
      return { stdout: JSON.stringify({ ok: false, error: { code: 'REQUEST_TIMEOUT', message: 'Test timeout' } }) };
    } });
    await assert.rejects(client.openProject('test.eprj3', { headless: false }), /禁止/);
    const opening = client.openProject('test.eprj3', { headless: true, mountTimeoutMs: 0 });
    if (recover) assert.equal((await opening).project.uuid, 'p1');
    else await assert.rejects(opening, { code: 'REQUEST_TIMEOUT' });
    await client.closeOwnedSessions();
    assert.deepEqual(calls, ['open', 'invoke', 'invoke', 'session']);
  }
});

test('拒绝可见回退和关闭用户会话，无头挂载超时清理本次会话', async (t) => {
  const directory = await temp(t);
  const events = [];
  const client = mockSessionClient({ executable: 'fake', tempDir: directory, execRunner: async (exe, argv) => {
    if (argv[0] === 'open') {
      const mode = flag(argv, '--headless');
      events.push('open:' + mode);
      return resultFor({ sessionId: mode === 'true' ? 'hidden' : 'visible' });
    }
    const session = flag(argv, '--session');
    if (argv[0] === 'session' && argv[1] === 'list') return resultFor({ sessions: [{ sessionId: 'user-1', origin: 'user' }] });
    if (argv[0] === 'session' && argv[1] === 'close') {
      assert.equal(argv.at(-1), '--destroy');
      events.push('close:' + session);
      return resultFor({ status: 'closed' });
    }
    events.push('invoke:' + session);
    return resultFor(await evalInvoke(argv, {
      dmt_Project: {
        async getCurrentProjectInfo() { return session === 'hidden' ? null : { uuid: 'p1' }; },
        async waitForReady() { return true; },
      },
      dmt_Pcb: { async getAllPcbsInfo() { return []; } },
    }));
  } });
  await assert.rejects(client.openProject(path.join(revB, 'RevB.eprj3'), { fallbackToVisible:true }), /禁止/);
  await assert.rejects(client.closeSession('user-1'), /without CLI origin/);
  assert.deepEqual(events, []);
  await assert.rejects(client.openProject(path.join(revB, 'RevB.eprj3'), { mountTimeoutMs: 0 }), /project mount/);
  assert.deepEqual(events, ['open:true', 'invoke:hidden', 'close:hidden']);
});

test('后台挂载延迟只重探测一次，随后限一次后台重建，清理仅限本次会话',async t=>{
 const directory=await temp(t);
 for(const readyAt of [2,3,Infinity]){
  const events=[];let attempts=0,probes=0;
  const client=mockSessionClient({executable:'fake',tempDir:directory,execRunner:async(exe,argv)=>{
   if(argv[0]==='open'){
    assert.equal(flag(argv,'--headless'),'true');events.push('open');
    return resultFor({sessionId:'hidden'+(++attempts),origin:'cli'});
   }
   assert.equal(flag(argv,'--session'),'hidden'+attempts);
   if(argv[0]==='session'){
    assert.equal(argv[1],'close');events.push('close');return resultFor({status:'closed'});
   }
   assert.equal(argv[0],'invoke');events.push('probe');
   assert.match(await readFile(flag(argv,'--code-file'),'utf8'),/dmt_Project.waitForReady/);
   return resultFor(++probes>=readyAt?{ready:true,project:{uuid:'demo'},pcbs:[]}:{ready:false,phase:'mount'});
  }});
  const p=client.openProject('test.eprj3');
  if(readyAt===Infinity)await assert.rejects(p,/project mount/);
  else assert.equal((await p).headless,true);
  await client.closeOwnedSessions();
  const cycle=['open','probe','probe','close'];
  assert.deepEqual(events,readyAt===2?cycle:[...cycle,...(readyAt===3?['open','probe','close']:cycle)]);
 }
});

test('open 返回用户会话时不执行 invoke 或 destroy', async () => {
  const client = mockSessionClient({ executable: 'fake', execRunner: async (exe, argv) => {
    assert.equal(argv[0], 'open');
    return resultFor({ sessionId: 'open-user', origin: 'user' });
  } });
  await assert.rejects(client.openProject('project.eprj3'), /user session open-user/);
});

async function mockRepair(t, { problems = () => [], drcDetails = () => [], docReady = true } = {}) {
  const workDir = await temp(t);
  const formatCalls = [];
  const docCalls = [];
  const drcCalls = [];
  const closed = [];
  const sessions = new Map();
  let lastSession = 0;
  t.after(() => assert.equal(sessions.size, 0));
  const client = mockSessionClient({
    executable: 'mock-native', tempDir: workDir,
    execRunner: async (exe, argv) => {
      if (argv[0] === 'format') {
        const filename = flag(argv, '--file');
        const bytes = await readFile(filename);
        const maxProblems = Number(flag(argv, '--max-problems'));
        assert.ok(!path.relative(workDir, filename).startsWith('..' + path.sep));
        formatCalls.push({ sha: sha256(bytes), maxProblems });
        return resultFor(formatValue(problems(formatCalls.length - 1), maxProblems));
      }
      if (argv[0] === 'open') {
        const sessionId = String(++lastSession);
        const filename = flag(argv, '--path');
        const directory = path.join(path.dirname(filename), 'pcb');
        const files = (await readdir(directory, { recursive: true })).filter((name) => name.endsWith('.epcb2')).sort();
        const boards = await Promise.all(files.map((name) => loadBoardFromPath(path.join(directory, name))));
        sessions.set(sessionId, boards.map(({ id, label }) => ({ uuid: id, name: label })));
        return resultFor({ sessionId });
      }
      const sessionId = flag(argv, '--session');
      if (argv[0] === 'session' && argv[1] === 'close') {
        assert.equal(argv.at(-1), '--destroy');
        assert.equal(sessions.delete(sessionId), true);
        closed.push(sessionId);
        return resultFor({ status: 'closed' });
      }
      assert.equal(argv[0], 'invoke');
      const pcbs = sessions.get(sessionId);
      assert.ok(pcbs);
      let ready = false;
      const eda = {
        dmt_Project: {
          async getCurrentProjectInfo() { return { uuid: 'project-copy' }; },
          async waitForReady(uuid) { assert.equal(uuid, 'project-copy'); return true; },
        },
        dmt_Pcb: { async getAllPcbsInfo() { return pcbs; } },
        dmt_EditorControl: {
          async openDocument(uuid) {
            assert.ok(pcbs.some((pcb) => pcb.uuid === uuid));
            docCalls.push(['open', uuid]);
            return 'tab-' + uuid;
          },
          async waitForDocumentReady(tabId) {
            docCalls.push(['ready', tabId]);
            ready = docReady;
            return ready;
          },
        },
        pcb_Drc: {
          async check(strict, ui, verbose) {
            assert.equal(ready, true);
            assert.equal(strict, true);
            assert.equal(ui, false);
            drcCalls.push([sessionId, verbose]);
            const details = drcDetails(Number(sessionId) - 1);
            return verbose ? details : details.length === 0;
          },
        },
      };
      return resultFor(await evalInvoke(argv, eda));
    },
  });
  return { client, workDir, formatCalls, docCalls, drcCalls, closed };
}

const repair = (mock, overrides = {}) => executeGatedRepair({
  baselinePath: revA, candidateProjectDir: revB, stlPath, rules: fixedRules, action: outlineAction,
  client: mock.client, workDir: mock.workDir, ...overrides,
});

async function assertRollback(result, failedGate, originalBytes) {
  assert.equal(result.status, 'rolled_back', JSON.stringify(result.gates));
  assert.equal(result.ok, true);
  assert.equal(result.committed, false);
  assert.equal(result.rolledBack, true);
  assert.deepEqual(result.failedGates, [failedGate]);
  assert.equal(result.restoredSha256, result.beforeSha256);
  assert.equal(result.beforeSha256, sha256(originalBytes));
  assert.deepEqual(await readFile(result.copyPcbPath), originalBytes);
  assert.ok((await readdir(path.dirname(result.copyPcbPath))).every((entry) => !entry.startsWith('.eda-stage-')));
}

async function offsetHole(copy) {
  const before = await readFile(copy.pcbPath, 'utf8');
  const after = before.replace('"centerX":0', `"centerX":${0.5 / 0.0254}`);
  assert.notEqual(after, before);
  await writeFile(copy.pcbPath, after);
}

function appendCopper(source, id, netName, x) {
  const header = JSON.stringify({ type: 'POLY', id, ticket: 99 });
  const payload = JSON.stringify({ layerId: 1, netName, width: 0.2 / 0.0254,
    path: [x / 0.0254, -0.5 / 0.0254, 'L', x / 0.0254, 0.5 / 0.0254] });
  return source.trimEnd() + '\n' + header + '||' + payload + '|\n';
}

test('完整复制工程子目录，选择 PCB，并拒绝写入源目录或已有副本', async (t) => {
  const directory = await temp(t);
  const input = await createProjectCopy(revB, path.join(directory, 'input'));
  const assets = path.join(input.copyDir, 'assets', 'nested');
  await mkdir(assets, { recursive: true });
  await writeFile(path.join(assets, 'model.bin'), Buffer.from([0, 1, 255]));
  const expected = await snapshot(input.copyDir);
  const copy = await createProjectCopy(input.copyDir, path.join(directory, 'outputs', 'copy'));
  assert.deepEqual(await snapshot(copy.copyDir), expected);
  assert.equal(copy.pcbMember, pcbMember);
  assert.equal(copy.beforeSha256, sha256(await readFile(input.pcbPath)));
  assert.equal(path.basename(copy.manifestPath), 'RevB.eprj3');
  await assert.rejects(createProjectCopy(input.copyDir, path.join(input.copyDir, 'forbidden')), /outside the source/);
  await assert.rejects(createProjectCopy(revA, copy.copyDir), { code: 'EEXIST' });
  assert.deepEqual(await snapshot(input.copyDir), expected);
  assert.deepEqual(await snapshot(copy.copyDir), expected);
});

test('原生 DRC 按名称选板，并在选板或文档就绪失败时关闭会话', async (t) => {
  const mock = await mockRepair(t);
  const fixture = await createProjectCopy(revB, path.join(mock.workDir, 'input'));
  const source = (await readFile(path.join(revA, pcbMember), 'utf8')).replace('"title":"PCB1"', '"title":"辅助板"');
  await writeFile(path.join(fixture.copyDir, 'pcb', 'A-other.epcb2'), source);
  await assert.rejects(runProjectPcbDrc(mock.client, fixture.manifestPath, { headless: false }), /后台/);
  const result = await runProjectPcbDrc(mock.client, fixture.manifestPath, { pcbName: 'PCB1' });
  assert.equal(result.passed, true);
  assert.equal(result.totalViolations, 0);
  assert.equal(result.pcb.name, 'PCB1');
  assert.equal(result.headless, true);
  assert.deepEqual(mock.docCalls, [['open', result.pcb.uuid], ['ready', 'tab-' + result.pcb.uuid]]);
  assert.deepEqual(mock.drcCalls, [['1', false], ['1', true]]);
  await assert.rejects(runProjectPcbDrc(mock.client, fixture.manifestPath, { pcbName: 'missing' }), /PCB not found/);
  assert.deepEqual(mock.closed, ['1', '2']);

  const late = await mockRepair(t, { docReady: false });
  await assert.rejects(runProjectPcbDrc(late.client, fixture.manifestPath), /not ready/);
  assert.deepEqual(late.closed, ['1']);
  assert.deepEqual(late.drcCalls, []);
});

test('RevB 安全内缩通过三重门禁，历史格式问题保留且源工程哈希不变', async (t) => {
  const original = await snapshot(revB);
  const mock = await mockRepair(t, {
    problems: () => [problem('PREFERENCE')],
    drcDetails: () => [{ name: 'Existing', items: ['known'] }],
  });
  const result = await repair(mock);
  assert.equal(result.status, 'repaired', JSON.stringify(result.gates));
  assert.equal(result.committed, true);
  assert.equal(result.rolledBack, false);
  assert.equal(result.beforeAnalyze.result.status, 'fail');
  assert.equal(result.afterAnalyze.result.status, 'pass');
  assert.deepEqual(result.gates.precheck.patchedRecordIds, ['e1']);
  assert.equal(result.gates.format.passed, true);
  assert.equal(result.gates.geometry.passed, true);
  assert.equal(result.gates.drc.passed, true);
  assert.equal(result.gates.drc.beforeTotal, 1);
  assert.deepEqual(mock.formatCalls.map(({ sha }) => sha), [result.beforeSha256, result.afterSha256]);
  assert.notEqual(result.afterSha256, result.beforeSha256);
  assert.equal(sha256(await readFile(result.copyPcbPath)), result.afterSha256);
  assert.deepEqual(mock.closed, ['1', '2']);
  assert.deepEqual(await snapshot(revB), original);
});

test('修复指定工程成员的偏移安装孔，原生 DRC 检查同一个 PCB', async (t) => {
  const mock = await mockRepair(t);
  const input = await createProjectCopy(revA, path.join(mock.workDir, 'input'));
  await offsetHole(input);
  await mkdir(path.join(input.copyDir, 'pcb', 'nested'));
  const wanted = path.join(input.copyDir, 'pcb', 'nested', 'Offset.epcb2');
  const uuid = '1234567890abcdef';
  const source = (await readFile(input.pcbPath, 'utf8')).replace('771be2b8be04436a', uuid);
  await writeFile(wanted, source);
  const result = await repair(mock, { candidateProjectDir: input.copyDir, candidatePcbMember: 'pcb\\nested\\Offset.epcb2',
    rules: holeRules, action: holeAction });
  assert.equal(result.status, 'repaired', JSON.stringify(result.gates));
  assert.equal(path.basename(result.copyPcbPath), 'Offset.epcb2');
  assert.equal(result.beforeAnalyze.result.hole_checks[0].measurements[0].offset_mm, 0.5);
  assert.equal(result.afterAnalyze.result.hole_checks[0].measurements[0].offset_mm, 0);
  assert.deepEqual(result.gates.precheck.patchedRecordIds, ['e2']);
  assert.deepEqual(mock.docCalls.filter(([action]) => action === 'open'), [['open', uuid], ['open', uuid]]);
  assert.equal(await readFile(wanted, 'utf8'), source);
});

test('SIG_EDGE 内缩和 VCC 移孔冲突均在预检拦截，副本 PCB 未改动', async (t) => {
  for (const { source, net, x, rules, action } of [
    { source: revB, net: 'SIG_EDGE', x: 5.35, rules: fixedRules, action: outlineAction },
    { source: revA, net: 'VCC', x: 0.75, rules: holeRules, action: holeAction },
  ]) {
    await t.test(net, async (t) => {
      const mock = await mockRepair(t);
      const input = await createProjectCopy(source, path.join(mock.workDir, 'input'));
      if (source === revA) await offsetHole(input);
      const bytes = appendCopper(await readFile(input.pcbPath, 'utf8'), 'conflict', net, x);
      await writeFile(input.pcbPath, bytes);
      const result = await repair(mock, { candidateProjectDir: input.copyDir, rules, action });
      assert.equal(result.status, 'blocked');
      assert.equal(result.committed, false);
      assert.equal(result.rolledBack, false);
      assert.equal(result.gates.precheck.passed, false);
      assert.equal(result.afterSha256, result.beforeSha256);
      assert.match(result.reason, /净距/);
      assert.equal(result.conflicts[0].id, 'conflict');
      assert.equal(result.conflicts[0].netName, net);
      assert.ok(result.conflicts[0].distance_mm < 0.3);
      assert.equal(await readFile(result.copyPcbPath, 'utf8'), bytes);
      assert.equal(mock.formatCalls.length, 1);
      assert.deepEqual(mock.closed, ['1']);
    });
  }
});

test('Gate 1 新增格式错误时立即回滚，保留原始字节并跳过改后 DRC', async (t) => {
  const mock = await mockRepair(t, { problems: (index) => index === 0 ? [] : [problem('e1')] });
  const original = await readFile(path.join(revB, pcbMember));
  const result = await repair(mock);
  await assertRollback(result, 'format', original);
  assert.equal(result.gates.format.addedErrors.length, 1);
  assert.equal(result.gates.format.patchedProblems.length, 1);
  assert.notEqual(mock.formatCalls[1].sha, result.beforeSha256);
  assert.equal(result.afterAnalyze, undefined);
  assert.deepEqual(mock.closed, ['1']);
});

test('格式调用抛异常时原子恢复 BOM 与 CRLF，跳过 DRC 时给出显式状态', async (t) => {
  const mock = await mockRepair(t, { problems(index) { if (index) throw new Error('validator crashed'); return []; } });
  const input = await createProjectCopy(revB, path.join(mock.workDir, 'input'));
  const original = Buffer.from('\uFEFF' + (await readFile(input.pcbPath, 'utf8')).replace(/\r?\n/g, '\r\n'));
  await writeFile(input.pcbPath, original);
  const result = await repair(mock, { candidateProjectDir: input.copyDir, runLiveDrc: false });
  await assertRollback(result, 'format', original);
  assert.match(result.gates.format.error, /validator crashed/);
  assert.deepEqual(result.gates.drc, { skipped: true, passed: true });
  assert.equal(mock.closed.length, 0);
});

test('格式汇总超过明细上限时自动取得完整的基线和改后结果', async (t) => {
  const historical = Array.from({ length: 201 }, (_, i) => problem('pref-' + i));
  const mock = await mockRepair(t, { problems: () => historical });
  const result = await repair(mock, { runLiveDrc: false });
  assert.equal(result.status, 'repaired', JSON.stringify(result.gates));
  assert.equal(result.gates.format.afterSummary.error, 201);
  assert.deepEqual(mock.formatCalls.map(({ maxProblems }) => maxProblems), [200, 201, 200, 201]);
});

test('Gate 2 锁网变更拦截几何已通过的内缩，副本恢复原字节', async (t) => {
  const mock = await mockRepair(t);
  const oldCopy = await createProjectCopy(revA, path.join(mock.workDir, 'old'));
  const newCopy = await createProjectCopy(revB, path.join(mock.workDir, 'new'));
  async function addNet(copy, net) {
    const attr = JSON.stringify({ type: 'ATTR', id: 'reference', ticket: 6 }) + '||' +
      JSON.stringify({ parentId: 'u', key: 'Designator', value: 'U1' }) + '|\n';
    const pad = JSON.stringify({ type: 'PAD_NET', id: JSON.stringify(['PAD_NET', 'u', '1']), ticket: 7 }) + '||' +
      JSON.stringify({ padNet: net }) + '|\n';
    await writeFile(copy.pcbPath, (await readFile(copy.pcbPath, 'utf8')).trimEnd() + '\n' + attr + pad);
  }
  await addNet(oldCopy, 'GND');
  await addNet(newCopy, 'VCC');
  const result = await repair(mock, { baselinePath: oldCopy.copyDir, candidateProjectDir: newCopy.copyDir,
    rules: { ...fixedRules, lock_professional_pad_nets: true } });
  await assertRollback(result, 'geometry', await readFile(newCopy.pcbPath));
  assert.equal(result.afterAnalyze.result.cavity_checks[0].candidate.status, 'pass');
  assert.deepEqual(result.gates.geometry.padNetChanges, [{ pin: 'U1.1', before: 'GND', after: 'VCC' }]);
  assert.deepEqual(mock.closed, ['1']);
});

test('Gate 3 新增 PCB_Drc 叶子违例时原子回滚并清理两次会话', async (t) => {
  const mock = await mockRepair(t, {
    drcDetails: (index) => index === 0 ? [] : [{ name: 'Spacing', children: [{ violations: ['p1 near p2', 'p3 near p4'] }] }],
  });
  const original = await readFile(path.join(revB, pcbMember));
  const result = await repair(mock);
  await assertRollback(result, 'drc', original);
  assert.equal(result.gates.format.passed, true);
  assert.equal(result.gates.geometry.passed, true);
  assert.equal(result.gates.drc.afterTotal, 2);
  assert.equal(result.gates.drc.addedCount, 2);
  assert.deepEqual(mock.closed, ['1', '2']);
});

test('标记把装配坐标逆变换到原始 mil，铜距坐标直接换算', () => {
  const placement = { case_origin_mm: [10, -10], rotation_deg: 90, flip_y: true };
  const acceptanceResult = {
    hole_checks: [{ name: 'H1', pcb_diameter_mm: 1.27, measurements: [
      { status: 'fail', target_xy_mm: [12.54, -8.73], candidate_xy_mm: [11.27, -7.46],
        nearest_candidate_id: 'e2', offset_mm: 1.8 },
      { status: 'pass', target_xy_mm: [0, 0] },
    ] }],
  };
  const conflicts = [{ id: 'c1', center_mm: [2.54, -1.27], distance_mm: 0.2, netName: 'VCC' },
    { id: 'c2', xy_mm: [1.27, 0] }];
  const result = buildViolationMarkers({ acceptanceResult, conflicts, placement, candidateOriginMm: [1.27, 2.54] });
  const rounded = (marker) => Object.fromEntries(Object.entries(marker)
    .map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v]));
  assert.deepEqual(result.markers.map(rounded), [
    { type: 'circle', x: 100, y: 200, r: 25 },
    { type: 'point', x: 150, y: 150 },
    { type: 'circle', x: 100, y: -50, r: 11.811024 },
    { type: 'circle', x: 50, y: 0, r: 11.811024 },
  ]);
  assert.deepEqual(result.metadata.map(({ kind, markerIndex }) => [kind, markerIndex]), [
    ['hole-target', 0], ['hole-candidate', 1], ['copper-conflict', 2], ['copper-conflict', 3],
  ]);
});

test('真实几何验收的 RevB 越界生成原始画布矩形', async () => {
  const acceptanceResult = await analyze(await loadBoardFromPath(revA), await loadBoardFromPath(revB),
    await loadStlFromPath(stlPath), fixedRules);
  const { markers, metadata } = buildViolationMarkers({ acceptanceResult });
  assert.equal(markers.length, 1);
  assert.equal(markers[0].type, 'rectangle');
  assert.ok(Math.abs(markers[0].right - 216.53543307) < 1e-7);
  assert.ok(markers[0].top > markers[0].bottom);
  assert.equal(metadata[0].outside_area_mm2, 0.4);
  assert.equal(metadata[0].location, 'outline-bounds');
  const summaryOnly = buildViolationMarkers({ acceptanceResult: acceptanceResult.result });
  assert.deepEqual(summaryOnly.markers, [{ type: 'point', x: 0, y: 0 }]);
  assert.equal(summaryOnly.metadata[0].location, 'pcb-datum');
});

test('标记只调用打开、等待和画布 API，支持直接指定已有标签及清理', async (t) => {
  const directory = await temp(t);
  const observed = [];
  const shapes = [{ type: 'point', x: 50, y: -10 }];
  const editor = {
    async openDocument(uuid) { observed.push(['open', uuid]); return 'new-tab'; },
    async waitForDocumentReady(tabId, ms) { observed.push(['ready', tabId, ms]); return true; },
    async removeIndicatorMarkers(tabId) { observed.push(['remove', tabId]); return true; },
    async generateIndicatorMarkers(...args) { observed.push(['generate', ...args]); return true; },
  };
  const client = createEdaCliClient({ executable: 'fake', tempDir: directory, execRunner: async (exe, argv) => {
    assert.equal(argv[0], 'invoke');
    assert.equal(flag(argv, '--session'), 'user-session');
    return resultFor(await evalInvoke(argv, { dmt_EditorControl: editor }));
  } });
  assert.deepEqual(await highlightOnOpenCanvas(client, 'user-session', shapes, { pcbUuid: 'pcb' }),
    { marked: true, cleared: true, tabId: 'new-tab' });
  const color = { r: 12, g: 34, b: 56, alpha: 0.5 };
  assert.deepEqual(await highlightOnOpenCanvas(client, 'user-session', shapes, {
    pcbUuid: 'already-open', tabId: 'tab', color, lineWidth: 3, zoom: false, clearFirst: false,
  }), { marked: true, cleared: false, tabId: 'tab' });
  assert.deepEqual(await clearCanvasMarkers(client, 'user-session'), { cleared: true, tabId: null });
  assert.deepEqual(await clearCanvasMarkers(client, 'user-session', { tabId: 'tab' }), { cleared: true, tabId: 'tab' });
  assert.deepEqual(observed, [
    ['open', 'pcb'], ['ready', 'new-tab', 15000], ['remove', 'new-tab'],
    ['generate', shapes, { r: 255, g: 60, b: 60, alpha: 1 }, 2, true, 'new-tab'],
    ['generate', shapes, color, 3, false, 'tab'], ['remove', undefined], ['remove', 'tab'],
  ]);
});

test('JSON CLI 对参数错误给出结构化结果和非零退出码', async () => {
  const script = path.join(packageDir, 'src', 'cli.js');
  await assert.rejects(exec(process.execPath, [script, 'drc', '--project', 'sample.eprj3', '--headless', 'maybe']), (error) => {
    assert.equal(error.code, 1);
    assert.deepEqual(JSON.parse(error.stdout), { ok: false, command: 'drc', error: '--headless must be true or false' });
    return true;
  });
  await assert.rejects(exec(process.execPath, [script, 'gated-repair', '--old', 'old', '--new-project', 'unavailable',
    '--stl', 'case.stl', '--rules', '{}', '--action', 'patch-hole', '--hole-id', 'e2',
    '--target-x', '-0.25', '--target-y', '0', '--skip-drc']), (error) => {
    assert.match(JSON.parse(error.stdout).error, /ENOENT/);
    return true;
  });
});

const installedCli = createEdaCliClient().detectExecutable();
test('真机 lceda-pro RevB 内缩端到端通过 0 Error 格式门禁', {
  skip: installedCli ? false : '本机未检测到 JLCEDA Pro / EasyEDA Pro CLI',
}, async (t) => {
  const workDir = await temp(t);
  const original = await snapshot(revB);
  const client = await createIsolatedFormatClient(installedCli, workDir);
  t.diagnostic(installedCli + ' ' + (client.version ?? ''));
  const result = await repair({ client, workDir }, { runLiveDrc: false });
  assert.equal(result.status, 'repaired', JSON.stringify(result.gates));
  assert.equal(result.committed, true);
  assert.equal(result.gates.format.passed, true);
  assert.equal(result.gates.format.afterSummary.error, 0);
  assert.equal(result.gates.format.afterSummary.warning, 0);
  assert.deepEqual(result.gates.drc, { skipped: true, passed: true });
  assert.equal(result.afterAnalyze.result.status, 'pass');
  assert.deepEqual(await snapshot(revB), original);
});

test('圆角 RevB 仅修改隔离副本 e1，格式与几何门禁提交后两份源工程 SHA-256 不变', async (t) => {
  const workDir = await temp(t);
  const original = await snapshot(revB);
  const candidateProjectDir = await createRoundedRevB(revB, path.join(workDir, 'rounded'));
  const source = await snapshot(candidateProjectDir);
  const client = installedCli ? await createIsolatedFormatClient(installedCli, workDir)
    : { async formatValidate() { return validation([]); } };
  const result = await repair({ client, workDir }, { candidateProjectDir, runLiveDrc: false });
  assert.equal(result.status, 'repaired', JSON.stringify(result.gates));
  assert.equal(result.committed, true);
  assert.equal(result.beforeAnalyze.result.status, 'fail');
  assert.equal(result.afterAnalyze.result.status, 'pass');
  assert.equal(result.patch.outline_kind, 'polygon');
  assert.deepEqual(result.gates.precheck.patchedRecordIds, ['e1']);
  assert.equal(result.gates.format.afterSummary.error, 0);
  assert.equal(result.gates.format.afterSummary.warning, 0);
  assert.equal(result.gates.geometry.passed, true);
  assert.equal(sha256(await readFile(result.copyPcbPath)), result.afterSha256);
  assert.notEqual(result.beforeSha256, result.afterSha256);
  assert.deepEqual(await snapshot(candidateProjectDir), source);
  assert.deepEqual(await snapshot(revB), original);
});

test('四层高密板副本门禁：3V3 拦截保持字节，安全板仅改 e1', async t => {
  const root = path.resolve(benchmarkDir, '../four-layer-dense');
  for (const variant of ['conflict', 'safe']) {
    const mock = await mockRepair(t);
    const candidateProjectDir = path.join(root, 'RevB-inner-' + variant);
    const source = path.join(candidateProjectDir, pcbMember);
    const bytes = await readFile(source);
    const result = await repair(mock, {
      baselinePath: path.join(root, 'RevA'), candidateProjectDir,
      stlPath: path.join(root, 'housing.stl'), rules: JSON.parse(await readFile(path.join(root, 'fixed.json'))),
    });
    assert.deepEqual(await readFile(source), bytes);
    assert.equal(result.beforeSha256, sha256(bytes));
    const copy = await readFile(result.copyPcbPath);
    assert.equal(sha256(copy), result.afterSha256);
    if (variant === 'conflict') {
      assert.equal(result.status, 'blocked');
      assert.equal(result.committed, false);
      assert.equal(result.rolledBack, false);
      assert.deepEqual(copy, bytes);
      assert.deepEqual(result.conflicts.map(c => [c.id, c.layerId, c.netName, c.distance_mm]),
        [['plane_3v3', 16, '3V3', 0.0984]]);
    } else {
      assert.equal(result.status, 'repaired', result.reason);
      assert.notEqual(result.beforeSha256, result.afterSha256);
      assert.deepEqual(result.gates.precheck.patchedRecordIds, ['e1']);
      assert.deepEqual(result.gates.format.addedErrors, []);
      assert.deepEqual(result.gates.format.addedWarnings, []);
      assert.equal(result.gates.geometry.status, 'pass');
      assert.equal(result.gates.drc.addedCount, 0);
    }
  }
});

test('open、挂载与 DRC 超时均销毁本次会话，关闭失败可重试', async t => {
  const tempDir = await temp(t);
  for (const phase of ['open', 'mount', 'drc', 'close']) {
    const closes = [];
    let calls = 0;
    const client = mockSessionClient({ executable: 'fake', tempDir, execRunner: async (_, argv) => {
      if (argv[0] === 'open') {
        const response = resultFor({ sessionId: phase, origin: 'cli' });
        if (phase === 'open') throw Object.assign(new Error('timeout'), response, { killed: true });
        return response;
      }
      if (argv[0] === 'invoke') {
        if (++calls === 1 && phase !== 'mount') {
          return resultFor({ ready: true, project: { uuid: 'p' }, pcbs: [{ uuid: 'board' }] });
        }
        throw Object.assign(new Error('timeout'), { killed: true });
      }
      assert.equal(argv[1], 'close');
      closes.push(flag(argv, '--session'));
      if (phase === 'close' && closes.length === 1) throw new Error('bridge busy');
      return resultFor({ status: 'closed' });
    } });
    await assert.rejects(runProjectPcbDrc(client, 'copy.eprj3', { mountTimeoutMs: 0 }),
      phase === 'close' ? /bridge busy/ : /timed out/);
    assert.deepEqual(closes, [phase]);
    await client.closeOwnedSessions();
    assert.deepEqual(closes, phase === 'close' ? [phase, phase] : [phase]);
    assert.deepEqual(await readdir(tempDir), []);
  }
});

test('open 超时无响应时只清理隔离副本路径唯一匹配的 CLI 会话', async t => {
  const tempDir = await temp(t);
  const projectPath = path.join(tempDir, 'copy.eprj3');
  const closed = [];
  let opened = false;
  const client = createEdaCliClient({
    executable: 'fake', tempDir, isolatedProjectRoot: tempDir,
    execRunner: async (_, argv) => {
      if (argv[0] === 'open') { opened = true; throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); }
      if (argv[1] === 'list') return resultFor({ sessions: [
        ...(opened ? [{ sessionId: 'user', origin: 'user', projectPath }] : []),
        { sessionId: 'other', origin: 'cli', projectPath: path.join(revA, 'RevA.eprj3') },
        ...(opened ? [{ sessionId: 'own', origin: 'cli', headless: true, projectPath }] : []),
      ] });
      closed.push(flag(argv, '--session'));
      return resultFor({ status: 'closed' });
    },
  });
  await assert.rejects(client.openProject(projectPath, { mountTimeoutMs: 0 }), { code: 'ETIMEDOUT' });
  await assert.rejects(client.openProject(path.join(revA, 'RevA.eprj3')), /拒绝接管/);
  assert.deepEqual(closed, ['own']);
});

test('两个客户端同时打开时整个生命周期互斥，失败后队列可继续', async t => {
  const tempDir = await temp(t);
  const events = [];
  const client = id => mockSessionClient({ executable:'fake', tempDir, execRunner: async (_, argv) => {
    if (argv[0] === 'open') {
      events.push('open ' + id);
      return resultFor({ sessionId:id });
    }
    if (argv[1] === 'close') {
      events.push('close ' + id);
      return resultFor({ status:'closed' });
    }
    if (id === 'bad') throw Error('probe failed');
    assert.equal(JSON.parse(flag(argv, '--args')).mountTimeoutMs,25000);
    return resultFor({ready:true,project:{uuid:id},pcbs:[]});
  }});
  const first = client('one'), next = client('two');
  const bad = assert.rejects(client('bad').openProject('bad.eprj3'), /probe failed/);
  const a = first.openProject('a.eprj3'), b = next.openProject('b.eprj3');
  await bad;
  await a;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events,['open bad','close bad','open one']);
  await first.closeOwnedSessions();
  await b;
  await Promise.all([next.closeSession('two'),next.closeOwnedSessions()]);
  assert.deepEqual(events,['open bad','close bad','open one','close one','open two','close two']);
});

test('不能关闭其他 CLI 的会话，归属转为 user 后禁止调用和销毁', async t => {
  const tempDir = await temp(t);
  const rows = [{sessionId:'foreign',origin:'cli',headless:true,path:path.resolve('other.eprj3')}];
  const events = [];
  const client = createEdaCliClient({executable:'fake',tempDir,execRunner:async (_,argv)=>{
    if (argv[1] === 'list') return resultFor(rows);
    events.push(argv[0]);
    if (argv[0] === 'open') {
      rows.push({sessionId:'mine',origin:'cli',headless:true,path:flag(argv,'--path')});
      return resultFor({sessionId:'mine'});
    }
    return resultFor({ready:true,project:{uuid:'demo'},pcbs:[]});
  }});
  await assert.rejects(client.closeSession('foreign'), /ownership/);
  await client.openProject('demo.eprj3');
  rows[1].origin = 'user';
  await assert.rejects(client.invoke('mine',''), /归属/);
  await assert.rejects(client.closeSession('mine'), /归属/);
  assert.deepEqual(events,['open','invoke']);
});

test('并发改板按整个事务串行，四层板将两次挂载预算调整至 30 秒', async t => {
  const events = [];
  const root = path.resolve(benchmarkDir, '../four-layer-dense');
  const jobs = [];
  for (const id of ['a','b']) {
    const mock = await mockRepair(t);
    const open = mock.client.openProject;
    mock.client.openProject = (file, options) => {
      assert.equal(options.headless, true);
      assert.equal(options.fallbackToVisible, false);
      assert.equal(options.mountTimeoutMs, id === 'a' ? 25000 : 30000);
      events.push(id);
      return open(file,options);
    };
    const options = id === 'a' ? {} : {
      baselinePath:path.join(root,'RevA'), candidateProjectDir:path.join(root,'RevB-inner-safe'),
      stlPath:path.join(root,'housing.stl'), rules:JSON.parse(await readFile(path.join(root,'fixed.json'))),
    };
    jobs.push(() => repair(mock,options));
  }
  const results = await Promise.all(jobs.map(run => run()));
  assert.deepEqual(results.map(r=>r.status),['repaired','repaired']);
  assert.deepEqual(events,['a','a','b','b']);
  await assert.rejects(executeGatedRepair({fallbackToVisible:true}), /只允许后台/);
});

test('子进程模拟 SIGINT、SIGTERM 和 exit 按退出方式执行清理，不重复注册', async () => {
  const module = new URL('../src/background.js',import.meta.url).href;
  for (const [signal,code] of [['SIGINT',130],['SIGTERM',143],['exit',0]]) {
    const source = `
      import {trackSession, tracked} from '${module}';
      import {writeSync} from 'node:fs';
      const count = process.listenerCount('exit');
      await tracked(async()=>{});
      await tracked(async()=>{});
      if (process.listenerCount('exit') !== count + 1) throw Error('duplicate hooks');
      const unregister = trackSession({
        async close() { writeSync(1, 'async'); unregister(); },
        closeSync() { writeSync(1, 'sync'); }
      });
      if ('${signal}' !== 'exit') process.emit('${signal}');
    `;
    const result = await exec(process.execPath,['--input-type=module','-e',source]).catch(e=>e);
    assert.equal(result.code ?? 0,code,result.stderr);
    assert.equal(result.stdout,code ? 'async' : 'sync');
  }
});
