import { meshContact, mountDelta, importStep } from './mesh-fit.js';
import * as T from 'three';
import { OrbitControls } from '/vendor/OrbitControls.js';
import { bounds } from './studio-geometry.js';
import { surfaceContacts } from './assembly-fit.js';

const polygon = (points) => new T.Shape(points.map(([x, y]) => new T.Vector2(x, y)));
const axis = new T.Vector3(0, 0, 1);
function free(root) {
  const resources = new Set();
  root.traverse((o) => {
    if (o.geometry) resources.add(o.geometry);
    if (o.material) {
      resources.add(o.material);
      if (o.material.map) resources.add(o.material.map);
    }
  });
  for (const r of resources) r.dispose();
  root.clear();
}
function label(text, span) {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 80;
  const c = canvas.getContext('2d');
  c.font = 'bold 52px monospace';
  c.textAlign = 'center';
  c.fillStyle = '#fff4ce';
  c.fillText(text, 128, 60, 250);
  const mat = new T.MeshBasicMaterial({
    map: new T.CanvasTexture(canvas),
    transparent: true,
    side: T.DoubleSide,
  });
  return new T.Mesh(new T.PlaneGeometry(span, span * 0.31), mat);
}
function buildBoard(group, scene, points, z, thickness, height, commands, edge) {
  const shape = polygon(points);
  const pads = [...(scene?.pads ?? []), ...(scene?.vias ?? [])];
  const gold = new T.MeshStandardMaterial({
    color: 0xe5b757,
    metalness: 0.44,
    roughness: 0.36,
    side: T.DoubleSide,
  });
  const mask = new T.MeshStandardMaterial({
    color: 0x106d52,
    roughness: 0.64,
    metalness: 0.08,
    side: T.DoubleSide,
  });
  const molding = new T.MeshStandardMaterial({ color: 0x26384b, roughness: 0.54 });
  const mesh = (geo, mat, x, y, h) => {
    const obj = new T.Mesh(geo, mat);
    obj.position.set(x, y, h);
    group.add(obj);
    return obj;
  };
  // Circular drill paths are subtracted before extrusion. Surface rings leave drills open.
  for (const p of pads) {
    const [x, y] = p.xy,
      r = (p.holeMm || 0) / 2,
      w = p.widthMm ?? p.outerMm,
      h = p.heightMm ?? w;
    if (r) {
      const path = new T.Path();
      path.absarc(x, y, r, 0, 2 * Math.PI, true);
      shape.holes.push(path);
    }
    if (!w || !h || (p.plated === false && r)) continue;
    for (const top of r ? [true, false] : [p.layerId !== 2]) {
      const geo = r
        ? new T.RingGeometry(r, Math.max(r + 0.001, w / 2), 28)
        : p.shape?.includes('RECT')
          ? new T.PlaneGeometry(w, h)
          : new T.CircleGeometry(w / 2, 28);
      mesh(geo, gold, x, y, z + (top ? thickness / 2 + 0.014 : -thickness / 2 - 0.014)).rotation.z =
        ((p.angleDeg || 0) * Math.PI) / 180;
    }
  }
  const solid = new T.ExtrudeGeometry(shape, { depth: thickness, bevelEnabled: false, curveSegments: 16 });
  mesh(solid, mask, 0, 0, z - thickness / 2).userData.pcb = true;
  const lines = new T.LineSegments(
    new T.EdgesGeometry(solid, 22),
    new T.LineBasicMaterial({ color: 0x74cc9d }),
  );
  lines.position.z = z - thickness / 2;
  group.add(lines);
  const paths = [
    ...(scene?.tracks ?? []),
    ...(scene?.silkscreen ?? []),
    ...commands
      .filter((c) => c.type === 'track')
      .map((c) => ({ ...c, layerId: c.layer, widthMm: c.widthMm ?? 0.2 })),
  ];
  const batches = new Map();
  for (const p of paths) {
    if (![1, 2, 3, 4].includes(p.layerId)) continue;
    const top = [1, 3].includes(p.layerId),
      dz = z + (top ? 1 : -1) * (thickness / 2 + (p.layerId <= 2 ? 0.006 : 0.018));
    const name = p.layerId <= 2 ? 0x35ae80 : 0xffefbe;
    if (!batches.has(name)) batches.set(name, []);
    const vertices = batches.get(name);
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
  for (const [color, vertices] of batches) {
    const geo = new T.BufferGeometry();
    geo.setAttribute('position', new T.Float32BufferAttribute(vertices, 3));
    mesh(geo, new T.MeshBasicMaterial({ color, side: T.DoubleSide }), 0, 0, 0);
  }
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
    const [x, y] = pins.length ? [(l + r) / 2, (d + u) / 2] : p.xy;
    const w = Math.max(0.6, (r - l) * 0.78),
      h = Math.max(0.6, (u - d) * 0.78),
      side = p.layerId === 2 ? -1 : 1;
    if (height > 0)
      mesh(
        new T.BoxGeometry(w, h, height),
        molding,
        x,
        y,
        z + (side * (thickness + height)) / 2,
      ).userData.part = p.designator || p.id;
    const text = label(p.designator || '', Math.min(w, h * 3, 7));
    text.position.set(x, y, z + side * (thickness / 2 + height + 0.03));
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
export function createAssembly($) {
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
  const key = new T.DirectionalLight(0xfff7e9, 2.4);
  key.position.set(-1, -2, 4);
  const rim = new T.DirectionalLight(0x90caff, 1.5);
  rim.position.set(2, 3, -2);
  const board = new T.Group(),
    shell = new T.Group();
  world.add(board, shell, key, rim, new T.HemisphereLight(0xf0f8ff, 0xd6e5ff, 1.65));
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
      '　板厚和器件尺寸为预览值' +
      contactInfo;
    host.dataset.ready = 'true';
    render();
  }
  let sourceData,
    override,
    partData,
    bound,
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
    free(board);
    buildBoard(board, scene, pts, centerZ, thickness, height, commands, edge);
    contactInfo = '';
    const model = partData && imported(partData, 0xedac55);
    if (model) board.add(model);
    const parts = board.children.filter((part) => part.userData.part);
    if (parts.length && shell.children.length) {
      const hits = surfaceContacts(parts, shell.children[0].geometry.attributes.position);
      contactInfo =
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
      for (const part of hits ?? []) {
        part.material = part.material.clone();
        part.material.color.set(0xff593e);
      }
    }
    if (shell.children.length) {
      for (const part of [board.children.find((o) => o.userData.pcb), model].filter(Boolean)) {
        const hit = meshContact(shell.children[0], part);
        contactInfo += ' · ' + (part === model ? '器件 STEP' : '板体') + (hit ? ' 表面相交' : ' 表面未相交');
        if (hit) {
          part.material = part.material.clone();
          part.material.color.set(0xf34f35);
        }
      }
      if (override || offset.some(Boolean)) contactInfo += ' · 自定义预览，未验收';
    }
    box = new T.Box3().setFromObject(board).expandByObject(shell);
    center = box.getCenter(new T.Vector3());
    const size = box.getSize(new T.Vector3());
    span = Math.max(size.x / Math.min(1.2, camera.aspect), size.y, size.z, 1) * 1.2;
    adjust();
  }
  $('clip').oninput = $('opacity').oninput = adjust;
  $('boardZ').onchange = $('thickness').onchange = $('height').onchange = rebuild;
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
    $('alignMount').disabled = !targets.length;
    $('alignMount').onclick = () => {
      try {
        const d = mountDelta(JSON.parse($('mountPoint').value), [
          $('mountX').valueAsNumber,
          $('mountY').valueAsNumber,
        ]);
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
      const delta = axes.map((id) => $(id).valueAsNumber);
      if (!delta.every((x) => Number.isFinite(x) && Math.abs(x) <= 10000))
        throw Error('平移量须在 ±10000 mm 内');
      $('fitHint').textContent = '本机计算中…';
      const a = await importStep($('shellStep'), abort.signal);
      const b = await importStep($('partStep'), abort.signal);
      if (args !== current || !current.valid()) throw Error('画板已变化');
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
    }
  };
  return {
    async update(next) {
      abort?.abort();
      abort = new AbortController();
      host.dataset.ready = 'false';
      const source = next.result?.case_sha256;
      const first = !args || args.result !== next.result;
      if (bound !== next.owner) {
        bound = next.owner;
        override = partData = sourceData = hash = undefined;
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
    },
  };
}
