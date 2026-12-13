import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createEdaCliClient } from '../packages/eda-bridge/src/cli-client.js';
import { productionZip } from '../packages/ui-dashboard/src/production.js';
import { input, track } from './routing-fixtures.mjs';
import { patchElectrical } from '../packages/core-geometry/src/electrical.js';
import JSZip from 'jszip';
test('Pro silent native Gerber, BOM, placement, checksum and DRC', { timeout: 200000 }, async (t) => {
  const dir = await mkdtemp(path.resolve('tmp', 'mfg-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  const project = path.join(dir, 'source');
  await cp('benchmarks/electrical', project, { recursive: true });
  const file = path.join(project, 'pcb/PCB1.epcb2');
  const { patchedText } = patchElectrical(input, track);
  await writeFile(file, patchedText);
  const hash = createHash('sha256').update(patchedText).digest('hex');
  const client = createEdaCliClient({ tempDir: dir });
  const bytes = await productionZip({ newProjectDir: project, expectedSha256: hash }, dir, client);
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const report = JSON.parse(await zip.file('review.json').async('text'));
  assert.equal(report.drc, 0);
  assert.equal(report.sha256, hash);
  assert.equal(report.items.length, 1);
  for (const name of ['Gerber.zip', 'BOM.xlsx', 'Placement.xlsx']) {
    const data = await zip.file(name).async('nodebuffer');
    console.log(name, data.length);
    assert.equal(createHash('sha256').update(data).digest('hex'), report.files[name].sha256);
  }
  assert.equal(await readFile(file, 'utf8'), patchedText);
  const evidence = await mkdtemp(path.resolve('tmp', 'mfg-evidence-'));
  await writeFile(path.join(evidence,'demo-only.zip'),bytes,{flag:'wx'});
  console.log('Sample only',path.basename(evidence),report.sha256);
});
