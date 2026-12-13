import { readPatchDocument } from '../../../core-geometry/src/epcb2.js';
import { extractPcbScene } from '../../../core-geometry/src/pcb-scene.js';

export function reviewBoard(text, { catalog = [], quantity = 1, heightLimit } = {}) {
  if (
    !Number.isSafeInteger(quantity) ||
    quantity < 1 ||
    quantity > 100000 ||
    !Array.isArray(catalog) ||
    catalog.length > 5000
  )
    throw Error('请核对数量和物料表');
  const { board } = readPatchDocument(text);
  const scene = extractPcbScene(text, { full: true });
  const warnings = [],
    items = [],
    counts = new Map();
  const attrs = new Map();
  for (const { data: d, type } of board.entries)
    if (type === 'ATTR') {
      if (!attrs.has(d.parentId)) attrs.set(d.parentId, new Map());
      attrs.get(d.parentId).set(d.key, d.value);
    }
  for (const p of scene.components) {
    const a = attrs.get(p.id);
    const code =
      ['Supplier Part', 'Supplier Part Number', 'LCSC Part', '立创商城编号']
        .map((k) => a?.get(k))
        .find((x) => /^C\d+$/.test(x ?? '')) ?? null;
    const footprint = a?.get('Footprint') ?? null;
    const value = a?.get('Value') ?? a?.get('Name') ?? null;
    const ref = p.designator || p.id;
    if (!code) warnings.push(ref + ' 缺商城编号');
    const key = JSON.stringify([code, value, footprint]);
    if (!counts.has(key)) counts.set(key, { code, value, footprint, refs: [] });
    counts.get(key).refs.push(ref);
  }
  const num = (x) => (Number.isFinite(x) && x >= 0 ? x : null);
  for (const row of counts.values()) {
    const info = row.code && catalog.find((r) => r.code === row.code);
    const needed = quantity * row.refs.length;
    const unitPrice = num(info?.price),
      stock = num(info?.stock),
      height = num(info?.heightMm);
    const alternates = info?.equivalentGroup
      ? catalog
          .filter(
            (r) =>
              r.code !== row.code &&
              r.equivalentGroup === info.equivalentGroup &&
              r.package === info.package &&
              r.package &&
              r.stock >= needed,
          )
          .map((r) => r.code)
      : [];
    const label = row.code ?? row.refs.join(',');
    if (stock != null && stock < needed) warnings.push(label + ' 库存不足');
    if (heightLimit != null && (height == null || height > heightLimit))
      warnings.push(label + (height == null ? ' 缺高度' : ' 超过限高'));
    items.push({
      ...row,
      needed,
      unitPrice,
      currency: info?.currency ?? null,
      stock,
      height,
      alternates,
      subtotal: unitPrice === null ? null : +(needed * unitPrice).toFixed(6),
    });
  }
  const min = (values) => (values.length ? values.reduce((a, b) => Math.min(a, b)) : null);
  const width = min(scene.tracks.map((t) => t.widthMm).filter((x) => x > 0));
  const drill = min([...scene.pads, ...scene.vias].map((p) => p.holeMm).filter((x) => x > 0));
  if (!scene.outlines.length) warnings.push('缺少板框');
  if (width !== null && width < 0.15) warnings.push('线宽低于项目预警值 0.15 mm');
  if (drill !== null && drill < 0.3) warnings.push('孔径低于项目预警值 0.30 mm');
  return {
    items,
    warnings,
    minimumTrackMm: width,
    minimumHoleMm: drill,
    note: '本地制造预检。报价取自导入清单，替代料须复核电气、封装与引脚，未提交订单。',
  };
}
export async function quoteFromLcsc(signedUrl, request = fetch) {
  const url = new URL(signedUrl);
  const match = url.pathname.match(/^\/rest\/wmsc2agent\/product\/info\/(C\d+)$/);
  if (
    url.origin !== 'https://ips.lcsc.com' ||
    url.username ||
    url.password ||
    !match ||
    !['signature', 'timestamp', 'nonce', 'key'].every((k) => url.searchParams.get(k))
  )
    throw Error('需要立创商城官方单个料号详情签名地址');
  const res = await request(url, { redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw Error('商城查询未成功 ' + res.status);
  const data = await res.json();
  const part = data.result ?? data.data;
  if (!part || typeof part !== 'object' || (part.lcsc_part_number && part.lcsc_part_number !== match[1]))
    throw Error('未返回对应料号，请检查签名');
  const stock = part.stock ?? part.stock_number ?? part.stockNumber;
  const price = part.unit_price ?? part.price ?? part.productPriceList?.[0]?.productPrice;
  const currency = part.currency ?? url.searchParams.get('currency');
  if (!Number.isFinite(stock) || !Number.isFinite(price) || !currency)
    throw Error('缺少可核对的库存、单价或币种，请导入清单');
  return { code: match[1], stock, price, currency, at: new Date().toISOString() };
}
export const reviewTool = (text) => (register) =>
  register({
    name: 'review_pcb_bom',
    description: 'Review saved PCB BOM and manufacturing hints without uploading the board',
    parameters: { type: 'object', properties: {} },
    execute: () => reviewBoard(text),
  });
