import library from '../../../skills/jlc-pcb-fit/references/diagnostics.json' with { type: 'json' };
const rules = library.map(({ pattern, ...data }) => ({ match: new RegExp(pattern, 'i'), data }));
export function catalog() {
  return structuredClone(library);
}
export function lookup(query = '') {
  const text = String(query).slice(0, 8192);
  return rules
    .filter((r) => !text || r.data.id === text.toUpperCase() || r.match.test(text))
    .map((r) => ({ ...r.data }));
}
export function diagnose(result) {
  if (
    !result ||
    ![
      'blocked',
      'rejected',
      'rolled_back',
      'error',
      'unknown',
      'blocked_with_eco',
      'rolled_back_with_eco',
    ].includes(result.status)
  )
    return [];
  const gate = result.gates?.[result.failedGates?.[0]];
  const evidence = [
    result.reason,
    gate?.error,
    gate?.reason,
    result.result?.error,
    gate?.addedSignatures?.slice(0, 3),
    result.failedGates,
    result.conflicts?.length ? 'copper' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const hits = lookup(evidence || result.status);
  return hits.length ? hits.slice(0, 2) : [];
}
