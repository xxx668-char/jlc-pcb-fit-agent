import '../packages/ui-dashboard/src/startup-env.js';
import { createDashboardServer } from '../packages/ui-dashboard/src/server.js';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { appVersion, extensionStatus, localModelStatus } from './runtime-status.mjs';

export async function startStudio(args = process.argv.slice(2)) {
  const { values: { port = process.env.PORT || '4173' } } = parseArgs({ args, options: { port: { type: 'string' } } });
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    throw Error('请用 --port 指定 1 至 65535 的整数端口');
  const server = createDashboardServer();
  const [model, ext] = await Promise.all([localModelStatus(), extensionStatus()]);
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(Number(port), '127.0.0.1', resolve));
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw Error('端口 ' + port + ' 已占用，请换用 npm run studio:start -- --port ' + (Number(port) === 4174 ? 4175 : 4174));
    throw error;
  }
  const url = 'http://127.0.0.1:' + server.address().port;
  console.log('工作台 v' + appVersion, url, '· 健康检查', url + '/api/status');
  console.log('仅启动 Web 服务 · 内置免配演示 / DeepSeek / OpenAI 兼容中转站');
  console.log(model.message);
  console.log(ext.message, ext.guidance);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStudio().catch(error => { console.error(error.message); process.exitCode = 1; });
}
