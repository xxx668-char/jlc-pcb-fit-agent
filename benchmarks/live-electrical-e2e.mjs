import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createDashboardServer } from '../packages/ui-dashboard/src/server.js';
import { createRepairStore } from '../packages/ui-dashboard/src/repairs.js';
import { startLocalModel } from '../scripts/local-qwen.mjs';
import { verifyArchive } from '../packages/ui-dashboard/test/verify-archive.js';
import { readPatchDocument } from '../packages/core-geometry/src/epcb2.js';
import { resolvedPath } from '../packages/fit-agent/src/evidence.js';

test(
  'Qwen and Chrome connect real pads, then move a component on the delivered project with native readback',
  { timeout: 360000 },
  async (t) => {
    const tmp = path.resolve('tmp');
    assert.equal(path.relative(tmp, await resolvedPath(tmp)), '');
    const out = path.join(tmp, 'native-checks');
    await mkdir(out, { recursive: true });
    const root = await mkdtemp(path.join(tmp, 'electrical-live-'));
    const original = path.resolve('benchmarks/electrical/pcb/PCB1.epcb2');
    const before = await readFile(original);
    t.after(async () => {
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
      assert.deepEqual(await readFile(original), before);
    });
    const model = await startLocalModel(0);
    t.after(() => model.close());
    const server = createDashboardServer({ repairs: createRepairStore(path.join(root, 'repairs')) });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ channel: 'chrome' });
    t.after(() => browser.close());
    const p = await browser.newPage({ viewport: { width: 1440, height: 920 } }),
      errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    p.setDefaultTimeout(15000);
    await p.goto(url);
    await p.waitForSelector('#btnRunAgent:enabled');
    await p.click('#btnModelSettings');
    await p.selectOption('#agentProvider', 'local-qwen');
    await p.fill('#agentBaseUrl', model.baseUrl);
    await p.click('#saveSettings');
    async function load(dir) {
      await p.click('#btnOpenCustomModal');
      await p.click('[data-custom-preset=electrical]');
      if (dir) await p.fill('#customNewPath', dir);
      await p.click('#btnCustomApplyAgent');
      await p.waitForSelector('#customModal.hidden', { state: 'attached' });
      await p.waitForSelector('[data-prim-key="pad:e5"]');
    }
    async function edit(task, kind) {
      const wait = p.waitForResponse(url + '/api/run-agent');
      await p.fill('#agentTask', task);
      await p.click('#btnRunAgent');
      const res = await wait;
      const last = JSON.parse((await res.text()).trim().split('\n').at(-1));
      const plan = last.result ?? last;
      assert.ok(
        plan.proposalId,
        JSON.stringify([plan.error, plan.assistantMessage, plan.modelError, plan.selection])
      );
      assert.equal(plan.sketch.type, kind);
      assert.equal(plan.repairId, null);
      assert.equal(plan.modelInfo.provider, 'local-qwen');
      console.log('Qwen', plan.sketch);
      const response = p.waitForResponse(url + '/api/studio/commit', { timeout: 170000 });
      await p.getByRole('button', { name: '确认写入副本并检查 DRC' }).last().click();
      const data = await (await response).json();
      assert.ok(
        data.sourceUnchanged && data.repairId && data.repair.committed,
        data.error ?? JSON.stringify(data.repair?.gates)
      );
      const { repair } = data;
      const drc = repair.gates.drc;
      assert.equal(drc.beforeTotal, kind === 'track' ? 2 : 0);
      assert.equal(drc.afterTotal, 0);
      assert.ok(drc.nativeReadback.verified);
      assert.equal(repair.gates.geometry.enclosureChecked, false);
      const dl = await fetch(url + '/api/repairs/' + data.repairId + '/download.zip');
      const archive = await verifyArchive(Buffer.from(await dl.arrayBuffer()), repair);
      console.log('Electrical verification', JSON.stringify({ drc, archive }));
      await p.waitForFunction(
        () =>
          document.querySelectorAll('.result-status').length >= 3 &&
          document.querySelectorAll('.result-status')[2].textContent.includes('副本')
      );
      await p.screenshot({ path: path.join(out, kind + '.png') });
      return repair;
    }
    await load();
    await p.click('#kbOpen');
    await p.fill('#kbQuery','悬空');
    await p.waitForSelector('#kbResults details[open]');
    assert.match(await p.innerText('#kbResults'),/网络未接通/);
    await p.click('#kbDialog button');
    await p.click('#wiringOptions'); await p.click('#usePowerWidth');
    assert.equal(await p.inputValue('#wireWidth'),'0.5');
    await p.keyboard.press('Escape');
    await p.locator('[data-prim-key="pad:e5"]').first().click();
    await p
      .locator('[data-prim-key="pad:e6"]')
      .first()
      .click({ modifiers: ['Shift'] });
    const routed = await edit('请为选中的两个同网焊盘布线', 'track');
    const review=await fetch(url+'/api/production',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({repairId:routed.repairId})}).then(r=>r.json());
    assert.equal(review.review.items[0].refs[0],'R1');
    const prior = await readFile(routed.copyPcbPath, 'utf8');
    const wires = (text) =>
      readPatchDocument(text)
        .board.entries.filter((r) => r.type === 'LINE')
        .map((r) => [r.id, r.payload]);
    assert.equal(wires(prior).length, 2);
    assert.equal(await p.inputValue('#revisions'),'1');
    await p.click('#diffToggle'); await p.waitForSelector('#changeOverlay');
    await p.click('#older'); await p.waitForFunction(()=>document.querySelector('#revisions').value==='0');
    await p.click('#newer'); await p.waitForFunction(()=>document.querySelector('#revisions').value==='1');
    const moved = await edit('将 R1 移至 (3, 0.3) mm', 'move');
    assert.equal(await readFile(routed.copyPcbPath, 'utf8'), prior);
    assert.deepEqual(wires(await readFile(moved.copyPcbPath, 'utf8')), wires(prior));
    assert.equal(moved.gates.drc.nativeReadback.pins.length, 2);
    assert.equal(await p.inputValue('#revisions'),'2'); assert.deepEqual(errors, []);
  }
);
