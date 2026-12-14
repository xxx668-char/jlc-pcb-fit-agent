import { once } from 'node:events';
import path from 'node:path';
import { createDashboardServer, ensureWorkRoot } from '../packages/ui-dashboard/src/server.js';
import { createRepairStore } from '../packages/ui-dashboard/src/repairs.js';

const host = '127.0.0.1';

async function listen(server, port) {
  server.listen(port, host);
  await once(server, 'listening');
}

export async function startDesktopBackend({
  preferredPort = Number(process.env.JLC_DESKTOP_PORT || 4173), workRoot, quietDelivery,
} = {}) {
  if (!Number.isInteger(preferredPort) || preferredPort < 0 || preferredPort > 65535) {
    throw new RangeError('Invalid desktop port');
  }
  let server;
  if (workRoot) {
    workRoot = path.resolve(workRoot);
    const tmp = path.join(workRoot, 'tmp');
    const output = path.join(workRoot, 'repairs');
    await ensureWorkRoot(workRoot);
    await ensureWorkRoot(tmp);
    await ensureWorkRoot(output);
    server = createDashboardServer({ workRoot: tmp, repairs: createRepairStore(output), quietDelivery });
  } else {
    server = createDashboardServer({ quietDelivery });
  }

  let closing;
  function close() {
    return closing ??= new Promise((resolve, reject) => {
      // Give active clients a chance to finish, but bound incomplete HTTP requests.
      const timer = setTimeout(() => server.closeAllConnections(), 3000);
      server.close(error => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(server.waitForIdle());
      });
      server.closeIdleConnections();
    });
  }

  try {
    await listen(server, preferredPort);
  } catch (error) {
    if (error.code !== 'EADDRINUSE' || !preferredPort) throw error;
    // The embedded panel also knows this second loopback port when an older
    // desktop already owns the default one. Explicit custom ports stay custom.
    try { await listen(server, preferredPort === 4173 ? 4174 : 0); }
    catch (fallback) {
      if (fallback.code !== 'EADDRINUSE') throw fallback;
      await listen(server, 0);
    }
  }
  const { port } = server.address();
  const origin = `http://${host}:${port}`;
  try {
    const status = await fetch(origin + '/api/status', {
      signal: AbortSignal.timeout(20000), redirect: 'error', headers: { Connection: 'close' },
    });
    if (status.status !== 200 || (await status.json()).ok !== true) {
      throw new Error('Desktop backend failed its status check');
    }
    return { server, port, url: origin + '/', origin, workRoot, close };
  } catch (error) {
    await close();
    throw error;
  }
}
