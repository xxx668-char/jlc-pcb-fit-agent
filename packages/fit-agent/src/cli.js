#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { resolvedPath, writeOutputJson } from './evidence.js';
import { PROVIDERS, createLlmClient, detectCliBinary, loadDotEnv, runFitAgent } from './index.js';

loadDotEnv();

const required = ['task', 'old', 'new-project', 'stl', 'rules'];
const optional = ['new-pcb', 'provider', 'model', 'base-url', 'work-dir', 'out-trace'];
const usage = 'run --task <text> --old <path> --new-project <dir> --stl <path> --rules <json>'
  + ' [--new-pcb <member>] [--provider <name>] [--model <name>] [--base-url <url>]'
  + ' [--work-dir <dir>] [--out-trace <json>] [--live-drc]\nproviders';

export async function runCli(argv) {
  const [command, ...args] = argv;
  if (command === 'providers' && !args.length) return {
    ok: true,
    providers: Object.entries(PROVIDERS).map(([provider, preset]) => ({
      provider, ...preset, configured: preset.transport === 'cli' ? detectCliBinary(provider).available
        : !preset.requiresApiKey || Boolean(preset.apiKeyEnv && process.env[preset.apiKeyEnv]?.trim()),
    })),
  };
  if (command === '--help' || command === 'help') return { ok: true, usage };
  if (command !== 'run') throw new Error('Expected run or providers. ' + usage);
  const { values } = parseArgs({
    args,
    options: { ...Object.fromEntries([...required, ...optional].map((flag) => [flag, { type: 'string' }])),
      'live-drc': { type: 'boolean' } },
  });
  for (const name of required) if (!values[name]?.trim()) throw new Error('Missing required option --' + name);
  const options = {
    task: values.task, oldPath: values.old, newProjectDir: values['new-project'], newPcbMember: values['new-pcb'],
    stlPath: values.stl, rulesPath: values.rules, workDir: values['work-dir'], runLiveDrc: values['live-drc'] ?? false,
  };
  const tracePath = values['out-trace'] && path.resolve(values['out-trace']);
  const canonicalTrace = tracePath && path.join(await resolvedPath(path.dirname(tracePath)), path.basename(tracePath));
  const canonicalWork = options.workDir && await resolvedPath(options.workDir);
  const sameOutput = (name) => canonicalTrace && canonicalWork && path.relative(canonicalTrace, path.join(canonicalWork, name)) === '';
  if (sameOutput('report.html') || sameOutput('report.json')) throw new Error('--out-trace must have a separate output path');
  const result = await runFitAgent({
    ...options, llmClient: createLlmClient({ provider: values.provider, model: values.model, baseUrl: values['base-url'] }),
  });
  if (tracePath && (!sameOutput('agent-trace.json') || !result.evidenceFiles)) {
    await writeOutputJson(tracePath, {
      schema: 'jlc-pcb-fit-agent-trace/v1', finalStatus: result.finalStatus, ...result.ledger,
    }, options);
  }
  return result;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await runCli(process.argv.slice(2));
    if (!result.ok) process.exitCode = 1;
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.exitCode = 1;
    process.stdout.write(JSON.stringify({ ok: false, error: error.message }) + '\n');
  }
}
