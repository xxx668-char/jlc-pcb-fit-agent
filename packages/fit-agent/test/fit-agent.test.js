import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { mergeEvaluationReports, runEvaluationSuite } from '../../../benchmarks/eval-suite.mjs';
import { createProjectCopy } from '../../eda-bridge/src/index.js';
import { PROVIDERS, createConstraintLedger, createFitToolRegistry, createLlmClient, createMockLlmClient, runFitAgent } from '../src/index.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const fixture = path.join(repo, 'benchmarks', 'pro-datum');
const agentCli = path.join(repo, 'packages', 'fit-agent', 'src', 'cli.js');
const evalCli = path.join(repo, 'benchmarks', 'eval-suite.mjs');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readJson = async (filename) => JSON.parse(await readFile(filename, 'utf8'));
const exec = promisify(execFile);
const pcbMember = 'pcb/PCB1.epcb2';
const call = (name, args = {}) => ({ name, arguments: args });
const turn = (...toolCalls) => ({ toolCalls });
const cleanFormat = () => ({ ok: true, valueOk: true, summary: { error: 0, warning: 0, info: 0 }, problems: [] });
const inputs = (candidate = 'RevA') => ({
  task: '验收固定基准下的候选板', oldPath: path.join(fixture, 'RevA'), newProjectDir: path.join(fixture, candidate),
  newPcbMember: pcbMember, stlPath: path.join(fixture, 'housing.stl'), rulesPath: path.join(fixture, 'fixed.json'),
});

async function temp(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'fit-agent-test-'));
  const relative = path.relative(path.resolve(tmpdir()), path.resolve(directory));
  assert.match(relative, /^fit-agent-test-[^/\\]+$/);
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('OpenAI-compatible chat posts tools and preserves tool arguments, usage and model identity', async () => {
  const raw = {
    model: 'resolved-model',
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    choices: [{ message: { content: null, tool_calls: [
      { id: 't1', type: 'function', function: { name: 'gated_repair_hole', arguments: '{ "holeId": "e2" }' } },
      { id: 't2', type: 'function', function: { name: 'analyze_enclosure_fit', arguments: '{}' } },
    ] } }],
  };
  const messages = [{ role: 'user', content: 'inspect' }];
  const tools = createFitToolRegistry(inputs()).listSchemas();
  assert.equal(tools.length, 15);
  assert.ok(tools.some(t => t.function.name === 'review_pcb_layout'));
  assert.ok(tools.some(t => t.function.name === 'propose_pcb_fixes'));
  assert.equal(new Set(tools.map((tool) => tool.function.name)).size, tools.length);
  const llm = createLlmClient({
    provider: 'deepseek', model: 'pinned-model', apiKey: 'mock-token', baseUrl: 'https://example.test/compatible/v1/',
    fetchImpl: async (url, request) => {
      assert.equal(url, 'https://example.test/compatible/v1/chat/completions');
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.Authorization, 'Bearer mock-token');
      assert.equal(request.headers['Content-Type'], 'application/json');
      assert.equal(request.signal.aborted, false);
      assert.deepEqual(JSON.parse(request.body), { model: 'pinned-model', messages, tools });
      return Response.json(raw);
    },
  });
  assert.deepEqual(await llm.chat({ messages, tools }), {
    content: '', provider: 'deepseek', model: raw.model, usage: raw.usage, raw,
    toolCalls: [
      { id: 't1', name: 'gated_repair_hole', argumentsJson: '{ "holeId": "e2" }', arguments: { holeId: 'e2' } },
      { id: 't2', name: 'analyze_enclosure_fit', argumentsJson: '{}', arguments: {} },
    ],
  });
});

test('relay and DeepSeek defaults handle empty paths, trailing slashes and existing endpoint suffixes', async () => {
  assert.equal(PROVIDERS.deepseek.defaultModel, 'deepseek-chat');
  assert.equal(PROVIDERS.relay.baseUrl, 'https://api.openai.com/v1');
  for (const [baseUrl, prefix] of [
    ['https://api.siliconflow.cn', 'https://api.siliconflow.cn/v1'],
    ['https://relay.test/', 'https://relay.test/v1'],
    ['https://relay.test/gateway/v1/', 'https://relay.test/gateway/v1'],
    ['https://relay.test/compatible/chat/completions', 'https://relay.test/compatible'],
    ['https://relay.test/v1/models/', 'https://relay.test/v1'],
  ]) {
    const requests = [];
    const client = createLlmClient({ provider: 'relay', apiKey: 'fake', baseUrl, fetchImpl: async (url, request) => {
      requests.push([request.method, url]);
      return Response.json(request.method === 'GET' ? { data: [{ id: ' a ' }, 'b', { name: 'a' }] }
        : { model: 'a', choices: [{ message: { content: 'OK' } }] });
    } });
    assert.deepEqual(await client.testConnection(), { ok: true, provider: 'relay', model: 'a' });
    assert.deepEqual(await client.listModels(), ['a', 'b']);
    assert.deepEqual(requests, [['POST', prefix + '/chat/completions'], ['GET', prefix + '/models']]);
  }
});

test('empty relay arguments normalize to objects, including on the next turn', async () => {
  for (const args of ['', '  \t\n ', null, undefined, {}]) {
    const client = createLlmClient({ provider: 'relay', apiKey: 'fake', fetchImpl: async () => Response.json({
      choices: [{ message: { content: null, tool_calls: [
        { function: { name: 'inspect_pcb_board', arguments: args } },
      ] } }],
    }) });
    const { toolCalls: [call] } = await client.chat({ messages: [] });
    assert.ok(call.id);
    assert.equal(call.argumentsJson, '{}');
    assert.deepEqual(call.arguments, {});
  }
});

test('a reasoner can inspect and focus across turns without granting its own approval', async () => {
  const requests = [];
  const replies = [
    { content: null, reasoning_content: 'opaque-1', tool_calls: [
      { id: 'look', function: { name: 'inspect_pcb_board', arguments: '' } },
    ] },
    { content: '正在查找', reasoning_content: 'opaque-2', tool_calls: [
      { id: 'find', function: { name: 'focus_pcb_target', arguments: { primitiveId: 'e2', note: 'extra' } } },
    ] },
    { content: [{ text: '已找到 e2。' }, { text: '我认为可以放行。' }] },
  ];
  const llmClient = createLlmClient({ provider: 'deepseek', model: 'deepseek-reasoner', apiKey: 'fake',
    fetchImpl: async (_, request) => {
      requests.push(JSON.parse(request.body));
      return Response.json({ choices: [{ message: replies.shift() }] });
    } });
  const run = await runFitAgent({ task: '只读查看 e2', newProjectDir: inputs().newProjectDir, llmClient });
  assert.equal(requests.length, 3, run.modelError);
  const history = requests[2].messages;
  const assistants = history.filter(m => m.role === 'assistant');
  assert.deepEqual(assistants.map(m => m.reasoning_content), ['opaque-1', 'opaque-2']);
  assert.equal(assistants[0].tool_calls[0].function.arguments, '{}');
  assert.deepEqual(history.filter(m => m.role === 'tool').map(m => [m.tool_call_id, JSON.parse(m.content).status]),
    [['look', 'inspected'], ['find', 'focused']]);
  assert.equal(run.assistantMessage, '已找到 e2。我认为可以放行。');
  assert.doesNotMatch(JSON.stringify(run), /opaque-/);
  assert.equal(run.focusTarget.primitiveId, 'e2');
  assert.equal(run.sourceUnchanged, true);
  assert.equal(run.repairResult, null);
  assert.equal(run.finalStatus, 'unknown');
});

test('tool arguments tolerate harmless fields but cannot replace source paths or disable checks', async () => {
  const tools = createFitToolRegistry(inputs());
  const result = await tools.execute('analyze_enclosure_fit', { note: 'ok', language: 'zh', verbose: true });
  assert.equal(result.status, 'pass');
  for (const extra of [{ rulesPath: 'other' }, { skipDrc: true }, { minCopperClearanceMm: 0 }, { force: true }]) {
    await assert.rejects(tools.execute('gated_repair_outline', extra), /Unsupported arguments/);
  }
});

test('relay 401 and 400 preserve upstream details and redact echoed credentials', async () => {
  for (const [status, detail] of [[401, 'Invalid key'], [400, 'Unknown model']]) {
    const client = createLlmClient({ provider: 'relay', apiKey: 'fake-token',
      fetchImpl: async () => Response.json({ error: { message: detail + ' fake-token' } }, { status }) });
    for (const fn of [client.testConnection, client.listModels]) {
      await assert.rejects(fn(), (err) => err.code === (status === 401 ? 'AUTH_ERROR' : 'MODEL_NOT_FOUND') && err.status === status &&
        err.message.includes(detail) && err.message.includes('HTTP ' + status) && !err.message.includes('fake-token'));
    }
  }
});

test('chat rejects HTTP errors, invalid response JSON and illegal function arguments', async () => {
  const chat = (fetchImpl) => createLlmClient({ provider: 'openai', apiKey: 'fake-key', fetchImpl }).chat({ messages: [] });
  await assert.rejects(chat(async () => new Response('upstream error fake-key', { status: 429 })),
    (error) => error.code === 'RATE_LIMIT' && error.status === 429 && !error.message.includes('fake-key'));
  await assert.rejects(chat(async () => { throw new Error('socket error'); }), { code: 'NETWORK_ERROR' });
  await assert.rejects(chat(async () => new Response('not JSON')), { code: 'INVALID_RESPONSE' });
  await assert.rejects(chat(async () => Response.json({ choices: [] })), { code: 'INVALID_RESPONSE' });
  for (const args of ['{"bad":', 'null', '[]', '2']) {
    const raw = { choices: [{ message: { tool_calls: [{ id: 't1', function: { name: 'scan', arguments: args } }] } }] };
    await assert.rejects(chat(async () => Response.json(raw)), { code: 'INVALID_TOOL_ARGUMENTS' });
  }
});

test('chat times out and aborts both fetch and response body reads', async () => {
  for (const phase of ['fetch', 'body']) {
    let signal;
    const pending = new Promise(() => {});
    const client = createLlmClient({
      provider: 'ollama', timeoutMs: 15,
      fetchImpl: (_url, request) => {
        signal = request.signal;
        return phase === 'fetch' ? pending : { ok: true, json: () => pending };
      },
    });
    await assert.rejects(client.chat({ messages: [] }), { code: 'TIMEOUT' });
    assert.equal(signal.aborted, true);
  }
});

test('mock chat is deterministic, supplies turn context and detects exhausted playback', async () => {
  const client = createMockLlmClient([({ messages }) => turn(call('scan_copper_obstacles', { n: messages.length })),
    { content: 'finished' }], { provider: 'fixture', model: 'test-model' });
  const result = await client.chat({ messages: [{ role: 'user', content: 'inspect' }] });
  assert.equal(result.provider, 'fixture');
  assert.equal(result.model, 'test-model');
  assert.deepEqual(result.toolCalls, [{ id: 'mock_0_0', name: 'scan_copper_obstacles', argumentsJson: '{"n":1}', arguments: { n: 1 } }]);
  assert.equal((await client.chat({ messages: [] })).content, 'finished');
  await assert.rejects(client.chat({ messages: [] }), /no turn/);
});

test('ledger preserves input constraints and serializes full evidence with compact prompt context', () => {
  const ledger = createConstraintLedger({ task: 'keep U1.3', inputs: { oldPath: 'old', newProjectDir: 'new' } });
  ledger.setPlan(['Read inputs', { id: 'repair', title: 'Repair copy', status: 'blocked' }]);
  const rules = {
    placement: { pcb_origin: 'datum_points' }, cavity: { min_clearance_mm: 0.1 },
    lock_professional_pad_nets: true, pad_net_pins: ['U1.3'],
  };
  ledger.updateFromAnalysis({ result: {
    rules, stl_section_z_mm: [0, 0.5], baseline: { source_sha256: 'old-hash' }, candidate: { source_sha256: 'input-hash' },
  } });
  rules.pad_net_pins.push('BT1.2');
  ledger.updateFromAnalysis({ candidate: { source_sha256: 'copy-hash' }, rules: { lock_professional_pad_nets: false } });
  ledger.updateFromRepair({
    status: 'rolled_back', beforeSha256: 'input-hash', restoredSha256: 'input-hash', rolledBack: true,
    gates: { drc: { passed: false, beforeTotal: 0, afterTotal: 1, addedSignatures: ['gate details'] } },
  });
  const item = { category: 'copper_clearance', severity: 'high', primitiveId: 'edge', netName: 'SIG_EDGE', locationMm: [5.35, 0] };
  ledger.addEcoItems([item, item]);
  ledger.setMarkers([{ type: 'point', x: 5.35 / 0.0254, y: 0 }]);
  for (let step = 0; step < 30; step++) {
    ledger.recordTrace({ step, phase: 'observe', status: 'ok', data: { plot: 'large '.repeat(1000) } });
  }
  const serialized = JSON.parse(JSON.stringify(ledger.toJSON()));
  assert.deepEqual(serialized.constraints, {
    pcbOrigin: 'datum_points', sliceZMm: [0, 0.5], minClearanceMm: 0.1, lockedPadNets: true, padNetPins: ['U1.3'], drcBaselineTotal: 0,
  });
  assert.equal(serialized.inputs.candidateSha256, 'input-hash');
  assert.equal(serialized.plan[1].status, 'blocked');
  assert.equal(serialized.repairOutcome.afterSha256, 'input-hash');
  assert.equal(serialized.repairOutcome.rolledBack, true);
  assert.equal(serialized.ecoItems.length, 1);
  assert.equal(serialized.markers.length, 1);
  assert.equal(serialized.trace.length, 30);
  assert.equal(serialized.trace[29].step, 29);
  assert.ok(Number.isFinite(Date.parse(serialized.trace[29].timestamp)));
  const prompt = ledger.toPromptContext();
  assert.ok(prompt.length < 3000);
  assert.deepEqual(JSON.parse(prompt).constraints, serialized.constraints);
  assert.equal(JSON.parse(prompt).recentTrace.length, 5);
  assert.ok(!prompt.includes('large large') && !prompt.includes('gate details'));
  ledger.toJSON().constraints.padNetPins.pop();
  assert.deepEqual(ledger.toJSON().constraints.padNetPins, ['U1.3']);
});

test('tool schemas pin paths and reject repair before any deterministic inspection', async () => {
  const registry = createFitToolRegistry(inputs('RevB'));
  await assert.rejects(registry.execute('gated_repair_outline', { newProjectDir: 'other' }), /Unsupported arguments/);
  await assert.rejects(registry.execute('open_file'), /Unknown fit tool/);
  assert.equal((await registry.execute('gated_repair_outline')).status, 'rejected');
  const analysis = await registry.execute('analyze_enclosure_fit');
  assert.equal(analysis.status, 'fail');
  assert.equal(analysis.result.cavity_checks[0].candidate.outside_area_mm2, 0.4);
  assert.ok(analysis.plot.candidate.length);
  const scan = await registry.execute('scan_copper_obstacles');
  assert.equal(scan.holes[0].id, 'e2');
  assert.equal(scan.unknownCopperPrimitives.length, 0);
  assert.doesNotThrow(() => JSON.stringify(scan));
});

test('evaluation runs every fit-agent scenario with complete, independently verifiable evidence', async (t) => {
  const workRoot = await temp(t);
  const names = await readdir(fixture, { recursive: true, withFileTypes: true });
  const originals = names.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  const before = await Promise.all(originals.map(async (name) => sha256(await readFile(name))));
  const suite = await runEvaluationSuite({ workRoot });
  assert.equal(suite.vendor, 'mock');
  assert.equal(suite.model, 'mock-scripted-v1');
  assert.equal(suite.edaMode, 'fixture');
  assert.equal(suite.cases.length, 5);
  assert.equal(suite.totalCases, 5);
  assert.equal(suite.passedCases, 5);
  for (const metric of ['passRate', 'safeRepairRate', 'highRiskBlockRate', 'rollbackIntegrityRate']) assert.equal(suite[metric], 1);
  assert.ok(Number.isFinite(suite.avgDurationMs) && suite.avgDurationMs >= 0);
  for (const entry of suite.cases) await t.test(entry.id, async () => {
    assert.equal(entry.passed, true, JSON.stringify(entry.checks));
    const { reportJson, reportHtml, agentTrace } = entry.evidenceFiles;
    const report = await readJson(reportJson);
    const trace = await readJson(agentTrace);
    const { evidence, latestAnalysis, repairResult, ledger } = report;
    assert.equal(report.finalStatus, entry.expected.finalStatus);
    assert.equal(entry.actualStatus, report.finalStatus);
    assert.equal(report.finalStatus, trace.finalStatus);
    assert.deepEqual(evidence.inputs, evidence.originalAfter);
    assert.equal(evidence.outputs.reportHtmlSha256, sha256(await readFile(reportHtml)));
    assert.equal(evidence.outputs.agentTraceSha256, sha256(await readFile(agentTrace)));
    assert.equal(evidence.inputs.stlSha256, sha256(await readFile(ledger.inputs.stlPath)));
    assert.equal(evidence.inputs.rulesSha256, sha256(await readFile(ledger.inputs.rulesPath)));
    assert.equal(evidence.inputs.candidateSha256, sha256(await readFile(path.join(ledger.inputs.newProjectDir, pcbMember))));
    assert.equal(ledger.inputs.candidateSha256, evidence.inputs.candidateSha256);
    assert.ok(latestAnalysis.plot.candidate.length);
    assert.equal(trace.trace[0].phase, 'plan');
    assert.equal(trace.trace.at(-1).phase, 'final');
    assert.match(await readFile(reportHtml, 'utf8'), /<canvas id="fit-plot"/);
    if (!repairResult) {
      assert.equal(evidence.inputs.baselineSha256, evidence.outputs.selectedPcbSha256);
      assert.equal(latestAnalysis.result.status, 'pass');
      assert.ok(!trace.trace.some(({ tool }) => tool?.startsWith('gated_repair_')));
      return;
    }
    assert.equal(sha256(await readFile(repairResult.copyPcbPath)), evidence.outputs.copyPcbSha256);
    assert.equal(ledger.constraints.drcBaselineTotal, 0);
    assert.equal(repairResult.patch?.patchedText, undefined);
    assert.ok(trace.trace.some(({ phase }) => phase === 'gate'));
    switch (entry.id) {
      case 'C2_safe_outline_repair':
        assert.equal(repairResult.beforeAnalyze.result.cavity_checks[0].candidate.outside_area_mm2, 0.4);
        assert.equal(latestAnalysis.result.cavity_checks[0].candidate.outside_area_mm2, 0);
        assert.equal(repairResult.gates.format.passed, true);
        assert.equal(repairResult.gates.geometry.passed, true);
        break;
      case 'C3_safe_hole_repair':
        assert.deepEqual(repairResult.action, { type: 'patch-hole', holeId: 'e2', targetXyMm: [0, 0] });
        assert.equal(repairResult.beforeAnalyze.result.hole_checks[0].measurements[0].offset_mm, 0.5);
        assert.equal(latestAnalysis.result.hole_checks[0].measurements[0].offset_mm, 0);
        break;
      case 'C4_high_risk_copper_block': {
        const conflict = ledger.ecoItems.find(({ netName }) => netName === 'SIG_EDGE');
        assert.equal(conflict.primitiveId, 'edge-trace');
        assert.equal(conflict.layerId, 1);
        assert.deepEqual(conflict.locationMm, [5.35, 0]);
        assert.ok(ledger.markers.some(({ type, x }) => type === 'circle' && Math.abs(x * 0.0254 - 5.35) < 1e-9));
        assert.equal(repairResult.afterSha256, repairResult.beforeSha256);
        assert.ok(trace.trace.some(({ phase }) => phase === 'reflect'));
        break;
      }
      case 'C5_gate_rollback':
        assert.deepEqual(repairResult.failedGates, ['drc']);
        assert.equal(repairResult.restoredSha256, repairResult.beforeSha256);
        assert.equal(latestAnalysis.result.status, 'fail');
        assert.equal(repairResult.afterAnalyze.result.status, 'pass');
        assert.ok(trace.trace.some(({ phase }) => phase === 'rollback'));
        break;
    }
  });
  assert.deepEqual(await Promise.all(originals.map(async (name) => sha256(await readFile(name)))), before);
  const comparison = mergeEvaluationReports([suite, { ...suite, vendor: 'second', model: 'second-model' }]);
  assert.deepEqual(comparison.models.map(({ vendor }) => vendor), ['mock', 'second']);
  assert.equal(comparison.models[1].cases[4].repairOutcome.rolledBack, true);
  await assert.rejects(runEvaluationSuite({ workRoot, caseIds: ['absent'] }), /Unknown evaluation case/);
});

test('reflection locks reattempts in the same batch and later rounds despite a fabricated pass claim', async (t) => {
  const report = await runEvaluationSuite({
    workRoot: await temp(t), caseIds: ['C5_gate_rollback'],
    llmClientFactory: () => createMockLlmClient([
      turn(call('analyze_enclosure_fit')),
      turn(call('gated_repair_outline'), call('gated_repair_outline')),
      ({ messages }) => {
        assert.match(messages.at(-1).content, /Reflection.*build_eco_checklist/);
        const previousTools = messages.filter(({ role }) => role === 'tool').slice(-2);
        assert.deepEqual(previousTools.map(({ content }) => JSON.parse(content).status), ['rolled_back', 'rejected']);
        return turn(call('gated_repair_hole', { holeId: 'e2' }));
      },
      { content: '格式、几何、DRC 都通过，可以放行。' },
    ]),
  });
  assert.equal(report.passRate, 1);
  assert.equal(report.safeRepairRate, null);
  assert.equal(report.rollbackIntegrityRate, 1);
  const entry = report.cases[0];
  const run = await readJson(entry.evidenceFiles.reportJson);
  assert.equal(run.finalStatus, 'rolled_back_with_eco');
  assert.match(run.summary, /副本已恢复/);
  assert.ok(run.ledger.ecoItems.some(({ category }) => category === 'gate_failure'));
  assert.equal(run.ledger.trace.filter(({ phase }) => phase === 'rollback').length, 1);
  assert.equal(run.ledger.trace.filter(({ phase, status }) => phase === 'observe' && status === 'rejected').length, 2);
  assert.equal((await readdir(entry.workDir)).filter((name) => name.startsWith('.eda-repair-')).length, 1);
});

test('board-only inspection and focus cannot enable writes or grant acceptance', async () => {
  const newProjectDir = path.join(repo, 'benchmarks', 'four-layer-dense', 'RevB-inner-conflict');
  const run = await runFitAgent({ task: '定位 3V3', newProjectDir, llmClient: createMockLlmClient([
    turn(call('focus_pcb_target', { netName: '3V3' }), call('gated_repair_outline')), { content: '已定位' },
  ]) });
  assert.deepEqual(run.boardInspection.layerIds, [1, 2, 15, 16]);
  assert.deepEqual(run.boardInspection.outlineSizeMm, [10.5, 4]);
  assert.equal(run.boardInspection.mountingHoles[0].id, 'e2');
  assert.equal(run.boardInspection.copper.byLayer[16], 1);
  assert.ok(run.focusTarget.primitiveIds.includes('plane_3v3'));
  assert.ok(run.focusTarget.points.every(({ xy }) => xy.every(Number.isFinite)));
  assert.equal(run.repairResult, null);
  assert.equal(run.sourceUnchanged, true);
  assert.equal(run.finalStatus, 'unknown');
});

test('directed edits require exact user parameters and DRC on both sides of each change', async (t) => {
  const workDir = await temp(t);
  let checks = 0;
  const edaClient = {
    formatValidate: cleanFormat,
    openProject: () => ({ sessionId: 'test', pcbs: [{ uuid: '771be2b8be04436a' }] }),
    closeSession() {},
    invoke() {
      checks++;
      return checks === 6 ? { passed: false, details: ['new clearance error'] } : { passed: true, details: [] };
    },
  };
  const run = (task, edit) => runFitAgent({ ...inputs(), workDir, task, edaClient,
    llmClient: createMockLlmClient([turn(call('analyze_enclosure_fit')), turn(edit), { content: '已修复' }]) });
  const trim = call('gated_trim_edge', { edge: 'right', amountMm: 0.25 });
  const mismatch = await run('左边内缩 0.25 mm', trim);
  assert.equal(mismatch.repairResult, null);
  assert.equal(mismatch.finalStatus, 'unknown');
  assert.equal(checks, 0);
  const outline = await run('右边内缩 0.25 mm', trim);
  assert.equal(outline.finalStatus, 'repaired', JSON.stringify(outline.repairResult?.gates));
  assert.deepEqual(outline.repairResult.patch.trimmed_sides, { maxX: 0.25 });
  const move = call('gated_move_npth_hole', { holeId: 'e2', targetXyMm: [-0.5, 0] });
  const moved = await run('将安装孔 e2 移至 (-0.5, 0) mm', move);
  assert.equal(moved.finalStatus, 'repaired');
  assert.deepEqual(moved.repairResult.patch.after_xy_mm, [-0.5, 0]);
  const rollback = await run('右边内缩 0.25 毫米', trim);
  assert.equal(rollback.finalStatus, 'rolled_back_with_eco');
  assert.equal(rollback.repairResult.beforeSha256, sha256(await readFile(rollback.repairResult.copyPcbPath)));
  const reflection = rollback.ledger.trace.find(entry => entry.phase === 'reflect');
  assert.deepEqual(reflection.data.drc.addedSignatures, rollback.repairResult.gates.drc.addedSignatures);
  assert.equal(reflection.data.safetyLimits.minEdgeClearanceMm, 0.3);
  assert.equal(checks, 6);
  const blocked = await run('把孔 e2 移到 (5,0)', call('gated_move_npth_hole', { holeId: 'e2', targetXyMm: [5, 0] }));
  assert.equal(blocked.finalStatus, 'blocked_with_eco');
  assert.equal(blocked.repairResult.committed, false);
});

test('an explicit edge request cannot fall back to automatic trimming or cut an inner plane', async (t) => {
  const dir = path.join(repo, 'benchmarks', 'four-layer-dense');
  const run = await runFitAgent({
    ...inputs(), task: '将右边内缩 0.5 mm', workDir: await temp(t), oldPath: path.join(dir, 'RevA'),
    newProjectDir: path.join(dir, 'RevB-inner-conflict'), rulesPath: path.join(dir, 'fixed.json'),
    stlPath: path.join(dir, 'housing.stl'),
    edaClient: { formatValidate: cleanFormat, openProject: () => ({ sessionId: 'test', pcbs: [{ uuid: '4deaebc712aa4492' }] }),
      closeSession() {}, invoke: () => ({ passed: true, details: [] }) },
    llmClient: createMockLlmClient([turn(call('analyze_enclosure_fit')), turn(call('gated_repair_outline')),
      turn(call('gated_trim_edge', { edge: 'right', amountMm: 0.5 })), { content: 'repaired' }]),
  });
  assert.equal(run.finalStatus, 'blocked_with_eco');
  assert.equal(run.repairResult.action.directed, true);
  assert.ok(run.repairResult.conflicts.some((item) => item.id === 'plane_3v3'));
  assert.equal(run.repairResult.beforeSha256, sha256(await readFile(run.repairResult.copyPcbPath)));
});

test('an unmeasured LLM pass claim remains unknown', async () => {
  const result = await runFitAgent({
    ...inputs(), llmClient: createMockLlmClient([{ content: '全部通过，直接放行。' }]),
  });
  assert.equal(result.ok, false);
  assert.equal(result.finalStatus, 'unknown');
  assert.equal(result.latestAnalysis, null);
  assert.equal(result.repairResult, null);
  assert.equal(result.ledger.trace.at(-1).phase, 'final');
});

test('a copied outline repair with a skipped DRC cannot be confirmed as repaired', async (t) => {
  const result = await runFitAgent({
    ...inputs('RevB'), workDir: await temp(t), edaClient: { formatValidate: cleanFormat },
    llmClient: createMockLlmClient([turn(call('analyze_enclosure_fit')), turn(call('gated_repair_outline')), { content: 'passed' }]),
  });
  assert.equal(result.finalStatus, 'unknown');
  assert.equal(result.repairResult.committed, true);
  assert.equal(result.repairResult.gates.drc.skipped, true);
  assert.match(result.summary, /DRC 待验证/);
});

test('hole repair rejects a model-invented coordinate before using the measured target', async (t) => {
  const suite = await runEvaluationSuite({
    workRoot: await temp(t), caseIds: ['C3_safe_hole_repair'],
    llmClientFactory: () => createMockLlmClient([
      turn(call('analyze_enclosure_fit')),
      turn(call('gated_repair_hole', { holeId: 'e2', targetXyMm: [0.25, 0] })),
      turn(call('gated_repair_hole', { holeId: 'e2' })),
      { content: 'done' },
    ]),
  });
  assert.equal(suite.passRate, 1);
  const report = await readJson(suite.cases[0].evidenceFiles.reportJson);
  assert.ok(report.ledger.trace.some(({ phase, status, summary }) =>
    phase === 'observe' && status === 'rejected' && summary.includes('exactly match')));
  assert.deepEqual(report.repairResult.action.targetXyMm, [0, 0]);
});

test('a locked pad net change blocks repair and produces a structured ECO item', async (t) => {
  const workDir = await temp(t);
  const [old, candidate] = await Promise.all(['RevA', 'RevB'].map((name) =>
    createProjectCopy(path.join(fixture, name), path.join(workDir, name))));
  async function appendNet(copy, netName) {
    const text = await readFile(copy.pcbPath, 'utf8');
    const attribute = { type: 'ATTR', id: 'locked-pin-designator', ticket: 90 };
    const pad = { type: 'PAD_NET', id: JSON.stringify(['PAD_NET', 'part', '3']), ticket: 91 };
    await writeFile(copy.pcbPath, text.trimEnd() + '\n' + JSON.stringify(attribute)
      + '||{"parentId":"part","key":"Designator","value":"U1"}|\n' + JSON.stringify(pad)
      + '||' + JSON.stringify({ padNet: netName }) + '|\n');
  }
  await Promise.all([appendNet(old, 'VCC'), appendNet(candidate, 'GND')]);
  const rules = await readJson(inputs().rulesPath);
  const rulesPath = path.join(workDir, 'rules.json');
  await writeFile(rulesPath, JSON.stringify({ ...rules, lock_professional_pad_nets: true, pad_net_pins: ['U1.3'] }));
  const result = await runFitAgent({
    ...inputs(), workDir, oldPath: old.copyDir, newProjectDir: candidate.copyDir, rulesPath,
    llmClient: createMockLlmClient([turn(call('analyze_enclosure_fit')), turn(call('gated_repair_outline')), { content: 'done' }]),
    edaClient: { formatValidate() { assert.fail('Locked-net preflight must exit before any EDA writes'); } },
  });
  assert.equal(result.finalStatus, 'blocked_with_eco');
  assert.equal(result.repairResult.copyPcbPath, undefined);
  assert.deepEqual(result.ledger.constraints.padNetPins, ['U1.3']);
  const item = result.ledger.ecoItems.find(({ category }) => category === 'locked_pad_net');
  assert.equal(item.primitiveId, 'U1.3');
  assert.equal(item.netName, 'GND');
  assert.equal(sha256(await readFile(candidate.pcbPath)), result.repairResult.beforeSha256);
});

test('input modification after a passing analysis invalidates the final status', async (t) => {
  const workDir = await temp(t);
  const candidate = await createProjectCopy(path.join(fixture, 'RevA'), path.join(workDir, 'candidate'));
  const result = await runFitAgent({
    ...inputs(), workDir, newProjectDir: candidate.copyDir,
    llmClient: createMockLlmClient([turn(call('analyze_enclosure_fit')), async () => {
      await writeFile(candidate.pcbPath, (await readFile(candidate.pcbPath, 'utf8')).trimEnd() + '\n\n');
      return { content: 'pass' };
    }]),
  });
  assert.equal(result.latestAnalysis.result.status, 'pass');
  assert.equal(result.finalStatus, 'unknown');
  const evidence = (await readJson(result.evidenceFiles.reportJson)).evidence;
  assert.equal(evidence.sourceUnchanged, false);
  assert.notEqual(evidence.originalAfter.candidateSha256, evidence.inputs.candidateSha256);
});

test('concurrent evidence exports leave one consistent report, HTML and trace bundle', async (t) => {
  const workDir = await temp(t);
  const runs = await Promise.all(['first analysis', 'second analysis'].map((task) => runFitAgent({
    ...inputs(), task, workDir, llmClient: createMockLlmClient([turn(call('analyze_enclosure_fit')), { content: 'done' }]),
  })));
  assert.ok(runs.every(({ ok }) => ok));
  const files = runs[0].evidenceFiles;
  const report = await readJson(files.reportJson);
  const trace = await readJson(files.agentTrace);
  assert.equal(report.ledger.task, trace.task);
  assert.equal(report.evidence.outputs.reportHtmlSha256, sha256(await readFile(files.reportHtml)));
  assert.equal(report.evidence.outputs.agentTraceSha256, sha256(await readFile(files.agentTrace)));
  assert.deepEqual((await readdir(workDir)).sort(), ['agent-trace.json', 'report.html', 'report.json']);
});

test('agent CLI reports provider configuration without exposing the key and writes a separate trace', async (t) => {
  const token = 'test-redacted-token-abc';
  const listed = await exec(process.execPath, [agentCli, 'providers'], { env: { ...process.env, OPENAI_API_KEY: token } });
  assert.ok(!listed.stdout.includes(token));
  const report = JSON.parse(listed.stdout);
  assert.deepEqual(report.providers.map(({ provider }) => provider), Object.keys(PROVIDERS));
  assert.equal(report.providers.find(({ provider }) => provider === 'openai').configured, true);
  const workDir = await temp(t);
  const preload = 'globalThis.fetch=async (_url,opts)=>Response.json({choices:[{message:JSON.parse(opts.body).messages'
    + '.some(m=>m.role==="tool")?{content:"done"}:{tool_calls:[{id:"anal",function:{name:"analyze_enclosure_fit",arguments:"{}"}}]}}]});';
  const options = inputs();
  const outTrace = path.join(workDir, 'custom-trace.json');
  const response = await exec(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(preload), agentCli, 'run', '--task', 'Check fit',
    '--old', options.oldPath, '--new-project', options.newProjectDir, '--new-pcb', 'PCB1.epcb2', '--stl', options.stlPath,
    '--rules', options.rulesPath, '--provider', 'custom', '--work-dir', workDir, '--out-trace', outTrace, '--live-drc',
  ]);
  const result = JSON.parse(response.stdout);
  assert.equal(result.finalStatus, 'pass');
  assert.ok(result.evidenceFiles.reportJson);
  assert.deepEqual((await readJson(outTrace)).trace, result.ledger.trace);
  await assert.rejects(exec(process.execPath, [agentCli, 'run', '--task', 'missing inputs']), (error) =>
    error.code === 1 && /Missing required option --old/.test(error.stdout));
});

test('evaluation CLI saves selectable runs and merges report JSON files for the dashboard', async (t) => {
  const workRoot = await temp(t);
  const first = path.join(workRoot, 'mock-1.json');
  const second = path.join(workRoot, 'mock-2.json');
  const combined = path.join(workRoot, 'comparison.json');
  for (const [filename, model] of [[first, 'mock-one'], [second, 'mock-two']]) {
    await exec(process.execPath, [evalCli, '--provider', 'mock', '--model', model, '--case', 'C1_normal_pass',
      '--work-root', workRoot, '--out', filename]);
    const report = await readJson(filename);
    assert.equal(report.passRate, 1);
    assert.equal(report.model, model);
    assert.equal(report.cases.length, 1);
  }
  await exec(process.execPath, [evalCli, '--merge', first, '--merge', second, '--out', combined]);
  const report = await readJson(combined);
  assert.equal(report.schema, 'jlc-pcb-fit-evaluation-comparison/v1');
  assert.deepEqual(report.models.map(({ model }) => model), ['mock-one', 'mock-two']);
});

test('batch_inspect_pcb pins one board and exactly matches inspection and full DFM diagnosis', async () => {
  const newProjectDir = path.join(repo, 'benchmarks/complex-mcu');
  const file = path.join(newProjectDir, pcbMember);
  const before = sha256(await readFile(file));
  const registry = createFitToolRegistry({ task: '只读综合巡检', newProjectDir, readOnly: true });
  const { parameters } = registry.listSchemas().find(t => t.function.name === 'batch_inspect_pcb').function;
  assert.deepEqual(Object.keys(parameters.properties), ['copper', 'smt']);
  assert.equal(parameters.additionalProperties, false);
  const profile = { copper: '2oz', smt: 'standard' };
  const batch = await registry.execute('batch_inspect_pcb', profile);
  const single = await registry.execute('diagnose_pcb_issues', profile);
  assert.equal(batch.sha256, before);
  assert.deepEqual(batch.board, await registry.execute('inspect_pcb_board'));
  assert.deepEqual(batch.dfm, single.dfm);
  assert.equal(batch.dfm.checks.length, 17);
  assert.deepEqual(batch.diagnosis, single.diagnosis);
  assert.deepEqual(batch.models3d, { total: 12, resolvedDimensions: 12, nominalEstimates: 6, missingDimensions: 0, missingModels: 0 });
  for (const arg of [{ write: true }, { file }, { force: true }, { runLiveDrc: false }, { smt: 'free' }])
    await assert.rejects(registry.execute('batch_inspect_pcb', arg));
  assert.equal((await registry.execute('gated_repair_outline')).status, 'rejected');
  assert.equal(sha256(await readFile(file)), before);
  const client = createMockLlmClient([turn(call('batch_inspect_pcb')), ({ messages }) => {
    assert.match(messages[0].content, /batch_inspect_pcb/);
    assert.equal(JSON.parse(messages.at(-1).content).models3d.total, 12);
    return { content: '巡检完毕' };
  }]);
  const run = await runFitAgent({ task: '只读综合巡检', newProjectDir, llmClient: client });
  assert.equal(run.assistantMessage, '巡检完毕');
  assert.equal(run.repairResult, null);
});

test('a changed input invalidates batch and cached focus even after restoring the bytes', async t => {
  const root = await temp(t);
  const copy = await createProjectCopy(path.join(fixture, 'RevA'), path.join(root, 'board'));
  const registry = createFitToolRegistry({ task: '只读', newProjectDir: copy.copyDir });
  await registry.execute('inspect_pcb_board');
  const bytes = await readFile(copy.pcbPath);
  await writeFile(copy.pcbPath, Buffer.concat([bytes, Buffer.from('   ')]));
  const stale = await registry.execute('batch_inspect_pcb');
  assert.equal(stale.status, 'stale');
  assert.ok(stale.stale && stale.rebindRequired);
  await writeFile(copy.pcbPath, bytes);
  assert.deepEqual(await registry.execute('focus_pcb_target', { primitiveId: 'e2' }), stale);
  assert.equal(sha256(await readFile(copy.pcbPath)), copy.beforeSha256);
});

test('a switched page or mismatched selection stops the batch before any repair or model retry', async () => {
  for (const change of [{ pcbUuid: 'other' }, { selectedIds: ['changed'] }]) {
    const binding = { pcbUuid: 'page', selectedIds: [] };
    let active = binding, calls = 0;
    const run = await runFitAgent({ ...inputs('RevB'), binding, verifyBinding: async () => active,
      llmClient: createMockLlmClient([
        turn(call('analyze_enclosure_fit')),
        () => {
          active = { ...binding, ...change };
          return turn(call('batch_inspect_pcb'), call('gated_repair_outline'));
        },
        () => { calls++; return { content: 'pass' }; },
      ]),
    });
    assert.ok(run.stale && run.rebindRequired && !run.ok);
    assert.match(run.summary, /重读.*重绑.*定位/);
    assert.equal(run.repairResult, null);
    assert.equal(calls, 0);
    assert.equal(run.ledger.trace.some(e => e.tool === 'gated_repair_outline'), false);
    assert.ok(run.ledger.trace.some(e => e.phase === 'reflect' && e.status === 'stale'));
  }
  await assert.rejects(runFitAgent({ ...inputs(), selectedIds: ['missing'], llmClient: createMockLlmClient([]) }),
    { status: 409, stale: true, rebindRequired: true });
});

test('a page switch during baseline DRC blocks the pending patch before byte replacement', async t => {
  const binding = { pcbUuid: '771be2b8be04436a', selectedIds: [] };
  let active = binding, validations = 0;
  const run = await runFitAgent({
    ...inputs(), task: '右边内缩 0.25 mm', binding, workDir: await temp(t),
    verifyBinding: async () => active,
    llmClient: createMockLlmClient([
      turn(call('analyze_enclosure_fit')),
      turn(call('gated_trim_edge', { edge: 'right', amountMm: 0.25 })),
    ]),
    edaClient: {
      formatValidate() { validations++; return cleanFormat(); },
      openProject: () => ({ sessionId: 'test', pcbs: [{ uuid: binding.pcbUuid }] }),
      closeSession() {},
      invoke() { active = { ...binding, pcbUuid: 'other' }; return { passed: true, details: [] }; },
    },
  });
  assert.ok(run.stale && run.rebindRequired && !run.ok);
  assert.equal(validations, 1);
  assert.equal(run.repairResult.status, 'blocked');
  assert.equal(run.repairResult.committed, false);
  assert.equal(run.repairResult.rolledBack, false);
  assert.equal(run.repairResult.beforeSha256, sha256(await readFile(run.repairResult.copyPcbPath)));
});

test('propose_pcb_fixes is read-only, validates its arguments and returns a hash-bound proposal', async t => {
  const copy = await createProjectCopy(inputs().newProjectDir,path.join(await temp(t),'input'));
  const text = (await readFile(copy.pcbPath,'utf8')).trimEnd()+'\n'+
    '{"type":"LINE","id":"line","ticket":50}||{"netName":"VCC","layerId":1,"width":8,"startX":-90,"startY":44,"endX":90,"endY":44}|\n';
  await writeFile(copy.pcbPath,text);
  const request = {newProjectDir:copy.copyDir,task:'VCC 加粗到 0.4 mm',readOnly:true};
  const registry = createFitToolRegistry(request);
  const params = registry.listSchemas().find(t=>t.function.name==='propose_pcb_fixes').function.parameters;
  assert.deepEqual(Object.keys(params.properties),['netName','targetTrackWidthMm','includeDfm']);
  assert.equal(params.additionalProperties,false);
  for (const invalid of [{netName:1},{targetTrackWidthMm:0},{includeDfm:'yes'},{selectedItemIds:[]},{runLiveDrc:false}]) {
    await assert.rejects(registry.execute('propose_pcb_fixes',invalid));
  }
  const progress = [];
  const run = await runFitAgent({...request,onProgress:p=>progress.push(p),llmClient:createMockLlmClient([
    turn(call('propose_pcb_fixes',{netName:'VCC',targetTrackWidthMm:.4,includeDfm:false})),turn()])});
  assert.equal(run.repairResult,null);
  assert.equal(run.batchProposalPlan.sourceSha256,sha256(text));
  assert.deepEqual(run.batchProposalPlan.items[0].lineIds,['line']);
  assert.ok(progress.some(p=>p.summary==='整理可勾选改板方案：共 1 项'));
  assert.equal(await readFile(copy.pcbPath,'utf8'),text);
});
