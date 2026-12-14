// Query only the package matching our UUID. Never edit a user's plugin database.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import path from 'node:path';
import {createEdaCliClient} from '../packages/eda-bridge/src/index.js';
import {createProjectCopy} from '../packages/eda-bridge/src/transaction.js';
import {extensionStatus} from './runtime-status.mjs';

const root=path.resolve(import.meta.dirname,'..');
const tmp=path.join(root,'tmp');
if (path.relative(tmp,await realpath(tmp))) throw Error('临时目录不能是链接');
const work=await mkdtemp(path.join(tmp,'extension-check-'));
const cli=createEdaCliClient({tempDir:work,isolatedProjectRoot:work});
const {uuid}=JSON.parse(await readFile(path.join(root,'extension/extension.json'),'utf8'));
function match(value) {
  if (!value || typeof value!=='object') return;
  if (value.uuid===uuid && Object.hasOwn(value,'isEnable')) return value;
  for (const child of Object.values(value)) {
    const result=match(child);
    if (result) return result;
  }
}
try {
  const built=await extensionStatus();
  if (!built.verified) throw Error(built.message);
  const copy=await createProjectCopy(path.join(root,'benchmarks/complex-mcu'),path.join(work,'sample'));
  const opened=await cli.openProject(copy.manifestPath,{headless:true,fallbackToVisible:false,mountTimeoutMs:30000});
  if (opened.headless!==true || !opened.sessionId || (opened.origin && opened.origin!=='cli')) throw Error('未确认独立后台会话');
  const {stdout}=await promisify(execFile)(cli.detectExecutable(),['functions','--session',String(opened.sessionId)],
    {windowsHide:true,encoding:'utf8',timeout:15000,maxBuffer:4*1024*1024});
  const item=match(JSON.parse(stdout));
  const config=typeof item?.config==='string' ? JSON.parse(item.config) : item?.config;
  const version=config?.version;
  console.log(JSON.stringify({built:built.version,verified:built.verified,registered:!!item,
    installed:version ?? null,enabled:item?.isEnable ?? null,versionsMatch:built.version===version}));
  if (built.version!==version) console.log('当前会话的扩展和构建包版本不同，升级请在高级 → 扩展管理器中导入 '+built.file);
} finally {
  await cli.closeOwnedSessions();
  await rm(work,{recursive:true,force:true,maxRetries:4});
}
