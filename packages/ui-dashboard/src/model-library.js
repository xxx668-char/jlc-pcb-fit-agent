import { lstat, realpath, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { stepMesh } from './step.js';

const builtIn = path.resolve(import.meta.dirname, '../../../assets/3d-models');
const fields = ['modelUuid', 'lcscPart', 'modelTitle', 'footprint'];
const norm = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const max = 24 * 1024 ** 2;
function valid(file) {
  return (
    typeof file === 'string' &&
    file.length <= 512 &&
    file
      .split('/')
      .every(
        (s) => s && !/[. ]$|[\\:\x00-\x1f*?"<>|]/.test(s) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s),
      )
  );
}
async function load(dir, file, limit) {
  if (!valid(file)) throw Error('模型路径无效');
  const target = path.resolve(dir, file);
  if (path.relative(target, await realpath(target))) throw Error('不允许模型链接');
  const stat = await lstat(target);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error('模型过大或文件不是普通文件');
  const handle = await open(target, 'r');
  try {
    const current = await handle.stat();
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size)
      throw Error('模型文件已变化');
    const bytes = Buffer.alloc(stat.size);
    let pos = 0;
    while (pos < bytes.length) {
      const { bytesRead } = await handle.read(bytes, pos, bytes.length - pos, pos);
      if (!bytesRead) throw Error('模型读取不完整');
      pos += bytesRead;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}
async function index(dir) {
  if (path.relative(dir, await realpath(dir)) || !(await lstat(dir)).isDirectory())
    throw Error('模型目录无效');
  let models = [];
  try {
    const manifest = JSON.parse((await load(dir, 'manifest.json', 1024 * 1024)).toString());
    if (manifest.version !== 1 || !Array.isArray(manifest.models) || manifest.models.length > 10000)
      throw Error('模型索引格式无效');
    models = manifest.models.map((m) => {
      if (!valid(m.file) || !/\.(obj|stp|step)$/i.test(m.file)) throw Error('模型路径或格式无效');
      return { ...m, dir };
    });
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const names = await readdir(dir, { withFileTypes: true });
  for (const entry of names) {
    if (!entry.isFile() || !valid(entry.name) || !/\.(obj|stp|step)$/i.test(entry.name)) continue;
    models.push({ dir, file: entry.name, stem: path.parse(entry.name).name });
  }
  return models;
}
export async function lookupModel(query, local = process.env.JLC_3D_LIBRARY_DIR) {
  const models = [...(local ? await index(path.resolve(local)) : []), ...(await index(builtIn))];
  for (const key of fields) {
    const value = norm(query[key]);
    if (!value) continue;
    if (value.length > 512 || /[\\/]|\.\.|:/.test(value)) throw Error('模型检索键无效');
    const item = models.find((m) => norm(m[key]) === value || norm(m.stem) === value);
    if (!item) continue;
    const bytes = await load(item.dir, item.file, max);
    const format = /\.obj$/i.test(item.file) ? 'obj' : 'step';
    return { matchedBy: key, format, mesh: format === 'obj' ? objMesh(bytes) : await stepMesh([bytes]) };
  }
  return null;
}

// Only vertices and faces are decoded. Never resolve material or texture references.
// Only numeric diffuse colours are consumed. Ignore mtllib paths, textures,
// shaders and other external data referenced by an untrusted export.
export function readDiffuse(text) {
  const palette = new Map();
  let name;
  for (const line of text.split(/\r?\n/)) {
    const [tag,...args] = line.trim().split(/\s+/);
    if (tag==='newmtl') name = args.join(' ');
    if (tag!=='Kd' || !name || palette.size>=8192) continue;
    const rgb=args.slice(0,3).map(Number);
    if (rgb.length===3 && rgb.every(v=>Number.isFinite(v) && v>=0 && v<=1))
      palette.set(name,rgb.map(v=>Math.round(v*255)));
  }
  return palette;
}

export function objMesh(bytes) { return coloredObj(bytes).mesh; }
export function coloredObj(bytes,palette=new Map()) {
  if (bytes.length > max) throw Error('OBJ 超过 24 MB');
  const verts = [],
    out = [];
  const colors = [], used = new Set();
  let material;
  for (const match of bytes.toString('utf8').matchAll(/^[ \t]*(v|f|usemtl)[ \t]+([^#\r\n]+)/gm)) {
    if (match[2].length > 65536) throw Error('OBJ 行过长');
    const args = match[2].trim().split(/\s+/);
    if (match[1] === 'usemtl') {
      material = palette.get(args.join(' '));
    } else if (match[1] === 'v') {
      const v = args.slice(0, 3).map(Number);
      if (
        v.length !== 3 ||
        !v.every((x) => Number.isFinite(x) && Math.abs(x) <= 1e6) ||
        verts.length >= 1000000
      )
        throw Error('OBJ 顶点无效');
      verts.push(v);
    } else {
      const face = args.map((a) => {
        const i = Number(a.split('/')[0]);
        const v = verts[i < 0 ? verts.length + i : i - 1];
        if (!Number.isInteger(i) || !v) throw Error('OBJ 面索引无效');
        return v;
      });
      for (let i = 2; i < face.length; i++) {
        if (out.length >= 9000000) throw Error('OBJ 超过 100 万面');
        out.push(...face[0], ...face[i - 1], ...face[i]);
        if (palette.size) {
          const rgb = material ?? [135,150,158];
          if (material) used.add(material);
          colors.push(...rgb,...rgb,...rgb);
        }
      }
    }
  }
  if (!out.length) throw Error('没有可读取的 OBJ 三角面');
  return {mesh:Buffer.from(new Float32Array(out).buffer),
    colors:used.size ? Buffer.from(colors) : null,materials:used.size};
}
