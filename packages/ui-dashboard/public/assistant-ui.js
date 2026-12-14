export { setupEngineering } from './engineering-ui.js';
import { layoutCard } from './layout-ui.js';
const $ = (id) => document.getElementById(id);
function read(key, fallback) {
  try { return JSON.parse(localStorage.getItem('pcb-fit.' + key)) ?? fallback; }
  catch { return fallback; }
}
function write(key, value) {
  try { localStorage.setItem('pcb-fit.' + key, JSON.stringify(value)); return true; }
  catch { return false; }
}

const activities = {
  schematic:'从隔离副本读取原理图',
  'local-qwen':'本机 Qwen 复核',
  'codex-cli':'Codex 复核',
  review_pcb_layout: '核对去耦、晶振、接口保护和电源线宽',
  batch_inspect_pcb: '综合巡检',
  diagnose_pcb_issues: '诊断问题与根因',
  calculate_pcb_engineering: '工程参数计算',
  inspect_pcb_board: '读取图元',
  focus_pcb_target: '定位选区',
  analyze_enclosure_fit: '核对外壳和孔位',
  scan_copper_obstacles: '检查铜距',
  propose_pcb_sketch: '规划布局/布线草图',
  gated_trim_edge: '内缩板边并复验',
  gated_move_npth_hole: '移动安装孔并复验',
  gated_repair_outline: '复验板框',
  gated_repair_hole: '复验孔位',
  build_eco_checklist: '整理待处理问题',
  export_evidence_bundle: '归档验证证据',
};
function requestError(data, status) {
  const error = new Error(data.error || '请求失败（' + status + '）');
  if (data.stale) Object.assign(error, { stale: true, rebindRequired: true });
  if (data.recovery) error.recovery = data.recovery;
  if (data.code) error.code = data.code;
  if (Array.isArray(data.guidance)) error.guidance = data.guidance;
  return error;
}
// No storage of conversation history or replay of tool calls.
let conversation;
export function clearConversation() { conversation = null; }
export function liveAnswer(parent) {
  const answer = document.createElement('div');
  answer.className = 'live-answer';
  answer.hidden = true;
  let step;
  parent.append(answer);
  return event => {
    if (event?.phase !== 'delta') return false;
    if (step !== event.step) {
      answer.textContent = '';
      step = event.step;
    }
    answer.hidden = false;
    const follow = answer.scrollHeight-answer.scrollTop-answer.clientHeight < 40;
    answer.append(document.createTextNode(event.text));
    if (follow) answer.scrollTop = answer.scrollHeight;
    return true;
  };
}
async function postJson(url, body, signal, progress) {
  const chat = url.endsWith('/api/run-agent') && body?.readOnly && body.provider && body.provider !== 'mock';
  const scope = chat && JSON.stringify([url,body.provider,body.model,body.baseUrl,body.newProjectDir,body.newPcbMember,
    body.binding?.pcbUuid,body.stlPath,body.expectedCaseSha256]);
  if (chat && conversation?.scope === scope &&
      (body.expectedSha256 ?? body.binding?.expectedSha256 ?? conversation.hash) === conversation.hash) {
    body = {...body, prior:{hash:conversation.hash,turns:conversation.turns}};
  }
  function remember(data) {
    if (url.endsWith('/api/run-agent')) {
      const hash = data.ledger?.inputs?.candidateSha256;
      conversation = chat && hash && !signal?.aborted && !data.modelError && data.assistantMessage && !data.repair
        ? {scope,hash,turns:[...(body.prior?.turns ?? []),
          {question:body.task.slice(0,500),answer:data.assistantMessage.slice(0,1200)}].slice(-3)} : null;
    }
    return data;
  }
  if (!progress || !body.readOnly) return request(signal);
  // A stalled read must not trap the composer. Long-running edit and DRC
  // transactions retain their own server-side cancellation and rollback rules.
  const idle = new AbortController();
  let timer;
  function touch() {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), 120000);
  }
  touch();
  try {
    return await request(signal ? AbortSignal.any([signal, idle.signal]) : idle.signal, touch);
  } catch (err) {
    if (idle.signal.aborted && !signal?.aborted) throw Error('两分钟没有收到回复。请在模型设置里测试连接，或检查本地服务后重试。');
    throw err;
  } finally {
    clearTimeout(timer);
  }
  async function request(signal, onChunk) {
    const data = await fetchAnswer(url, body, signal, progress, onChunk);
    return remember(data);
  }
}

async function fetchAnswer(url, body, signal, progress, onChunk) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(progress && { Accept: 'application/x-ndjson' }) },
    body: JSON.stringify(body), signal });
  if (res.headers.get('Content-Type')?.includes('ndjson')) {
    let buf = '';
    const parse = line => {
      const event = JSON.parse(line);
      if (event.result) {
        if (!event.result.ok) throw requestError(event.result, res.status);
        return event.result;
      }
      const step = event.progress;
      if (!step) return;
      if (step.phase === 'delta') {
        progress?.('AI 正在回答…', step);
        return;
      }
      const label = activities[step.tool] || '整理证据';
      const detail = step.status === 'running' ? '…' : ' · ' + (step.summary ? plain(step.summary) : '等待下一步…');
      progress?.(label + detail, { ...step, label });
    };
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let grace;
    try {
      while (true) {
        const {value, done} = await reader.read();
        const lines = (buf + (value ?? '')).split('\n');
        if (!done) {
          onChunk?.();
          buf = lines.pop();
        }
        for (const line of lines) {
          if (!line.trim()) continue;
          const result = parse(line);
          if (!result) continue;
          // Let Chromium finish the HTTP body before releasing it. Returning
          // from for-await here used to cancel a successful response mid-close.
          if (!done) await Promise.race([
            reader.closed,
            new Promise(resolve => { grace = setTimeout(resolve, 300); }),
          ]);
          return result;
        }
        if (done) throw new Error('分析连接中断，未收到最终检查结果');
      }
    } finally {
      clearTimeout(grace);
      reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  const data = await res.json();
  if (!res.ok || !data.ok) throw requestError(data, res.status);
  return data;
}

function setupModels(post, toast) {
  const dialog = document.createElement('dialog');
  dialog.id = 'modelSettings';
  dialog.setAttribute('aria-labelledby', 'modelTitle');
  dialog.innerHTML = `
    <form id="modelForm">
      <header><h2 id="modelTitle">模型设置</h2>
        <button type="button" class="btn btn-ghost" id="closeSettings" aria-label="关闭">×</button></header>
      <label>模型服务<select id="agentProvider"></select></label>
      <div id="modelFields">
        <div id="httpFields">
          <label>接口地址（Base URL）<input id="agentBaseUrl" type="url" placeholder="https://api.openai.com/v1" autocomplete="off"></label>
          <label>API Key<input id="agentApiKey" type="password" autocomplete="off" spellcheck="false"></label>
        </div>
        <div class="model-line"><label>模型名称<input id="agentModel" type="text" autocomplete="off"></label>
          <button class="btn btn-ghost" id="btnLoadModels" type="button">拉取模型列表</button></div>
        <select id="modelList" aria-label="选择已拉取的模型" hidden></select>
        <p id="cliNote" class="cli-note" hidden></p>
        <p id="keyStorageNote">密钥保存在此浏览器的本地存储中，请仅在可信设备使用。清空密钥后保存即可移除。测试连接可能产生少量费用。</p>
      </div>
      <p id="demoNote">免配演示使用内置规则，不发起模型请求。直接试试“右边内缩 0.25 mm”。</p>
      <p id="localNote" hidden>本机 Qwen 使用 4184 端口。默认运行 npm run model:local，已安装 1.5B 时可加 -- --large。启动后拉取模型列表，选择实际运行的型号。</p>
      <p id="streamNote" hidden></p>
      <output id="modelFeedback" role="status"></output>
      <footer><button type="button" class="btn btn-ghost" id="btnTestConnection">测试连接</button>
        <button type="submit" class="btn btn-primary" id="saveSettings">保存设置</button></footer>
    </form>`;
  document.body.append(dialog);
  const select = $('agentProvider'), base = $('agentBaseUrl'), secret = $('agentApiKey');
  const model = $('agentModel'), list = $('modelList'), feedback = $('modelFeedback');
  let catalog = [], saved = read('models', {}), pending;
  const preset = (id) => catalog.find((p) => p.id === id);
  function config() {
    const provider = preset(saved.provider)?.id ?? 'mock';
    return provider === 'mock' ? { provider } : { ...saved[provider], provider };
  }
  function label() {
    const cfg = config();
    $('modelName').textContent = cfg.provider === 'mock' ? '内置免配演示'
      : (cfg.model || preset(cfg.provider)?.defaultModel || cfg.provider);
  }
  function reset(keepList = false) {
    pending?.abort();
    pending = null;
    feedback.textContent = '';
    if (!keepList) list.hidden = true;
    $('btnTestConnection').disabled = $('btnLoadModels').disabled = false;
  }
  function populate() {
    reset();
    const p = preset(select.value);
    const demo = p.id === 'mock';
    const cli = p.transport === 'cli';
    $('modelFields').hidden = $('btnTestConnection').hidden = demo;
    $('httpFields').hidden = $('keyStorageNote').hidden = demo || cli;
    $('cliNote').hidden = !cli;
    if (cli) {
      const ready = Boolean(p.cliStatus?.available);
      $('cliNote').dataset.ready = String(ready);
      $('cliNote').textContent = ready
        ? '已检测到本机官方 CLI，将直接复用已登录账号对话，无需填写 API Key。'
        : '未检测到本机 CLI · ' + (p.cliStatus?.installHint || '请先安装并登录对应官方 CLI');
    } else {
      $('cliNote').textContent = '';
    }
    $('streamNote').hidden = demo;
    $('streamNote').textContent = (cli ? '账号直连会显示工具进度，回答完成后一次显示正文。' :
      p.id==='local-qwen' ? '本机问答支持流式输出。复杂改板优先用强模型复核。' :
      '支持流式的服务会边生成边显示。')+' 同板只读追问可引用最近 3 轮，保存设置会清空追问上下文。';
    $('demoNote').hidden = !demo;
    $('localNote').hidden = p.id !== 'local-qwen';
    const previous = saved[p.id] ?? {};
    base.value = (demo || cli) ? '' : previous.baseUrl || p.baseUrl;
    model.value = previous.model || p.defaultModel;
    secret.value = cli ? '' : previous.apiKey || '';
    secret.placeholder = p.configured ? '可留空使用本地配置' : '填写此服务的密钥';
    base.required = !demo && !cli;
    model.required = !demo;
  }
  function current() {
    const p = preset(select.value);
    const cli = p?.transport === 'cli';
    return { provider: select.value, baseUrl: cli ? '' : base.value.trim(), model: model.value.trim(), apiKey: cli ? '' : secret.value.trim() };
  }
  async function probe(models) {
    if (!base.reportValidity() || (!models && !model.reportValidity())) return;
    reset(!models);
    const controller = pending = new AbortController();
    $('btnTestConnection').disabled = $('btnLoadModels').disabled = true;
    feedback.textContent = models ? '正在获取模型…' : '正在测试连接…';
    try {
      const data = await post(models ? '/api/llm/models' : '/api/llm/test', current(), controller.signal);
      if (controller !== pending) return;
      if (models) {
        list.replaceChildren(new Option('请选择模型', ''), ...data.models.map((id) => new Option(id, id)));
        list.value = data.models.includes(model.value) ? model.value : '';
        list.hidden = !data.models.length;
        feedback.textContent = data.models.length ? `已获取 ${data.models.length} 个模型` : '未找到模型，可手动填写名称。';
      } else feedback.textContent = '连接成功 · ' + data.model;
    } catch (error) {
      if (!controller.signal.aborted) feedback.textContent = error.message;
    } finally {
      if (controller === pending) {
        pending = null;
        $('btnTestConnection').disabled = $('btnLoadModels').disabled = false;
      }
    }
  }
  function show() {
    if (!catalog.length) return toast('请先连接本地服务');
    select.value = config().provider;
    populate();
    dialog.showModal();
  }
  $('btnModelSettings').onclick = $('modelName').onclick = show;
  $('closeSettings').onclick = () => dialog.close();
  dialog.onclose = () => { reset(); secret.value = ''; };
  select.onchange = populate;
  secret.oninput = () => reset();
  function origin(url) {
    try { return new URL(url).origin; } catch { return ''; }
  }
  base.oninput = () => {
    reset();
    const previous = saved[select.value];
    if (previous?.apiKey && secret.value === previous.apiKey &&
        origin(base.value) !== origin(previous.baseUrl)) {
      secret.value = '';
      feedback.textContent = '地址已更换，请填写对应服务的密钥。';
    }
  };
  model.oninput = () => { reset(true); list.value = model.value; };
  list.onchange = () => { reset(true); if (list.value) model.value = list.value; };
  $('btnTestConnection').onclick = () => probe(false);
  $('btnLoadModels').onclick = () => probe(true);
  $('modelForm').onsubmit = (event) => {
    event.preventDefault();
    const { provider, ...fields } = current();
    clearConversation();
    saved = { ...saved, provider, [provider]: provider === 'mock' ? {} : fields };
    label();
    dialog.close();
    toast(write('models', saved) ? '模型设置已保存' : '浏览器禁用了存储，本次设置仅在当前页面有效');
  };
  return { config, setProviders(providers) {
    catalog = providers;
    const order = ['mock', 'deepseek', 'codex-cli', 'gemini-cli', 'relay', 'local-qwen'];
    const rank = (p) => order.includes(p.id) ? order.indexOf(p.id) : order.length;
    select.replaceChildren(...[...providers].sort((a, b) => rank(a) - rank(b)).map((p) => new Option(p.label, p.id)));
    label();
  } };
}

// Match only standalone help. A sentence containing a design request must still
// go through the normal selection, read-only and confirmation checks.
export function localHelpCard(task) {
  if (!/^(?:你好[，,！! ]*)?(?:你(?:都|还)?(?:能|可以|会)(?:做|帮我做|干)(?:些|点)?(?:什么|啥|嘛)|你有什么功能|你是谁|帮助|你好|help|what can you do)[？?!！。]*$/i.test(task.trim())) return null;
  const card = document.createElement('article');
  card.className = 'assistant-result assistant-help';
  append(card, 'strong', 'AI 改板助手');
  append(card, 'div', '我可以帮你读板、定位问题、核对原理图和 PCB，也能检查电源走线、外壳和安装孔。\n\n试试「介绍这块板」，或选中一个器件后问「它连了哪些网络？」\n\n需要改板时，可以先发「生成改板方案」。修改只在独立副本中进行，原工程保持不变。', 'answer');
  return card;
}

function setupComposer({ input, send, stop, submit, toast, lock = [] }) {
  const draftKey = 'draft.' + input.id;
  input.value = read(draftKey, input.value);
  let edits = 0;
  input.oninput = () => { edits++; write(draftKey, input.value); };
  function setDraft(text) {
    input.value = text;
    write(draftKey, text);
  }
  let controller, lastEnter = 0;
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    const now = Date.now();
    if (event.repeat || controller || now - lastEnter < 400) return;
    lastEnter = now;
    run();
  });
  stop.onclick = () => controller?.abort();
  async function run(request, command = request?.task) {
    if (controller || send.disabled) return;
    const draft = input.value;
    const revision = edits;
    const task = command ?? draft.trim();
    if (!task) return toast('请先输入问题或选择常用指令');
    controller = new AbortController();
    const previous = lock.map((el) => el.disabled);
    lock.forEach((el) => { el.disabled = true; });
    send.disabled = true;
    send.classList.add('hidden');
    stop.classList.remove('hidden');
    input.setAttribute('aria-busy', 'true');
    // Menu, canvas and review actions must not consume a hand-written draft.
    if (command == null) setDraft('');
    try {
      await submit(task, controller.signal, request);
    } catch (err) {
      if (command == null && revision === edits && !input.value) setDraft(draft);
      if (!err?.displayed) toast(controller.signal.aborted ? '已停止生成' : err.message);
    } finally {
      controller = null;
      lock.forEach((el, index) => { el.disabled = previous[index]; });
      send.disabled = false;
      send.classList.remove('hidden');
      stop.classList.add('hidden');
      input.removeAttribute('aria-busy');
    }
  }
  return run;
}

const dimensions = (values) => values.map((n) => +n.toFixed(4)).join(' × ');
const plain = (text) => String(text ?? '')
  .replace(/\d+\.\d{5,}(?=\s*mm\b)/g, (n) => String(+Number(n).toFixed(4)))
  .replace(/人工\s*ECO|ECO/g, '待处理问题')
  .replace(/Gate\s*([123])/gi, '检查 $1').replaceAll('门禁', '检查').replaceAll('锁网', '焊盘连接')
  .replaceAll('原子回滚', '恢复修改前的副本').replaceAll('回滚', '恢复原样').replaceAll('涉铜', '铜箔')
  .replaceAll('预检', '修改前检查').replaceAll('PCB_Drc', '嘉立创 DRC');
function verdict(data) {
  if (data.sourceUnchanged === false) return ['warn', '文件有变化', '请重新打开工程后复查'];
  if (data.batchProposal && !data.batchProposal.items?.some(i=>i.safe))
    return ['warn','暂无可执行项','请核对修改范围和净距，原板未改动。'];
  if (data.batchProposal) return ['neutral', '待确认方案', '请勾选要执行的修改项，确认后只写入隔离副本并执行检查'];
  if (data.layoutReview && !data.repair && !data.analysis)
    return ['neutral','只读审板',data.layoutReview.schematic || data.layoutReview.power
      ? '联合审查完成，未修改工程或执行 DRC。' : '仅筛查布局，未修改工程或执行 DRC。'];
  if (data.proposalId) return ['neutral','待确认','核对目标后可写入独立副本并执行嘉立创 DRC。'];
  if (data.sketch) return ['neutral', '草图预览', '仅预览，尚未写入工程或进行电气检查。'];
  const { format, drc } = data.repair?.gates ?? {};
  const existing = [];
  if (format?.passed && format.afterSummary?.error) existing.push(format.afterSummary.error + ' 项原有格式错误');
  if (drc?.passed && drc.afterTotal) existing.push(drc.afterTotal + ' 项原有 DRC 问题');
  const remaining = existing.length ? '。仍有 ' + existing.join('和') : '';
  if(data.electrical && data.repair?.committed) return [remaining?'warn':'pass','副本已生成',data.summary+remaining];
  if(data.electrical) return ['warn',data.repair?.rolledBack?'已回滚':'已拦截',data.summary];
  if (data.repair?.committed && drc?.skipped) return ['warn', '待检查 DRC', '已生成副本，尚未执行嘉立创 DRC 检查' + remaining];
  if (data.repair?.committed && data.repair.gates?.geometry?.scope === 'pcb-only') {
    const fit = data.afterAnalysis?.result?.status;
    const scope = fit === 'pass' ? '装配复核通过' : fit ? '装配仍需复核' : '本次未验收外壳';
    return [remaining || (fit && fit !== 'pass') ? 'warn':'neutral','已生成 PCB 副本',scope+remaining];
  }
  if (data.finalStatus === 'repaired' && data.repair?.committed && remaining) {
    return ['warn', '副本待复核', '已完成修改，未新增违规' + remaining];
  }
  if (!data.analysis && data.boardInspection) return ['neutral', '只读查看', '未修改工程，未检查外壳'];
  const status = data.finalStatus?.replace('_with_eco', '');
  return ({
    pass: ['pass', '检查通过', '已满足本次检查的装配要求'],
    repaired: ['pass', '修复完成', '副本已通过全部三项检查'],
    blocked: ['warn', '已拦截', '修改存在风险，原板保持不变'],
    rolled_back: ['rollback', '已恢复', '检查未通过，副本已恢复原样'],
    fail: ['fail', '需要处理', '发现问题，请查看明细'],
  })[status] ?? ['warn', '待复核', '检查结果不完整，请查看执行过程'];
}
function issueName(item) {
  return ({ unknown_copper: '铜箔形状待复核', edge_clearance: '板边间距不足', copper_clearance: '铜箔间距不足', cavity_fit: '板框与外壳干涉', hole_count: '安装孔数量不符',
    hole_position: '安装孔偏移', locked_pad_net: '焊盘连接变化', gate_failure: '检查未通过',
    repair_whitelist: '无法安全修改', analysis_unknown: '缺少检查数据' })[item.category] || plain(item.category || '需要复核');
}
function targetFor(item, payload) {
  const focus = !item && payload.focusTarget;
  if (focus) return { primitiveIds: focus.netName ? [] : focus.primitiveIds, netName: focus.netName };
  const issue = item || payload.ecoItems?.[0];
  const id = issue?.primitiveId;
  const pin = payload.pcbScene?.pads?.find((pad) => pad.pinName === id);
  const primitive = pin?.id || (id && !String(id).includes('OUTLINE') && !String(id).includes('.') ? id : null);
  const net = issue?.netName?.split('→').at(-1).trim();
  return { primitiveIds: primitive ? [primitive] : [], netName: net && !['-', '(无网络)'].includes(net) ? net : '',
    markers: payload.markers ?? [] };
}
function measurements(data) {
  const { repair, boardInspection } = data;
  const result = data.analysis?.result;
  const mm = (n) => +n.toFixed(4);
  const before = data.beforeAnalysis?.result?.candidate?.outline_size_mm;
  const after = result?.candidate?.outline_size_mm ?? boardInspection?.outlineSizeMm;
  const lines = [];
  if (after) lines.push('板框 ' + (before && dimensions(before) !== dimensions(after) ? dimensions(before) + ' → ' : '') + dimensions(after) + ' mm');
  if (repair?.committed) {
    const patch = repair.patch;
    for (const [edge, mm] of Object.entries(patch?.trimmed_sides ?? {})) {
      lines.push(({ minX: '左', minY: '下', maxX: '右', maxY: '上' })[edge] + '边内缩 ' + (+mm.toFixed(4)) + ' mm');
    }
    if (patch?.after_xy_mm) lines.push('孔 ' + patch.holeId + '  (' + patch.before_xy_mm.map(mm).join(', ') + ') → (' + patch.after_xy_mm.map(mm).join(', ') + ') mm');
  }
  const clearances = result?.cavity_checks?.map((c) => c.candidate?.clearance_mm).filter(Number.isFinite);
  if (clearances?.length) lines.push('外壳最小余量 ' + mm(Math.min(...clearances)) + ' mm');
  const offsets = result?.hole_checks?.flatMap((h) => h.measurements ?? []).map((m) => m.offset_mm).filter(Number.isFinite);
  if (offsets?.length) lines.push('最大孔位偏移 ' + mm(Math.max(...offsets)) + ' mm');
  const conflict = repair?.conflicts?.[0];
  if (conflict?.distance_mm != null) lines.push((conflict.netName || conflict.id || '图元') + ' 间距 ' + mm(conflict.distance_mm) + ' mm');
  if (boardInspection) lines.push([boardInspection.layerCount && boardInspection.layerCount + ' 层',
    boardInspection.components.length + ' 个器件', boardInspection.nets.length + ' 个网络'].filter(Boolean).join(' · '));
  return lines;
}

const cleanStepText = (text) => plain(text)
  .replace(/SHA-256\s*(\([^)]*\))?/gi, '文件校验')
  .replace(/offline|离线策略基线|ReAct/gi, '本地检查');

function collectIssues(data) {
  const list = [];
  const seen = new Set();
  const add = (entry) => {
    const key = [entry.title, entry.meta, entry.message].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    list.push(entry);
  };
  for (const item of data.ecoItems ?? []) {
    const meta = [
      item.layerId != null && item.layerId !== '-' ? '图层 ' + item.layerId : '',
      item.netName && item.netName !== '-' ? '网络 ' + item.netName : '',
      item.primitiveId || '',
    ].filter(Boolean).join(' · ');
    add({
      severity: item.severity === 'critical' ? 'critical' : item.severity === 'high' ? 'high' : 'warn',
      severityLabel: item.severity === 'critical' ? '严重' : '问题',
      title: issueName(item),
      meta,
      message: cleanStepText(item.message || ''),
      action: cleanStepText(item.action || ''),
      eco: item,
      locationMm: item.locationMm ?? null,
    });
  }
  const causes = data.diagnosis?.causes ?? data.guidance ?? [];
  for (const check of data.dfm?.checks ?? []) {
    if (!['fail', 'warn'].includes(check.status)) continue;
    const isFail = check.status === 'fail';
    const cause = causes.find((c) => c.id === check.id || (check.id && c.pattern && new RegExp(check.id, 'i').test(c.pattern)));
    const detail = [];
    if (check.valueMm != null) {
      const limit = check.maximumMm != null ? '上限 ' + check.maximumMm + ' mm'
        : isFail && check.minimumMm != null ? '要求至少 ' + check.minimumMm + ' mm'
        : check.recommendedMm != null ? '建议至少 ' + check.recommendedMm + ' mm' : '';
      detail.push('实测 ' + (+Number(check.valueMm).toFixed(4)) + ' mm' + (limit ? '（' + limit + '）' : ''));
    }
    if (check.violations > 1) detail.push('共 ' + check.violations + ' 处');
    const meta = [
      check.primitiveId || '',
      check.layerId != null ? '图层 ' + check.layerId : '',
      check.netName || '',
    ].filter(Boolean).join(' · ');
    add({
      severity: isFail ? 'high' : 'warn',
      severityLabel: isFail ? '制造错误' : '制造预警',
      title: cleanStepText(check.title || check.id || '制造检查'),
      meta,
      message: cleanStepText(detail.join('，') || (cause?.rootCause || '未满足所选制造工艺规范')),
      action: cleanStepText(cause?.advice || '请按嘉立创工艺要求核对线宽、孔径、焊盘间距或板边距离。'),
      locationMm: check.centerMm ?? null,
    });
  }
  return list;
}

function summarizeProcess(data) {
  const raw = data.trace ?? [];
  if (!raw.length) return [];
  const merged = [];
  for (const step of raw) {
    const label = activities[step.tool] || ({
      plan: '制定计划',
      gate: '安全校验',
      rollback: '恢复原样',
      reflect: '原因分析',
      final: '完成核验',
      'triple-gate': '三项校验',
      'safety-guard': '安全拦截',
      'atomic-rollback': '恢复原样',
      verifier: '核验结论',
      planner: '制定计划',
      executeGatedRepair: '执行副本改板',
    })[step.tool || step.phase] || '执行步骤';
    const summary = cleanStepText(step.summary || '');
    const status = step.status || 'ok';
    const tone = ['fail', 'error', 'blocked', 'rolled_back', 'rolled_back_with_eco', 'blocked_with_eco'].includes(status) ? 'fail'
      : status === 'warn' ? 'warn'
      : ['pass', 'repaired', 'ok', 'ready'].includes(status) ? 'pass' : 'info';
    const prev = merged.at(-1);
    if (step.phase === 'observe' && prev && prev.tool === step.tool && prev.step === step.step) {
      prev.tone = tone;
      prev.detail = summary && !/^执行\s/.test(summary) ? summary : prev.detail;
    } else if (step.phase !== 'act' || !raw.some((other) => other.phase === 'observe' && other.step === step.step && other.tool === step.tool)) {
      merged.push({
        step: step.step,
        tool: step.tool || step.phase,
        tone,
        label,
        detail: summary && !/^执行\s/.test(summary) ? summary : label + '完成',
      });
    } else {
      merged.push({ step: step.step, tool: step.tool, tone, label, detail: summary });
    }
  }
  return merged.slice(0, 6);
}

function changeDeltas(data) {
  const deltas = [];
  const before = data.beforeAnalysis?.result;
  const after = data.afterAnalysis?.result;
  const mm = (n) => +Number(n).toFixed(4);
  if (data.repair?.committed && data.repair.patch) {
    const patch = data.repair.patch;
    for (const [edge, amt] of Object.entries(patch.trimmed_sides ?? {})) {
      deltas.push(({ minX: '左', minY: '下', maxX: '右', maxY: '上' })[edge] + '边内缩 ' + mm(amt) + ' mm');
    }
    if (patch.before_xy_mm && patch.after_xy_mm) {
      deltas.push('安装孔 ' + patch.holeId + '：(' + patch.before_xy_mm.map(mm).join(', ') + ') → (' + patch.after_xy_mm.map(mm).join(', ') + ') mm');
    }
  }
  if (before?.candidate?.outline_size_mm && after?.candidate?.outline_size_mm) {
    const b = dimensions(before.candidate.outline_size_mm);
    const a = dimensions(after.candidate.outline_size_mm);
    if (b !== a) deltas.push('板框尺寸：' + b + ' → ' + a + ' mm');
  }
  const bCav = before?.cavity_checks?.map((c) => c.candidate?.clearance_mm).filter(Number.isFinite);
  const aCav = after?.cavity_checks?.map((c) => c.candidate?.clearance_mm).filter(Number.isFinite);
  if (bCav?.length && aCav?.length) {
    const bMin = mm(Math.min(...bCav)), aMin = mm(Math.min(...aCav));
    if (bMin !== aMin) deltas.push('外壳余量：' + bMin + ' → ' + aMin + ' mm');
  }
  const bOff = before?.hole_checks?.flatMap((h) => h.measurements ?? []).map((m) => m.offset_mm).filter(Number.isFinite);
  const aOff = after?.hole_checks?.flatMap((h) => h.measurements ?? []).map((m) => m.offset_mm).filter(Number.isFinite);
  if (bOff?.length && aOff?.length) {
    const bMax = mm(Math.max(...bOff)), aMax = mm(Math.max(...aOff));
    if (bMax !== aMax) deltas.push('孔位偏差：' + bMax + ' → ' + aMax + ' mm');
  }
  const drc = data.repair?.gates?.drc;
  if (drc && drc.beforeTotal != null && drc.afterTotal != null) {
    deltas.push('嘉立创 DRC：' + drc.beforeTotal + ' → ' + drc.afterTotal + ' 项');
  }
  return deltas;
}

function append(parent, tag, text, cls = '') {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  parent.append(el);
  return el;
}

function openPatchReviewDialog(review) {
  if (!review) return;
  let dialog = $('patchReviewDialog');
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.id = 'patchReviewDialog';
    dialog.setAttribute('aria-labelledby', 'patchReviewTitle');
    dialog.innerHTML = `
      <div class="pr-shell">
        <header class="pr-header">
          <div class="pr-heading">
            <span class="pr-mark" aria-hidden="true">Δ</span>
            <div>
              <small id="patchReviewSub">隔离副本修改凭证</small>
              <h2 id="patchReviewTitle">审阅本次改动明细</h2>
            </div>
          </div>
          <div class="pr-header-actions">
            <div class="pr-zoom" role="group" aria-label="字号调整">
              <button type="button" class="btn btn-ghost" id="prZoomOut">A−</button>
              <span id="prZoomVal">100%</span>
              <button type="button" class="btn btn-ghost" id="prZoomIn">A+</button>
            </div>
            <button type="button" class="btn btn-ghost" id="closePatchReview" aria-label="关闭">×</button>
          </div>
        </header>
        <div class="pr-layout">
          <aside class="pr-side">
            <div class="pr-side-title">当前文件核验</div>
            <ul id="prChecks" class="pr-checks"></ul>
            <div class="pr-side-title">版本摘要</div>
            <div id="prVersion" class="pr-version-badge"></div>
          </aside>
          <section class="pr-main">
            <div class="pr-toolbar">
              <div class="pr-tabs" role="tablist">
                <button type="button" class="pr-tab active" data-pr-tab="preview">直观对比</button>
                <button type="button" class="pr-tab" data-pr-tab="diff">逐行图元证据</button>
              </div>
              <span id="prCount" class="pr-count"></span>
            </div>
            <div id="prBody" class="pr-body"></div>
          </section>
        </div>
      </div>`;
    document.body.append(dialog);
    $('closePatchReview').onclick = () => dialog.close();
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  }
  let activeTab = 'preview';
  let scale = 100;
  const checksEl = $('prChecks');
  checksEl.replaceChildren(...(review.checks ?? []).map((txt) => {
    const li = document.createElement('li');
    li.textContent = '✓ ' + cleanStepText(txt);
    return li;
  }));
  $('prVersion').textContent = cleanStepText(review.versionLabel || '副本修改完成');
  $('prCount').textContent = `共 ${(review.items ?? []).length} 项 · ${review.changedLineCount ?? (review.hunks ?? []).length} 处行变动`;
  const syncZoom = () => {
    $('prZoomVal').textContent = scale + '%';
    $('prBody').style.fontSize = Math.round(12 * scale / 100) + 'px';
  };
  $('prZoomOut').onclick = () => { scale = Math.max(85, scale - 10); syncZoom(); };
  $('prZoomIn').onclick = () => { scale = Math.min(140, scale + 10); syncZoom(); };
  function renderBody() {
    const body = $('prBody');
    body.replaceChildren();
    dialog.querySelectorAll('.pr-tab').forEach((b) => b.classList.toggle('active', b.dataset.prTab === activeTab));
    if (activeTab === 'preview') {
      const items = review.items ?? [];
      if (!items.length) { append(body, 'div', '暂无条目摘要，请切换到「逐行图元证据」查看。', 'pr-empty'); return; }
      for (const item of items) {
        const card = append(body, 'div', '', 'pr-item-card');
        const head = append(card, 'div', '', 'pr-item-head');
        append(head, 'strong', cleanStepText(item.title || item.kind || '修改项'));
        if (item.meta) append(head, 'span', cleanStepText(item.meta), 'pr-item-meta');
        const row = append(card, 'div', '', 'pr-compare');
        const oldBox = append(row, 'div', '', 'pr-old');
        append(oldBox, 'span', '原来', 'pr-tag');
        append(oldBox, 'span', cleanStepText(item.beforeText || '—'));
        const newBox = append(row, 'div', '', 'pr-new');
        append(newBox, 'span', '改成', 'pr-tag');
        append(newBox, 'span', cleanStepText(item.afterText || '—'));
      }
      return;
    }
    const hunks = review.hunks ?? [];
    if (!hunks.length) { append(body, 'div', '没有可展示的逐行差异。', 'pr-empty'); return; }
    for (const h of hunks) {
      const sec = append(body, 'div', '', 'pr-hunk');
      append(sec, 'div', `第 ${h.lineNo} 行 · ${h.recordType || 'RECORD'} ${h.recordId || ''}`.trim(), 'pr-hunk-head');
      if (h.before != null) append(sec, 'pre', '− ' + h.before, 'pr-diff-line pr-diff-old');
      if (h.after != null) append(sec, 'pre', '+ ' + h.after, 'pr-diff-line pr-diff-new');
    }
  }
  dialog.querySelectorAll('.pr-tab').forEach((btn) => {
    btn.onclick = () => { activeTab = btn.dataset.prTab; renderBody(); };
  });
  syncZoom();
  renderBody();
  dialog.showModal();
}

function errorCard(error, { title = '操作未完成' } = {}) {
  const card = document.createElement('article');
  card.className = 'assistant-result error-card';
  const head = append(card, 'header', '');
  append(head, 'strong', title);
  append(head, 'span', '出错', 'result-status fail');
  const msg = String(error?.message || '请求未能完成');
  append(card, 'div', cleanStepText(msg), 'answer');
  if (error?.recovery && !msg.includes(error.recovery)) {
    append(card, 'div', cleanStepText(error.recovery), 'safety-note');
  }
  if (Array.isArray(error?.guidance) && error.guidance.length) {
    const box = append(card, 'div', '', 'issue-summary-list');
    append(box, 'div', '可能原因与处理建议', 'issue-list-head');
    for (const g of error.guidance.slice(0, 3)) {
      const row = append(box, 'div', '', 'issue-row warn');
      const rHead = append(row, 'div', '', 'issue-head');
      append(rHead, 'span', cleanStepText(g.title || '错误说明'), 'issue-title');
      if (g.rootCause) append(row, 'div', '原因：' + cleanStepText(g.rootCause), 'issue-msg');
      if (g.advice) append(row, 'div', '建议：' + cleanStepText(g.advice), 'issue-fix');
    }
  }
  return card;
}

function resultCard(data, { title, onLayoutFocus, onLayoutPower, base = '', post, toast, locate, saveOutputFile, onOpen, onCommit, onVariant, onBatchUpdate, onBatchCommit, onRollbackRevision, canRollbackRevision, onFocusIssue, onToggleStage, onToggleDiff, onReplayChange }) {
  const card = document.createElement('article');
  card.className = 'assistant-result';
  const [tone, status, note] = verdict(data);
  const head = append(card, 'header', '');
  append(head, 'strong', title || 'AI 改板助手');
  append(head, 'span', status, 'result-status ' + tone);
  const issue = data.ecoItems?.[0];
  const extAnswer = data.modelInfo?.provider && data.modelInfo.provider !== 'mock' && data.assistantMessage?.trim();
  const mockAnswer = !extAnswer && data.assistantMessage?.trim() ? cleanStepText(data.assistantMessage.trim()) : '';
  const answer = extAnswer || mockAnswer;
  append(card, 'div', answer || (issue ? plain(issue.message) : note), 'answer');
  if ((answer || issue) && tone !== 'pass') append(card, 'div', note, 'safety-note');
  if (data.modelError) append(card, 'div', cleanStepText(data.modelError), 'safety-note');
  for (const p of (data.selection ?? []).slice(0, 4)) {
    append(card, 'div', [p.designator || p.pin || p.id, p.net, p.holeMm ? '孔径 ' + p.holeMm + ' mm' : '',
      'PCB (' + p.xyMm.join(', ') + ') mm'].filter(Boolean).join(' · '), 'measurement');
  }
  for (const line of measurements(data)) append(card, 'div', line, 'measurement');

  if (data.layoutReview) card.append(layoutCard(data.layoutReview,{onLayoutFocus,onLayoutPower,saveOutputFile,toast}));
  const issues = collectIssues(data);
  if (issues.length) {
    const box = append(card, 'div', '', 'issue-summary-list');
    append(box, 'div', `检出 ${issues.length} 处问题与建议`, 'issue-list-head');
    for (const item of issues.slice(0, 5)) {
      const row = append(box, 'div', '', 'issue-row ' + item.severity);
      const rHead = append(row, 'div', '', 'issue-head');
      const left = append(rHead, 'span', '', 'issue-title-wrap');
      append(left, 'span', item.severityLabel, 'issue-badge ' + item.severity);
      append(left, 'span', item.title, 'issue-title');
      if (item.meta) append(rHead, 'span', item.meta, 'issue-meta');
      if (item.message) append(row, 'div', '问题：' + item.message, 'issue-msg');
      if (item.action) append(row, 'div', '建议：' + item.action, 'issue-fix');
      if (onFocusIssue && (item.locationMm || item.eco)) {
        row.classList.add('clickable');
        row.title = '点击在画布定位此问题';
        row.onclick = () => onFocusIssue(item);
      }
    }
    if (issues.length > 5) {
      append(box, 'div', `其余 ${issues.length - 5} 项可在右侧「待处理问题」查看。`, 'issue-more');
    }
  } else if (data.dfm && !extAnswer && !mockAnswer) {
    append(card, 'div', '未发现制造、孔位或铜距错误。', 'clean-note');
  }

  const processSteps = summarizeProcess(data);
  const deltas = changeDeltas(data);
  if (processSteps.length > 1 || deltas.length > 0) {
    const procBox = append(card, 'div', '', 'process-box');
    append(procBox, 'div', deltas.length ? '操作与更改过程' : '检查与分析过程', 'process-head');
    if (deltas.length) {
      for (const d of deltas) append(procBox, 'div', d, 'change-delta');
    }
    for (const st of processSteps) {
      const row = append(procBox, 'div', '', 'process-step');
      append(row, 'span', '', 'step-dot ' + st.tone);
      append(row, 'span', `${st.label}：${st.detail}`, 'step-text');
    }
  }

  const actions = append(card, 'div', '', 'result-actions');
  function button(label, handler) {
    const btn = append(actions, 'button', label, 'btn btn-ghost');
    btn.type = 'button';
    btn.onclick = async () => {
      btn.disabled = true;
      try { await handler(); } catch (error) { toast(error.message); } finally { btn.disabled = false; }
    };
  }
  if (data.batchProposal) {
    const bp = data.batchProposal;
    const pbox = append(card, 'div', '', 'proposal-box');
    const phead = append(pbox, 'div', '', 'proposal-head');
    append(phead, 'span', `📋 待确认改板方案（共 ${(bp.items ?? []).length} 项）`, 'proposal-title');
    append(phead, 'span', `v${bp.revision ?? 1}`, 'proposal-rev');
    const selectedIds = new Set(bp.selectedItemIds ?? (bp.items ?? []).filter((x) => x.safe && x.checked).map((x) => x.id));
    let nextWidthMm = bp.targetTrackWidthMm;
    const checkInputs = [];
    for (const item of bp.items ?? []) {
      const row = append(pbox, 'div', '', 'proposal-item' + (item.safe ? '' : ' is-blocked'));
      const top = append(row, 'label', '', 'proposal-item-top');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = Boolean(item.safe && selectedIds.has(item.id));
      cb.disabled = !item.safe;
      cb.dataset.itemId = item.id;
      cb.onchange = () => {
        if (cb.checked) selectedIds.add(item.id);
        else selectedIds.delete(item.id);
      };
      top.append(cb);
      checkInputs.push(cb);
      append(top, 'span', cleanStepText(item.title), 'proposal-item-title');
      if (item.meta) append(top, 'span', cleanStepText(item.meta), 'proposal-item-meta');
      append(row, 'div', `${cleanStepText(item.beforeText)} → ${cleanStepText(item.afterText)}`, 'proposal-delta');
      if (!item.safe && item.reason) {
        append(row, 'div', '已拦截：' + cleanStepText(item.reason), 'proposal-warn');
      } else {
        for (const w of item.warnings ?? []) append(row, 'div', '注意：' + cleanStepText(w), 'proposal-note');
      }
      if (item.supportsWidthEdit && onBatchUpdate) {
        const tune = append(row, 'div', '', 'proposal-tune');
        append(tune, 'span', '目标线宽 (mm)');
        const wi = document.createElement('input');
        wi.type = 'number';
        wi.min = '0.13';
        wi.max = '5';
        wi.step = '0.01';
        wi.value = String(nextWidthMm ?? 0.4);
        wi.onchange = () => { const v = wi.valueAsNumber; if (v > 0) nextWidthMm = v; };
        const recheckBtn = append(tune, 'button', '重新预检', 'btn btn-ghost');
        recheckBtn.type = 'button';
        recheckBtn.onclick = async () => {
          recheckBtn.disabled = true;
          try {
            const v = wi.valueAsNumber;
            const res = await onBatchUpdate({
              proposalId: bp.proposalId,
              revision: bp.revision,
              targetTrackWidthMm: Number.isFinite(v) && v > 0 ? v : nextWidthMm,
              selectedItemIds: [...selectedIds],
            });
            if (res?.batchProposal) {
              const replacement = resultCard({ ...data, batchProposal: res.batchProposal }, {
                title, base, post, toast, locate, saveOutputFile, onOpen, onCommit, onVariant,
                onBatchUpdate, onBatchCommit, onRollbackRevision, canRollbackRevision,
                onLayoutFocus, onLayoutPower, onFocusIssue, onToggleStage, onToggleDiff, onReplayChange,
              });
              card.replaceWith(replacement);
            }
          } catch (error) { toast(error.message); }
          finally { recheckBtn.disabled = false; }
        };
        tune.insertBefore(wi, recheckBtn);
      }
    }
    if ((bp.items ?? []).some((i) => i.safe) && onBatchCommit) {
      const pfoot = append(pbox, 'div', '', 'proposal-footer');
      const drcLbl = append(pfoot, 'label', '', 'proposal-drc-check');
      const drcCb = document.createElement('input');
      drcCb.type = 'checkbox';
      drcCb.checked = true;
      drcCb.disabled = !!bp.requireLiveDrc;
      drcLbl.prepend(drcCb, document.createTextNode('提交时检查嘉立创 DRC'));
      const commitBtn = append(pfoot, 'button', '✓ 确认改板并生成副本', 'btn btn-primary');
      commitBtn.type = 'button';
      commitBtn.onclick = async () => {
        const ids = checkInputs.filter((c) => c.checked).map((c) => c.dataset.itemId);
        if (!ids.length) return toast('请至少勾选一项可执行的修改');
        commitBtn.disabled = true;
        const noteEl = append(pbox, 'div', '正在隔离副本上写入并执行格式与 DRC 检查…', 'safety-note');
        try {
          await onBatchCommit({
            proposalId: bp.proposalId,
            revision: bp.revision,
            selectedItemIds: ids,
            sourceSha256: bp.sourceSha256,
            runLiveDrc: drcCb.checked,
          });
          pfoot.replaceChildren(append(document.createElement('span'), 'span', '已提交执行', 'proposal-note'));
        } catch (error) { toast(error.message); commitBtn.disabled = false; }
        finally { noteEl.remove(); }
      };
    }
  }
  for(const suggestion of data.guidance??[]){
    const row=append(card,'details','');
    append(row,'summary','处理建议 · '+suggestion.title);
    append(row,'p',suggestion.advice);
    append(row,'p',suggestion.check);
  }
  if(data.planReason)append(card,'div',data.planReason,'safety-note');
  if(data.sketch){
    const measure=append(card,'div','','measurement');
    function describe(s){
      const text=r=>[r.net,r.viaIndices?.length||r.viaIndex?'跨层 · '+(r.viaIndices?.length||1)+' 个通孔 0.7/0.3 mm':r.layer===1?'顶层':'底层',r.type==='fill'?'实心铜区':(r.widthMm??0.2)+' mm',r.padIds.join(' → '),r.points.map(p=>'('+p.join(', ')+')').join(' → ')+' mm'].join(' · ');
      measure.textContent=s.type==='move'?s.designator+' → PCB ('+s.target.join(', ')+') mm'+(s.follow?' · 含相连导线检查':''):(s.routes??[s]).map(text).join(' / ');
    }
    describe(data.sketch);
    let picker;
    if(data.variants?.length){
      picker=append(card,'select','','plan-selector');
      picker.setAttribute('aria-label','对比布线方案');
      data.variants.forEach((v,i)=>picker.add(new Option((i+1)+' · '+v.label,i)));
      picker.onchange=()=>{
        const choice=data.variants[picker.selectedIndex];
        if(onVariant?.(choice)===false)return toast('请在当前画板重新生成建议');
        Object.assign(data,choice);describe(choice.sketch);
      };
    }
    if(data.proposalId&&onCommit)button('确认写入副本并检查 DRC',async()=>{
      if(picker)picker.disabled=true;
      const progress=append(card,'div','正在复查净距和嘉立创 DRC…','safety-note');
      try {await onCommit(data.proposalId); actions.replaceChildren()} finally {progress.remove()}
    });
  }
  if(data.electrical && data.repair?.gates?.drc?.afterTotal!=null){
    const drc=data.repair.gates.drc;
    append(card,'div','嘉立创 DRC　'+drc.beforeTotal+' → '+drc.afterTotal+' 项','measurement');
  }
  if (data.repairId && data.repair?.committed) {
    const path = '/api/repairs/' + encodeURIComponent(data.repairId);
    button('📥 下载修好的工程 (.zip)', async () => {
      const res = await fetch(base + path + '/archive');
      if (!res.ok) throw new Error('副本已过期或发生变化，请重新生成');
      const blob = await res.blob();
      if (blob.size < 22 || await blob.slice(0, 2).text() !== 'PK') throw new Error('未收到完整的工程压缩包，请检查浏览器的下载设置');
      if (saveOutputFile) return saveOutputFile('PCB-' + data.repairId + '.zip', blob, 'application/zip');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.download = 'PCB-' + data.repairId + '.zip';
      a.href = url;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    });
    let catalog=[];
    const production=append(card,'details','');
    append(production,'summary','生产文件与物料核对');
    const setting=(title,type)=>{
      const label=append(production,'label',title+' ');
      const input=append(label,'input','');
      input.type=type;input.style.maxWidth='100%';
      append(production,'br','');
      return input;
    };
    const batch=setting('板数','number'); batch.value=1;
    const height=setting('限高 mm（选填）','number');
    const list=setting('库存报价 JSON（选填）','file'); list.accept='.json';
    const url=setting('立创单料号签名地址（选填）','password');
    url.autocomplete='off';
    const report=append(production,'div','不会提交订单。仅点击查询时联系立创商城。','safety-note');
    const op=(label,fn)=>{
      const el=append(production,'button',label,'btn btn-ghost');el.type='button';
      el.onclick=async()=>{
        el.disabled=true;
        try{await fn()}catch(e){report.textContent=e.message}finally{el.disabled=false}
      };
    };
    list.onchange=async()=>{
      catalog=[];
      try{
        const rows=JSON.parse(await list.files[0].text());
        if(!Array.isArray(rows))throw Error();
        catalog=rows; report.textContent='已读入 '+rows.length+' 条报价';
      }catch{report.textContent='需要 JSON 数组，已清空报价'}
    };
    op('查询单个料号',async()=>{
      const signedUrl=url.value;url.value='';
      const {row}=await post('/api/lcsc/quote',{signedUrl});
      catalog.unshift(row);
      report.textContent=row.code+' 库存 '+row.stock+' 单价 '+row.price+' '+row.currency;
    });
    const options=()=>({repairId:data.repairId,catalog,quantity:batch.valueAsNumber,heightLimit:height.value?height.valueAsNumber:null});
    op('查看物料与制造预警',async()=>{
      const {review}=await post('/api/production',options());
      report.style.whiteSpace='pre-wrap';
      report.textContent=[review.note,...(review.dfm ? [review.dfm.summary] : []),...review.warnings,...review.items.map(i=>[i.refs.join(' '),i.code??'未匹配',i.needed+' 件','库存 '+(i.stock??'未知'),'小计 '+(i.subtotal??'未知')+' '+(i.currency??''),'备选 '+(i.alternates.join(' ')||'无')].join(' · '))].join('\n');
    });
    op('复查 DRC 并下载生产包',async()=>{
      report.textContent='正在后台核对副本并生成 Gerber、物料清单和贴片坐标…';
      const res=await fetch(base+'/api/production',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...options(),exportFiles:true})});
      if(!res.ok)throw Error((await res.json()).error);
      const blob=await res.blob();
      report.textContent='生产包已生成，请复核物料和工厂工艺。';
      if(saveOutputFile)return saveOutputFile('Production.zip',blob,'application/zip');
      const a=document.createElement('a');a.download='Production.zip';a.href=URL.createObjectURL(blob);a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);
    });
    button('在嘉立创后台验证副本', async () => {
      const opened = await post(path + '/open-in-eda', {});
      if (!opened.closed) onOpen?.(opened);
      toast(opened.closed ? '副本可正常加载，后台会话已关闭' : '已连接嘉立创后台副本');
    });
  }
  const hasChange = (data.afterPcbScene || data.afterAnalysis) && !data.repair?.rolledBack;
  if (data.patchReview) {
    button('Δ 审阅改动明细', () => openPatchReviewDialog(data.patchReview));
  }
  if (data.repairId && data.repair?.committed && canRollbackRevision?.(data.repairId) && onRollbackRevision) {
    button('↩ 回到这之前', () => onRollbackRevision(data.repairId));
  }
  if (hasChange && (onToggleStage || onToggleDiff || onReplayChange)) {
    if (onToggleStage) button('🔀 对比改前/改后', () => onToggleStage(data));
    if (onToggleDiff) button('✨ 高亮更改差异', () => onToggleDiff(data));
    if (onReplayChange) button('▶ 回放更改过程', () => onReplayChange(data));
  }
  const target = targetFor(null, data);
  if (target.primitiveIds?.length || target.netName || target.markers?.length) {
    button('🎯 在嘉立创选中问题位置', () => locate(target));
  }
  const details = append(card, 'details', '');
  append(details, 'summary', '查看执行过程与技术校验');
  const r = data.repair;
  const result = data.analysis?.result;
  const hashes = { '修改前': r?.beforeSha256, '副本': r?.restoredSha256 || r?.afterSha256,
    '原板': result?.baseline?.source_sha256, '当前板': result?.candidate?.source_sha256 ?? data.ledger?.inputs?.candidateSha256,
    '外壳': result?.case_sha256 };
  for (const [key, value] of Object.entries(hashes)) {
    if (value) append(details, 'div', `${key} SHA-256\n${value}`, 'hash');
  }
  for (const step of data.trace ?? []) {
    append(details, 'div', `${step.step} · ${step.tool || step.phase} · ${step.status}\n${plain(step.summary)}`, 'trace-line');
  }
  return card;
}

export { dimensions, postJson, setupModels, setupComposer, plain, verdict, issueName, targetFor, resultCard, errorCard };
