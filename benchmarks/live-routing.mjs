import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, cp, rm } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { samples } from './routing-fixtures.mjs';
import { executeGatedRepair } from '../packages/eda-bridge/src/transaction.js';
import { createEdaCliClient } from '../packages/eda-bridge/src/cli-client.js';
for (const [name, text, action] of samples)
  test('native copper ' + name, { timeout: 160000 }, async (t) => {
    const root = await mkdtemp(path.resolve('tmp', 'live-route-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
    const dir = path.join(root, 'input');
    await cp('benchmarks/electrical', dir, { recursive: true });
    const f = path.join(dir, 'pcb/PCB1.epcb2');
    await writeFile(f, text);
    const client = createEdaCliClient({ tempDir: root });
    const repair = await executeGatedRepair({
      client,
      candidateProjectDir: dir,
      workDir: root,
      action: { ...action, sourceSha256: createHash('sha256').update(text).digest('hex') },
    });
    assert.equal(await readFile(f, 'utf8'), text);
    if (name === 'dangling') {
      const d = repair.gates.drc;
      assert.equal(repair.committed, false);
      assert.equal(repair.rolledBack, true);
      assert.equal(d.beforeTotal, d.afterTotal);
      assert.ok(d.addedSignatures.length > 0);
      assert.equal(await readFile(repair.copyPcbPath, 'utf8'), text);
      console.log(name, d.beforeTotal, d.afterTotal, 'rollback verified');
      return;
    }
    assert.ok(repair.committed, JSON.stringify([repair.reason, repair.gates]).slice(-1800));
    const d = repair.gates.drc;
    assert.ok(d.nativeReadback.verified);
    if (name === 'follow') assert.equal(d.nativeReadback.lines.length, 1);
    if (name === 'via') assert.equal(d.nativeReadback.vias.length, 1);
    console.log(name, d.beforeTotal, d.afterTotal, JSON.stringify(d.nativeReadback));
  });
