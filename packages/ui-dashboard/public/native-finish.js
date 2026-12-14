// MTL diffuse colors are display values. Convert the preview to linear RGB
// without touching the original exported mesh. Only tint a unique pair of
// broad, horizontal faces of the same material near the board stack.
const linear=Uint8Array.from({length:256},(_,n)=>Math.round(255*(n<11?n/3294.6:((n/255+.055)/1.055)**2.4)));
const rgb=hex=>[hex>>>16,(hex>>>8)&255,hex&255];
export function previewColors({vertices:v,colors},area,mask) {
  const out=colors.map(x=>linear[x]);
  const fallback={out,applied:false};
  if (!mask || !(area>0)) return fallback;
  const planes=new Map();
  const horizontal=i=>v[i+2]===v[i+5] && v[i+2]===v[i+8];
  const color=i=>colors[i]*65536+colors[i+1]*256+colors[i+2];
  for(let i=0;i<v.length;i+=9) {
    if(!horizontal(i) || v[i+2]>.2 || v[i+2]<-12) continue;
    const k=color(i)+':'+v[i+2];
    if(planes.size>8192) return fallback;
    const plane=planes.get(k) ?? {area:0,z:v[i+2],material:color(i)};
    plane.area+=Math.abs((v[i+3]-v[i])*(v[i+7]-v[i+1])-(v[i+4]-v[i+1])*(v[i+6]-v[i]))/2;
    planes.set(k,plane);
  }
  const faces=[...planes.values()].filter(p=>p.area>=area*.6).sort((a,b)=>b.z-a.z);
  if(faces.length<2 || faces[0].z<-.25 || faces.some(p=>p.material!==faces[0].material)) return fallback;
  const top=faces[0].z,bottom=faces.at(-1).z;
  if(top-bottom<.2) return fallback;
  const surface=rgb(mask.mask).map(x=>linear[x]);
  for(let i=0;i<v.length;i+=9) {
    if(!horizontal(i) || color(i)!==faces[0].material || (v[i+2]!==top && v[i+2]!==bottom)) continue;
    for(let j=0;j<9;j+=3) out.set(surface,i+j);
  }
  return {out,applied:true};
}
