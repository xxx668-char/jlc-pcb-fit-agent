import test from 'node:test';
import assert from 'node:assert/strict';
import { input, samples, track } from '../../../benchmarks/routing-fixtures.mjs';
import { patchElectrical } from '../../core-geometry/src/electrical.js';
import { planCopper } from '../../core-geometry/src/route-plans.js';
import { verifyElectricalReadback } from '../../eda-bridge/src/drc.js';
for (const [mode, text, s] of samples)
  test('strict electrical preview ' + mode, () => {
    const selectedIds = mode === 'pair' ? ['e5', 'e6', 'f0', 'f1'] : track.padIds;
    const r = planCopper(text, { mode, selectedIds, sketch: s });
    assert.ok(r.choices.length, r.reason);
    for (const choice of r.choices) {
      const p = patchElectrical(text, choice.sketch);
      assert.ok(p.applied, p.reason);
      assert.throws(() => verifyElectricalReadback(p, {}));
    }
    const bad =
      mode === 'pair'
        ? { ...s, routes: [s.routes[0], s.routes[0]] }
        : mode === 'fill'
          ? { ...s, net: 'FAKE' }
          : ['follow', 'dangling'].includes(mode)
            ? { ...s, follow: false }
            : { ...s, viaIndex: 0 };
    assert.equal(patchElectrical(text, bad).applied, false);
  });
test('width, variant selection, bypass and rejection', () => {
  const r = planCopper(input, { sketch: track, task: '走线宽 0.35 mm' });
  assert.ok(r.choices.length >= 2);
  assert.equal(r.choices[0].sketch.widthMm, 0.35);
  assert.equal(planCopper(input, { sketch: track, widthMm: -2 }).choices.length, 0);
  const obstacle =
    input +
    '{"type":"LINE","ticket":30,"id":"obs"}||{"layerId":1,"netName":"","width":4,"startX":-105,"startY":-32,"endX":-105,"endY":1}|\n';
  const detour = planCopper(obstacle, { sketch: track });
  assert.ok(
    detour.choices.some((c) => c.label.includes('绕开')),
    JSON.stringify(detour),
  );
});
