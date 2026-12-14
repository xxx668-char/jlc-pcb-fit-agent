import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import JSZip from 'jszip';
import {decodeNative} from '../src/native-3d.js';
import {packageSolid,packageProfile} from '../public/package-solids.js';

test('native OBJ retains per-face diffuse colors and ignores texture paths and unrecognized materials',async()=>{
  const obj='mtllib /outside\nv 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nusemtl pad\nf 1 2 3\nusemtl mask\nf 2 3 4';
  const mtl='newmtl pad\nKd 1 .5 0\nmap_Kd file:///outside.png\nnewmtl mask\nKd 0 .25 0';
  const zip=await new JSZip().file('assembly.obj',obj).file('model.mtl',mtl).generateAsync({type:'nodebuffer'});
  const got=await decodeNative(zip);
  assert.equal(got.materials,2);
  assert.equal(got.mesh.length,72);
  assert.deepEqual([...got.colors.slice(0,3)],[255,128,0]);
  assert.deepEqual([...got.colors.slice(9,12)],[0,64,0]);
  assert.equal(got.colors.length,got.mesh.length/4);
  assert.equal((await decodeNative(Buffer.from(obj))).colors,null);
});
test('parametric package library has finite bounds, true lead count and a fallback for unknown packages',()=>{
  const m=new T.MeshBasicMaterial();
  const mats=new Proxy({},{get:()=>m});
  assert.equal(packageSolid(packageProfile({footprint:'not-0603'}),mats),null);
  for(const [profile,dim] of [['qfp48',[9,9,1.403]],['sot23',[2.9,2.4,1.003]],['crystal',[3.2,2.5,.802]],
    ['resistor',[1.6,.8,.45]],['ceramic',[2,1.3,1.3]]]) {
    const g=packageSolid(profile,mats);
    const box=new T.Box3().setFromObject(g);
    assert.ok(Math.abs(box.min.z)<.001);
    assert.ok(box.getSize(new T.Vector3()).distanceTo(new T.Vector3(...dim))<.001,profile);
    if (profile==='qfp48') assert.equal(g.children.length,50);
  }
});
