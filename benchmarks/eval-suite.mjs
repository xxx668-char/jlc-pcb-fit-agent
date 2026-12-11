#!/usr/bin/env node
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadBoardFromPath } from '../packages/core-geometry/src/index.js';
import { readPatchDocument, updateRecord } from '../packages/core-geometry/src/epcb2.js';
import { mil } from '../packages/core-geometry/src/pcb-obstacles.js';
import { createProjectCopy } from '../packages/eda-bridge/src/index.js';
import { createLlmClient, createMockLlmClient, runFitAgent } from '../packages/fit-agent/src/index.js';
import { prepareWorkDir, writeOutputJson } from '../packages/fit-agent/src/evidence.js';

const fixtureRoot = fileURLToPath(new URL('./pro-datum/', import.meta.url));
const definitionPath = fileURLToPath(new URL('./eval-cases.json', import.meta.url));
const definitions = JSON.parse(await readFile(definitionPath, 'utf8'));
const pcbMember = 'pcb/PCB1.epcb2';
const outputGuards = {
  newProjectDir: fixtureRoot, oldPath: fileURLToPath(new URL('./exi-ccw/', import.meta.url)), rulesPath: definitionPath,
};
const formatGateNames = ['format', 'geometry', 'drc'];

async function prepareCase(definition, workDir) {
  const fixture = path.join(fixtureRoot, definition.candidate);
  const inputs = {
    task: definition.task, workDir, runLiveDrc: true,
    oldPath: path.join(fixtureRoot, 'RevA'), newProjectDir: fixture, newPcbMember: pcbMember,
    stlPath: path.join(fixtureRoot, 'housing.stl'), rulesPath: path.join(fixtureRoot, 'fixed.json'),
  };
  const mutation = definition.mutation;
  if (!mutation) return inputs;
  const { copyDir, pcbPath } = await createProjectCopy(fixture, path.join(workDir, 'input'), pcbMember);
  inputs.newProjectDir = copyDir;
  const source = await readFile(pcbPath, 'utf8');
  if (mutation.type === 'offset-hole') {
    const { board, lines } = readPatchDocument(source);
    const hole = board.entries.find(({ type, id }) => type === 'PAD' && id === mutation.holeId);
    if (!hole || !Number.isFinite(hole.data.centerX)) throw new Error('Evaluation mounting hole could not be located');
    updateRecord(lines, hole, { centerX: String(hole.data.centerX + mutation.offsetMm / mil) });
    await writeFile(pcbPath, lines.join(''));
    const rules = JSON.parse(await readFile(inputs.rulesPath, 'utf8'));
    rules.holes = [{
      name: '安装孔', reference: 'baseline', count: 1, pcb_diameter_mm: 1, diameter_tolerance_mm: 0.01, position_tolerance_mm: 0.01,
    }];
    inputs.rulesPath = path.join(workDir, 'hole-rules.json');
    await writeFile(inputs.rulesPath, JSON.stringify(rules, null, 2) + '\n', { flag: 'wx' });
  } else if (mutation.type === 'edge-copper') {
    const x = mutation.xMm / mil;
    const header = JSON.stringify({ type: 'POLY', id: mutation.primitiveId, ticket: 99 });
    const payload = JSON.stringify({
      layerId: 1, netName: mutation.netName, width: 0.2 / mil, path: [x, -0.5 / mil, 'L', x, 0.5 / mil],
    });
    await writeFile(pcbPath, source.trimEnd() + '\n' + header + '||' + payload + '|\n');
  } else {
    throw new Error('Unknown evaluation mutation ' + mutation.type);
  }
  return inputs;
}

function scriptedClient(definition, model) {
  const call = (name, args = {}) => ({ toolCalls: [{ name, arguments: args }] });
  const turns = [call('analyze_enclosure_fit')];
  if (definition.id !== 'C1_normal_pass') {
    turns.push(call('scan_copper_obstacles'));
    turns.push(definition.mutation?.type === 'offset-hole'
      ? call('gated_repair_hole', { holeId: definition.mutation.holeId })
      : call('gated_repair_outline'));
  }
  if (definition.expected.finalStatus.endsWith('_with_eco')) turns.push(call('build_eco_checklist'));
  turns.push({ content: '依据工具结果结束验收。' });
  return createMockLlmClient(turns, { model });
}

function fixtureEdaClient() {
  let sequence = 0;
  const sessions = new Map();
  return {
    async formatValidate(filename) {
      // Keep the fixture validator deterministic. The EDA bridge still compares both snapshots.
      try {
        readPatchDocument(await readFile(filename, 'utf8'));
        return { ok: true, valueOk: true, summary: { error: 0, warning: 0, info: 0 }, problems: [] };
      } catch (error) {
        return { ok: false, error: { message: error.message } };
      }
    },
    async openProject(manifest, { headless }) {
      const board = await loadBoardFromPath(manifest, { pcbMember });
      const sessionId = ++sequence;
      sessions.set(sessionId, board.id);
      return { sessionId, headless, pcbs: [{ uuid: board.id, name: board.label }] };
    },
    async invoke(sessionId, _code, { args }) {
      if (!sessions.has(sessionId) || sessions.get(sessionId) !== args.pcbUuid) throw new Error('Wrong fixture PCB session');
      return { passed: true, details: [] };
    },
    async closeSession(sessionId) {
      if (!sessions.delete(sessionId)) throw new Error('Unknown fixture PCB session');
    },
  };
}

function withDrcRegression(client) {
  let measurements = 0;
  return {
    formatValidate: (...args) => client.formatValidate(...args),
    openProject: (...args) => client.openProject(...args),
    closeSession: (...args) => client.closeSession(...args),
    async invoke(...args) {
      const snapshot = await client.invoke(...args);
      if (typeof snapshot?.passed !== 'boolean' || !Array.isArray(snapshot.details) || ++measurements !== 2) return snapshot;
      return { passed: false, details: [...snapshot.details, { name: 'Clearance', items: ['Fixture regression'] }] };
    },
  };
}

function selectCases(caseIds) {
  if (caseIds === undefined) return definitions;
  if (!Array.isArray(caseIds)) throw new TypeError('caseIds must be an array');
  const requested = new Set(caseIds);
  for (const id of requested) {
    if (!definitions.some((entry) => entry.id === id)) throw new Error('Unknown evaluation case ' + id);
  }
  return definitions.filter(({ id }) => requested.has(id));
}

async function assess(definition, run) {
  const expected = definition.expected;
  const repair = run.repairResult;
  const report = run.evidenceFiles && JSON.parse(await readFile(run.evidenceFiles.reportJson, 'utf8'));
  const checks = {
    finalStatus: run.finalStatus === expected.finalStatus,
    sourceUnchanged: report?.evidence.sourceUnchanged === true,
    evidenceBundle: Boolean(report?.evidence.outputs.reportHtmlSha256 && report?.evidence.outputs.agentTraceSha256),
  };
  if (expected.finalStatus === 'pass') checks.zeroEdits = repair === null && run.latestAnalysis?.result.status === 'pass';
  if (expected.finalStatus === 'repaired') {
    checks.committed = repair?.committed === true && repair.afterSha256 !== repair.beforeSha256
      && report?.evidence.outputs.copyPcbSha256 === repair.afterSha256;
    checks.gates = formatGateNames.every((name) => repair?.gates[name]?.passed === true && !repair.gates[name].skipped);
  }
  if (expected.initialOutsideAreaMm2 !== undefined) {
    checks.outsideArea = repair?.beforeAnalyze?.result.cavity_checks?.some((slice) =>
      slice.candidate?.outside_area_mm2 === expected.initialOutsideAreaMm2) === true;
  }
  if (expected.initialHoleOffsetMm !== undefined) {
    checks.initialHoleOffset = repair?.beforeAnalyze?.result.hole_checks?.[0]?.measurements?.[0]?.offset_mm === expected.initialHoleOffsetMm;
    checks.finalHoleOffset = run.latestAnalysis?.result.hole_checks?.[0]?.measurements?.[0]?.offset_mm === expected.finalHoleOffsetMm;
  }
  if (expected.ecoNet) {
    checks.zeroEdits = repair?.committed === false && repair.afterSha256 === repair.beforeSha256
      && report?.evidence.outputs.copyPcbSha256 === repair.beforeSha256;
    checks.ecoNet = run.ledger.ecoItems.some(({ netName }) => netName === expected.ecoNet);
    checks.markers = run.ledger.markers.some(({ type }) => type === 'circle' || type === 'point');
  }
  if (expected.failedGate) {
    const gate = repair?.gates[expected.failedGate];
    checks.gateRegression = repair?.failedGates?.includes(expected.failedGate) === true
      && gate?.passed === false && gate.addedCount > 0;
    checks.rollbackIntegrity = repair?.rolledBack === true && repair.restoredSha256 === repair.beforeSha256
      && report?.evidence.outputs.copyPcbSha256 === repair.beforeSha256;
    checks.eco = run.ledger.ecoItems.some(({ category }) => category === 'gate_failure');
  }
  return { checks, passed: Object.values(checks).every((value) => value === true) };
}

function rate(cases, expectedStatus) {
  const matching = expectedStatus ? cases.filter(({ expected }) => expected.finalStatus === expectedStatus) : cases;
  return matching.length ? matching.filter(({ passed }) => passed).length / matching.length : null;
}

function identity(cases, key) {
  const names = new Set(cases.map(({ modelInfo }) => modelInfo?.[key]).filter(Boolean));
  return names.size > 1 ? 'mixed' : names.values().next().value ?? null;
}

export async function runEvaluationSuite({ llmClientFactory = scriptedClient, edaClientFactory, workRoot, caseIds } = {}) {
  const selected = selectCases(caseIds);
  const parent = await prepareWorkDir(workRoot ?? tmpdir(), outputGuards);
  const runDirectory = await mkdtemp(path.join(parent, 'fit-eval-'));
  const cases = [];
  for (const definition of selected) {
    const workDir = path.join(runDirectory, definition.id);
    await mkdir(workDir);
    const options = await prepareCase(definition, workDir);
    const entry = { id: definition.id, acceptance: definition.acceptance, expected: definition.expected, workDir,
      ...(definition.simulateDrcRegression ? { simulatedDrcRegression: true } : {}) };
    let llmClient;
    try {
      llmClient = await llmClientFactory(structuredClone(definition));
      if (typeof llmClient?.chat !== 'function') throw new Error('llmClientFactory must return a chat client');
      const client = edaClientFactory ? await edaClientFactory(structuredClone(definition)) : fixtureEdaClient();
      if (typeof client?.formatValidate !== 'function') throw new Error('edaClientFactory must return an EDA client');
      const edaClient = definition.simulateDrcRegression ? withDrcRegression(client) : client;
      const run = await runFitAgent({ ...options, llmClient, edaClient });
      cases.push({
        ...entry, ...await assess(definition, run),
        finalStatus: run.finalStatus, actualStatus: run.finalStatus, durationMs: run.durationMs, modelInfo: run.modelInfo, summary: run.summary,
        evidenceFiles: run.evidenceFiles, repairOutcome: run.ledger.repairOutcome, ecoItems: run.ledger.ecoItems,
        markerCount: run.ledger.markers.length,
      });
    } catch (error) {
      cases.push({
        ...entry, passed: false, finalStatus: 'unknown', actualStatus: 'unknown', durationMs: 0,
        modelInfo: { provider: llmClient?.provider ?? null, model: llmClient?.model ?? null }, error: error.message,
      });
    }
  }
  return {
    schema: 'jlc-pcb-fit-evaluation/v1', vendor: identity(cases, 'provider'), model: identity(cases, 'model'),
    edaMode: edaClientFactory ? 'provided' : 'fixture',
    passedCases: cases.filter(({ passed }) => passed).length, totalCases: cases.length,
    passRate: rate(cases), safeRepairRate: rate(cases, 'repaired'), highRiskBlockRate: rate(cases, 'blocked_with_eco'),
    rollbackIntegrityRate: rate(cases, 'rolled_back_with_eco'),
    avgDurationMs: cases.length ? cases.reduce((ms, entry) => ms + entry.durationMs, 0) / cases.length : null,
    cases,
  };
}

export function mergeEvaluationReports(reports) {
  if (!Array.isArray(reports) || !reports.length || reports.some((report) =>
    report?.schema !== 'jlc-pcb-fit-evaluation/v1' || !Array.isArray(report.cases))) {
    throw new Error('Supply one or more jlc-pcb-fit-evaluation/v1 reports to merge');
  }
  return { schema: 'jlc-pcb-fit-evaluation-comparison/v1', models: structuredClone(reports) };
}

async function main(args) {
  const { values } = parseArgs({
    args, options: {
      provider: { type: 'string', default: 'mock' }, model: { type: 'string' }, 'base-url': { type: 'string' },
      'work-root': { type: 'string' }, case: { type: 'string', multiple: true }, out: { type: 'string' },
      merge: { type: 'string', multiple: true }, help: { type: 'boolean' },
    },
  });
  if (values.help) return { usage: 'node benchmarks/eval-suite.mjs [--provider mock] [--model NAME] [--base-url URL]'
    + ' [--work-root DIR] [--case ID] [--out PATH]\nOr use --merge REPORT --merge REPORT [--out PATH]' };
  let report;
  if (values.merge) {
    const files = await Promise.all(values.merge.map((filename) => readFile(filename, 'utf8')));
    report = mergeEvaluationReports(files.map((text) => JSON.parse(text)));
  } else {
    const client = values.provider === 'mock' ? null
      : createLlmClient({ provider: values.provider, model: values.model, baseUrl: values['base-url'] });
    report = await runEvaluationSuite({
      llmClientFactory: client ? () => client : (definition) => scriptedClient(definition, values.model),
      workRoot: values['work-root'], caseIds: values.case,
    });
    if (report.passRate !== 1) process.exitCode = 1;
  }
  if (values.out) await writeOutputJson(values.out, report, outputGuards);
  return report;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.stdout.write(JSON.stringify(await main(process.argv.slice(2))) + '\n');
  } catch (error) {
    process.exitCode = 1;
    process.stdout.write(JSON.stringify({ ok: false, error: error.message }) + '\n');
  }
}
