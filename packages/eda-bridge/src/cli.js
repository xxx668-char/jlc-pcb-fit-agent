#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createEdaCliClient, executeGatedRepair, runProjectPcbDrc } from './index.js';

const commands = {
  doctor: { required: [] },
  validate: { required: ['file'] },
  drc: { required: ['project'], optional: ['pcb', 'headless'] },
  'gated-repair': {
    required: ['old', 'new-project', 'stl', 'rules', 'action'],
    optional: ['hole-id', 'target-x', 'target-y', 'work-dir'],
    switches: ['skip-drc'],
  },
};

function readOptions(command, input) {
  if (!Object.hasOwn(commands, command)) throw new Error('Expected doctor, validate, drc, or gated-repair');
  const { required, optional = [], switches = [] } = commands[command];
  const args = [...input];
  // Node's argument parser expects an equals sign for values beginning with a minus sign.
  for (let i = 0; i + 1 < args.length; i++) {
    if (['--target-x', '--target-y'].includes(args[i]) && /^-(?:\d|\.\d)/.test(args[i + 1])) {
      args.splice(i, 2, `${args[i]}=${args[i + 1]}`);
    }
  }
  const { values } = parseArgs({
    args,
    options: Object.fromEntries([
      ...[...required, ...optional].map((flag) => [flag, { type: 'string' }]),
      ...switches.map((flag) => [flag, { type: 'boolean' }]),
    ]),
  });
  for (const flag of required) {
    if (!values[flag]?.trim()) throw new Error(`Missing required option --${flag}`);
  }
  return values;
}

function targetCoordinate(values, flag) {
  const input = values[flag];
  const value = Number(input);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(input ?? '') || !Number.isFinite(value)) {
    throw new Error(`--${flag} must be a finite number in mm`);
  }
  return value;
}

function repairAction(values) {
  const type = values.action;
  if (type === 'patch-outline') return { type };
  if (type !== 'patch-hole') throw new Error('--action must be patch-hole or patch-outline');
  const holeId = values['hole-id'];
  if (!holeId?.trim()) throw new Error('patch-hole requires --hole-id');
  return { type, holeId, targetXyMm: [targetCoordinate(values, 'target-x'), targetCoordinate(values, 'target-y')] };
}

async function run(command, values) {
  const client = createEdaCliClient();
  if (command === 'doctor') return client.doctor();
  if (command === 'validate') return client.formatValidate(values.file);
  if (command === 'drc') {
    const headless = values.headless ?? 'true';
    if (headless !== 'true' && headless !== 'false') throw new Error('--headless must be true or false');
    return { ok: true, ...await runProjectPcbDrc(client, values.project, { pcbName: values.pcb, headless: headless === 'true' }) };
  }
  const action = repairAction(values);
  const rules = JSON.parse(values.rules.trimStart().startsWith('{') ? values.rules : await readFile(values.rules, 'utf8'));
  return executeGatedRepair({
    client, rules, action, baselinePath: values.old, candidateProjectDir: values['new-project'],
    stlPath: values.stl, workDir: values['work-dir'], runLiveDrc: !values['skip-drc'],
  });
}

const [command, ...argv] = process.argv.slice(2);
try {
  const result = await run(command, readOptions(command, argv));
  if (result.ok === false) process.exitCode = 1;
  process.stdout.write(JSON.stringify({ command, ...result }) + '\n');
} catch (error) {
  process.exitCode = 1;
  process.stdout.write(JSON.stringify({ ok: false, command: command ?? null, error: error.message }) + '\n');
}
