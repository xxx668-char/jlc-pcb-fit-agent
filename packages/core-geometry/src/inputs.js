import JSZip from 'jszip';
import { arcBySweep, axisAlignedRectangle, circlePoints, makeOutline, stdArc } from './geometry.js';

const mil = 0.0254, standardUnit = 10 * mil;
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const normalizedPath = (path) => path.replaceAll('\\', '/');
const fileName = (path) => normalizedPath(path).split('/').at(-1);
const parseJson = (bytes) => JSON.parse(textDecoder.decode(bytes));

export async function digest(bytes) {
  if (!globalThis.crypto?.subtle) return null;
  const buffer = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function pcbLog(bytes) {
  const documents = new Map();
  let current;
  textDecoder.decode(bytes).split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    const separator = line.indexOf('||');
    if (separator < 0) throw new Error(`工程第 ${index + 1} 行缺少设计记录分隔符`);
    const header = JSON.parse(line.slice(0, separator));
    const payload = line.slice(separator + 2).replace(/\|$/, '').trim();
    if (header.type === 'DOCHEAD') {
      const head = JSON.parse(payload);
      current = undefined;
      if (head.docType === 'PCB') {
        if (!head.uuid) throw new Error(`工程第 ${index + 1} 行的 PCB 缺少文档编号`);
        if (!documents.has(head.uuid)) documents.set(head.uuid, new Map());
        current = documents.get(head.uuid);
      }
      return;
    }
    if (!current) return;
    const key = JSON.stringify([header.type, header.id]);
    const ticket = Number(header.ticket ?? 0), client = String(header.client ?? '');
    const previous = current.get(key);
    if (!previous || ticket > previous.ticket || (ticket === previous.ticket && client >= previous.client)) {
      current.set(key, { type: header.type, id: header.id, ticket, client, data: payload ? JSON.parse(payload) : null });
    }
  });
  return [...documents.entries()].map(([id, records]) => {
    const entries = [...records.values()].filter((record) => record.data !== null);
    const label = entries.find((record) => record.type === 'META')?.data.title;
    return { id, label: typeof label === 'string' && label ? label : id, kind: 'professional', entries };
  });
}

function isStandardPcb(document) {
  return String(document?.head?.docType) === '3' && Array.isArray(document.shape);
}

function standardDocument(document, source) {
  if (!isStandardPcb(document)) throw new Error('请选择标准版导出的 PCB JSON 源文件');
  return { id: source, label: fileName(source).replace(/\.json$/i, ''), kind: 'standard', entries: document.shape };
}

async function documentsInFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const source = file.name;
  const lower = source.toLowerCase();
  const hash = digest(bytes);
  let documents = [];
  if (lower.endsWith('.json')) documents = [standardDocument(parseJson(bytes), source)];
  else if (lower.endsWith('.epcb2') || lower.endsWith('.epru')) documents = pcbLog(bytes);
  else if (lower.endsWith('.epro2') || lower.endsWith('.zip')) {
    const archive = await JSZip.loadAsync(bytes);
    const members = Object.values(archive.files).filter((entry) => !entry.dir);
    const logFiles = members.filter((entry) => /\.(?:epru|epcb2)$/i.test(entry.name));
    for (const entry of logFiles) {
      const boards = pcbLog(await entry.async('uint8array'));
      documents.push(...boards.map((board) => ({ ...board, member: entry.name })));
    }
    if (!documents.length && lower.endsWith('.zip')) {
      for (const entry of members.filter((item) => /\.json$/i.test(item.name))) {
        try {
          const document = parseJson(await entry.async('uint8array'));
          if (isStandardPcb(document)) documents.push({ ...standardDocument(document, entry.name), member: entry.name });
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
    }
  } else if (lower.endsWith('.eprj3')) {
    throw new Error('请选择整个 .eprj3 工程文件夹，或直接选择其中的 .epcb2');
  } else {
    throw new Error('请选择 .epro2、工程 ZIP、.epcb2 或标准版 PCB JSON');
  }
  if (!documents.length) throw new Error(`${source} 内未找到可读取的 PCB`);
  const sha256 = await hash;
  return documents.map((board) => ({ ...board, source, sha256 }));
}

export async function loadFile(file) {
  return { label: file.name, boards: await documentsInFile(file) };
}

export async function loadFolder(entries) {
  const files = entries.map(({ file, relativePath }) => ({ file, path: normalizedPath(relativePath) }));
  const manifests = files.filter((item) => /\.eprj3$/i.test(item.path));
  if (manifests.length !== 1) throw new Error('请选择只含一个 .eprj3 清单的工程文件夹');
  const manifest = manifests[0];
  const folder = manifest.path.slice(0, manifest.path.lastIndexOf('/') + 1);
  const boards = files.filter(({ path }) => path.startsWith(`${folder}pcb/`) && /\.epcb2$/i.test(path));
  if (!boards.length) throw new Error('该工程的 pcb/ 目录中没有 .epcb2 文件');
  const groups = await Promise.all(boards.map(async (entry) => {
    const documents = await documentsInFile(entry.file);
    return documents.map((board) => ({ ...board, source: fileName(manifest.path), member: entry.path.slice(folder.length) }));
  }));
  return { label: fileName(manifest.path), boards: groups.flat() };
}

function pairs(values, unit) {
  if (values.length % 2 || values.some((value) => !Number.isFinite(Number(value)))) throw new Error('板框坐标缺失或无效');
  return Array.from({ length: values.length / 2 }, (_, index) => values.slice(index * 2, index * 2 + 2).map((value) => Number(value) * unit));
}

function rectangle([x, y], [width, height], rotation = 0) {
  const angle = rotation * Math.PI / 180;
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  return [[0, 0], [width, 0], [width, height], [0, height], [0, 0]]
    .map(([dx, dy]) => [x + dx * cosine - dy * sine, y + dx * sine + dy * cosine]);
}

function standardGeometry(entries) {
  const paths = [], holes = [];
  let arcs = 0;
  for (const row of entries) {
    const parts = row.split('~');
    const [kind] = parts;
    if (kind === 'TRACK' && parts[2] === '10') paths.push(pairs(parts[4].trim().split(/\s+/), standardUnit));
    if (kind === 'ARC' && parts[2] === '10') {
      paths.push(stdArc(parts[4], standardUnit));
      arcs++;
    }
    if (kind === 'RECT' && parts[5] === '10') paths.push(rectangle(...pairs(parts.slice(1, 5), standardUnit)));
    if (kind === 'CIRCLE' && parts[5] === '10') {
      paths.push(circlePoints(pairs(parts.slice(1, 3), standardUnit)[0], Number(parts[3]) * standardUnit));
      arcs++;
    }
    // Standard stores the hole radius in coordinate units, as in the published drill file.
    if (kind === 'HOLE') holes.push({ id: parts[4], xy: pairs(parts.slice(1, 3), standardUnit)[0], diameter: 2 * Number(parts[3]) * standardUnit });
  }
  return { paths, holes, arcs };
}

function polyPath(data) {
  if (!Array.isArray(data)) throw new Error('专业版板框 POLY 缺少路径');
  if (data[0] === 'CIRCLE') return { points: circlePoints(pairs(data.slice(1, 3), mil)[0], Number(data[3]) * mil), arcs: 1 };
  if (data[0] === 'R' && !Number(data[7] ?? 0)) return { points: rectangle(...pairs(data.slice(1, 5), mil), Number(data[5] ?? 0)), arcs: 0 };
  if (data[2] === 'L') {
    const coordinates = data.slice(0, 2);
    for (let index = 2; index < data.length;) {
      if (data[index] === 'L') index++;
      const [x, y] = data.slice(index, index + 2);
      if (typeof x !== 'number' || typeof y !== 'number') throw new Error('专业版板框 POLY 直线坐标无效');
      coordinates.push(x, y);
      index += 2;
    }
    const points = pairs(coordinates, mil);
    // Professional rectilinear POLY can omit the repeated starting corner.
    if (points.length === 4 && axisAlignedRectangle(points)) points.push(points[0]);
    return { points, arcs: 0 };
  }
  throw new Error('有未支持的专业版板框 POLY 路径，请使用直线、独立圆弧或圆形板框');
}

function professionalGeometry(entries) {
  const paths = [], holes = [];
  let arcs = 0;
  for (const { type, id, data } of entries) {
    if (data.layerId === 11) {
      if (type === 'POLY') {
        const segment = polyPath(data.path);
        paths.push(segment.points);
        arcs += segment.arcs;
      } else if (type === 'LINE' || type === 'ARC' || type === 'CARC') {
        const [from, to] = pairs([data.startX, data.startY, data.endX, data.endY], mil);
        if (type === 'LINE') paths.push([from, to]);
        else {
          paths.push(arcBySweep(from, to, Number(data.angle)));
          arcs++;
        }
      } else if (['REGION', 'FILL', 'CIRCLE'].includes(type)) {
        throw new Error(`专业版板框包含未支持的 ${type} 图元`);
      }
    }
    if (type === 'PAD' && !data.plated && data.hole?.holeType === 'ROUND') {
      const { width, height } = data.hole;
      if (Math.abs(width - height) > 1e-5) continue;
      holes.push({ id, xy: pairs([data.centerX, data.centerY], mil)[0], diameter: Number(width) * mil });
    }
  }
  return { paths, holes, arcs };
}

export function padNets(entries) {
  const designators = new Map(entries.filter(({ type, data }) => type === 'ATTR' && data.key === 'Designator')
    .map(({ data }) => [data.parentId, data.value]));
  const nets = new Map();
  for (const { type, id, data } of entries) {
    if (type !== 'PAD_NET') continue;
    const [, component, pin] = JSON.parse(id);
    if (!designators.has(component) || pin === undefined || typeof data.padNet !== 'string') throw new Error('焊盘网络缺少器件或引脚定义');
    const name = `${designators.get(component)}.${pin}`;
    if (nets.has(name) && nets.get(name) !== data.padNet) throw new Error(`焊盘 ${name} 记录了不同的网络`);
    nets.set(name, data.padNet);
  }
  return nets;
}

export function readBoard(document, tolerance) {
  const { paths, holes, arcs } = document.kind === 'professional' ? professionalGeometry(document.entries) : standardGeometry(document.entries);
  if (holes.some(({ id, diameter }) => !id || !Number.isFinite(diameter) || diameter <= 0)) throw new Error('PCB 圆孔的编号或孔径无效');
  return { ...document, outline: makeOutline(paths, tolerance), holes, arcs };
}
