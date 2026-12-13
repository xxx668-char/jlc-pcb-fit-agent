import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createDashboardServer } from '../packages/ui-dashboard/src/server.js';
import { createRepairStore } from '../packages/ui-dashboard/src/repairs.js';

test('PCB studio interaction', { timeout: 180000 }, async (t) => {
  const out = path.resolve('tmp/studio');
  await mkdir(out, { recursive: true });
  const root = await mkdtemp(path.join(out, 'check-'));
  const server = createDashboardServer({ repairs: createRepairStore(path.join(root, 'deliveries')) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader'] });
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  p.on('pageerror', (err) => {
    errors.push(err.message);
    console.error(err.message);
  });
  p.on('console', (m) => {
    if (m.type() === 'error') console.error(m.text().slice(0, 180));
  });
  p.setDefaultTimeout(10000);
  const click = (id) => p.click('#' + id);
  const shot = async (name) => {
    await p.screenshot({ path: path.join(out, name + '.png') });
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  };
  await p.goto(url);
  await p.waitForSelector('.assistant-result');
  const hasCard = (await p.locator('[data-sc-id="card-demo-hole-drift"]').count()) > 0;
  const scenario = async (id) => {
    await p.selectOption('#scenarioSelect', id);
    await p.waitForSelector('#btnRunAgent:enabled');
    assert.equal(await p.inputValue('#scenarioSelect'), id);
  };
  const ready = async () => {
    await p.waitForFunction(
      () =>
        document.querySelector('#assembly').dataset.ready === 'true' ||
        document.querySelector('#assemblyInfo').textContent.includes('不可用')
    );
    assert.match(await p.innerText('#assemblyInfo'), /STL · [1-9]/);
    const rendered = await p.evaluate(() => {
      const c = document.querySelector('#assembly canvas'),
        gl = c.getContext('webgl2'),
        px = new Uint8Array(c.width * c.height * 4);
      gl.readPixels(0, 0, c.width, c.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px.reduce((n, v, i) => n + (i % 4 === 3 && v > 0 ? 1 : 0), 0);
    });
    assert.ok(rendered > 1000, 'rendered pixels ' + rendered);
  };
  await t.test('assembly, rotation, drill preview and section', async () => {
    await shot('board');
    if (hasCard) {
      await click('drift');
      assert.match(await p.innerText('#editLabel'), /安装孔/);
      await shot('preview');
      await click('undo');
      await click('btnZoomFit');
    }
    await click('assemblyTab');
    await ready();
    await shot('assembly');
    const c = p.locator('#assembly canvas'),
      r = await c.boundingBox(),
      before = await c.screenshot();
    await p.mouse.move(r.x + 180, r.y + 180);
    await p.mouse.down();
    await p.mouse.move(r.x + 295, r.y + 246, { steps: 9 });
    await p.mouse.up();
    assert.notDeepEqual(before, await c.screenshot());
    await click('cutTab');
    await ready();
    await p.locator('#clip').press('ArrowRight');
    assert.match(await p.innerText('#assemblyInfo'), /剖面 Y/);
    await shot('section');
    await click('fit3d');
    const cube=await import('node:fs/promises').then(fs=>fs.readFile(new URL('../test/testfiles/cube-units/cube-mm.step',import.meta.resolve('occt-import-js'))));
    await p.setInputFiles('#shellStep',{name:'shell.step',mimeType:'application/step',buffer:cube});
    await click('apply3d');
    await p.waitForSelector('#fitDialog:not([open])',{state:'attached'});
    assert.match(await p.innerText('#assemblyInfo'),/STEP · 12 面.*板体/);
    await click('flatTab');
    await click('dualTab');
    await ready();
    assert.ok(await p.isVisible('#cadSvg'));
    assert.ok(await p.isVisible('#assembly canvas'));
    const pixels = () => p.locator('#assembly canvas').screenshot();
    const old = await pixels();
    if (hasCard) await click('drift');
    else await click('trial');
    await ready();
    assert.notDeepEqual(old, await pixels());
    await shot('dual');
    await click('undo');
    await click('flatTab');
  });
  await t.test('layer shortcuts, networks, dimensions and projected constraints', async () => {
    await click('flatTab');
    await scenario('four-layer-inner-block');
    await click('treeTab');
    await p.fill('#objectSearch', '3V3');
    await p.locator('#objects button').first().click();
    assert.match(await p.innerText('#selectionBar'), /3V3/);
    await p.keyboard.press('2');
    await p.keyboard.press('Shift+s');
    assert.equal(await p.locator('path[data-layer="15"]').count(), 0);
    assert.ok((await p.locator('path[data-layer="16"]').count()) > 0);
    await p.keyboard.press('q');
    assert.equal(await p.innerText('#unit'), 'mil');
    await click('trial');
    assert.match(await p.innerText('#editLabel'), /0.0984/);
    await shot('edge');
    await click('cuLimit');
    assert.equal(await p.inputValue('#insetValue'), '0.0184');
    await click('shellLimit');
    assert.equal(await p.inputValue('#insetValue'), '0.2');
    for (const width of [760, 1440, 1600]) {
      await p.setViewportSize({ width, height: 900 });
      await shot('width-' + width);
    }
    await click('discardEdit');
    await click('btnResetLayers');
    await click('chatTab');
  });
  await t.test('sketch, snapping, undo, redo, layer switch via and draft export', async () => {
    await click('flatTab');
    const r = await p.locator('#cadSvg').boundingBox();
    const pt = (x, y) => p.mouse.click(r.x + x, r.y + y);
    const choose = (name) => p.selectOption('#sketchTool', name);
    await choose('round');
    await pt(120, 120);
    await pt(288, 265);
    await p.keyboard.press('Control+z');
    assert.equal(await p.isDisabled('#saveDraft'), true);
    await p.keyboard.press('Control+y');
    await choose('polygon');
    await pt(110, 122);
    await pt(200, 201);
    await p.mouse.dblclick(r.x + 275, r.y + 103);
    await p.keyboard.press('Escape');
    await p.keyboard.press('Alt+w');
    await pt(306, 210);
    await pt(500, 325);
    await p.keyboard.press('b');
    await p.keyboard.press('Escape');
    const [download] = await Promise.all([p.waitForEvent('download'), click('saveDraft')]);
    const draft = JSON.parse(await readFile(await download.path(), 'utf8'));
    assert.deepEqual(
      draft.commands.map((c) => c.type),
      ['round', 'polygon', 'track', 'via']
    );
    assert.equal(draft.commands[2].points.length, 3);
    await shot('draft');
  });
  await t.test(
    'bundled 390px assistant binds, refreshes, receives DRC events and invalidates stale results',
    async () => {
      const html = await readFile('extension/iframe/index.html', 'utf8');
      await p.setViewportSize({ width: 390, height: 720 });
      await p.addInitScript(() => {
        window.events = {};
        window.eda = {
          dmt_Project: { getCurrentProjectInfo: () => ({ uuid: 'project', name: 'RevA' }) },
          dmt_SelectControl: { getCurrentDocumentInfo: () => ({ uuid: 'pcb', parentProjectUuid: 'project' }) },
          pcb_SelectControl: { getAllSelectedPrimitives_PrimitiveId: () => ['e2'] },
          pcb_Event: {
            addPrimitiveEventListener: (id, t, fn) => (window.events.change = fn),
            addRealTimeDrcResultEventListener: (id, t, fn) => (window.events.drc = fn),
            removeEventListener() {},
          },
        };
      });
      await p.route(url + '/api/studio/bind', (r) =>
        r.fulfill({
          json: {
            ok: true,
            binding: {
              projectUuid: 'project',
              pcbUuid: 'pcb',
              sessionId: 'id',
              newProjectDir: 'revA',
              newPcbMember: 'pcb/PCB1.epcb2',
            },
          },
        })
      );
      await p.route(url + '/panel', (r) =>
        r.fulfill({ contentType: 'text/html', body: html.replaceAll('http://127.0.0.1:4173', url) })
      );
      await p.goto(url + '/panel');
      await p.waitForSelector('#releaseCanvas:visible');
      await click('askSelection');
      assert.match(await p.inputValue('#copilotTask'), /选中/);
      await p.evaluate(() => events.drc(null, [{}]));
      assert.match(await p.innerText('#liveState'), /DRC/);
      await shot('native');
      await p.evaluate(() => events.change('modify', {}));
      assert.match(await p.innerText('#liveState'), /重新绑定/);
      await click('bindCanvas');
      await p.waitForFunction(() => document.querySelector('#liveState').textContent.includes('已绑定'));
      await p.evaluate(() => (eda.dmt_SelectControl.getCurrentDocumentInfo = () => ({ uuid: 'another' })));
      await p.waitForFunction(() => document.querySelector('#liveState').textContent.includes('切换'));
    }
  );
  assert.deepEqual(errors, []);
});
