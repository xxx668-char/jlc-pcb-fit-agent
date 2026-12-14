import { readFileSync } from 'node:fs';
import path from 'node:path';

export function loadDotEnv({ rootDir = path.resolve(import.meta.dirname, '../../..'), env = process.env } = {}) {
  const envPath = path.join(rootDir, '.env');
  let source;
  try {
    source = readFileSync(envPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { loaded: false, path: envPath, keys: [] };
    throw error;
  }
  const keys = [];
  for (const raw of source.replace(/^\uFEFF/, '').replaceAll('\r', '').split('\n')) {
    const line = raw.trim().replace(/^export\s+/, '');
    const equal = line.indexOf('=');
    if (equal < 1 || line.startsWith('#')) continue;
    const key = line.slice(0, equal).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (Object.hasOwn(env, key) && String(env[key]).trim() !== '') continue;
    let value = line.slice(equal + 1).trim();
    const quoted = value.match(/^(["'])(.*?)\1\s*(?:#.*)?$/);
    if (quoted) {
      value = quoted[1] === "'" ? quoted[2]
        : quoted[2].replace(/\\([nrt])/g, (_, ch) => ({ n: '\n', r: '\r', t: '\t' })[ch]);
    } else {
      value = value.split('#', 1)[0].trim();
    }
    Object.defineProperty(env, key, { value, writable: true, enumerable: true, configurable: true });
    keys.push(key);
  }
  return { loaded: true, path: envPath, keys };
}
