const UNKNOWN = '【待人工核对】';
const STORAGE_KEY = 'ftw_github_config_v1';
const PROXY_KEY = 'ftw_proxy_config_v1';
const SYNC_KEY = 'ftw_sync_config_v1';
const STATES = ['已有', '缺失', '待补', '不适用'];
const EXPORT_GROUP = ['报关单', '商业发票', '原产地证'];

// 运行模式：托管在 GitHub Pages 时走「浏览器直连 GitHub」（各自填令牌）；
// 托管在团队中转服务时走「同源 /api 接口」（成员只需团队访问口令）。
const MODE = (location.protocol === 'http:' || location.protocol === 'https:') && !/(^|\.)github\.io$/i.test(location.hostname)
  ? 'proxy'
  : 'github';
let proxyInfo = null;

const FIELDS = [
  { key: 'category', label: '品类' },
  { key: 'vehicle', label: '车号' },
  { key: 'contractNo', label: '采购合同编号' },
  { key: 'salesContractNo', label: '销售合同编号' },
  { key: 'invoiceNo', label: '发票号' },
  { key: 'customsNo', label: '报关单号' },
  { key: 'amount', label: '金额' },
  { key: 'buyer', label: '买方' },
  { key: 'seller', label: '卖方' },
  { key: 'deadline', label: '截止日' },
];

const DOC_GROUPS = [
  { name: '我方采购', items: [
    { key: 'purchaseContract', label: '我方采购合同' },
    { key: 'purchaseInvoice', label: '采购发票' },
  ]},
  { name: '销售', items: [
    { key: 'salesContract', label: '销售合同' },
    { key: 'salesInvoice', label: '销售发票' },
  ]},
  { name: '运输', items: [
    { key: 'transportContract', label: '运输合同' },
    { key: 'transportInvoice', label: '运输发票' },
    { key: 'cargoPhoto', label: '货物照片' },
  ]},
  { name: '出口单证', items: [
    { key: 'customsDeclaration', label: '报关单' },
    { key: 'commercialInvoice', label: '商业发票' },
    { key: 'certificateOfOrigin', label: '原产地证' },
  ]},
];
const DOC_ITEMS = DOC_GROUPS.flatMap((g) => g.items);

const DISPATCH_FIELDS = [
  { key: 'no', label: '调度编号' },
  { key: 'progress', label: '报关进度' },
  { key: 'pieces', label: '件数' },
  { key: 'netWeight', label: '总净重(kg)' },
  { key: 'grossWeight', label: '总毛重(kg)' },
  { key: 'purchaseParty', label: '采购甲方' },
  { key: 'shipDate', label: '发货日期' },
  { key: 'releaseTime', label: '过关时间' },
  { key: 'domesticVehicle', label: '国内车号' },
  { key: 'customsOwner', label: '报关负责人' },
  { key: 'destination', label: '目的地' },
  { key: 'receiver', label: '接货公司' },
];

const RISK = {
  customsDeclaration: '原产地预核实无法核对申报品名、金额与本车次对应关系；原产地证申报缺少报关单号依据，无法建立单证关联。',
  certificateOfOrigin: '原产地证申报无法确认正本或更改证编号；原产地预核实缺少证书编号与货物对应依据，不能完成核验。',
  commercialInvoice: '缺少商业发票金额与买方信息，原产地证申报的成交金额与交易主体无依据；预核实无法核对与报关金额一致性。',
  salesContract: '缺少销售合同主体与成交条款，原产地证申报的买卖双方及金额依据不足。',
  salesInvoice: '缺少销售发票号与金额，预核实无法核对发票与报关金额一致性。',
  purchaseContract: '缺少采购合同与货源依据，预核实无法追溯品名、数量来源。',
  purchaseInvoice: '缺少采购发票号与金额，采购与销售金额链无法核对。',
  transportContract: '缺少承运合同与车号信息，无法核实本车运输归属。',
  transportInvoice: '缺少运输发票，随附费用单据不完整，影响单证链完整性核查。',
  cargoPhoto: '缺少货物与装车照片，预核实无法核对实物品类、车号与申报内容是否一致。',
};

let records = [];
let editing = null;
let conflictState = null;
let expandedId = '';
let syncTimer = null;
let syncing = false;
let lastFingerprint = '';
let remoteDirty = false;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const stateTag = (s) => `<span class="tag tag-${esc(s)}">${esc(s)}</span>`;

function cfg() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); }
  catch { return {}; }
}
function saveCfg(c) { localStorage.setItem(STORAGE_KEY, JSON.stringify(c)); }
function proxyCfg() {
  try { return JSON.parse(localStorage.getItem(PROXY_KEY) || '{}'); }
  catch { return {}; }
}
function saveProxyCfg(c) { localStorage.setItem(PROXY_KEY, JSON.stringify(c)); }
function isConfigured() {
  if (MODE === 'proxy') return !!proxyCfg().code;
  const c = cfg();
  return !!(c.owner && c.repo && c.token);
}
function branch() {
  if (MODE === 'proxy') return proxyInfo?.branch || 'main';
  return cfg().branch || 'main';
}
function repoOwner() { return MODE === 'proxy' ? (proxyInfo?.owner || '') : (cfg().owner || ''); }
function repoName() { return MODE === 'proxy' ? (proxyInfo?.repo || '') : (cfg().repo || ''); }
function actor() { return MODE === 'proxy' ? (proxyCfg().name || '成员') : (cfg().owner || ''); }
function syncCfg() {
  try { return JSON.parse(localStorage.getItem(SYNC_KEY) || '{"enabled":true,"interval":15}'); }
  catch { return { enabled: true, interval: 15 }; }
}
function saveSyncCfg(c) { localStorage.setItem(SYNC_KEY, JSON.stringify(c)); }
function autoSyncOn() { return syncCfg().enabled !== false; }
function syncIntervalSec() { return Math.max(5, Number(syncCfg().interval) || 15); }
function nowTime() { return new Date().toLocaleTimeString('zh-CN', { hour12: false }); }

function toast(msg, isErr = false) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast show' + (isErr ? ' err' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.className = 'toast'; }, 3400);
}

function decodeBase64Utf8(b64) {
  const bin = atob((b64 || '').replace(/\s/g, ''));
  const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  return new TextDecoder('utf-8').decode(bytes);
}
function encodeUtf8Base64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin);
}
function safeFileName(name) {
  const base = String(name || '').trim().replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
  if (!base || base === UNKNOWN || base === '待人工核对') return `draft-${Date.now()}`;
  return base;
}
function daysBetween(a, b) {
  const d1 = new Date(a + 'T00:00:00');
  const d2 = new Date(b + 'T00:00:00');
  return Math.round((d1 - d2) / 86400000);
}
function todayStr() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}
function fmtDate(s) {
  if (!s || s === UNKNOWN) return '';
  return String(s).slice(0, 10);
}

async function proxyApi(path, options = {}) {
  const c = proxyCfg();
  if (!c.code) throw new Error('请先在「连接与说明」填写团队访问口令');
  const method = options.method || 'GET';
  let url;
  if (/^data\?/.test(path)) url = 'api/dir' + path.slice(4);
  else if (path.startsWith('data/')) url = `api/file?name=${encodeURIComponent(decodeURIComponent(path.slice(5).split('?')[0]))}`;
  else url = 'api/' + path;
  const headers = { 'X-Team-Code': c.code };
  if (options.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: options.body });
  if (res.status === 409) { const e = new Error('CONFLICT'); e.status = 409; throw e; }
  if (res.status === 404) { const e = new Error('NOT_FOUND'); e.status = 404; throw e; }
  if (res.status === 401) { const e = new Error('访问口令不正确'); e.status = 401; throw e; }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).message || ''; } catch { /* ignore */ }
    const e = new Error(detail || `同步服务请求失败（${res.status}）`);
    e.status = res.status;
    throw e;
  }
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}
async function loadProxyInfo() {
  const c = proxyCfg();
  if (!c.code) return null;
  const res = await fetch('api/info', { headers: { 'X-Team-Code': c.code } });
  if (res.status === 401) throw new Error('访问口令不正确');
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).message || ''; } catch { /* ignore */ }
    throw new Error(detail || `无法连接同步服务（${res.status}）`);
  }
  proxyInfo = await res.json();
  return proxyInfo;
}

async function github(path, options = {}) {
  if (MODE === 'proxy') return proxyApi(path, options);
  const c = cfg();
  if (!c.owner || !c.repo || !c.token) throw new Error('请先在「连接与说明」填写 GitHub 配置');
  const url = `https://api.github.com/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}/contents/${path}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${c.token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (options.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { ...options, headers });
  if (res.status === 409) { const e = new Error('CONFLICT'); e.status = 409; throw e; }
  if (res.status === 404) { const e = new Error('NOT_FOUND'); e.status = 404; throw e; }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).message || ''; } catch { /* ignore */ }
    const e = new Error(`GitHub 请求失败（${res.status}）${detail ? '：' + detail : ''}`);
    e.status = res.status;
    throw e;
  }
  return res.json();
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

function normalize(rec, file) {
  const out = {
    __sha: rec.__sha || file?.sha || '',
    __path: rec.__path || file?.path || `data/${file?.name || ''}`,
    __html_url: rec.__html_url || file?.html_url || '',
    __fileName: file?.name || rec.__fileName || '',
    updatedAt: rec.updatedAt || '',
    updatedBy: rec.updatedBy || '',
    note: rec.note || '',
    purchaseMode: rec.purchaseMode || '',
    salesChannel: rec.salesChannel || '',
    docs: {},
    dispatch: {},
  };
  FIELDS.forEach((f) => { out[f.key] = rec[f.key] || UNKNOWN; });
  DOC_ITEMS.forEach((d) => { out.docs[d.key] = STATES.includes(rec.docs?.[d.key]) ? rec.docs[d.key] : '缺失'; });
  DISPATCH_FIELDS.forEach((d) => { out.dispatch[d.key] = rec.dispatch?.[d.key] || ''; });
  return out;
}

function overallStatus(rec) {
  const vals = DOC_ITEMS.map((d) => rec.docs[d.key]);
  if (vals.includes('缺失')) return '缺失';
  if (vals.includes('待补')) return '待补';
  return '齐全';
}
function missingItems(rec) {
  return DOC_ITEMS.filter((d) => rec.docs[d.key] === '缺失' || rec.docs[d.key] === '待补');
}
function dueInfo(rec) {
  const date = fmtDate(rec.deadline);
  if (!date) return null;
  const diff = daysBetween(date, todayStr());
  const st = overallStatus(rec);
  if (st === '齐全') return { text: '已齐备', cls: 'green', days: diff };
  if (diff < 0) return { text: `超期 ${-diff} 天`, cls: 'red', days: diff };
  if (diff <= 3) return { text: `剩 ${diff} 天`, cls: 'orange', days: diff };
  return { text: `剩 ${diff} 天`, cls: 'muted', days: diff };
}
function dispatchWarning(rec) {
  const d = rec.dispatch || {};
  if (!d.progress || d.progress === '已放行') return null;
  const ship = fmtDate(d.shipDate);
  if (!ship) return { text: '未填发货日期', cls: 'tag-muted' };
  const diff = daysBetween(todayStr(), ship);
  if (diff > 5) return { text: `超时 ${diff} 天未放行`, cls: 'tag-warn' };
  if (diff < 0) return { text: `距发车 ${-diff} 天`, cls: 'tag-muted' };
  return null;
}
function sortedRecords() {
  return [...records].sort((a, b) => {
    const da = fmtDate(a.deadline) || '9999-99-99';
    const db = fmtDate(b.deadline) || '9999-99-99';
    if (da !== db) return da.localeCompare(db);
    return String(a.vehicle).localeCompare(String(b.vehicle), 'zh-CN');
  });
}
function sortedDispatch() {
  return [...records].filter((r) => Object.values(r.dispatch || {}).some(Boolean)).sort((a, b) => {
    const da = fmtDate(a.dispatch.shipDate) || '9999-99-99';
    const db = fmtDate(b.dispatch.shipDate) || '9999-99-99';
    return da.localeCompare(db) || String(a.dispatch.no).localeCompare(String(b.dispatch.no), 'zh-CN');
  });
}

function fingerprint(items) {
  return (items || []).filter((i) => i.type === 'file' && i.name.toLowerCase().endsWith('.json'))
    .map((i) => `${i.name}:${i.sha}`).sort().join('|');
}
function showSyncNotice(msg, kind = 'warn', ms = 0) {
  const el = $('syncNotice');
  el.textContent = msg;
  el.className = 'sync-notice show' + (kind === 'info' ? ' info' : '');
  clearTimeout(showSyncNotice._t);
  if (ms > 0) showSyncNotice._t = setTimeout(() => { el.className = 'sync-notice'; }, ms);
}
function hideSyncNotice() {
  clearTimeout(showSyncNotice._t);
  $('syncNotice').className = 'sync-notice';
}
async function fetchDir() {
  try { return await github(`data?ref=${encodeURIComponent(branch())}`); }
  catch (e) { if (e.status === 404) return []; throw e; }
}
function updateSyncUi() {
  $('btnAutoSync').textContent = autoSyncOn() ? '自动同步：开' : '自动同步：关';
  $('btnAutoSync').setAttribute('aria-pressed', autoSyncOn() ? 'true' : 'false');
  if (isConfigured()) {
    $('syncBadge').textContent = MODE === 'proxy'
      ? `已连接 · 团队共享${autoSyncOn() ? ' · 自动同步' : ''}`
      : `已连接 ${cfg().owner}/${cfg().repo}${autoSyncOn() ? ' · 自动同步' : ''}`;
  } else {
    $('syncBadge').textContent = MODE === 'proxy' ? '未连接（需访问口令）' : '未连接 GitHub';
  }
  $('syncBadge').className = 'badge ' + (isConfigured() ? 'badge-on' : 'badge-off');
  const line = $('syncStatusLine');
  if (line) line.textContent = isConfigured()
    ? `状态：${autoSyncOn() ? `开启，每 ${syncIntervalSec()} 秒检查一次远端变化` : '已暂停'}；上次同步：${$('updatedTime').textContent || '尚未同步'}`
    : '请先完成 GitHub 连接后再开启自动同步。';
}
function startAutoSync() {
  clearInterval(syncTimer);
  syncTimer = null;
  if (isConfigured() && autoSyncOn()) syncTimer = setInterval(() => checkRemote(false), syncIntervalSec() * 1000);
  updateSyncUi();
}
async function checkRemote(manual = false) {
  if (!isConfigured() || syncing) return;
  syncing = true;
  try {
    const items = await fetchDir();
    const fp = fingerprint(items);
    if (fp === lastFingerprint) {
      $('updatedTime').textContent = `同步于 ${nowTime()}`;
      if (manual) { toast('已是最新版本'); showSyncNotice('已是最新版本', 'info', 2600); }
      return;
    }
    const prev = new Map(records.map((r) => [r.__fileName, r]));
    const before = prev.size;
    await loadRecords(items);
    let changed = 0;
    records.forEach((r) => { const o = prev.get(r.__fileName); if (!o || o.__sha !== r.__sha) changed++; });
    if (before !== records.length) changed = Math.max(changed, Math.abs(before - records.length));
    if ($('editorModal').classList.contains('open')) {
      remoteDirty = true;
      showSyncNotice(`他人已更新 ${changed} 个车次，列表已同步；你正在编辑，保存时请留意冲突提示。`, 'warn');
    } else {
      showSyncNotice(`已自动同步他人最新修改（${changed} 个车次）`, 'info', 4200);
      toast(`已同步他人最新修改（${changed} 个车次）`);
    }
  } catch (e) {
    if (manual) toast(e.message, true);
    else $('updatedTime').textContent = '同步异常';
  } finally { syncing = false; updateSyncUi(); }
}
async function loadRecords(prefetched) {
  if (!isConfigured()) { records = []; lastFingerprint = ''; remoteDirty = false; renderAll(); return; }
  if (MODE === 'proxy' && !proxyInfo) await loadProxyInfo();
  const items = prefetched || await fetchDir();
  const files = items.filter((i) => i.type === 'file' && i.name.toLowerCase().endsWith('.json'));
  lastFingerprint = fingerprint(items);
  records = await mapLimit(files, 6, async (f) => {
    const data = await github(`data/${encodeURIComponent(f.name)}?ref=${encodeURIComponent(branch())}`);
    return normalize(JSON.parse(decodeBase64Utf8(data.content)), { name: f.name, path: f.path, sha: f.sha, html_url: f.html_url });
  });
  remoteDirty = false;
  $('updatedTime').textContent = `同步于 ${nowTime()}`;
  renderAll();
}

function renderAll() {
  updateSyncUi();
  $('sideUser').textContent = isConfigured()
    ? `当前账号：${actor()}`
    : (MODE === 'proxy' ? '未填写访问口令' : '未连接 GitHub');
  $('sideBackup').href = isConfigured() && repoOwner() && repoName()
    ? `https://github.com/${encodeURIComponent(repoOwner())}/${encodeURIComponent(repoName())}`
    : '#';
  renderOverview();
  renderTodo();
  renderLedger();
  renderDispatch();
  renderTable();
  renderMissing();
  renderArchive();
}

function metricCard(label, value, desc, cls) {
  return `<div class="metric ${cls}"><div class="metric-label">${esc(label)}</div><div class="metric-value">${value}</div><div class="metric-desc">${esc(desc)}</div></div>`;
}
function dueRow(rec, mode) {
  const isDispatch = mode === 'dispatch';
  const warn = isDispatch ? dispatchWarning(rec) : null;
  const due = isDispatch ? null : dueInfo(rec);
  const st = overallStatus(rec);
  const bar = isDispatch
    ? (warn ? `<span class="deadline-bar ${warn.cls === 'tag-warn' ? 'red' : 'green'}" style="display:block"></span><span class="deadline-text ${warn.cls === 'tag-warn' ? 'red' : 'muted'}">${esc(warn.text)}</span>` : '')
    : (due ? `<span class="deadline-bar ${due.cls}" style="display:block"></span><span class="deadline-text ${due.cls}">${esc(due.text)}</span>` : '');
  const meta = mode === 'dispatch'
    ? `发货日期 ${esc(fmtDate(rec.dispatch.shipDate) || UNKNOWN)} · 报关进度 ${esc(rec.dispatch.progress || UNKNOWN)}`
    : `采购合同 ${esc(rec.contractNo)} · 销售合同 ${esc(rec.salesContractNo)}`;
  return `<div class="due-row">
    <div class="due-main">
      <div class="due-title">${esc(rec.category)} ${esc(rec.vehicle)} <span class="tag-sample">记录</span></div>
      <div class="due-sub">${esc(meta)}</div>
    </div>
    <div class="due-right">
      <div class="due-date">${esc(fmtDate(mode === 'dispatch' ? rec.dispatch.shipDate : rec.deadline) || UNKNOWN)}${bar}</div>
      ${mode === 'dispatch' ? stateTag(rec.dispatch.progress || '未发车') : stateTag(st)}
      <button class="link-btn" data-edit="${esc(rec.__fileName)}" type="button">去处理</button>
    </div>
  </div>`;
}

function renderOverview() {
  const active = records.filter((r) => overallStatus(r) !== '齐全');
  const overdue = active.filter((r) => { const d = dueInfo(r); return d && d.days < 0; });
  const near = active.filter((r) => { const d = dueInfo(r); return d && d.days >= 0 && d.days <= 3; });
  const withDispatch = sortedDispatch();
  const notReleased = withDispatch.filter((r) => r.dispatch.progress !== '已放行');
  const released = withDispatch.filter((r) => r.dispatch.progress === '已放行');
  const done = records.filter((r) => overallStatus(r) === '齐全');
  const late = notReleased.filter((r) => {
    const ship = fmtDate(r.dispatch.shipDate);
    return ship && daysBetween(todayStr(), ship) > 5;
  });
  $('navTodoCount').textContent = active.length + notReleased.length ? String(active.length + notReleased.length) : '';
  $('metricGrid').innerHTML = [
    metricCard('待跟进单证', active.length, '未办结且有缺项', 'red'),
    metricCard('已逾期单证', overdue.length, '截止日已过仍有缺项', 'red'),
    metricCard('3 天内临近', near.length, '截止日 3 天内仍有缺项', 'orange'),
    metricCard('在途 / 未放行车辆', notReleased.length, '尚未放行的调度车辆', 'blue'),
    metricCard('已放行车辆', released.length, '报关进度为已放行', 'green'),
    metricCard('已完成单证', done.length, '整体状态全部已有', 'green'),
  ].join('');
  const dueList = [...overdue, ...near, ...active.filter((r) => { const d = dueInfo(r); return !d || d.days > 3; })];
  $('dueCount').textContent = `${dueList.length} 条`;
  $('dueList').innerHTML = dueList.length ? dueList.map((r) => dueRow(r, 'doc')).join('') : '<div class="empty">暂无超期或临近单证。</div>';
  $('lateDispatchCount').textContent = `${late.length} 条`;
  $('lateDispatchList').innerHTML = late.length ? late.map((r) => dueRow(r, 'dispatch')).join('') : '<div class="empty">暂无发货超 5 天未放行车辆。</div>';
}

function renderTodo() {
  const docs = sortedRecords().filter((r) => overallStatus(r) !== '齐全');
  const vehicles = sortedDispatch().filter((r) => r.dispatch.progress !== '已放行');
  $('todoDocCount').textContent = `${docs.length} 条`;
  $('todoVehicleCount').textContent = `${vehicles.length} 条`;
  $('todoDocList').innerHTML = docs.length ? docs.map((r) => {
    const due = dueInfo(r);
    return `<div class="due-row">
      <div class="due-main"><div class="due-title">${esc(r.category)} ${esc(r.vehicle)}</div>
      <div class="due-sub">${esc(r.purchaseMode || UNKNOWN)} · ${esc(r.salesChannel || UNKNOWN)} · 采购合同 ${esc(r.contractNo)} · 销售合同 ${esc(r.salesContractNo)}</div></div>
      <div class="due-right"><div class="due-date">${esc(fmtDate(r.deadline) || UNKNOWN)}${due ? `<span class="deadline-bar ${due.cls}" style="display:block"></span><span class="deadline-text ${due.cls}">${esc(due.text)}</span>` : ''}</div>
      ${stateTag(overallStatus(r))}<span class="tag-muted">缺 ${missingItems(r).length} 项</span>
      <button class="link-btn" data-edit="${esc(r.__fileName)}" type="button">去处理</button></div>
    </div>`;
  }).join('') : '<div class="empty">暂无待跟进单证。</div>';
  $('todoVehicleList').innerHTML = vehicles.length ? vehicles.map((r) => {
    const d = r.dispatch;
    return `<div class="due-row">
      <div class="due-main"><div class="due-title">${esc(d.no || UNKNOWN)} · ${esc(r.category)}</div>
      <div class="due-sub">发货日期 ${esc(fmtDate(d.shipDate) || UNKNOWN)} · 国内车号 ${esc(d.domesticVehicle || UNKNOWN)} · 目的地 ${esc(d.destination || UNKNOWN)}</div></div>
      <div class="due-right">${stateTag(d.progress || '未发车')}
      <button class="link-btn" data-edit="${esc(r.__fileName)}" type="button">去处理</button></div>
    </div>`;
  }).join('') : '<div class="empty">暂无未放行车辆。</div>';
}

function ledgerRows() {
  const q = $('searchInput').value.trim().toLowerCase();
  const ch = $('filterChannel').value;
  const mode = $('filterMode').value;
  const st = $('filterStatus').value;
  return sortedRecords().filter((r) => {
    if (ch && r.salesChannel !== ch) return false;
    if (mode && r.purchaseMode !== mode) return false;
    if (st && overallStatus(r) !== st) return false;
    if (!q) return true;
    return [r.category, r.vehicle, r.contractNo, r.salesContractNo].some((v) => String(v || '').toLowerCase().includes(q));
  });
}

function detailHtml(rec) {
  const st = overallStatus(rec);
  const mi = missingItems(rec).length;
  return `<div class="detail-box">
    <div class="detail-head"><strong>${esc(rec.category)} · ${esc(rec.vehicle)} · ${DOC_ITEMS.length} 项资料明细</strong>
      ${mi ? `<span class="tag-warn">尚有 ${mi} 项缺项</span>` : '<span class="tag tag-齐全">已齐备</span>'}
      ${stateTag(st)}<span class="tag-muted">截止日 ${esc(fmtDate(rec.deadline) || UNKNOWN)}</span>
      <span class="tag-muted">最后更新 ${esc(rec.updatedAt ? new Date(rec.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '—')}${rec.updatedBy ? ' · ' + esc(rec.updatedBy) : ''}</span>
    </div>
    <div class="detail-groups">
      ${DOC_GROUPS.map((g) => `<div class="detail-group"><div class="detail-group-title">${esc(g.name)}</div>
        ${g.items.map((it) => `<div class="detail-item"><span>${esc(it.label)}</span>${stateTag(rec.docs[it.key])}</div>`).join('')}
      </div>`).join('')}
    </div>
  </div>`;
}

function renderLedger() {
  const list = ledgerRows();
  $('ledgerCount').textContent = `共 ${list.length} 条记录`;
  if (!isConfigured()) {
    $('ledgerWrap').innerHTML = `<div class="empty">${MODE === 'proxy'
      ? '尚未填写团队访问口令。请到「连接与说明」输入管理员提供的口令。'
      : '尚未连接 GitHub。请到「连接与说明」填写用户名、私有数据仓库名与个人访问令牌。'}</div>`;
    return;
  }
  if (!list.length) {
    $('ledgerWrap').innerHTML = `<div class="empty">${records.length ? '没有符合筛选条件的记录。' : '仓库中还没有车次记录，点右上角「新增资料」开始。'}</div>`;
    return;
  }
  const rows = list.map((r) => {
    const st = overallStatus(r);
    const due = dueInfo(r);
    const isOpen = expandedId && expandedId === r.__fileName;
    const main = `<tr class="${isOpen ? 'expanded' : ''}">
      <td>${esc(r.category)}</td>
      <td>${esc(r.vehicle)}</td>
      <td>${esc(r.purchaseMode || UNKNOWN)}</td>
      <td>${esc(r.salesChannel || UNKNOWN)}</td>
      <td>${esc(r.contractNo)}</td>
      <td>${esc(r.salesContractNo)}</td>
      <td><div class="deadline-cell"><span>${esc(fmtDate(r.deadline) || UNKNOWN)}</span>${due ? `<span class="deadline-bar ${due.cls}"></span><span class="deadline-text ${due.cls}">${esc(due.text)}</span>` : ''}</div></td>
      <td>${stateTag(st)}<div class="cell-meta"><span class="avatar">${esc((r.updatedBy || '?').slice(0, 1).toUpperCase())}</span>${esc(r.updatedBy || '—')} · ${esc(r.updatedAt ? new Date(r.updatedAt).toLocaleString('zh-CN', { hour12: false }).slice(5) : '—')}</div></td>
      <td><div class="cell-actions"><button data-detail="${esc(r.__fileName)}" type="button">${isOpen ? '收起' : '明细'}</button><button data-edit="${esc(r.__fileName)}" type="button">编辑</button><button class="del" data-del="${esc(r.__fileName)}" type="button">删除</button></div></td>
    </tr>`;
    return isOpen ? main + `<tr class="detail-row"><td colspan="9">${detailHtml(r)}</td></tr>` : main;
  }).join('');
  $('ledgerWrap').innerHTML = `<table><thead><tr><th>品类</th><th>车号</th><th>采购模式</th><th>销售去向</th><th>采购合同编号</th><th>销售合同编号</th><th>截止日</th><th>整体状态</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderDispatch() {
  const q = $('dispatchSearch').value.trim().toLowerCase();
  const pg = $('filterProgress').value;
  const list = sortedDispatch().filter((r) => {
    const d = r.dispatch;
    if (pg && d.progress !== pg) return false;
    if (!q) return true;
    return [d.no, r.category, r.vehicle, d.customsOwner, d.destination, d.domesticVehicle, r.contractNo]
      .some((v) => String(v || '').toLowerCase().includes(q));
  });
  $('dispatchCount').textContent = `共 ${list.length} 条记录`;
  if (!list.length) {
    $('dispatchWrap').innerHTML = '<div class="empty">暂无调度记录。在车次编辑弹窗的「出口调度信息」中填写后会自动出现在此表。</div>';
    return;
  }
  const rows = list.map((r) => {
    const d = r.dispatch;
    const warn = dispatchWarning(r);
    return `<tr>
      <td>${esc(d.no || UNKNOWN)}</td>
      <td><div class="cell-actions"><button data-edit="${esc(r.__fileName)}" type="button">编辑</button><button data-detail="${esc(r.__fileName)}" type="button">明细</button><button class="del" data-del="${esc(r.__fileName)}" type="button">删除</button></div></td>
      <td>${esc(r.category)}</td>
      <td>${esc(d.pieces || UNKNOWN)}</td>
      <td>${esc(d.netWeight || UNKNOWN)}</td>
      <td>${esc(d.grossWeight || UNKNOWN)}</td>
      <td>${esc(d.purchaseParty || UNKNOWN)}</td>
      <td><div class="deadline-cell"><span>${esc(fmtDate(d.shipDate) || UNKNOWN)}</span>${warn ? `<span class="${warn.cls}">${esc(warn.text)}</span>` : ''}</div></td>
      <td>${esc(d.domesticVehicle || UNKNOWN)}</td>
      <td>${esc(d.destination || UNKNOWN)}</td>
      <td>${stateTag(d.progress || '未发车')}</td>
    </tr>`;
  }).join('');
  $('dispatchWrap').innerHTML = `<table><thead><tr><th>编号</th><th>操作</th><th>品类</th><th>件数</th><th>总净重(kg)</th><th>总毛重(kg)</th><th>采购甲方</th><th>发货日期</th><th>国内车号</th><th>目的地</th><th>报关进度</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function tableColumns() {
  return [
    { label: '序号', get: (r, i) => String(i + 1) },
    ...FIELDS.map((f) => ({ label: f.label, get: (r) => r[f.key] })),
    { label: '采购模式', get: (r) => r.purchaseMode || UNKNOWN },
    { label: '销售去向', get: (r) => r.salesChannel || UNKNOWN },
    ...DOC_ITEMS.map((d) => ({ label: d.label, get: (r) => r.docs[d.key] })),
    { label: '整体状态', get: (r) => overallStatus(r) },
    { label: '备注', get: (r) => r.note || '' },
  ];
}
function renderTable() {
  const cols = tableColumns();
  if (!records.length) { $('tableWrap').innerHTML = '<div class="empty">暂无车次数据。</div>'; return; }
  const head = cols.map((c) => `<th>${esc(c.label)}</th>`).join('');
  const body = sortedRecords().map((r, i) => '<tr>' + cols.map((c, ci) => {
    const v = c.get(r, i);
    if (ci === 0) return `<td>${esc(v)}</td>`;
    if (STATES.includes(v)) return `<td>${stateTag(v)}</td>`;
    return `<td>${esc(v)}</td>`;
  }).join('') + '</tr>').join('');
  $('tableWrap').innerHTML = `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function missingText() {
  if (!records.length) return '暂无车次数据。';
  const parts = [];
  sortedRecords().forEach((r) => {
    const items = missingItems(r);
    if (!items.length) return;
    parts.push(`【${r.vehicle}｜${r.category}】缺 ${items.length} 项\n` + items.map((d) => `  - ${d.label}（${r.docs[d.key]}）｜风险提示：${RISK[d.key]}`).join('\n'));
  });
  return parts.length ? parts.join('\n\n') : '全部车次无缺失或待补项。';
}
function renderMissing() {
  if (!records.length) { $('missingWrap').innerHTML = '<div class="empty">暂无车次数据。</div>'; return; }
  const cards = sortedRecords().map((r) => {
    const items = missingItems(r);
    if (!items.length) return '';
    return `<div class="missing-card"><h3>${esc(r.vehicle)}｜${esc(r.category)} ${stateTag(overallStatus(r))}</h3>
      ${items.map((d) => `<div class="missing-item"><div style="display:flex;align-items:center;gap:8px"><strong>${esc(d.label)}</strong>${stateTag(r.docs[d.key])}</div>
      <div class="risk"><strong>风险提示：</strong>${esc(RISK[d.key])}</div></div>`).join('')}
    </div>`;
  }).filter(Boolean);
  $('missingWrap').innerHTML = cards.length ? cards.join('') : '<div class="empty">全部车次无缺失或待补项。</div>';
}

function renderArchive() {
  const done = sortedRecords().filter((r) => overallStatus(r) === '齐全');
  $('archiveWrap').innerHTML = done.length ? done.map((r) => `<article class="record-card" data-edit="${esc(r.__fileName)}">
    <div class="record-top"><div><div class="record-vehicle">${esc(r.vehicle)}</div><div class="record-category">${esc(r.category)} · ${esc(r.salesChannel || UNKNOWN)}</div></div>${stateTag('齐全')}</div>
    <div class="record-foot">截止日 ${esc(fmtDate(r.deadline) || UNKNOWN)} · 更新 ${esc(r.updatedBy || '—')} ${esc(r.updatedAt ? new Date(r.updatedAt).toLocaleString('zh-CN', { hour12: false }).slice(5) : '')}</div>
  </article>`).join('') : '<div class="empty">暂无整体状态为「齐全」的车次。</div>';
}

function openEditor(rec) {
  editing = rec ? JSON.parse(JSON.stringify(rec)) : {
    __sha: '', __fileName: '', __html_url: '', updatedAt: '', updatedBy: '', note: '',
    purchaseMode: '', salesChannel: '', docs: {}, dispatch: {},
    ...Object.fromEntries(FIELDS.map((f) => [f.key, ''])),
  };
  $('editorTitle').textContent = rec ? `编辑：${rec.category} · ${rec.vehicle}` : '新增资料';
  $('editorMeta').textContent = rec
    ? `文件：${rec.__path}　|　更新：${rec.updatedAt ? new Date(rec.updatedAt).toLocaleString('zh-CN', { hour12: false }) : '—'} · ${rec.updatedBy || ''}`
    : '保存时按车号生成一个独立 JSON 文件，不同车次互不干扰。';
  FIELDS.forEach((f) => { $(`f_${f.key}`).value = editing[f.key] === UNKNOWN ? '' : (editing[f.key] || ''); });
  $('f_purchaseMode').value = editing.purchaseMode || '';
  $('f_salesChannel').value = editing.salesChannel || '';
  $('f_note').value = editing.note || '';
  DISPATCH_FIELDS.forEach((d) => { $(`d_${d.key}`).value = editing.dispatch[d.key] || ''; });
  buildStatusRows();
  $('btnDelete').style.display = rec ? 'inline-flex' : 'none';
  const showHistory = MODE !== 'proxy' && rec && editing.__html_url;
  $('linkHistory').style.display = showHistory ? 'inline-flex' : 'none';
  if (showHistory) $('linkHistory').href = editing.__html_url.replace('/blob/', '/commits/');
  $('editorModal').classList.add('open');
  $('editorModal').setAttribute('aria-hidden', 'false');
}

function buildStatusRows() {
  $('statusRows').innerHTML = DOC_GROUPS.map((g) => `<div class="status-group">
    <div class="status-group-title">${esc(g.name)}</div>
    <div class="status-rows">${g.items.map((d) => `<div class="status-row"><span>${esc(d.label)}</span>
      <select class="input select doc-state" data-doc="${esc(d.key)}" aria-label="${esc(d.label)}状态">
        ${STATES.map((s) => `<option value="${s}" ${editing.docs[d.key] === s ? 'selected' : ''}>${s}</option>`).join('')}
      </select></div>`).join('')}</div>
  </div>`).join('');
}

function collectEditor() {
  const out = { ...editing, docs: {}, dispatch: {} };
  FIELDS.forEach((f) => {
    const v = $(`f_${f.key}`).value.trim();
    out[f.key] = v || UNKNOWN;
  });
  out.purchaseMode = $('f_purchaseMode').value;
  out.salesChannel = $('f_salesChannel').value;
  out.note = $('f_note').value.trim();
  document.querySelectorAll('.doc-state').forEach((sel) => { out.docs[sel.dataset.doc] = sel.value; });
  DISPATCH_FIELDS.forEach((d) => { out.dispatch[d.key] = $(`d_${d.key}`).value.trim(); });
  return out;
}

function applyApplicability() {
  const channel = $('f_salesChannel').value;
  let changed = 0;
  document.querySelectorAll('.doc-state').forEach((sel) => {
    const item = DOC_ITEMS.find((d) => d.key === sel.dataset.doc);
    if (item && item.group === '出口单证') {
      if (channel === '对内销售' && sel.value !== '不适用') { sel.value = '不适用'; changed++; }
      else if (channel === '出口销售' && sel.value === '不适用') { sel.value = '缺失'; changed++; }
    }
  });
  if (changed) toast(channel === '对内销售' ? '出口单证 3 项已自动标为「不适用」' : '出口单证 3 项已恢复为「缺失」，请按实际改填');
}

async function saveEditor(shaOverride) {
  if (!isConfigured()) { toast(MODE === 'proxy' ? '请先填写团队访问口令' : '请先填写 GitHub 连接配置', true); return; }
  const rec = collectEditor();
  const isNew = !editing.__sha;
  const fileName = editing.__fileName || safeFileName(rec.vehicle);
  rec.__fileName = fileName;
  rec.updatedAt = new Date().toISOString();
  rec.updatedBy = actor();

  const clean = {};
  FIELDS.forEach((f) => { clean[f.key] = rec[f.key]; });
  clean.purchaseMode = rec.purchaseMode;
  clean.salesChannel = rec.salesChannel;
  clean.docs = rec.docs;
  clean.dispatch = rec.dispatch;
  clean.note = rec.note;
  clean.updatedAt = rec.updatedAt;
  clean.updatedBy = rec.updatedBy;

  const body = {
    message: `${isNew ? '新建' : '更新'}车次 ${rec.vehicle} 单证资料`,
    content: encodeUtf8Base64(JSON.stringify(clean, null, 2)),
    branch: branch(),
  };
  const sha = shaOverride || editing.__sha;
  if (sha) body.sha = sha;

  $('btnSave').disabled = true;
  try {
    const res = await github(`data/${encodeURIComponent(fileName)}`, { method: 'PUT', body: JSON.stringify(body) });
    editing.__sha = res.content.sha;
    editing.__html_url = res.content.html_url;
    editing.__fileName = res.content.name;
    closeModal('editor');
    hideSyncNotice();
    toast(isNew ? '已新建并保存' : '已保存');
    await loadRecords();
  } catch (e) {
    if (e.status === 409) showConflict(rec, fileName);
    else toast(e.message, true);
  } finally { $('btnSave').disabled = false; }
}

function showConflict(localRec, fileName) {
  conflictState = { localRec, fileName };
  $('linkConflictHistory').href = `https://github.com/${encodeURIComponent(repoOwner())}/${encodeURIComponent(repoName())}/commits/${encodeURIComponent(branch())}/data/${encodeURIComponent(fileName)}`;
  $('linkConflictHistory').style.display = MODE === 'proxy' ? 'none' : '';
  $('conflictDetail').textContent = `车次「${localRec.vehicle}」在你编辑期间已被他人更新，直接保存会覆盖对方改动。建议先查看提交记录，再选择载入对方版本或确认覆盖。`;
  $('conflictModal').classList.add('open');
  $('conflictModal').setAttribute('aria-hidden', 'false');
}
async function loadRemoteIntoEditor() {
  if (!conflictState) return;
  try {
    const data = await github(`data/${encodeURIComponent(conflictState.fileName)}?ref=${encodeURIComponent(branch())}`);
    const rec = normalize(JSON.parse(decodeBase64Utf8(data.content)), { name: data.name, path: data.path, sha: data.sha, html_url: data.html_url });
    closeModal('conflict');
    openEditor(rec);
    toast('已载入对方最新版本');
  } catch (e) { toast(e.message, true); }
}
async function overwriteRemote() {
  if (!conflictState) return;
  if (!confirm('确认用你当前的填写内容覆盖对方的最新版本？覆盖后对方改动仍保留在 GitHub 提交历史中，可回滚。')) return;
  try {
    const data = await github(`data/${encodeURIComponent(conflictState.fileName)}?ref=${encodeURIComponent(branch())}`);
    closeModal('conflict');
    await saveEditor(data.sha);
    toast('已以你的版本覆盖并保存');
  } catch (e) { toast(e.message, true); }
}
async function deleteRecord(fileName) {
  const rec = records.find((r) => r.__fileName === fileName);
  if (!rec) return;
  if (!confirm(`确认删除车次「${rec.vehicle}」？该操作会从团队数据仓库（GitHub）删除对应文件，提交历史仍可追溯。`)) return;
  try {
    await github(`data/${encodeURIComponent(fileName)}`, {
      method: 'DELETE',
      body: JSON.stringify({ message: `删除车次 ${rec.vehicle} 单证资料`, sha: rec.__sha, branch: branch() }),
    });
    closeModal('editor');
    toast('已删除该文件');
    await loadRecords();
  } catch (e) { toast(e.message, true); }
}

function closeModal(name) {
  const el = $(name === 'editor' ? 'editorModal' : 'conflictModal');
  el.classList.remove('open');
  el.setAttribute('aria-hidden', 'true');
}
function switchView(view) {
  document.querySelectorAll('.nav-item').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  $('sidebar').classList.remove('open');
}
function openRecord(fileName) {
  const rec = records.find((r) => r.__fileName === fileName);
  if (rec) openEditor(rec);
}
function findRecord(fileName) { return records.find((r) => r.__fileName === fileName); }

function tsvFrom(cols, list) {
  return [cols.map((c) => c.label).join('\t')].concat(list.map((r, i) => cols.map((c) => c.get(r, i)).join('\t'))).join('\n');
}
function csvCell(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function csvFrom(cols, list) {
  return '\uFEFF' + [cols.map((c) => csvCell(c.label)).join(',')]
    .concat(list.map((r, i) => cols.map((c) => csvCell(c.get(r, i))).join(',')))
    .join('\r\n');
}
function downloadCsv(text, name) {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}
async function copyText(text, okMsg) {
  try { await navigator.clipboard.writeText(text); toast(okMsg); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    toast(okMsg);
  }
}

function bind() {
  document.querySelectorAll('.nav-item').forEach((t) => t.addEventListener('click', () => switchView(t.dataset.view)));
  $('btnMenu').addEventListener('click', () => $('sidebar').classList.toggle('open'));
  $('btnRefresh').addEventListener('click', () => checkRemote(true));
  ['btnLedgerRefresh', 'btnDispatchRefresh'].forEach((id) => $(id).addEventListener('click', () => loadRecords().then(() => toast('已刷新')).catch((e) => toast(e.message, true))));
  $('btnAutoSync').addEventListener('click', () => {
    const next = !autoSyncOn();
    const sc = syncCfg();
    saveSyncCfg({ ...sc, enabled: next });
    $('cfgAutoSync').checked = next;
    startAutoSync();
    toast(next ? `自动同步已开启（每 ${syncIntervalSec()} 秒检查）` : '自动同步已暂停，可手动刷新');
    if (next) checkRemote(false);
  });
  $('cfgAutoSync').addEventListener('change', () => {
    const sc = syncCfg();
    saveSyncCfg({ ...sc, enabled: $('cfgAutoSync').checked });
    startAutoSync();
    if (autoSyncOn()) checkRemote(false);
  });
  $('cfgSyncInterval').addEventListener('change', () => {
    const sc = syncCfg();
    saveSyncCfg({ ...sc, interval: Number($('cfgSyncInterval').value) || 15 });
    startAutoSync();
    toast(`检查间隔已设为 ${syncIntervalSec()} 秒`);
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkRemote(false); });
  window.addEventListener('focus', () => checkRemote(false));
  window.addEventListener('online', () => checkRemote(false));
  ['searchInput', 'filterChannel', 'filterMode', 'filterStatus'].forEach((id) => $(id).addEventListener('input', renderLedger));
  $('dispatchSearch').addEventListener('input', renderDispatch);
  $('filterProgress').addEventListener('change', renderDispatch);

  const needCfgMsg = MODE === 'proxy' ? '请先填写团队访问口令' : '请先配置 GitHub 连接';
  $('btnNew').addEventListener('click', () => isConfigured() ? openEditor(null) : (switchView('settings'), toast(needCfgMsg, true)));
  $('btnNewDispatch').addEventListener('click', () => isConfigured() ? openEditor(null) : (switchView('settings'), toast(needCfgMsg, true)));
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-edit], [data-detail], [data-del]');
    if (!btn) return;
    if (btn.dataset.edit) openRecord(btn.dataset.edit);
    else if (btn.dataset.del) deleteRecord(btn.dataset.del);
    else if (btn.dataset.detail) {
      expandedId = expandedId === btn.dataset.detail ? '' : btn.dataset.detail;
      renderLedger();
      renderDispatch();
    }
  });
  $('ledgerWrap').addEventListener('click', (e) => {
    const card = e.target.closest('[data-edit]');
    if (card && !e.target.closest('button')) openRecord(card.dataset.edit);
  });
  $('f_salesChannel').addEventListener('change', applyApplicability);
  $('btnSave').addEventListener('click', () => saveEditor());
  $('btnDelete').addEventListener('click', () => editing && deleteRecord(editing.__fileName));
  $('btnConflictReload').addEventListener('click', loadRemoteIntoEditor);
  $('btnConflictOverwrite').addEventListener('click', overwriteRemote);
  document.querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', () => closeModal(el.dataset.close)));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeModal('editor'); closeModal('conflict'); } });

  const cols = tableColumns();
  const dispatchCols = [
    { label: '编号', get: (r) => r.dispatch.no || UNKNOWN },
    { label: '品类', get: (r) => r.category },
    { label: '车号', get: (r) => r.vehicle },
    { label: '件数', get: (r) => r.dispatch.pieces || UNKNOWN },
    { label: '总净重(kg)', get: (r) => r.dispatch.netWeight || UNKNOWN },
    { label: '总毛重(kg)', get: (r) => r.dispatch.grossWeight || UNKNOWN },
    { label: '采购甲方', get: (r) => r.dispatch.purchaseParty || UNKNOWN },
    { label: '发货日期', get: (r) => fmtDate(r.dispatch.shipDate) || UNKNOWN },
    { label: '国内车号', get: (r) => r.dispatch.domesticVehicle || UNKNOWN },
    { label: '报关进度', get: (r) => r.dispatch.progress || '未发车' },
    { label: '目的地', get: (r) => r.dispatch.destination || UNKNOWN },
    { label: '报关负责人', get: (r) => r.dispatch.customsOwner || UNKNOWN },
  ];
  ['btnCopyTable', 'btnCopyTable2'].forEach((id) => $(id).addEventListener('click', () => records.length ? copyText(tsvFrom(cols, sortedRecords()), '对照表已复制，可直接粘贴到 Excel') : toast('暂无数据', true)));
  $('btnCopyMissing').addEventListener('click', () => copyText(missingText(), '缺失清单已复制'));
  $('btnExportTable').addEventListener('click', () => records.length ? downloadCsv(csvFrom(cols, sortedRecords()), `资料齐全对照表_${todayStr()}.csv`) : toast('暂无数据', true));
  $('btnExportCsv').addEventListener('click', () => records.length ? downloadCsv(csvFrom(cols, sortedRecords()), `资料齐全对照表_${todayStr()}.csv`) : toast('暂无数据', true));
  $('btnExportDispatch').addEventListener('click', () => { const l = sortedDispatch(); l.length ? downloadCsv(csvFrom(dispatchCols, l), `出口调度_${todayStr()}.csv`) : toast('暂无调度数据', true); });

  const sc = syncCfg();
  $('cfgAutoSync').checked = sc.enabled !== false;
  $('cfgSyncInterval').value = String(sc.interval || 15);
  $('btnSave').textContent = MODE === 'proxy' ? '保存' : '保存到 GitHub';
  if (MODE === 'proxy') {
    $('githubPanel').style.display = 'none';
    $('proxyPanel').style.display = '';
    bindProxySettings();
  } else {
    $('proxyPanel').style.display = 'none';
    bindGithubSettings();
  }
}

function applyProxyInfo(info) {
  proxyInfo = info;
  const link = $('sideBackup');
  if (link) link.href = `https://github.com/${encodeURIComponent(info.owner)}/${encodeURIComponent(info.repo)}`;
  $('sideUser').textContent = `当前账号：${actor()}`;
}

function bindProxySettings() {
  const c = proxyCfg();
  $('cfgCode').value = c.code || '';
  $('cfgName').value = c.name || '';
  const check = async (code) => {
    const res = await fetch('api/info', { headers: { 'X-Team-Code': code } });
    if (res.status === 401) throw new Error('访问口令不正确，请向管理员确认');
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.json()).message || ''; } catch { /* ignore */ }
      throw new Error(detail || `无法连接同步服务（${res.status}）`);
    }
    return res.json();
  };
  $('btnProxyTest').addEventListener('click', async () => {
    const out = $('proxyResult');
    const code = $('cfgCode').value.trim();
    if (!code) { out.textContent = '请填写团队访问口令。'; out.className = 'test-result err'; return; }
    try {
      const info = await check(code);
      out.textContent = `口令正确：将同步到 ${info.owner}/${info.repo}（分支 ${info.branch}）。`;
      out.className = 'test-result ok';
    } catch (err) { out.textContent = err.message; out.className = 'test-result err'; }
  });
  $('proxyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = $('proxyResult');
    const code = $('cfgCode').value.trim();
    const name = $('cfgName').value.trim();
    if (!code) { out.textContent = '请填写团队访问口令。'; out.className = 'test-result err'; return; }
    try {
      const info = await check(code);
      saveProxyCfg({ code, name });
      applyProxyInfo(info);
      $('cfgCode').value = '';
      out.textContent = '口令已保存，正在载入车次…';
      out.className = 'test-result ok';
      renderAll();
      startAutoSync();
      await loadRecords();
      toast('已连接团队数据');
    } catch (err) {
      out.textContent = err.message;
      out.className = 'test-result err';
    }
  });
}

function bindGithubSettings() {
  const c = cfg();
  $('cfgOwner').value = c.owner || '';
  $('cfgRepo').value = c.repo || '';
  $('cfgBranch').value = c.branch || 'main';
  $('settingsForm').addEventListener('submit', (e) => {
    e.preventDefault();
    saveCfg({
      owner: $('cfgOwner').value.trim(), repo: $('cfgRepo').value.trim(),
      branch: $('cfgBranch').value.trim() || 'main', token: $('cfgToken').value.trim() || c.token || '',
    });
    $('cfgToken').value = '';
    $('testResult').textContent = '设置已保存。';
    $('testResult').className = 'test-result ok';
    renderAll();
    startAutoSync();
    loadRecords().then(() => toast('配置已保存并载入车次')).catch((err) => toast(err.message, true));
  });
  $('btnTest').addEventListener('click', async () => {
    const owner = $('cfgOwner').value.trim(), repo = $('cfgRepo').value.trim(), token = $('cfgToken').value.trim() || cfg().token;
    const out = $('testResult');
    if (!owner || !repo || !token) { out.textContent = '请填写用户名、数据仓库名与 Token。'; out.className = 'test-result err'; return; }
    try {
      const u = await fetch('https://api.github.com/user', { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } });
      if (!u.ok) throw new Error(`令牌验证失败（${u.status}），请检查是否过期或权限不足`);
      const user = await u.json();
      const r = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } });
      if (!r.ok) throw new Error(`无法访问仓库 ${owner}/${repo}（${r.status}），请确认仓库存在且令牌已授权该仓库`);
      const info = await r.json();
      if (!info.permissions?.push) throw new Error('令牌缺少该仓库的写权限（Contents: Read and write）');
      out.textContent = `连接成功：${user.login} → ${info.full_name}，具备读写权限。`;
      out.className = 'test-result ok';
    } catch (err) { out.textContent = err.message; out.className = 'test-result err'; }
  });
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
bind();
loadRecords().catch((e) => toast(e.message, true));
startAutoSync();
