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
    signatures.push(stableJson([ancestors, node]));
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

const runPcbChecks = `
  const { pcbUuid, readyTimeoutMs } = __CLI__.args;
  const tabId = await eda.dmt_EditorControl.openDocument(pcbUuid);
  if (!tabId || await eda.dmt_EditorControl.waitForDocumentReady(tabId, readyTimeoutMs) !== true) {
    throw new Error('PCB document is not ready: ' + pcbUuid);
  }
  const passed = await eda.pcb_Drc.check(true, false, false);
  const details = await eda.pcb_Drc.check(true, false, true);
  return { passed, details };
`;

export async function runProjectPcbDrc(client, projectEprj3Path, { pcbName, pcbUuid, headless = true,
  fallbackToVisible = true, timeoutMs = 45000 } = {}) {
  const opened = await client.openProject(projectEprj3Path, { headless, fallbackToVisible });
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
    return { passed: result.passed, ...countDrcViolations(result.details), pcb, headless: opened.headless };
  } finally {
    await client.closeSession(opened.sessionId);
  }
}
