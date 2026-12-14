import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function appShortcut({ key, alt, control, shift, meta, isComposing }) {
  if (alt || meta || isComposing) return;
  const k = key?.toLowerCase();
  if (!control && !shift) {
    if (k === 'f12') return 'devtools';
    if (k === 'f5') return 'reload';
  }
  if (control && shift && k === 'i') return 'devtools';
  if (control && !shift && k === 'r') return 'reload';
}

export function shouldBypassAppShortcut(input) {
  return !appShortcut(input);
}

export function isAllowedPage(url, allowedOrigin) {
  try {
    const page = new URL(url);
    return page.protocol === 'http:' && page.origin === allowedOrigin;
  } catch {
    return false;
  }
}

export function externalUrl(value) {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\x00-\x1f\\]/.test(value)) {
    throw new TypeError('Expected an HTTPS URL');
  }
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new TypeError('Invalid external URL');
  return url.href;
}

export function attachWindowSecurity(win, allowedOrigin, shell = require('electron').shell) {
  const contents = win.webContents;
  contents.setIgnoreMenuShortcuts(true);
  contents.on('before-input-event', (event, input) => {
    const action = appShortcut(input);
    if (!action || input.type !== 'keyDown') return;
    event.preventDefault();
    if (input.isAutoRepeat || !isAllowedPage(contents.getURL(), allowedOrigin)) return;
    if (action === 'devtools') contents.toggleDevTools();
    else contents.reload();
  });
  const guard = (event, url) => {
    if (!isAllowedPage(event.url ?? url, allowedOrigin)) event.preventDefault();
  };
  contents.on('will-navigate', guard);
  contents.on('will-redirect', guard);
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    try {
      shell.openExternal(externalUrl(url)).catch(error => console.warn(error.message));
    } catch { /* Invalid and non-HTTPS popups are denied. */ }
    return { action: 'deny' };
  });
}
