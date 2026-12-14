// The same opt-in controls run in the browser, the desktop and the extension.
export function setupEngineering(root) {
  root.className = 'engineering';
  root.innerHTML = `<summary>联合审查 · 原理图 / 供电 / 模型复核</summary>
    <div class="eng-grid">
      <label class="eng-check"><input id="engNative" type="checkbox" /> 从本工程唯一原理图读取（嘉立创后台）</label>
      <label>原理图网表（可选）
        <input type="file" id="engNetlist" accept=".net,.txt,.json" />
      </label>
      <span>在原理图导出 Protel2 或嘉立创 JSON 网表。仅本机比对，限 UTF-8、1 MB。</span>
      <label class="eng-check"><input type="checkbox" id="engPower" /> 估算电源走线压降与载流</label>
      <fieldset id="engRail" disabled hidden>
        <label>电源网络<input id="engNet" value="3V3" required maxlength="80"></label>
        <label>铜厚<select id="engCopper"><option>1oz</option><option>2oz</option></select></label>
        <label>负载 (A)<input type="number" id="engCurrent" min=".001" max="100" step="any" value="1" required></label>
        <label>标称电压 (V)<input type="number" id="engVoltage" min=".05" max="1000" step="any" value="3.3" required></label>
        <label>压降预算 (%)<input type="number" id="engBudget" min=".01" max="100" step="any" value="3" required></label>
        <label>预计铜温 (°C)<input type="number" id="engTemp" min="-40" max="150" step="any" value="40" required></label>
        <label>允许温升 (°C)<input type="number" id="engRise" min="1" max="100" step="any" value="10" required></label>
        <label>源端引脚（可选）<input id="engFrom" placeholder="U2.2" maxlength="150"></label>
        <label>负载引脚（可选）<input id="engTo" placeholder="U1.6" maxlength="150"></label>
      </fieldset>
      <label>建议先查哪一项<select id="engTeam">
        <option value="off">本地规则检查 · 不调用模型</option>
        <option value="local">本机 Qwen</option>
        <option value="codex">Codex 账号</option>
        <option value="both">Qwen 与 Codex 分别复核</option>
      </select></label>
      <span id="engNotice" hidden></span>
    </div>`;
  const field = name => root.querySelector('#eng'+name);
  field('Native').onchange=()=>{
    field('Netlist').value='';
    field('Netlist').disabled=field('Native').checked;
  };
  field('Power').onchange = () => {
    field('Rail').hidden = field('Rail').disabled = !field('Power').checked;
  };
  field('Team').onchange = () => {
    const notice = field('Notice'), mode = field('Team').value;
    notice.hidden = mode==='off';
    notice.textContent = (mode==='both' || mode==='local' ? 'Qwen 需启动本机模型服务。' : '') +
      (mode==='both' || mode==='codex' ? 'Codex 使用已登录的账号，会联网并消耗额度。' : '') +
      '模型仅接收四项匿名计数。仅本次启用。';
  };
  return async () => {
    const file = field('Netlist').files[0], reviewers=field('Team').value;
    if (!file && !field('Native').checked && !field('Power').checked && reviewers==='off') return;
    const data = {reviewers};
    if (file) {
      if (file.size>1048576 || !file.size) throw Error('请选择 1 MB 以内的非空网表');
      try { data.netlist = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer()); }
      catch { throw Error('无法读取网表，请另存为 UTF-8 后重试'); }
    }
    if (field('Power').checked) {
      if (!field('Rail').querySelectorAll('input:invalid').length) {
        data.power = {net:field('Net').value.trim(),copper:field('Copper').value,
          voltageV:+field('Voltage').value,currentA:+field('Current').value,budgetPct:+field('Budget').value,
          copperC:+field('Temp').value,tempRiseC:+field('Rise').value,
          from:field('From').value.trim(),to:field('To').value.trim()};
        if (!!data.power.from!==!!data.power.to) throw Error('请同时填写源端与负载引脚，或两项都留空');
      } else throw Error('请核对电源分析参数');
    }
    if (field('Native').checked) {
      data.native=true;
      field('Native').checked=false;
      field('Native').onchange();
    }
    field('Team').value='off';
    field('Team').onchange();
    field('Netlist').value='';
    return data;
  };
}
