// Combine immutable first-pass reports with explicitly supplied rerun logs.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const root=path.resolve(import.meta.dirname,'..');
const tmp=path.join(root,'tmp'),out=path.join(root,'benchmarks/results');
const read=f=>fs.readFileSync(f,'utf8');
const hash=f=>createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const reports=[];
const metadata=process.argv.slice(2);
assert.ok(metadata.length,'Pass snapshot names and optional :suite=logfile pairs, relative to tmp/');
const rows=['unit','ui','board','build','baseline','format','drc','agent','studio','qwen','electrical','routing','production'];
const titles=['单元与服务接口','浏览器与插件面板','画板与装配','插件构建','离线评测','格式与几何','原生 DRC 场景','定向改板','原生联动','本机 Qwen','连续电气修改','电气样板','生产包'];
for(const arg of metadata){
 const [name,...fixes]=arg.split(':');
 assert.match(name,/^stage-[\d.]+-[\w-]+$/);
 const dir=path.join(tmp,name);
 const original=JSON.parse(read(path.join(dir,'report.json')));
 const version=original.version;
 const expected=rows.slice(0,version==='0.6.0'?11:['0.7.0','0.8.0'].includes(version)?12:13);
 const checks=structuredClone(original.checks);
 assert.deepEqual(checks.map(c=>c.name).sort(),expected.sort(),version+' suites incomplete');
 for(const c of checks)c.logSha256=hash(path.join(dir,c.name+'.log'));
 const retries=[];
 for(const pair of fixes){
   const [suite,file]=pair.split('=');
   assert.match(file,/^[a-zA-Z\d_-]+\.log$/);
   const c=checks.find(t=>t.name===suite);
   assert.ok(c);
   const log=path.join(tmp,file);
   const body=read(log);
   assert.ok(body.includes('@'+version+' '),file+' wrong version');
   retries.push({first:{...c},rerunFile:file});
   for(const key of ['pass','fail','cancelled','skipped'])c[key]=Number(body.match(new RegExp('ℹ '+key+' (\\d+)'))?.[1]);
   assert.ok(c.pass>0&&c.pass===Number(body.match(/ℹ tests (\d+)/)?.[1]));
   c.ms=Number(body.match(/ℹ duration_ms ([\d.]+)/)?.[1]);
   c.logSha256=hash(log);
   // The first exit is preserved. The replacement's outcome is derived from the complete Node test footer.
   delete c.exit;
   c.rerun=true;
 }
 for(const c of checks){
   if(!c.rerun)assert.equal(c.exit,0,version+' '+c.name);
   if(c.name!=='build'){
     assert.ok(c.pass>0);
     assert.equal(c.fail,0);assert.equal(c.skipped,0);assert.equal(c.cancelled??0,0);
   }
 }
 const live=JSON.parse(read(path.join(dir,'benchmarks/results/live-eda-e2e-latest.json')));
 assert.ok(live.runLiveDrc&&live.headless&&live.cases.length===6&&live.drcSnapshotCount===9);
 assert.ok(live.cases.every(x=>x.passed&&x.sourceUnchanged&&JSON.stringify(x.sourceBefore)===JSON.stringify(x.sourceAfter)));
 reports.push({version,snapshot:name,started:original.started,firstRunEnded:original.updated,initialSourceHash:original.sourceSha256,checks,retries,
 tests:checks.reduce((n,c)=>n+(c.pass??0),0),snapshots:live.drcSnapshotCount,
 cases:live.cases.map(c=>({id:c.id,verdict:c.status,drc:c.drcSnapshots.map(s=>s.totalViolations),unchanged:c.sourceUnchanged,before:c.beforeSha256,after:c.afterSha256}))});
}
const final=reports.at(-1);
const build='extension/build/dist/jlc-pcb-fit-agent-ext_v'+final.version+'.eext';
const json={generated:new Date().toISOString(),build,sha256:hash(path.join(root,build)),reports};
const lines=['# 分阶段验收明细','', '每列采用该版本最后一次有效结果。初次失败和复测日志索引保留在同名 JSON 中。计数使用 Node 报告的通过项和场景数，包含父测试，不代表独立板卡数量。','',
'| 类别 | '+reports.map(r=>'V'+r.version).join(' | ')+' |','|---|'+reports.map(()=>'---:|').join(''),
...rows.map((id,i)=>'| '+titles[i]+' | '+reports.map(r=>{const c=r.checks.find(t=>t.name===id);return c?(c.pass??'通过')+(c.rerun?'（复测）':''):'尚未引入'}).join(' | ')+' |'),
'| 合计 | '+reports.map(r=>r.tests).join(' | ')+' |','| 失败、取消或跳过 | '+reports.map(()=>'0').join(' | ')+' |','',
'## 固定样板复核','','每版均记录 9 次原生 DRC 快照，6 个输入工程逐项比对未变化。表中数字为各次检查的问题总数。','',
'| 场景 | 结果 | DRC |','|---|---|---|',...final.cases.map(c=>'| '+c.id+' | '+(c.verdict==='blocked'?'按预期拦截':'已改副本')+' | '+(c.drc.join(' → ')||'写前拦截')+' |'),
'','## 交付身份','','插件 '+build,'','SHA-256 `'+json.sha256+'`',''];
fs.writeFileSync(path.join(out,'release-checks.json'),JSON.stringify(json,null,2)+'\n');
fs.writeFileSync(path.join(out,'release-checks.md'),lines.join('\n'));
console.log(reports.map(r=>[r.version,r.tests,r.retries.length]));