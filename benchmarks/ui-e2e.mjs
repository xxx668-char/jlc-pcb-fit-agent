import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { createDashboardServer } from '../packages/ui-dashboard/src/server.js';
import { createRepairStore } from '../packages/ui-dashboard/src/repairs.js';
import { verifyArchive } from '../packages/ui-dashboard/test/verify-archive.js';
import { resolvedPath } from '../packages/fit-agent/src/evidence.js';

const repo = path.resolve(import.meta.dirname, '..');
const output = path.join(repo, 'tmp', 'ui-e2e');
const viewports = [[1600, 960], [1440, 900], [760, 920]];

async function listen(server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

async function checkLayout(page, width, height, name) {
  await page.setViewportSize({ width, height });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const metrics = await page.evaluate(() => {
    const panels = document.querySelectorAll('.panel,.topbar,.chat-stream,.composer,.layer-manager,.card,' +
      '.ext-header,.copilot-output,.cad-stage-wrap,.cad-statusbar,.gates-strip,.assistant-result');
    const overflow = [...panels].filter(el => el.clientWidth && el.scrollWidth > el.clientWidth)
      .map(el => [el.className, el.scrollWidth - el.clientWidth]);
    const visible = [...document.querySelectorAll('.callouts span')].filter(e => getComputedStyle(e).visibility === 'visible');
    const boxes = visible.map(e => e.getBoundingClientRect());
    const overlap = boxes.some((a, i) => boxes.slice(i + 1).some(b =>
      a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left));
    return { pageOverflow: document.documentElement.scrollWidth - innerWidth, overflow, overlap, labels: boxes.length };
  });
  await page.screenshot({ path: path.join(output, name + '-' + width + '.png') });
  assert.equal(metrics.pageOverflow, 0);
  assert.deepEqual(metrics.overflow, []);
  assert.equal(metrics.overlap, false);
  if (name === 'board') assert.ok(metrics.labels > 0);
  assert.doesNotMatch(await page.innerText('body'), /Gate [123]|ECO|SHA-256|ReAct|离线策略基线/);
  console.log(name, width, metrics);
  return metrics;
}

test('headless dashboard and packaged panel', { timeout: 180000 }, async t => {
  assert.equal(path.relative(output, await resolvedPath(output)), '');
  await mkdir(output, { recursive: true });
  const root = await mkdtemp(path.join(output, 'run-'));
  const dashboard = createDashboardServer({ repairs: createRepairStore(path.join(root, 'repairs')) });
  const hits = [];
  const started = Promise.withResolvers(), cancelled = Promise.withResolvers();
  let hold = false, streaming=false;
  const sendTail=Promise.withResolvers(), upstream=[];
  const relay = createServer(async (req, res) => {
    const chunks=[];
    for await (const chunk of req) chunks.push(chunk);
    if (chunks.length) upstream.push(JSON.parse(Buffer.concat(chunks)));
    hits.push(req.method + ' ' + req.url);
    if (streaming) {
      res.setHeader('Content-Type','text/event-stream');
      const event=(content,finish_reason=null)=>'data: '+JSON.stringify({choices:[{delta:{content,reasoning_content:'private-chain'},finish_reason}]})+'\r\n\r\n';
      res.write(event('先核对 <img>'));
      await sendTail.promise;
      res.end(event('再检查。','stop')+'data: [DONE]\n\n');
      return;
    }
    if (hold) {
      res.once('close', cancelled.resolve);
      started.resolve();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url === '/v1/models' ? { data: [{ id: 'sample-chat' }] }
      : { choices: [{ message: { content: '本地模拟回答 <test>' } }] }));
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    for (const server of [dashboard, relay]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const url = await listen(dashboard);
  const endpoint = await listen(relay);
  const executablePath = process.env.UI_BROWSER_PATH;
  browser = await chromium.launch({
    headless: true, ...(executablePath ? { executablePath } : { channel: process.env.UI_BROWSER_CHANNEL || 'chrome' }),
    downloadsPath: root, args: ['--disable-background-networking'],
  });
  console.log('Chromium', browser.version());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(20000);
  const errors = [];
  const agents = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.url() === url + '/api/run-agent') agents.push(request.postDataJSON().provider);
  });
  const click = selector => page.locator(selector).click();
  const ready = async () => {
    await page.locator('.assistant-result').first().waitFor();
    await page.waitForSelector('#btnRunAgent:enabled');
  };
  async function scenario(id) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === url + '/api/run-scenario' && r.request().postDataJSON().scenarioId === id),
      page.selectOption('#scenarioSelect', id),
    ]);
    const data = await response.json();
    assert.equal(data.ok, true, data.error);
    await ready();
    assert.equal(await page.inputValue('#scenarioSelect'), id);
    const card = page.locator('.assistant-result');
    assert.equal(await card.count(), 1);
    assert.equal(await card.locator('details[open]').count(), 0);
    assert.doesNotMatch(await card.innerText(), /SHA-256|undefined|NaN|Gate [123]|ECO/);
    assert.equal(await card.getByText('📥 下载修好的工程 (.zip)').count(), data.repair?.committed ? 1 : 0);
    return data;
  }

  await page.goto(url);
  await ready();
  await t.test('all available demos load without an AI call and keep technical details folded', async () => {
    const ids = await page.locator('#scenarioSelect option').evaluateAll(opts => opts.map(o => o.value).filter(Boolean));
    assert.ok(ids.length >= 8);
    for (const id of ids) await scenario(id);
    assert.deepEqual(agents, []);
    assert.equal(hits.length, 0);
    console.log('Demos:', ids.length);
  });

  const fourLayer = await scenario('four-layer-inner-block');
  for (const [width, height] of viewports) {
    await t.test('no horizontal overflow or overlapping alerts at ' + width, () => checkLayout(page, width, height, 'board'));
  }
  await t.test('independent top and inner copper, legend and alert controls', async () => {
    const layer = id => page.locator('path[data-layer="' + id + '"]').count();
    assert.deepEqual(await page.locator('#innerLegend span').allTextContents(), ['INNER_1 (GND)', 'INNER_2 (3V3)']);
    const top = await layer(1), first = await layer(15), second = await layer(16);
    assert.ok(top && first && second);
    await page.uncheck('#layerTop');
    assert.deepEqual([await layer(1), await layer(15), await layer(16)], [0, first, second]);
    await page.check('#layerTop');
    await page.uncheck('#layerInner');
    assert.deepEqual([await layer(1), await layer(15), await layer(16)], [top, 0, 0]);
    assert.equal(await page.locator('.callouts span').count(), 0);
    await click('#btnResetLayers');
    assert.deepEqual([await layer(1), await layer(15), await layer(16)], [top, first, second]);
    await page.uncheck('#layerAlerts');
    assert.equal(await page.locator('.callouts span').count(), 0);
    await page.check('#layerAlerts');
    assert.match(await page.innerText('.callouts'), /3V3.*0\.0984/);
  });

  await t.test('stress layout with four warnings anchored to the same point', async () => {
    const [alert] = fourLayer.beforePcbScene.conflicts;
    const conflicts = Array.from({ length: 4 }, (_, index) => ({ ...alert, netName: 'TEST_' + index }));
    const scene = { ...fourLayer.beforePcbScene, conflicts };
    await page.route(url + '/api/run-scenario', route => route.fulfill({
      json: { ...fourLayer, beforePcbScene: scene, pcbScene: scene },
    }), { times: 1 });
    await scenario('four-layer-inner-block');
    for (const [width, height] of viewports) {
      const { labels } = await checkLayout(page, width, height, 'stress');
      assert.equal(labels, 4);
    }
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await t.test('real browser download matches the verified project and skipped DRC stays pending', async () => {
    const data = await scenario('pro-datum-repair');
    assert.equal(await page.innerText('#gate3Badge'), '未检查');
    assert.equal(await page.innerText('.result-status'), '待检查 DRC');
    await page.getByText('查看执行过程与技术校验',{exact:true}).click();
    assert.match(await page.innerText('.assistant-result'), /SHA-256/);
    await page.getByText('查看执行过程与技术校验',{exact:true}).click();
    const panel = page.getByText('生产文件与物料核对',{exact:true});
    await panel.click();
    await page.getByText('查看物料与制造预警',{exact:true}).click();
    await page.getByText(/本地制造预检/).waitFor();
    await panel.click();
    const [dl] = await Promise.all([page.waitForEvent('download'),
      page.getByText('📥 下载修好的工程 (.zip)', { exact: true }).click()]);
    assert.equal(await dl.failure(), null);
    assert.equal(dl.suggestedFilename(), 'PCB-' + data.repairId + '.zip');
    console.log('Verified browser ZIP:', await verifyArchive(await readFile(await dl.path()), data.repair));
  });

  await t.test('opening a delivery routes later canvas actions to that session', async () => {
    // Stub only the two desktop effects here. test:live-agent exercises the native implementation.
    await page.route('**/api/repairs/*/open-in-eda', route => route.fulfill({
      json: { ok: true, sessionId: 'delivery-session', name: 'PCB1' },
    }));
    await page.route('**/api/eda-locate', route => route.fulfill({ json: { ok: true } }));
    await page.getByText('在嘉立创后台验证副本', { exact: true }).click();
    await page.waitForSelector('#edaSessionSelect:visible');
    assert.equal(await page.inputValue('#edaSessionSelect'), 'delivery-session');
    const [request] = await Promise.all([
      page.waitForRequest(url + '/api/eda-locate'),
      page.locator('.assistant-result').getByText('🎯 在嘉立创选中问题位置').click(),
    ]);
    assert.equal(request.postDataJSON().sessionId, 'delivery-session');
    assert.ok(request.postDataJSON().markers.length > 0);
  });

  await t.test('test connection, model dropdown, persisted settings and draft', async () => {
    assert.equal(await page.innerText('#btnModelSettings'), '模型设置');
    await click('#btnModelSettings');
    assert.equal(await page.innerText('#modelTitle'), '模型设置');
    await page.selectOption('#agentProvider', 'deepseek');
    assert.equal(await page.inputValue('#agentModel'), 'deepseek-chat');
    await page.selectOption('#agentProvider', 'relay');
    await page.fill('#agentBaseUrl', endpoint);
    await page.fill('#agentApiKey', 'local-fake');
    await click('#btnLoadModels');
    await page.selectOption('#modelList', 'sample-chat');
    await click('#btnTestConnection');
    await page.getByText('连接成功 · sample-chat').waitFor();
    await page.screenshot({ path: path.join(output, 'settings.png') });
    await click('#saveSettings');
    await page.fill('#agentTask', '介绍这块板');
    await page.reload();
    await ready();
    assert.equal(await page.inputValue('#agentTask'), '介绍这块板');
    assert.equal(await page.innerText('#modelName'), 'sample-chat');
    await click('#btnModelSettings');
    for (const [id, value] of Object.entries({ agentProvider: 'relay', agentApiKey: 'local-fake',
      agentBaseUrl: endpoint, agentModel: 'sample-chat' })) assert.equal(await page.inputValue('#' + id), value);
    await page.fill('#agentBaseUrl', 'https://changed.invalid/v1');
    assert.equal(await page.inputValue('#agentApiKey'), '');
    await click('#closeSettings');
    assert.deepEqual(hits, ['GET /v1/models', 'POST /v1/chat/completions']);
  });

  await t.test('with a paid provider selected, opening just a PCB sends zero relay requests', async () => {
    const before = hits.length;
    await click('#btnOpenCustomModal');
    assert.equal(await page.inputValue('#customStlPath'), '');
    await page.fill('#customNewPath', path.join(repo, 'benchmarks', 'pro-datum', 'RevB'));
    await click('#btnCustomApplyAgent');
    await page.getByText('已打开 PCB').waitFor();
    assert.equal(await page.innerText('.result-status'), '只读查看');
    assert.deepEqual(agents, ['mock']);
    assert.equal(hits.length - before, 0);
  });

  await t.test('rapid Enter sends only once and the answer is rendered as text', async () => {
    await page.press('#agentTask', 'Enter');
    await page.press('#agentTask', 'Enter');
    await page.getByText('本地模拟回答 <test>', { exact: true }).waitFor();
    assert.deepEqual(agents, ['mock', 'relay']);
    assert.equal(hits.length, 3);
    assert.equal(await page.inputValue('#agentTask'), '');
  });

  await t.test('capabilities reply is local and clears the saved composer without changing the board', async () => {
    const before = await page.evaluate(() => window.jlcFitReadState().boardSha256);
    await page.fill('#agentTask', '你能做什么');
    await click('#btnRunAgent');
    await page.getByText('你能做什么', {exact:true}).waitFor();
    assert.match(await page.innerText('.assistant-help'), /原理图和 PCB/);
    assert.equal(await page.inputValue('#agentTask'), '');
    assert.equal(await page.evaluate(() => localStorage.getItem('pcb-fit.draft.agentTask')), '""');
    assert.equal(await page.evaluate(() => window.jlcFitReadState().boardSha256), before);
    assert.deepEqual(agents, ['mock', 'relay']);
    assert.equal(hits.length, 3);
  });
  await t.test('stop aborts the pending upstream request', { timeout: 15000 }, async () => {
    hold = true;
    await page.fill('#agentTask', '只读检查电源走线');
    await click('#btnRunAgent');
    assert.equal(await page.inputValue('#agentTask'), '');
    await started.promise;
    await click('#btnStopAgent');
    await cancelled.promise;
    await page.waitForSelector('#btnRunAgent:enabled');
    assert.equal(hits.length, 4);
    assert.equal(await page.inputValue('#agentTask'), '只读检查电源走线');
    hold = false;
  });

  await t.test('real HTTP SSE → NDJSON → safe incremental text before the upstream response ends',async()=>{
    streaming=true;
    await page.fill('#agentTask','只读，解释上一次的结果');
    await click('#btnRunAgent');
    const live=page.locator('.live-answer:visible');
    try {
      await live.waitFor();
      assert.equal(await page.inputValue('#agentTask'), '');
      await page.fill('#agentTask', '我的下一条草稿');
      assert.equal(await live.textContent(),'先核对 <img>');
      assert.equal(await live.locator('img').count(),0);
      assert.equal(upstream.at(-1).stream,true);
      assert.ok(upstream.at(-1).messages.some(m=>m.role==='assistant' && m.content==='本地模拟回答 <test>'));
      assert.equal(await page.isVisible('#btnStopAgent'),true);
    } finally {sendTail.resolve();streaming=false;}
    await page.getByText('先核对 <img>再检查。',{exact:true}).waitFor();
    assert.equal(await page.locator('.live-answer').count(),0);
    assert.equal(await page.inputValue('#agentTask'), '我的下一条草稿');
    assert.doesNotMatch(await page.innerText('#chatStream'),/private-chain/);
  });

  await t.test('local layout review, evidence focus and isolated power preview never use the configured relay', async () => {
    const draft = await page.inputValue('#agentTask');
    const initial = hits.length;
    const requests = [];
    const capture = r => { if (r.url() === url + '/api/run-agent') requests.push(r.postDataJSON()); };
    page.on('request',capture);
    await page.getByRole('button',{name:'电赛审板',exact:true}).click();
    const form = page.getByRole('dialog',{name:'电赛审板'});
    await form.getByLabel('额外电源网').fill('GND');
    await form.getByText('体验四层样板').click();
    await form.getByRole('alert').waitFor();
    assert.equal(requests.length,0);
    await form.getByLabel('额外电源网').fill('');
    await form.getByLabel('晶振最远距离').fill('4.5');
    await form.getByText('体验四层样板').click();
    const review = page.locator('.layout-review').last();
    await review.waitFor();
    assert.equal(await page.inputValue('#agentTask'),draft);
    await review.getByRole('button',{name:'去耦电容 3'}).click();
    await review.getByRole('button',{name:/U1\.6.*C2\.1/}).click();
    assert.equal(await page.locator('#layoutFocus circle').count(),2);
    assert.match(await page.textContent('#layoutFocus text'),/11\.09065 mm/);
    for (const [w,h] of [...viewports,[1180,780]]) await checkLayout(page,w,h,'layout');
    await review.getByRole('button',{name:'晶振 2'}).click();
    assert.equal(await review.locator('.layout-item.review').count(),1);
    await review.getByRole('button',{name:'接口保护 2'}).click();
    assert.equal(await review.locator('.layout-item.unknown').count(),2);
    for (const [name,type] of [['导出审板报告','html'],['导出审板 JSON','json']]) {
      const [download] = await Promise.all([page.waitForEvent('download'), review.getByRole('button',{name}).click()]);
      const contents = await readFile(await download.path(),'utf8');
      assert.doesNotMatch(contents,/<script|local-fake|apiKey|newProjectDir/i);
      if (type === 'json') {
        const r = JSON.parse(contents);
        assert.equal(r.total,8);
        assert.equal(r.profile.crystalMm,4.5);
        assert.match(r.sourceSha256,/^[a-f0-9]{64}$/);
      } else assert.match(contents,/U1\.6.*C2\.1/);
    }
    await review.getByRole('button',{name:'电源线宽 1'}).click();
    await review.locator('.layout-location').click();
    assert.equal(await page.locator('#layoutFocus circle').count(),1);
    await review.getByRole('button',{name:/预检加粗/}).click();
    await page.locator('.proposal-item.is-blocked').waitFor();
    assert.equal(await page.locator('.proposal-item').count(),1);
    assert.equal(await page.textContent('#verdictLabel'),'暂无可执行项');
    assert.equal(await page.locator('#layoutFocus').count(),0);
    assert.match(await page.innerText('.proposal-item'),/3V3/);
    assert.equal(await page.locator('.proposal-footer').count(),0);
    await review.getByRole('button',{name:/预检加粗/}).click();
    assert.equal(requests.length,2);
    assert.ok(requests.every(r => r.provider === 'mock' && r.readOnly && !r.apiKey && !r.baseUrl));
    assert.equal(hits.length,initial);
    page.off('request',capture);
    await page.setViewportSize({width:1440,height:900});
  });

  await t.test('schematic mismatch and power evidence share the canvas, remain local and fit the narrow view',async()=>{
    const initial=hits.length;
    await click('#layoutOpen');
    await click('#engOptions summary');
    const buffer=Buffer.from('(\nXT_IN\nU1-7\nY1-3\n)\n(\nXT_OUT\nU1-11\nY1-1\n)');
    await page.setInputFiles('#engNetlist',{name:'reference.net',mimeType:'text/plain',buffer});
    await page.check('#engPower');
    await page.setViewportSize({width:760,height:820});
    await page.getByText('体验四层样板').click();
    const card=page.locator('.layout-review').last();
    await card.locator('.eng-schematic').waitFor();
    assert.match(await card.innerText(),/2 \/ 4 个引脚一致/);
    assert.match(await card.innerText(),/120\.757 mV/);
    await card.locator('.eng-schematic button').first().click();
    assert.equal(await page.locator('#layoutFocus circle').count(),1);
    await card.locator('.eng-power .layout-location').click();
    assert.equal(await page.locator('#layoutFocus circle').count(),1);
    for(const [w,h] of viewports) await checkLayout(page,w,h,'joint');
    await page.setViewportSize({width:1440,height:900});
    await page.screenshot({path:path.join(output,'joint.png')});
    assert.equal(hits.length,initial);
  });

  await t.test('selection pill, batch proposal commit, patch review dialog and chat rollback', async () => {
    await click('#btnModelSettings');
    await page.selectOption('#agentProvider', 'mock');
    await click('#saveSettings');
    await scenario('four-layer-inner-block');
    await page.locator('[data-prim-key^="via:"]').first().click();
    await page.waitForSelector('#selectionContextChip:visible');
    assert.match(await page.innerText('#selectionContextText'), /已选：过孔/);
    await click('#btnClearSelectionChip');
    await page.waitForSelector('#selectionContextChip', { state: 'hidden' });
    await page.locator('.prompt-chip', { hasText: '生成改板方案' }).click();
    await click('#btnRunAgent');
    await page.waitForSelector('.proposal-box');
    assert.match(await page.innerText('.proposal-box'), /调整过孔尺寸[\s\S]*0\.1778 \/ 0\.3556 mm/);
    await page.locator('.proposal-drc-check input').uncheck();
    await page.locator('.proposal-footer button', { hasText: '确认改板并生成副本' }).click();
    await page.waitForSelector('#revisions');
    await page.waitForFunction(() => document.querySelector('#revisions')?.value === '1');
    const latestCard = page.locator('.assistant-result').last();
    await latestCard.getByText('Δ 审阅改动明细').click();
    await page.waitForSelector('#patchReviewDialog[open]');
    assert.match(await page.innerText('#patchReviewDialog'), /只改隔离副本/);
    await page.locator('#patchReviewDialog [data-pr-tab="diff"]').click();
    assert.match(await page.innerText('#patchReviewDialog'), /第 \d+ 行/);
    await click('#closePatchReview');
    await latestCard.getByText('↩ 回到这之前').click();
    await page.waitForFunction(() => document.querySelector('#revisions')?.value === '0');
    assert.ok((await page.locator('#chatStream .assistant-result').count()) >= 3);
    await checkLayout(page, 1440, 900, 'proposal');
    await checkLayout(page, 760, 920, 'proposal');
  });

  await t.test('bundled extension panel renders, fits and supports model settings', async () => {
    const html = await readFile(path.join(repo, 'extension/iframe/index.html'), 'utf8');
    await page.route(url + '/panel-preview', route => route.fulfill({
      contentType: 'text/html', body: html.replaceAll('http://127.0.0.1:4173', url),
    }));
    await page.goto(url + '/panel-preview');
    await page.waitForFunction(() => document.querySelector('#copilotScenarioSelect').options.length > 0);
    await click('#btnRunCopilotScenario');
    await page.waitForSelector('.assistant-result');
    await checkLayout(page, 1180, 740, 'panel');
    const send = await page.locator('#btnRunCopilotAgent').boundingBox();
    assert.ok(send && send.y + send.height <= 740);
    await checkLayout(page, 760, 850, 'panel');
    assert.equal(await page.innerText('#btnModelSettings'), '模型设置');
    await page.fill('#copilotTask','你能做什么？');
    await page.press('#copilotTask','Enter');
    await page.locator('#copilotOutput .assistant-help').waitFor();
    assert.equal(await page.inputValue('#copilotTask'), '');
    await click('#btnModelSettings');
    await page.waitForSelector('#modelSettings');
    await click('#closeSettings');
    await page.locator('#nativePaths summary').click();
    await page.fill('#copilotNewDir',path.join(repo,'benchmarks','complex-mcu'));
    await page.locator('#nativePaths summary').click();
    await click('#engOptions summary');
    await page.check('#engPower');
    await click('#engOptions summary');
    await click('#reviewLayout');
    await page.waitForSelector('.layout-review');
    assert.equal(await page.locator('.layout-item').count(),8);
    await checkLayout(page,760,850,'panel-review');
    assert.match(await page.innerText('.eng-power'),/120\.757 mV/);
    assert.equal(hits.length, 5);
  });
  assert.deepEqual(errors, []);
});
