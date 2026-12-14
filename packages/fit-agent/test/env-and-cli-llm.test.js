import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { CLI_PROVIDER_MODELS, createCliLlmClient, detectCliBinary } from '../src/cli-llm-client.js';
import { loadDotEnv, createLlmClient, LlmClientError, PROVIDERS } from '../src/index.js';

test('.env ignores invalid keys, preserves nonempty variables and reports only loaded names', async t => {
  const tmp = path.resolve(import.meta.dirname, '../../../tmp');
  await mkdir(tmp, { recursive: true });
  const rootDir = await mkdtemp(path.join(tmp, 'dotenv-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const filename = path.join(rootDir, '.env');
  const env = { KEEP: 'preset', EMPTY: '  ' };
  assert.deepEqual(loadDotEnv({ rootDir, env }), { loaded: false, path: filename, keys: [] });
  await writeFile(filename, [
    '\uFEFFexport TOKEN = "a=b#c\\n\\r\\t" # note', '# comment', '', ' BAD-NAME=bad', '1num=bad', '=value',
    'KEEP=overwritten', 'BLANK=', 'NOEQUALS', 'EMPTY= left=right  # inline', "RAW='\\t # text '", 'TOKEN=second',
    'JLC_AGENT_PRESET_TEST=shadow', 'JLC_AGENT_LOAD_TEST=unique-test-value',
  ].join('\r\n'));
  const keys = ['TOKEN', 'BLANK', 'EMPTY', 'RAW', 'JLC_AGENT_PRESET_TEST', 'JLC_AGENT_LOAD_TEST'];
  const result = loadDotEnv({ rootDir, env });
  assert.deepEqual(result, { loaded: true, path: filename, keys });
  assert.equal(env.TOKEN, 'a=b#c\n\r\t');
  assert.equal(env.EMPTY, 'left=right');
  assert.equal(env.RAW, '\\t # text ');
  assert.equal(env.KEEP, 'preset');
  assert.equal(env.BLANK, '');
  assert.doesNotMatch(JSON.stringify(result), /unique-test-value|preset|shadow/);
  const previous = { ...process.env };
  try {
    process.env.JLC_AGENT_PRESET_TEST = 'keep';
    process.env.JLC_AGENT_LOAD_TEST = '';
    loadDotEnv({ rootDir });
    assert.equal(process.env.JLC_AGENT_PRESET_TEST, 'keep');
    assert.equal(process.env.JLC_AGENT_LOAD_TEST, 'unique-test-value');
  } finally {
    for (const key of keys) {
      if (Object.hasOwn(previous, key)) process.env[key] = previous[key];
      else delete process.env[key];
    }
  }
});

test('relay uses only its configured origin for the environment credential', async () => {
  const { RELAY_BASE_URL, RELAY_API_KEY } = process.env;
  try {
    process.env.RELAY_BASE_URL = 'https://relay.example/v1';
    process.env.RELAY_API_KEY = 'fixture';
    const calls = [];
    const fetchImpl = async (url, options) => {
      calls.push([url, options.headers.Authorization]);
      return Response.json({ data: ['model-id', 'fixture'] });
    };
    const client = createLlmClient({ provider: 'relay', fetchImpl });
    assert.deepEqual(await client.listModels(), ['model-id', '[redacted]']);
    assert.deepEqual(calls, [['https://relay.example/v1/models', 'Bearer fixture']]);
    assert.throws(() => createLlmClient({ provider: 'relay', fetchImpl, baseUrl: 'https://other.example' }),
      { code: 'AUTH_ERROR' });
  } finally {
    for (const [key, value] of Object.entries({ RELAY_BASE_URL, RELAY_API_KEY })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('CLI detection prefers explicit paths, native Codex, exe and cmd over PowerShell shims', () => {
  const local = path.join('local', 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
  const env = { LOCALAPPDATA: 'local', CODEX_CLI_PATH: 'override', GEMINI_CLI_PATH: 'custom' };
  const opts = { env, platform: 'win32', existsSyncFn: () => true, whichFn: () => ['other.exe'] };
  assert.equal(detectCliBinary('codex-cli', opts).executable, 'override');
  assert.equal(detectCliBinary('gemini-cli', opts).executable, 'custom');
  assert.equal(detectCliBinary('codex-cli', { ...opts, existsSyncFn: p => p === local }).executable, local);
  const mock = whichFn => ({ ...opts, existsSyncFn: () => false, whichFn });
  assert.equal(detectCliBinary('codex-cli', mock(() => 'a.ps1\r\nb.cmd\r\nc.exe')).executable, 'c.exe');
  assert.equal(detectCliBinary('gemini-cli', mock(n => n === 'gemini.cmd' ? 'b.cmd' : 'a.ps1')).executable, 'b.cmd');
  assert.equal(detectCliBinary('gemini-cli', { ...mock(() => '/bin/gemini'), platform: 'linux' }).executable, '/bin/gemini');
  for (const id of Object.keys(CLI_PROVIDER_MODELS)) {
    const info = detectCliBinary(id, mock(() => { throw Error('missing'); }));
    assert.equal(info.executable, null);
    assert.equal(info.available, false);
    assert.match(info.installHint, id === 'codex-cli' ? /codex login/ : /@google\/gemini-cli/);
  }
  assert.throws(() => detectCliBinary('custom'), /Unsupported/);
});

const tools = [{ type: 'function', function: { name: 'find', description: 'look up pad', parameters: {
  type: 'object', properties: { id: { type: 'string' } }, required: ['id'],
} } }];
const messages = [{ role: 'system', content: 'system' }, { role: 'user', content: 'check' },
  { role: 'assistant', content: null, tool_calls: [{ id: 'first', type: 'function', function: { name: 'find', arguments: '{"id":"pad"}' } }] },
  { role: 'tool', tool_call_id: 'first', content: 'found' }];
const reply = '{"content":"OK","toolCalls":[]}';

function processStub(stdout = reply, { code = 0, stderr = '', hang = false } = {}) {
  const calls = [];
  const spawnImpl = (bin, args, options) => {
    const child = new EventEmitter();
    const record = { bin, args, options, prompt: '', killed: false };
    calls.push(record);
    child.kill = () => { record.killed = true; child.emit('close', null); };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.on('data', chunk => { record.prompt += chunk; });
    child.stdin.once('end', () => {
      if (hang) return;
      child.stdout.end(stdout);
      child.stderr.end(stderr);
      setImmediate(() => child.emit('close', code));
    });
    return child;
  };
  return { calls, spawnImpl, executable: 'fixture.exe' };
}

for (const provider of Object.keys(CLI_PROVIDER_MODELS)) {
  test(provider + ' sends history and schemas by stdin, validates tool JSON and runs a connection probe', async () => {
    const call = '{"content":"","toolCalls":[{"name":"find","arguments":{"id":"pad"}}]}';
    const md = String.fromCharCode(96).repeat(3);
    const stdout = provider === 'codex-cli' ? call : md + 'json\n' + call + '\n' + md;
    const stub = processStub(stdout);
    const client = createLlmClient({ provider, ...stub, env: { OPENAI_API_KEY: 'never-forward', GEMINI_API_KEY: 'no' } });
    const models = await client.listModels();
    assert.deepEqual(models, CLI_PROVIDER_MODELS[provider]);
    models.pop();
    assert.equal((await client.listModels()).length, 4);
    assert.equal(stub.calls.length, 0);
    const result = await client.chat({ messages, tools });
    assert.equal(result.provider, provider);
    assert.equal(result.model, PROVIDERS[provider].defaultModel);
    assert.equal(result.usage, null);
    assert.deepEqual(result.raw, { stdout, assistantText: call });
    assert.equal(result.toolCalls.length, 1);
    const [found] = result.toolCalls;
    assert.ok(found.id);
    assert.deepEqual(found, { id: found.id, name: 'find', arguments: { id: 'pad' }, argumentsJson: '{"id":"pad"}' });
    const [{ options, args, prompt }] = stub.calls;
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    assert.equal(options.env.GEMINI_API_KEY, undefined);
    assert.match(prompt, /Do NOT execute shell commands/);
    assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)), { messages, tools });
    assert.ok(!args.join(' ').includes('look up pad'));
    assert.equal(args[args.indexOf('-m') + 1], client.model);
    if (provider === 'codex-cli') {
      assert.equal(args[0], 'exec');
      assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
      assert.ok(args.includes('--ephemeral') && args.includes('shell_tool') && args.includes('unified_exec'));
      assert.ok(args.includes('model_reasoning_effort="medium"'));
      assert.equal(args.at(-1), '-');
    } else {
      assert.equal(args[args.indexOf('--output-format') + 1], 'text');
      assert.ok(args.includes('--admin-policy'));
    }
    const ok = processStub('banner\n' + reply + '\n');
    const direct = createCliLlmClient({ provider, model: 'test', ...ok });
    assert.equal((await direct.chat({ messages })).content, 'OK');
    assert.deepEqual(await direct.testConnection(), { ok: true, provider, model: 'test' });
    assert.match(ok.calls[1].prompt, /Reply with JSON/);
  });
}

test('missing CLI remains listable and reports actionable 502 on chat or connection test', async () => {
  for (const provider of Object.keys(CLI_PROVIDER_MODELS)) {
    const client = createLlmClient({ provider, env: {} });
    assert.deepEqual(await client.listModels(), CLI_PROVIDER_MODELS[provider]);
    await assert.rejects(client.testConnection(), { code: 'CLI_NOT_FOUND', status: 502 });
    await assert.rejects(client.chat({ messages }), { code: 'CLI_NOT_FOUND' });
  }
});

test('malformed CLI replies, unknown tools, duplicate calls and missing arguments fail closed', async () => {
  const chat = stdout => createLlmClient({ provider: 'codex-cli', ...processStub(stdout) }).chat({ messages, tools });
  for (const output of ['{}', 'not JSON', reply + reply, '[' + reply + ']', '{"content":1,"toolCalls":[]}',
    '{"content":"","toolCalls":[{"name":"shell","arguments":{}}]}',
    '{"content":"","toolCalls":[{"id":"x","name":"find"},{"id":"x","name":"find"}]}']) {
    await assert.rejects(chat(output), { code: 'INVALID_RESPONSE' });
  }
  for (const args of [{}, [], 'bad-json', 1]) {
    await assert.rejects(chat(JSON.stringify({ content: '', toolCalls: [{ name: 'find', arguments: args }] })),
      { code: 'INVALID_TOOL_ARGUMENTS' });
  }
});

test('CLI errors expose only safe diagnostics, including failed spawn', async () => {
  for (const [detail, code] of [['login required', 'AUTH_ERROR'], ['HTTP 429 rate limited', 'RATE_LIMIT'], ['bad exit', 'HTTP_ERROR']]) {
    const stub = processStub('private-token', { code: 1, stderr: detail + ' Bearer private-token' });
    const client = createLlmClient({ provider: 'gemini-cli', ...stub });
    await assert.rejects(client.testConnection(), e => e instanceof LlmClientError && e.code === code && !e.message.includes('private-token'));
  }
  const client = createLlmClient({ provider: 'codex-cli', executable: 'missing', spawnImpl() {
    throw Object.assign(Error('private-token'), { code: 'ENOENT' });
  } });
  await assert.rejects(client.testConnection(), { code: 'CLI_NOT_FOUND' });
  for (const opts of [{ provider: 'custom' }, { model: '' }, { model: '-x' }, { model: 'm&echo' }, { timeoutMs: 0 }, { timeoutMs: 1.5 }])
    assert.throws(() => createCliLlmClient({ provider: 'codex-cli', model: 'm', ...opts }));
});

test('abort and timeout kill the child, pre-abort does not spawn', async () => {
  const stub = processStub('', { hang: true });
  const client = createLlmClient({ provider: 'codex-cli', ...stub, timeoutMs: 20 });
  const controller = new AbortController();
  const pending = client.testConnection({ signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(client.testConnection({ signal: controller.signal }), { name: 'AbortError' });
  await assert.rejects(client.testConnection(), { code: 'TIMEOUT' });
  assert.deepEqual(stub.calls.map(c => c.killed), [true, true]);
});
