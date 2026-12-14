import { readFile, realpath, readdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import JSZip from 'jszip';
import { serializedRepair } from '../../eda-bridge/src/background.js';
import { createProjectCopy } from '../../eda-bridge/src/transaction.js';
import { readPatchDocument } from '../../core-geometry/src/epcb2.js';
import { coloredObj,readDiffuse } from './model-library.js';

const generate = `
  const {pcbUuid}=__CLI__.args;
  const tab=await eda.dmt_EditorControl.openDocument(pcbUuid);
  if(!tab || await eda.dmt_EditorControl.waitForDocumentReady(tab,15000)!==true ||
    (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==pcbUuid)throw Error('后台图页未就绪');
  const f=await eda.pcb_ManufactureData.get3DFile('Board_3D', 'obj',
    ['Component Model', 'Via', 'Silkscreen', 'Wire In Signal Layer'], 'Outfit', true);
  if(!f?.size)throw Error('原生 3D 导出没有返回文件');
  if(f.size>24*1024*1024)throw Error('原生 3D 导出超过 24 MB，字节数 '+f.size);
  const bytes=new Uint8Array(await f.arrayBuffer());
  let str='';
  for(let i=0;i<bytes.length;i+=16384)str+=String.fromCharCode(...bytes.subarray(i,i+16384));
  return {size:f.size,data:btoa(str)};
`;
const cache = new Map();
const hash = (b) => createHash('sha256').update(b).digest('hex');
async function inflate(file,limit) {
  const chunks = [];
  let size = 0;
  for await (const b of new Readable().wrap(file.nodeStream())) {
    size += b.length;
    if (size>limit) throw Error('展开后模型超过尺寸上限');
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

export async function decodeNative(bytes) {
  if (bytes.subarray(0, 2).toString() !== 'PK') return coloredObj(bytes);
  const zip = await JSZip.loadAsync(bytes);
  const files = Object.values(zip.files).filter((f) => !f.dir && /\.obj$/i.test(f.name));
  if (files.length !== 1) throw Error('压缩包没有唯一整板 OBJ');
  const mtls = Object.values(zip.files).filter(f=>!f.dir && /\.mtl$/i.test(f.name));
  const palette = mtls.length===1 ? readDiffuse((await inflate(mtls[0],2*1024**2)).toString('utf8')) : new Map();
  return coloredObj(await inflate(files[0],24*1024**2),palette);
}
export function native3d({ newProjectDir, newPcbMember, expectedSha256 }, dir, client) {
  return serializedRepair(async () => {
    if (
      !/^[a-f0-9]{64}$/.test(expectedSha256) ||
      !path.isAbsolute(newProjectDir) ||
      (newPcbMember != null && !/^(?:pcb[\\/])?[^\\/:]+\.epcb2$/i.test(newPcbMember))
    )
      throw Error('需要已核对的本地工程、图页和版本');
    if (
      path.relative(newProjectDir, await realpath(newProjectDir)) ||
      (await readdir(newProjectDir)).filter((s) => /\.eprj3$/i.test(s)).length !== 1
    )
      throw Error('请提供独立工程目录');
    const copy = await createProjectCopy(newProjectDir, path.join(dir, 'board'), newPcbMember ?? undefined);
    if (copy.beforeSha256 !== expectedSha256) throw Error('源 PCB 版本已变化');
    const source = path.join(newProjectDir, copy.pcbMember);
    const pcbUuid = readPatchDocument(await readFile(copy.pcbPath, 'utf8')).board.uuid;
    let opened;
    try {
      if (cache.has(expectedSha256)) return { ...cache.get(expectedSha256), cached: true };
      opened = await client.openProject(copy.manifestPath, {
        headless: true,
        fallbackToVisible: false,
        mountTimeoutMs: 30000,
      });
      if (
        (opened.origin && opened.origin !== 'cli') ||
        opened.headless !== true ||
        !opened.sessionId ||
        !opened.pcbs.some((p) => p.uuid === pcbUuid)
      )
        throw Error('未确认独立后台图页');
      const result = await client.invoke(opened.sessionId, generate, { args: { pcbUuid }, timeoutMs: 90000 });
      const bytes = Buffer.from(result.data, 'base64');
      if (!bytes.length || bytes.length > 24 * 1024 ** 2 || bytes.length !== result.size)
        throw Error('原生导出不完整');
      let decoded;
      try {
        decoded = await decodeNative(bytes);
      } catch (e) {
        throw Error('原生导出 ' + bytes.length + ' 字节，' + e.message);
      }
      if (hash(await readFile(copy.pcbPath)) !== expectedSha256) throw Error('导出期间副本已变化');
      const report = { ...decoded, bytes: bytes.length, sha256: expectedSha256, cached: false };
      if (cache.size >= 2) cache.delete(cache.keys().next().value);
      cache.set(expectedSha256, report);
      return report;
    } finally {
      try {
        if (opened?.sessionId && opened.headless === true && (!opened.origin || opened.origin === 'cli'))
          await client.closeSession(opened.sessionId);
      } finally {
        if (hash(await readFile(source)) !== expectedSha256) {
          cache.delete(expectedSha256);
          throw Error('源 PCB 已变化');
        }
      }
    }
  });
}
