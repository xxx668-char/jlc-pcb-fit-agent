import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import path from 'node:path';
import { mkdir, mkdtemp, writeFile, copyFile } from 'node:fs/promises';
import { createDashboardServer } from '../packages/ui-dashboard/src/server.js';
import { createRepairStore } from '../packages/ui-dashboard/src/repairs.js';
import { resolvedPath } from '../packages/fit-agent/src/evidence.js';

test(
  'complex MCU · local assembly controls and optional live OBJ overlay',
  { timeout: 420000 },
  async (t) => {
    const tmp = path.resolve(import.meta.dirname, '../tmp');
    assert.equal(path.relative(tmp, await resolvedPath(tmp)), '');
    await mkdir(tmp, { recursive: true });
    const root = await mkdtemp(path.join(tmp, 'assembly13-'));
    const lib = path.join(root, 'models');
    await mkdir(lib);
    // Deliberately simple mesh fixtures, not component geometry.
    await writeFile(
      path.join(lib, 'R0603.obj'),
      'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nf 1 2 3\nf 1 2 4\nf 2 3 4\nf 3 1 4\n',
    );
    await copyFile(
      new URL('../test/testfiles/cube-units/cube-mm.step', import.meta.resolve('occt-import-js')),
      path.join(lib, 'C15850.step'),
    );
    const prev = process.env.JLC_3D_LIBRARY_DIR;
    process.env.JLC_3D_LIBRARY_DIR = lib;
    const server = createDashboardServer({ repairs: createRepairStore(path.join(root, 'deliveries')) });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => {
      if (prev === undefined) delete process.env.JLC_3D_LIBRARY_DIR;
      else process.env.JLC_3D_LIBRARY_DIR = prev;
      server.closeAllConnections();
      server.close();
    });
    const browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: ['--enable-unsafe-swiftshader', '--disable-background-networking'],
    });
    t.after(() => browser.close());
    const p = await browser.newPage({ viewport: { width: 1440, height: 900 } }),
      errors = [];
    p.on('pageerror', (e) => {
      errors.push(e.message);
      console.error(e.message);
    });
    p.setDefaultTimeout(15000);
    console.log('evidence', root);
    const click = (id) => p.locator('#' + id).click();
    const project = path.join(import.meta.dirname, 'complex-mcu');
    await p.goto('http://127.0.0.1:' + server.address().port);
    await p.waitForSelector('.assistant-result');
    await click('btnEditPaths');
    await p.locator('[data-custom-preset="complex"]').click();
    assert.equal(path.resolve(await p.inputValue('#customNewPath')), project);
    await click('btnCustomAnalyzeOnly');
    await p.waitForSelector('#customModal.hidden', { state: 'attached' });
    await click('assemblyTab');
    await p.waitForSelector('#assembly[data-ready="true"]');
    const shot = async (name) => {
      await p.screenshot({ path: path.join(root, name + '.png') });
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    };
    const overlay = async (mode) => {
      await p.selectOption('#modelSource', mode);
      await click('apply3d');
      await p.waitForFunction(() => !document.querySelector('#apply3d').disabled, null, { timeout: 360000 });
      assert.equal(await p.isVisible('#fitDialog'), false, await p.textContent('#fitHint'));
      const msg = await p.innerText('#assemblyInfo');
      console.log(mode, msg);
      assert.match(msg, mode === 'library' ? /本地模型 6 · 精细估算 3 · 通用估算 3/ : /嘉立创整板 · [1-9]\d* 组材质/);
      await shot(mode);
    };
    await shot('parametric');
    assert.equal(await p.locator('#solderMaskColor option').count(), 7);
    await click('fit3d');
    await p.locator('#modelCoverage summary').click();
    assert.match(await p.innerText('#modelCoverage'),/U1 · 精细估算/);
    await p.locator('#modelCoverage summary').click();
    await p.getByText('双孔旋转对齐',{exact:true}).click();
    for (const [k, v] of Object.entries({ mountX: '0', mountY: '0', mountBX: '0', mountBY: '54' }))
      await p.fill('#' + k, v);
    await click('alignTwo');
    assert.match(await p.textContent('#fitHint'), /孔距残差 0.0000/);
    assert.equal(await p.inputValue('#shellAngle'), '-90');
    for (const [k, v] of Object.entries({ shellX: '0', shellY: '0', shellAngle: '0' }))
      await p.fill('#' + k, v);
    await shot('dialog');
    await overlay('library');
    if (process.env.JLC_TEST_NATIVE_3D === '1') {
      for (const cache of ['miss', 'hit']) {
        await click('fit3d');
        const response = p.waitForResponse((r) => new URL(r.url()).pathname==='/api/studio/native-3d', {
          timeout: 360000,
        });
        await overlay('native');
        const headers = (await response).headers();
        assert.equal(headers['x-cache'], cache);
        assert.ok(Number(headers['x-materials'])>0);
        assert.ok(Number(headers['x-mesh-bytes'])%36===0);
        console.log(cache, headers['x-export-bytes']);
        assert.match(await p.innerText('#assemblyInfo'),/阻焊色预览/);
        await p.selectOption('#solderMaskColor','blue');
        await p.waitForSelector('#assembly[data-mask="blue"]');
        await p.selectOption('#solderMaskColor','green');
        await p.waitForSelector('#assembly[data-mask="green"]');
      }
    }
    assert.deepEqual(errors, []);
  },
);
