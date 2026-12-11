import { rounded } from '../../core-geometry/src/index.js';
import { mil } from '../../core-geometry/src/pcb-obstacles.js';
import { buildViolationMarkers } from '../../eda-bridge/src/index.js';

function obstacleItem(conflict) {
  const { id, type, layerId, netName, center_mm, xy_mm, distance_mm, reason, z_mm } = conflict;
  if (type === 'CAVITY_SLICE') return {
    category: 'cavity_fit', layerId: 11,
    message: '修剪副本仍未达到 Z=' + z_mm + ' mm 截面的内腔余量',
    action: '人工核对该截面的板边和壳体干涉，修改副本后重新验收',
  };
  const category = reason ? 'unknown_copper' : layerId === 11 ? 'edge_clearance'
    : distance_mm == null ? 'repair_whitelist' : 'copper_clearance';
  const label = [type, id, netName].filter(Boolean).join(' ');
  return {
    category, primitiveId: id, layerId, netName, locationMm: center_mm ?? xy_mm,
    message: [label, reason ?? (distance_mm != null ? '实测净距 ' + distance_mm + ' mm' : '图元超出自动修补范围')]
      .filter(Boolean).join(' · '),
    action: category === 'edge_clearance'
      ? '在 PCB 副本中复核孔到板边的净距，确认机械布局后重新验收'
      : '在 PCB 副本中定位并人工复核图元及关联网络，调整后重跑净距与 DRC',
  };
}

export function buildEco(analysis, repair, scan) {
  const items = [];
  const conflicts = [...(repair?.conflicts ?? [])];
  for (const primitive of scan?.unknownCopperPrimitives ?? []) {
    if (!conflicts.some(({ id, type }) => id === primitive.id && type === primitive.type)) conflicts.push(primitive);
  }
  items.push(...conflicts.map(obstacleItem));
  const { markers, metadata } = buildViolationMarkers({ acceptanceResult: analysis, conflicts });
  const result = analysis?.result;
  const action = '核对固定装配基准和 STL 截面，在工程副本中调整板边后重新验收';
  for (const check of result?.cavity_checks ?? []) {
    if (check.status === 'pass') continue;
    const trial = check.candidate;
    const detail = check.error ?? (trial?.contained === false ? '候选板越界 ' + trial.outside_area_mm2 + ' mm²'
      : trial?.status === 'fail' ? '候选板余量 ' + trial.clearance_mm + ' mm，要求 ' + check.minimum_clearance_mm + ' mm'
        : '基线板未达到内腔约束');
    items.push({ category: 'cavity_fit', layerId: 11, message: 'Z=' + check.z_mm + ' mm · ' + detail, action });
  }
  for (const check of result?.hole_checks ?? []) {
    if (check.status === 'pass') continue;
    if (check.error || check.candidate_count !== check.expected_count) {
      items.push({
        category: 'hole_count', layerId: 12,
        message: check.name + ' · ' + (check.error ?? '孔数 ' + check.candidate_count + ' / ' + check.expected_count),
        action: '核对孔径分组、孔数和基准，再人工调整安装孔',
      });
    }
    for (const measurement of check.measurements ?? []) {
      if (measurement.status !== 'fail') continue;
      const id = measurement.nearest_candidate_id;
      const mark = metadata.find((entry) => entry.kind === 'hole-candidate' && entry.rule === check.name && entry.holeId === id);
      const location = mark && mark.markerIndex !== null ? markers[mark.markerIndex] : null;
      items.push({
        category: 'hole_position', primitiveId: id, layerId: 12,
        locationMm: location ? rounded([location.x * mil, location.y * mil]) : null,
        message: check.name + ' · ' + (measurement.offset_mm == null ? '未找到对应候选孔' : '孔位偏移 ' + measurement.offset_mm + ' mm'),
        action: '人工核对目标孔、板边与邻近铜层，重新执行孔位验收和 DRC',
      });
    }
  }
  const lockChecks = [result?.pad_net_check, repair?.afterAnalyze?.result?.pad_net_check];
  for (const lock of lockChecks) {
    for (const { pin, before, after } of lock?.changes ?? []) items.push({
      category: 'locked_pad_net', primitiveId: pin, netName: after ?? before,
      message: pin + ' 锁网变化 ' + (before ?? '缺失') + ' → ' + (after ?? '缺失'),
      action: '对照基线原理图恢复引脚网络，复核连接后重跑锁网与 DRC',
    });
    if (lock?.status === 'unknown') items.push({
      category: 'locked_pad_net',
      message: lock.error ?? '旧板缺少锁定引脚 ' + (lock.missing_baseline_pins ?? []).join(', '),
      action: '核对旧板源文件与锁定引脚规则，补齐基线证据',
    });
  }
  if (repair?.status === 'rolled_back') {
    for (const [name, gate] of Object.entries(repair.gates).filter(([, gate]) => gate.passed === false)) {
      const reason = gate.reason ?? gate.error ?? (name === 'drc'
        ? '违例数 ' + gate.beforeTotal + ' → ' + gate.afterTotal + '，新增 ' + gate.addedCount
        : '复验未通过');
      items.push({
        category: 'gate_failure', message: name + ' 门禁 · ' + reason,
        action: '从已恢复的副本定位门禁明细，人工修正并重新执行三重门禁',
      });
    }
  }
  if (repair?.status === 'blocked' && !conflicts.length) items.push({
    category: 'repair_whitelist', message: repair.reason,
    action: '按装配规则核对原始图元，在工程副本中人工处理并复验',
  });
  if (result?.error) items.push({
    category: 'analysis_unknown', message: result.error,
    action: '核对 PCB、STL 与验收规则的有效性，重新运行几何验收',
  });
  return { items, markers, metadata };
}
