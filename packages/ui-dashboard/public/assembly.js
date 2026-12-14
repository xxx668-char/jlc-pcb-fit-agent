import { previewColors } from './native-finish.js';
import { packageSolid,packageProfile } from './package-solids.js';
import { meshContact, mountDelta, alignTwoMounts, importStep } from './mesh-fit.js';
import * as T from 'three';
import { OrbitControls } from '/vendor/OrbitControls.js';
import { bounds, trackLegs } from './studio-geometry.js';
import { surfaceContacts } from './assembly-fit.js';

const polygon = (points) => new T.Shape(points.map(([x, y]) => new T.Vector2(x, y)));
const axis = new T.Vector3(0, 0, 1);

const SOLDER_MASK_PALETTES = {
  green: { mask: 0x0e5c40, trace: 0x1e8b5c, edge: 0x8f8660, silk: '#f4f7f5' },
  black: { mask: 0x1a1e24, trace: 0x2c3440, edge: 0x6b6752, silk: '#e8edf3' },
  blue: { mask: 0x134385, trace: 0x2768c2, edge: 0x8f8660, silk: '#f4f7fb' },
  red: { mask: 0x8e1f24, trace: 0xc2383e, edge: 0x8f8660, silk: '#fff6f6' },
  white: { mask: 0xe6ecf2, trace: 0xcbd5e1, edge: 0x999272, silk: '#1e293b' },
  purple: { mask: 0x4a2878, trace: 0x7346ab, edge: 0x8f8660, silk: '#f7f3ff' },
  yellow: { mask: 0xb58b16, trace: 0xd9ad2b, edge: 0x8f8660, silk: '#1e293b' },
};

function free(root) {
  const resources = new Set();
  root.traverse((o) => {
    if (o.geometry) resources.add(o.geometry);
    const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
    for (const m of mats) {
      resources.add(m);
      for (const mapKey of ['map', 'bumpMap', 'roughnessMap']) {
        if (m[mapKey]) resources.add(m[mapKey]);
      }
    }
  });
  for (const r of resources) r.dispose();
  root.clear();
}

function tintPart(root, emissiveHex, fallbackColor) {
  root.traverse((o) => {
    if (!o.isMesh || !o.material) return;
    const tint = (m) => {
      const cloned = m.clone();
      if (cloned.emissive && !cloned.isMeshBasicMaterial) {
        cloned.emissive.setHex(emissiveHex);
        cloned.emissiveIntensity = 0.55;
      } else if (fallbackColor) {
        cloned.color?.set(fallbackColor);
      }
      return cloned;
    };
    o.material = Array.isArray(o.material) ? o.material.map(tint) : tint(o.material);
  });
}

function label(text, span, ink = '#fff6dc') {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 80;
  const c = canvas.getContext('2d');
  c.font = 'bold 52px monospace';
  c.textAlign = 'center';
  c.fillStyle = ink;
  c.fillText(text, 128, 60, 250);
  const mat = new T.MeshBasicMaterial({
    map: new T.CanvasTexture(canvas),
    transparent: true,
    side: T.DoubleSide,
  });
  return new T.Mesh(new T.PlaneGeometry(span, span * 0.31), mat);
}

function buildComponentMesh(designator, w, h, height, mats, kind, pins) {
  const d = String(designator || '').toUpperCase();
  const grp = new T.Group();
  const addPart = (geo, mat, px = 0, py = 0, pz = 0) => {
    const m = new T.Mesh(geo, mat);
    m.position.set(px, py, pz);
    grp.add(m);
    return m;
  };
  const horiz = w >= h;
  const term = Math.max(0.18, Math.min(w, h) * 0.22);

  if (['LQFP', 'TQFP', 'QFN'].includes(kind)) {
    const qfn = kind === 'QFN',
      body = qfn ? 0.97 : 0.78;
    const n = Math.min(64, Math.max(2, Math.floor((pins || 32) / 4)));
    addPart(new T.BoxGeometry(w * body, h * body, height * 0.9), mats.icBody, 0, 0, height * 0.55);
    for (const sign of [-1, 1])
      for (let i = 0; i < n; i++) {
        const t = ((i + 0.5) / n - 0.5) * body * 0.9;
        addPart(
          new T.BoxGeometry(w * 0.14, (h * 0.34) / n, height * 0.13),
          mats.silver,
          sign * w * 0.43,
          h * t,
          height * 0.065,
        );
        addPart(
          new T.BoxGeometry((w * 0.34) / n, h * 0.14, height * 0.13),
          mats.silver,
          w * t,
          sign * h * 0.43,
          height * 0.065,
        );
      }
    addPart(
      new T.CircleGeometry(Math.min(w, h) * 0.035, 16),
      mats.silver,
      -w * 0.29,
      h * 0.29,
      height + 0.001,
    );
  } else if (kind === 'TYPE-C') {
    for (const sign of [-1, 1]) {
      addPart(new T.BoxGeometry(w, h, height * 0.09), mats.silver, 0, 0, height * (0.5 + sign * 0.455));
      addPart(new T.BoxGeometry(w * 0.045, h, height * 0.82), mats.silver, sign * w * 0.4775, 0, height / 2);
    }
    addPart(new T.BoxGeometry(w * 0.91, h * 0.48, height * 0.82), mats.darkBody, 0, h * 0.26, height / 2);
    addPart(new T.BoxGeometry(w * 0.73, h * 0.78, height * 0.19), mats.darkBody, 0, 0, height / 2);
    for (let i = 0; i < 12; i++)
      addPart(
        new T.BoxGeometry(w * 0.022, h * 0.32, height * 0.012),
        mats.gold,
        w * (i - 5.5) * 0.053,
        -h * 0.21,
        height * 0.6,
      );
  } else if (kind === 'CRYSTAL') {
    addPart(new T.BoxGeometry(w, h, height * 0.34), mats.darkBody, 0, 0, height * 0.17);
    addPart(new T.BoxGeometry(w * 0.98, h * 0.98, height * 0.1), mats.silver, 0, 0, height * 0.39);
    addPart(new T.BoxGeometry(w * 0.93, h * 0.91, height * 0.56), mats.silver, 0, 0, height * 0.72);
  } else if (kind === 'CAP-ELEC') {
    const r = Math.min(w, h) * 0.48;
    addPart(new T.BoxGeometry(w, h, height * 0.1), mats.darkBody, 0, 0, height * 0.05);
    addPart(
      new T.CylinderGeometry(r, r, height * 0.9, 40).rotateX(Math.PI / 2),
      mats.silver,
      0,
      0,
      height * 0.55,
    );
    addPart(new T.BoxGeometry(r * 0.34, r * 1.25, 0.015), mats.darkBody, -r * 0.54, 0, height);
  } else if (/^SW/.test(d)) {
    const baseH = Math.max(0.25, height * 0.62);
    const capH = Math.max(0.12, height * 0.14);
    const btnH = Math.max(0.15, height - baseH);
    addPart(new T.BoxGeometry(w, h, baseH), mats.darkBody, 0, 0, baseH / 2);
    addPart(new T.BoxGeometry(w * 0.94, h * 0.94, capH), mats.silver, 0, 0, baseH + capH / 2);
    const btnR = Math.min(w, h) * 0.28;
    const cyl = new T.CylinderGeometry(btnR, btnR, btnH, 20);
    cyl.rotateX(Math.PI / 2);
    addPart(cyl, mats.switchCap, 0, 0, baseH + btnH / 2);
  } else if (/^BT/.test(d)) {
    const baseH = Math.max(0.3, height * 0.45);
    const frameH = Math.max(0.4, height * 0.55);
    addPart(new T.BoxGeometry(w * 0.92, h * 0.92, baseH), mats.darkBody, 0, 0, baseH / 2);
    addPart(new T.BoxGeometry(w * 0.78, h * 0.86, frameH), mats.silver, 0, 0, baseH + frameH / 2);
  } else if (/^(D|LED)/.test(d)) {
    const bodyH = Math.max(0.2, height * 0.55);
    const lensH = Math.max(0.15, height - bodyH);
    addPart(new T.BoxGeometry(w * 0.86, h * 0.86, bodyH), mats.whiteBody, 0, 0, bodyH / 2);
    const lens = new T.CylinderGeometry(Math.min(w, h) * 0.26, Math.min(w, h) * 0.3, lensH, 16);
    lens.rotateX(Math.PI / 2);
    addPart(lens, mats.ledLens, 0, 0, bodyH + lensH / 2);
    if (horiz) {
      addPart(new T.BoxGeometry(term, h * 0.88, bodyH * 0.9), mats.silver, -w / 2 + term / 2, 0, bodyH / 2);
      addPart(new T.BoxGeometry(term, h * 0.88, bodyH * 0.9), mats.silver, w / 2 - term / 2, 0, bodyH / 2);
    } else {
      addPart(new T.BoxGeometry(w * 0.88, term, bodyH * 0.9), mats.silver, 0, -h / 2 + term / 2, bodyH / 2);
      addPart(new T.BoxGeometry(w * 0.88, term, bodyH * 0.9), mats.silver, 0, h / 2 - term / 2, bodyH / 2);
    }
  } else if (/^C/.test(d)) {
    const capH = Math.max(0.25, height * 0.68);
    if (horiz) {
      addPart(new T.BoxGeometry(Math.max(0.2, w - term * 2), h * 0.9, capH), mats.mlcc, 0, 0, capH / 2);
      addPart(new T.BoxGeometry(term, h * 0.94, capH * 1.03), mats.silver, -w / 2 + term / 2, 0, capH / 2);
      addPart(new T.BoxGeometry(term, h * 0.94, capH * 1.03), mats.silver, w / 2 - term / 2, 0, capH / 2);
    } else {
      addPart(new T.BoxGeometry(w * 0.9, Math.max(0.2, h - term * 2), capH), mats.mlcc, 0, 0, capH / 2);
      addPart(new T.BoxGeometry(w * 0.94, term, capH * 1.03), mats.silver, 0, -h / 2 + term / 2, capH / 2);
      addPart(new T.BoxGeometry(w * 0.94, term, capH * 1.03), mats.silver, 0, h / 2 - term / 2, capH / 2);
    }
  } else if (/^R/.test(d)) {
    const resH = Math.max(0.2, height * 0.56);
    if (horiz) {
      addPart(new T.BoxGeometry(Math.max(0.2, w - term * 2), h * 0.9, resH), mats.resBody, 0, 0, resH / 2);
      addPart(new T.BoxGeometry(term, h * 0.94, resH * 1.03), mats.silver, -w / 2 + term / 2, 0, resH / 2);
      addPart(new T.BoxGeometry(term, h * 0.94, resH * 1.03), mats.silver, w / 2 - term / 2, 0, resH / 2);
    } else {
      addPart(new T.BoxGeometry(w * 0.9, Math.max(0.2, h - term * 2), resH), mats.resBody, 0, 0, resH / 2);
      addPart(new T.BoxGeometry(w * 0.94, term, resH * 1.03), mats.silver, 0, -h / 2 + term / 2, resH / 2);
      addPart(new T.BoxGeometry(w * 0.94, term, resH * 1.03), mats.silver, 0, h / 2 - term / 2, resH / 2);
    }
  } else if (/^(U|IC)/.test(d)) {
    const icH = Math.max(0.35, height * 0.78);
    addPart(new T.BoxGeometry(w * 0.88, h * 0.88, icH), mats.icBody, 0, 0, icH / 2);
    const pinDotR = Math.min(w, h) * 0.08;
    const dotGeo = new T.CylinderGeometry(pinDotR, pinDotR, 0.04, 12);
    dotGeo.rotateX(Math.PI / 2);
    addPart(dotGeo, mats.silver, -w * 0.28, h * 0.28, icH + 0.015);
    addPart(new T.BoxGeometry(w * 0.96, h * 0.74, icH * 0.28), mats.silver, 0, 0, icH * 0.14);
  } else if (/^(J|CN|H|USB)/.test(d)) {
    addPart(new T.BoxGeometry(w, h, height), mats.darkBody, 0, 0, height / 2);
    addPart(new T.BoxGeometry(w * 0.92, h * 0.86, height * 0.25), mats.silver, 0, 0, height * 0.88);
  } else {
    addPart(new T.BoxGeometry(w, h, height), mats.icBody, 0, 0, height / 2);
  }
  return grp;
}

function buildBoard(group, scene, points, z, thickness, height, commands, edge, maskKey = 'green', library) {
  const pal = SOLDER_MASK_PALETTES[maskKey] ?? SOLDER_MASK_PALETTES.green;
  const shape = polygon(points);
  const legs = commands.filter((c) => c.type === 'track').flatMap(trackLegs);
  const pads = [
    ...(scene?.pads ?? []),
    ...(scene?.vias ?? []),
    ...legs.filter((l) => l.via).map((l) => ({ xy: l.via, holeMm: 0.3, outerMm: 0.7, plated: true })),
  ];

  const gold = new T.MeshStandardMaterial({
    color: 0xe3b856,
    metalness: 0.76,
    roughness: 0.24,
    side: T.DoubleSide,
  });
  const maskMat = new T.MeshPhysicalMaterial({
    color: pal.mask,
    roughness: 0.36,
    metalness: 0.06,
    clearcoat: 0.62,
    clearcoatRoughness: 0.24,
    side: T.DoubleSide,
  });
  const fr4EdgeMat = new T.MeshStandardMaterial({
    color: pal.edge,
    roughness: 0.78,
    metalness: 0.04,
  });
  const barrelMat = new T.MeshStandardMaterial({
    color: 0xd9a84e,
    metalness: 0.78,
    roughness: 0.28,
    side: T.DoubleSide,
  });
  const npthMat = new T.MeshStandardMaterial({
    color: 0x3b444f,
    roughness: 0.72,
    metalness: 0.05,
    side: T.DoubleSide,
  });

  const compMats = {
    gold,
    darkBody: new T.MeshStandardMaterial({ color: 0x202731, roughness: 0.52, metalness: 0.08 }),
    icBody: new T.MeshStandardMaterial({ color: 0x1b212a, roughness: 0.44, metalness: 0.1 }),
    resBody: new T.MeshStandardMaterial({ color: 0x242b35, roughness: 0.42, metalness: 0.06 }),
    mlcc: new T.MeshStandardMaterial({ color: 0xb6844f, roughness: 0.36, metalness: 0.05 }),
    whiteBody: new T.MeshStandardMaterial({ color: 0xe9eef4, roughness: 0.38, metalness: 0.04 }),
    ledLens: new T.MeshPhysicalMaterial({
      color: 0xffc64d,
      roughness: 0.18,
      metalness: 0.02,
      transparent: true,
      opacity: 0.85,
      emissive: 0x4a2f00,
    }),
    switchCap: new T.MeshStandardMaterial({ color: 0x2f3744, roughness: 0.38, metalness: 0.08 }),
    silver: new T.MeshStandardMaterial({ color: 0xd6dde6, metalness: 0.85, roughness: 0.22 }),
  };

  const mesh = (geo, mat, x, y, h) => {
    const obj = new T.Mesh(geo, mat);
    obj.position.set(x, y, h);
    group.add(obj);
    return obj;
  };

  // Subtract drills from board outline + place ENIG gold surface rings + inner plated barrels
  for (const p of pads) {
    const [x, y] = p.xy,
      r = (p.holeMm || 0) / 2,
      w = p.widthMm ?? p.outerMm,
      h = p.heightMm ?? w;
    if (r > 0) {
      const path = new T.Path();
      path.absarc(x, y, r, 0, 2 * Math.PI, true);
      shape.holes.push(path);
      const cyl = new T.CylinderGeometry(r, r, thickness + 0.014, 20, 1, true);
      cyl.rotateX(Math.PI / 2);
      mesh(cyl, p.plated === false ? npthMat : barrelMat, x, y, z);
    }
    if (!w || !h || (p.plated === false && r)) continue;
    for (const top of r ? [true, false] : [p.layerId !== 2]) {
      const geo = r
        ? new T.RingGeometry(r, Math.max(r + 0.001, w / 2), 28)
        : p.shape?.includes('RECT')
          ? new T.PlaneGeometry(w, h)
          : new T.CircleGeometry(w / 2, 28);
      mesh(geo, gold, x, y, z + (top ? thickness / 2 + 0.015 : -thickness / 2 - 0.015)).rotation.z =
        ((p.angleDeg || 0) * Math.PI) / 180;
    }
  }

  // Board body with separate FR4 side wall material
  const solid = new T.ExtrudeGeometry(shape, { depth: thickness, bevelEnabled: false, curveSegments: 16 });
  mesh(solid, [maskMat, fr4EdgeMat], 0, 0, z - thickness / 2).userData.pcb = true;

  // Copper Regions under solder mask (subtle surface relief)
  for (const reg of scene?.regions ?? []) {
    if (![1, 2].includes(reg.layerId) || !reg.rings?.[0]?.length) continue;
    const regShape = polygon(reg.rings[0]);
    for (let i = 1; i < reg.rings.length; i++) {
      if (reg.rings[i].length >= 3) regShape.holes.push(polygon(reg.rings[i]));
    }
    const dz = z + (reg.layerId === 1 ? 1 : -1) * (thickness / 2 + 0.004);
    mesh(
      new T.ShapeGeometry(regShape),
      new T.MeshStandardMaterial({ color: pal.trace, roughness: 0.34, metalness: 0.16, side: T.DoubleSide }),
      0,
      0,
      dz,
    );
  }

  // Top/Bottom copper traces + Silkscreen
  const paths = [...(scene?.tracks ?? []), ...(scene?.silkscreen ?? []), ...legs];
  const batches = new Map();
  for (const p of paths) {
    if (![1, 2, 3, 4].includes(p.layerId)) continue;
    const top = [1, 3].includes(p.layerId),
      dz = z + (top ? 1 : -1) * (thickness / 2 + (p.layerId <= 2 ? 0.007 : 0.02));
    const colKey = p.layerId <= 2 ? pal.trace : pal.silk;
    if (!batches.has(colKey)) batches.set(colKey, { isCopper: p.layerId <= 2, vertices: [] });
    const vertices = batches.get(colKey).vertices;
    for (let i = 1; i < p.points.length; i++) {
      const [x, y] = p.points[i - 1],
        [a, b] = p.points[i],
        length = Math.hypot(a - x, b - y);
      if (!length) continue;
      const r = (p.widthMm || 0.12) / 2,
        dx = ((y - b) * r) / length,
        dy = ((a - x) * r) / length;
      vertices.push(
        x - dx,
        y - dy,
        dz,
        x + dx,
        y + dy,
        dz,
        a + dx,
        b + dy,
        dz,
        x - dx,
        y - dy,
        dz,
        a + dx,
        b + dy,
        dz,
        a - dx,
        b - dy,
        dz,
      );
    }
  }
  for (const [color, { isCopper, vertices }] of batches) {
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
    geo.computeVertexNormals();
    const mat = isCopper
      ? new T.MeshStandardMaterial({ color, roughness: 0.28, metalness: 0.18, side: T.DoubleSide })
      : new T.MeshBasicMaterial({ color, side: T.DoubleSide });
    mesh(geo, mat, 0, 0, 0);
  }

  // Realistic procedural 3D components per designator/footprint
  for (const p of scene?.components ?? []) {
    const pins = pads.filter((o) => o.componentId === p.id);
    const [l, d, r, u] = bounds(
      pins.flatMap((o) =>
        [
          [-1, -1],
          [1, 1],
        ].map(([dx, dy]) => [o.xy[0] + (dx * o.widthMm) / 2, o.xy[1] + (dy * o.heightMm) / 2]),
      ),
    );
    const data = library?.get(p.id);
    const sized = p.sizeMm?.[0] && p.sizeMm?.[1];
    const [x, y] = sized || data || !pins.length ? p.xy : [(l + r) / 2, (d + u) / 2];
    const w = p.sizeMm?.[0] || Math.max(0.6, (r - l) * 0.82),
      h = p.sizeMm?.[1] || Math.max(0.6, (u - d) * 0.82);
    const side = p.layerId === 2 ? -1 : 1;
    const base = z + (side * thickness) / 2;
    let top = base;
    if (height > 0) {
      const comp = new T.Group();
      let body;
      if (data) {
        const geo = new T.BufferGeometry();
        geo.setAttribute('position', new T.BufferAttribute(data.slice(), 3));
        geo.computeVertexNormals();
        body = new T.Mesh(geo, compMats.silver);
      } else
        body = packageSolid(packageProfile(p),compMats) ?? buildComponentMesh(
          p.designator,
          w,
          h,
          p.sizeMm?.[2] || height,
          compMats,
          p.packageKind,
          pins.length,
        );
      if (sized || data) {
        const bounds = new T.Box3().setFromObject(body);
        const size = bounds.getSize(new T.Vector3()),
          center = bounds.getCenter(new T.Vector3());
        const scale = new T.Group();
        body.position.set(-center.x, -center.y, -bounds.min.z);
        scale.add(body);
        // A zero Z size delegates height to the imported model.
        const dims = data ? p.transform?.sizeMm : p.sizeMm;
        scale.scale.fromArray(size.toArray().map((v, i) => (dims?.[i] && v ? dims[i] / v : 1)));
        const [rx, ry, rz] = p.rotationDeg.map(T.MathUtils.degToRad);
        scale.rotation.set(rx, ry, rz, 'ZXY');
        scale.position.fromArray(p.offsetMm);
        comp.add(scale);
        comp.rotation.z = T.MathUtils.degToRad(
          (p.placementRotationDeg || 0) + (p.flipY ? -1 : 1) * p.angleDeg,
        );
        comp.scale.y = side * (p.flipY ? -1 : 1);
        comp.scale.z = side;
      } else {
        comp.add(body);
        if (side < 0) comp.rotation.x = Math.PI;
      }
      comp.position.set(x, y, base);
      comp.userData.part = p.designator || p.id;
      group.add(comp);
      const box = new T.Box3().setFromObject(comp);
      top = side > 0 ? box.max.z : box.min.z;
    }
    const text = label(p.designator || '', Math.min(w, h * 3, 6.5), pal.silk);
    text.position.set(x, y, top + side * 0.04);
    if (side < 0) text.rotation.x = Math.PI;
    group.add(text);
  }

  const warn = new T.LineBasicMaterial({ color: 0xffb55e });
  for (const pts of [
    edge?.line,
    ...commands
      .filter((c) => ['polygon', 'round', 'rect', 'fill', 'keepout'].includes(c.type))
      .map((c) => [...c.points, c.points[0]]),
  ]) {
    if (!pts) continue;
    group.add(
      new T.Line(
        new T.BufferGeometry().setFromPoints(
          pts.map(([x, y]) => new T.Vector3(x, y, z + thickness / 2 + 0.04)),
        ),
        warn,
      ),
    );
  }
}

async function loadModels(mode, current, signal) {
  if (mode === 'native') {
    if (current.commands.length) throw Error('请先清空草图，再叠加已保存版本');
    if (!current.source?.newProjectDir || !current.source.expectedSha256)
      throw Error('请先载入本地工程并核对版本');
    const r = await fetch('/api/studio/native-3d?colors=1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(current.source),
      signal,
    });
    if (!r.ok) throw Error((await r.json()).error);
    if (r.headers.get('X-PCB-SHA256') !== current.source.expectedSha256) throw Error('图页版本不匹配');
    const bytes = await r.arrayBuffer();
    const n = +(r.headers.get('X-Mesh-Bytes') || bytes.byteLength);
    const materials = +r.headers.get('X-Materials');
    if (!n || n%36 || bytes.byteLength !== n+(materials ? n/4 : 0)) throw Error('原生模型数据不完整');
    return {
      nativeData:{vertices:new Float32Array(bytes,0,n/4),colors:materials ? new Uint8Array(bytes,n) : null},
      note:' · 嘉立创整板 · '+(materials ? materials+' 组材质' : '未附材质，单色显示')+' · 可能含自动生成模型',
    };
  }
  if (mode !== 'library') return { note: '' };
  const library = new Map(),
    groups = new Map();
  for (const p of current.scene?.components ?? []) {
    const keys = new URLSearchParams();
    for (const key of ['modelUuid', 'lcscPart', 'modelTitle', 'footprint']) if (p[key]) keys.set(key, p[key]);
    if (!keys.size) continue;
    const query = keys.toString();
    if (!groups.has(query)) groups.set(query, []);
    groups.get(query).push(p.id);
  }
  let budget = 96 * 1024 ** 2;
  for (const [query, ids] of groups) {
    const r = await fetch('/api/studio/3d-library?' + query, { signal });
    if (r.status === 404) continue;
    if (!r.ok) throw Error((await r.json()).error);
    const data = new Float32Array(await r.arrayBuffer());
    budget -= data.byteLength * ids.length;
    if (budget < 0) throw Error('装配模型合计超过 96 MB，请简化模型');
    for (const id of ids) library.set(id, data);
  }
  return { library, note: '' };
}

export function createAssembly($, syncState = () => {}) {
  const host = $('assembly'),
    info = $('assemblyInfo');
  const renderer = new T.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(2, devicePixelRatio));
  renderer.localClippingEnabled = true;
  host.prepend(renderer.domElement);
  const world = new T.Scene(),
    camera = new T.PerspectiveCamera(36, 1, 0.01, 20000);
  camera.up.copy(axis);
  const controls = new OrbitControls(camera, renderer.domElement);
  const key = new T.DirectionalLight(0xfff8ed, 2.35);
  key.position.set(-1.4, -2.2, 4.2);
  const rim = new T.DirectionalLight(0xa5d4ff, 1.35);
  rim.position.set(2.4, 2.8, -2.0);
  const fill = new T.DirectionalLight(0xffffff, 0.9);
  fill.position.set(2.5, -1.5, 2.5);
  const board = new T.Group(),
    shell = new T.Group();
  world.add(board, shell, key, rim, fill, new T.HemisphereLight(0xf6f9ff, 0x263244, 1.5));
  const plane = new T.Plane(new T.Vector3(0, 1, 0), 0);
  let args,
    hash,
    span,
    center,
    box,
    abort,
    contactInfo = '';
  const render = () => renderer.render(world, camera);
  controls.addEventListener('change', render);
  function fit() {
    if (!center) return;
    camera.position.copy(center).add(new T.Vector3(0.42, -1.3, 1.18).multiplyScalar(span));
    camera.near = span / 2000;
    camera.far = span * 50;
    camera.updateProjectionMatrix();
    controls.target.copy(center);
    controls.update();
    render();
  }
  function resize() {
    const width = host.clientWidth,
      height = host.clientHeight;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    render();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  function adjust() {
    if (!args || !box) return;
    const y = box.min.y + ((box.max.y - box.min.y) * Number($('clip').value)) / 1000;
    plane.constant = -y;
    renderer.clippingPlanes = args.cut ? [plane] : [];
    const opacity = +$('opacity').value / 100;
    shell.visible = opacity > 0;
    shell.children.forEach((o) => {
      o.material.opacity = opacity;
      o.material.depthWrite = false;
    });
    info.textContent =
      (shell.children.length
        ? (override ? 'STEP · ' : 'STL · ') + shell.children[0].geometry.attributes.position.count / 3 + ' 面'
        : '仅 PCB · 无已核对外壳') +
      (args.cut ? '　剖面 Y ' + y.toFixed(2) + ' mm' : '') +
      '　实物3D与板厚仅为预览，间隙以规则核对为准' +
      contactInfo +
      (nativeData && args.commands.length ? ' · 有草图，暂隐藏原生整板' : modelNote);
    render();
    host.dataset.ready = String(args.valid());
  }
  let sourceData,
    override,
    partData,
    bound,
    shellAngle = 0,
    library,
    nativeData,
    modelNote = '',
    offset = [0, 0, 0];
  function imported(data, color) {
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.BufferAttribute(data.slice(), 3));
    g.computeVertexNormals();
    return new T.Mesh(
      g,
      new T.MeshStandardMaterial({ color, side: T.DoubleSide, transparent: true, roughness: 0.48 }),
    );
  }
  function refreshShell() {
    free(shell);
    const data = override ?? sourceData;
    if (data) {
      const mesh = imported(data, 0x95cdff);
      mesh.geometry.rotateZ(T.MathUtils.degToRad(shellAngle));
      mesh.geometry.translate(...offset);
      shell.add(mesh);
    }
  }
  function rebuild() {
    if (!args) return;
    const { plot, scene, commands, edge } = args;
    const pts = plot?.candidate ?? scene?.outlines?.[0]?.points;
    if (!pts?.length) throw Error('未找到 PCB 板框');
    const thickness = Math.max(0.1, Math.min(10, +$('thickness').value || 1.6));
    const height = Math.min(100, Math.max(0, +$('height').value));
    const centerZ = Math.max(-10000, Math.min(10000, +$('boardZ').value || 0));
    const maskKey = $('solderMaskColor')?.value || 'green';
    free(board);
    buildBoard(board, scene, pts, centerZ, thickness, height, commands, edge, maskKey, library);
    const partsInfo = scene?.components ?? [];
    const detailed = partsInfo.filter(p=>!library?.has(p.id) && packageProfile(p)).length;
    const realCount=library?.size ?? 0;
    const generic=partsInfo.length-realCount-detailed;
    const mode = nativeData && !commands.length;
    $('nativeFinish').disabled=!!commands.length;
    if (mode) $('modelSource').value='native';
    if (!nativeData) modelNote = height>0 ? ' · 本地模型 '+realCount+' · 精细估算 '+detailed+' · 通用估算 '+generic : ' · 已隐藏器件';
    const coverage=$('modelCoverage');
    coverage.replaceChildren();
    const sourceSummary=document.createElement('summary');
    sourceSummary.textContent=mode ? '整板导出 · 无逐件来源' : '器件来源 · '+realCount+' / '+partsInfo.length+' 件使用本地模型';
    coverage.append(sourceSummary);
    const list=document.createElement('div');
    list.style.cssText='max-height:160px;overflow:auto;overflow-wrap:anywhere;font:12px/1.7 system-ui';
    if (mode) list.textContent='整板导出可能含自动生成的外形，壳体检查仍基于本地估算包络。';
    else for (const p of partsInfo) {
      const row=document.createElement('div');
      row.textContent=(p.designator || '未标注')+' · '+(library?.has(p.id)?'本地文件':packageProfile(p)?'精细估算':'通用估算')+
        ' · '+(p.lcscPart || p.footprint || '未知封装');
      list.append(row);
    }
    coverage.append(list);
    contactInfo = '';
    const model = partData && imported(partData, 0xedac55);
    if (model) board.add(model);
    if (nativeData && !commands.length) {
      // Show exactly one board. Keep the estimates available for the separate
      // shell-envelope check without drawing two coincident sets of surfaces.
      for (const child of board.children) if (child!==model) child.visible=false;
      const obj = imported(nativeData.vertices, nativeData.colors ? 0xffffff : 0x728594);
      if (nativeData.colors) {
        obj.material.vertexColors=true;
        const [l,b,r,t]=bounds(pts);
        const finish=previewColors(nativeData,(r-l)*(t-b),$('nativeFinish').checked && SOLDER_MASK_PALETTES[maskKey]);
        obj.geometry.setAttribute('color',new T.BufferAttribute(finish.out,3,true));
        if (finish.applied) contactInfo+=' · 阻焊色预览';
      }
      obj.material.transparent=false;
      // Pro exports XY in board mm, Z=0 on the top copper surface.
      const frame = scene?.pcbFrame;
      obj.position.set(...(frame?.origin ?? [0, 0]), centerZ + thickness / 2);
      obj.rotation.z = T.MathUtils.degToRad(frame?.rotationDeg ?? 0);
      if (frame?.flipY) obj.scale.y = -1;
      board.add(obj);
    }
    const parts = board.children.filter((part) => part.userData.part);
    if (parts.length && shell.children.length) {
      const hits = surfaceContacts(parts, shell.children[0].geometry.attributes.position);
      contactInfo +=
        hits === null
          ? ' · 网格过大，未估算接触'
          : hits.length
            ? ' · 估算包络碰到壳面 ' +
              hits
                .slice(0, 8)
                .map((part) => part.userData.part)
                .join('、') +
              '（共 ' +
              hits.length +
              ' 项）'
            : ' · 估算包络未碰到壳面';
      for (const part of hits ?? []) tintPart(part, 0x8f1d0b, 0xff593e);
    }
    if (shell.children.length) {
      for (const part of [board.children.find((o) => o.userData.pcb), model].filter(Boolean)) {
        const hit = meshContact(shell.children[0], part);
        contactInfo += ' · ' + (part === model ? '器件 STEP' : '板体') + (hit ? ' 表面相交' : ' 表面未相交');
        if (hit) {
          if (part.userData.pcb) {
            const edgeHighlight = new T.LineSegments(
              new T.EdgesGeometry(part.geometry, 25),
              new T.LineBasicMaterial({ color: 0xff4d4f }),
            );
            edgeHighlight.position.copy(part.position);
            board.add(edgeHighlight);
          } else {
            tintPart(part, 0x991b1b, 0xf34f35);
          }
        }
      }
      if (override || offset.some(Boolean)) contactInfo += ' · 自定义预览，未验收';
    }
    box = new T.Box3().setFromObject(board).expandByObject(shell);
    center = box.getCenter(new T.Vector3());
    const size = box.getSize(new T.Vector3());
    span = Math.max(size.x / Math.min(1.2, camera.aspect), size.y, size.z, 1) * 1.2;
    adjust();
    if (args.valid()) host.dataset.mask = maskKey;
  }
  $('clip').oninput = $('opacity').oninput = adjust;
  $('boardZ').onchange = $('thickness').onchange = $('height').onchange = rebuild;
  if ($('solderMaskColor')) $('solderMaskColor').onchange = rebuild;
  $('home3d').onclick = fit;
  const axes = ['shellX', 'shellY', 'shellZ'];
  $('fit3d').onclick = () => {
    const targets = [
      ...(args.scene?.pads ?? []).filter((p) => p.holeMm && !p.netName && p.plated === false),
      ...(args.scene?.components ?? []),
    ];
    $('mountPoint').replaceChildren(
      ...targets.map((p) => new Option(p.designator || '孔 ' + p.id, JSON.stringify(p.xy))),
    );
    $('mountB').replaceChildren(
      ...targets.map((p) => new Option(p.designator || '孔 ' + p.id, JSON.stringify(p.xy))),
    );
    $('mountB').selectedIndex = 1;
    $('alignTwo').disabled = targets.length < 2;
    $('alignTwo').onclick = () => {
      try {
        const r = alignTwoMounts(
          JSON.parse($('mountPoint').value),
          JSON.parse($('mountB').value),
          [$('mountX').valueAsNumber, $('mountY').valueAsNumber],
          [$('mountBX').valueAsNumber, $('mountBY').valueAsNumber],
        );
        r.translationMm.forEach((v, i) => ($(axes[i]).value = v));
        $('shellAngle').value = r.rotationDeg;
        $('fitHint').textContent =
          '绕 Z 旋转 ' + r.rotationDeg.toFixed(4) + '° · 孔距残差 ' + r.residualMm.toFixed(4) + ' mm';
      } catch (e) {
        $('fitHint').textContent = e.message;
      }
    };
    $('alignMount').disabled = !targets.length;
    $('alignMount').onclick = () => {
      try {
        const d = mountDelta(JSON.parse($('mountPoint').value), [
          $('mountX').valueAsNumber,
          $('mountY').valueAsNumber,
        ]);
        $('shellAngle').value = 0;
        d.forEach((n, i) => ($(axes[i]).value = n));
        $('fitHint').textContent = '建议平移 ' + d.join(', ') + ' mm，仅按单点对齐，请复核旋转方向和其他孔位';
      } catch (e) {
        $('fitHint').textContent = e.message;
      }
    };
    $('fitDialog').showModal();
  };
  $('apply3d').onclick = async () => {
    const current = args;
    try {
      $('apply3d').disabled = true;
      syncState();
      const delta = axes.map((id) => $(id).valueAsNumber);
      if (!delta.every((x) => Number.isFinite(x) && Math.abs(x) <= 10000))
        throw Error('平移量须在 ±10000 mm 内');
      $('fitHint').textContent = '本机计算中…';
      const angle = $('shellAngle').valueAsNumber;
      if (!Number.isFinite(angle)) throw Error('请输入有效角度');
      const signal = abort.signal;
      const [a, b, models] = await Promise.all([
        importStep($('shellStep'), signal),
        importStep($('partStep'), signal),
        loadModels($('modelSource').value, current, signal),
      ]);
      if (args !== current || !current.valid()) throw Error('画板已变化');
      shellAngle = angle;
      library = models.library;
      nativeData = models.nativeData;
      modelNote = models.note;
      override = a;
      partData = b;
      offset = delta;
      refreshShell();
      rebuild();
      fit();
      $('fitHint').textContent = '';
      $('fitDialog').close();
    } catch (e) {
      $('fitHint').textContent = e.message;
    } finally {
      $('apply3d').disabled = false;
      syncState();
    }
  };
  return {
    async update(next) {
      abort?.abort();
      abort = new AbortController();
      host.dataset.ready = 'false';
      const source = next.result?.case_sha256;
      const first = !args || args.result !== next.result;
      if (bound !== next.owner || args?.source?.expectedSha256 !== next.source?.expectedSha256) {
        bound = next.owner;
        override = partData = sourceData = hash = undefined;
        shellAngle = 0;
        library = nativeData = undefined;
        modelNote = '';
        offset = [0, 0, 0];
        free(shell);
        $('fitDialog').querySelector('form').reset();
      }
      if (hash !== source) {
        free(shell);
        hash = undefined;
        if (source) {
          const res = await fetch('/api/studio/shell', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ stlPath: next.stlPath, sha256: source }),
            signal: abort.signal,
          });
          if (!res.ok) throw Error((await res.json()).error);
          const data = new Float32Array(await res.arrayBuffer());
          if (!next.valid()) return;
          sourceData = data;
          refreshShell();
          hash = source;
        }
      }
      if (!next.valid()) return;
      args = next;
      resize();
      rebuild();
      if (first) fit();
    },
    async loadNative3d() {
      if (!args) throw Error('请先打开工程进入 3D 视图');
      const current = args;
      abort?.abort();
      abort = new AbortController();
      $('assemblyInfo').textContent = '正在调用嘉立创导出整板 3D…';
      const models = await loadModels('native', current, abort.signal);
      if (args !== current || !current.valid()) return;
      library = models.library;
      nativeData = models.nativeData;
      modelNote = models.note;
      rebuild();
      fit();
    },
    capturePng() {
      if (!args) throw Error('当前无 3D 模型');
      render();
      return renderer.domElement.toDataURL('image/png');
    },
    dispose() {
      abort?.abort();
      observer.disconnect();
      controls.dispose();
      free(world);
      renderer.dispose();
      renderer.domElement.remove();
      $('clip').oninput =
        $('opacity').oninput =
        $('boardZ').onchange =
        $('thickness').onchange =
        $('height').onchange =
        $('home3d').onclick =
          null;
      if ($('solderMaskColor')) $('solderMaskColor').onchange = null;
    },
  };
}
