import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lookup, diagnose, catalog } from '../src/diagnostics.js';
test('local failed edit describes the tool evidence without guessing a dimension',async()=>{
  const {explainStoppedEdit}=await import('../../../scripts/local-qwen.mjs');
  const text=explainStoppedEdit({status:'rolled_back',failedGates:['drc'],gates:{drc:{error:'图页未就绪'}},troubleshooting:[{advice:'重新绑定'}]});
  assert.match(text,/已回滚副本.*图页未就绪.*重新绑定/);
  assert.doesNotMatch(text,/孔径/);
});
test('local knowledge entries point to actual source files', () => {
  const data = catalog();
  assert.ok(data.length >= 12);
  assert.equal(new Set(data.map((r) => r.id)).size, data.length);
  for (const item of data) {
    assert.ok(existsSync(item.source), item.source);
    assert.ok(lookup(item.id).some((r) => r.id === item.id));
  }
  data[0].advice = 'bad';
  assert.notEqual(catalog()[0].advice, 'bad');
});
test('advice cannot override the tool verdict or suppress new connection errors', () => {
  assert.deepEqual(diagnose({ status: 'pass', reason: 'copper' }), []);
  assert.equal(lookup('连线不对')[0].id, 'OPEN');
  const result = {
    status: 'rolled_back',
    failedGates: ['drc'],
    gates: { drc: { addedSignatures: ['Connection Error'] } },
  };
  assert.equal(diagnose(result)[0].id, 'OPEN');
  assert.equal(result.status, 'rolled_back');
  assert.equal(lookup('实际导线不符')[0].id, 'READBACK');
});
