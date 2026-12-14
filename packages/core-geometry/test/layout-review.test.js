import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {extractPcbScene} from '../src/pcb-scene.js';
import {reviewPcbLayout,layoutProfile} from '../src/layout-review.js';

const text = await readFile(new URL('../../../benchmarks/complex-mcu/pcb/PCB1.epcb2',import.meta.url),'utf8');
const sample = extractPcbScene(text,{full:true,manufacturing:true});
function makeBoard(parts) {
  const components = [], pads = [];
  for (const [id, nets, name] of parts) {
    components.push({id,designator:id,lcscPartName:name});
    for (const [i,[netName,x,y=0,layerId=1]] of nets.entries())
      pads.push({id:id+'.'+i,componentId:id,designator:id,netName,xy:[x,y],layerId});
  }
  return {components,pads};
}

test('four-layer layout evidence uses all pads, per-pin distances and actual manufacturing widths',()=>{
  const before = structuredClone(sample);
  const report = reviewPcbLayout(sample);
  assert.deepEqual(report.counts,{review:3,unknown:3,within:2});
  assert.deepEqual(report.byCategory,{decoupling:3,crystal:2,esd:2,power:1});
  const row = report.findings.find(r => r.anchors[0].label === 'U1.6');
  assert.equal(row.anchors[1].label,'C2.1');
  assert.equal(row.measuredMm,11.09065);
  assert.equal(report.findings.find(r => r.category === 'power').measuredMm,.22);
  assert.deepEqual(report,reviewPcbLayout(sample));
  assert.deepEqual(sample,before);
});

test('exact rail, common ground, two pins and threshold equality are required for a capacitor candidate',()=>{
  const b = makeBoard([
    ['U1',[['3V3',0],['3V3_EN',0],['GND',2]]],
    ['C1',[['3V3',0],['AGND',1]]], ['C2',[['3V3',1],['GND',2],['NC',2]]],
    ['C3',[['3v3',.5],['GND',1]]], ['C4',[['3V3',3,0,2],['GND',4]]],
    ['C5',[['3V3',6],['GND',7]]],
  ]);
  const report = reviewPcbLayout(b);
  assert.equal(report.total,1);
  assert.equal(report.findings[0].anchors[1].id,'C4.0');
  assert.equal(report.findings[0].status,'within');
  assert.match(report.findings[0].note,/不同板面/);
  assert.equal(reviewPcbLayout(b,{decouplingMm:2.99}).counts.review,1);
});

test('an ordinary diode or isolated protector is insufficient evidence for a connector',()=>{
  const b = makeBoard([
    ['J1',[['DP',0],['DM',1],['GND',3],['VBUS',4],['NC',5]]],
    ['D1',[['DP',1],['GND',2]]],['TVS1',[['DM',2],['AGND',3]]],
    ['U7',[['DP',6],['GND',7]],'USBLC6-2SC6'],
  ]);
  const r = reviewPcbLayout(b);
  assert.equal(r.total,2);
  assert.equal(r.findings[0].anchors[1].id,'U7.0');
  assert.equal(r.findings[0].status,'review');
  assert.equal(r.findings[1].status,'unknown');
  assert.equal(r.findings[1].measuredMm,null);
});

test('oscillator pairing rejects split and ambiguous chip endpoints',()=>{
  const y = ['Y1',[['XIN',1],['XOUT',2],['GND',3]]];
  const half = makeBoard([y,['U1',[['XIN',3],['XIN',4]]],['U2',[['XOUT',4]]]]);
  assert.equal(reviewPcbLayout(half).counts.unknown,2);
  const pins = [['XIN',1],['XOUT',2]];
  const ambiguous = makeBoard([y,['U1',pins],['U2',pins]]);
  assert.equal(reviewPcbLayout(ambiguous).counts.unknown,2);
  assert.equal(reviewPcbLayout(makeBoard([y,['U1',pins]])).counts.within,2);
});

test('user-defined rails preserve exact identity and report only editable narrow segments',()=>{
  const tracks = ['SYS_PWR','SYS_PWR','SYS_PWR','SYS_PWR','sys_pwr','GND','VDD_EN'].map((netName,i) =>
    ({id:String(i),netName,widthMm:[.2,.04,.3,.4,.1,.1,.1][i],points:[[1,2],[2,4]],type:i===2?'ARC':'LINE'}));
  assert.equal(reviewPcbLayout({tracks}).total,0);
  const r = reviewPcbLayout({tracks},{powerNets:['SYS_PWR']});
  assert.equal(r.total,1);
  assert.equal(r.findings[0].narrow,3);
  assert.equal(r.findings[0].editable,2);
  assert.equal(r.findings[0].measuredMm,.04);
  assert.deepEqual(r.findings[0].anchors[0].xy,[1.5,3]);
});

test('invalid thresholds, unknown controls and invalid net overrides fail closed',()=>{
  for (const p of [null,[],{crystalMm:-1},{powerWidthMm:0},{powerWidthMm:5.1},{esdMm:'5'},
    {esdMm:NaN},{powerNets:['GND']},{powerNets:['']},{powerNets:Array(33).fill('PWR')},{path:'x'}])
    assert.throws(()=>layoutProfile(p));
});

test('limited evidence rows preserve counts and prioritize excess over unknowns',()=>{
  const b = makeBoard([['J1',Array.from({length:505},(_,i)=>['DATA'+i,i])]]);
  b.tracks = [{netName:'VIN',points:[[1,1],[2,2]],type:'LINE',widthMm:.12,id:'a'}];
  const r = reviewPcbLayout(b);
  assert.equal(r.total,506);
  assert.equal(r.findings.length,500);
  assert.equal(r.omitted,6);
  assert.equal(r.findings[0].category,'power');
});
