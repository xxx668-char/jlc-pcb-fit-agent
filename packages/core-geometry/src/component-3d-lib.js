const nominal = {
  '0201': [0.6, 0.3, 0.3],
  '0402': [1, 0.5, 0.4],
  '0603': [1.6, 0.8, 0.5],
  '0805': [2, 1.25, 0.6],
  1206: [3.2, 1.6, 0.65],
};
const mm = (n) => +(n * 0.0254).toFixed(7);
const str = (x) => (typeof x === 'string' ? x.trim() : '');
function name(value) {
  if (typeof value === 'object') return str(value?.name);
  if (!str(value).startsWith('{')) return str(value);
  try {
    return str(JSON.parse(value).name);
  } catch {
    return '';
  }
}
export function parseModelTransform(value) {
  const v = typeof value === 'string' ? value.split(',') : value;
  if (
    !Array.isArray(v) ||
    v.length !== 9 ||
    !v.every((x) => (typeof x === 'number' || str(x)) && Number.isFinite(+x))
  )
    return null;
  const [x, y, z, rz, rx, ry, dx, dy, dz] = v.map(Number);
  if (x <= 0 || y <= 0 || z < 0 || Math.max(...v.map(Math.abs)) > 1e6) return null;
  return { sizeMm: [mm(x), mm(y), mm(z)], rotationDeg: [rx, ry, rz], offsetMm: [mm(dx), mm(dy), mm(dz)] };
}
export function component3d(attrs, fallback = '') {
  const modelTitle = str(attrs['3D Model Title']);
  const footprint = name(attrs.FootprintName) || fallback;
  const label = [modelTitle, footprint, attrs['Manufacturer Part'], attrs.Name].join(' ').toUpperCase();
  const packageKind = /TYPE[- ]?C|USB[- ]?C/.test(label)
    ? 'TYPE-C'
    : /CRYSTAL|XTAL|晶振/.test(label)
      ? 'CRYSTAL'
      : /CAP[-_]?ELEC|CAP-SMD_BD|ALUMINUM|电解/.test(label)
        ? 'CAP-ELEC'
        : label.match(/LQFP|TQFP|QFN|ESOP|SOP|SOT|LED|SW(?=-)|[RC](?=\d{4})/)?.[0] || 'OTHER';
  const transform = parseModelTransform(attrs['3D Model Transform']);
  const dim = label.match(/L(\d+(?:\.\d+)?)-W(\d+(?:\.\d+)?)(?:-H(\d+(?:\.\d+)?))?/);
  const standard = nominal[label.match(/(?:LED|[RC])(\d{4})/)?.[1]];
  const titleSize = dim && [+dim[1], +dim[2], +dim[3] || null];
  const estimate = standard || { 'TYPE-C': [8.9, 6.8, 3.2], CRYSTAL: [null, null, 0.8] }[packageKind];
  const sizeMm = [0, 1, 2].map((i) => transform?.sizeMm[i] || titleSize?.[i] || estimate?.[i] || null);
  return {
    modelUuid: str(attrs['3D Model']),
    modelTitle,
    footprint,
    footprintName: footprint,
    lcscPart:
      str(attrs['Supplier Part'])
        .match(/^C\d+$/i)?.[0]
        .toUpperCase() || '',
    lcscPartName: str(attrs['LCSC Part Name']),
    packageKind,
    transform,
    rotationDeg: transform?.rotationDeg ?? [0, 0, 0],
    offsetMm: transform?.offsetMm ?? [0, 0, 0],
    sizeMm,
    sizeSource: [0, 1, 2].map((i) =>
      transform?.sizeMm[i] ? 'transform' : titleSize?.[i] ? 'title' : estimate?.[i] ? 'nominal' : 'unknown',
    ),
  };
}
