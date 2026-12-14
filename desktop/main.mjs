import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pkg from '../package.json' with { type: 'json' };
import { registerDesktopIpc } from './ipc.mjs';
import { attachWindowSecurity, isAllowedPage } from './window-chrome.mjs';

const smoke = process.env.JLC_DESKTOP_SMOKE === '1' || process.argv.includes('--smoke');
const pageErrors = [];
let win, backend;
app.setName('JLC-PCB-Fit-Agent');

function focusWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

async function smokeTest() {
  const contents = win.webContents;
  contents.on('console-message', event => {
    if (event.level === 'error') pageErrors.push(event.message);
  });
  contents.on('preload-error', (_event, _file, error) => pageErrors.push(error.message));
  contents.on('render-process-gone', (_event, details) => pageErrors.push('Renderer: ' + details.reason));
  contents.on('did-fail-load', (_event, code, message) => pageErrors.push(code + ': ' + message));

  const result = {};
  async function probe() {
    await win.loadURL(backend.url);
    while (!win.isDestroyed()) {
      Object.assign(result, await contents.executeJavaScript(`(() => {
        const shell = document.querySelector('.app-shell');
        const bridge = window.jlcDesktop;
        const rawReady = shell?.dataset.ready;
        // V1.4 uses "ready" on the shell and a boolean in its read-only API.
        const ready = rawReady === 'true' || (rawReady === 'ready' && window.jlcFitReadState?.().ready === true);
        return {
          title: document.title, url: location.href, isDesktop: bridge?.isDesktop,
          appVersion: bridge?.appVersion, ready: String(ready), rawReady, scenario: shell?.dataset.scenario,
          sandboxed: typeof require === 'undefined' && typeof process === 'undefined',
          frozen: Object.isFrozen(bridge)
        };
      })()`));
      if (pageErrors.length) return;
      if (result.ready === 'true') {
        // Exercise the packaged assets and benchmark through the same UI as a user.
        result.composer = await contents.executeJavaScript(`(async () => {
          const box = document.querySelector('#agentTask');
          box.value = '你能做什么';
          box.dispatchEvent(new Event('input'));
          document.querySelector('#btnRunAgent').click();
          await new Promise(done => setTimeout(done, 50));
          return {cleared:box.value === '', replied:!!document.querySelector('.assistant-help'),
            label:document.querySelector('#btnModelSettings').textContent.trim()};
        })()`);
        result.layout = await contents.executeJavaScript(`(async () => {
          document.querySelector('#layoutOpen').click();
          document.querySelector('#engPower').click();
          document.querySelector('#layoutForm button[value="example"]').click();
          const wait = () => new Promise(done => setTimeout(done,75));
          while (!document.querySelector('.layout-review,.assistant-error')) await wait();
          const review = document.querySelector('.layout-review');
          const button = [...review.querySelectorAll('.layout-location')].find(b => b.textContent.includes('U1.6'));
          button.click();
          return {checks:document.querySelectorAll('.layout-item').length,
            power:review.querySelector('.eng-power')?.textContent.includes('120.757 mV'),
            focused:document.querySelectorAll('#layoutFocus circle').length};
        })()`);
        return;
      }
      await delay(100);
    }
  }
  let timer;
  try {
    await Promise.race([probe(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Dashboard not ready after 25 seconds')), 25000);
    })]);
  } catch (error) {
    pageErrors.push(error.message);
  } finally {
    clearTimeout(timer);
  }
  result.ok = result.ready === 'true' && result.isDesktop === true && result.appVersion === pkg.version &&
    result.composer?.cleared && result.composer.replied && result.composer.label === '模型设置' &&
    result.layout?.checks === 8 && result.layout.focused === 2 && result.layout.power && result.sandboxed && result.frozen && isAllowedPage(result.url, backend.origin) && !pageErrors.length;
  return result;
}

async function start() {
  await app.whenReady();
  Menu.setApplicationMenu(null);
  const { startDesktopBackend } = await import('./backend.mjs');
  const workRoot = process.env.JLC_DATA_DIR ||
    (app.isPackaged ? path.join(app.getPath('userData'), 'workspace') : undefined);
  backend = await startDesktopBackend({ workRoot, quietDelivery: smoke });
  win = new BrowserWindow({
    width: 1480, height: 920, minWidth: 1100, minHeight: 700, show: false,
    autoHideMenuBar: true, backgroundColor: '#f8fafc',
    icon: path.join(import.meta.dirname, 'icon.png'),
    title: 'AI 改板助手 · JLC-PCB-Fit-Agent',
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      // Electron launched with a JS file uses the runtime's own version.
      additionalArguments: !app.isPackaged && app.getVersion() !== pkg.version
        ? ['--jlc-app-version=' + pkg.version] : [],
      contextIsolation: true, nodeIntegration: false, sandbox: true, devTools: true,
      backgroundThrottling: !smoke,
    },
  });
  attachWindowSecurity(win, backend.origin);
  registerDesktopIpc(win, backend.origin, { ipcMain, dialog, shell, app });
  if (smoke) {
    const result = await smokeTest();
    if (result.ok && process.argv.includes('--native-link')) {
      const {verifyInstalledPanel} = await import('../benchmarks/installed-link.mjs');
      result.link = await verifyInstalledPanel(backend, pkg.version);
    }
    return result;
  }
  win.once('ready-to-show', () => win.show());
  await win.loadURL(backend.url);
}

async function finishSmoke(result) {
  if (win && !win.isDestroyed()) win.destroy();
  try {
    await backend?.close();
  } catch (error) {
    pageErrors.push(error.message);
  }
  const ok = result.ok === true && !pageErrors.length;
  const line = 'DESKTOP_SMOKE_JSON:' + JSON.stringify({ ...result, pageErrors, ok }) + '\n';
  process.stdout.write(line, () => app.exit(ok ? 0 : 1));
}

if (!smoke && !app.requestSingleInstanceLock()) {
  app.quit();
} else if (smoke) {
  app.on('window-all-closed', () => {});
  start().catch(error => {
    pageErrors.push(error.message);
    return { ok: false };
  }).then(finishSmoke);
} else {
  app.on('second-instance', focusWindow);
  app.on('window-all-closed', () => app.quit());
  let quitting = false;
  app.on('before-quit', event => {
    if (!backend) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    backend.close().catch(console.error).finally(() => {
      backend = undefined;
      app.quit();
    });
  });
  start().catch(error => {
    dialog.showErrorBox('JLC-PCB-Fit-Agent 启动失败', error.message);
    app.quit();
  });
}
