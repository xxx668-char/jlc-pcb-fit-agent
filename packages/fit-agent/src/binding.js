export const recovery = '停止写入。请重读工程，重绑当前 PCB 图页，重新定位选区并核对版本后再确认。';

export function staleResult(reason) {
  return { status: 'stale', stale: true, rebindRequired: true, reason, recovery };
}

export function staleError(reason) {
  return Object.assign(new Error(reason + '。' + recovery), staleResult(reason), { status: 409 });
}

export function sameSelection(expected, actual) {
  return Array.isArray(expected) && Array.isArray(actual) && expected.length === actual.length &&
    new Set(expected).size === expected.length && new Set(actual).size === actual.length &&
    expected.every(id => typeof id === 'string' && actual.includes(id));
}

export function checkBinding(expected, actual) {
  if (!actual || actual.stale || ['sessionId','projectUuid','pcbUuid','newPcbMember','expectedSha256']
    .some(key => expected[key] != null && expected[key] !== actual[key]))
    throw staleError('图页或已保存版本已变化');
  if (expected.selectedIds != null && !sameSelection(expected.selectedIds, actual.selectedIds))
    throw staleError('当前图页的选区已变化');
}
