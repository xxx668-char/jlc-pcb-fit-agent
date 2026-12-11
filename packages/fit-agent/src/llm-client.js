import { randomUUID } from 'node:crypto';

export const PROVIDERS = Object.freeze(Object.fromEntries([
  ['openai', 'https://api.openai.com/v1', 'OPENAI_API_KEY', 'gpt-4.1-mini'],
  ['deepseek', 'https://api.deepseek.com', 'DEEPSEEK_API_KEY', 'deepseek-flash'],
  ['qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'DASHSCOPE_API_KEY', 'qwen-plus'],
  ['glm', 'https://open.bigmodel.cn/api/paas/v4', 'ZHIPU_API_KEY', 'glm-5.4'],
  ['gemini', 'https://generativelanguage.googleapis.com/v1beta/openai', 'GEMINI_API_KEY', 'gemini-3.1-flash-lite'],
  ['openrouter', 'https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY', 'openai/gpt-4.1-mini'],
  ['ollama', 'http://localhost:11434/v1', 'OLLAMA_API_KEY', 'qwen3:8b', false],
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
    const argumentsJson = typeof input === 'string' ? input : JSON.stringify(input);
    let args;
    try {
      args = JSON.parse(argumentsJson);
    } catch {
      throw new LlmClientError('INVALID_TOOL_ARGUMENTS', 'Invalid JSON arguments for tool ' + name);
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new LlmClientError('INVALID_TOOL_ARGUMENTS', 'Arguments for tool ' + name + ' must be a JSON object');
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
    ? message.content.map((part) => part?.text ?? '').join('')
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

function completionsUrl(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError('baseUrl must be an HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new TypeError('baseUrl must be an HTTP(S) URL without credentials or a fragment');
  }
  const root = url.pathname.replace(/\/+$/, '');
  url.pathname = root.endsWith('/chat/completions') ? root : root + '/chat/completions';
  return url.href;
}

export function createLlmClient({
  provider = 'openai', model, baseUrl, apiKey, fetchImpl = globalThis.fetch, timeoutMs = 60000,
} = {}) {
  if (!Object.hasOwn(PROVIDERS, provider)) throw new Error('Unsupported LLM provider ' + provider);
  const preset = PROVIDERS[provider];
  const meta = { provider, model: model ?? preset.defaultModel };
  const endpoint = completionsUrl(baseUrl ?? preset.baseUrl);
  const key = (apiKey ?? process.env[preset.apiKeyEnv])?.trim();
  if (preset.requiresApiKey && !key) throw new Error('Configure ' + preset.apiKeyEnv + ' for ' + provider);
  if (typeof meta.model !== 'string' || !meta.model.trim()) throw new TypeError('model must be a nonempty string');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw new RangeError('timeoutMs must be a positive integer up to 2147483647');
  }
  const headers = { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) };

  return {
    ...meta,
    async chat({ messages, tools }) {
      const controller = new AbortController();
      let timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new LlmClientError('TIMEOUT', 'LLM request timed out after ' + timeoutMs + ' ms');
          reject(error);
          controller.abort(error);
        }, timeoutMs);
      });
      async function request() {
        let response;
        try {
          response = await fetchImpl(endpoint, {
            method: 'POST', headers, signal: controller.signal,
            body: JSON.stringify({ model: meta.model, messages, ...(tools?.length ? { tools } : {}) }),
          });
        } catch {
          throw new LlmClientError('NETWORK_ERROR', 'Could not reach the ' + provider + ' chat endpoint');
        }
        if (!response?.ok) {
          throw new LlmClientError('HTTP_ERROR', provider + ' chat request failed with HTTP ' + response?.status, response?.status);
        }
        let raw;
        try {
          raw = await response.json();
        } catch {
          throw new LlmClientError('INVALID_RESPONSE', provider + ' chat response is not valid JSON');
        }
        return normalizeResponse(raw, meta, () => 'call_' + randomUUID());
      }
      try {
        return await Promise.race([request(), deadline]);
      } finally {
        clearTimeout(timer);
      }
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
        choices: [{ message: { content: turn?.content ?? '', tool_calls: turn?.toolCalls ?? turn?.tool_calls ?? [] } }],
        usage: turn?.usage,
        model: turn?.model,
      };
      const response = normalizeResponse(raw, identity, (call) => `mock_${index}_${call}`);
      if (turn?.raw !== undefined) response.raw = turn.raw;
      return response;
    },
  };
}
