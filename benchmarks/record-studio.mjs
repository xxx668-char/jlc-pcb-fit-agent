import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createRepairStore } from '../packages/ui-dashboard/src/repairs.js';

// Record only redistributable board examples. Do not show local editor window titles.
process.env.PCB_CARD_DEMO = path.resolve('tmp/no-personal-projects');
const { createDashboardServer } = await import('../packages/ui-dashboard/src/server.js');
const report = JSON.parse(await readFile('benchmarks/results/live-eda-e2e-latest.json', 'utf8'));
const safe = report.cases.find((c) => c.id === 'pro-datum-repair');
assert.ok(report.runLiveDrc && safe.passed && safe.sourceUnchanged);
const totals = safe.drcSnapshots.map((s) => s.totalViolations);
const out = path.resolve('tmp/studio');
await mkdir(out, { recursive: true });
const run = await mkdtemp(path.join(out, 'video-'));
const server = createDashboardServer({
  repairs: createRepairStore(path.join(run, 'repairs')),
  openClient() {
    throw Error('本地演示');
  },
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const browser = await chromium.launch({ channel: 'chrome', args: ['--enable-unsafe-swiftshader'] });
const fps = 15;
const proc = spawn(
  'ffmpeg',
  [
    '-loglevel',
    'error',
    '-f',
    'image2pipe',
    '-framerate',
    String(fps),
    '-vcodec',
    'mjpeg',
    '-i',
    'pipe:0',
    '-c:v',
    'libx264',
    '-threads',
    '3',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    '16',
    '-movflags',
    '+faststart',
    '-y',
    path.join(out, 'PCB-Fit-demo.mp4'),
  ],
  { windowsHide: true, stdio: ['pipe', 'ignore', 'inherit'] }
);
const close = once(proc, 'close');
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  page.setDefaultTimeout(16000);
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForSelector('.assistant-result');
  await page.selectOption('#scenarioSelect', 'four-layer-inner-block');
  await page.waitForSelector('#btnRunAgent:enabled');
  assert.equal(await page.inputValue('#scenarioSelect'), 'four-layer-inner-block');
  await page.evaluate(() => {
    const label = document.createElement('aside');
    label.id = 'demo-text';
    label.style.cssText =
      'position:fixed;bottom:16px;left:50%;transform:translateX(-50%);padding:11px 22px;background:#0e2c4ef5;color:white;border-radius:6px;font:600 20px Microsoft YaHei UI,sans-serif;z-index:60;pointer-events:none';
    document.body.append(label);
  });
  async function frame(count = 1) {
    const jpg = await page.screenshot({ type: 'jpeg', quality: 92 });
    for (let i = 0; i < count; i++) if (!proc.stdin.write(jpg)) await once(proc.stdin, 'drain');
  }
  const say = (text) => page.evaluate((text) => (document.querySelector('#demo-text').textContent = text), text);
  const click = (id) => page.click('#' + id);
  const ready = () => page.waitForSelector('#assembly[data-ready=true] canvas:visible');
  await say('01　打开四层板，核对板框、安装孔和外壳');
  await frame(42);
  await click('treeTab');
  await page.locator('#objects button').filter({ hasText: '3V3' }).first().click();
  await say('02　选中 3V3 网络，查看关联图元');
  await frame(31);
  await page.keyboard.press('2');
  await page.keyboard.press('Shift+s');
  await say('03　按 2 切到内层，再按 Shift + S 单层查看');
  await frame(35);
  await click('trial');
  assert.match(await page.innerText('#editLabel'), /0.0984/);
  await say('04　内缩 0.22 mm 后，铜距只有 0.0984 mm');
  await frame(39);
  const slider = await page.locator('#inset').boundingBox();
  await page.mouse.move(slider.x + slider.width * 0.22, slider.y + slider.height / 2);
  await page.mouse.down();
  for (let i = 0; i < 24; i++) {
    await page.mouse.move(slider.x + slider.width * (0.22 - i * 0.008), slider.y + slider.height / 2);
    await frame();
  }
  await page.mouse.up();
  await click('cuLimit');
  await say('05　保证铜距时最多内缩 0.0184 mm，仍然装不进外壳');
  await frame(43);
  await click('shellLimit');
  await say('06　满足外壳需要内缩 0.20 mm。两个条件无法同时满足');
  await frame(50);
  await click('discardEdit');
  await click('btnResetLayers');
  await click('chatTab');
  await click('dualTab');
  await ready();
  await say('07　对照 PCB 与透明 STL 外壳');
  await frame(33);
  await click('assemblyTab');
  await ready();
  await click('home3d');
  const box = await page.locator('#assembly canvas').boundingBox();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await page.mouse.down();
  for (let i = 1; i <= 50; i++) {
    await page.mouse.move(box.x + box.width * 0.5 - 3.2 * i, box.y + box.height * 0.5 + 40 * Math.sin(i / 15));
    await frame();
  }
  await page.mouse.up();
  await click('cutTab');
  await ready();
  await say('08　拖动剖切位置，查看内部装配');
  const clip = await page.locator('#clip').boundingBox();
  await page.mouse.move(clip.x + 10, clip.y + clip.height / 2);
  await page.mouse.down();
  for (let i = 0; i < 45; i++) {
    await page.mouse.move(clip.x + 10 + ((clip.width - 20) * i) / 52, clip.y + clip.height / 2);
    await frame();
  }
  await page.mouse.up();
  await frame(20);
  await click('flatTab');
  await page.selectOption('#scenarioSelect', 'pro-datum-repair');
  await page.waitForSelector('#btnRunAgent:enabled');
  assert.equal(await page.inputValue('#scenarioSelect'), 'pro-datum-repair');
  await page.click('[data-stage="before"]');
  await say('09　换用可修复样例。原板右侧越界');
  await frame(37);
  await page.click('[data-stage="after"]');
  await click('overlap');
  await say('10　对照修改前后板边，下载检查过的工程副本');
  await frame(45);
  await say('11　同一基准样例的独立真机记录　DRC ' + totals.join(' → ') + '　源工程哈希不变');
  await frame(56);
} finally {
  proc.stdin.end();
  await browser.close();
  server.closeAllConnections();
  server.close();
  await rm(run, { recursive: true, force: true, maxRetries: 3 });
  assert.equal((await close)[0], 0);
}
