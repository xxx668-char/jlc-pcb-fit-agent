import * as T from 'three';

// Original millimetre envelopes for common package families. These are not
// vendor models. The caller applies the board's orientation, side and size.
const profiles = new Map([
  ['LQFP-48_L7.0-W7.0-H1.4-LS9.0-P0.50','qfp48'],
  ['SOT-23-3P_L2.9-W1.3-H1.0-LS2.4-P0.95','sot23'],
  ['CRYSTAL-SMD_4P-L3.2-W2.5-BL','crystal'],
  ['R0603','resistor'],['C0805_L2.0-W1.3-H1.3','ceramic'],
]);
export function packageProfile(p) { return profiles.get(p.footprint || p.footprintName); }

export function packageSolid(profile,m) {
  const group=new T.Group();
  function add(geo,mat,x,y,z) {
    const mesh=new T.Mesh(geo,mat);
    mesh.position.set(x,y,z);
    group.add(mesh);
    return mesh;
  }
  function body(w,h,z,bottom,mat,r=.06,x=0,y=0) {
    const a=w/2-r,b=h/2-r;
    const shape=new T.Shape();
    shape.moveTo(-a,-b);shape.lineTo(a,-b);shape.lineTo(a,b);shape.lineTo(-a,b);shape.closePath();
    const g=new T.ExtrudeGeometry(shape,{depth:z-2*r,bevelSegments:2,bevelThickness:r,bevelSize:r,curveSegments:3});
    add(g,mat,x,y,bottom+r);
  }
  // Stamped bent lead swept across its width, one geometry shared per part.
  function leads(span,bodyEdge,height,width) {
    const b=bodyEdge-.02, c=b+(span-b)*.42, d=span-(span-b)*.32;
    const section=new T.Shape([ [b,height],[c,height],[d,.11],[span,.11],[span,0],
      [d-.06,0],[c-.07,height-.11],[b,height-.11] ].map(([x,z])=>new T.Vector2(x,z)));
    return new T.ExtrudeGeometry(section,{depth:width,bevelEnabled:false}).translate(0,0,-width/2).rotateX(Math.PI/2);
  }
  if (profile==='qfp48') {
    body(7,7,1.25,.15,m.icBody,.16);
    const g=leads(4.5,3.5,.72,.22);
    for(let j=0;j<4;j++) {
      const angle=j*Math.PI/2;
      for(let i=0;i<12;i++){
        const pitch=(i-5.5)*.5;
        add(g,m.silver,-pitch*Math.sin(angle),pitch*Math.cos(angle),0).rotation.z=angle;
      }
    }
    add(new T.CircleGeometry(.22,24),m.silver,-2.78,2.78,1.403);
  } else if (profile==='sot23') {
    body(2.9,1.3,.9,.1,m.icBody,.08);
    const g=leads(1.2,.65,.53,.38);
    for(const x of [-.95,0,.95]) add(g,m.silver,x,0,0).rotation.z=x?-Math.PI/2:Math.PI/2;
    add(new T.CircleGeometry(.10,16),m.silver,-1,-.35,1.003);
  } else if (profile==='crystal') {
    body(3.2,2.5,.30,.04,m.darkBody);
    body(3.15,2.43,.11,.34,m.silver,.035);
    body(2.95,2.20,.35,.45,m.silver,.13);
    for(const x of [-1.1,1.1]) for(const y of [-.75,.75]) body(.84,.65,.08,0,m.gold,.025,x,y);
    add(new T.CircleGeometry(.105,16),m.darkBody,-1,-.66,.802);
  } else if (profile==='resistor' || profile==='ceramic') {
    const resistor=profile==='resistor', w=resistor?1.6:2, h=resistor ? .8 : 1.3, z=resistor ? .45 : 1.3;
    body(w-.15,h-.06,z-.06,.03,resistor?m.whiteBody:m.mlcc,.05);
    if(resistor) body(1.08,.75,.065,z-.07,m.resBody,.018);
    for (const sign of [-1,1]) body(.29,h,z,0,m.silver,.05,sign*(w/2-.145));
  } else return null;
  return group;
}
