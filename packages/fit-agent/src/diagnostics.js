import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const labels = { assembly:'装配', electrical:'电气', dfm:'制造与贴片', bridge:'工程桥接', llm:'模型服务' };
const fields = ['id','category','severity','pattern','title','rootCause','advice','check','source'];

// Packs are local data only. Limit expressions to alternatives of literals and single-character dots.
export function loadCatalog(root = fileURLToPath(new URL('../../../skills/jlc-pcb-fit/references/', import.meta.url))) {
  if (!lstatSync(root).isDirectory()) throw Error('Invalid diagnostics root');
  const ids = new Set();
  const load = file => {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 512 * 1024) throw Error('Invalid diagnostics file');
    const data = JSON.parse(readFileSync(file,'utf8'));
    if (!Array.isArray(data)) throw Error('Invalid diagnostics pack');
    return data.map(rule => {
      if (!fields.every(k => typeof rule?.[k] === 'string' && rule[k].trim() && rule[k].length <= 1024)
          || !/^[A-Z][A-Z0-9_]{0,63}$/.test(rule.id) || !Object.hasOwn(labels,rule.category)
          || !['info','warning','error'].includes(rule.severity)
          || !/^[\p{L}\p{N} _./-]+(?:\|[\p{L}\p{N} _./-]+)*$/u.test(rule.pattern)
          || !/^(?:[\w-]+\/)+[\w.-]+$/.test(rule.source)) throw Error('Invalid diagnostics rule');
      if (ids.has(rule.id)) throw Error('Duplicate diagnostics ID '+rule.id);
      ids.add(rule.id);
      return Object.fromEntries(fields.map(k => [k,rule[k]]));
    });
  };
  const dir = path.join(root,'packs');
  if (!lstatSync(dir).isDirectory()) throw Error('Invalid diagnostics directory');
  const files = readdirSync(dir).filter(f => f.endsWith('.json')).sort();
  return [...load(path.join(root,'diagnostics.json')), ...files.flatMap(f => load(path.join(dir,f)))];
}
const library = loadCatalog();
const rules = library.map(({ pattern, ...data }) => ({ match:new RegExp(pattern,'i'), data }));
export const catalog = () => structuredClone(library);
export const categories = () => Object.entries(labels).map(([id,title]) =>
  ({id,title,count:library.filter(r => r.category === id).length}));

export function lookup(query = '') {
  const text = String(query).slice(0,8192);
  const exact = rules.find(r => r.data.id === text.toUpperCase());
  return (exact ? [exact] : rules.filter(r => !text || r.match.test(text))).map(r => ({ ...r.data }));
}

export function diagnose(result) {
  if (!['blocked','rejected','rolled_back','error','unknown','blocked_with_eco','rolled_back_with_eco'].includes(result?.status)) return [];
  const gate = result.gates?.[result.failedGates?.[0]];
  const evidence = [result.code, result.reason, gate?.error, gate?.reason, result.result?.error,
    gate?.addedSignatures?.slice(0,3), result.failedGates, result.conflicts?.length ? 'copper' : ''].filter(Boolean).join(' ');
  return lookup(evidence || result.status).slice(0,2);
}

const finite = n => Number.isFinite(n) ? n : null;
export function diagnoseDetailed(evidence = {}) {
  const { gates, dfm, conflicts = [], safetyLimits = {} } = evidence;
  const drc = gates?.drc;
  const addedSignatures = drc?.addedSignatures ?? [];
  const issues = new Map();
  const add = rule => { if (rule) issues.set(rule.id,rule); };
  if (conflicts.length) add(lookup('COPPER')[0]);
  for (const hit of diagnose(evidence)) add(hit);
  if (addedSignatures.length || drc?.passed === false) {
    add(lookup('DRC')[0]);
    if (addedSignatures.length) for (const hit of lookup(addedSignatures.join(' '))) if (hit.category === 'electrical') add(hit);
  }
  const findings = dfm?.checks?.filter(c => ['warn','fail'].includes(c.status)) ?? [];
  for (const item of findings) {
    const hit = item.id && lookup(item.id).find(r => r.category === 'dfm');
    if (hit) add(hit);
  }
  return {
    status:evidence.status ?? 'unknown',
    safetyLimits:{ minCopperClearanceMm:finite(safetyLimits.minCopperClearanceMm),
      minEdgeClearanceMm:finite(safetyLimits.minEdgeClearanceMm) },
    conflicts:conflicts.map(c => ({ primitiveId:c.primitiveId ?? c.id, netName:c.netName ?? null,
      layerId:c.layerId ?? null, distanceMm:finite(c.distance_mm ?? c.distanceMm), other:c.other, reason:c.reason })),
    drc:{ beforeTotal:finite(drc?.beforeTotal), afterTotal:finite(drc?.afterTotal), addedSignatures:[...addedSignatures] },
    findings, causes:[...issues.values()],
    guidance:'仅据工具证据说明，缺失数值标为未知。不得降低阈值、绕过检查或重试写入。',
  };
}
