import { LlmClientError } from './llm-response.js';

const invalid = () => new LlmClientError('INVALID_RESPONSE','模型流不完整或格式错误，本轮不执行工具');

// Accumulate tool fragments privately. Nothing executable crosses the boundary
// until the stream is complete and the standard tool schema validator has run.
export async function readChatStream(body, onDelta, upstreamError, signal) {
  const message = {role:'assistant',content:'',tool_calls:[]};
  let model, usage, finish, ended = false, size = 0, line = '', data = [];
  function dispatch() {
    const value = data.join('\n').trim();
    data = [];
    if (!value) return;
    if (value === '[DONE]') { ended = true; return; }
    let packet;
    try { packet = JSON.parse(value); } catch { throw invalid(); }
    if (packet?.error) throw upstreamError(502,packet.error);
    if (!Array.isArray(packet?.choices)) throw invalid();
    if (packet.model) model = packet.model;
    if (packet.usage) usage = packet.usage;
    const choice = packet.choices.find(c => (c?.index ?? 0) === 0);
    if (!choice) return;
    if (finish) throw invalid();
    const delta = choice.delta ?? choice.message;
    if (!delta || typeof delta !== 'object') throw invalid();
    for (const key of ['content','reasoning_content']) {
      const text = delta[key];
      if (text == null) continue;
      if (typeof text !== 'string') throw invalid();
      message[key] = (message[key] ?? '') + text;
      if (key === 'content' && text) onDelta(text);
    }
    if (!Array.isArray(delta.tool_calls ?? [])) throw invalid();
    for (const part of delta.tool_calls ?? []) {
      const i = part?.index ?? (delta.tool_calls.length === 1 ? 0 : -1);
      if (!Number.isInteger(i) || i < 0 || i >= 32 || (part.type && part.type !== 'function')) throw invalid();
      const call = message.tool_calls[i] ??= {type:'function',function:{name:'',arguments:''}};
      if (part.id) {
        if (call.id && call.id !== part.id) throw invalid();
        call.id = part.id;
      }
      for (const key of ['name','arguments']) {
        const fragment = part.function?.[key] ?? '';
        if (typeof fragment !== 'string') throw invalid();
        call.function[key] += fragment;
      }
    }
    finish = choice.finish_reason;
    if (finish && !['stop','tool_calls'].includes(finish)) throw invalid();
  }
  function accept(raw) {
    const s = raw.replace(/\r$/,'');
    if (!s) dispatch();
    else if (s.startsWith('data:')) data.push(s.slice(5).replace(/^ /,''));
  }
  try {
    for await (const piece of body.pipeThrough(new TextDecoderStream('utf-8',{fatal:true}))) {
      signal.throwIfAborted();
      if ((size += piece.length) > 4194304) throw invalid();
      const lines = (line+piece).split('\n');
      line = lines.pop();
      for (const raw of lines) {
        accept(raw);
        if (ended) break;
      }
      if (ended) break;
    }
    if (!ended) { if (line) accept(line); dispatch(); }
  } catch (error) {
    signal.throwIfAborted();
    throw error instanceof LlmClientError ? error : invalid();
  }
  const calls = message.tool_calls;
  if ((!ended && !finish) || calls.length !== Object.keys(calls).length ||
      (calls.length ? finish !== 'tool_calls' : finish === 'tool_calls' || !message.content.trim())) throw invalid();
  return {choices:[{message,finish_reason:finish}],model,usage};
}
