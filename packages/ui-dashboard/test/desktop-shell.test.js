import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { startDesktopBackend } from '../../../desktop/backend.mjs';
import { registerDesktopIpc } from '../../../desktop/ipc.mjs';
import { attachWindowSecurity, shouldBypassAppShortcut } from '../../../desktop/window-chrome.mjs';
import { createDashboardServer } from '../src/server.js';

const repo = path.resolve(import.meta.dirname, '../../..');
const origin = 'http://127.0.0.1:4173';
const post = (url, body) => fetch(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const upload = (url, body, filename = 'board.PcbDoc') => fetch(url + '/api/studio/upload', {
  method: 'POST', headers: { 'X-Filename': encodeURIComponent(filename) }, body,
});

async function scratch(t) {
  const tmp = path.join(repo, 'tmp');
  await mkdir(tmp, { recursive: true });
  assert.equal(path.relative(tmp, await realpath(tmp)), '');
  const dir = await mkdtemp(path.join(tmp, 'desktop-test-'));
  t.after(async () => {
    assert.equal(path.dirname(await realpath(dir)), tmp);
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  return dir;
}

test('Windows icon contains four RGBA PNGs with the standalone image at 256px', async () => {
  const ico = await readFile(path.join(repo, 'desktop/icon.ico'));
  const png = await readFile(path.join(repo, 'desktop/icon.png'));
  assert.deepEqual(ico.subarray(0, 6), Buffer.from([0, 0, 1, 0, 4, 0]));
  let next = 6 + 16 * 4;
  for (const [i, size] of [256, 48, 32, 16].entries()) {
    const at = 6 + 16 * i;
    assert.equal(ico[at] || 256, size);
    assert.equal(ico[at + 1] || 256, size);
    assert.equal(ico.readUInt32LE(at + 12), next);
    const frame = ico.subarray(next, next + ico.readUInt32LE(at + 8));
    assert.equal(frame.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(frame.readUInt32BE(16), size);
    assert.equal(frame.readUInt32BE(20), size);
    assert.deepEqual(frame.subarray(24, 26), Buffer.from([8, 6]));
    if (i === 0) assert.deepEqual(frame, png);
    next += frame.length;
  }
  assert.equal(next, ico.length);
});

test('CAD keys bypass the shell, only exact DevTools and reload chords are intercepted', () => {
  const pass = [
    ...['+', '-', '=', 'k', 'V', 'M', 'Home', ' ', '[', ']', '?'].map(key => ({ key })),
    ...['2', '3', '4', '5', 'W', 'V', 'P', 'R', 'K', 'M'].map(key => ({ key, alt: true })),
    ...['0', '+', '-', '=', 'k'].map(key => ({ key, control: true })),
    { key: 'R', control: true, shift: true }, { key: 'F5', alt: true }, { key: 'F12', isComposing: true },
  ];
  const actions = [{ key: 'F12' }, { key: 'I', control: true, shift: true }, { key: 'F5' }, { key: 'r', control: true }];
  for (const key of pass) assert.equal(shouldBypassAppShortcut(key), true, JSON.stringify(key));
  for (const key of actions) assert.equal(shouldBypassAppShortcut(key), false, JSON.stringify(key));

  const calls = [];
  let popup, url = origin + '/';
  const contents = Object.assign(new EventEmitter(), {
    setIgnoreMenuShortcuts: enabled => assert.equal(enabled, true),
    setWindowOpenHandler: handler => { popup = handler; },
    getURL: () => url,
    toggleDevTools: () => calls.push('devtools'),
    reload: () => calls.push('reload'),
  });
  attachWindowSecurity({ webContents: contents }, origin, { async openExternal(link) { calls.push(link); } });
  const dispatch = (name, arg) => {
    let prevented = false;
    contents.emit(name, { preventDefault() { prevented = true; } }, arg);
    return prevented;
  };
  for (const key of pass) assert.equal(dispatch('before-input-event', { type: 'keyDown', ...key }), false);
  for (const key of actions) assert.equal(dispatch('before-input-event', { type: 'keyDown', ...key }), true);
  dispatch('before-input-event', { type: 'keyUp', key: 'F5' });
  dispatch('before-input-event', { type: 'keyDown', key: 'F5', isAutoRepeat: true });
  assert.equal(dispatch('will-navigate', url), false);
  url = origin + '0/';
  assert.equal(dispatch('will-navigate', url), true);
  assert.equal(dispatch('will-redirect', 'file:///unknown'), true);
  dispatch('before-input-event', { type: 'keyDown', key: 'F5' });
  for (const link of ['file:///x', 'javascript:alert(1)', 'http://example.org', 'https://a:b@example.org', 'https://example.org/']) {
    assert.deepEqual(popup({ url: link }), { action: 'deny' });
  }
  assert.deepEqual(calls, ['devtools', 'devtools', 'reload', 'reload', 'https://example.org/']);
});

test('loopback backend falls back on EADDRINUSE and isolates imports, uploads and verified repairs', async t => {
  const dir = await scratch(t);
  const first = await startDesktopBackend({ preferredPort: 0, workRoot: path.join(dir, 'one') });
  const workRoot = path.join(dir, 'new', 'workspace');
  let second;
  try {
    second = await startDesktopBackend({ preferredPort: first.port, workRoot, quietDelivery: true });
    assert.notEqual(second.port, first.port);
    assert.equal(second.server.address().address, '127.0.0.1');
    assert.equal(second.workRoot, workRoot);
    const tmp = path.join(workRoot, 'tmp');
    for (const backend of [first, second]) {
      assert.equal(new URL(backend.url).origin, backend.origin);
      const response = await fetch(backend.origin + '/api/status');
      assert.equal(response.status, 200);
      const status = await response.json();
      assert.equal(status.ok, true);
      assert.equal(status.repoRoot, repo);
      assert.equal(status.workRoot, path.join(backend.workRoot, 'tmp'));
    }
    const bytes = Buffer.from('fixture for a cached import');
    const saved = await (await upload(second.origin, bytes)).json();
    assert.equal(saved.ok, true, saved.error);
    assert.equal(path.dirname(path.dirname(saved.path)), path.join(tmp, 'uploads'));
    assert.deepEqual(await readFile(saved.path), bytes);
    assert.equal(saved.sha256, createHash('sha256').update(bytes).digest('hex'));

    // Exercise the real Altium cache lookup without invoking a native import.
    const cached = path.join(tmp, 'altium-imports', saved.sha256.slice(0, 16), 'project');
    await cp(path.join(repo, 'benchmarks/pro-datum/RevA'), cached, { recursive: true });
    const rules = await (await post(second.origin + '/api/studio/suggest-rules', { newPath: saved.path })).json();
    assert.equal(rules.ok, true, rules.error);
    assert.deepEqual(rules.summary.candidateSizeMm, [10, 4]);

    const scenario = await (await post(second.origin + '/api/run-scenario', { scenarioId: 'pro-datum-repair' })).json();
    assert.equal(scenario.ok, true, scenario.error);
    assert.ok(scenario.repairId);
    assert.equal(scenario.repair.copyDir, path.join(workRoot, 'repairs', scenario.repairId, 'project'));
    const pcb = await readFile(scenario.repair.copyPcbPath);
    assert.equal(createHash('sha256').update(pcb).digest('hex'), scenario.repair.afterSha256);
    assert.deepEqual((await readdir(tmp)).sort(), ['altium-imports', 'uploads']);
    assert.deepEqual(await readdir(path.join(first.workRoot, 'repairs')), []);
    assert.deepEqual(await readdir(path.join(first.workRoot, 'tmp')), []);
  } finally {
    await second?.close();
    await Promise.all([first.close(), first.close()]);
  }
  assert.equal(first.server.listening, false);
  assert.equal(second.server.listening, false);
});

test('dashboard env fallback, explicit root precedence and refusal of escaping directory links', async t => {
  const dir = await scratch(t);
  const envRoot = path.join(dir, 'from-env'), override = path.join(dir, 'override');
  const previous = process.env.JLC_DATA_DIR;
  const options = { openClient: () => ({}) };
  const servers = [];
  try {
    process.env.JLC_DATA_DIR = envRoot;
    servers.push(createDashboardServer(options), createDashboardServer({ ...options, workRoot: override }));
  } finally {
    if (previous === undefined) delete process.env.JLC_DATA_DIR;
    else process.env.JLC_DATA_DIR = previous;
  }
  const outside = path.join(dir, 'outside');
  await mkdir(outside);
  for (const [index, server] of servers.entries()) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = 'http://127.0.0.1:' + server.address().port;
      const root = index ? override : envRoot;
      assert.equal((await (await fetch(url + '/api/status')).json()).workRoot, root);
      await symlink(outside, path.join(root, 'uploads'), 'junction');
      assert.equal((await upload(url, 'test')).status, 400);
      assert.deepEqual(await readdir(outside), []);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }
  const linked = path.join(dir, 'linked');
  await symlink(outside, linked, 'junction');
  await assert.rejects(startDesktopBackend({ workRoot: linked, preferredPort: 0 }), /路径链接/);
  await assert.rejects(startDesktopBackend({ workRoot: path.join(linked, 'new') }), /路径链接/);
  assert.deepEqual(await readdir(outside), []);
});

test('disconnecting a window does not cut short a pending repair operation', { timeout: 5000 }, async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const repairs = { async checkout() { started.resolve(); await release.promise; return {}; } };
  const server = createDashboardServer({ repairs });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const response = post('http://127.0.0.1:' + server.address().port + '/api/versions/checkout', { repairId: 'test' })
    .catch(() => null);
  try {
    await started.promise;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    let idle = false;
    const drain = server.waitForIdle().then(() => { idle = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(idle, false);
    release.resolve();
    await drain;
    assert.equal(idle, true);
  } finally {
    release.resolve();
    server.close();
    await response;
  }
});

test('desktop IPC verifies the main frame for every channel and restricts native operations', async t => {
  const dir = await scratch(t);
  const file = path.join(dir, 'picked.json');
  const ipcMain = new EventEmitter(), handlers = new Map(), opened = [];
  ipcMain.handle = (name, callback) => handlers.set(name, callback);
  const frame = { url: origin + '/' }, sender = { mainFrame: frame };
  const win = { webContents: sender, isDestroyed: () => false };
  let lastDialog, canceled = false;
  const dialog = {
    async showOpenDialog(parent, options) {
      assert.equal(parent, win);
      lastDialog = options;
      return { canceled, filePaths: [options.properties[0] === 'openDirectory' ? dir : file] };
    },
    async showSaveDialog(parent, options) {
      assert.equal(parent, win);
      lastDialog = options;
      return { canceled, filePath: file };
    },
  };
  registerDesktopIpc(win, origin, {
    ipcMain, dialog, app: { getVersion: () => '1.4.0' },
    shell: { showItemInFolder: value => opened.push(value), openExternal: value => opened.push(value) },
  });
  const event = { sender, senderFrame: frame };
  const invoke = async (name, args) => handlers.get('jlc:' + name)(event, args);
  assert.equal(handlers.size, 5);
  const invalid = [null, 'about:blank', 'https://example.org/', origin + '0/'];
  for (const url of invalid) {
    frame.url = url;
    ipcMain.emit('jlc:app-version', event);
    assert.equal(event.returnValue, null);
    for (const handler of handlers.values()) assert.throws(() => handler(event), /Untrusted/);
  }
  frame.url = origin + '/';
  for (const handler of handlers.values()) {
    assert.throws(() => handler({ sender, senderFrame: { ...frame } }), /Untrusted/);
    assert.throws(() => handler({ sender: {}, senderFrame: frame }), /Untrusted/);
  }
  ipcMain.emit('jlc:app-version', event);
  assert.equal(event.returnValue, '1.4.0');
  for (const [kind, extensions] of Object.entries({
    pcb: ['eprj3', 'epcb2', 'epro2', 'PcbDoc', 'zip', 'json'], stl: ['stl', 'step', 'stp'], rules: ['json'], any: ['*'],
  })) {
    assert.deepEqual(await invoke('pick-file', { kind }), { canceled: false, path: file, name: 'picked.json' });
    assert.deepEqual(lastDialog.filters[0].extensions, extensions);
  }
  assert.equal((await invoke('pick-directory', { title: '目录' })).path, dir);
  assert.deepEqual(lastDialog, { title: '目录', properties: ['openDirectory'] });
  canceled = true;
  assert.equal((await invoke('pick-file')).path, null);
  assert.equal((await invoke('save-file', { text: 'cancel' })).canceled, true);
  assert.deepEqual(await readdir(dir), []);
  canceled = false;
  await assert.rejects(invoke('save-file', { dataBase64: 'A'.repeat(140_000_000) }), /100 MiB/);
  await assert.rejects(invoke('save-file', { dataBase64: '%!!$' }), /base64/);
  await assert.rejects(invoke('save-file', { text: 'a', dataBase64: 'YQ==' }));
  await assert.rejects(invoke('reveal-path', ''), /path/);
  await assert.rejects(invoke('reveal-path', file), { code: 'ENOENT' });
  await assert.rejects(invoke('open-external', 'file:///x'), /HTTPS/);
  assert.deepEqual(opened, []);
  const result = await invoke('save-file', { text: '设计', defaultPath: path.join(dir, 'unconfirmed.json') });
  assert.deepEqual(result, { canceled: false, path: file });
  assert.equal(await readFile(file, 'utf8'), '设计');
  await invoke('save-file', { dataBase64: 'AP8=' });
  assert.deepEqual(await readFile(file), Buffer.from([0, 255]));
  assert.deepEqual(await readdir(dir), ['picked.json']);
  await invoke('reveal-path', file);
  await invoke('open-external', 'https://example.org');
  assert.deepEqual(opened, [file, 'https://example.org/']);
});
