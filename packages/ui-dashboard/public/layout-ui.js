const names = {decoupling:'去耦电容',crystal:'晶振',esd:'接口保护',power:'电源线宽'};
const labels = {review:'超出偏好',unknown:'证据不足',within:'范围内'};
const statusLine = r => Object.entries(r.counts).map(([k,n]) => labels[k]+' '+n).join(' · ');
const format = n => Number(n.toFixed(5))+' mm';
const describe = r => r.category === 'power' ? r.net+' · 最窄线段'
  : r.anchors.map(a => a.label).join(' → ')+' · '+r.net;
const value = r => (r.measuredMm == null ? '未匹配' : format(r.measuredMm))+
  ' / '+(r.category === 'power' ? '至少 ' : '至多 ')+format(r.limitMm);
const preference = report => Object.keys(names).map(k => names[k]+' '+format(report.profile[k==='power'?'powerWidthMm':k+'Mm'])).join(' · ');
const el = (tag,parent,text,cls) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  parent?.append(node);
  return node;
};

const faults = {partMissing:'缺少器件',pinMissing:'未找到引脚',ambiguous:'引脚网络不唯一',duplicate:'重复位号',
  footprint:'封装名不同',unassigned:'板上空网',merged:'网络合并',split:'网络拆分',unexpectedConnection:'预期空网',
  netMismatch:'网络名不同',extraPin:'网表未列引脚',boardOnly:'仅板上器件'};
const priorities = {schematic:'先核对原理图与焊盘网络',power:'先查压降与窄线',layout:'先查布局与线宽',missing:'先补充缺失的证据'};
const decisions = {agree:'优先项一致',differ:'意见不同，请结合证据判断',partial:'部分可用',single:'单模型建议',
  nothing:'没有待复核项，未调用模型',unavailable:'未取得有效建议'};
const number = n=>Number(n.toFixed(3)).toString();

function renderEngineering(box,report,button,focus,precheck) {
  function section(cls,title) {
    const wrap=el('section',box,null,'eng-result '+cls);
    el('strong',wrap,title);
    return wrap;
  }
  function locate(root,text,row) {
    if (button && focus && row.anchors.length) button(root,text,()=>focus(row),'layout-location');
    else el('div',root,text);
  }
  const {schematic:s,power:p,consultation:team} = report;
  if (s) {
    const wrap=section('eng-schematic','原理图对照 · '+s.matched+' / '+s.pins+' 个引脚一致');
    el('p',wrap,(s.compared?'已核对 '+s.compared+' 个引脚':'未匹配到可比对引脚')+' · '+s.total+' 项待确认');
    const rows = el(button?'div':'section',wrap,null,'eng-rows');
    for (const r of s.findings) locate(rows,r.label+' · '+faults[r.code]+'　'+r.expected+' → '+r.observed,r);
    if (s.omitted) el('p',wrap,'另有 '+s.omitted+' 项未展开，请分区核对。');
    if (s.repeated) el('p',wrap,'合并 '+s.repeated+' 条同号同网的重复引脚记录。');
    el('p',wrap,s.note);
    const more=el('details',wrap);
    el('summary',more,'网表版本 · '+s.format);
    if (s.linked) el('p',more,'本工程 · '+s.linked.pages+' 页 · 版本 '+s.linked.version);
    el('code',more,'SHA-256 '+s.sha256);
  }
  if (p) {
    const cfg=p.profile, path=p.path;
    const wrap=section('eng-power',p.net+' · 直流供电估算');
    el('p',wrap,cfg.currentA+' A · '+cfg.voltageV+' V · '+cfg.copper+' · 铜温 '+cfg.copperC+' °C · 温升 '+cfg.tempRiseC+' °C');
    el('div',wrap,'压降预算 '+number(p.budgetMv)+' mV · '+p.count+' / '+p.total+' 段需复核 · '+p.unknown+' 段无法计量');
    el('p',wrap,path.reason ?? (cfg.from+' → '+cfg.to+' · '+number(path.lengthMm)+' mm · '+number(path.dropMv)+' mV · '+
      number(path.dropPct)+'% · '+(path.status==='review'?'超出预算':'预算内')));
    const rows=el(button?'div':'section',wrap,null,'eng-rows');
    for (const r of p.items) {
      const row=el('div',rows);
      locate(row,'L'+r.layerId+' · '+number(r.widthMm)+' × '+number(r.lengthMm)+' mm　'+number(r.dropMv)+' mV',r);
      el('p',row,number(r.resistanceMilliOhm)+' mΩ · '+number(r.lossMw)+' mW · 参考 '+number(r.safeCurrentA)+' A'+
        (r.narrow?' · 偏窄':'')+(r.overBudget?' · 压降超预算':''));
    }
    if (p.omitted) el('p',wrap,'优先列出需复核的高压降段，共显示 40 段，另有 '+p.omitted+' 段。');
    el('p',wrap,p.note);
    if (p.editable) {
      const label='建议线宽 '+p.limitMm+' mm';
      if (button && precheck) button(wrap,'预检'+label,()=>precheck(p),'layout-plan');
      else el('strong',wrap,label);
    }
  }
  if (team) {
    const wrap=section('eng-team','模型复核 · '+decisions[team.status]);
    for (const v of team.votes) el('p',wrap,(v.model || v.provider)+' · '+(v.status==='ok'?priorities[v.key]:
      v.status==='unsupported'?'建议缺少证据，已忽略':('暂不可用 '+v.code)));
    el('p',wrap,'只按匿名计数建议排查顺序。模型不能修改图页或放行工程。');
  }
}

// Render only text nodes from board data. No absolute paths, model configuration,
// remote resources or executable scripts are included in the standalone report.
function reportHtml(report) {
  const main = el('main');
  el('h1',main,'电赛审板');
  el('strong',main,statusLine(report));
  el('p',main,preference(report));
  if (report.profile.powerNets.length) el('p',main,'额外电源网 '+report.profile.powerNets.join('、'));
  el('p',main,report.note);
  el('code',main,'PCB SHA-256 '+report.sourceSha256);
  if (report.omitted) el('p',main,'另有 '+report.omitted+' 项未列出。');
  renderEngineering(main,report);
  const table = el('table',main), head = el('tr',table);
  for (const h of ['项目','位置与网络','实测 / 偏好','依据与复核建议']) el('th',head,h);
  for (const r of report.findings) {
    const row = el('tr',table);
    el('td',row,names[r.category]+' · '+labels[r.status]);
    const evidence = el('td',row,describe(r));
    for (const a of r.anchors) el('small',evidence,'L'+a.layerId+' ('+a.xy.join(', ')+') mm · '+a.id);
    el('td',row,value(r));
    el('td',row,r.note);
  }
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<title>电赛审板</title><style>body{color:#152d46;font:15px/1.6 system-ui;max-width:1080px;margin:4% auto;padding:0 3%;overflow-wrap:anywhere}'+
    'table{border-collapse:collapse;width:100%;margin-top:24px;text-align:left}tr{break-inside:avoid}td,th{border-bottom:1px solid #cbd5e1;padding:10px}'+
    'th{background:#ecf4fa}small{display:block;color:#526782}strong{color:#0b716d}</style>'+main.outerHTML+'</html>';
}

export function layoutCard(report,{onLayoutFocus,onLayoutPower,saveOutputFile,toast}) {
  const box = el('section',null,null,'layout-review');
  const button = (parent,label,action,cls='') => {
    const b = el('button',parent,label,cls);
    b.type = 'button';
    b.onclick = async () => {
      b.disabled = true;
      try { await action(); } catch (e) { toast(e.message); } finally { b.disabled = false; }
    };
    return b;
  };
  renderEngineering(box,report,button,onLayoutFocus,onLayoutPower);
  const toolbar = el('div',box,null,'layout-filters');
  const list = el('div',box,null,'layout-list');
  const filters = new Map();
  function show(category) {
    for (const [k,b] of filters) b.setAttribute('aria-pressed',String(k === category));
    list.replaceChildren();
    const results = report.findings.filter(r => !category || category === r.category);
    let count = 0;
    function more() {
      for (const r of results.slice(count,count+8)) {
        const row = el('article',list,null,'layout-item '+r.status);
        const title = el('div',row,null,'layout-meta');
        el('b',title,names[r.category]);
        el('span',title,labels[r.status]);
        if (onLayoutFocus) {
          const b = button(row,describe(r),() => onLayoutFocus(r),'layout-location');
          b.title = '在画布上定位'+(r.anchors.length===2?'两个焊盘':'图元');
        } else el('strong',row,describe(r));
        el('div',row,value(r),'layout-value');
        el('p',row,r.note);
        if (r.category === 'power' && r.editable && onLayoutPower)
          button(row,'预检加粗至 '+format(r.limitMm),() => onLayoutPower(r),'layout-plan');
      }
      count += 8;
      if (count < results.length) {
        const next = button(list,'再看 '+Math.min(8,results.length-count)+' 项',() => { next.remove(); more(); });
      }
    }
    more();
    if (!results.length) el('p',list,report.byCategory[category]?'结果已截断，请缩小检查范围。':'未匹配到可检查的图元。');
  }
  for (const [key,n] of [['',report.total],...Object.entries(report.byCategory)])
    filters.set(key,button(toolbar,(names[key] || '全部')+' '+n,() => show(key)));
  show('');
  if (report.omitted) el('p',box,'还有 '+report.omitted+' 项未列出，统计已包含全部。');
  const help = el('details',box);
  el('summary',help,'检查依据与范围');
  el('p',help,preference(report));
  if (report.profile.powerNets.length) el('p',help,'额外电源网 '+report.profile.powerNets.join('、'));
  el('p',help,report.note);
  const downloads = el('div',box,null,'layout-exports');
  for (const ext of ['html','json']) button(downloads,ext==='html'?'导出审板报告':'导出审板 JSON',async () => {
    const name = 'PCB-layout-'+report.sourceSha256.slice(0,12)+'.'+ext;
    const type = ext==='html'?'text/html':'application/json';
    const blob = new Blob([ext==='html'?reportHtml(report):JSON.stringify(report,null,2)],{type});
    if (saveOutputFile) return saveOutputFile(name,blob,type);
    const a = el('a');
    a.download = name;
    a.href = URL.createObjectURL(blob);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href),30000);
  });
  return box;
}
