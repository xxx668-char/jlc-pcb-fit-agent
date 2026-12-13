// A repair spans two independent DRC sessions. Keep its queue separate from
// the lease also used by direct opens, exports and document readback.
const sessions = new Set();
const running = new Set();
let stopping = false;
let installed = false;

export function checkRunning() {
  if (stopping) throw Error('后台服务正在退出，已拒绝新操作');
}

function installHooks() {
  if (installed) return;
  installed = true;
  process.on('exit', () => {
    // Node cannot await promises in an exit listener.
    for (const session of sessions) {
      try { session.closeSync(); } catch (e) { console.error('后台会话退出清理失败', e.message); }
    }
  });
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(signal, async () => {
      if (stopping) return;
      stopping = true;
      // Interrupt idle leases too. Wait for in-flight acquisition and rollback
      // before the final synchronous sweep.
      await Promise.allSettled([...sessions].map(s => s.close()));
      await Promise.allSettled([...running]);
      process.exit(code);
    });
  }
}

export function trackSession(session) {
  sessions.add(session);
  return () => sessions.delete(session);
}

export async function tracked(task) {
  installHooks();
  checkRunning();
  const job = Promise.resolve().then(task);
  running.add(job);
  try { return await job; } finally { running.delete(job); }
}

function mutex() {
  let tail = Promise.resolve();
  return async () => {
    checkRunning();
    const previous = tail;
    let unlock;
    tail = new Promise(resolve => { unlock = resolve; });
    await previous;
    if (stopping) { unlock(); checkRunning(); }
    return unlock;
  };
}

const acquireSlot = mutex();
export async function acquireSession() {
  const unlock = await acquireSlot();
  try {
    // A previous destroy may have failed. Do not overlap that session.
    for (const session of sessions) await session.close();
    return unlock;
  } catch (error) {
    unlock();
    throw error;
  }
}
const acquireRepair = mutex();

export async function serializedRepair(task) {
  const unlock = await acquireRepair();
  try { return await tracked(task); } finally { unlock(); }
}
