import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installReadState, readPageState } from '../public/read-state.js';
import { appVersion } from '../../../scripts/runtime-status.mjs';

test('jlcFitReadState returns detached observations without credentials, raw labels or DOM mutations', async t => {
  globalThis.window = {};
  t.after(() => { delete globalThis.window; });
  const secret = 'private-secret';
  const state = {
    ready: true, view: 'workbench', layerIds: [1,2,15,16], stage: 'before', brightnessMode: 'focus',
    label: secret, scenarioId: secret, apiKey: secret, data: { finalStatus: secret, provider: secret },
    result: { candidate: { source_sha256: 'a'.repeat(64) } },
    scene: { summary: { trackCount: 7, padCount: secret }, conflicts: [{ netName: secret }] },
  };
  const shell = { dataset: {} };
  const stage = { dataset: { primCount: '7' } };
  const controller = installReadState(shell, [stage], () => state);
  const before = structuredClone({ shell, stage, state });
  const result = window.jlcFitReadState();
  assert.deepEqual(Object.keys(result).sort(), [
    'version','ready','busy','view','scenarioId','label','boardSha256','stage','activeLayer','brightnessMode',
    'layers','assemblyMode','solderMaskColor','stats','selectionCount','verdict','edaConnected',
  ].sort());
  assert.equal(result.version, appVersion);
  assert.ok(!JSON.stringify(result).includes(secret));
  assert.deepEqual(result.stats, { tracks: 7, pads: 0, vias: 0, components: 0, conflicts: 1, ecoCount: 0 });
  result.stats.tracks = 0;
  result.layers.pop();
  assert.deepEqual(window.jlcFitReadState(), readPageState(state));
  assert.deepEqual({ shell, stage, state }, before);
  await controller.track(async () => {
    await assert.rejects(controller.track(async () => { throw Error('failed'); }));
    assert.ok(window.jlcFitReadState().busy);
    assert.equal(shell.dataset.busy, 'true');
  });
  assert.equal(shell.dataset.busy, 'false');
});

test('stage changes never report the original SHA as a committed revision', () => {
  const beforeSha256 = '1'.repeat(64), afterSha256 = '2'.repeat(64);
  const data = { repair: { beforeSha256, afterSha256 }, ledger: { inputs: { candidateSha256: beforeSha256 } } };
  assert.equal(readPageState({ data, stage: 'after' }).boardSha256, afterSha256);
  assert.equal(readPageState({ data, stage: 'before' }).boardSha256, beforeSha256);
  assert.equal(readPageState({ sha: 'secret', view: 'offline' }).boardSha256, null);
});
