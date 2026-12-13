import { createDashboardServer } from '../packages/ui-dashboard/src/server.js';
import { startLocalModel } from './local-qwen.mjs';

const server = createDashboardServer();
const model = await startLocalModel();
try {
  await new Promise((resolve, reject) => server.once('error', reject).listen(4173, '127.0.0.1', resolve));
  console.log('画板 http://127.0.0.1:4173 · 本机 Qwen', model.baseUrl);
} catch (e) {
  await model.close();
  throw e;
}
process.once('SIGINT', async () => {
  server.close();
  await model.close();
});
