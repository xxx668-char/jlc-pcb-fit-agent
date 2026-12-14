import { access, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { externalUrl, isAllowedPage } from './window-chrome.mjs';

const presets = {
  pcb: { name: 'PCB 工程', extensions: ['eprj3', 'epcb2', 'epro2', 'PcbDoc', 'zip', 'json'] },
  stl: { name: '三维模型', extensions: ['stl', 'step', 'stp'] },
  rules: { name: '规则', extensions: ['json'] },
  any: { name: '所有文件', extensions: ['*'] },
};
const maxBytes = 100 * 1024 * 1024;

function fileFilters(kind, filters) {
  if (filters == null) return [Object.hasOwn(presets, kind) ? presets[kind] : presets.any];
  if (!Array.isArray(filters) || filters.length > 20) throw new TypeError('Invalid filters');
  return filters.map(({ name, extensions }) => {
    if (typeof name !== 'string' || !name.trim() || !Array.isArray(extensions) || !extensions.length ||
        extensions.length > 32 || !extensions.every(ext => typeof ext === 'string' && /^(?:\*|[\w-]+)$/.test(ext))) {
      throw new TypeError('Invalid file filter');
    }
    return { name, extensions };
  });
}

function saveBytes({ text, dataBase64 }) {
  if ((text === undefined) === (dataBase64 === undefined)) throw new TypeError('Supply text or dataBase64');
  const tooLarge = () => new RangeError('Maximum file size is 100 MiB');
  if (typeof text === 'string') {
    if (Buffer.byteLength(text) > maxBytes) throw tooLarge();
    return Buffer.from(text, 'utf8');
  }
  if (typeof dataBase64 !== 'string') throw new TypeError('Expected a string');
  if (dataBase64.length > 4 * Math.ceil(maxBytes / 3) || Buffer.byteLength(dataBase64, 'base64') > maxBytes) {
    throw tooLarge();
  }
  if (dataBase64.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64)) throw new TypeError('Invalid base64');
  return Buffer.from(dataBase64, 'base64');
}

function localPath(value) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f]/.test(value) || /^[\\/]{2}/.test(value)) {
    throw new TypeError('Expected a local path');
  }
  return value;
}

export function registerDesktopIpc(win, origin, { ipcMain, dialog, shell, app }) {
  const trusted = event => !win.isDestroyed() && event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame && isAllowedPage(event.senderFrame?.url, origin);
  ipcMain.on('jlc:app-version', event => {
    event.returnValue = trusted(event) ? app.getVersion() : null;
  });
  function handle(channel, action) {
    ipcMain.handle(channel, (event, value) => {
      if (!trusted(event)) throw new Error('Untrusted desktop IPC sender');
      return action(value);
    });
  }

  async function pick(directory, { title, kind } = {}) {
    const options = { properties: [directory ? 'openDirectory' : 'openFile'] };
    if (typeof title === 'string') options.title = title;
    if (!directory) options.filters = fileFilters(kind);
    const result = await dialog.showOpenDialog(win, options);
    const selected = result.canceled ? null : result.filePaths[0];
    return { canceled: !selected, path: selected || null, name: selected ? path.basename(selected) : null };
  }

  handle('jlc:pick-file', options => pick(false, options));
  handle('jlc:pick-directory', options => pick(true, options));
  handle('jlc:save-file', async options => {
    const bytes = saveBytes(options);
    const filters = fileFilters(options.kind, options.filters);
    const defaultPath = options.defaultPath ? localPath(options.defaultPath) : undefined;
    const { canceled, filePath } = await dialog.showSaveDialog(win, { defaultPath, filters });
    if (canceled || !filePath) return { canceled: true, path: null };
    // Only the native dialog's confirmed path is a write destination.
    await writeFile(filePath, bytes);
    return { canceled: false, path: filePath };
  });
  handle('jlc:reveal-path', async value => {
    const resolved = path.resolve(localPath(value));
    await access(resolved);
    shell.showItemInFolder(resolved);
    return true;
  });
  handle('jlc:open-external', async value => {
    await shell.openExternal(externalUrl(value));
    return true;
  });
}
