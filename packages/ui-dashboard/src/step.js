import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import occt from 'occt-import-js';

if (!isMainThread && workerData?.kind === 'fit-step') {
  const engine = await occt();
  const result = engine.ReadStepFile(workerData.bytes, {
    linearUnit: 'millimeter',
    linearDeflectionType: 'absolute_value',
    linearDeflection: 0.03,
    angularDeflection: 0.35,
  });
  if (!result.success || !result.meshes.length) throw Error('STEP 没有可显示的曲面');
  const count = result.meshes.reduce((n, m) => n + m.index.array.length, 0);
  if (!count || count % 3 || count > 3000000) throw Error('请先简化 STEP 到 100 万面以内');
  const data = new Float32Array(count * 3);
  let at = 0;
  for (const m of result.meshes)
    for (const id of m.index.array)
      for (let i = 0; i < 3; i++) {
        const v = m.attributes.position.array[id * 3 + i];
        if (!Number.isFinite(v) || Math.abs(v) > 1000000) throw Error('STEP 尺寸异常');
        data[at++] = v;
      }
  parentPort.postMessage(data.buffer, [data.buffer]);
}
const pending = [];
let active = 0;
export async function stepMesh(req) {
  if (active >= 2) await new Promise(resolve => pending.push(resolve));
  else active++;
  try {
    const chunks = [];
    let n = 0;
    for await (const chunk of req) {
      n += chunk.length;
      if (n > 24 * 1024 * 1024) throw Error('STEP 文件超过 24 MB');
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (!bytes.subarray(0, 256).toString().includes('ISO-10303-21')) throw Error('请提供有效的 STEP 文件');
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { kind: 'fit-step', bytes },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        worker.once('message', (buf) => resolve(Buffer.from(buf)));
        worker.once('error', reject);
        worker.once('exit', () => reject(Error('STEP 转换异常')));
        timer = setTimeout(() => reject(Error('STEP 转换超时')), 45000);
      });
    } finally {
      clearTimeout(timer);
      await worker.terminate();
    }
  } finally {
    if (pending.length) pending.shift()();
    else active--;
  }
}
