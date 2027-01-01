// Shared report names for downloads and browser print dialogs.
function reportName(page, topic, start, end) {
  const date = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? String(s).split('-').reverse().join('-') : '';
  return [page, topic, date(start), date(end) && end !== start ? date(end) : '']
    .filter(Boolean).join(' - ').replace(/[<>:"/\\|?*]/g,'-');
}
function printNamedReport(name, print = () => window.print()) {
  const original = document.title;
  document.title = name;
  const restore = () => {
    document.title = original;
    window.removeEventListener('afterprint', restore);
  };
  window.addEventListener('afterprint', restore);
  try { print(); } catch (e) { restore(); throw e; }
}
// Monthly service billing. Contract quantities are independent of roster headcount.
function createInvoiceSummary({ ref, computed, days, cycleContext, cycleId, dayNumber, groups,
  codes, board, reductions, shiftEnded, loadConfig, saveConfig, dataReady }) {
  const defaults = [
    ['siteManager','Site Manager','4900379026',1,41878],
    ['fireman','Security Fire Man','4900379026',2,41878],
    ['seniorSup','Senior Supervisor','4900379026',1,31906],
    ['reception','Reception / Lady','4900379026',2,31078],
    ['admin','Admin','4900379026',4,29690],
    ['supervisor','Supervisor','4900379026',2,31906],
    ['asstSup','Asst. Supervisor','4900379026',2,29690],
    ['cctv','CCTV','4900379026',3,31906],
    ['driver','Emergency Guard','4900379026',4,29690],
    ['guard','Guard','4900379026',10,29690],
    ['receptionGuard','Reception Guard','4900379026',1,29690],
    ['mc','Guard (MC)','4900377008',2,29690],
    ['extraFire','Extra Fire Man','4900379027',1,41878],
    ['extraGuard','Extra Guard','4900379027',3,29690]
  ].map(([id,name,po,qty,rate]) => ({id,name,po,qty,rate}));
  const defaultPos = [
    {id:'4900379026',number:'4900379026',name:'PLT'},
    {id:'4900377008',number:'4900377008',name:'MC'},
    {id:'4900379027',number:'4900379027',name:'Fire Man / Guard'}
  ];
  const purchaseOrders = ref(defaultPos.map(p => ({...p,cycle:p.id === '4900379027' ? '1-end' : '23-22',start:'',end:''})));
  const selectedMonth = ref('');
  const outputPo = ref('');
  const reportScope = ref('');
  const manualPoIds = ref(null);
  const referenceDefaults = [
    ['Site Manager','Site Manager',1,41878], ['Fireman','Fireman',3,41878],
    ['Senior Supervisor','Supervisor',1,31906], ['Supervisor','Supervisor',2,31906],
    ['CCTV','Supervisor',3,31906], ['Assistant Supervisor','Guard',2,29690],
    ['Admin','Guard',4,29690], ['Emergency Guard','Guard',4,29690],
    ['Guard','Guard',16,29690], ['Reception','Reception',2,31078]
  ].map(([site,group,qty,rate],i) => ({id:'ref-'+i,site,group,qty,rate}));
  const positionReference = ref(referenceDefaults.map(r => ({...r})));
  const referenceMessage = ref('');
  function addReference() { positionReference.value.push({id:newId('ref'),site:'',group:'',qty:0,rate:0}); }
  function removeReference(id) { positionReference.value = positionReference.value.filter(r => r.id !== id); }
  async function saveReference() {
    if (!loaded.value || busy.value) return;
    if (positionReference.value.some(r => !r.site.trim() || !r.group.trim() || !Number.isInteger(Number(r.qty)) || Number(r.qty)<0 || !Number.isFinite(Number(r.rate)) || Number(r.rate)<0)) {
      referenceMessage.value = 'กรุณาระบุชื่อ จำนวน และราคาให้ครบ'; return;
    }
    busy.value = true;
    try {
      const stored = await loadConfig();
      const base = stored || {lines:lines.value,purchaseOrders:purchaseOrders.value,mapping:mapping.value,confirmed:confirmed.value,note:note.value,customPeriods:customPeriods.value};
      await saveConfig(JSON.parse(JSON.stringify({...base,positionReference:positionReference.value})));
      referenceMessage.value = 'บันทึกตารางเทียบแล้ว';
    } catch(e) { referenceMessage.value = 'บันทึกตารางเทียบไม่สำเร็จ'; }
    finally { busy.value = false; }
  }
  function printReference() {
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;left:-10000px;width:900px;height:600px';
    const esc = v => String(v ?? '').replace(/[&<>"']/g,c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const rows = positionReference.value.map(r => '<tr>'+[r.site,r.group,r.qty,money(r.rate),money(Number(r.qty)*Number(r.rate))].map(v => '<td>'+esc(v)+'</td>').join('')+'</tr>').join('');
    frame.srcdoc = '<!doctype html><meta charset="utf-8"><title>ตารางเทียบตำแหน่งกับ PO</title><style>body{font:14px Arial,sans-serif}table{border-collapse:collapse;width:100%}td,th{border:1px solid #abc;padding:8px}th{background:#dbeafe}*{print-color-adjust:exact}</style><h2>ตารางเทียบตำแหน่งหน้างานกับ PO</h2><table><tr><th>ตำแหน่งหน้างาน</th><th>กลุ่มตาม PO</th><th>คน</th><th>ราคาต่อคน</th><th>รวม</th></tr>'+rows+'</table>';
    frame.onload = () => { frame.contentWindow.addEventListener('afterprint',()=>setTimeout(()=>frame.remove(),300),{once:true}); frame.contentWindow.print(); };
    document.body.appendChild(frame);
  }
  const customPeriods = ref({});
  const billingMonth = computed(() => selectedMonth.value || days.value.at(-1)?.dateString.slice(0,7) || '');
  function setPeriod(id, field, value) {
    const key = billingMonth.value;
    const current = customPeriods.value[key]?.[id] || poWindow(purchaseOrders.value.find(p => p.id === id));
    customPeriods.value = {...customPeriods.value,[key]:{...customPeriods.value[key],[id]:{...current,[field]:value}}};
    invalidate();
  }
  function resetPeriod(id) {
    const current = {...customPeriods.value[billingMonth.value]};
    delete current[id];
    customPeriods.value = {...customPeriods.value,[billingMonth.value]:current};
    invalidate();
  }
  const poNumber = id => purchaseOrders.value.find(p => p.id === id)?.number || id;
  let nextId = 0;
  const newId = prefix => prefix + '-' + Date.now() + '-' + (++nextId);
  const lines = ref(defaults.map(x => ({...x})));
  const mapping = ref({});
  const confirmed = ref(false);
  const saved = ref(false);
  const message = ref('');
  const loaded = ref(false);
  const busy = ref(false);
  const note = ref('');
  const groupDefault = {admin1:'admin',admin2:'admin',reception:'reception',driver:'driver'};
  const fallback = (key, code) => {
    if (code === 'D24') return 'extraFire';
    return groupDefault[key] || key;
  };
  const slots = computed(() => {
    const map = new Map();
    reportDays().forEach(d => ['D','N'].forEach(shift => groups(d.date, shift).forEach(g => {
      (codes[shift][g.key] || []).slice(0,g.count).forEach(code => {
        if (!map.has(code)) map.set(code,{code,shift,group:g.key,label:g.label,defaultId:fallback(g.key,code)});
      });
    })));
    return [...map.values()].sort((a,b) => a.code.localeCompare(b.code));
  });
  const slotId = slot => {
    const id = Object.prototype.hasOwnProperty.call(mapping.value,slot.code) ? mapping.value[slot.code] : slot.defaultId;
    return lines.value.some(l => l.id === id) ? id : '';
  };
  const unmappedSlots = computed(() => slots.value.filter(s => !slotId(s)));
  const guardSlots = computed(() => slots.value.filter(s => s.group === 'guard'));
  const guardLines = computed(() => lines.value.filter(l =>
    ['guard','mc','receptionGuard','extraGuard'].includes(l.id) ||
    ['guard','mc','receptionGuard','extraGuard'].includes(l.sourceId)));
  function setSlot(code, id) {
    mapping.value = {...mapping.value,[code]:id};
    invalidate();
  }
  const mappingSummary = computed(() => lines.value.map(l => ({
    id:l.id,name:l.name,po:l.po,count:slots.value.filter(s => slotId(s) === l.id).length
  })));
  function confirmMappings() {
    if (!confirmed.value) { markDirty(); return; }
    if (unmappedSlots.value.length || result.value.issues.some(x => x.startsWith('ยังไม่มีรหัสจุดที่จับคู่'))) {
      confirmed.value = false;
      message.value = 'กรุณาตรวจรหัสจุดที่ยังว่างและตำแหน่ง PO ที่ยังไม่มีรหัสจับคู่';
      markDirty();
      return;
    }
    const next = {...mapping.value};
    slots.value.forEach(s => { next[s.code] = slotId(s); });
    mapping.value = next;
    markDirty();
  }
  let editVersion = 0;
  const markDirty = () => {
    editVersion++;
    saved.value = false;
    message.value = 'มีการเปลี่ยนแปลงที่ยังไม่ได้บันทึก';
  };
  const invalidate = () => { confirmed.value = false; markDirty(); };
  function addPo() {
    purchaseOrders.value.push({id:newId('po'),number:'',name:'',cycle:'23-22',start:'',end:''});
    invalidate();
  }
  function renewPo(id) {
    const old = purchaseOrders.value.find(p => p.id === id);
    if (!old) return;
    if (purchaseOrders.value.some(p => p.previous === id)) { message.value = 'PO นี้มีรายการต่ออายุแล้ว'; return; }
    const next = newId('po');
    purchaseOrders.value.push({...old,id:next,number:'',start:'',end:'',previous:id,previousEnd:old.end || ''});
    lines.value.filter(l => l.po === id).forEach(l =>
      lines.value.push({...l,id:newId('line'),po:next,sourceId:l.id}));
    invalidate();
  }
  function renewalStart(p) {
    const old = purchaseOrders.value.find(x => x.id === p.previous);
    if (old && p.start) {
      const d = new Date(p.start+'T12:00:00');
      d.setDate(d.getDate()-1);
      old.end = iso(d);
    }
    invalidate();
  }
  function expiryLabel(p) {
    if (!p.end) return '';
    const now = new Date();
    const today = Date.UTC(now.getFullYear(),now.getMonth(),now.getDate());
    const end = new Date(p.end+'T12:00:00');
    const left = Math.round((Date.UTC(end.getFullYear(),end.getMonth(),end.getDate())-today)/86400000);
    return left < 0 ? 'หมดอายุแล้ว' : left <= 7 ? 'ใกล้หมดอายุ '+left+' วัน' : left <= 30 ? 'จะหมดอายุใน '+left+' วัน' : '';
  }
  function iso(d) {
    return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  }
  function poWindow(p) {
    const [y,month] = billingMonth.value.split('-').map(Number);
    if (!y || !month) return {start:'',end:'',count:0};
    const m=month-1, custom=customPeriods.value[billingMonth.value]?.[p?.id];
    const start = custom?.start ? new Date(custom.start+'T12:00:00') : p?.cycle === '1-end' ? new Date(y,m,1) : new Date(y,m-1,23);
    const end = custom?.end ? new Date(custom.end+'T12:00:00') : p?.cycle === '1-end' ? new Date(y,m+1,0) : new Date(y,m,22);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end < start) return {start:'',end:'',count:0};
    const count = Math.round((Date.UTC(end.getFullYear(),end.getMonth(),end.getDate()) -
      Date.UTC(start.getFullYear(),start.getMonth(),start.getDate()))/86400000)+1;
    return {start:iso(start),end:iso(end),count};
  }
  function activeOn(p, date) {
    if (!p) return false;
    const w=poWindow(p);
    return date >= w.start && date <= w.end && (!p.start || date >= p.start) && (!p.end || date <= p.end);
  }
  const eligiblePos = computed(() => purchaseOrders.value.filter(p => {
    const w = poWindow(p);
    return w.count > 0 && w.count <= 62 && (!p.start || p.start <= w.end) && (!p.end || p.end >= w.start);
  }));
  const selectedPoIds = computed(() => eligiblePos.value
    .filter(p => manualPoIds.value === null || manualPoIds.value.includes(p.id)).map(p => p.id));
  function toggleReportPo(id, checked) {
    const ids = new Set(selectedPoIds.value);
    if (checked) ids.add(id); else ids.delete(id);
    manualPoIds.value = [...ids];
  }
  function resetReportPos() { manualPoIds.value = null; outputPo.value = ''; }
  function includedPo(p) {
    return !!p && (reportScope.value ? p.id === reportScope.value : selectedPoIds.value.includes(p.id));
  }
  function reportDays() {
    const included = purchaseOrders.value.filter(includedPo);
    const windows = included.map(poWindow).filter(w => w.count > 0 && w.count <= 62);
    if (!windows.length) return [];
    const start = new Date(windows.map(w => w.start).sort()[0]+'T12:00:00');
    const end = new Date(windows.map(w => w.end).sort().at(-1)+'T12:00:00');
    const out=[];
    for (let d=new Date(start); d <= end; d.setDate(d.getDate()+1)) {
      if (included.some(p => activeOn(p,iso(d)))) out.push({date:new Date(d),dateString:iso(d)});
    }
    return out;
  }
  function removePo(id) {
    const removed = purchaseOrders.value.find(p => p.id === id);
    if (lines.value.some(l => l.po === id)) { message.value = 'กรุณาย้ายตำแหน่งออกจาก PO นี้ก่อน'; return; }
    if (removed?.previous) {
      const old = purchaseOrders.value.find(p => p.id === removed.previous);
      if (old) old.end = removed.previousEnd || '';
    }
    purchaseOrders.value = purchaseOrders.value.filter(p => p.id !== id);
    invalidate();
  }
  function addLine(po) {
    lines.value.push({id:newId('line'),name:'',po,qty:0,rate:0});
    invalidate();
  }
  function removeLine(id) {
    if (!window.confirm('ลบตำแหน่งนี้ออกจากสรุปวางบิล? กรุณาจับคู่รหัสจุดใหม่ก่อนบันทึก')) return;
    lines.value = lines.value.filter(l => l.id !== id);
    slots.value.forEach(s => { if (slotId(s) === id) mapping.value[s.code] = ''; });
    invalidate();
  }
  const isFinal = () => confirmed.value && saved.value && loaded.value && dataReady() &&
    result.value.issues.length === 0 && result.value.totals.pending === 0;
  function applyConfig(c) {
    if (!c || !Array.isArray(c.lines)) return;
    if (Array.isArray(c.positionReference)) positionReference.value = c.positionReference;
    customPeriods.value = c.customPeriods || {};
    purchaseOrders.value = Array.isArray(c.purchaseOrders) && c.purchaseOrders.length
      ? c.purchaseOrders.map(p => ({...p,cycle:p.cycle || '23-22',start:p.start || '',end:p.end || ''})) : defaultPos.map(p => ({...p,cycle:'23-22',start:'',end:''}));
    lines.value = c.lines.filter(l => l && l.id).map(l => ({
      id:l.id,sourceId:l.sourceId || '',name:String(l.name || ''),po:l.po,qty:Math.max(0,Number(l.qty)||0),rate:Math.max(0,Number(l.rate)||0)
    }));
    mapping.value = c.mapping && typeof c.mapping === 'object' ? {...c.mapping} : {};
    confirmed.value = c.confirmed === true;
    saved.value = true;
    note.value = String(c.note || '');
  }
  async function initialize() {
    if (busy.value) return;
    busy.value = true;
    try {
      const c = await loadConfig();
      applyConfig(c);
      loaded.value = true;
      message.value = c ? 'โหลดการตั้งค่าแล้ว' : 'ใช้ราคาเริ่มต้นจาก Draft กรุณาตรวจการจับคู่จุดกับ PO';
    } catch (e) {
      message.value = 'โหลดการตั้งค่าไม่ได้ กรุณาลองอีกครั้ง';
      loaded.value = false;
    } finally { busy.value = false; }
  }
  async function save() {
    if (!loaded.value || busy.value) return;
    const poValues = purchaseOrders.value.map(p => String(p.number || '').trim());
    if (!poValues.length || !lines.value.length || poValues.some(p => !p) || new Set(poValues).size !== poValues.length ||
      lines.value.some(l => !String(l.name || '').trim() || !purchaseOrders.value.some(p => p.id === l.po))) {
      message.value = 'กรุณาระบุเลข PO ที่ไม่ซ้ำ ชื่อตำแหน่ง และ PO ของทุกตำแหน่ง'; return;
    }
    if (lines.value.some(x => !Number.isFinite(Number(x.rate)) || Number(x.rate)<0 ||
      !Number.isInteger(Number(x.qty)) || Number(x.qty)<0)) {
      message.value = 'จำนวนและราคาต้องเป็นตัวเลขที่ถูกต้อง'; return;
    }
    if (purchaseOrders.value.some(p => (p.start && p.end && p.start > p.end) ||
      (p.previous && (!p.start || !purchaseOrders.value.some(o => o.id === p.previous && o.end && o.end < p.start))))) {
      message.value = 'กรุณาตรวจวันเริ่มและวันสิ้นสุด PO ใหม่และเดิมไม่ให้ทับกัน'; return;
    }
    if (purchaseOrders.value.some(p => !poWindow(p).count || poWindow(p).count > 62)) {
      message.value = 'กรุณาระบุช่วงวางบิลที่ถูกต้อง ไม่เกิน 62 วันต่อ PO'; return;
    }
    busy.value = true;
    const versionToSave = editVersion;
    try {
      await saveConfig(JSON.parse(JSON.stringify({lines:lines.value,purchaseOrders:purchaseOrders.value,mapping:mapping.value,confirmed:confirmed.value,note:note.value,customPeriods:customPeriods.value,positionReference:positionReference.value})));
      saved.value = editVersion === versionToSave;
      message.value = saved.value ? 'บันทึกการตั้งค่าแล้ว' : 'บันทึกแล้ว แต่มีการเปลี่ยนแปลงเพิ่มเติม กรุณาบันทึกอีกครั้ง';
    } catch (e) { message.value = 'บันทึกไม่สำเร็จ กรุณาลองอีกครั้ง'; }
    finally { busy.value = false; }
  }
  const round = n => Math.round((n + Number.EPSILON)*100)/100;
  function lineOnDate(id, date) {
    let line = lines.value.find(l => l.id === id);
    const seen = new Set();
    while (line?.sourceId && !seen.has(line.id)) {
      seen.add(line.id);
      line = lines.value.find(l => l.id === line.sourceId) || line;
    }
    seen.clear();
    while (line && !seen.has(line.id)) {
      seen.add(line.id);
      const po = purchaseOrders.value.find(p => p.id === line.po);
      if (activeOn(po,date)) return line;
      line = lines.value.find(l => l.sourceId === line.id);
    }
    return null;
  }
  const result = computed(() => {
    const rows = new Map(lines.value.filter(l => includedPo(purchaseOrders.value.find(p => p.id === l.po))).map(l => [l.id,{...l,planned:0,actual:0,missing:0,reduced:0,pending:0,
      denominator:0,dates:new Set(),details:[]}]));
    const issues = [];
    const daily = [];
    const selectedDays = reportDays().filter(d => !reportScope.value ||
      activeOn(purchaseOrders.value.find(p => p.id === reportScope.value), d.dateString));
    selectedDays.forEach(d => {
      const ctx = cycleContext(cycleId(d.date));
      if (!ctx) { issues.push('ไม่มีตาราง ' + d.dateString); return; }
      const idx = dayNumber(d.date.getFullYear(),d.date.getMonth(),d.date.getDate()) - ctx.startDayNum;
      const day = {date:d.dateString,weekday:d.date.getDay(),planned:0,actual:0,missing:0,reduced:0,pending:0, breakdown:{}};
      ['D','N'].forEach(shift => {
        const b = board(d.date,d.dateString,shift,ctx.rows,idx);
        const byCode = new Map(b.slots.map(s => [s.dailywork,s]));
        const removed = new Set(reductions(d.dateString,shift));
        groups(d.date,shift).forEach(g => (codes[shift][g.key] || []).slice(0,g.count).forEach(code => {
          const baseId = slotId({code,defaultId:fallback(g.key,code)});
          const line = lineOnDate(baseId,d.dateString);
          if (!line || !includedPo(purchaseOrders.value.find(p => p.id === line.po))) return;
          const id = line?.id;
          const row = rows.get(id);
          if (!row) {
            if (!baseId) issues.push('ยังไม่กำหนดประเภท ' + code);
            return;
          }
          const cell = day.breakdown[id + ':' + shift] ||= {planned:0,actual:0,missing:0,reduced:0,pending:0};
          cell.planned++;
          row.planned++;
          day.planned++;
          row.dates.add(d.dateString);
          // A roster assignment is provisional until the shift has ended.
          if (!shiftEnded(d.dateString,shift)) {
            row.pending++; day.pending++; cell.pending++;
            row.details.push({date:d.dateString,shift,code,reason:'รอสรุปยอด',status:'pending'});
            return;
          }
          if (removed.has(code)) {
            row.reduced++; day.reduced++; cell.reduced++;
            row.details.push({date:d.dateString,shift,code,reason:'R · วางบิลเต็ม',status:'reduced'});
            return;
          }
          const s = byCode.get(code);
          if (s && ['regular','swapped_in','spare_in'].includes(s.kind)) { row.actual++; day.actual++; cell.actual++; }
          else {
            row.missing++; day.missing++; cell.missing++;
            row.details.push({date:d.dateString,shift,code,reason:'ขาดจุด',status:'missing'});
          }
        }));
      });
      daily.push(day);
    });
    const items = [...rows.values()].map(r => {
      const po = purchaseOrders.value.find(p => p.id === r.po);
      const denominator = poWindow(po).count;
      const activeDays = selectedDays.filter(d => activeOn(po,d.dateString)).length;
      if (activeDays && Number(r.qty) > 0 && r.dates.size === 0) issues.push('ยังไม่มีรหัสจุดที่จับคู่: ' + r.name + ' · PO ' + poNumber(r.po));
      const deduction = denominator ? round(Number(r.rate)*r.missing/denominator) : 0;
      const gross = denominator ? round(Number(r.rate)*Number(r.qty)*activeDays/denominator) : 0;
      return {...r,dates:undefined,denominator,activeDays,gross,dailyRate:denominator ? Number(r.rate)/denominator : 0,
        deduction,net:round(gross-deduction)};
    }).filter(r => r.activeDays > 0);
    const totals = items.reduce((a,r) => {
      ['qty','planned','actual','missing','reduced','pending','gross','deduction','net'].forEach(k => a[k] += Number(r[k]));
      return a;
    },{qty:0,planned:0,actual:0,missing:0,reduced:0,pending:0,gross:0,deduction:0,net:0});
    return {items,totals,daily,issues:[...new Set(issues)]};
  });
  const poTotals = computed(() => purchaseOrders.value.map(p => {
    const po = p.id;
    const items = result.value.items.filter(r => r.po === po);
    const totals = items.reduce((a,r) => {
      ['qty','planned','actual','missing','reduced','pending','gross','deduction','net'].forEach(k => a[k] += Number(r[k]));
      return a;
    },{qty:0,planned:0,actual:0,missing:0,reduced:0,pending:0,gross:0,deduction:0,net:0});
    return {po,number:p.number,name:p.name,window:poWindow(p),items,totals};
  }).filter(p => p.items.length));
  const comparison = computed(() => {
    const columns = lines.value.flatMap(l => ['D','N'].filter(shift =>
      result.value.daily.some(d => d.breakdown[l.id+':'+shift]?.planned)
    ).map(shift => ({id:l.id,name:l.name,shift})));
    const rows = result.value.daily.map(d => {
      const cells = columns.map(c => d.breakdown[c.id+':'+c.shift] || {planned:0,actual:0,missing:0,reduced:0,pending:0});
      return {...d,cells};
    });
    const totals = columns.map((c,i) => rows.reduce((a,r) => {
      Object.keys(a).forEach(k => a[k] += r.cells[i][k]); return a;
    },{planned:0,actual:0,missing:0,reduced:0,pending:0}));
    return {columns,rows,totals};
  });
  const dayLabel = d => {
    const weekdayPlan = Math.max(0,...result.value.daily.filter(x => x.weekday >= 1 && x.weekday <= 5).map(x => x.planned));
    const weekend = d.weekday === 6 ? 'วันเสาร์' : d.weekday === 0 ? 'วันอาทิตย์' : '';
    return weekend && d.planned < weekdayPlan ? `ลดจุด${weekend} เหลือ ${d.planned} จุด` : `ตามแผน ${d.planned} จุด`;
  };
  const dayStatus = d => d.pending > 0 ? (d.actual || d.missing || d.reduced ? 'สรุปบางกะ · รอสรุปยอด' : 'ยังไม่สรุปยอด') : 'สรุปยอดแล้ว';
  const money = n => Number(n || 0).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
  const escape = x => String(x ?? '').replace(/[&<>"']/g,c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const displayDate = s => String(s || '').split('-').reverse().join('/');
  const emailText = computed(() => {
    const p = poTotals.value.map(x => `PO ${x.number} (${x.name}) จำนวน ${x.totals.qty} คน\nค่าบริการ ${money(x.totals.gross)} บาท\nลดหนี้ ${money(x.totals.deduction)} บาท\nยอดวางบิล ${money(x.totals.net)} บาท`).join('\n\n');
    return `${!isFinal() ? 'ร่างสำหรับตรวจสอบ\n' : ''}เรื่อง ใบสรุปยอดวางบิล Continental Tyres\n\nเรียน ฝ่ายบัญชี\n\nขอให้ดำเนินการออกบิลค่าบริการรักษาความปลอดภัย รอบ ${days.value.length ? displayDate(days.value[0].dateString)+' ถึง '+displayDate(days.value[days.value.length-1].dateString) : '-'}\n\n${p}\n\nรวมยอดวางบิล ${money(result.value.totals.net)} บาท\n\nขอบคุณครับ`;
  });
  function reportRows(section = '') {
    if (!section.startsWith('allpo:')) return buildReportRows(section);
    const previous = reportScope.value;
    reportScope.value = section.slice(6);
    try { return buildReportRows(''); }
    finally { reportScope.value = previous; }
  }
  function buildReportRows(section = '') {
    const dates = reportDays();
    const out = [['สรุปยอดวางบิล Continental Tyres'],['ช่วงวันที่',dates.length ? thaiDate(dates[0].dateString) : '',dates.length ? thaiDate(dates.at(-1).dateString) : '']];
    if (!section || section === 'comparison') {
      const c = comparison.value;
      out.push([],['1. สรุปยอดจริงเทียบสัญญา'],['วันที่',...c.columns.flatMap(x => [x.name+' '+x.shift+' ตามแผน',x.name+' '+x.shift+' จริง']), 'ตามแผนรวม','จริงรวม','ขาดจุด','R','รอสรุปยอด']);
      c.rows.forEach(d => out.push([displayDate(d.date),...d.cells.flatMap(x => [x.planned,x.actual]),d.planned,d.actual,d.missing,d.reduced,d.pending]));
      out.push(['รวม',...c.totals.flatMap(x => [x.planned,x.actual]),...['planned','actual','missing','reduced','pending'].map(k => result.value.totals[k])]);
    }
    if (!section || section === 'daily') {
      out.push([],['2. ตรวจจุดรายวัน'],['วันที่','จุดตามแผน','มีคนลงจุด','ขาดจุด','R วางบิลเต็ม','รอสรุปยอด','สถานะ']);
      result.value.daily.forEach(d => out.push([displayDate(d.date),d.planned,d.actual,d.missing,d.reduced,d.pending,dayStatus(d)]));
    }
    if (!section || section === 'po' || section.startsWith('po:')) {
      out.push([],['3. สรุปยอดวางบิลแยก PO']);
      const selected = section.startsWith('po:') ? poTotals.value.filter(p => p.po === section.slice(3)) : poTotals.value;
      selected.forEach(p => {
        out.push([],['PO '+p.number,p.name+' · '+p.totals.qty+' คน · '+periodLabel(p)],['ตำแหน่ง','จำนวนสัญญา','ราคาต่อคน','ค่าบริการ','จำนวนวันในรอบ','จุดตามแผน','ปฏิบัติจริง','ขาดจุด','ลดจุด R','ลดหนี้','ยอดวางบิล','รอสรุปยอด']);
        p.items.forEach(r => out.push([r.name,Number(r.qty),Number(r.rate),r.gross,r.denominator,r.planned,r.actual,r.missing,r.reduced,r.deduction,r.net,r.pending]));
        const t=p.totals;
        out.push(['รวม',t.qty,'',round(t.gross),'',t.planned,t.actual,t.missing,t.reduced,round(t.deduction),round(t.net),t.pending]);
      });
      if (!section || section === 'po') out.push([],['รวมค่าบริการ',round(result.value.totals.gross)],['รวมลดหนี้',round(result.value.totals.deduction)],['รวมยอดวางบิล',round(result.value.totals.net)]);
    }
    if (!section || section === 'formula') {
      out.push([],['4. วิธีคำนวณลดหนี้'],['ตำแหน่ง','ราคาต่อคน','จำนวนวันในรอบ','ราคาต่อวัน','ขาดจุดที่สรุปแล้ว','ลดหนี้']);
      result.value.items.forEach(r => out.push([r.name,Number(r.rate),r.denominator,r.dailyRate,r.missing,r.deduction]));
    }
    if (!section || section === 'shortages') {
      out.push([],['5. รายละเอียดขาดจุดและลดจุด'],['PO','ตำแหน่ง','วันที่','กะ','จุด','เหตุผล']);
      result.value.items.forEach(r => r.details.forEach(d => out.push([poNumber(r.po),r.name,displayDate(d.date),d.shift,d.code,d.reason])));
    }
    if (!section || section === 'credit' || section.startsWith('credit:')) {
      out.push([],['6. สรุปรายละเอียดในใบลดหนี้ - ขาดจุด ตาม PO']);
      const selected = section.startsWith('credit:') ? poTotals.value.filter(p => p.po === section.slice(7)) : poTotals.value;
      selected.forEach(p => {
        out.push([],['PO '+p.number,p.name+' · '+p.totals.qty+' คน · '+periodLabel(p)],
          ['ตำแหน่งงานขาดจุด','ค่าบริการต่อคน','จำนวนวันขาดจุด','ค่าบริการต่อวัน','ยอดลดหนี้','หมายเหตุ']);
        const missing = p.items.filter(r => r.missing > 0);
        if (!missing.length) out.push(['-',0,0,0,0,p.totals.pending ? 'รอสรุปยอด '+p.totals.pending+' จุด' : 'ไม่มีขาดจุด']);
        missing.forEach(r => out.push([r.name,Number(r.rate),r.missing,r.dailyRate,r.deduction,'ขาดจุด']));
        out.push(['รวม','',p.totals.missing,'',p.totals.deduction,''],
          ['สรุปยอดวางบิลค่าบริการและลดหนี้'],['ใบวางบิลค่าบริการ',p.totals.gross],
          ['ใบลดหนี้ (ยอดรวมขาดจุด)',p.totals.deduction],['ยอดวางบิล',p.totals.net]);
      });
    }
    return out;
  }
  let printFrame = null;
  function screenParts(section = '') {
    const root = document.querySelector('[data-invoice-section="comparison"]')?.closest('section');
    if (!root) return [];
    const all = [...root.querySelectorAll('[data-invoice-section], [data-invoice-po]')];
    if (section.startsWith('po:')) return all.filter(el => el.dataset.invoicePo === section.slice(3));
    if (section.startsWith('credit:')) return [...root.querySelectorAll('[data-credit-po]')].filter(el => el.dataset.creditPo === section.slice(7));
    if (section === 'po') return all.filter(el => el.dataset.invoiceSection === 'po' || el.dataset.invoiceSection === 'po-total' || el.dataset.invoicePo);
    return section ? all.filter(el => el.dataset.invoiceSection === section) : all;
  }
  function screenPrint(section) {
    if (section.startsWith('allpo:')) return '';
    const parts = screenParts(section);
    if (!parts.length) return '';
    function copy(el) {
      if (el.matches('button,input,select,textarea,script, [data-credit-po] button')) return null;
      const tag = el.tagName === 'DETAILS' || el.tagName === 'SUMMARY' ? 'div' : el.tagName.toLowerCase();
      const out = document.createElement(tag);
      const css = getComputedStyle(el);
      for (const prop of ['background-color','color','font-weight','font-size','text-align','border-top','border-bottom','border-left','border-right','padding','border-collapse','vertical-align']) {
        out.style.setProperty(prop, css.getPropertyValue(prop));
      }
      for (const attr of ['colspan','rowspan','data-invoice-section']) if (el.hasAttribute(attr)) out.setAttribute(attr,el.getAttribute(attr));
      for (const node of el.childNodes) {
        if (node.nodeType === 3) out.appendChild(document.createTextNode(node.textContent));
        else if (node.nodeType === 1) { const child = copy(node); if (child) out.appendChild(child); }
      }
      return out;
    }
    return parts.map(copy).filter(Boolean).map(el => {
      const table = el.querySelector('table');
      if (table && el.dataset.invoiceSection === 'comparison') fitComparisonTable(table);
      return el.outerHTML;
    }).join('');
  }
  function fitComparisonTable(table) {
    table.classList.add('print-comparison-single');
    const rows = [...table.tBodies].flatMap(body => [...body.rows]);
    rows.forEach(row => {
      const status = row.cells[row.cells.length-1];
      if (status) status.textContent = status.textContent.includes('รอสรุป') || status.textContent.includes('ยังไม่') ? 'รอสรุป' : 'สรุปแล้ว';
    });
    const n = rows[0]?.cells.length;
    if (!n || n < 3) return;
    const cols = document.createElement('colgroup');
    for (let i=0;i<n;i++) {
      const col = document.createElement('col');
      col.style.width = (i === 0 ? 6 : i === n-1 ? 5 : 89/(n-2))+'%';
      cols.appendChild(col);
    }
    table.prepend(cols);
  }
  function splitComparisonTable(table) {
    const head = table.tHead;
    if (!head || head.rows.length < 2) return;
    const top = [...head.rows[0].cells], sub = [...head.rows[1].cells];
    const count = sub.length / 2;
    if (!Number.isInteger(count) || count <= 4) return;
    const fragment = document.createDocumentFragment();
    for (let start=0; start<count; start+=4) {
      const end = Math.min(start+4,count);
      const part = document.createElement('table');
      part.className = 'print-comparison-part';
      const cols = document.createElement('colgroup');
      const n = 1 + (end-start)*2 + (top.length-1-count);
      for (let i=0;i<n;i++) {
        const col = document.createElement('col');
        col.style.width = (i === 0 ? 12 : i === n-1 ? 16 : 72/(n-2))+'%';
        cols.appendChild(col);
      }
      part.appendChild(cols);
      const h = part.createTHead(), a = h.insertRow(), b = h.insertRow();
      a.appendChild(top[0].cloneNode(true));
      top.slice(1+start,1+end).forEach(c => a.appendChild(c.cloneNode(true)));
      top.slice(1+count).forEach(c => a.appendChild(c.cloneNode(true)));
      sub.slice(start*2,end*2).forEach(c => b.appendChild(c.cloneNode(true)));
      for (const source of [...table.tBodies, ...(table.tFoot ? [table.tFoot] : [])]) {
        const dest = source === table.tFoot ? part.createTFoot() : part.createTBody();
        for (const row of source.rows) {
          const cells = [...row.cells], out = dest.insertRow();
          [cells[0],...cells.slice(1+start*2,1+end*2),...cells.slice(1+count*2)].filter(Boolean)
            .forEach(c => out.appendChild(c.cloneNode(true)));
        }
      }
      fragment.appendChild(part);
    }
    table.replaceWith(fragment);
  }
  function tableRows(section = '') {
    let inTable = false;
    let moneyColumns = new Set();
    return reportRows(section).map(row => {
      if (!row.length) { inTable = false; moneyColumns = new Set(); }
      else if (['วันที่','ตำแหน่ง','PO','ตำแหน่งงานขาดจุด'].includes(row[0])) {
        inTable = true;
        moneyColumns = new Set(row.map((v,i) => ['ราคาต่อคน','ค่าบริการ','ราคาต่อวัน','ลดหนี้','ยอดวางบิล','ค่าบริการต่อคน','ค่าบริการต่อวัน','ยอดลดหนี้'].includes(v) ? i : -1).filter(i => i >= 0));
      }
      else if (row.length === 1 || String(row[0]).startsWith('PO ')) inTable = false;
      const totalMoney = row.length === 2 && (String(row[0] ?? '').startsWith('รวม') || ['ใบวางบิลค่าบริการ','ใบลดหนี้ (ยอดรวมขาดจุด)','ยอดวางบิล'].includes(row[0]));
      return { row, inTable, moneyColumns: new Set(moneyColumns), totalMoney };
    });
  }
  function cellTone(row, j, inTable, i) {
    const first = String(row[0] ?? '');
    if (first === 'ยอดวางบิล') return 8;
    if (first.startsWith('ใบลดหนี้') || first.startsWith('สรุปยอดวางบิลค่าบริการและลดหนี้')) return 7;
    if (first === 'ใบวางบิลค่าบริการ') return 2;
    if (inTable && row.some(v => v === 'ขาดจุด')) return 6;
    if (first.startsWith('รวม')) return 4;
    if (['วันที่','ตำแหน่ง','PO','ตำแหน่งงานขาดจุด'].includes(first)) return 2;
    if (!inTable) return 3;
    const value = String(row[j] ?? '');
    if (value.includes('ขาดจุด') && !value.includes('ที่สรุป')) return 6;
    if (value.includes('R ·') || value === 'R') return 7;
    const date = first.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (date) {
      const day = new Date(+date[3], +date[2]-1, +date[1]).getDay();
      if (day === 0 || day === 6) return 8;
    }
    return i % 2 ? 1 : 5;
  }
  function printReport(section = '') {
    if (printFrame) { message.value = 'กรุณาปิดหน้าพิมพ์เดิมก่อน'; return; }
    const colors = ['FFFFFF','DCEAF7','DCEAF7','17365D','DDEBF7','FFFFFF','FCE8E6','FFF2CC','E2F0D9'];
    const html = tableRows(section).map(({row,inTable,moneyColumns,totalMoney},i) => '<tr class="'+(inTable ? 'data-row' : 'heading-row')+'">'+row.map((x,j) => {
      const tone = cellTone(row,j,inTable,i);
      const formatted = typeof x === 'number' && (inTable && moneyColumns.has(j) || totalMoney && j === 1) ? money(x) : x;
      return '<td style="background:#'+colors[tone]+';color:'+(tone === 3 ? '#fff' : '#172b42')+'">'+escape(formatted)+'</td>';
    }).join('')+'</tr>').join('');
    const frame = document.createElement('iframe');
    const originalTitle = document.title;
    const name = billingReportName(section);
    document.title = name;
    printFrame = frame;
    frame.title = 'สรุปยอดวางบิลสำหรับพิมพ์';
    frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:100vw;height:100vh;border:0;pointer-events:none';
    let cleanupTimer;
    const cleanup = () => {
      clearTimeout(cleanupTimer);
      document.title = originalTitle;
      window.removeEventListener('afterprint', onAfterPrint);
      frame.remove();
      if (printFrame === frame) printFrame = null;
    };
    const onAfterPrint = () => setTimeout(cleanup, 250);
    frame.onload = () => {
      try {
        const win = frame.contentWindow;
        if (!win) throw new Error('Print frame unavailable');
        win.addEventListener('afterprint', onAfterPrint, {once:true});
        window.addEventListener('afterprint', onAfterPrint, {once:true});
        cleanupTimer = setTimeout(cleanup, 600000);
        win.print();
      } catch (e) {
        cleanup();
        message.value = 'เปิดหน้าพิมพ์ไม่ได้ กรุณาลองอีกครั้ง';
      }
    };
    const visual = screenPrint(section);
    frame.srcdoc = '<!doctype html><html lang="th"><meta charset="utf-8"><title>สรุปยอดวางบิล</title><style>*{box-sizing:border-box;print-color-adjust:exact;-webkit-print-color-adjust:exact}body{font:12px Arial,sans-serif;margin:0;max-width:100%}table{border-collapse:collapse;width:100%!important;max-width:100%;table-layout:fixed}td,th{white-space:normal!important;overflow-wrap:anywhere;word-break:normal;padding:3px!important;font-size:10px!important}td{border:0}.data-row td{border:1px solid #bbb}.heading-row{font-weight:bold}.print-comparison-part{margin:8px 0 16px;break-before:auto}thead{display:table-header-group}tr{break-inside:avoid} @page{size:A4 landscape;margin:10mm}</style><body>'+(visual || '<table>'+html+'</table>')+'</body></html>';
    frame.srcdoc = frame.srcdoc.replace('<title>สรุปยอดวางบิล</title>', '<title>'+escape(name)+'</title>');
    frame.srcdoc = frame.srcdoc.replace('</style>', '.print-comparison-single th,.print-comparison-single td{font-size:7px!important;padding:1px!important;line-height:1.15;white-space:normal!important;overflow-wrap:anywhere}.print-comparison-single{width:100%!important;table-layout:fixed;border-collapse:collapse}</style>');
    document.body.appendChild(frame);
  }
  function exportCsv(section = '') {
    const csv = reportRows(section).map(row => row.map(x => {
      let s=String(x ?? '');
      if (typeof x !== 'number' && /^[=+@\-\t\r]/.test(s)) s="'"+s;
      return '"'+s.replace(/"/g,'""')+'"';
    }).join(',')).join('\r\n');
    const url=URL.createObjectURL(new Blob(['\ufeff',csv],{type:'text/csv;charset=utf-8'}));
    const a=document.createElement('a'); a.href=url; a.download=reportFilename(section,'csv'); a.click();
    setTimeout(() => URL.revokeObjectURL(url),1000);
  }
  // Store-only ZIP for a standards-compatible Excel workbook.
  function reportFilename(section, extension) {
    return billingReportName(section) + '.' + extension;
  }
  function outputSection() {
    return outputPo.value ? 'allpo:' + outputPo.value : '';
  }
  function billingReportName(section = '') {
    const names = {comparison:'สรุปยอดจริงเทียบสัญญา',daily:'ตรวจจุดรายวัน',po:'สรุปยอดวางบิลแยก PO',
      formula:'วิธีคำนวณลดหนี้',shortages:'รายละเอียดจุดขาดและลดจุด',credit:'ใบลดหนี้ขาดจุด'};
    let topic = names[section] || 'รวม';
    if (section.startsWith('po:')) topic = 'สรุปยอดวางบิล PO ' + poNumber(section.slice(3));
    if (section.startsWith('credit:')) topic = 'ใบลดหนี้ขาดจุด PO ' + poNumber(section.slice(7));
    if (section.startsWith('allpo:')) topic = 'รวม PO ' + poNumber(section.slice(6));
    const dates = reportDays();
    const poId = section.startsWith('po:') ? section.slice(3) : section.startsWith('credit:') ? section.slice(7) : '';
    const po = purchaseOrders.value.find(p => p.id === poId);
    const w = po ? poWindow(po) : null;
    return reportName('สรุปวางบิล Continental Tyres', topic, w?.start || dates[0]?.dateString, w?.end || dates[dates.length-1]?.dateString);
  }
  function exportExcel(section = '') {
    const enc = new TextEncoder();
    const xml = s => escape(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'');
    const column = n => { let s=''; for (n++;n;n=Math.floor((n-1)/26)) s=String.fromCharCode(65+(n-1)%26)+s; return s; };
    const sheet = tableRows(section).map(({row,inTable,moneyColumns,totalMoney},i) => '<row r="'+(i+1)+'">'+row.map((v,j) => {
      const ref=column(j)+(i+1);
      const first = String(row[0] ?? '');
      const header = ['วันที่','ตำแหน่ง','PO'].includes(first);
      const total = first === 'รวม' || first.startsWith('รวม');
      const styleId = cellTone(row,j,inTable,i);
      const formattedStyle = typeof v === 'number' && (inTable && moneyColumns.has(j) || totalMoney && j === 1) ? styleId + 9 : styleId;
      const style = ' s="'+formattedStyle+'"';
      return typeof v === 'number' && Number.isFinite(v)
        ? '<c r="'+ref+'"'+style+'><v>'+v+'</v></c>'
        : '<c r="'+ref+'"'+style+' t="inlineStr"><is><t xml:space="preserve">'+xml(v ?? '')+'</t></is></c>';
    }).join('')+'</row>').join('');
    const files = {
      '[Content_Types].xml':'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
      '_rels/.rels':'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
      'xl/workbook.xml':'<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Billing" sheetId="1" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':'<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
      'xl/styles.xml':"<?xml version=\"1.0\" encoding=\"UTF-8\"?><styleSheet xmlns=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\"><fonts count=\"3\"><font><sz val=\"11\"/><name val=\"Calibri\"/></font><font><b/><sz val=\"11\"/><name val=\"Calibri\"/></font><font><b/><color rgb=\"FFFFFFFF\"/><sz val=\"11\"/><name val=\"Calibri\"/></font></fonts><fills count=\"6\"><fill><patternFill patternType=\"none\"/></fill><fill><patternFill patternType=\"gray125\"/></fill><fill><patternFill patternType=\"solid\"><fgColor rgb=\"FFDCEAF7\"/><bgColor indexed=\"64\"/></patternFill></fill><fill><patternFill patternType=\"solid\"><fgColor rgb=\"FF17365D\"/><bgColor indexed=\"64\"/></patternFill></fill><fill><patternFill patternType=\"solid\"><fgColor rgb=\"FFDDEBF7\"/><bgColor indexed=\"64\"/></patternFill></fill><fill><patternFill patternType=\"solid\"><fgColor rgb=\"FFFFFFFF\"/><bgColor indexed=\"64\"/></patternFill></fill></fills><borders count=\"2\"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style=\"thin\"><color rgb=\"FFB8C8D8\"/></left><right style=\"thin\"><color rgb=\"FFB8C8D8\"/></right><top style=\"thin\"><color rgb=\"FFB8C8D8\"/></top><bottom style=\"thin\"><color rgb=\"FFB8C8D8\"/></bottom><diagonal/></border></borders><cellStyleXfs count=\"1\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\"/></cellStyleXfs><cellXfs count=\"6\"><xf numFmtId=\"0\" fontId=\"0\" fillId=\"0\" borderId=\"0\" xfId=\"0\" applyFont=\"1\" applyFill=\"1\" applyBorder=\"1\"/><xf numFmtId=\"0\" fontId=\"0\" fillId=\"2\" borderId=\"1\" xfId=\"0\" applyFont=\"1\" applyFill=\"1\" applyBorder=\"1\"/><xf numFmtId=\"0\" fontId=\"1\" fillId=\"4\" borderId=\"1\" xfId=\"0\" applyFont=\"1\" applyFill=\"1\" applyBorder=\"1\"/><xf numFmtId=\"0\" fontId=\"2\" fillId=\"3\" borderId=\"0\" xfId=\"0\" applyFont=\"1\" applyFill=\"1\" applyBorder=\"1\"/><xf numFmtId=\"0\" fontId=\"1\" fillId=\"4\" borderId=\"1\" xfId=\"0\" applyFont=\"1\" applyFill=\"1\" applyBorder=\"1\"/><xf numFmtId=\"0\" fontId=\"0\" fillId=\"5\" borderId=\"1\" xfId=\"0\" applyFont=\"1\" applyFill=\"1\" applyBorder=\"1\"/></cellXfs><cellStyles count=\"1\"><cellStyle name=\"Normal\" xfId=\"0\" builtinId=\"0\"/></cellStyles></styleSheet>",
      'xl/worksheets/sheet1.xml':'<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews><cols><col min="1" max="1" width="29" customWidth="1"/><col min="2" max="12" width="18" customWidth="1"/></cols><sheetData>'+sheet+'</sheetData></worksheet>'
    };
    const extraFills = ['FCE8E6','FFF2CC','E2F0D9'].map(color =>
      '<fill><patternFill patternType="solid"><fgColor rgb="FF'+color+'"/><bgColor indexed="64"/></patternFill></fill>').join('');
    const extraXfs = [6,7,8].map(fill =>
      '<xf numFmtId="0" fontId="0" fillId="'+fill+'" borderId="1" xfId="0" applyFill="1" applyBorder="1"/>').join('');
    files['xl/styles.xml'] = files['xl/styles.xml']
      .replace('<fills count="6">','<fills count="9">').replace('</fills>',extraFills+'</fills>')
      .replace('<cellXfs count="6">','<cellXfs count="9">').replace('</cellXfs>',extraXfs+'</cellXfs>');
    const moneyStyles = [
      [0,0,0],[0,2,1],[1,4,1],[2,3,0],[1,4,1],[0,5,1],[0,6,1],[0,7,1],[0,8,1]
    ].map(([font,fill,border]) =>
      '<xf numFmtId="4" fontId="'+font+'" fillId="'+fill+'" borderId="'+border+'" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>'
    ).join('');
    files['xl/styles.xml'] = files['xl/styles.xml']
      .replace('<cellXfs count="9">','<cellXfs count="18">').replace('</cellXfs>',moneyStyles+'</cellXfs>');
    const crc32 = bytes => {
      let crc=0xffffffff;
      for (const b of bytes) { crc ^= b; for (let i=0;i<8;i++) crc=(crc>>>1)^((crc&1)?0xedb88320:0); }
      return (crc^0xffffffff)>>>0;
    };
    const header = (len, fields) => {
      const a=new Uint8Array(len), v=new DataView(a.buffer);
      fields.forEach(([off,num,size]) => size===2 ? v.setUint16(off,num,true) : v.setUint32(off,num,true));
      return a;
    };
    const local=[], central=[]; let offset=0, centralSize=0, count=0;
    for (const [name,body] of Object.entries(files)) {
      const n=enc.encode(name), b=enc.encode(body), crc=crc32(b);
      const h=header(30,[[0,0x04034b50,4],[4,20,2],[6,0x800,2],[14,crc,4],[18,b.length,4],[22,b.length,4],[26,n.length,2]]);
      const c=header(46,[[0,0x02014b50,4],[4,20,2],[6,20,2],[8,0x800,2],[16,crc,4],[20,b.length,4],[24,b.length,4],[28,n.length,2],[42,offset,4]]);
      local.push(h,n,b); central.push(c,n); offset+=h.length+n.length+b.length; centralSize+=c.length+n.length; count++;
    }
    const end=header(22,[[0,0x06054b50,4],[8,count,2],[10,count,2],[12,centralSize,4],[16,offset,4]]);
    const url=URL.createObjectURL(new Blob([...local,...central,end],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
    const a=document.createElement('a'); a.href=url; a.download=reportFilename(section,'xlsx'); a.click();
    setTimeout(() => URL.revokeObjectURL(url),1000);
  }
  async function copyEmail() {
    try { await navigator.clipboard.writeText(emailText.value); message.value='คัดลอกข้อความแล้ว'; }
    catch (e) { message.value='คัดลอกข้อความอัตโนมัติไม่ได้ กรุณาเลือกข้อความในช่องอีเมล'; }
  }
  const thaiDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '') ? s.slice(8,10)+'/'+s.slice(5,7)+'/'+(Number(s.slice(0,4))+543) : '-';
  const periodLabel = p => { const w = p.window || poWindow(p); return thaiDate(w.start)+' - '+thaiDate(w.end); };
  return {positionReference,referenceMessage,addReference,removeReference,saveReference,printReference,eligiblePos,selectedPoIds,manualPoIds,toggleReportPo,resetReportPos,dayStatus,thaiDate,periodLabel,guardSlots,guardLines,setSlot,unmappedSlots,mappingSummary,confirmMappings,selectedMonth,outputPo,outputSection,billingMonth,setPeriod,resetPeriod,reportDays,lines,purchaseOrders,poNumber,addPo,renewPo,renewalStart,poWindow,expiryLabel,removePo,addLine,removeLine,mapping,confirmed,saved,message,loaded,busy,note,slots,slotId,invalidate,markDirty,isFinal,initialize,save,result,poTotals,comparison,dayLabel,money,
    emailText,printReport,exportCsv,exportExcel,copyEmail,dataReady};
}
