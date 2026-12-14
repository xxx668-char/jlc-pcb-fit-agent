// Pin numbers and net names are exact. Never infer a connection from proximity,
// similar labels, net classes, component values or a model's text.
const fail = msg => { throw Error('原理图网表 · '+msg); };
function token(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > 160 || /[\x00-\x1f\uFFFD]/.test(value))
    fail('请核对'+field+'与 UTF-8 编码');
  return value.trim();
}

export function parseSchematic(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 1048576) fail('需要 1 MB 以内的 UTF-8 网表');
  text = text.replace(/^\uFEFF/,'').trim();
  const refs = new Map(), pins = new Map();
  let repeated = 0;
  function addPart(ref, footprint) {
    ref = token(ref,'位号');
    if (refs.has(ref)) fail('位号重复 '+ref);
    refs.set(ref,footprint ? token(footprint,'封装') : '');
    return ref;
  }
  function addPin(ref, num, name) {
    ref = token(ref,'位号');
    const number = token(Number.isInteger(num) ? String(num) : num,'引脚号');
    const pin = ref+'.'+number;
    const net=name === null || name === '' ? '' : token(name,'网络');
    if (pins.has(pin)) {
      const old=pins.get(pin);
      // Connector shells may expose several physical tabs under one pin.
      if (ref!==old.ref || net!==old.net) fail('同一引脚分配到不同网络 '+pin);
      repeated++;
      return;
    }
    pins.set(pin,{ref,net});
    if (pins.size > 30000) fail('超过 30000 个引脚');
  }
  let format;
  if (text.startsWith('{')) {
    format = 'components-json';
    let root;
    try { root = JSON.parse(text); } catch { fail('JSON 无法解析'); }
    const native = !Array.isArray(root?.components);
    if (!root?.components || typeof root.components!=='object') fail('JSON 需要 components');
    if (native) format='JLCEDA';
    for (const c of Object.values(root.components)) {
      const ref = addPart(c?.designator ?? c?.attributes?.Designator ?? c?.props?.Designator,
        c?.footprintName ?? c?.props?.FootprintName ?? c?.footprint);
      const list=c.pins ?? c.pinInfoMap;
      if (!list || typeof list!=='object') fail('每个器件需要 pins 或 pinInfoMap');
      for (const p of Object.values(list)) {
        if (!p || typeof p !== 'object') fail('引脚格式不正确');
        addPin(ref,p.number ?? p.pinNumber ?? p.num,Object.hasOwn(p,'net') ? p.net : p.netName);
      }
    }
  } else {
    format = 'Protel2';
    const lines = text.split(/\r\n?|\n/).map(l=>l.trim());
    const keyed = /^PROTEL NETLIST 2\.0$/i.test(lines[0]);
    for (let i=keyed?1:0;i<lines.length;i++) {
      const open = lines[i];
      if (!open) continue;
      if (!['[','('].includes(open)) fail('仅支持 Protel2 分组文本或引脚 JSON');
      const fields = [], close = open==='[' ? ']' : ')';
      while (++i < lines.length && lines[i] !== close) {
        if (/^[[\]()]/.test(lines[i]) && lines[i].length===1) fail('分组未闭合');
        fields.push(lines[i]);
      }
      if (i===lines.length) fail('文件截断');
      if (open==='[') {
        if (keyed) {
          if (fields[0]!=='DESIGNATOR' || fields[2]!=='FOOTPRINT') fail('Protel2 器件字段不完整');
          addPart(fields[1],fields[3]);
        } else addPart(fields[0],fields[1]);
      } else {
        const name = token(fields.shift(),'网络');
        if (!fields.some(Boolean)) fail('网络没有引脚 '+name);
        for (const line of fields.filter(Boolean)) {
          const s=keyed ? line.split(/\s+/,1)[0] : line;
          const at = s.lastIndexOf('-');
          if (at<=0 || at===s.length-1) fail('引脚应为 位号-引脚号');
          addPin(s.slice(0,at),s.slice(at+1),name);
        }
      }
    }
  }
  if (!pins.size) fail('没有可比对的引脚');
  for (const {ref} of pins.values()) if (!refs.has(ref)) refs.set(ref,'');
  return {format,refs,pins,repeated};
}

const anchor = p => ({kind:'pad',id:p.id,xy:p.xy,label:p.pinName,layerId:p.layerId});
const group = (m,k,v) => { if (!m.has(k)) m.set(k,new Set()); m.get(k).add(v); };

export function compareSchematic(scene, source) {
  const {format,refs,pins} = source;
  const actual = new Map(), parts = new Map(), split = new Map(), merged = new Map();
  const counts = {}, findings = [];
  let total = 0, matched = 0, compared = 0;
  function issue(code,label,expected,observed,pad) {
    counts[code] = (counts[code] ?? 0)+1;
    total++;
    if (findings.length < 300) findings.push({code,label,expected,observed,anchors:pad ? [anchor(pad)] : []});
  }
  for (const p of scene.components) {
    if (parts.has(p.designator)) issue('duplicate',p.designator,'唯一位号','板上重复');
    parts.set(p.designator,p);
  }
  for (const p of scene.pads) {
    if (!p.designator || !p.pinName) continue;
    if (!actual.has(p.pinName)) actual.set(p.pinName,p);
    else if (actual.get(p.pinName)?.netName !== p.netName) actual.set(p.pinName,null);
  }
  for (const [ref,fp] of refs) {
    const c = parts.get(ref);
    if (!c) issue('partMissing',ref,fp || '存在','未找到');
    else if (fp && fp !== c.footprintName) issue('footprint',ref,fp,c.footprintName || '未知');
  }
  for (const [pin,{net,ref}] of pins) {
    const p = actual.get(pin);
    if (!p) {
      if (parts.has(ref)) issue(actual.has(pin)?'ambiguous':'pinMissing',pin,net,actual.has(pin)?'多个网络':'未找到');
      continue;
    }
    compared++;
    if (net === p.netName) matched++;
    if (net && p.netName) {
      group(split,net,p.netName);
      group(merged,p.netName,net);
    }
  }
  for (const [pin,{net}] of pins) {
    const p = actual.get(pin);
    if (!p || net === p.netName) continue;
    const code = !net ? 'unexpectedConnection' : !p.netName ? 'unassigned'
      : merged.get(p.netName)?.size > 1 ? 'merged'
      : split.get(net)?.size > 1 ? 'split' : 'netMismatch';
    issue(code,pin,net || '空网',p.netName || '空网',p);
  }
  for (const [ref] of parts) if (!refs.has(ref)) issue('boardOnly',ref,'未列出','仅板上');
  for (const [pin,p] of actual) if (p?.netName && !pins.has(pin) && refs.has(p.designator))
    issue('extraPin',pin,'未列出',p.netName,p);
  return {format,parts:refs.size,pins:pins.size,repeated:source.repeated,compared,matched,total,counts,findings,omitted:total-findings.length,
    status:!compared ? 'unknown' : total ? 'review' : 'matched',
    note:'按位号、封装名、引脚号和网络名逐字比较。网络合并或拆分是逻辑差异，需另查实际铜连通。仅板上项请核对机械件及网表范围。'};
}
