import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { chromium } from 'playwright-core';
import { appVersion, sha256 } from '../scripts/runtime-status.mjs';
import { resolvedPath } from '../packages/fit-agent/src/evidence.js';
import { createDashboardServer } from '../packages/ui-dashboard/src/server.js';
import { createRepairStore } from '../packages/ui-dashboard/src/repairs.js';

test('fast operations on dashboard and packaged iframe', { timeout: 120000 }, async t => {
  const tmp = path.resolve(import.meta.dirname, '../tmp');
  assert.equal(path.relative(tmp, await resolvedPath(tmp)), '');
  await mkdir(tmp, { recursive: true });
  const root = await mkdtemp(path.join(tmp, 'fast-ops-'));
  const server = createDashboardServer({
    quietDelivery: true, openClient: () => ({}), repairs: createRepairStore(path.join(root, 'repairs')),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({
    headless: true, downloadsPath: root,
    ...(process.env.UI_BROWSER_PATH ? { executablePath: process.env.UI_BROWSER_PATH }
      : { channel: process.env.UI_BROWSER_CHANNEL || 'chrome' }),
    args: ['--enable-unsafe-swiftshader', '--disable-background-networking'],
  });
  t.after(() => browser.close());
  const errors = [];
  const newPage = async () => {
    const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    p.setDefaultTimeout(15000);
    p.on('pageerror', e => { errors.push(e.message); console.error(e); });
    return p;
  };
  const page = await newPage();
  const byId = id => page.getByTestId(id);
  const click = id => byId(id).click();
  const four = 'four-layer-inner-block';
  const step = async (name, run) => {
    const start = performance.now();
    await run();
    assert.deepEqual(errors, []);
    console.log(name + ' ' + (performance.now() - start).toFixed(1) + ' ms');
  };
  // One observation after the destination, including the requested scenario, has settled.
  async function snapshot(scenario, p = page) {
    const shell = p.getByTestId(p === page ? 'app-shell' : 'ext-shell');
    const target = '[data-ready="ready"][data-busy="false"]' +
      (scenario ? '[data-scenario="' + scenario + '"]' : '');
    await shell.and(p.locator(target)).waitFor();
    const s = await p.evaluate(() => window.jlcFitReadState());
    assert.equal(s.version, appVersion);
    assert.ok(s.ready && !s.busy);
    assert.equal(await shell.getAttribute('data-board-sha'), s.boardSha256 ?? '');
    if (scenario) assert.equal(s.scenarioId, scenario);
    assert.doesNotMatch(JSON.stringify(s), /api.?key|token|password|secret|[a-z]:\\/i);
    return s;
  }
  await step('工作台加载', async () => {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    const s = await snapshot();
    assert.equal(s.view, 'workbench');
    assert.match(s.boardSha256, /^[a-f0-9]{64}$/);
    assert.equal(await byId('cadSvg').getAttribute('data-ready'), 'true');
  });
  let previousHash;
  await step('四层板冲突与内层', async () => {
    await click('scenario-' + four);
    const s = await snapshot(four);
    previousHash = s.boardSha256;
    assert.ok(s.stats.conflicts > 0 && s.layers.includes('INNER_2'));
    assert.equal(await byId('cadSvg').getAttribute('data-conflict-count'), String(s.stats.conflicts));
    await byId('innerLegend').getByText('INNER_2 (3V3)', { exact: true }).waitFor();
  });
  await step('图层与亮度批处理', async () => {
    await byId('layer').selectOption('15');
    await byId('brightnessMode').selectOption('normal');
    await byId('layer').selectOption('16');
    await byId('brightnessMode').selectOption('bright');
    await byId('cadSvg').and(page.locator('[data-ready="true"][data-layer="16"][data-brightness="bright"]')).waitFor();
    const s = await snapshot(four);
    assert.equal(s.activeLayer, 16);
    assert.equal(s.brightnessMode, 'bright');
    assert.equal(s.boardSha256, previousHash);
  });
  let boardHash;
  await step('复杂四层 MCU 板', async () => {
    await click('btnOpenCustomModal');
    await click('complex-mcu');
    await click('btnCustomAnalyzeOnly');
    const s = await snapshot('complex-mcu');
    boardHash = s.boardSha256;
    assert.equal(boardHash, sha256(await readFile(path.join(import.meta.dirname, 'complex-mcu/pcb/PCB1.epcb2'))));
    assert.notEqual(boardHash, previousHash);
    assert.equal(s.stats.components, 12);
    assert.ok(s.layers.includes('INNER_2'));
  });
  await step('3D 装配与阻焊', async () => {
    await click('assemblyTab');
    await byId('assembly').and(page.locator('[data-ready="true"]')).waitFor();
    await byId('solderMaskColor').selectOption('purple');
    await byId('assembly').and(page.locator('[data-ready="true"][data-mask="purple"]')).waitFor();
    const s = await snapshot('complex-mcu');
    assert.equal(s.assemblyMode, 'assembly');
    assert.equal(s.solderMaskColor, 'purple');
    assert.ok(Number(await byId('assembly').getAttribute('data-prim-count')) > 0);
    assert.match(await byId('assembly').innerText(), /STL · [1-9]/);
  });
  await step('双孔旋转与残差', async () => {
    await click('fit3d');
    const dialog = byId('fitDialog');
    await dialog.getByText('双孔旋转对齐').click();
    for (const [name, value] of [['壳体柱心或开口中心 X','0'],['壳体柱心或开口中心 Y','0'],['第二柱心 X','0'],['第二柱心 Y','54']])
      await dialog.getByRole('spinbutton', { name }).fill(value);
    await click('alignTwo');
    await dialog.getByText(/绕 Z 旋转 -90.0000° · 孔距残差 0.0000 mm/).waitFor();
    await dialog.getByRole('button', { name: '返回' }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await snapshot('complex-mcu')).boardSha256, boardHash);
  });
  await step('知识库检索', async () => {
    await click('flatTab');
    await click('kbOpen');
    await byId('kbQuery').fill('401');
    await byId('kbResults').getByText(/模型鉴权失败/).waitFor();
    assert.equal((await snapshot('complex-mcu')).assemblyMode, 'flat');
    await byId('kbDialog').getByRole('button', { name: '关闭' }).click();
  });
  await step('打包扩展与只读快照', async () => {
    const file = path.join(import.meta.dirname, '../extension/build/dist/jlc-pcb-fit-agent-ext_v' + appVersion + '.eext');
    const bytes = await readFile(file);
    assert.equal(sha256(bytes), JSON.parse(await readFile(file + '.json', 'utf8')).sha256);
    const archive = await JSZip.loadAsync(bytes, { checkCRC32: true });
    const body = await archive.file('iframe/index.html').async('string');
    const panel = await newPage();
    // Direct the packaged iframe only to this isolated test service.
    await panel.route(url + '/panel', route => route.fulfill({
      contentType: 'text/html', body: body.replaceAll('http://127.0.0.1:4173', url),
    }));
    await panel.goto(url + '/panel');
    const initial = await snapshot(null, panel);
    assert.equal(initial.view, 'copilot');
    assert.equal(initial.edaConnected, false);
    await panel.getByTestId('copilotScenarioSelect').selectOption(four);
    await panel.getByTestId('btnRunCopilotScenario').click();
    const s = await snapshot(four, panel);
    assert.equal(s.boardSha256, previousHash);
    assert.ok(s.stats.conflicts > 0);
    await panel.close();
  });
  await step('过期哈希拦截', async () => {
    let calls = 0;
    await page.route(url + '/api/run-agent', route => {
      calls++;
      const body = route.request().postDataJSON();
      assert.equal(body.expectedSha256, boardHash);
      assert.equal(body.readOnly, true);
      return route.continue({ postData: JSON.stringify({ ...body, expectedSha256: previousHash }) });
    });
    await byId('agentTask').fill('只读查看当前 PCB');
    const response = page.waitForResponse(url + '/api/run-agent');
    await click('btnRunAgent');
    const res = await response;
    assert.equal(res.status(), 409);
    const error = await res.json();
    assert.ok(error.stale && error.rebindRequired && !error.ok && !error.repairId);
    await page.getByText(/请重读工程.*重绑.*定位/).waitFor();
    assert.equal((await snapshot('complex-mcu')).boardSha256, boardHash);
    assert.equal(calls, 1);
  });
});
