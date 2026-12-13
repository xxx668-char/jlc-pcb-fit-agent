const childKeys = ['children', 'items', 'errors', 'list', 'violations'];
const severities = ['error', 'warning', 'info'];

// Sort object keys so property ordering never changes a violation's identity.
function stableJson(value) {
  return JSON.stringify(value, (_, item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
    }
    return item;
  });
}

// Pro renumbers errN across checks. Preserve raw evidence and all identity fields,
// including coordinates and object IDs. Never strip an index-only diagnostic.
function violationIdentity(node) {
  if (!node?.objs?.length || !node.errorType || !/^err\d+$/.test(node.globalIndex)) return node;
  const {globalIndex, ...detail}=node;
  if (node.explanation?.errData?.globalIndex===globalIndex) {
    const errData={...node.explanation.errData};
    delete errData.globalIndex;
    detail.explanation={...node.explanation,errData};
  }
  return detail;
}

function groupName(node) {
  if (typeof node === 'string') return node;
  return node?.category ?? node?.name ?? node?.label ?? node?.title ?? node?.type ?? node?.key ?? null;
}

export function countDrcViolations(drcDetails) {
  if (!Array.isArray(drcDetails)) throw new TypeError('PCB DRC details must be a group array');
  const items = [];
  const signatures = [];

  function visit(node, ancestors) {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, ancestors);
      return;
    }
    if (typeof node !== 'string' && (!node || typeof node !== 'object')) return;
    const branches = childKeys.filter((key) => Object.hasOwn(node, key) && node[key] != null);
    if (branches.length) {
      const name = groupName(node);
      const parents = name === null ? ancestors : [...ancestors, name];
      for (const key of branches) visit(node[key], parents);
      return;
    }
    items.push(node);
    signatures.push(stableJson([ancestors, violationIdentity(node)]));
  }

  const categories = drcDetails.map((node) => {
    const start = items.length;
    visit(node, []);
    return { name: groupName(node), totalViolations: items.length - start };
  });
  return { categoryCount: categories.length, totalViolations: items.length, categories, items, signatures };
}

function additions(before, after, signature) {
  const remaining = new Map();
  for (const item of before) {
    const key = signature(item);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  return after.filter((item) => {
    const key = signature(item);
    const count = remaining.get(key) ?? 0;
    if (!count) return true;
    remaining.set(key, count - 1);
    return false;
  });
}

export function compareDrcSnapshots(before, after) {
  const identity = (signature) => signature;
  const addedSignatures = additions(before.signatures, after.signatures, identity);
  const removedCount = additions(after.signatures, before.signatures, identity).length;
  const beforeTotal = before.totalViolations;
  const afterTotal = after.totalViolations;
  const regressed = before.passed === true && after.passed === false;
  return {
    passed: !regressed && afterTotal <= beforeTotal && addedSignatures.length === 0,
    beforeTotal, afterTotal, addedCount: addedSignatures.length, removedCount, addedSignatures,
  };
}

const severityOf = (problem) => String(problem?.severity ?? problem?.level ?? '').toLowerCase();
const recordIdOf = (problem) => problem?.id ?? problem?.recordId ?? problem?.record?.id;

function formatSignature(problem) {
  const id = recordIdOf(problem);
  return stableJson([
    severityOf(problem), problem.code, problem.docUuid ?? problem.docIndex, problem.type ?? problem.recordType,
    id == null ? null : String(id), problem.field, problem.message,
  ]);
}

function readFormatReport(report) {
  return {
    ok: report?.ok,
    valueOk: report?.valueOk ?? report?.value?.ok,
    summary: report?.summary ?? report?.value?.summary,
    problems: report?.problems ?? report?.value?.problems,
    error: report?.raw?.error ?? report?.error,
  };
}

function reportError(report, stage) {
  if (report.ok !== true) {
    const detail = report.error?.message ?? report.error?.code;
    return `${stage} format validation failed${detail ? ': ' + detail : ''}`;
  }
  if (!Array.isArray(report.problems) || !severities.every((key) =>
    Number.isSafeInteger(report.summary?.[key]) && report.summary[key] >= 0)) {
    return `${stage} format validation has incomplete results`;
  }
  const counts = { error: 0, warning: 0, info: 0 };
  for (const problem of report.problems) {
    const severity = severityOf(problem);
    if (!Object.hasOwn(counts, severity)) return `${stage} format validation has an unknown problem severity`;
    counts[severity]++;
  }
  if (!severities.every((key) => report.summary[key] === counts[key])) {
    return `${stage} format validation is missing problem details or has inconsistent totals`;
  }
  if (report.valueOk !== (counts.error === 0)) return `${stage} format validation has an inconsistent nested result`;
  return null;
}

export function compareFormatValidation(before, after, patchedRecordIds = []) {
  const previous = readFormatReport(before);
  const current = readFormatReport(after);
  const reason = reportError(previous, 'Before') ?? reportError(current, 'After');
  const ids = new Set(patchedRecordIds.map(String));
  const patchedProblems = (Array.isArray(current.problems) ? current.problems : []).filter((problem) => {
    const id = recordIdOf(problem);
    return id != null && ids.has(String(id));
  });
  const newProblems = reason ? [] : additions(previous.problems, current.problems, formatSignature);
  const addedErrors = newProblems.filter((problem) => severityOf(problem) === 'error');
  const addedWarnings = newProblems.filter((problem) => severityOf(problem) === 'warning');
  return {
    passed: !reason && !addedErrors.length && !addedWarnings.length && !patchedProblems.length,
    beforeSummary: previous.summary, afterSummary: current.summary, addedErrors, addedWarnings, patchedProblems,
    ...(reason ? { reason } : {}),
  };
}

export const runPcbChecks = `
  const { pcbUuid, readyTimeoutMs } = __CLI__.args;
  const tabId = await eda.dmt_EditorControl.openDocument(pcbUuid);
  if (!tabId || await eda.dmt_EditorControl.waitForDocumentReady(tabId, readyTimeoutMs) !== true) {
    throw new Error('PCB document is not ready: ' + pcbUuid);
  }
  const passed = await eda.pcb_Drc.check(true, false, false);
  const details = await eda.pcb_Drc.check(true, false, true);
  return { passed, details };
`;

const readActualEdit = `
  const { pcbUuid, kind, ids, layer, net, componentId } = __CLI__.args;
  const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  if(doc?.uuid!==pcbUuid)throw Error('PCB changed during inspection');
  if(kind==='fill'){
    const p=(await eda.pcb_PrimitiveFill.getAll()).find(x=>ids.includes(x.getState_PrimitiveId()));
    return {id:p.getState_PrimitiveId(),layer:p.getState_Layer(),net:p.getState_Net(),polygon:p.getState_ComplexPolygon().getSource()};
  }
  const lines=(await eda.pcb_PrimitiveLine.getAll()).filter(p=>ids.includes(p.getState_PrimitiveId())).map(p=>({
      id:p.getState_PrimitiveId(),net:p.getState_Net(),layer:p.getState_Layer(),width:p.getState_LineWidth(),
      xy:[p.getState_StartX(),p.getState_StartY(),p.getState_EndX(),p.getState_EndY()]
    }));
  if(kind!=='move'){
    const vias=(await eda.pcb_PrimitiveVia.getAll()).filter(p=>ids.includes(p.getState_PrimitiveId())).map(p=>({
      id:p.getState_PrimitiveId(),net:p.getState_Net(),xy:[p.getState_X(),p.getState_Y()],diameter:p.getState_Diameter(),hole:p.getState_HoleDiameter()
    }));
    return {lines,vias};
  }
  if(__CLI__.args.hasPoly){
    for(const p of await eda.pcb_PrimitivePolyline.getAll()){
      if(!ids.includes(p.getState_PrimitiveId()))continue;
      const path=p.getState_Polygon().getSource().flat(2);
      lines.push({type:'POLY',id:p.getState_PrimitiveId(),net:p.getState_Net(),layer:p.getState_Layer(),
        width:p.getState_LineWidth(),xy:path.filter(v=>v!=='L')});
    }
  }
  const parts=await eda.pcb_PrimitiveComponent.getAll();
  const part=parts.find(p=>p.getState_PrimitiveId()===componentId);
  if(!part)throw Error('Missing component');
  const pins=await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(componentId);
  return { lines,id:part.getState_PrimitiveId(),xy:[part.getState_X(),part.getState_Y()],pins };
`;

export function verifyElectricalReadback(patch,actual){
  const matches=(a,b,tol)=>Array.isArray(a)&&a.length===b.length&&b.every((v,i)=>Number.isFinite(a[i])&&Math.abs(a[i]-v)<=tol);
  if(patch.kind==='fill'){
    const values=actual?.polygon?.flat?.(3)?.filter(x=>x!=='L');
    // Pro writes clockwise rings and exposes the polygon at 1e-4 mil precision.
    const expected=patch.polygon.filter(x=>x!=='L');
    const points=[0,2,4,6].map(i=>expected.slice(i,i+2));
    const equal=values?.length===10&&matches(values.slice(8),values.slice(0,2),0.000051)&&
      [points,points.slice().reverse()].some(ring=>ring.some((_,i)=>matches(values.slice(0,8),[...ring.slice(i),...ring.slice(0,i)].flat(),0.000051)));
    if(actual?.id!==patch.recordIds[0]||actual.layer!==patch.layer||actual.net!==patch.net||!equal)throw Error('嘉立创铜区轮廓、层或网络不一致');
    return {verified:true,fill:actual};
  }
  const checkItems=(wanted,got,check)=>wanted.length===(got?.length??0)&&wanted.every(p=>{
    const q=got.find(x=>p.id===x.id);
    // getState_Polygon uses 1e-4 mil resolution, including open POLY paths.
    return q&&q.net===p.net&&matches(q.xy,p.xy,p.type==='POLY'?0.000051:0.00001)&&check(p,q);
  });
  if(!checkItems(patch.lines,actual?.lines,(p,q)=>q.type===p.type&&q.layer===p.layer&&Math.abs(q.width*0.0254-p.widthMm)<0.00001)||
     !checkItems(patch.vias??[],actual?.vias,(p,q)=>matches([q.hole,q.diameter],[p.hole,p.diameter],0.050001)))
    throw Error('嘉立创实际导线、过孔、层、网络或线宽与建议不一致');
  if(patch.kind!=='move')return {verified:true,lines:actual.lines,vias:actual.vias};
  // The 4.1.126 ComponentPad serializer quantizes coordinates to 0.1 mil.
  const pins=actual?.pins?.map(p=>({id:p.primitiveId,net:p.net??'',xy:[p.x,p.y]}));
  if(actual?.id!==patch.componentId||!matches(actual.xy,patch.after_xy_mm.map(x=>x/0.0254),0.00001)
    ||pins?.length!==patch.pins.length||!patch.pins.every(p=>{
      const q=pins.find(o=>o.id===p.id);
      return q?.net===p.net && matches(q.xy,p.xy.map(v=>v/0.0254),0.051);
    })) throw Error('嘉立创实际器件坐标、焊盘或网络与建议不一致');
  return {verified:true,lines:actual.lines,id:actual.id,xy:actual.xy,pins};
}

export async function runProjectPcbDrc(client, projectEprj3Path, { pcbName, pcbUuid, expectedPatch, headless = true,
  fallbackToVisible = false, timeoutMs = 45000, mountTimeoutMs } = {}) {
  if (headless !== true || fallbackToVisible) throw Error('原生 DRC 只允许后台会话');
  const opened = await client.openProject(projectEprj3Path, { headless, fallbackToVisible, mountTimeoutMs });
  if ((opened.origin != null && opened.origin !== 'cli') || opened.headless === false)
    throw Error('拒绝操作非后台 CLI 会话');
  try {
    const selected = pcbUuid !== undefined ? opened.pcbs.filter((pcb) => pcb.uuid === pcbUuid)
      : pcbName !== undefined ? opened.pcbs.filter((pcb) => pcb.name === pcbName || pcb.title === pcbName)
        : opened.pcbs.slice(0, 1);
    if (selected.length > 1) throw new Error(`PCB name is ambiguous: ${pcbName ?? pcbUuid}`);
    const [pcb] = selected;
    if (!pcb?.uuid) throw new Error(`PCB not found: ${pcbUuid ?? pcbName ?? 'first project PCB'}`);
    const readyTimeoutMs = Math.max(1, Math.min(15000, Math.floor(timeoutMs / 2)));
    const result = await client.invoke(opened.sessionId, runPcbChecks, {
      timeoutMs, args: { pcbUuid: pcb.uuid, readyTimeoutMs },
    });
    if (typeof result?.passed !== 'boolean') throw new Error('PCB DRC did not return a boolean gate result');
    const snapshot = { passed: result.passed, ...countDrcViolations(result.details), pcb, headless: opened.headless };
    if(expectedPatch) {
      const {kind,recordIds:ids,net,layer,componentId}=expectedPatch;
      const actual=await client.invoke(opened.sessionId,readActualEdit,{timeoutMs,args:{pcbUuid:pcb.uuid,kind,ids,net,layer,componentId,hasPoly:expectedPatch.lines?.some(l=>l.type==="POLY")}});
      snapshot.nativeReadback=verifyElectricalReadback(expectedPatch,actual);
    }
    return snapshot;
  } finally {
    await client.closeSession(opened.sessionId);
  }
}
