import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

export const PROVIDERS = Object.freeze(Object.fromEntries([
  ['openai', 'https://api.openai.com/v1', 'OPENAI_API_KEY', 'gpt-4.1-mini'],
  ['deepseek', 'https://api.deepseek.com', 'DEEPSEEK_API_KEY', 'deepseek-chat'],
  ['relay', 'https://api.openai.com/v1', 'RELAY_API_KEY', 'gpt-4.1-mini'],
  ['qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'DASHSCOPE_API_KEY', 'qwen-plus'],
  ['glm', 'https://open.bigmodel.cn/api/paas/v4', 'ZHIPU_API_KEY', 'glm-5.4'],
  ['gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'GEMINI_API_KEY', 'gemini-3.1-flash-lite'],
  ['openrouter', 'https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY', 'openai/gpt-4.1-mini'],
  ['ollama', 'http://localhost:11434/v1', 'OLLAMA_API_KEY', 'qwen3:8b', false],
  ['local-qwen', 'http://127.0.0.1:4184/v1', 'PCB_LOCAL_KEY', 'Qwen2.5-0.5B-Instruct-Q4_K_M', false],
  ['custom', 'http://localhost:8000/v1', 'CUSTOM_API_KEY', 'default', false],
].map(([name, baseUrl, apiKeyEnv, defaultModel, requiresApiKey = true]) =>
  [name, Object.freeze({ baseUrl, apiKeyEnv, defaultModel, requiresApiKey })])));

export class LlmClientError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'LlmClientError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

function normalizeCalls(calls, makeId) {
  if (!Array.isArray(calls)) throw new LlmClientError('INVALID_RESPONSE', 'Expected an array of tool calls');
  const seen = new Set();
  return calls.map((call, index) => {
    const name = call?.function?.name ?? call?.name;
    if (typeof name !== 'string' || !name.trim() || (call.type && call.type !== 'function')) {
      throw new LlmClientError('INVALID_RESPONSE', 'Expected a named function tool call');
    }
    const id = call.id ?? makeId(index);
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) {
      throw new LlmClientError('INVALID_RESPONSE', 'Expected a unique ID for each tool call');
    }
    seen.add(id);
    const input = call.function ? call.function.arguments : call.argumentsJson ?? call.arguments ?? {};
    const argumentsJson = typeof input === 'string' ? (input.trim() ? input : '{}') : JSON.stringify(input ?? {});
    let args;
    try {
      args = JSON.parse(argumentsJson);
    } catch {
      throw new LlmClientError('INVALID_TOOL_ARGUMENTS', 'Invalid JSON arguments for tool');
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new LlmClientError('INVALID_TOOL_ARGUMENTS', 'Tool arguments must be a JSON object');
    }
    return { id, name, argumentsJson, arguments: args };
  });
}

function normalizeResponse(raw, meta, makeId) {
  const message = raw?.choices?.[0]?.message;
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new LlmClientError('INVALID_RESPONSE', 'Chat response has no assistant message');
  }
  const content = Array.isArray(message.content)
    ? message.content.map(part => typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '').join('')
    : message.content ?? '';
  if (typeof content !== 'string') throw new LlmClientError('INVALID_RESPONSE', 'Invalid assistant message content');
  return {
    content,
    toolCalls: normalizeCalls(message.tool_calls ?? [], makeId),
    usage: raw.usage ?? null,
    raw,
    model: typeof raw.model === 'string' && raw.model ? raw.model : meta.model,
    provider: meta.provider,
  };
}

function endpointUrl(baseUrl, resource) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError('baseUrl must be an HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new TypeError('baseUrl must be an HTTP(S) URL without credentials or a fragment');
  }
  const root = url.pathname.replace(/\/+$/, '') || '/v1';
  url.pathname = root.replace(/\/(chat\/completions|models)$/, '') + '/' + resource;
  return url.href;
}

export function createLlmClient({
  provider = 'openai', model, baseUrl, apiKey, fetchImpl = globalThis.fetch, timeoutMs = 60000,
} = {}) {
  if (!Object.hasOwn(PROVIDERS, provider)) throw new Error('Unsupported LLM provider');
  const preset = PROVIDERS[provider];
  const meta = { provider, model: model ?? preset.defaultModel };
  const endpoint = endpointUrl(baseUrl ?? preset.baseUrl, 'chat/completions');
  // Never forward a server-side credential to a caller-supplied relay.
  const trusted = new URL(endpoint).origin === new URL(preset.baseUrl).origin;
  const key = (apiKey ?? (trusted ? process.env[preset.apiKeyEnv] : undefined))?.trim();
  if (preset.requiresApiKey && !key) throw new LlmClientError('AUTH_ERROR','Configure ' + preset.apiKeyEnv + ' for ' + provider);
  if (typeof meta.model !== 'string' || !meta.model.trim()) throw new TypeError('model must be a nonempty string');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw new RangeError('timeoutMs must be a positive integer up to 2147483647');
  }
  const headers = { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) };

  const redact = text => (key ? text.replaceAll(key, '[redacted]').replaceAll(encodeURIComponent(key),'[redacted]') : text)
    .replace(/Bearer\s+\S+|\bsk-[\w-]+/gi,'[redacted]')
    .replace(/((?:api[_ -]?key|token|authorization)\s*[:=]\s*)\S+/gi,'$1[redacted]');

  function upstreamError(status, payload) {
    const detail = typeof payload === 'string' ? payload : payload?.message;
    const message = typeof detail === 'string' ? redact(detail).slice(0,500) : '';
    const hint = [payload?.code, payload?.type, message].filter(x => typeof x === 'string').join(' ');
    const code = status === 401 || status === 403 || /invalid.api.key|unauthorized/i.test(hint) ? 'AUTH_ERROR'
      : status === 429 || /rate.limit/i.test(hint) ? 'RATE_LIMIT'
      : status === 408 ? 'TIMEOUT'
      : /tools?|function.call/i.test(hint) && /unsupported|not.support|not allowed|unknown|unrecognized|不支持/i.test(hint) ? 'TOOL_CALL_UNSUPPORTED'
      : /model.{0,60}(not.found|not.exist|unavailable|unknown|unsupported)|unknown.model|invalid.model|模型不存在/i.test(hint)
        || (status === 404 && /model|模型/i.test(hint)) ? 'MODEL_NOT_FOUND'
      : [502,503,504].includes(status) ? 'NETWORK_ERROR' : 'HTTP_ERROR';
    return new LlmClientError(code, provider+' HTTP '+status+(message ? ' · '+message : ''), status >= 400 ? status : 502);
  }

  async function send(url, body, signal, idempotent = true) {
    const deadline = new AbortController();
    const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(),timeoutMs);
    const abortError = () => deadline.signal.aborted
      ? new LlmClientError('TIMEOUT','LLM request timed out after '+timeoutMs+' ms')
      : new DOMException('LLM request cancelled','AbortError');
    let onAbort;
    const aborted = new Promise((_,reject) => {
      onAbort = () => reject(abortError());
      combined.addEventListener('abort',onAbort,{once:true});
    });
    async function request() {
      const options = { method:body ? 'POST' : 'GET', headers, signal:combined, redirect:'error',
        ...(body ? {body:JSON.stringify(body)} : {}) };
      for (let attempt=0; ; attempt++) {
        if (combined.aborted) throw abortError();
        let response;
        try { response = await fetchImpl(url, options); }
        catch { throw new LlmClientError('NETWORK_ERROR','Could not reach the '+provider+' endpoint'); }
        let raw;
        try { raw = await response.json(); }
        catch {
          if (response.ok) throw new LlmClientError('INVALID_RESPONSE',provider+' response is not valid JSON');
        }
        if (response.ok && !raw?.error) return raw;
        const error = upstreamError(response.status,raw?.error ?? raw);
        if (idempotent !== true || attempt || ![429,502,503,504].includes(response.status)) throw error;
        const retry = response.headers?.get?.('retry-after');
        const ms = retry == null ? 200 : Number.isFinite(Number(retry)) ? Number(retry)*1000 : Date.parse(retry)-Date.now();
        // Never retry earlier than an explicit long server cooldown.
        if (ms > 1500) throw error;
        await delay(Math.max(25,Number.isFinite(ms) ? ms : 200),undefined,{signal:combined});
      }
    }
    try {
      return await Promise.race([request(),aborted]);
    } finally {
      clearTimeout(timer);
      combined.removeEventListener('abort',onAbort);
    }
  }

  async function chat({ messages, tools, signal, idempotent = !tools?.length }) {
    // Retry only explicit transient HTTP rejections, never tool execution or ambiguous transport failures.
    const raw = await send(endpoint, { model:meta.model, messages, ...(tools?.length ? {tools} : {}) }, signal, idempotent);
    const result = normalizeResponse(raw,meta,() => 'call_'+randomUUID());
    for (const call of result.toolCalls) {
      const schema = tools?.find(tool => tool.function?.name === call.name)?.function?.parameters;
      if (schema?.required?.some(k => !Object.hasOwn(call.arguments,k))) {
        throw new LlmClientError('INVALID_TOOL_ARGUMENTS','Missing required tool arguments');
      }
    }
    return result;
  }
  return {
    ...meta, chat,
    async testConnection({ signal } = {}) {
      const result = await chat({ signal, messages: [{ role: 'user', content: 'Reply only OK.' }] });
      if (!result.content.trim()) throw new LlmClientError('INVALID_RESPONSE', 'Empty assistant reply');
      return { ok: true, provider, model: redact(result.model) };
    },
    async listModels({ signal } = {}) {
      const raw = await send(endpointUrl(baseUrl ?? preset.baseUrl, 'models'), undefined, signal);
      const items = Array.isArray(raw) ? raw : raw?.data ?? raw?.models;
      if (!Array.isArray(items)) throw new LlmClientError('INVALID_RESPONSE', 'Invalid models list');
      const ids = items.map((item) => typeof item === 'string' ? item : item?.id ?? item?.name)
        .filter((id) => typeof id === 'string' && id.trim()).map((id) => redact(id.trim()));
      if (items.length && !ids.length) throw new LlmClientError('INVALID_RESPONSE', 'Missing model IDs');
      return [...new Set(ids)];
    },
  };
}

export function createMockLlmClient(scriptedTurns, meta = {}) {
  if (!Array.isArray(scriptedTurns)) throw new TypeError('scriptedTurns must be an array');
  const identity = { provider: meta.provider ?? 'mock', model: meta.model ?? 'mock-scripted-v1' };
  let next = 0;
  return {
    ...identity,
    async chat(request) {
      const index = next++;
      if (index >= scriptedTurns.length) throw new Error('The scripted LLM has no turn at index ' + index);
      const scripted = scriptedTurns[index];
      const turn = typeof scripted === 'function' ? await scripted(request) : scripted;
      if (turn instanceof Error) throw turn;
      const raw = turn?.choices ? turn : {
        choices: [{ message: { content: turn?.content ?? '', tool_calls: turn?.toolCalls ?? turn?.tool_calls ?? [],
          ...(turn?.reasoning_content != null ? { reasoning_content: turn.reasoning_content } : {}) } }],
        usage: turn?.usage,
        model: turn?.model,
      };
      const response = normalizeResponse(raw, identity, (call) => `mock_${index}_${call}`);
      if (turn?.raw !== undefined) response.raw = turn.raw;
      return response;
    },
  };
}
