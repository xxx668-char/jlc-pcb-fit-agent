import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { drawPlot, loadBoardFromPath, loadStlFromPath, offlineHtml, validateRules } from '../../core-geometry/src/index.js';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const errorText = (error) => error instanceof Error ? error.message : String(error);

export async function readInputSnapshot({ oldPath, newProjectDir, newPcbMember, stlPath, rulesPath }) {
  if (!stlPath) {
    const candidate = await loadBoardFromPath(newProjectDir, { pcbMember: newPcbMember });
    return { candidate, errors: [], hashes: { candidateSha256: candidate.sha256 } };
  }
  const resources = await Promise.allSettled([
    loadBoardFromPath(oldPath),
    loadBoardFromPath(newProjectDir, { pcbMember: newPcbMember }),
    loadStlFromPath(stlPath),
    readFile(rulesPath),
  ]);
  const [baseline, candidate, shell, rulesBytes] = resources.map(({ value }) => value);
  const errors = resources.flatMap((resource, index) => resource.status === 'rejected'
    ? [{ input: ['baseline', 'candidate', 'stl', 'rules'][index], error: errorText(resource.reason) }]
    : []);
  let rules;
  if (rulesBytes) {
    try {
      rules = validateRules(JSON.parse(rulesBytes.toString('utf8').replace(/^\uFEFF/, '')));
    } catch (error) {
      errors.push({ input: 'rules', error: errorText(error) });
    }
  }
  return {
    baseline, candidate, shell, rules, errors,
    hashes: {
      baselineSha256: baseline?.sha256 ?? null,
      candidateSha256: candidate?.sha256 ?? null,
      stlSha256: shell ? hash(new Uint8Array(await shell.arrayBuffer())) : null,
      rulesSha256: rulesBytes ? hash(rulesBytes) : null,
    },
  };
}

export async function inspectEvidence(options, snapshot, repair) {
  const current = await readInputSnapshot({ ...options, newPcbMember: snapshot.candidate?.member ?? options.newPcbMember })
    .catch(error => ({ hashes: { candidateSha256: null }, errors: [{ input: 'candidate', error: errorText(error) }] }));
  const errors = [...current.errors];
  let copySha256 = null;
  if (repair?.copyPcbPath) {
    try {
      copySha256 = hash(await readFile(repair.copyPcbPath));
    } catch (error) {
      errors.push({ input: 'repair copy', error: errorText(error) });
    }
  }
  return {
    inputs: snapshot.hashes,
    originalAfter: current.hashes,
    sourceUnchanged: !snapshot.errors.length && !current.errors.length && Object.entries(snapshot.hashes)
      .every(([key, value]) => value !== null && current.hashes[key] === value),
    outputs: {
      selectedPcbSha256: repair?.committed ? copySha256 : current.hashes.candidateSha256,
      copyPcbSha256: copySha256,
    },
    errors,
  };
}

export async function resolvedPath(filename) {
  const absolute = path.resolve(filename);
  try {
    return await realpath(absolute);
  } catch (error) {
    const parent = path.dirname(absolute);
    if (error.code !== 'ENOENT' || parent === absolute) throw error;
    return path.join(await resolvedPath(parent), path.basename(absolute));
  }
}

const within = (directory, filename) => {
  const relative = path.relative(directory, filename);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};

async function guardOutput(filename, { oldPath, newProjectDir, stlPath, rulesPath }) {
  const [output, old, candidate, stl, rules] = await Promise.all(
    [filename, oldPath, newProjectDir, stlPath, rulesPath].map((entry) => entry && resolvedPath(entry)),
  );
  const oldInfo = old ? await stat(old).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }) : null;
  const oldProject = oldInfo?.isDirectory() ? old : /\.eprj3$/i.test(old ?? '') ? path.dirname(old) : null;
  if ((candidate && within(candidate, output)) || (oldProject && within(oldProject, output))
      || [old, stl, rules].some((input) => input && path.relative(input, output) === '')) {
    throw new Error('Output must be separate from the original PCB projects and inputs');
  }
}

export async function prepareWorkDir(workDir, options) {
  const directory = await resolvedPath(workDir);
  await guardOutput(directory, options);
  await mkdir(directory, { recursive: true });
  return directory;
}

export async function writeOutputJson(filename, value, options) {
  const destination = path.resolve(filename);
  await guardOutput(destination, options);
  const directory = await prepareWorkDir(path.dirname(destination), options);
  const staging = await mkdtemp(path.join(directory, '.fit-trace-'));
  const staged = path.join(staging, 'trace.json');
  try {
    await writeFile(staged, json(value), { flag: 'wx' });
    await rename(staged, path.join(directory, path.basename(destination)));
  } finally {
    await rm(staged, { force: true });
    await rmdir(staging);
  }
}

const escapeHtml = (value) => String(value ?? '—').replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

function renderEvidenceHtml(run, evidence) {
  const gates = Object.entries(run.ledger.repairOutcome?.gates ?? {});
  const items = run.ledger.ecoItems;
  const plot = run.latestAnalysis?.plot;
  const visualization = plot ? `<figure><canvas id="fit-plot" aria-label="板壳装配俯视图"
  style="width:100%;height:300px"></canvas><figcaption>蓝线为新板，绿虚线为旧板，橙线为内腔。</figcaption></figure>
  <script>const draw = ${drawPlot.toString()}; draw(document.getElementById('fit-plot'),
  ${JSON.stringify(plot).replaceAll('<', '\\u003c')});</script>` : '';
  const rows = Object.entries({ ...evidence.inputs, ...evidence.outputs }).map(([name, value]) =>
    '<li>' + escapeHtml(name) + ' <code>' + escapeHtml(value) + '</code></li>').join('');
  const section = `<section class="report-part"><h2>Agent 判定 · ${escapeHtml(run.finalStatus)}</h2>
  <p>${escapeHtml(run.summary)}</p>
  ${gates.length ? '<h3>修复门禁</h3><ul>' + gates.map(([name, gate]) =>
    '<li>' + escapeHtml(name) + ' · ' + (gate.skipped ? '已跳过' : gate.passed ? '通过' : '未通过') + '</li>').join('') + '</ul>' : ''}
  ${items.length ? '<h3>人工 ECO</h3><ul>' + items.map((item) =>
    '<li>' + escapeHtml(item.message) + '。' + escapeHtml(item.action) + '</li>').join('') + '</ul>' : ''}
  <details><summary>输入与 PCB 输出 SHA-256</summary><ul>${rows}</ul></details></section>`;
  return offlineHtml(run.latestAnalysis?.result ?? { status: 'unknown' })
    .replace('</h1>', () => '</h1>' + visualization + section);
}

async function publishBundle(staging, directory, names) {
  const lock = path.join(directory, '.fit-evidence-publish');
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt === 10) throw new Error('Another evidence publisher holds the output directory lock');
      await delay(25);
    }
  }
  try {
    // Publish the JSON manifest last so it describes the published HTML and trace.
    for (const name of names) await rename(path.join(staging, name), path.join(directory, name));
  } finally {
    await rmdir(lock);
  }
}

export async function writeEvidenceBundle(workDir, options, run, evidence) {
  const directory = await prepareWorkDir(workDir, options);
  const names = ['report.html', 'agent-trace.json', 'report.json'];
  await Promise.all(names.map((name) => guardOutput(path.join(directory, name), options)));
  const evidenceFiles = {
    reportHtml: path.join(directory, names[0]),
    agentTrace: path.join(directory, names[1]),
    reportJson: path.join(directory, names[2]),
  };
  const html = renderEvidenceHtml(run, evidence);
  const trace = json({ schema: 'jlc-pcb-fit-agent-trace/v1', finalStatus: run.finalStatus, evidence, ...run.ledger });
  const report = json({
    schema: 'jlc-pcb-fit-agent-report/v1', ...run, evidenceFiles,
    evidence: { ...evidence, outputs: { ...evidence.outputs, reportHtmlSha256: hash(html), agentTraceSha256: hash(trace) } },
  });
  const staging = await mkdtemp(path.join(directory, '.fit-evidence-'));
  try {
    await Promise.all([html, trace, report].map((content, index) => writeFile(path.join(staging, names[index]), content)));
    await publishBundle(staging, directory, names);
  } finally {
    await Promise.all(names.map((name) => rm(path.join(staging, name), { force: true })));
    await rmdir(staging);
  }
  return evidenceFiles;
}
