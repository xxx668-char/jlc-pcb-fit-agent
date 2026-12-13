import test from 'node:test';
import assert from 'node:assert/strict';
import { input } from '../../../benchmarks/routing-fixtures.mjs';
import { reviewBoard, quoteFromLcsc } from '../../fit-agent/src/ecosystem/production.js';
test('stock, heights, quantity and approved groups require explicit inputs', () => {
  const raw =
    input +
    '{"type":"ATTR","id":"order","ticket":21}||{"parentId":"ac11000000000001","key":"Supplier Part","value":"C101"}|\n';
  const a = reviewBoard(raw, {
    quantity: 5,
    heightLimit: 2,
    catalog: [
      {
        code: 'C101',
        price: 1.3,
        currency: 'CNY',
        stock: 3,
        heightMm: 4,
        package: '0603',
        equivalentGroup: 'A',
      },
      { code: 'C102', stock: 20, package: '0603', equivalentGroup: 'A' },
      { code: 'C103', stock: 20, package: '0805', equivalentGroup: 'A' },
    ],
  });
  assert.equal(a.items[0].subtotal, 6.5);
  assert.deepEqual(a.items[0].alternates, ['C102']);
  assert.match(a.warnings.join(), /库存不足.*限高/);
  assert.equal(reviewBoard(input).items[0].stock, null);
});
test('LCSC can only receive explicitly signed single part queries', async () => {
  let calls = 0;
  const request = async () => {
    calls++;
    return Response.json({ result: { lcsc_part_number: 'C110', price: 0.2, currency: 'CNY', stock: 296 } });
  };
  const url =
    'https://ips.lcsc.com/rest/wmsc2agent/product/info/C110?key=demo&nonce=N&signature=S&timestamp=1';
  await assert.rejects(quoteFromLcsc(url.replace('ips.lcsc.com', 'example.com'), request));
  await assert.rejects(quoteFromLcsc(url.split('?')[0], request));
  assert.equal((await quoteFromLcsc(url, request)).stock, 296);
  assert.equal(calls, 1);
});
