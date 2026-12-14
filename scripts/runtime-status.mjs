import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { PROVIDERS } from '../packages/fit-agent/src/llm-client.js';

const root = path.resolve(import.meta.dirname, '..');
const json = async file => JSON.parse(await readFile(file, 'utf8'));
export const { version: appVersion } = await json(path.join(root, 'package.json'));
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export async function extensionStatus(dir = path.join(root, 'extension')) {
  const dist = path.join(dir, 'build', 'dist');
  const info = { expectedVersion: appVersion, installedVersion: null, files: [], verified: false,
    guidance: '客户端安装版本未知。请运行 npm run ext:build，校验通过后再手动导入。' };
  try {
    const manifest = await json(path.join(dir, 'extension.json'));
    const file = manifest.name + '_v' + appVersion + '.eext';
    info.files = (await readdir(dist).catch(e => {
      if (e.code === 'ENOENT') return [];
      throw e;
    })).filter(name => name.endsWith('.eext')).sort();
    if (manifest.version !== appVersion) throw Error('扩展源码版本不一致');
    if (!info.files.includes(file)) throw Error(info.files.length ? '没有匹配当前版本的扩展包' : '缺少扩展包');
    const filename = path.join(dist, file);
    const bytes = await readFile(filename);
    const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
    const pkg = JSON.parse(await zip.file('extension.json').async('string'));
    info.version = pkg.version;
    if (pkg.version !== appVersion || pkg.name !== manifest.name || pkg.uuid !== manifest.uuid)
      throw Error('包内扩展身份或版本不一致');
    info.sha256 = sha256(bytes);
    const meta = await json(filename + '.json');
    if (meta.file !== file || meta.version !== appVersion || meta.bytes !== bytes.length || meta.sha256 !== info.sha256)
      throw Error('扩展构建清单或 SHA-256 不一致');
    return { ...info, verified: true, file, message: '扩展包版本及 SHA-256 已核对',
      guidance: '客户端安装版本未知。请先保存工作，在嘉立创「高级 → 扩展管理器」核对版本，按需手动导入或升级 extension/build/dist/' + file + '，再核对已启用版本。' };
  } catch (error) {
    return { ...info, message: error.code === 'ENOENT' ? '扩展清单缺失' : '扩展校验失败 · ' + error.message };
  }
}

export async function localModelStatus(modelPath = path.join(root, 'tmp/local-model/qwen.gguf'), request = fetch) {
  const { baseUrl, defaultModel } = PROVIDERS['local-qwen'];
  const disabled = reason => ({ enabled: false, baseUrl, message: '本地模型未启用 · ' + reason });
  const available = new Set();
  if ((await stat(modelPath).catch(() => null))?.isFile()) available.add(defaultModel);
  if (path.basename(modelPath)==='qwen.gguf' &&
      (await stat(path.join(path.dirname(modelPath),'qwen-1.5b.gguf')).catch(()=>null))?.isFile())
    available.add('Qwen2.5-1.5B-Instruct-Q4_K_M');
  if (!available.size) return disabled('缺少 tmp/local-model/qwen.gguf 或 qwen-1.5b.gguf');
  try {
    const res = await request(baseUrl + '/models', { signal: AbortSignal.timeout(1000), redirect: 'error' });
    const model = res.ok && (await res.json()).data?.find(m => available.has(m.id));
    if (model) return { enabled: true, baseUrl, model:model.id, message: '本机 Qwen 已就绪 · ' + model.id };
  } catch { /* An absent or incompatible local service is optional. */ }
  return disabled('4184 未返回预期 Qwen 模型，请单独运行 npm run model:local');
}
