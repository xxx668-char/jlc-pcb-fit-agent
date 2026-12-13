import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { checkJlcDfm, calcTraceAmpacity, calcViaAmpacity, calcTransmissionLineLimit, calcSkinDepth } from '../src/index.js';
import { reviewBoard } from '../../fit-agent/src/ecosystem/production.js';

const m = mm => mm / 0.0254;
const row = (type,id,data) => JSON.stringify({type,id,ticket:1})+'||'+JSON.stringify(data)+'|\n';
const header = row('DOCHEAD','head',{docType:'PCB',uuid:'test'});
const outline = (x,y) => row('POLY','edge',{layerId:11,path:[0,0,'L',m(x),0,m(x),m(y),0,m(y),0,0]});
const layers = [1,2].map(layerId=>row('LAYER','l'+layerId,{layerId})).join('');
const board = header + layers + outline(20,20);
const trace = (id,y,width,layerId=1,netName=id) => row('POLY',id,{layerId,netName,width:m(width),path:[m(1),m(y),'L',m(18),m(y)]});
const pad = (id,x,hole,diameter,plated,netName='') => row('PAD',id,{
  centerX:m(x),centerY:m(8),layerId:hole?12:1,netName,plated,
  hole:hole?{holeType:'ROUND',width:m(hole),height:m(hole)}:null,
  defaultPad:{padType:'ELLIPSE',width:m(diameter),height:m(diameter)},
});
const get = (report,id) => report.checks.find(c=>c.id===id);
const status = (report,id) => get(report,id)?.status;

test('DFM standalone entry bundles for browsers without Node dependencies',async()=>{
  await build({entryPoints:[fileURLToPath(new URL('../src/jlc-dfm.js',import.meta.url))],
    platform:'browser',bundle:true,write:false});
});
test('FR4 limits require an actual closed outline and declared layers',()=>{
  assert.equal(status(checkJlcDfm(header),'OUTLINE'),'fail');
  const report = checkJlcDfm(header+layers+outline(671,601));
  for (const id of ['SIZE_X','SIZE_Y']) assert.equal(status(report,id),'fail');
  assert.equal(get(report,'LAYERS').count,2);
  assert.equal(status(checkJlcDfm(board+row('LAYER','inner',{layerId:15})),'LAYERS'),'fail');
  assert.throws(()=>checkJlcDfm(board,{profile:{copper:'3oz'}}));
  assert.throws(()=>checkJlcDfm(board,{profile:{smt:'ignore'}}));
});
test('raw track widths, silk and copper-edge limits distinguish process and recommendation',()=>{
  for (const [width,want] of [[0.07,'fail'],[0.1,'warn'],[0.15,'pass']]) {
    const r = checkJlcDfm(board+trace('a',2,width));
    assert.equal(status(r,'TRACK_WIDTH'),want);
    assert.equal(get(r,'TRACK_WIDTH').valueMm,width);
  }
  assert.equal(status(checkJlcDfm(board+trace('a',2,0.15),{profile:{copper:'2oz'}}),'TRACK_WIDTH'),'fail');
  for (const [y,want] of [[0.29,'fail'],[0.30,'warn'],[0.4,'pass'],[-1,'fail']]) {
    assert.equal(status(checkJlcDfm(board+trace('a',y,0.2)),'EDGE'),want);
  }
  const r = checkJlcDfm(board+trace('a',1,0.14,3)+pad('p',0.6,0,1,false));
  assert.equal(get(r,'EDGE').primitiveId,'p');
  assert.equal(status(r,'SILK'),'warn');
});
test('different-layer and same-net routes excluded, crossing and close pairs detected',()=>{
  const a = board+trace('a',2,0.2);
  for (const [layer,net,want] of [[2,'b','pass'],[1,'a','pass'],[1,'b','fail']]) {
    assert.equal(status(checkJlcDfm(a+trace('b',2.25,0.2,layer,net)),'TRACK_GAP'),want);
  }
  const crossing = row('LINE','cross',{layerId:1,startX:m(3),startY:0,endX:m(3),endY:m(4),netName:'b',width:5});
  assert.equal(get(checkJlcDfm(a+crossing),'TRACK_GAP').valueMm,0);
  assert.equal(status(checkJlcDfm(board+pad('p',2,0,1,false,'a')+pad('q',3.1,0,1,false,'a')),'PAD_GAP'),'warn');
});
test('via drill, outer diameter, PTH and NPTH checked independently',()=>{
  const raw = board+row('VIA','v',{centerX:100,centerY:100,holeDiameter:m(0.08),viaDiameter:m(0.14)})
    +pad('a',3,0.14,0.36,true)+pad('b',7,0.4,0.4,false,'wrong');
  const r = checkJlcDfm(raw);
  for (const id of ['VIA_DRILL','VIA_RING','VIA_OUTER','PAD_DRILL','PTH_RING','NPTH','NPTH_NET']) assert.equal(status(r,id),'fail',id);
  assert.equal(status(checkJlcDfm(board+pad('p',3,0.6,0.86,true)),'PTH_RING'),'pass');
  assert.equal(get(r,'VIA_DRILL').valueMm,0.08);
});
test('double placement, 0201, BGA pitch, LCSC and backward compatible review',()=>{
  const comp = (id,fp,layerId) => row('COMPONENT',id,{x:10,y:10,layerId,attrs:{Name:id,Footprint:fp}});
  const raw = board+comp('R1','R0201',1)+comp('C1','C0402',2)+comp('U1','BGA-36_P0.4',1)
    +row('ATTR','code',{parentId:'R1',key:'Supplier Part',value:'C12345'});
  const r = reviewBoard(raw);
  assert.equal(r.items[0].code,'C12345');
  assert.equal(r.warnings.length,2);
  assert.equal(get(r.dfm,'BOM').count,2);
  assert.equal(r.minimumTrackMm,null);
  assert.equal(r.minimumHoleMm,null);
  for (const id of ['SMT_SIZE','SMT_SIDES','PITCH']) assert.equal(status(r.dfm,id),'fail',id);
  const s = reviewBoard(raw,{profile:{smt:'standard'}}).dfm;
  assert.equal(s.failCount,0);
  assert.equal(status(s,'PITCH'),'warn');
  assert.equal(s.checks.length,s.passedCount+s.warnCount+s.failCount);
});
test('slot width, copper region stroke, incomplete copper and assembly dimensions',()=>{
  const slot = pad('slot',4,0.4,1.4,true).replace('"height":'+m(0.4),'"height":'+m(1));
  const copper = row('FILL','pour',{layerId:1,width:m(0.2),path:[m(0.25),5,'L',100,5,100,100,m(0.25),100,m(0.25),5]});
  const result = checkJlcDfm(board+slot+copper+row('TEARDROP','unknown',{layerId:1}));
  assert.equal(status(result,'PAD_SLOT'),'fail');
  assert.equal(get(result,'EDGE').primitiveId,'pour');
  assert.equal(status(result,'EDGE'),'fail');
  assert.ok(get(result,'INCOMPLETE').examples.includes('unknown'));
  const raw = header+layers+outline(495,465)+row('COMPONENT','smd',{x:10,y:20,layerId:1,attrs:{Designator:'C1',Footprint:'C0402'}});
  assert.equal(status(checkJlcDfm(raw),'SMT_BOARD'),'pass');
  assert.equal(status(checkJlcDfm(raw,{profile:{smt:'standard'}}),'SMT_BOARD'),'fail');
});

test('IPC-2221 curve, thickness, inverse and 1.5x design current',()=>{
  const a = calcTraceAmpacity({currentA:1});
  assert.ok(Math.abs(a.minimumWidthMm-0.30039)<0.00001);
  assert.ok(Math.abs(calcTraceAmpacity({widthMm:a.safeWidthMm}).ampacityA-1.5)<1e-8);
  assert.equal(calcTraceAmpacity({currentA:1,copper:'2oz'}).minimumWidthMm,a.minimumWidthMm/2);
  assert.equal(calcTraceAmpacity({widthMm:1,layer:'internal'}).ampacityA,calcTraceAmpacity({widthMm:1}).ampacityA/2);
  assert.ok(Math.abs(calcViaAmpacity({holeMm:0.3}).areaMm2-Math.PI*0.32*0.02)<1e-10);
});
test('propagation, skin depth and invalid input rejection',()=>{
  const micro = calcTransmissionLineLimit({riseTimeNs:1});
  assert.equal(micro.kneeBandwidthMHz,500);
  assert.ok(micro.criticalLengthMm>calcTransmissionLineLimit({riseTimeNs:1,type:'stripline'}).criticalLengthMm);
  assert.ok(Math.abs(calcSkinDepth({frequencyHz:1e6}).skinDepthUm-66)<0.2);
  assert.throws(()=>calcTraceAmpacity({currentA:0}));
  assert.throws(()=>calcViaAmpacity({holeMm:NaN}));
  assert.throws(()=>calcTransmissionLineLimit({riseTimeNs:-1}));
  assert.throws(()=>calcSkinDepth({frequencyHz:Infinity}));
});

test('slot axes rotate relative to the copper pad, independent of component angle',()=>{
  const report=relativeAngle=>checkJlcDfm(board+row('PAD','slot90',{
    centerX:m(5),centerY:m(8),layerId:12,netName:'GND',plated:true,padAngle:270,relativeAngle,
    hole:{holeType:'SLOT',width:m(1.2),height:m(0.6)},
    defaultPad:{padType:'OVAL',width:m(1.1),height:m(1.8)},
  }));
  assert.equal(get(report(90),'PTH_RING').valueMm,0.25);
  assert.equal(status(report(-90),'PTH_PROCESS'),'pass');
  assert.equal(status(report(0),'PTH_RING'),'fail');
});
