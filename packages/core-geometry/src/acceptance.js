import { caseHoles, cavityAt, cavityFit, distance, placePair, readMesh, round, rounded, section } from './geometry.js';
import { digest, padNets, readBoard } from './inputs.js';

const failureText = (error) => error instanceof Error ? error.message : String(error);

function number(value, name, condition = () => true) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !condition(value)) throw new Error(`${name}须为有效数值`);
  return value;
}

function vector(value, name) {
  if (!Array.isArray(value) || value.length !== 2) throw new Error(`${name}须有 X 和 Y 两个值`);
  return value.map((item) => number(item, name));
}

const nonNegative = (value) => value >= 0;
const positive = (value) => value > 0;

export function validateRules(input) {
  const pose = input?.placement;
  if (!pose || !['baseline_center', 'datum_points', 'raw_origin', 'outline_center', 'min_x_max_y'].includes(pose.pcb_origin)) {
    throw new Error('请选择 PCB 基准');
  }
  const rules = {
    outline_join_tolerance_mm: number(input.outline_join_tolerance_mm ?? 0.02, '板框连接容差', nonNegative),
    placement: {
      pcb_origin: pose.pcb_origin,
      case_origin_mm: vector(pose.case_origin_mm, '外壳落点'),
      rotation_deg: number(pose.rotation_deg, '旋转角度'),
      flip_y: pose.flip_y === true,
    },
    lock_professional_pad_nets: input.lock_professional_pad_nets === true,
    holes: [],
  };
  if (pose.pcb_origin === 'datum_points') {
    rules.placement.baseline_datum_mm = vector(pose.baseline_datum_mm, '旧板基准点');
    rules.placement.candidate_datum_mm = vector(pose.candidate_datum_mm, '新板基准点');
  }
  if (rules.lock_professional_pad_nets && input.pad_net_pins !== undefined) {
    const pins = input.pad_net_pins;
    if (!Array.isArray(pins) || !pins.length || pins.some((pin) => typeof pin !== 'string' || !/^[^\s.,，;；]+\.[^\s.,，;；]+$/.test(pin.trim()))) {
      throw new Error('指定引脚至少填一项，格式示例 U1.3 或 BT1.2');
    }
    rules.pad_net_pins = [...new Set(pins.map((pin) => pin.trim()))];
  }
  if (input.cavity) {
    if (!Array.isArray(input.cavity.slice_z_mm) || !input.cavity.slice_z_mm.length) throw new Error('请填写至少一个内腔切片高度');
    rules.cavity = {
      slice_z_mm: [...new Set(input.cavity.slice_z_mm.map((z) => number(z, '内腔切片高度')))],
      probe_mm: vector(input.cavity.probe_mm, '内腔探点'),
      min_clearance_mm: number(input.cavity.min_clearance_mm, '最小余量', nonNegative),
    };
  }
  if (input.holes !== undefined && !Array.isArray(input.holes)) throw new Error('圆孔规则格式不正确');
  rules.holes = (input.holes ?? []).map((rule, index) => {
    const name = typeof rule.name === 'string' && rule.name.trim() ? rule.name.trim() : `圆孔组 ${index + 1}`;
    const { reference } = rule;
    if (!['case', 'baseline', 'count'].includes(reference)) throw new Error(`${name}的孔位基准无效`);
    const validated = {
      name, reference,
      count: number(rule.count, `${name}的孔数`, (value) => Number.isInteger(value) && value > 0),
      pcb_diameter_mm: number(rule.pcb_diameter_mm, `${name}的 PCB 孔径`, positive),
      diameter_tolerance_mm: number(rule.diameter_tolerance_mm, `${name}的孔径容差`, nonNegative),
    };
    if (reference !== 'count') validated.position_tolerance_mm = number(rule.position_tolerance_mm, `${name}的孔位容差`, nonNegative);
    if (reference === 'case') {
      validated.case_diameter_mm = number(rule.case_diameter_mm, `${name}的外壳孔径`, positive);
      validated.slice_z_mm = number(rule.slice_z_mm, `${name}的切片高度`);
    }
    return validated;
  });
  if (!rules.cavity && !rules.holes.some((rule) => rule.reference === 'case')) {
    throw new Error('请选择至少一项读取外壳的规则，内腔余量或外壳孔位');
  }
  return rules;
}

function measureHoles(targets, holes, tolerance) {
  const used = new Set();
  return targets.map((target) => {
    const ranked = holes.map((hole) => ({ hole, offset: distance(target, hole.xy) })).sort((a, b) => a.offset - b.offset);
    const nearest = ranked[0];
    const matched = ranked.filter((entry) => entry.offset <= tolerance);
    const ok = matched.length === 1 && !used.has(nearest.hole.id);
    if (ok) used.add(nearest.hole.id);
    return { target_xy_mm: rounded(target), nearest_candidate_id: nearest?.hole.id ?? null,
      candidate_xy_mm: nearest ? rounded(nearest.hole.xy) : null,
      offset_mm: nearest ? round(nearest.offset) : null, status: ok ? 'pass' : 'fail' };
  });
}

function holeCheck(rule, baseline, candidate, getSection) {
  const matching = (holes) => holes.filter((hole) => Math.abs(hole.diameter - rule.pcb_diameter_mm) <= rule.diameter_tolerance_mm);
  const referenceHoles = matching(baseline), trialHoles = matching(candidate);
  if (referenceHoles.length !== rule.count) {
    throw new Error(`旧版检出 ${referenceHoles.length} 个目标孔，配置要求 ${rule.count} 个`);
  }
  const byCount = trialHoles.length === rule.count;
  const result = { pcb_diameter_mm: rule.pcb_diameter_mm,
    expected_count: rule.count, candidate_count: trialHoles.length,
    baseline_xy_mm: referenceHoles.map((hole) => rounded(hole.xy)), candidate_xy_mm: trialHoles.map((hole) => rounded(hole.xy)) };
  if (rule.reference === 'count') return { ...result, status: byCount ? 'pass' : 'fail' };
  const tolerance = rule.position_tolerance_mm;
  const targets = rule.reference === 'case'
    ? caseHoles(getSection(rule.slice_z_mm), rule.case_diameter_mm, rule.diameter_tolerance_mm)
    : referenceHoles.map((hole) => hole.xy);
  if (targets.length !== rule.count || measureHoles(targets, referenceHoles, tolerance).some((row) => row.status === 'fail')) {
    throw new Error(`外壳检出 ${targets.length} 个参考孔，旧版 PCB 无法按设定基准唯一对位`);
  }
  const measurements = measureHoles(targets, trialHoles, tolerance);
  return { ...result, position_limit_mm: tolerance, measurements,
    status: byCount && measurements.every((row) => row.status === 'pass') ? 'pass' : 'fail' };
}

function summary(board, placed) {
  const [x0, y0, x1, y1] = board.outline.bounds;
  return { source: board.source, source_sha256: board.sha256, board: board.label, pcb_id: board.id,
    member: board.member ?? null, kind: board.kind, raw_datum_xy_mm: rounded(placed.origin),
    outline_size_mm: rounded([x1 - x0, y1 - y0]), outline_arc_count: board.arcs,
    outline_join_gaps_mm: board.outline.gaps, round_hole_count: board.holes.length };
}

function networkCheck(baseline, candidate, selected) {
  if ([baseline, candidate].some((board) => board.kind !== 'professional')) throw new Error('焊盘网络锁定需要两份专业版 PCB 源码');
  const old = padNets(baseline.entries), current = padNets(candidate.entries);
  if (!selected && (!old.size || !current.size)) throw new Error('工程缺少可锁定的器件焊盘网络');
  const pins = [...(selected ?? new Set([...old.keys(), ...current.keys()]))].sort();
  const missing = selected ? pins.filter((pin) => !old.has(pin)) : [];
  const changes = pins.filter((pin) => (!selected || old.has(pin)) && old.get(pin) !== current.get(pin))
    .map((pin) => ({ pin, before: old.get(pin) ?? null, after: current.get(pin) ?? null }));
  return { status: changes.length ? 'fail' : missing.length ? 'unknown' : 'pass',
    checked: pins.length - missing.length, missing_baseline_pins: missing, changes };
}

function observe(identity, check) {
  try {
    return { ...identity, ...check() };
  } catch (error) {
    return { ...identity, status: 'unknown', error: failureText(error) };
  }
}

export async function analyze(oldDocument, newDocument, shell, inputRules) {
  const result = { schema: 'pcb-assembly-acceptance/v1', status: 'unknown',
    generated_at: new Date().toISOString(), case_file: shell.name };
  try {
    const rules = validateRules(inputRules);
    result.rules = rules;
    result.stl_section_z_mm = [...new Set([
      ...(rules.cavity?.slice_z_mm ?? []),
      ...rules.holes.filter((rule) => rule.reference === 'case').map((rule) => rule.slice_z_mm),
    ])].sort((a, b) => a - b);
    const baseline = readBoard(oldDocument, rules.outline_join_tolerance_mm);
    const candidate = readBoard(newDocument, rules.outline_join_tolerance_mm);
    const [oldPlaced, newPlaced] = placePair(baseline, candidate, rules.placement);
    result.baseline = summary(baseline, oldPlaced);
    result.candidate = summary(candidate, newPlaced);
    const shellBytes = new Uint8Array(await shell.arrayBuffer());
    result.case_sha256 = await digest(shellBytes);
    const mesh = readMesh(shellBytes);
    const sections = new Map();
    const getSection = (z) => {
      if (!sections.has(z)) sections.set(z, section(mesh, z));
      return sections.get(z);
    };
    const cavityPlots = [];
    result.cavity_checks = (rules.cavity?.slice_z_mm ?? []).map((z) => observe({ z_mm: z }, () => {
      const { probe_mm: probe, min_clearance_mm: limit } = rules.cavity;
      const cavity = cavityAt(getSection(z), probe);
      const oldFit = cavityFit(oldPlaced.shape, cavity.shape, limit);
      const newFit = cavityFit(newPlaced.shape, cavity.shape, limit);
      const status = oldFit.status === 'pass' && newFit.status === 'pass' ? 'pass' : 'fail';
      cavityPlots.push({ z, status, contour: cavity.points, islands: cavity.islands });
      return { status, minimum_clearance_mm: limit, baseline: oldFit, candidate: newFit };
    }));
    result.hole_checks = rules.holes.map((rule) => observe({ name: rule.name, reference: rule.reference,
      ...(rule.reference === 'case' ? { z_mm: rule.slice_z_mm } : {}) },
    () => holeCheck(rule, oldPlaced.holes, newPlaced.holes, getSection)));
    if (rules.lock_professional_pad_nets) {
      result.pad_net_check = observe({ scope: rules.pad_net_pins ? 'selected' : 'all' },
        () => networkCheck(baseline, candidate, rules.pad_net_pins));
    }

    const checks = [...result.cavity_checks, ...result.hole_checks];
    if (result.pad_net_check) checks.push(result.pad_net_check);
    result.status = checks.some((item) => item.status === 'fail') ? 'fail'
      : checks.some((item) => item.status === 'unknown') ? 'unknown' : 'pass';
    const pictured = cavityPlots.find((plot) => plot.status === 'fail') ?? cavityPlots[0];
    return { result, plot: { baseline: oldPlaced.points, candidate: newPlaced.points, cavity: pictured ?? null, sections: cavityPlots,
      targets: result.hole_checks.flatMap((rule) => rule.measurements ?? []) } };
  } catch (error) {
    return { result: { ...result, error: failureText(error) }, plot: null };
  }
}
