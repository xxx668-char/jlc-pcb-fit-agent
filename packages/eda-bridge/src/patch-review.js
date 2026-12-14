import { buildLineHunks } from '../../core-geometry/src/dfm-repair.js';

export function buildPatchReview(beforeText, afterText, {summaryItems = [], gates = {}, repoured = false, versionLabel} = {}) {
  const checks = [
    '只改隔离副本', '输入版本校验一致',
    gates.format?.passed && !gates.format.simulated ? '文件格式检查通过' : '文件格式待验证',
    gates.geometry?.passed ? '几何与规则复验通过' : '几何与规则待验证',
    gates.drc?.passed && !gates.drc.skipped ? '嘉立创原生 DRC 零新增违例' : '嘉立创 DRC 待验证',
  ];
  if (repoured) checks.push('已重铺孤立铜箔缓存');
  const items = summaryItems.map(({id,kind,title,meta,beforeText,afterText}) => ({id,kind,title,meta,beforeText,afterText}));
  const hunks = buildLineHunks(beforeText, afterText, Infinity);
  return {schema:'jlc-patch-review/v1', versionLabel:versionLabel ?? items.map(i => i.title).join('、'),
    checks, items, hunks:hunks.slice(0,24), changedLineCount:hunks.length};
}

export function reviewExistingPatch(beforeText,patch,gates) {
  const kind = patch.kind ?? (patch.holeId ? 'patch-hole' : 'patch-outline');
  const title = {'patch-hole':'移动定位孔','patch-outline':'内缩板框',move:'移动器件',track:'布线',pair:'等长线对',fill:'实心铜区'}[kind];
  const show = v => v ? '['+v.join(', ')+'] mm' : null;
  const summaryItems = [{id:patch.holeId ?? patch.componentId ?? kind,kind,title,meta:patch.net ?? patch.holeId ?? '',
    beforeText:show(patch.before_xy_mm ?? patch.before_bounds_mm) ?? '未添加',
    afterText:show(patch.after_xy_mm ?? patch.after_bounds_mm) ?? '新增 '+(patch.recordIds?.length ?? 1)+' 个图元'}];
  return buildPatchReview(beforeText,patch.patchedText,{summaryItems,gates});
}
