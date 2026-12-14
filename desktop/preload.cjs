'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const versionArg = process.argv.find(arg => arg.startsWith('--jlc-app-version='));

contextBridge.exposeInMainWorld('jlcDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  appVersion: versionArg?.split('=')[1] || ipcRenderer.sendSync('jlc:app-version'),
  pickFile: options => ipcRenderer.invoke('jlc:pick-file', options),
  pickDirectory: options => ipcRenderer.invoke('jlc:pick-directory', options),
  saveFile: options => ipcRenderer.invoke('jlc:save-file', options),
  revealPath: targetPath => ipcRenderer.invoke('jlc:reveal-path', targetPath),
  openExternal: url => ipcRenderer.invoke('jlc:open-external', url),
}));
