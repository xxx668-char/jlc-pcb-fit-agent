const $ = (id) => document.getElementById(id);
function read(key, fallback) {
  try { return JSON.parse(localStorage.getItem('pcb-fit.' + key)) ?? fallback; }
  catch { return fallback; }
}
function write(key, value) {
  try { localStorage.setItem('pcb-fit.' + key, JSON.stringify(value)); return true; }
  catch { return false; }
}

const activities = { batch_inspect_pcb: '综合巡检', inspect_pcb_board: '读取图元', focus_pcb_target: '定位选区', analyze_enclosure_fit: '核对外壳和孔位',
  scan_copper_obstacles: '检查铜距', gated_trim_edge: '内缩板边并复验', gated_move_npth_hole: '移动安装孔并复验',
  gated_repair_outline: '复验板框', gated_repair_hole: '复验孔位', build_eco_checklist: '整理待处理问题' };
function requestError(data, status) {
  const error = new Error(data.error || '请求失败（' + status + '）');
  if (data.stale) Object.assign(error, { stale: true, rebindRequired: true });
  return error;
}
async function postJson(url, body, signal, progress) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(progress && { Accept: 'application/x-ndjson' }) },
    body: JSON.stringify(body), signal });
  if (res.headers.get('Content-Type')?.includes('ndjson')) {
    let buf = '', finalResult;
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      const lines = (buf + chunk).split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const event = JSON.parse(line);
        if (event.result) {
          if (!event.result.ok) throw requestError(event.result, res.status);
          finalResult = event.result;
        }
        if (event.progress) progress?.((activities[event.progress.tool] || '整理证据') +
          (event.progress.status === 'running' ? '…' : ' · 等待下一步…'));
      }
    }
    if (finalResult) return finalResult;
    throw new Error('分析连接中断，未收到最终检查结果');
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
      <header><h2 id="modelTitle">模型设置（DeepSeek / 中转站）</h2>
        <button type="button" class="btn btn-ghost" id="closeSettings" aria-label="关闭">×</button></header>
      <label>模型服务<select id="agentProvider"></select></label>
      <div id="modelFields">
        <label>接口地址（Base URL）<input id="agentBaseUrl" type="url" placeholder="https://api.openai.com/v1" autocomplete="off"></label>
        <label>API Key<input id="agentApiKey" type="password" autocomplete="off" spellcheck="false"></label>
        <div class="model-line"><label>模型名称<input id="agentModel" type="text" autocomplete="off"></label>
          <button class="btn btn-ghost" id="btnLoadModels" type="button">拉取模型列表</button></div>
        <select id="modelList" aria-label="选择已拉取的模型" hidden></select>
        <p>密钥保存在此浏览器的本地存储中，请仅在可信设备使用。清空密钥后保存即可移除。测试连接可能产生少量费用。</p>
      </div>
      <p id="demoNote">免配演示使用内置规则，不发起模型请求。直接试试“右边内缩 0.25 mm”。</p>
      <p id="localNote" hidden>本机 Qwen 在 4184 端口运行。选中图元后提问，或输入“右边内缩 0.25 mm”。如未启动，请在项目目录运行 npm run model:local。</p>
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
    $('modelFields').hidden = $('btnTestConnection').hidden = demo;
    $('demoNote').hidden = !demo;
    $('localNote').hidden = p.id!=='local-qwen';
    const previous = saved[p.id] ?? {};
    base.value = demo ? '' : previous.baseUrl || p.baseUrl;
    model.value = previous.model || p.defaultModel;
    secret.value = previous.apiKey || '';
    secret.placeholder = p.configured ? '可留空使用本地配置' : '填写此服务的密钥';
    base.required = model.required = !demo;
  }
  function current() {
    return { provider: select.value, baseUrl: base.value.trim(), model: model.value.trim(), apiKey: secret.value.trim() };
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
    saved = { ...saved, provider, [provider]: provider === 'mock' ? {} : fields };
    label();
    dialog.close();
    toast(write('models', saved) ? '模型设置已保存' : '浏览器禁用了存储，本次设置仅在当前页面有效');
  };
  return { config, setProviders(providers) {
    catalog = providers;
    const order = ['mock', 'deepseek', 'relay', 'local-qwen'];
    const rank = (p) => order.includes(p.id) ? order.indexOf(p.id) : order.length;
    select.replaceChildren(...[...providers].sort((a, b) => rank(a) - rank(b)).map((p) => new Option(p.label, p.id)));
    label();
  } };
}

function setupComposer({ input, send, stop, submit, toast, lock = [] }) {
  const draftKey = 'draft.' + input.id;
  input.value = read(draftKey, input.value);
  input.oninput = () => write(draftKey, input.value);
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
  async function run() {
    if (controller || send.disabled) return;
    const task = input.value.trim();
    if (!task) return toast('请先输入问题或选择常用指令');
    controller = new AbortController();
    const previous = lock.map((el) => el.disabled);
    lock.forEach((el) => { el.disabled = true; });
    send.disabled = true;
    send.classList.add('hidden');
    stop.classList.remove('hidden');
    input.setAttribute('aria-busy', 'true');
    try {
      await submit(task, controller.signal);
    } catch (err) {
      toast(controller.signal.aborted ? '已停止生成' : err.message);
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

function append(parent, tag, text, cls = '') {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  parent.append(el);
  return el;
}
function resultCard(data, { title, base = '', post, toast, locate, saveOutputFile, onOpen, onCommit, onVariant }) {
  const card = document.createElement('article');
  card.className = 'assistant-result';
  const [tone, status, note] = verdict(data);
  const head = append(card, 'header', '');
  append(head, 'strong', title || 'AI 改板助手');
  append(head, 'span', status, 'result-status ' + tone);
  const issue = data.ecoItems?.[0];
  const answer = data.modelInfo?.provider !== 'mock' && data.assistantMessage?.trim();
  append(card, 'div', answer || (issue ? plain(issue.message) : note), 'answer');
  if ((answer || issue) && tone !== 'pass') append(card, 'div', note, 'safety-note');
  if (data.modelError) append(card, 'div', data.modelError, 'safety-note');
  for (const p of (data.selection ?? []).slice(0, 4)) {
    append(card, 'div', [p.designator || p.pin || p.id, p.net, p.holeMm ? '孔径 ' + p.holeMm + ' mm' : '',
      'PCB (' + p.xyMm.join(', ') + ') mm'].filter(Boolean).join(' · '), 'measurement');
  }
  for (const line of measurements(data)) append(card, 'div', line, 'measurement');
  const actions = append(card, 'div', '', 'result-actions');
  function button(label, handler) {
    const btn = append(actions, 'button', label, 'btn btn-ghost');
    btn.type = 'button';
    btn.onclick = async () => {
      btn.disabled = true;
      try { await handler(); } catch (error) { toast(error.message); } finally { btn.disabled = false; }
    };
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
    button('🚀 在嘉立创打开修好的板子', async () => {
      const opened = await post(path + '/open-in-eda', {});
      onOpen?.(opened);
      toast('已在嘉立创打开工程副本');
    });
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

export { dimensions, postJson, setupModels, setupComposer, plain, verdict, issueName, targetFor, resultCard };
