// The model only sees a bounded excerpt. Match whole designators and pins
// before truncating so C1 never scores a hit on C10.
export function layoutContext(report,text,selectedIds = []) {
  const requested = new Set(text.toUpperCase().match(/[A-Z]+[0-9]+(?:\.[A-Z0-9]+)?/g) ?? []);
  const selected = new Set(selectedIds);
  const ranked = report.findings.map(row => {
    let score = 0;
    for (const pin of row.anchors) {
      if (selected.has(pin.id)) score += 1;
      if (pin.kind !== 'pad') continue;
      const label = String(pin.label).toUpperCase();
      if (requested.has(label)) score += 8;
      else if (requested.has(label.split('.')[0])) score += 3;
    }
    return {row,score};
  }).sort((a,b)=>b.score-a.score);
  const rows = ranked.map(r=>r.row);
  const best = new Set(ranked.filter(r=>r.score && r.score===ranked[0].score).map(r=>r.row.category));
  const topics = Object.entries({crystal:/晶振|晶体振荡|XTAL/i,decoupling:/去耦|旁路电容/,
    esd:/接口保护|静电保护|ESD|TVS/i,power:/电源线宽|供电走线/}).filter(([,pattern])=>pattern.test(text));
  const category = topics.length === 1 ? topics[0][0] : topics.length > 1 ? 'all' :
    best.size === 1 ? [...best][0] : /^(?:请)?(?:只读)?电赛审板[。！! ]*$/.test(text) ? 'all' : null;
  return {rows,category};
}

export function compactLayout(report,text,selectedIds) {
  if (report.schematic || report.power) {
    const {schematic,power,...local} = report;
    report = local;
  }
  if (report.findings.length <= 12) return report;
  const {rows,category} = layoutContext(report,text,selectedIds);
  const chosen = new Set();
  for (const kind of Object.keys(report.byCategory)) {
    const row = rows.find(r=>r.category===kind);
    if (row) chosen.add(row);
  }
  for (const row of [...rows.filter(r=>r.category===category),...rows]) {
    if (chosen.size >= 12) break;
    chosen.add(row);
  }
  const findings = rows.filter(r=>chosen.has(r));
  return {...report,findings,omitted:report.total-findings.length};
}
