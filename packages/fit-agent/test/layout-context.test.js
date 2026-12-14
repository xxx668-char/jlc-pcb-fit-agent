import test from 'node:test';
import assert from 'node:assert/strict';
import {compactLayout,layoutContext} from '../src/layout-context.js';

const row = (category,...labels) => ({category,anchors:labels.map(label=>({kind:'pad',id:label,label}))});
const findings = [...Array.from({length:25},(_,i)=>row('decoupling','U8.'+(i+1),'C'+(i+1)+'.1')),
  row('crystal','Y2.1','U8.26'),row('crystal','Y2.2','U8.27'),row('esd','J1.3')];
const report = {total:findings.length,findings,byCategory:{decoupling:25,crystal:2,esd:1,power:0}};

test('the pair of named endpoints ranks above shared chip or partial identifiers',()=>{
  const {rows,category} = layoutContext(report,'电赛审板，Y2 的信号通往 U8 的哪些脚？');
  assert.equal(category,'crystal');
  assert.deepEqual(rows.slice(0,2),findings.slice(25,27));
  assert.equal(layoutContext(report,'U8').category,null);
  assert.equal(layoutContext(report,'U8 的去耦和晶振').category,'all');
  assert.equal(layoutContext(report,'电赛审板').category,'all');
  assert.equal(layoutContext(report,'u8.18').rows[0].anchors[1].label,'C18.1');
});

test('bounded context keeps exact pin and all evidence categories without mutating the full report',()=>{
  const before = structuredClone(report);
  const compact = compactLayout(report,'查看 C22',['J1.3']);
  assert.equal(compact.findings.length,12);
  assert.equal(compact.omitted,16);
  assert.equal(compact.findings[0].anchors[1].label,'C22.1');
  assert.equal(new Set(compact.findings.map(r=>r.category)).size,3);
  assert.deepEqual(report,before);
});
