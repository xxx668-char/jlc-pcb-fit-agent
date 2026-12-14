// The patch parser keeps the physical record location so history can be left byte-for-byte intact.
export function readPatchDocument(source) {
  if (typeof source !== 'string') throw new Error('需要 .epcb2 源文本');
  const lines = source.split(/(\r\n|\n|\r)/);
  const documents = new Map();
  let current;
  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index];
    if (!line.trim()) continue;
    try {
      const separator = line.indexOf('||');
      const trimmed = line.trimEnd();
      // Some editor exports omit the final record delimiter. Keep that framing on write.
      const end = trimmed.length - (trimmed.endsWith('|') && trimmed.length > separator + 2 ? 1 : 0);
      if (separator < 0) throw new Error('缺少 header||payload| 帧');
      const header = JSON.parse(line.slice(0, separator).trim());
      const start = separator + 2;
      const payload = line.slice(start, end);
      if (header.type === 'DOCHEAD') {
        const { docType, uuid } = JSON.parse(payload);
        current = undefined;
        if (docType !== 'PCB' && docType !== 'FOOTPRINT' && docType !== 'DEVICE') continue;
        if (typeof uuid !== 'string' || !uuid) throw new Error('DOCHEAD 缺少文档编号');
        const key = JSON.stringify([docType, uuid]);
        if (!documents.has(key)) documents.set(key, { docType, uuid, records: new Map() });
        current = documents.get(key);
      } else if (current && (current.docType !== 'DEVICE' || header.type === 'META')) {
        const { type, id } = header;
        const ticket = Number(header.ticket ?? 0);
        const client = String(header.client ?? '');
        if (typeof type !== 'string' || !type || id == null || !Number.isFinite(ticket)) throw new Error('无效的记录类型、编号或 ticket');
        const key = JSON.stringify([type, id]);
        const previous = current.records.get(key);
        if (!previous || ticket > previous.ticket || (ticket === previous.ticket && client >= previous.client)) {
          const data = payload.trim() ? JSON.parse(payload) : null;
          if (data !== null && (typeof data !== 'object' || Array.isArray(data))) throw new Error('记录载荷必须为对象或 null');
          current.records.set(key, { type, id, ticket, client, data, index, start, end, payload });
        }
      }
    } catch (error) {
      throw new Error(`工程第 ${index / 2 + 1} 行：${error.message}`);
    }
  }

  const active = [...documents.values()].map(({ records, ...doc }) => ({
    ...doc, entries: [...records.values()].filter(({ data }) => data !== null),
  }));
  const boards = active.filter(({ docType }) => docType === 'PCB');
  if (boards.length !== 1) throw new Error('安全修补需要恰好一个 PCB 文档');
  const devices = new Map(active.filter(d => d.docType === 'DEVICE')
    .map(d => [d.uuid, d.entries.find(e => e.type === 'META')?.data]));
  return { board: boards[0], devices, footprints: new Map(active.filter(({ docType }) => docType === 'FOOTPRINT')
    .map((doc) => [doc.uuid, doc.entries])), lines };
}

const jsonTokens = /"(?:\\.|[^"\\])*"|[{}\[\],:]|[^"{}\[\],:\s]+/g;

// Only splice the unique top-level array in the active payload.
export function replaceRecordArrayField(lines, record, fieldName, jsonArrayText) {
  const { index, start, end, payload } = record;
  if (lines[index].slice(start, end) !== payload || !Array.isArray(record.data[fieldName])
    || /[\r\n]/.test(jsonArrayText) || !Array.isArray(JSON.parse(jsonArrayText))) {
    throw new Error(fieldName + ' 数组替换无效');
  }
  const tokens = [...payload.matchAll(jsonTokens)];
  let depth = 0, from, to;
  for (const [i, token] of tokens.entries()) {
    const [value] = token;
    if (depth === 1 && value.startsWith('"') && tokens[i + 1]?.[0] === ':' && JSON.parse(value) === fieldName) {
      if (from !== undefined || tokens[i + 2]?.[0] !== '[') throw new Error(fieldName + ' 重复或不是数组');
      from = tokens[i + 2].index;
    }
    if (value === '[' || value === '{') depth++;
    if (value === ']' || value === '}') depth--;
    if (value === ']' && depth === 1 && from !== undefined) to ??= token.index + 1;
  }
  if (to === undefined) throw new Error(fieldName + ' 数组缺失');
  lines[index] = lines[index].slice(0, start + from) + jsonArrayText + lines[index].slice(start + to);
}

// Replace only requested value tokens. Nested dimension edits preserve unrelated payload bytes.
function objectEdit(tokens, i, data, changes) {
  const start = tokens[i].index;
  let depth = 0;
  for (let j=i; j<tokens.length; j++) {
    if (tokens[j][0] === '{') depth++;
    if (tokens[j][0] === '}' && --depth === 0) {
      const value = tokens[j].input.slice(start,tokens[j].index+1);
      const lines = [value];
      updateRecord(lines,{index:0,start:0,end:value.length,payload:value,data},changes);
      return [{0:value,index:start},lines[0]];
    }
  }
  throw Error('嵌套尺寸字段无效');
}

export function updateRecord(lines, record, changes) {
  const { index, start, end, payload } = record;
  const tokens = [...payload.matchAll(jsonTokens)];
  let depth = 0;
  const edits = [];
  for (let i = 0; i < tokens.length; i++) {
    const [token] = tokens[i];
    if (depth === 1 && token.startsWith('"') && tokens[i + 1]?.[0] === ':') {
      const field = JSON.parse(token);
      if (Object.hasOwn(changes, field)) {
        const value = tokens[i + 2];
        const change = changes[field];
        if (change instanceof Map) {
          if (value[0] !== '[' || !Array.isArray(record.data[field])) throw new Error(`${field} 不是路径数组`);
          for (const [slot, replacement] of change) {
            const original = tokens[i + 3 + slot * 2];
            if (!original || typeof record.data[field][slot] !== 'number') throw new Error(`${field} 不是白名单坐标`);
            edits.push([original, replacement]);
          }
        } else if (change && typeof change === 'object' && value[0] === '{' && ['hole','defaultPad'].includes(field)) {
          if (Object.keys(change).some(k => !['width','height'].includes(k) || !Number.isFinite(change[k]))) {
            throw Error('仅允许调整焊盘或钻孔宽高');
          }
          edits.push(objectEdit(tokens,i+2,record.data[field],change));
        } else {
          if (typeof record.data[field] !== 'number') throw new Error(`${field} 不是白名单坐标`);
          edits.push([value, change]);
        }
      }
    }
    if (token === '[' || token === '{') depth++;
    if (token === ']' || token === '}') depth--;
  }
  if (edits.length !== Object.values(changes).reduce((count, value) =>
    count + (value instanceof Map ? value.size : 1), 0)) throw new Error('坐标字段缺失或重复');
  let updated = payload;
  for (const [original, replacement] of edits.sort(([a], [b]) => b.index - a.index)) {
    updated = updated.slice(0, original.index) + replacement + updated.slice(original.index + original[0].length);
  }
  lines[index] = lines[index].slice(0, start) + updated + lines[index].slice(end);
}
