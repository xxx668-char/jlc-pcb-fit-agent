import path from 'node:path';
import {createHash} from 'node:crypto';
import {readFile,readdir,realpath} from 'node:fs/promises';
import {createProjectCopy} from './transaction.js';
import {serializedRepair} from './background.js';

const exportNetlist = `
  const docs=(await eda.dmt_Schematic.getAllSchematicsInfo()).filter(s=>s.itemType==='Schematic');
  if (docs.length!==1 || !docs[0].page?.length) return {reason:'ambiguous'};
  const s=docs[0], page=s.page[0];
  if (s.parentProjectUuid!==__CLI__.args.projectUuid || page.parentSchematicUuid!==s.uuid)
    return {reason:'unbound'};
  const tab=await eda.dmt_EditorControl.openDocument(page.uuid);
  if (!tab || await eda.dmt_EditorControl.waitForDocumentReady(tab,15000)!==true ||
      (await eda.dmt_SelectControl.getCurrentDocumentInfo())?.uuid!==page.uuid ||
      (await eda.dmt_Schematic.getCurrentSchematicInfo())?.uuid!==s.uuid)
    return {reason:'unbound'};
  const file=await eda.sch_ManufactureData.getNetlistFile('joint','Protel2');
  if (!file?.size || file.size>1048576) return {reason:'size'};
  return {netlist:await file.text(),pages:s.page.length};
`;

async function digest(root) {
  const result=createHash('sha256');
  async function visit(dir) {
    const files=await readdir(dir,{withFileTypes:true});
    for (const e of files.sort((a,b)=>a.name.localeCompare(b.name))) {
      const filename=path.join(dir,e.name);
      if (e.isSymbolicLink()) throw Error('不支持包含链接的工程');
      if (e.isDirectory()) await visit(filename);
      else if (e.isFile() && /\.(eprj3|epcb2|esch\d*|elib\d*|esym\d*)$/i.test(e.name)) {
        result.update(path.relative(root,filename)).update('\0');
        result.update(createHash('sha256').update(await readFile(filename)).digest());
      }
    }
  }
  await visit(root);
  return result.digest('hex');
}

// Never derive the schematic from PCB nets. Projects with several boards or
// candidate schematics require the user's explicitly exported reference.
export function readLinkedSchematic({newProjectDir,newPcbMember,expectedSha256},workDir,client,signal) {
  return serializedRepair(async()=>{
    signal?.throwIfAborted();
    if (!path.isAbsolute(newProjectDir) || path.relative(newProjectDir,await realpath(newProjectDir)) ||
        (await readdir(newProjectDir)).filter(n=>n.toLowerCase().endsWith('.eprj3')).length!==1 ||
        (newPcbMember && !/^(?:pcb[\\/])?[^\\/:]+\.epcb2$/i.test(newPcbMember))) throw Error('请提供单个嘉立创本地工程');
    const copy=await createProjectCopy(newProjectDir,path.join(workDir,'joint-source'),newPcbMember || undefined);
    if (expectedSha256 && copy.beforeSha256!==expectedSha256) throw Error('板子已变化，请刷新');
    const version=await digest(copy.copyDir);
    async function verify() {
      if (await digest(newProjectDir)!==version) throw Error('联合审查期间源图纸已变化，请重新检查');
    }
    await verify();
    let opened;
    try {
      opened=await client.openProject(copy.manifestPath,{headless:true,fallbackToVisible:false,mountTimeoutMs:30000});
      if (!opened.sessionId || opened.headless!==true || (opened.origin && opened.origin!=='cli'))
        throw Error('未能确认独立后台会话');
      if (opened.pcbs?.length!==1) throw Error('工程有多个 PCB，请手动选择对应的原理图网表');
      signal?.throwIfAborted();
      const result=await client.invoke(opened.sessionId,exportNetlist,
        {args:{projectUuid:opened.project.uuid},timeoutMs:50000});
      if (!result?.netlist) throw Error('未获得唯一原理图的网表，请在原理图导出 Protel2 文件后选择');
      if (await digest(copy.copyDir)!==version) throw Error('后台加载改变了图纸版本，已停止联合审查');
      return {...result,version,verify,pcbSha256:copy.beforeSha256};
    } finally {
      try {
        if (opened?.sessionId && opened.headless===true && (!opened.origin || opened.origin==='cli'))
          await client.closeSession(opened.sessionId);
      } finally { await verify(); }
    }
  });
}
