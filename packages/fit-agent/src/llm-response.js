export class LlmClientError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'LlmClientError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export function normalizeCalls(calls, makeId) {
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

export function validateToolCalls(calls, tools, { requireKnown = false } = {}) {
  for (const call of calls) {
    const tool = tools?.find(tool => tool.function?.name === call.name);
    if (requireKnown && !tool) throw new LlmClientError('INVALID_RESPONSE', 'Unknown tool call');
    if (tool?.function?.parameters?.required?.some(k => !Object.hasOwn(call.arguments, k))) {
      throw new LlmClientError('INVALID_TOOL_ARGUMENTS', 'Missing required tool arguments');
    }
  }
}
