import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireSession, tracked } from '../../eda-bridge/src/background.js';
import { createEdaCliClient } from '../../eda-bridge/src/cli-client.js';
import { resolvedPath } from '../../fit-agent/src/evidence.js';

const defaultCache = fileURLToPath(new URL('../../../tmp/altium-imports', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const isPcbDoc = name => /\.pcbdoc$/i.test(name);
const isManifest = entry => entry.isFile() && /\.eprj3$/i.test(entry.name);
const list = dir => readdir(dir, { withFileTypes: true });
const missing = error => {
  if (error.code === 'ENOENT') return null;
  throw error;
};

async function sourceFile(inputPath) {
  const info = await stat(inputPath).catch(missing);
  if (info?.isFile() && isPcbDoc(inputPath)) return inputPath;
  if (!info?.isDirectory()) return null;
  const entries = await list(inputPath);
  if (entries.some(e => e.isFile() && /\.(eprj3|epcb2)$/i.test(e.name))) return null;
  const docs = entries.filter(e => e.isFile() && isPcbDoc(e.name));
  if (docs.length > 1) {
    throw Object.assign(new Error('目录内包含多个 .PcbDoc 文件，请直接填写具体 .PcbDoc 文件的完整路径'), { status: 400 });
  }
  return docs.length ? path.join(inputPath, docs[0].name) : null;
}

async function projectDir(root) {
  const entries = await list(root).catch(missing);
  if (!entries) return null;
  if (entries.some(isManifest)) return root;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.import-')) continue;
    const child = path.join(root, entry.name);
    if ((await list(child)).some(isManifest)) return child;
  }
  return null;
}

// Keep filenames and paths out of executable code. The client never receives the source path.
const importCode = `
  const { url, fileName, outDir } = __CLI__.args;
  const response = await eda.sys_ClientUrl.request(url, 'GET');
  const buf = await response.arrayBuffer();
  const file = new File([buf], fileName, { type: 'application/octet-stream' });
  return await eda.sys_FileManager.importProjectByProjectFile(file, 'Altium Designer', {
    importOption: 'ImportDocument', viaSolderMaskExpansion: 'custom', boardOutlineSource: 'keepout',
    associateFootprint: true, associate3DModel: false,
  }, { operation: 'Offline Client Local Path', folderPath: outDir, fileFormat: 'eprj3' });
`;

async function cli(executable, argv, timeout = 45000) {
  const { stdout, error } = await new Promise(resolve => childProcess.execFile(executable, argv, {
    windowsHide: true, encoding: 'utf8', timeout: timeout + 5000, maxBuffer: 64 * 1024 * 1024,
  }, (error, stdout) => resolve({ error, stdout })));
  if (error && !stdout) throw error;
  const raw = JSON.parse(stdout.replace(/^\uFEFF/, '').trim());
  if (error || !raw.ok) throw Object.assign(error ?? new Error(raw.error?.message ?? '嘉立创 CLI 导入失败'), { raw });
  return raw.value;
}

async function importWithCli(executable, { pcbBytes, fileName }, stage, outDir) {
  const route = '/' + randomUUID();
  let served = false;
  const server = createServer((req, res) => {
    if (served || req.method !== 'GET' || req.url !== route) return res.writeHead(404).end();
    served = true;
    res.writeHead(200, {
      'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store',
      'Content-Type': 'application/octet-stream', 'Content-Length': pcbBytes.length,
    });
    res.end(pcbBytes);
  });
  const codeFile = path.join(stage, 'import.js');
  const sessions = async () => {
    const value = await cli(executable, ['session', 'list']);
    const rows = value?.sessions ?? value;
    if (!Array.isArray(rows)) throw new Error('无法验证嘉立创会话列表');
    return rows;
  };
  const sessionKey = row => String(row.sessionId ?? row.id);
  const previous = new Set((await sessions()).map(sessionKey));
  let session;
  try {
    await writeFile(codeFile, importCode, { flag: 'wx' });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + route;

    // Bare open has no project path. Only accept a new headless CLI session, never a visible fallback.
    let opened, failure;
    try {
      opened = await cli(executable, ['open', '--headless', '--timeout', '45000']);
    } catch (error) {
      failure = error;
      opened = [error.raw?.value, error.raw?.error?.data, error.raw?.error].find(o => o?.sessionId != null);
    }
    const id = opened?.sessionId;
    if ((!Number.isSafeInteger(id) && !(typeof id === 'string' && id.trim())) || previous.has(String(id))
        || (opened.origin != null && opened.origin !== 'cli') || opened.headless === false) {
      throw failure ?? new Error('未获得独立的嘉立创后台会话');
    }
    session = String(id);
    if (failure) throw failure;
    const matches = (await sessions()).filter(row => sessionKey(row) === session);
    if (matches.length > 1 || matches.some(row => row.headless !== true || row.origin !== 'cli')) {
      session = null;
      throw new Error('拒绝接管未能验证归属的嘉立创会话');
    }
    if (!matches.length || matches[0].status === 'closed') throw new Error('嘉立创后台会话不可用');
    const result = await cli(executable, [
      'invoke', '--session', session, '--ext-uuid', 'eda', '--timeout', '120000', '--code-file', codeFile,
      '--args', JSON.stringify({ url, fileName, outDir }),
    ], 120000);
    if (!served || result === false) throw new Error('嘉立创未完成 Altium 工程导入');
  } finally {
    try {
      if (session) await cli(executable, ['session', 'close', '--session', session, '--destroy']);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(codeFile, { force: true });
    }
  }
}

export async function resolveAltiumProject(inputPath, { cacheRoot = defaultCache, executablePath, runImport } = {}) {
  const pcbDocPath = await sourceFile(inputPath);
  if (!pcbDocPath) return null;
  const pcbBytes = await readFile(pcbDocPath);
  const sourceSha256 = sha256(pcbBytes);
  const cacheDir = path.join(cacheRoot, sourceSha256.slice(0, 16));
  const source = { format: 'altium', sourcePath: pcbDocPath, sourceSha256 };
  const findCached = async () => {
    if (path.relative(cacheDir, await resolvedPath(cacheDir))) throw new Error('导入缓存目录不能包含路径链接');
    return projectDir(cacheDir);
  };
  const existing = await findCached();
  if (existing) return { ...source, convertedDir: existing, cached: true };

  const input = { pcbDocPath, pcbBytes, cacheDir, fileName: path.basename(pcbDocPath) };
  const verifySource = async () => {
    if (sha256(await readFile(pcbDocPath)) !== sourceSha256) {
      throw Object.assign(new Error('导入期间 .PcbDoc 源文件发生变化，请重新打开'), { status: 409 });
    }
  };
  const verify = async dir => {
    await verifySource();
    const converted = await projectDir(dir);
    if (!converted) throw new Error('嘉立创导入未生成 .eprj3 工程');
    return converted;
  };
  if (runImport) {
    await mkdir(cacheDir, { recursive: true });
    await runImport(input);
    return { ...source, convertedDir: await verify(cacheDir), cached: false };
  }
  const executable = executablePath ?? createEdaCliClient().detectExecutable();
  if (!executable || !(await stat(executable).catch(missing))?.isFile()) {
    throw Object.assign(new Error('检测到 Altium Designer 工程（.PcbDoc），本机未检测到嘉立创 EDA 专业版 CLI，请先在嘉立创客户端导入保存为 .eprj3 后再打开。'), { status: 422 });
  }
  return tracked(async () => {
    const unlock = await acquireSession();
    try {
      // Both the source and cache may have changed while waiting for another session.
      await verifySource();
      const cached = await findCached();
      if (cached) return { ...source, convertedDir: cached, cached: true };
      await mkdir(cacheDir, { recursive: true });
      const stage = await mkdtemp(path.join(cacheDir, '.import-'));
      try {
        const outDir = path.join(stage, 'out');
        await mkdir(outDir);
        await importWithCli(executable, input, stage, outDir);
        const generated = await verify(outDir);
        const convertedDir = path.join(cacheDir, 'project');
        await rename(generated, convertedDir);
        return { ...source, convertedDir, cached: false };
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
    } finally {
      unlock();
    }
  });
}
