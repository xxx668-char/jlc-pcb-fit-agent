// Each stage runs in an independent snapshot. No edits or launches against source projects.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const root = path.resolve(import.meta.dirname, '..');
const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const version = json(path.join(root, 'package.json')).version;
const dir = path.join(root, 'tmp');
fs.mkdirSync(dir, { recursive: true });
if (path.relative(dir, fs.realpathSync(dir))) throw Error('No linked scratch directory');
const cwd = fs.mkdtempSync(path.join(dir, 'stage-' + version + '-'));
console.log('Snapshot', cwd);
const copy = (a, b = a) =>
  fs.cpSync(path.join(root, a), path.join(cwd, b), {
    recursive: true,
    filter: (f) => {
      if (fs.lstatSync(f).isSymbolicLink()) throw Error('No linked paths in snapshot: ' + f);
      return true;
    },
  });
for (const item of [
  'packages',
  'scripts',
  'skills',
  'package.json',
  'package-lock.json',
  'extension/src',
  'extension/extension.json',
  'extension/build.mjs',
  'benchmarks',
  'node_modules/three',
  'node_modules/three-mesh-bvh',
  'tmp/local-model/qwen.gguf',
  'tmp/local-model/node_modules',
])
  copy(item);
const report = { version, started: new Date().toISOString(), checks: [] };
const digest = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
report.sourceSha256 = createHash('sha256')
  .update(
    ['packages', 'benchmarks', 'extension', 'scripts', 'skills']
      .flatMap((folder) =>
        fs
          .readdirSync(path.join(cwd, folder), { recursive: true })
          .sort()
          .map((f) => path.join(folder, f))
          .filter((f) => fs.statSync(path.join(cwd, f)).isFile())
          .map((f) => f + digest(path.join(cwd, f))),
      )
      .join('\n'),
  )
  .digest('hex');
const suites = [
  ['build', 'run', 'ext:build'],
  ['unit', 'test'],
  ['ui', 'run', 'test:ui'],
  ['board', 'run', 'test:studio'],
  [
    'baseline',
    'run',
    'eval:models',
    '--',
    '--provider',
    'mock',
    '--model',
    'deterministic-reference-v1',
    '--out',
    'tmp/eval.json',
  ],
  ['format', 'run', 'test:live-eda', '--', '--out', 'tmp/format.json'],
  ['drc', 'run', 'test:live-eda', '--', '--live-drc'],
  ['quiet', 'run', 'test:live-quiet'],
  ['agent', 'run', 'test:live-agent'],
  ['studio', 'run', 'test:live-studio'],
  ['qwen', 'run', 'test:live-qwen'],
  ['electrical', 'run', 'test:live-electrical'],
];
for (const [key, cmd] of Object.entries(json(path.join(cwd, 'package.json')).scripts))
  if (key.startsWith('test:release-')) suites.push([key.slice(13), 'run', key]);
for (const [name, ...args] of suites) {
  if (name === 'drc' && process.env.WAIT_EDA_PID) {
    const pid = Number(process.env.WAIT_EDA_PID);
    if (!Number.isInteger(pid) || pid < 1) throw Error('Invalid predecessor PID');
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch (e) {
        if (e.code === 'ESRCH') break;
        throw e;
      }
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }
  }
  const started = Date.now();
  const npm =
    process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  const tmp = path.join(cwd, 'tmp');
  const log = path.join(cwd, name + '.log');
  const fd = fs.openSync(log, 'w');
  const r = spawnSync(process.execPath, [npm, ...args], {
    cwd,
    env: { ...process.env, TEMP: tmp, TMP: tmp, TMPDIR: tmp, npm_config_cache: path.join(tmp, 'npm-cache') },
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  });
  fs.closeSync(fd);
  const body = fs.readFileSync(log, 'utf8');
  const row = { name, exit: r.status, ms: Date.now() - started };
  for (const metric of ['pass', 'fail', 'skipped', 'cancelled']) {
    const match = body.match(new RegExp('ℹ ' + metric + ' (\\d+)'));
    if (match) row[metric] = Number(match[1]);
  }
  if (!r.status && ['format', 'drc', 'baseline'].includes(name)) {
    const data = json(
      path.join(
        cwd,
        name === 'baseline'
          ? 'tmp/eval.json'
          : name === 'format'
            ? 'tmp/format.json'
            : 'benchmarks/results/live-eda-e2e-latest.json',
      ),
    );
    Object.assign(row, {
      pass: data.passedCases,
      fail: data.failedCases ?? data.totalCases - data.passedCases,
      skipped: data.skippedCases ?? 0,
    });
    if (name === 'drc') {
      row.checked = data.drcSnapshotCount;
      row.unchanged = data.cases.filter((x) => x.sourceUnchanged).length;
      row.hidden = data.headless;
      if (!row.hidden || row.unchanged !== data.cases.length) row.fail++;
    }
  }
  console.log(name, JSON.stringify(row));
  report.checks.push(row);
  report.updated = new Date().toISOString();
  fs.writeFileSync(path.join(cwd, 'report.json'), JSON.stringify(report, null, 2));
  if (r.status !== 0 || (row.skipped && name !== 'quiet') || row.cancelled || row.fail) {
    process.exitCode = 1;
    console.log(body.slice(-800));
  }
}
