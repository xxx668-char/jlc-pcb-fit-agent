import test from 'node:test';
import assert from 'node:assert/strict';
import {parseSchematic,compareSchematic,reviewPower} from '../src/index.js';

const point=(id,net,x)=>({id,pinName:id,designator:id.split('.')[0],netName:net,layerId:1,xy:[x,0]});
const board={components:[{designator:'U1',footprintName:'SO8'},{designator:'U2',footprintName:'SO8'}],
  pads:[point('U1.1','PWR',0),point('U2.1','PWR',100),point('U2.2','gnd',50)],
  tracks:[{id:'a',layerId:1,netName:'PWR',widthMm:1,points:[[0,0],[50,0]],type:'LINE'},
    {id:'b',layerId:1,netName:'PWR',widthMm:.5,points:[[50,0],[100,0]],type:'LINE'}],vias:[],regions:[]};
const source='[\nU1\nSO8\n555\n]\n[\nU2\nSO8\nLDO\n]\n(\nPWR\nU1-1\nU2-1\n)\n(\ngnd\nU2-2\n)';
const compare=text=>compareSchematic(board,parseSchematic(text));
test('Protel-style whole-board comparison preserves case, footprints and pads',()=>{
  const ok=compare('\uFEFF'+source.replaceAll('\n','\r\n'));
  assert.equal(ok.status,'matched');
  assert.equal(ok.matched,3);
  const tabs=parseSchematic('(\nGND\nUSB1-0\nUSB1-0\n)');
  assert.equal(tabs.repeated,1);
  assert.equal(tabs.pins.size,1);
  assert.throws(()=>parseSchematic('(\nGND\nUSB1-0\n)\n(\nVBUS\nUSB1-0\n)'),/不同网络/);
  const issues=compare(source.replace('gnd','GND').replace('SO8','SO16').replace('U1-1','U1-2'));
  assert.deepEqual(issues.counts,{footprint:1,pinMissing:1,netMismatch:1,extraPin:1});
  assert.equal(issues.findings[2].anchors[0].id,'U2.2');
  assert.equal(compare('(\nABC\nQ1-1\n)').status,'unknown');
  assert.equal(compare(source.replace('U2-1','U2-2').replace('gnd\nU2-2','gnd\nU2-1')).counts.merged,1);
  assert.equal(compare('(\nPWR\nU1-1\nU2-2\n)').counts.split,1);
});
test('component-pin JSON, NC, duplicate pins, nested/path-shaped data and truncation fail closed',()=>{
  const result=compare(JSON.stringify({components:[{designator:'U1',pins:[{number:1,net:null}]}]}));
  assert.equal(result.counts.unexpectedConnection,1);
  for (const s of [source.slice(0,-1),source+'\n(\nVCC\nU2-1\n)','<?xml>', '[]', '{}', '[]\n(\n\nU1-1\n)',
    '{"components":[{"designator":"U1","pins":[{"number":1}]}]}','x'.repeat(1048577)]) assert.throws(()=>parseSchematic(s));
});
const load={net:'PWR',copperC:20,from:'U1.1',to:'U2.1'};
test('DC path uses series resistance, correct units, temperature, layer and copper weight',()=>{
  const report=reviewPower(board,load);
  const resistance=(50+50/.5)/58/.035;
  assert.ok(Math.abs(report.path.resistanceMilliOhm-resistance)<1e-6);
  assert.equal(report.path.lossMw,report.path.dropMv);
  assert.equal(report.path.status,'within');
  assert.equal(report.items[0].id,'b');
  const heavy=reviewPower(board,{...load,currentA:2});
  assert.equal(heavy.path.status,'review');
  assert.ok(heavy.editable && heavy.limitMm>.5);
  assert.ok(Math.abs(heavy.path.lossMw-resistance*4)<1e-6);
  assert.ok(reviewPower(board,{...load,copperC:80}).path.dropMv>report.path.dropMv);
  assert.ok(Math.abs(reviewPower(board,{...load,copper:'2oz'}).path.dropMv*2-resistance)<2e-6);
  const inner=structuredClone(board);
  inner.tracks[0].layerId=15;
  assert.ok(reviewPower(inner,load).items[1].safeCurrentA<report.items[1].safeCurrentA);
});
test('DC analysis never sums disconnected, branched, via, zone or missing conductors',()=>{
  for (const change of [
    b=>b.tracks[0].points[1][0]++, b=>b.tracks[0].layerId=2, b=>b.tracks.push({...b.tracks[0]}),
    b=>b.tracks[0].widthMm=null,b=>b.tracks[0].type='ARC',b=>b.vias.push({netName:'PWR'}),
    b=>b.regions.push({netName:'PWR'}), b=>b.tracks=[],
  ]) {
    const input=structuredClone(board);change(input);
    const r=reviewPower(input,load);
    assert.equal(r.path.status,'unknown');
    assert.equal(r.path.dropMv,undefined);
  }
  for (const extra of [{currentA:0},{currentA:NaN},{net:'GND'},{copper:'3oz'},{from:''},{to:load.from},{voltageV:Infinity},{force:true}])
    assert.throws(()=>reviewPower(board,{...load,...extra}));
});
