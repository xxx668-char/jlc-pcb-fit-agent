#!/usr/bin/env node
import { mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { analyze } from './acceptance.js';
import { loadBoardFromPath, loadStlFromPath } from './node-io.js';
import { patchMoveNpthHole, patchTrimAxisAlignedOutline } from './patcher.js';
import { offlineHtml } from './report.js';

const commands = {
  analyze: {
    required: ['old', 'new', 'stl', 'rules'],
    optional: ['old-pcb', 'new-pcb', 'out-json', 'out-html'],
    switches: ['strict-exit'],
  },
  'patch-hole': {
    required: ['pcb', 'hole-id', 'target-x', 'target-y'],
    optional: ['min-copper-clearance', 'min-edge-clearance', 'out'],
    switches: [],
  },
  'patch-outline': {
    required: ['old', 'new-pcb-file', 'stl', 'rules'],
    optional: ['old-pcb', 'min-copper-clearance', 'extra-margin', 'out'],
    switches: [],
  },
};

function readOptions(command, argv) {
  if (!Object.hasOwn(commands, command)) throw new Error('支持的命令为 analyze、patch-hole、patch-outline');
  const { required, optional, switches } = commands[command];
  const values = Object.create(null);
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const equal = argument.indexOf('=');
    const flag = equal < 0 ? argument : argument.slice(0, equal);
    const name = flag.slice(2);
    if (!flag.startsWith('--') || ![...required, ...optional, ...switches].includes(name)) throw new Error(`未知参数 ${flag}`);
    if (Object.hasOwn(values, name)) throw new Error(`参数重复 ${flag}`);
    if (switches.includes(name)) {
      if (equal >= 0) throw new Error(`${flag} 无需参数值`);
      values[name] = true;
    } else {
      const value = equal < 0 ? argv[++index] : argument.slice(equal + 1);
      if (!value || (equal < 0 && value.startsWith('--'))) throw new Error(`${flag} 缺少参数值`);
      values[name] = value;
    }
  }
  const missing = required.filter((name) => !Object.hasOwn(values, name));
  if (missing.length) throw new Error(`缺少必填参数 ${missing.map((name) => '--' + name).join(', ')}`);
  return values;
}

function numeric(options, name) {
  if (options[name] === undefined) return undefined;
  const value = Number(options[name]);
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(options[name]) || !Number.isFinite(value)) {
    throw new Error(`--${name} 须为有限数值`);
  }
  return value;
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const readPcb = async (file) => decoder.decode(await readFile(file));
const readRules = async (file) => JSON.parse(await readFile(file, 'utf8'));
const stringify = (value) => JSON.stringify(value) + '\n';

async function runAnalysis(options, command) {
  const [baseline, candidate, shell, rules] = await Promise.all([
    loadBoardFromPath(options.old, { pcbMember: options['old-pcb'] }),
    loadBoardFromPath(options.new, { pcbMember: options['new-pcb'] }),
    loadStlFromPath(options.stl),
    readRules(options.rules),
  ]);
  const analysis = await analyze(baseline, candidate, shell, rules);
  const envelope = { ok: true, command, ...analysis };
  if (options['out-json']) await writeFile(options['out-json'], stringify(envelope));
  if (options['out-html']) await writeFile(options['out-html'], offlineHtml(analysis.result));
  if (options['strict-exit'] && analysis.result.status !== 'pass') process.exitCode = 1;
  return envelope;
}

async function writePatch(filename, bytes) {
  // Stage beside the destination so rename commits a complete file on the same volume.
  const destination = path.resolve(filename);
  const directory = await mkdtemp(path.join(path.dirname(destination), '.epcb2-patch-'));
  const staged = path.join(directory, 'patch.epcb2');
  try {
    await writeFile(staged, bytes, { flag: 'wx' });
    await rename(staged, destination);
  } finally {
    await rm(staged, { force: true });
    await rmdir(directory);
  }
}

async function runPatch(options, command) {
  const minCopperClearanceMm = numeric(options, 'min-copper-clearance');
  let result;
  if (command === 'patch-hole') {
    result = patchMoveNpthHole({
      epcb2Text: await readPcb(options.pcb),
      holeId: options['hole-id'],
      targetXyMm: [numeric(options, 'target-x'), numeric(options, 'target-y')],
      minCopperClearanceMm,
      minEdgeClearanceMm: numeric(options, 'min-edge-clearance'),
    });
  } else {
    const [epcb2Text, baselineBoard, shellBytes, rules] = await Promise.all([
      readPcb(options['new-pcb-file']),
      loadBoardFromPath(options.old, { pcbMember: options['old-pcb'] }),
      readFile(options.stl),
      readRules(options.rules),
    ]);
    result = patchTrimAxisAlignedOutline({
      epcb2Text, baselineBoard, shellBytes, rules, minCopperClearanceMm,
      extraMarginMm: numeric(options, 'extra-margin'),
    });
  }
  if (options.out && result.applied) await writePatch(options.out, result.patchedText);
  return { ok: true, command, ...result };
}

const [command, ...args] = process.argv.slice(2);
try {
  const options = readOptions(command, args);
  const envelope = command === 'analyze' ? await runAnalysis(options, command) : await runPatch(options, command);
  process.stdout.write(stringify(envelope));
} catch (error) {
  process.exitCode = 1;
  process.stdout.write(stringify({ ok: false, command: command ?? null, error: error.message }));
}
