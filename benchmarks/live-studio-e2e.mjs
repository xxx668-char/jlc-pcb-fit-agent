import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createEdaCliClient } from '../packages/eda-bridge/src/index.js';
import { createDashboardServer } from '../packages/ui-dashboard/src/server.js';
import { createRepairStore } from '../packages/ui-dashboard/src/repairs.js';
import { verifyArchive } from '../packages/ui-dashboard/test/verify-archive.js';
import { resolvedPath } from '../packages/fit-agent/src/evidence.js';

test(
  'Browser gesture through native DRC, ZIP, selection and bundled assistant',
  { timeout: 300000 },
  async (t) => {
    const tmp = path.resolve('tmp');
    assert.equal(path.relative(tmp, await resolvedPath(tmp)), '');
    await mkdir(tmp, { recursive: true });
    const dir = await mkdtemp(path.join(tmp, 'studio-live-'));
    const out = path.join(tmp, 'studio');
    await mkdir(out, { recursive: true });
    const file = path.resolve('benchmarks/pro-datum/RevA/pcb/PCB1.epcb2');
    const before = await readFile(file);
    const cli = createEdaCliClient({ tempDir: dir, isolatedProjectRoot: dir });
    const server = createDashboardServer({ quietDelivery: true,
      repairs: createRepairStore(path.join(dir, 'deliveries')),
      openClient: () => cli,
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    const url = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch({ channel: 'chrome' });
    t.after(async () => {
      await browser.close();
      server.closeAllConnections();
      server.close();
      await cli.closeOwnedSessions();
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
      assert.deepEqual(await readFile(file), before);
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    const call = async (endpoint, data) => {
      const res = await fetch(url + endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      const body = await res.json();
      assert.ok(body.ok, body.error);
      return body;
    };
    const result = async (promise) => {
      const res = await promise;
      const lines = (await res.text()).trim().split('\n');
      const records = lines.map((line) => JSON.parse(line));
      const data = records.at(-1).result;
      assert.ok(data?.ok, data?.error ?? lines.at(-1).slice(0, 220));
      console.log(
        'progress',
        records.filter((e) => e.progress?.status === 'running').map((e) => e.progress.tool)
      );
      return data;
    };
    await page.goto(url);
    await page.waitForSelector('#btnRunAgent:enabled');
    await page.click('#btnOpenCustomModal');
    await page.click('[data-custom-preset="reva"]');
    await page.click('#btnCustomAnalyzeOnly');
    await page.waitForSelector('#customModal.hidden', { state: 'attached' });
    await page.click('#trial');
    await page.fill('#insetValue', '0.25');
    await page.locator('#insetValue').press('Tab');
    const resp = page.waitForResponse(url + '/api/run-agent', { timeout: 180000 });
    await page.click('#applyEdit');
    await page.waitForSelector('#btnRunAgent:enabled', { timeout: 180000 });
    console.log(
      'Browser result:',
      await page.locator('#toast').textContent(),
      await page.locator('.result-status').last().textContent()
    );
    const data = await result(resp);
    if (data.finalStatus !== 'repaired') console.log(data.repair?.reason, data.repair?.gates?.drc?.error);
    assert.equal(data.sourceUnchanged, true);
    assert.equal(data.finalStatus, 'repaired', data.summary);
    assert.equal(data.repair.gates.drc.addedCount, 0);
    assert.deepEqual(data.repair.patch.trimmed_sides, { maxX: 0.25 });
    const prefix = '/api/repairs/' + data.repairId;
    const download = await fetch(url + prefix + '/download.zip');
    console.log(
      'Verified gesture ZIP',
      await verifyArchive(Buffer.from(await download.arrayBuffer()), data.repair)
    );
    await page.waitForSelector('#btnRunAgent:enabled');
    await page.click('#overlap');
    await page.screenshot({ path: path.join(out, 'verified.png') });
    const { sessionId, pcbUuid } = await call(prefix + '/open-in-eda', {});
    await call('/api/eda-locate', { sessionId, primitiveIds: ['e2'] });
    const context = async () => (await call('/api/eda-active-context', { sessionId })).context;
    const selected = await context();
    assert.equal(selected.document.uuid, pcbUuid);
    assert.ok(selected.selectedIds.includes('e2'));
    // Only bridge the read API surface. UUIDs and selected IDs come from the live editor.
    const panel = await browser.newPage({ viewport: { width: 390, height: 720 } });
    panel.on('pageerror', (err) => errors.push(err.message));
    const html = await readFile('extension/iframe/index.html', 'utf8');
    await panel.route(url + '/native-panel', (r) =>
      r.fulfill({ contentType: 'text/html', body: html.replaceAll('http://127.0.0.1:4173', url) })
    );
    let latest = selected;
    await panel.exposeFunction('liveContext', async () => {
      latest = await context();
      return latest;
    });
    await panel.addInitScript(() => {
      let cached;
      const read = () =>
        (cached ??= window.liveContext().finally(() => {
          setTimeout(() => {
            cached = null;
          }, 500);
        }));
      window.eda = {
        dmt_Project: { getCurrentProjectInfo: async () => (await read()).project },
        dmt_SelectControl: { getCurrentDocumentInfo: async () => (await read()).document },
        pcb_SelectControl: { getAllSelectedPrimitives_PrimitiveId: async () => (await read()).selectedIds },
      };
    });
    await panel.goto(url + '/native-panel');
    await panel.waitForSelector('#releaseCanvas:visible');
    await panel.waitForFunction(() => document.getElementById('canvasCtxBox').textContent.includes('e2'));
    await panel.click('#askSelection');
    const readResp = panel.waitForResponse(url + '/api/run-agent');
    await panel.click('#btnRunCopilotAgent');
    const answer = await result(readResp);
    assert.equal(answer.focusTarget.primitiveId, 'e2');
    assert.equal(answer.repairId, null);
    assert.equal(answer.selection[0].holeMm, 1);
    await panel.waitForSelector('.measurement');
    await panel.screenshot({ path: path.join(out, 'panel-live.png'), fullPage: true });
    console.log('Live panel read', latest.document.uuid, answer.selection);
    const reviewResponse = panel.waitForResponse(url+'/api/run-agent');
    await panel.click('#reviewLayout');
    const checked = await result(reviewResponse);
    assert.equal(checked.layoutReview.sourceSha256,answer.ledger.inputs.candidateSha256);
    assert.equal(checked.repairId,null);
    assert.equal(checked.modelInfo.provider,'mock');
    await panel.locator('.layout-review').waitFor();
    assert.deepEqual((await context()).selectedIds,selected.selectedIds);
    assert.deepEqual(errors, []);
  }
);
