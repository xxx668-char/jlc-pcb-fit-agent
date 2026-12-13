import { lookup } from '../packages/fit-agent/src/diagnostics.js';
import { appVersion, extensionStatus } from './runtime-status.mjs';
const ext = await extensionStatus();
console.log('工作台 v' + appVersion, ext.message, ext.sha256 ?? '');
console.log('构建目录中的扩展包', ext.files.join(', ') || '无');
console.log(ext.guidance);
const query = process.argv.slice(2).join(' ');
const hits = query ? lookup(query) : [];
if (query && !hits.length) console.log('未匹配。先检查最早失败步骤及原始证据。');
for (const item of hits)
  console.log([item.id + ' · ' + item.title, item.advice, item.check, item.source].join('\n') + '\n');
