import { lookup } from '../packages/fit-agent/src/diagnostics.js';
const query = process.argv.slice(2).join(' ');
const hits = lookup(query);
if (!hits.length) console.log('未匹配。先检查最早失败步骤及原始证据。');
for (const item of hits)
  console.log([item.id + ' · ' + item.title, item.advice, item.check, item.source].join('\n') + '\n');
