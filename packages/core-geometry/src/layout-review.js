// Layout screening uses exact, case-sensitive net identities. A name only
// classifies a net. It never connects distinct nets or authorizes an edit.
const supply = /^(?:[+-]?\d+(?:\.\d+)?V\d*|(?:[AD]?VDD|[AD]?VCC|VIN|VBUS|VBAT)(?:_?\d+(?:V\d*)?)?)$/i;
const ground = /^(?:[ADP]?GND|[AD]?VSS|0V)$/i;
const connected = n => typeof n === 'string' && !!n.trim() && !/^(?:NC|N\/C|NO_CONNECT)(?:[_-]?\d+)?$/i.test(n);
const defaults = { decouplingMm:3, crystalMm:10, esdMm:5, powerWidthMm:0.4 };
const round = n => Number(n.toFixed(5));
const categories = ['decoupling','crystal','esd','power'];
const point = xy => Array.isArray(xy) && xy.length === 2 && xy.every(Number.isFinite);

export function layoutProfile(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(k => !Object.hasOwn(defaults,k) && k !== 'powerNets')) throw Error('请核对审板参数');
  const profile = {...defaults, powerNets:[], ...options};
  for (const key of Object.keys(defaults)) {
    const n = profile[key], max = key === 'powerWidthMm' ? 5 : 500;
    if (!Number.isFinite(n) || n < .01 || n > max || round(n) !== n)
      throw Error('审板阈值应在 0.01 至 ' + max + ' mm 之间，最多五位小数');
  }
  if (!Array.isArray(profile.powerNets) || profile.powerNets.length > 32 ||
      profile.powerNets.some(n => !connected(n) || n.length > 80 || n.trim() !== n || /[\x00-\x1f]/.test(n) || ground.test(n)))
    throw Error('请填写最多 32 个有效的电源网络名，不能包含地网');
  profile.powerNets = [...new Set(profile.powerNets)];
  return profile;
}

function group(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const k = row[key];
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(row);
  }
  return groups;
}

function anchor(p) {
  return {id:p.id, xy:p.xy, layerId:p.layerId, label:p.pinName || p.designator || p.netName, kind:p.points ? 'track' : 'pad'};
}

function nearest(pin, candidates, accept) {
  let best = null;
  for (const candidate of candidates ?? []) {
    if (!accept(candidate)) continue;
    const distance = Math.hypot(pin.xy[0]-candidate.xy[0],pin.xy[1]-candidate.xy[1]);
    if (!best || distance < best.distance || (distance === best.distance && candidate.id < best.pin.id))
      best = {pin:candidate,distance};
  }
  return best;
}

export function reviewPcbLayout(scene, options = {}) {
  const profile = layoutProfile(options);
  const rails = new Set(profile.powerNets);
  const isPower = n => supply.test(n) || rails.has(n);
  const signal = p => connected(p.netName) && !isPower(p.netName) && !ground.test(p.netName);
  const pads = (scene.pads ?? []).filter(p => p.componentId && point(p.xy));
  const pins = group(pads, 'componentId');
  const parts = (scene.components ?? []).map(c => {
    const all = pins.get(c.id) ?? [];
    const grounds = new Set(all.map(p => p.netName).filter(n => ground.test(n)));
    const ref = c.designator ?? '';
    const title = [c.lcscPartName,c.modelName,c.modelTitle].join(' ');
    const tvs = /^(?:ESD|TVS)\d/i.test(ref) || /\b(?:TVS|ESD|USBLC6|SP05)\w*|静电保护|瞬态抑制/i.test(title);
    return {id:c.id, all, grounds, tvs, ic:!tvs && /^(?:U|IC)\d/i.test(ref),
      cap:/^C\d/i.test(ref) && all.length === 2 && grounds.size === 1,
      crystal:/^(?:Y|XTAL)\d/i.test(ref) || (/^X\d/i.test(ref) && /晶振|crystal|xtal/i.test(title)),
      connector:/^(?:J|P|CN|USB|CON)\d/i.test(ref)};
  });
  const components = new Map(parts.map(c => [c.id,c]));
  const index = kind => group(parts.filter(c => c[kind]).flatMap(c => c.all).filter(p => connected(p.netName)), 'netName');
  const capacitors = index('cap'), protectors = index('tvs'), chips = index('ic');
  const byCategory = Object.fromEntries(categories.map(k => [k,0]));
  const counts = {review:0,unknown:0,within:0};
  const buckets = {review:[],unknown:[],within:[]};
  const maxRows = 500;
  function record(row) {
    ++byCategory[row.category];
    ++counts[row.status];
    if (buckets[row.status].length < maxRows) buckets[row.status].push(row);
  }
  function measure(category, pin, match, missing, note) {
    const limitMm = profile[category+'Mm'];
    const measuredMm = match ? round(match.distance) : null;
    const status = !match ? 'unknown' : measuredMm > limitMm ? 'review' : 'within';
    const crossLayer = match && [1,2].includes(pin.layerId) && [1,2].includes(match.pin.layerId) && pin.layerId !== match.pin.layerId;
    record({category,status,net:pin.netName,limitMm,measuredMm,
      note:match ? note + (crossLayer ? ' 两端在不同板面，请检查过孔。' : '') : missing,
      anchors:match ? [anchor(pin),anchor(match.pin)] : [anchor(pin)]});
  }
  for (const c of parts) {
    if (c.ic) {
      for (const p of c.all.filter(p => connected(p.netName) && isPower(p.netName))) {
        const match = nearest(p,capacitors.get(p.netName),q =>
          [...components.get(q.componentId).grounds].some(n => c.grounds.has(n)));
        measure('decoupling',p,match,'未识别出与该芯片共用电源及地网的双脚电容，请对照原理图。',
          '最近的同电源、同地网电容。请核对容值、供电脚功能及回流路径。');
      }
    }
    if (c.crystal) {
      const signals = c.all.filter(signal);
      // A single shared net is insufficient to infer an oscillator pair.
      const links = new Map();
      for (const n of new Set(signals.map(p => p.netName))) {
        for (const id of new Set(chips.get(n)?.map(p => p.componentId)))
          links.set(id,(links.get(id) ?? 0)+1);
      }
      const pairs = [...links].filter(([,count]) => count >= 2);
      for (const p of signals) {
        const match = pairs.length === 1 ? nearest(p,chips.get(p.netName),q => q.componentId === pairs[0][0]) : null;
        measure('crystal',p,match,'未能唯一匹配共用两条时钟网的芯片，请核对晶振引脚。','同一芯片共用两条信号网。请核对实际走线、包地和禁布区。');
      }
    }
    if (c.connector) {
      for (const p of c.all.filter(signal)) {
        const match = nearest(p,protectors.get(p.netName),q => {
          const part = components.get(q.componentId);
          return c.id !== part.id && part.grounds.size && (!c.grounds.size || [...part.grounds].some(n => c.grounds.has(n)));
        });
        measure('esd',p,match,'未识别到同信号网且接地的 ESD / TVS 器件，请核对料号与保护拓扑。',
          '按位号或型号匹配保护器件。请确认信号先经过保护器件并就近接地。');
      }
    }
  }
  const tracks = (scene.tracks ?? []).filter(t => connected(t.netName) && isPower(t.netName) &&
    Number.isFinite(t.widthMm) && t.widthMm > 0 && t.points?.length >= 2 && t.points.every(point));
  for (const [net,lines] of group(tracks,'netName')) {
    const t = lines.reduce((a,b) => a.widthMm <= b.widthMm ? a : b);
    const limitMm = profile.powerWidthMm;
    const narrow = lines.filter(line => line.widthMm < limitMm - 1e-4);
    const editable = narrow.filter(line => ['LINE','POLY'].includes(line.type)).length;
    const xy = t.points[0].map((x,i) => round((x+t.points[1][i])/2));
    record({category:'power', status:narrow.length ? 'review' : 'within', net, measuredMm:round(t.widthMm), limitMm,
      narrow:narrow.length, total:lines.length, editable, anchors:[anchor({...t,xy})],
      note:'共 '+lines.length+' 段，低于目标 '+narrow.length+' 段。请结合电流、铜厚与温升确定线宽。'});
  }
  const total = counts.review+counts.unknown+counts.within;
  const findings = [...buckets.review,...buckets.unknown,...buckets.within].slice(0,maxRows);
  return {profile, counts, byCategory, total, omitted:total-findings.length, findings,
    note:'仅按已识别的位号、网络及 PCB 平面焊盘中心距筛查。距离不代表走线长度，未识别不代表缺件。阈值是可调偏好，不能替代资料核对或 DRC。'};
}
