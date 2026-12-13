import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import JSZip from 'jszip';
import { reviewBoard } from '../../fit-agent/src/ecosystem/production.js';
import { createProjectCopy } from '../../eda-bridge/src/transaction.js';
import { runPcbChecks, countDrcViolations } from '../../eda-bridge/src/drc.js';

const digest = (b) => createHash('sha256').update(b).digest('hex');
const generate = `
 const {pcbUuid,kind}=__CLI__.args;
 if((await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==pcbUuid)throw Error('图页已变化');
 const api=eda.pcb_ManufactureData;
 const f=kind==='gerber'?await api.getGerberFile('Gerber'):kind==='bom'?await api.getBomFile('BOM','xlsx'):await api.getPickAndPlaceFile('Placement','xlsx','mm');
 if(!f||!f.size||f.size>32*1024*1024)throw Error('未能导出 '+kind+' 或文件过大');
 const bytes=new Uint8Array(await f.arrayBuffer());
 let str='';
 for(let i=0;i<bytes.length;i+=16384)str+=String.fromCharCode(...bytes.subarray(i,i+16384));
 return {size:bytes.length,data:btoa(str)};
`;
export async function productionZip(source, dir, client, options = {}) {
  const copy = await createProjectCopy(source.newProjectDir, path.join(dir, 'verified'), source.newPcbMember);
  if (copy.beforeSha256 !== source.expectedSha256) throw Error('副本已变更');
  const read = () => readFile(copy.pcbPath);
  const review = reviewBoard(await read().then((b) => b.toString()), options);
  const zip = new JSZip();
  const opened = await client.openProject(copy.manifestPath, { headless: true, fallbackToVisible: false });
  try {
    const pcbUuid = source.pcbUuid ?? (opened.pcbs.length === 1 ? opened.pcbs[0].uuid : null);
    if (!pcbUuid || !opened.pcbs.some((p) => p.uuid === pcbUuid) || !opened.headless)
      throw Error('未确认后台 PCB 图页');
    const invoke = (code, kind) =>
      client.invoke(opened.sessionId, code, {
        args: { pcbUuid, kind, readyTimeoutMs: 15000 },
        timeoutMs: 90000,
      });
    const drc = await invoke(runPcbChecks);
    const details = countDrcViolations(drc.details);
    if (!drc.passed || details.totalViolations !== 0)
      throw Error('仍有 DRC 问题或检查不完整，未导出生产文件');
    const files = {};
    for (const [kind, name] of [
      ['gerber', 'Gerber.zip'],
      ['bom', 'BOM.xlsx'],
      ['placement', 'Placement.xlsx'],
    ]) {
      const result = await invoke(generate, kind);
      const data = Buffer.from(result.data, 'base64');
      if (data.length !== result.size) throw Error('导出文件不完整');
      const inner = await JSZip.loadAsync(data, { checkCRC32: true });
      const members = Object.keys(inner.files);
      if (
        kind === 'gerber'
          ? !members.some((n) => /\.(gbr|gtl|gbl|gko)$/i.test(n))
          : !members.includes('xl/workbook.xml')
      )
        throw Error('导出格式不符 ' + kind);
      files[name] = { bytes: data.length, sha256: digest(data), members };
      zip.file(name, data);
    }
    if (digest(await read()) !== source.expectedSha256) throw Error('导出时 PCB 版本变化');
    zip.file(
      'review.json',
      JSON.stringify(
        { ...review, files, pcbUuid, sha256: source.expectedSha256, drc: details.totalViolations },
        null,
        2,
      ),
    );
    return await zip.generateAsync({ type: 'nodebuffer' });
  } finally {
    await client.closeSession(opened.sessionId);
  }
}
