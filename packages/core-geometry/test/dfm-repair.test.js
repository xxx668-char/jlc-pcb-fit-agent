import test from 'node:test';
import assert from 'node:assert/strict';
import { planDfmFixes, applyDfmFixes, buildLineHunks, checkJlcDfm } from '../src/index.js';
import { readPatchDocument } from '../src/epcb2.js';
import { mil } from '../src/pcb-obstacles.js';

const row = (type,id,data,ticket=1) => JSON.stringify({type,id,ticket})+'||'+JSON.stringify(data)+'|\r\n';
const board = row('DOCHEAD','header',{docType:'PCB',uuid:'b'}) +
  row('POLY','edge',{layerId:11,path:['R',0,0,2000,1500],width:0});
const slot = (id,num,x,y,rotate=false) => row('PAD',id,{num,plated:false,layerId:12,netName:'',centerX:x,centerY:y,
  hole:{holeType:'SLOT',width:rotate ? 35 : 95,height:rotate ? 95 : 35},
  defaultPad:{padType:rotate ? 'RECT' : 'OVAL',width:rotate ? 40 : 100,height:rotate ? 100 : 40}});
const owner = (id,y,net='') => row('COMPONENT',id,{layerId:1,x:800,y,angle:90,footprintUuid:'fp'}) +
  ['MP1','MP2'].map(num => row('PAD_NET',JSON.stringify(['PAD_NET',id,num,num]),{padNet:net})).join('');
const footprint = row('DOCHEAD','f',{docType:'FOOTPRINT',uuid:'fp'}) +
  slot('MP1','MP1',-150,0)+slot('MP2','MP2',150,0,true);
const line = (id,netName,y,width=8,layerId=1) => row('LINE',id,{netName,layerId,width,startX:200,startY:y,endX:700,endY:y});
const widen = {netName:'VCC',targetTrackWidthMm:0.4,includeDfm:false};

test('NPTH slots preserve both minor axes, annular deltas, history and record framing', () => {
  const text = board+slot('mount','M',300,300,true)+owner('SW',700)+footprint;
  const {items} = planDfmFixes(text);
  assert.equal(items.length,1);
  assert.equal(items[0].kind,'widen-npth-slots');
  assert.equal(items[0].targetCount,3);
  assert.equal(items[0].checked,true);
  const patch = applyDfmFixes(text,items);
  assert.equal(patch.applied,true,patch.reason);
  const original = readPatchDocument(text), doc = readPatchDocument(patch.patchedText);
  assert.equal(doc.lines.length,original.lines.length);
  assert.deepEqual(doc.lines.filter((_,i)=>i%2),original.lines.filter((_,i)=>i%2));
  assert.deepEqual(patch.recordIds,['mount','MP1','MP2']);
  for (const {data:d} of [...doc.board.entries,...doc.footprints.get('fp')].filter(r=>r.type==='PAD')) {
    const axis = d.num === 'MP1' ? 'height' : 'width';
    assert.ok(Math.abs(d.hole[axis]*mil-1.05)<0.00001);
    assert.equal(d.defaultPad[axis]-d.hole[axis],5);
    assert.equal(Math.max(d.hole.width,d.hole.height),95);
  }
  const hunks = buildLineHunks(text,patch.patchedText);
  assert.deepEqual(hunks.map(h=>h.lineNo),patch.changedLines);
  assert.equal(hunks[1].recordType,'PAD');
  assert.match(hunks[1].after,/hole.height/);
  assert.doesNotMatch(hunks[1].after,/center|netName/);
  assert.equal(checkJlcDfm(patch.patchedText).checks.find(c=>c.id==='NPTH_SLOT').status,'pass');
});

test('all shared footprint owners must confirm empty bindings and clear slot positions', () => {
  const shared = board+owner('A',400);
  assert.equal(planDfmFixes(shared+owner('B',1100,'5V')+footprint).items.length,0);
  assert.equal(planDfmFixes(shared+row('COMPONENT','B',{x:800,y:1100,footprintUuid:'fp'})+footprint).items.length,0);
  assert.equal(planDfmFixes(shared+owner('B',1100)+footprint).items[0].targetCount,4);
  const tight = board+slot('s','MP',55,200);
  const {items} = planDfmFixes(tight);
  assert.equal(items[0].safe,false);
  assert.equal(items[0].reason,'扩孔后与周围铜箔或板边净距不足');
  assert.equal(applyDfmFixes(tight,items).applied,false);
});

test('targeted LINE and inner POLY widening skips tight segments, silkscreen and older tickets', () => {
  const text=board+line('clear','VCC',150)+line('clear','VCC',200).replace('"ticket":1','"ticket":2')+
    line('tight','VCC',400)+line('other','GND',418)+line('silk','VCC',500,4,3)+
    row('POLY','inner',{layerId:15,width:8,netName:'VCC',path:[200,600,'L',300,620,700,620]});
  const {items:[item]}=planDfmFixes(text,widen);
  assert.deepEqual(item.lineIds,['clear','inner']);
  assert.equal(item.skippedCount,1);
  assert.equal(item.updatedCount,2);
  const patch=applyDfmFixes(text,[item]);
  assert.deepEqual(patch.changedLines,[4,8]);
  assert.equal(buildLineHunks(text,patch.patchedText,1).length,1);
  assert.deepEqual(JSON.parse(buildLineHunks(text,patch.patchedText)[0].before),{width:8});
  assert.equal(planDfmFixes(patch.patchedText,widen).items[0].safe,false);
  const [blocked]=planDfmFixes(text,{...widen,netName:undefined,primitiveIds:['tight']}).items;
  assert.equal(blocked.checked,false);
  assert.match(blocked.reason,/共 1 段受限/);
  assert.equal(applyDfmFixes(text,[{...blocked,safe:true,checked:true}]).safe,false);
  assert.equal(applyDfmFixes(text,[{...item,checked:false}]).safe,false);
  assert.equal(applyDfmFixes(text,[{...item,specs:[]}]).safe,false);
});

test('narrow tracks and small vias are resized together while reserving other proposed copper', () => {
  const text=board+line('a','VCC',300,4)+line('b','GND',313,4)+
    row('VIA','via',{layerId:12,netName:'VCC',centerX:800,centerY:500,holeDiameter:8,viaDiameter:16});
  const plan=planDfmFixes(text);
  assert.equal(plan.items.filter(i=>i.safe).length,2);
  assert.equal(plan.items.find(i=>i.kind==='resize-vias').safe,true);
  const patch=applyDfmFixes(text,plan.items);
  const updated=readPatchDocument(patch.patchedText).board.entries;
  const via=updated.find(r=>r.type==='VIA').data;
  assert.ok(via.holeDiameter*mil>=.30 && via.viaDiameter*mil>=.60);
  assert.ok(updated.find(r=>r.id==='a').data.width*mil>=.155);
  assert.equal(updated.find(r=>r.id==='b').data.width,4);
  const unsafe=text+row('UNKNOWN','foreign',{layerId:1});
  assert.match(applyDfmFixes(unsafe,plan.items).reason,/无法确认/);
  assert.equal(planDfmFixes(text,{includeDfm:false}).items.length,0);
});

test('pours require repour and never hide a different-net track obstacle', () => {
  const text=board+line('a','VCC',300)+row('POUR','ground',{layerId:1,netName:'GND',path:['R',100,100,1000,1000]});
  const plan=planDfmFixes(text,widen);
  assert.equal(plan.items[0].safe,true);
  assert.equal(applyDfmFixes(text,plan.items).requiresRepour,true);
  assert.equal(planDfmFixes(text+line('c','GND',318),widen).items[0].safe,false);
});

test('fixed width limits are surfaced and preserved, locked networks cannot be widened', () => {
  const rule = row('RULE','width',{ruleState:'DEFAULT',ruleContext:{track:{content:[{layerId:1,stroMax:10}]}}});
  const text = board+rule+line('trace','VCC',200,10);
  const {items}=planDfmFixes(text,widen);
  assert.match(items[0].warnings[0],/10 mil.*0.254 mm/);
  const patch=applyDfmFixes(text,items);
  assert.ok(patch.patchedText.includes(rule));
  const locked=text+row('NET',JSON.stringify(['NET','VCC']),{netLocked:true});
  assert.equal(planDfmFixes(locked,widen).items[0].safe,false);
  assert.equal(applyDfmFixes(locked,items).applied,false);
});

test('nested edits preserve whitespace and reject ambiguous duplicate hole dimensions', () => {
  const text=board+slot('s','test',200,300).replace('"width":95','"width" : 95.000000');
  const patch=applyDfmFixes(text,planDfmFixes(text).items);
  assert.ok(patch.patchedText.includes('"width" : 95.000000'));
  const ambiguous=text.replace('"height":35','"height":33,"height":35');
  assert.equal(applyDfmFixes(ambiguous,planDfmFixes(ambiguous).items).safe,false);
});
