
import { api, apiRequest, isUnauthorized } from './api.js';
import { icon } from './icons.js';
import { runSpeedTest } from './speedtest.js';
import {
  loadSession, saveSession, clearSession, loadPrefs, savePrefs,
  PILL_IDS, PILLS_AUTO_REFRESH_OPTIONS,
} from './store.js';
import {
  hasNativeBridge, nativeAgentUrl, nativeGatewayIp, nativeNotify, nativeScanWifi, nativeVibrate,
} from './native.js';

const appEl = document.getElementById('app');

const ADAPTER_OPTIONS = [
  { value: 'auto', label: 'Auto-detect (recommended)' },
  { value: 'huawei', label: 'Huawei HS8145C5 / EchoLife' },
  { value: 'openwrt', label: 'OpenWrt / Linux router' },
  { value: 'mock', label: 'Demo mode (no router)' },
];

const THEME_OPTIONS = [
  { value: 'system', label: 'System', icon: 'monitor', hint: 'Follows your phone' },
  { value: 'light', label: 'Light', icon: 'sun', hint: 'High contrast' },
  { value: 'dark', label: 'Dark', icon: 'moon', hint: 'Slate / navy' },
];

const PILL_META = {
  bundle:  { label: 'Bundle / Plan',      icon: 'bundle',  short: 'Bundle' },
  network: { label: 'WiFi Speed',          icon: 'gauge',   short: 'Speed' }, // repurposed display label in dashboard
  data:    { label: 'Used MBs',            icon: 'data',    short: 'Data' },
  wan_ip:  { label: 'WAN IP',              icon: 'globe',   short: 'WAN IP' },
  uptime:  { label: 'Uptime',              icon: 'clock',   short: 'Uptime' },
  clients: { label: 'Connected Devices',   icon: 'devices', short: 'Devices' },
};

const DEFAULT_PILL_VIS = { bundle: true, network: true, data: true, clients: true, wan_ip: false, uptime: false };

const prefs = loadPrefs();

const state = {
  screen: 'dashboard', // always-open dashboard
  panel: null, // null | 'router-settings' | 'devices' | 'wifi' | 'hotspot' | 'scan' | 'logs' | 'about'
  drawerOpen: false,
  token: loadSession(),
  status: null,
  devices: [],
  counts: { total: 0, online: 0, allowed: 0, pending: 0, blocked: 0, hotspot: 0 },
  lastSyncAt: null,
  syncError: null,
  deviceFilter: 'approved',
  busy: null,
  refreshing: false,
  logoutBusy: false,
  connectBusy: false,
  wsState: 'disconnected',
  prefs: { ip: prefs.ip, username: prefs.username, adapter: prefs.adapter },
  notifications: Boolean(prefs.notifications),
  theme: prefs.theme,
  // pills
  pills: null,
  pillsLoading: false,
  pillsRefreshing: false,
  pillsError: null,
  pillsExpanded: null,
  pillsSettingsOpen: false,
  pillsAutoRefresh: prefs.pillsAutoRefresh,
  pillsHidden: prefs.pillsHidden,
  pillsRowHidden: prefs.pillsRowHidden,
  planBusy: false,
  // login/connect
  loginError: null,
  loginNotice: null,
  loginToolNotice: null,
  loginToolError: null,
  gatewayBusy: false,
  showConnectForm: false,
  offlineMode: false,
  // scans
  wifiScan: { active: false, context: null, loading: false, result: null, error: null, reveal: false },
  networkScan: { active: false, loading: false, result: null, error: null },
  // wifi form
  wifi: { ssid24:'', ssid5:'', guestSsid:'', password:'', logoutAll:false, showPassword:false, dirty:false, loaded:false, submitting:false, error:null, result:null },
  // hotspot
  hotspot: { settings: null, logs: [], loading: false, saving: false, error: null, loaded: false },
  // speed
  speed: { running:false, phase:'idle', ping_ms:null, download_mbps:null, upload_mbps:null, fallback:false, reason:null, tested_at:null },
  // misc
  confirm: null,
  toasts: [],
  ptr: { pulling:false, distance:0, refreshing:false },
};

let toastSeq = 0;
let ws = null;
let wsRetryCount = 0;
let wsRetryTimer = null;
let wsHeartbeat = null;
let fallbackTimer = null;
let pillsTimer = null;
let pendingRender = false;
let lastSheetKey = null;
let lastConnectionToastAt = 0;
let lastConnectionToastMessage = '';
let sessionEnding = false;
let silentSyncing = false;
let pullStartY = null;

// ------------------------------------------------------------------ helpers
function esc(value) {
  return String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#39;");
}
function spinner() { return '<span class="spinner" aria-hidden="true"></span>'; }
function formatClock(iso) {
  if (!iso) return '';
  const d = new Date(iso); if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour:'2-digit', minute:'2-digit' });
}
function formatClockSeconds(iso) {
  if (!iso) return '';
  const d = new Date(iso); if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour:'2-digit', minute:'2-digit', second:'2-digit' });
}
function formatDuration(minutes) {
  const m = Math.max(0, Math.round(Number(minutes)));
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m/60), rem = m%60;
  if (h < 24) return rem ? `${h}h ${rem}m` : `${h}h`;
  const days = Math.floor(h/24), rh = h%24;
  return rh ? `${days}d ${rh}h` : `${days}d`;
}
function formatUptime(seconds) {
  if (!Number.isFinite(Number(seconds)) || Number(seconds) <= 0) return 'Not reported';
  const total = Math.floor(Number(seconds)/60);
  const days = Math.floor(total/1440), hours = Math.floor((total%1440)/60), mins = total%60;
  if (days>0) return `${days}d ${hours}h`;
  if (hours>0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}
function formatSpeed(value, digits) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  return Number(value).toFixed(digits);
}
function deviceDomId(mac) { return `device-${String(mac).replace(/[^a-zA-Z0-9]/g,'-')}`; }
function deviceIcon(name) {
  const lower = String(name ?? '').toLowerCase();
  if (/(tv|television|chromecast|roku|fire ?stick)/.test(lower)) return 'tv';
  if (/(laptop|macbook|notebook|thinkpad|pc\b|desktop|computer)/.test(lower)) return 'laptop';
  if (/(iphone|phone|pixel|galaxy|android|ipad|tablet)/.test(lower)) return 'smartphone';
  return 'help-circle';
}
function statusMeta(status) {
  switch (status) {
    case 'allowed': return { label:'Allowed', tone:'ok', icon:'check-circle' };
    case 'pending': return { label:'Pending', tone:'warn', icon:'clock' };
    case 'blocked': return { label:'Blocked', tone:'danger', icon:'ban' };
    case 'HOTSPOT_SHARING_DETECTED': return { label:'Hotspot sharing', tone:'alert', icon:'alert' };
    case 'blocked for hotspot': return { label:'Blocked for hotspot', tone:'alert', icon:'alert' };
    default: return { label: status || 'Unknown', tone:'muted', icon:'info' };
  }
}
function isTtlSuspicious(ttl) { return Number.isInteger(ttl) && (ttl === 127 || (ttl > 0 && ttl < 64)); }
function passwordStrength(password) {
  if (!password) return { score:0, label:'Use at least 8 characters' };
  if (password.length < 8) return { score:1, label:'Too short' };
  let score = 1;
  if (password.length >= 12) score += 1;
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) score += 1;
  if (/\d/.test(password) && /[^A-Za-z0-9]/.test(password)) score += 1;
  score = Math.min(4, score);
  return { score, label: {1:'Weak',2:'Fair',3:'Good',4:'Strong'}[score] };
}
function isEditing() {
  const active = document.activeElement;
  return Boolean(active && active.closest && active.closest('form,input,textarea,select') && ['INPUT','TEXTAREA','SELECT'].includes(active.tagName));
}
function filteredDevices() {
  const list = state.devices;
  switch (state.deviceFilter) {
    case 'pending': return list.filter(d => d.status === 'pending');
    case 'blocked': return list.filter(d => d.status === 'blocked' || d.status === 'blocked for hotspot' || d.status === 'HOTSPOT_SHARING_DETECTED');
    case 'approved': return list.filter(d => d.status === 'allowed');
    case 'all': return list;
    default: return list;
  }
}
function filterCount(filter) {
  switch (filter) {
    case 'approved': return state.devices.filter(d=>d.status==='allowed').length;
    case 'pending': return state.counts.pending ?? 0;
    case 'blocked': return (state.counts.blocked ?? 0) + (state.counts.hotspot ?? 0);
    case 'all': return state.counts.total ?? 0;
    default: return 0;
  }
}
function hasRouterSession() { return Boolean(state.token && state.status?.session?.authenticated); }
function routerConnected() { return Boolean(state.status?.session?.authenticated); }

function persistPrefs() {
  savePrefs({
    ...state.prefs,
    notifications: state.notifications,
    theme: state.theme,
    pillsAutoRefresh: state.pillsAutoRefresh,
    pillsHidden: state.pillsHidden,
    pillsRowHidden: state.pillsRowHidden,
  });
}

// --------------------------------------------------------------------- theme
function systemPrefersLight() { try { return window.matchMedia('(prefers-color-scheme: light)').matches; } catch { return false; } }
function resolvedTheme(theme = state.theme) { if (theme === 'light' || theme === 'dark') return theme; return systemPrefersLight() ? 'light' : 'dark'; }
function applyTheme(theme = state.theme) {
  state.theme = ['system','light','dark'].includes(theme) ? theme : 'system';
  const root = document.documentElement;
  if (state.theme === 'system') root.removeAttribute('data-theme'); else root.dataset.theme = state.theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolvedTheme() === 'light' ? '#f4f7fb' : '#070b12');
}
function setTheme(theme) { applyTheme(theme); persistPrefs(); render(); }
function watchSystemTheme() {
  try {
    const q = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = () => { if (state.theme === 'system') { applyTheme('system'); if (!isEditing()) render(); } };
    if (q.addEventListener) q.addEventListener('change', onChange); else if (q.addListener) q.addListener(onChange);
  } catch {}
}

// ------------------------------------------------------------------- toasts
function pushToast({ message, type='info', title='', ttl=null }) {
  const ms = ttl ?? (type === 'error' || type === 'alert' ? 7000 : 3200);
  const id = ++toastSeq;
  state.toasts = [...state.toasts, { id, type, title, message }].slice(-4);
  renderToasts();
  window.setTimeout(() => dismissToast(id), ms);
}
function dismissToast(id) { const before = state.toasts.length; state.toasts = state.toasts.filter(t => t.id !== id); if (state.toasts.length !== before) renderToasts(); }
function renderToasts() { const region = document.getElementById('toast-region'); if (region) region.innerHTML = toastsTemplate(); }
function toastsTemplate() {
  return state.toasts.map((t) => {
    const icons = { success:'check-circle', error:'alert', alert:'alert', info:'info', warn:'alert' };
    return `<div class="toast toast--${esc(t.type)}" role="status"><span class="toast-icon">${icon(icons[t.type]||'info',{size:18})}</span><div class="toast-copy">${t.title?`<strong>${esc(t.title)}</strong>`:''}<p>${esc(t.message)}</p></div><button type="button" class="toast-close" data-action="dismiss-toast" data-id="${t.id}" aria-label="Dismiss">${icon('x',{size:15})}</button></div>`;
  }).join('');
}
function notifyBrowser(title, body, tag) {
  if (!state.notifications) return;
  if (hasNativeBridge()) { nativeNotify(title, body); return; }
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (document.visibilityState === 'visible') return;
  try { new Notification(title, { body, icon:'/icons/icon-192.png', badge:'/icons/icon-192.png', tag }); } catch {}
}

// ------------------------------------------------------------- state updates
function applyStatus(status) {
  if (!status) return;
  state.status = status;
  if (status.counts) state.counts = status.counts;
  if (status.last_sync_at !== undefined) state.lastSyncAt = status.last_sync_at;
  if (status.sync_error !== undefined) state.syncError = status.sync_error;
  if (status.hotspot_settings) state.hotspot.settings = status.hotspot_settings;
}
function applyDevices(payload) {
  if (!payload) return;
  if (Array.isArray(payload.devices)) state.devices = payload.devices;
  if (payload.counts) { state.counts = payload.counts; if (state.status) state.status.counts = payload.counts; }
  if (payload.last_sync_at) state.lastSyncAt = payload.last_sync_at;
  if (payload.sync_error !== undefined) { state.syncError = payload.sync_error; if (state.status) state.status.sync_error = payload.sync_error; }
}
function applyPills(payload) { if (!payload || !Array.isArray(payload.pills)) return; state.pills = payload; state.pillsError = null; }
function pillsData() { return state.pills && Array.isArray(state.pills.pills) ? state.pills : null; }
function visiblePills() { const data = pillsData(); if (!data) return []; return data.pills.filter(p => !state.pillsHidden.includes(p.id)); }

function resetWifiDraft() {
  Object.assign(state.wifi, { ssid24:'', ssid5:'', guestSsid:'', password:'', logoutAll:false, showPassword:false, dirty:false, loaded:false, submitting:false, error:null, result:null });
}
function ensureWifiDraft() {
  const wifi = state.status?.wifi; if (!wifi) return;
  if (state.wifi.loaded && state.wifi.dirty) return;
  if (!state.wifi.loaded || !state.wifi.dirty) {
    state.wifi.ssid24 = wifi.primary?.['2.4G']?.ssid ?? '';
    state.wifi.ssid5 = wifi.primary?.['5G']?.ssid ?? '';
    state.wifi.guestSsid = wifi.guest?.ssid ?? '';
    state.wifi.loaded = true;
    state.wifi.password = '';
    state.wifi.showPassword = false;
    state.wifi.submitting = false;
    state.wifi.error = null;
  }
}
function resetAppState() {
  state.status = null; state.devices = [];
  state.counts = { total:0, online:0, allowed:0, pending:0, blocked:0, hotspot:0 };
  state.lastSyncAt = null; state.syncError = null; state.deviceFilter = 'approved';
  state.busy = null; state.refreshing = false; state.logoutBusy = false; state.wsState = 'disconnected';
  resetWifiDraft();
  state.pills = null; state.pillsLoading = false; state.pillsRefreshing = false; state.pillsError = null; state.pillsExpanded = null;
  state.planBusy = false;
  state.hotspot = { settings: state.hotspot.settings ?? null, logs: [], loading:false, saving:false, error:null, loaded:false };
  state.networkScan = { active:false, loading:false, result:null, error:null };
  state.wifiScan = { active:false, context:null, loading:false, result:null, error:null, reveal:false };
  state.loginToolNotice = null; state.loginToolError = null; state.gatewayBusy = false;
  stopPillsAutoRefresh();
}

// ----------------------------------------------------------------- rendering
function render() {
  const y = window.scrollY;
  appEl.innerHTML = appTemplate();
  if (!state.drawerOpen) window.scrollTo(0, Math.min(y, Math.max(0, document.documentElement.scrollHeight)));
  bindDynamicRefs();
}
function renderIfSafe() { if (isEditing()) { pendingRender = true; return; } render(); }
function bindDynamicRefs() {
  // restore focus-less dynamic bits only
}

function connLabel() {
  if (routerConnected()) return 'Connected';
  if (state.offlineMode) return 'Offline mode';
  return 'Not Connected';
}
function connTone() { return routerConnected() ? 'ok' : 'warn'; }

function routerStatusPill() {
  const label = connLabel();
  const tone = connTone();
  const dot = tone === 'ok' ? '<span class="conn-dot" aria-hidden="true"></span>' : '<span class="conn-dot" aria-hidden="true"></span>';
  return `<span class="conn-pill conn-pill--${tone}" title="${esc(state.status?.router?.ip || state.prefs.ip || '')}">${dot}${esc(label)}</span>`;
}

function topbarTemplate() {
  const demo = Boolean(state.status?.router?.demo);
  return `
    <header class="topbar">
      <div class="brand" data-action="go-dashboard" role="button" tabindex="0" aria-label="Go to dashboard">
        <span class="brand-mark">${icon('shield-check',{size:21})}</span>
        <div class="brand-copy">
          <h1>WiFiGuard</h1>
          <p>Smart WiFi Security</p>
        </div>
      </div>
      <div class="top-meta">
        ${demo ? `<span class="demo-chip">${icon('sparkles',{size:12})}Demo</span>` : ''}
        ${routerStatusPill()}
        <button type="button" class="icon-btn icon-btn--surface menu-btn" data-action="toggle-drawer" aria-label="Open menu" aria-expanded="${state.drawerOpen}">${icon('sliders',{size:20})}</button>
      </div>
    </header>`;
}

// --------------------------------------------------------------- dashboard
function dashboardPillsTemplate() {
  if (state.pillsRowHidden) {
    return `
      <section class="pills-collapsed" aria-label="Hidden info pills">
        <button type="button" class="pills-show-btn" data-action="show-pills-row">
          ${icon('eye',{size:16})}<span>Show info pills</span><span class="pills-show-meta">Speed · Devices · Data · Bundle</span>
        </button>
      </section>`;
  }
  const data = pillsData();
  const visible = visiblePills();
  const refreshing = state.pillsRefreshing || state.pillsLoading;
  const updated = data?.updated_at ? `Updated ${formatClockSeconds(data.updated_at)}` : (routerConnected() ? 'Not updated yet' : 'Connect router for live data');

  // Compose the 4 primary pills, using available backend data or local fallbacks.
  const speedValue = state.speed.ping_ms !== null ? `${formatSpeed(state.speed.download_mbps,1)} Mbps` : 'Tap to test';
  const speedDetail = state.speed.ping_ms !== null ? `Ping ${Math.round(state.speed.ping_ms)} ms · Up ${formatSpeed(state.speed.upload_mbps,1)} Mbps` : 'Ping / Down / Up';
  const clientsCount = state.counts?.online ?? (data?.counts?.online ?? 0);
  const devicesValue = routerConnected() ? `${clientsCount} Online` : '—';
  const devicesDetail = routerConnected() ? `${state.counts.total ?? 0} known · ${state.counts.pending ?? 0} pending` : 'Connect router to see devices';
  const usagePill = data?.pills?.find(p=>p.id==='data');
  const usedValue = usagePill ? usagePill.value : '—';
  const usedDetail = usagePill ? (usagePill.detail || 'Today / This month') : 'Connect router for usage';
  const bundlePill = data?.pills?.find(p=>p.id==='bundle');
  const bundleValue = bundlePill ? bundlePill.value : 'Unknown Bundle';
  const bundleDetail = bundlePill ? (bundlePill.detail || '') : 'Set manually in Router Settings';

  const primary = [
    { id:'speed', label:'WiFi Speed', icon:'gauge', value:speedValue, detail:speedDetail, available:true, action:'pill-speed' },
    { id:'clients', label:'Connected Devices', icon:'devices', value:devicesValue, detail:devicesDetail, available:routerConnected(), action:'pill-devices' },
    { id:'data', label:'Used MBs', icon:'data', value:usedValue, detail:usedDetail, available:Boolean(usagePill?.available), estimated:Boolean(usagePill?.estimated), action:'toggle-pill-expand', pillId:'data' },
    { id:'bundle', label:'Bundle / Plan', icon:'bundle', value:bundleValue, detail:bundleDetail, available:true, action:'toggle-pill-expand', pillId:'bundle' },
  ].filter(p => !state.pillsHidden.includes(p.id));

  const cards = primary.map((p) => {
    const open = p.pillId && state.pillsExpanded === p.pillId;
    return `
      <button type="button" class="info-pill ${open?'is-expanded':''} ${p.available===false?'is-unavailable':''} ${p.estimated?'is-estimated':''}" data-action="${esc(p.action)}" data-pill="${esc(p.pillId||p.id)}" aria-label="${esc(p.label)}">
        <span class="info-pill-top">
          <span class="info-pill-icon">${icon(p.icon,{size:14})}</span>
          <span class="info-pill-label">${esc(p.label)}</span>
          ${p.estimated ? '<span class="info-pill-est">EST</span>' : ''}
        </span>
        <span class="info-pill-value">${esc(String(p.value))}</span>
        <span class="info-pill-detail">${esc(String(p.detail||''))}</span>
        <span class="info-pill-more">${p.action==='pill-speed' ? `${icon('play',{size:12})}Run speed test` : p.action==='pill-devices' ? `${icon('chevron-right',{size:12})}Open devices` : (open?`${icon('chevron-up',{size:12})}Hide details`:`${icon('chevron-down',{size:12})}Tap for details`)}</span>
      </button>`;
  }).join('');

  const expanded = data && state.pillsExpanded ? data.pills.find(p=>p.id===state.pillsExpanded) : null;
  return `
    <section class="card pills-card" aria-labelledby="pills-title">
      <div class="pills-head">
        <div class="pills-title">
          <span class="pills-title-icon">${icon('activity',{size:18})}</span>
          <div>
            <h2 id="pills-title">Overview</h2>
            <p>${icon('clock',{size:12})}<span>${esc(updated)}</span></p>
          </div>
        </div>
        <div class="pills-actions">
          <button type="button" class="icon-btn icon-btn--surface ${refreshing?'is-spinning':''}" data-action="refresh-pills" aria-label="Refresh info pills" ${refreshing?'disabled':''}>${icon('refresh',{size:18})}</button>
          <button type="button" class="icon-btn icon-btn--surface ${state.pillsSettingsOpen?'is-active':''}" data-action="toggle-pills-settings" aria-label="Customize pills" aria-expanded="${state.pillsSettingsOpen}">${icon('sliders',{size:18})}</button>
        </div>
      </div>
      ${state.pillsSettingsOpen ? pillsSettingsTemplate() : ''}
      <div class="pills-scroll" role="list" aria-label="Info pills">${cards || `<div class="pills-empty">${icon('eye-off',{size:18})}<div><strong>All pills hidden</strong><span>Use settings to show them.</span></div></div>`}</div>
      ${expanded ? pillsDetailTemplate(data, expanded) : ''}
    </section>`;
}

function pillsSettingsTemplate() {
  const ids = ['speed','clients','data','bundle','network','wan_ip','uptime'];
  const labels = { speed:'WiFi Speed', clients:'Connected Devices', data:'Used MBs', bundle:'Bundle / Plan', network:'Active Network', wan_ip:'WAN IP', uptime:'Uptime' };
  const icons = { speed:'gauge', clients:'devices', data:'data', bundle:'bundle', network:'wifi', wan_ip:'globe', uptime:'clock' };
  return `
    <div class="pills-settings">
      <p>Choose which pills appear on the dashboard.</p>
      <div class="pill-toggle-grid">${ids.map((id) => {
        const hidden = state.pillsHidden.includes(id);
        return `<button type="button" class="pill-toggle ${hidden?'is-off':''}" data-action="toggle-pill-visibility" data-pill="${id}" aria-pressed="${!hidden}">${icon(icons[id]||'info',{size:15})}<span>${esc(labels[id]||id)}</span>${icon(hidden?'eye-off':'eye',{size:15})}</button>`;
      }).join('')}</div>
      <div class="pills-settings-row">
        <button type="button" class="btn btn-ghost btn-mini" data-action="hide-pills-row">${icon('eye-off',{size:15})}<span>Hide entire row</span></button>
        <label class="pills-auto"><span>Auto</span><select id="pills-auto-refresh" aria-label="Auto-refresh info pills">${PILLS_AUTO_REFRESH_OPTIONS.map(n=>`<option value="${n}" ${state.pillsAutoRefresh===n?'selected':''}>${n===0?'Off':`${n}s`}</option>`).join('')}</select></label>
      </div>
    </div>`;
}

function pillsDetailTemplate(data, pill) {
  const metrics = Array.isArray(pill.metrics) ? pill.metrics : [];
  return `
    <div class="pill-detail" role="region" aria-label="${esc(pill.label)} details">
      <div class="pill-detail-head">
        <div class="pill-detail-title"><span class="pill-detail-icon">${icon(pill.icon||'info',{size:18})}</span><div><span>${esc(pill.label)}</span><strong>${esc(pill.value)}</strong></div></div>
        <button type="button" class="icon-btn" data-action="close-pill-detail" aria-label="Close details">${icon('x',{size:16})}</button>
      </div>
      ${metrics.length ? `<dl class="pill-metrics">${metrics.map(m=>`<div class="pill-metric ${['Today','This Month','Session'].includes(m.label)?'pill-metric--usage':''}"><dt>${esc(m.label)}</dt><dd>${esc(m.value)}</dd></div>`).join('')}</dl>` : ''}
      ${pill.note ? `<p class="pill-detail-note">${icon('info',{size:14})}<span>${esc(pill.note)}</span></p>` : ''}
      <div class="pill-detail-foot">
        <span class="pill-source">${icon('server',{size:12})}Source: ${esc(pill.source || 'unknown')}</span>
        ${pill.estimated ? `<span class="pill pill--warn">Estimated</span>` : ''}
        ${pill.available===false ? `<span class="pill pill--muted">Unavailable</span>` : `<span class="pill pill--ok">Available</span>`}
      </div>
    </div>`;
}

function speedCardTemplate() {
  const s = state.speed;
  const running = s.running;
  const phase = running || s.phase === 'done' ? s.phase : 'idle';
  const statusLine = running
    ? (s.phase==='ping'?'Measuring ping…':s.phase==='download'?'Measuring download speed…':s.phase==='upload'?'Measuring upload speed…':'Finishing up…')
    : (s.fallback && s.phase==='done' ? 'Offline estimate shown' : s.phase==='done' ? `Cloudflare • ${formatClock(s.tested_at)}` : 'Cloudflare endpoints • about 10 seconds');
  const badge = s.fallback && s.phase === 'done' ? '<span class="pill pill--warn">Offline estimate</span>' : '<span class="pill pill--muted">Cloudflare</span>';
  return `
    <section class="card speed-card ${running?'is-running':''} ${s.fallback&&s.phase==='done'?'is-fallback':''}" aria-labelledby="speed-title">
      <div class="card-head">
        <div class="head-with-icon"><span class="icon-chip icon-chip--cyan">${icon('gauge',{size:21})}</span><div><h2 id="speed-title">Speed Test</h2><p class="card-sub">Ping · Download · Upload</p></div></div>
        ${badge}
      </div>
      <div class="speed-metrics">
        <div class="speed-metric"><span class="metric-icon metric-icon--ping">${icon('activity',{size:15})}</span><span class="metric-label">Ping</span><span class="metric-value" id="metric-ping">${s.ping_ms!==null?Math.round(s.ping_ms):'—'}</span><span class="metric-unit">ms</span></div>
        <div class="speed-metric"><span class="metric-icon metric-icon--down">${icon('download',{size:15})}</span><span class="metric-label">Download</span><span class="metric-value" id="metric-download">${formatSpeed(s.download_mbps,1)}</span><span class="metric-unit">Mbps</span></div>
        <div class="speed-metric"><span class="metric-icon metric-icon--up">${icon('upload',{size:15})}</span><span class="metric-label">Upload</span><span class="metric-value" id="metric-upload">${formatSpeed(s.upload_mbps,1)}</span><span class="metric-unit">Mbps</span></div>
      </div>
      <div class="speed-progress" data-phase="${esc(phase)}" aria-hidden="true"><span class="speed-bar"></span></div>
      <div class="speed-status-row"><span class="speed-status" aria-live="polite">${esc(statusLine)}</span>${s.fallback&&s.phase==='done'?`<span class="speed-reason">${esc(s.reason??'Sample values')}</span>`:''}</div>
      ${running
        ? `<button type="button" class="btn btn-primary btn-block btn-lg is-loading" data-action="speed-test" disabled>${spinner()}<span>Testing connection…</span></button>`
        : `<button type="button" class="btn btn-primary btn-block btn-lg" data-action="speed-test">${icon('play',{size:18})}<span>Start Speed Test</span></button>`}
    </section>`;
}

function routerStatusCardTemplate() {
  const connected = routerConnected();
  const ip = state.status?.router?.ip || state.prefs.ip || '192.168.100.1';
  const model = state.status?.router?.model || 'No router connected';
  return `
    <section class="card router-status-card ${connected?'is-connected':'is-offline'}" aria-label="Router status">
      <div class="router-status-main">
        <span class="router-status-dot ${connected?'ok':'off'}" aria-hidden="true"></span>
        <div class="router-status-copy">
          <strong>Router: ${connected ? 'Connected' : 'Not Connected'}</strong>
          <span>${esc(connected ? `${model} · ${ip}` : `Saved IP ${ip} · sign in when you want router controls`)}</span>
        </div>
      </div>
      <div class="router-status-actions">
        ${connected
          ? `<button type="button" class="btn btn-soft btn-mini" data-action="open-panel" data-panel="router-settings">${icon('sliders',{size:15})}<span>Router Settings</span></button>`
          : `<button type="button" class="btn btn-primary btn-mini" data-action="open-connect">${icon('wifi',{size:15})}<span>Connect Router</span></button>
             <button type="button" class="btn btn-ghost btn-mini" data-action="use-offline">${icon('chevron-right',{size:15})}<span>Skip / Use Offline</span></button>`}
      </div>
    </section>`;
}

function dashboardTemplate() {
  return `
    ${topbarTemplate()}
    <main class="view" id="main-view" tabindex="-1">
      ${dashboardPillsTemplate()}
      ${speedCardTemplate()}
      ${routerStatusCardTemplate()}
      <p class="dashboard-note">${icon('lock',{size:13})}<span>Dashboard works offline. Router controls are available after you connect.</span></p>
    </main>
    ${drawerTemplate()}
    ${panelTemplate()}
    <div id="toast-region" class="toast-region" aria-live="polite" aria-atomic="false">${toastsTemplate()}</div>
    ${confirmTemplate()}
  `;
}

function appTemplate() {
  return `<div class="app-shell ${state.drawerOpen?'drawer-open':''}">${dashboardTemplate()}</div>`;
}

// ------------------------------------------------------------------- drawer
function drawerTemplate() {
  const connected = routerConnected();
  return `
    <div class="drawer-backdrop ${state.drawerOpen?'is-open':''}" data-action="close-drawer" aria-hidden="${!state.drawerOpen}"></div>
    <aside class="drawer ${state.drawerOpen?'is-open':''}" aria-label="Settings menu" aria-hidden="${!state.drawerOpen}">
      <div class="drawer-head">
        <div class="drawer-head-copy">
          <span class="drawer-kicker">${icon('shield-check',{size:13})}WiFiGuard</span>
          <h2>Settings</h2>
          <p>${connected ? `Connected to ${esc(state.status?.router?.ip || '')}` : 'Router not connected — app is usable offline'}</p>
        </div>
        <button type="button" class="icon-btn" data-action="close-drawer" aria-label="Close menu">${icon('x',{size:20})}</button>
      </div>

      <div class="drawer-body">
        <div class="drawer-section">
          <p class="drawer-section-label">Router</p>
          <button type="button" class="drawer-item" data-action="open-panel" data-panel="connect">
            <span class="drawer-item-icon">${icon('wifi',{size:18})}</span>
            <span class="drawer-item-copy"><strong>Router Connection</strong><span>IP, admin login, gateway scan</span></span>
            <span class="drawer-item-meta">${connected?'<span class="mini-pill mini-pill--ok">Connected</span>':'<span class="mini-pill">Not connected</span>'}</span>
          </button>
          <button type="button" class="drawer-item drawer-item--primary" data-action="open-panel" data-panel="router-settings">
            <span class="drawer-item-icon">${icon('server',{size:18})}</span>
            <span class="drawer-item-copy"><strong>Router Settings</strong><span>All router settings in one place</span></span>
            ${icon('chevron-right',{size:18})}
          </button>
        </div>

        <div class="drawer-section">
          <p class="drawer-section-label">Control</p>
          <button type="button" class="drawer-item" data-action="open-panel" data-panel="hotspot">
            <span class="drawer-item-icon">${icon('alert',{size:18})}</span>
            <span class="drawer-item-copy"><strong>Hotspot Sharing Control</strong><span>Block/ask/log sharing, TTL rules</span></span>
            ${icon('chevron-right',{size:18})}
          </button>
          <button type="button" class="drawer-item" data-action="open-panel" data-panel="devices">
            <span class="drawer-item-icon">${icon('devices',{size:18})}</span>
            <span class="drawer-item-copy"><strong>Devices</strong><span>Approved · Pending · Blocked</span></span>
            ${(state.counts.pending+state.counts.hotspot)>0 ? `<span class="nav-badge">${state.counts.pending+state.counts.hotspot}</span>` : icon('chevron-right',{size:18})}
          </button>
          <button type="button" class="drawer-item" data-action="open-panel" data-panel="wifi">
            <span class="drawer-item-icon">${icon('key',{size:18})}</span>
            <span class="drawer-item-copy"><strong>WiFi Names &amp; Password</strong><span>2.4G / 5G / Guest SSID</span></span>
            ${icon('chevron-right',{size:18})}
          </button>
        </div>

        <div class="drawer-section">
          <p class="drawer-section-label">Tools</p>
          <button type="button" class="drawer-item" data-action="open-panel" data-panel="scan">
            <span class="drawer-item-icon">${icon('radar',{size:18})}</span>
            <span class="drawer-item-copy"><strong>WiFi Scan &amp; Password Helper</strong><span>Nearby SSIDs, saved password (connected)</span></span>
            ${icon('chevron-right',{size:18})}
          </button>
          <button type="button" class="drawer-item" data-action="open-panel" data-panel="appearance">
            <span class="drawer-item-icon">${icon('sun',{size:18})}</span>
            <span class="drawer-item-copy"><strong>Appearance</strong><span>Theme &amp; pill visibility</span></span>
            ${icon('chevron-right',{size:18})}
          </button>
          <button type="button" class="drawer-item" data-action="open-panel" data-panel="logs">
            <span class="drawer-item-icon">${icon('clock',{size:18})}</span>
            <span class="drawer-item-copy"><strong>Logs &amp; History</strong><span>Hotspot events and speed history</span></span>
            ${icon('chevron-right',{size:18})}
          </button>
          <button type="button" class="drawer-item" data-action="open-panel" data-panel="about">
            <span class="drawer-item-icon">${icon('info',{size:18})}</span>
            <span class="drawer-item-copy"><strong>About</strong><span>Version, router, capabilities</span></span>
            ${icon('chevron-right',{size:18})}
          </button>
        </div>

        <div class="drawer-foot">
          ${connected
            ? `<button type="button" class="btn btn-danger-ghost btn-block" data-action="logout" ${state.logoutBusy?'disabled':''}>${state.logoutBusy?spinner():icon('logout',{size:17})}<span>${state.logoutBusy?'Signing out…':'Sign out'}</span></button>`
            : `<button type="button" class="btn btn-primary btn-block" data-action="open-panel" data-panel="connect">${icon('wifi',{size:17})}<span>Connect Router</span></button>`}
          <p class="drawer-safe-note">${icon('lock',{size:12})}<span>Passwords are never written to disk by the Local Agent.</span></p>
        </div>
      </div>
    </aside>`;
}

// ------------------------------------------------------------------- panels
function panelTemplate() {
  if (!state.panel) return '';
  const titles = {
    'connect': 'Router Connection',
    'router-settings': 'Router Settings',
    'hotspot': 'Hotspot Sharing Control',
    'devices': 'Devices',
    'wifi': 'WiFi Names & Password',
    'scan': 'WiFi Scan & Password Helper',
    'appearance': 'Appearance',
    'logs': 'Logs & History',
    'about': 'About',
  };
  const title = titles[state.panel] || 'Settings';
  let body = '';
  switch (state.panel) {
    case 'connect': body = connectPanelBody(); break;
    case 'router-settings': body = routerSettingsPanelBody(); break;
    case 'hotspot': body = hotspotPanelBody(); break;
    case 'devices': body = devicesPanelBody(); break;
    case 'wifi': body = wifiPanelBody(); break;
    case 'scan': body = scanPanelBody(); break;
    case 'appearance': body = appearancePanelBody(); break;
    case 'logs': body = logsPanelBody(); break;
    case 'about': body = aboutPanelBody(); break;
    default: body = '';
  }
  return `
    <div class="panel-screen" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="panel-screen-head">
        <button type="button" class="icon-btn" data-action="close-panel" aria-label="Back">${icon('chevron-right',{size:20})}</button>
        <div class="panel-screen-title"><h2>${esc(title)}</h2><p>${panelSubtitle(state.panel)}</p></div>
        ${state.panel==='router-settings' && !routerConnected() ? `<button type="button" class="btn btn-primary btn-mini" data-action="open-panel" data-panel="connect">Connect</button>` : ''}
      </div>
      <div class="panel-screen-body">${body}</div>
    </div>`;
}
function panelSubtitle(panel) {
  const map = {
    'connect':'Manual IP, admin login, gateway scan — optional.',
    'router-settings':'All router controls in one place.',
    'hotspot':'Detect and control internet sharing.',
    'devices':'Approve, block, or review connected devices.',
    'wifi':'Change SSIDs and WiFi password on the router.',
    'scan':'Scan nearby WiFi. Saved password only for your connected network.',
    'appearance':'Theme and dashboard pill visibility.',
    'logs':'Sharing events and local speed test history.',
    'about':'Version, router and capability status.',
  };
  return map[panel] || '';
}

function connectPanelBody() {
  const p = state.prefs;
  const connected = routerConnected();
  return `
    <section class="card panel">
      <div class="panel-head"><h3><span class="icon-chip icon-chip--emerald">${icon('wifi',{size:17})}</span>Router connection</h3>${routerStatusPill()}</div>
      ${connected ? `<div class="alert alert--success alert--compact">${icon('check-circle',{size:17})}<div><strong>Connected</strong><p>${esc(state.status?.router?.model || 'Router')} at <code>${esc(state.status?.router?.ip || '')}</code></p></div></div>
      <div class="sheet-actions"><button type="button" class="btn btn-primary" data-action="open-panel" data-panel="router-settings">${icon('server',{size:17})}<span>Open Router Settings</span></button><button type="button" class="btn btn-danger-ghost" data-action="logout">${icon('logout',{size:17})}<span>Sign out</span></button></div>` : ''}
      <form id="connect-form" class="stack" novalidate autocomplete="off">
        <div id="login-banner" class="login-banner-slot">${state.loginError?`<div class="alert alert--error" role="alert">${icon('alert',{size:18})}<div><strong>Couldn't connect</strong><p>${esc(state.loginError)}</p></div></div>`:state.loginNotice?`<div class="alert alert--info" role="status">${icon('info',{size:18})}<div><p>${esc(state.loginNotice)}</p></div></div>`:''}</div>
        <div class="discover-box">
          <div class="discover-head"><span class="discover-title">${icon('radar',{size:15})}<span>Find your router</span></span></div>
          <div class="discover-actions">
            <button type="button" class="discover-btn discover-btn--primary" data-action="connect-via-ip" ${state.gatewayBusy?'disabled':''}>${state.gatewayBusy?spinner():icon('zap',{size:16})}<span>${state.gatewayBusy?'Detecting…':'Auto-detect gateway IP'}</span></button>
            <button type="button" class="discover-btn ${state.networkScan.active?'is-active':''}" data-action="scan-network">${icon('server',{size:16})}<span>Scan local subnet</span></button>
          </div>
          ${state.loginToolNotice?`<div class="alert alert--info alert--compact login-tool-alert">${icon('info',{size:16})}<div><p>${esc(state.loginToolNotice)}</p></div></div>`:''}
          ${state.loginToolError?`<div class="alert alert--error alert--compact login-tool-alert">${icon('alert',{size:16})}<div><p>${esc(state.loginToolError)}</p></div></div>`:''}
          ${networkScanPanelTemplate()}
        </div>
        ${hasNativeBridge() ? `<div class="field"><label class="field-label" for="agent-url">Local Agent URL (Android app)</label><div class="input-wrap"><span class="input-lead">${icon('server',{size:18})}</span><input id="agent-url" name="agent_url" type="url" value="${esc(window.WIFIGUARD_AGENT_URL || nativeAgentUrl() || 'http://127.0.0.1:8787')}" placeholder="http://127.0.0.1:8787" autocapitalize="none" autocomplete="off" spellcheck="false"></div><p class="field-hint">Where the WiFiGuard Local Agent is running (default local).</p></div>` : ''}
        <div class="field"><label class="field-label" for="login-ip">Router IP address</label><div class="input-wrap"><span class="input-lead">${icon('globe',{size:18})}</span><input id="login-ip" name="ip" type="text" inputmode="decimal" value="${esc(p.ip)}" placeholder="192.168.100.1" autocapitalize="none" autocomplete="off" spellcheck="false"></div><p class="field-hint">Default: 192.168.100.1 (editable)</p></div>
        <div class="field"><label class="field-label" for="login-adapter">Router type</label><div class="input-wrap input-wrap--select"><span class="input-lead">${icon('server',{size:18})}</span><select id="login-adapter" name="adapter">${ADAPTER_OPTIONS.map(o=>`<option value="${o.value}" ${p.adapter===o.value?'selected':''}>${esc(o.label)}</option>`).join('')}</select></div></div>
        <div class="field"><label class="field-label" for="login-username">Admin username</label><div class="input-wrap"><span class="input-lead">${icon('help-circle',{size:18})}</span><input id="login-username" name="username" type="text" value="${esc(p.username)}" placeholder="useradmin" autocapitalize="none" autocomplete="username" spellcheck="false"></div></div>
        <div class="field"><label class="field-label" for="login-password"><span id="login-password-label">Admin password</span></label><div class="input-wrap"><span class="input-lead">${icon('lock',{size:18})}</span><input id="login-password" name="password" type="password" value="" placeholder="Enter router admin password" autocomplete="current-password" spellcheck="false"><button type="button" class="icon-btn in-field" data-action="toggle-password" aria-label="Show password">${icon('eye',{size:18})}</button></div><p class="field-hint" id="login-password-hint">Saved securely on Android; web uses session only.</p></div>
        <div class="switch-row superadmin-row" id="superadmin-row"><div class="switch-copy"><label class="switch-title" for="login-superadmin">Sign in as super-admin</label><p>Uses <code>telecomadmin</code> for Huawei WiFi settings when needed.</p></div><label class="switch"><input type="checkbox" id="login-superadmin" name="super_admin"><span class="switch-track" aria-hidden="true"></span></label></div>
        <div class="sheet-actions">
          <button type="submit" class="btn btn-primary" id="login-submit">${state.connectBusy?`${spinner()}<span>Connecting…</span>`:`${icon('shield-check',{size:18})}<span id="login-submit-label">Connect Router</span>`}</button>
          <button type="button" class="btn btn-ghost" data-action="use-offline">Skip / Use Offline</button>
        </div>
        <p class="login-privacy">${icon('lock',{size:12})} App stays usable even if connection fails. Wrong credentials never block the dashboard.</p>
      </form>
    </section>`;
}

function routerSettingsPanelBody() {
  const connected = routerConnected();
  const cap = state.status?.capabilities || {};
  return `
    ${!connected ? `<div class="alert alert--warn">${icon('alert',{size:18})}<div><strong>Router not connected</strong><p>You can still review settings. Connect to apply router changes.</p><div class="inline-actions"><button type="button" class="btn btn-primary btn-mini" data-action="open-panel" data-panel="connect">Connect Router</button><button type="button" class="btn btn-ghost btn-mini" data-action="use-offline">Use Offline</button></div></div></div>` : `
    <div class="alert alert--success alert--compact">${icon('check-circle',{size:17})}<div><strong>Connected</strong><p>${esc(state.status?.router?.model || '')} · <code>${esc(state.status?.router?.ip || '')}</code></p></div></div>`}

    <div class="quick-grid quick-grid--2">
      <button type="button" class="quick-action" data-action="open-router-admin-web"><span class="quick-icon quick-icon--wifi">${icon('globe',{size:21})}</span><span>Open Router Admin Page</span></button>
      <button type="button" class="quick-action" data-action="open-panel" data-panel="connect"><span class="quick-icon quick-icon--shield">${icon('key',{size:21})}</span><span>Connection / Login</span></button>
    </div>

    ${connected ? pillsSectionCompactTemplate() : ''}
    ${wifiPanelBody(true)}
    ${devicesPanelBody(true)}
    ${hotspotPanelBody(true)}
    <section class="card panel" aria-labelledby="wan-title">
      <div class="panel-head"><h3 id="wan-title"><span class="icon-chip icon-chip--cyan">${icon('globe',{size:17})}</span>WAN / Network / Usage</h3><button type="button" class="btn btn-soft btn-mini" data-action="refresh-pills" ${state.pillsRefreshing?'disabled':''}>${state.pillsRefreshing?spinner():icon('refresh',{size:14})}<span>Refresh</span></button></div>
      ${wanUsageBody()}
    </section>
    <section class="card panel" aria-labelledby="plan-title">
      <div class="panel-head"><h3 id="plan-title"><span class="icon-chip icon-chip--amber">${icon('bundle',{size:17})}</span>Bundle / Plan (manual fallback)</h3></div>
      ${planFormBody()}
    </section>
    ${logsPanelBody(true)}
    ${aboutPanelBody(true)}
  `;
}

function pillsSectionCompactTemplate() {
  const data = pillsData();
  if (!data) return '';
  return `<section class="card panel"><div class="panel-head"><h3><span class="icon-chip icon-chip--emerald">${icon('activity',{size:17})}</span>Live status</h3><span class="pill pill--muted">${esc(formatClockSeconds(data.updated_at)||'')}</span></div><div class="pills-scroll">${(data.pills||[]).map(p=>`<div class="info-pill info-pill--static ${p.available===false?'is-unavailable':''}"><span class="info-pill-top"><span class="info-pill-icon">${icon(p.icon||'info',{size:14})}</span><span class="info-pill-label">${esc(p.label)}</span></span><span class="info-pill-value">${esc(String(p.value))}</span><span class="info-pill-detail">${esc(String(p.detail||''))}</span></div>`).join('')}</div></section>`;
}

function wanUsageBody() {
  const p = state.pills;
  if (!p) return `<p class="panel-note">${icon('info',{size:14})}<span>Connect and refresh to load WAN status and usage.</span></p>`;
  const n = p.network || {};
  const u = p.usage || {};
  return `<dl class="info-list">
    ${infoRow('WAN', n.wan?.connected ? 'Connected' : 'Disconnected')}
    ${infoRow('WAN IP', `<code>${esc(n.wan?.ip || 'Unavailable')}</code>`)}
    ${infoRow('Protocol', esc(n.wan?.protocol || 'Unknown'))}
    ${infoRow('Active network', esc(n.active_network || '—'))}
    ${infoRow('Today', esc(u.formatted?.today || '0 MB'))}
    ${infoRow('This month', esc(u.formatted?.month || '0 MB'))}
    ${infoRow('Session', esc(u.formatted?.session || '0 MB'))}
    ${infoRow('Usage source', esc(u.estimated ? 'Estimated (host counters)' : (u.source || 'router')))}
  </dl>`;
}

function planFormBody() {
  const plan = state.pills?.bundle || {};
  return `
    <p class="panel-note">${icon('info',{size:14})}<span>Used when the router does not report a bundle name/quota. Router-reported plans take precedence.</span></p>
    <form id="plan-form" class="stack">
      <div class="field"><label class="field-label" for="plan-name">Bundle / plan name</label><div class="input-wrap"><span class="input-lead">${icon('bundle',{size:18})}</span><input id="plan-name" name="plan_name" type="text" value="${esc(plan.source==='manual' ? (plan.name||'') : '')}" placeholder="e.g. Fiber Home 100M"></div></div>
      <div class="field"><label class="field-label" for="plan-quota">Monthly quota (GB, optional)</label><div class="input-wrap"><span class="input-lead">${icon('data',{size:18})}</span><input id="plan-quota" name="plan_quota_gb" type="number" min="0" step="0.1" value="${plan.source==='manual' && plan.quota_gb ? esc(plan.quota_gb) : ''}" placeholder="e.g. 500"></div></div>
      <button type="submit" class="btn btn-primary" ${state.planBusy||!routerConnected()?'disabled':''}>${state.planBusy?`${spinner()}<span>Saving…</span>`:`${icon('check',{size:17})}<span>Save Bundle / Plan</span>`}</button>
    </form>`;
}

function devicesPanelBody(embedded=false) {
  const c = state.counts;
  const list = filteredDevices();
  const tabs = [
    {id:'approved', label:'Approved', count: filterCount('approved')},
    {id:'pending', label:'Pending', count: filterCount('pending')},
    {id:'blocked', label:'Blocked', count: filterCount('blocked')},
    {id:'all', label:'All', count: filterCount('all')},
  ];
  const body = !routerConnected()
    ? `<div class="empty-state"><div class="empty-icon">${icon('devices',{size:28})}</div><h3>Router not connected</h3><p>Connect to your router to load the live device list. Speed test still works offline.</p><button type="button" class="btn btn-primary btn-mini" data-action="open-panel" data-panel="connect">Connect Router</button></div>`
    : (list.length ? `<div class="device-list">${list.map(deviceCardTemplate).join('')}</div>` : `<div class="empty-state"><div class="empty-icon">${icon('devices',{size:28})}</div><h3>No devices in this view</h3><p>${state.deviceFilter==='pending'?'New unknown devices will appear here for approval.':state.deviceFilter==='blocked'?'Blocked and hotspot-flagged devices appear here.':'No devices found.'}</p></div>`);
  return `
    <section class="card panel" aria-labelledby="devices-title">
      <div class="panel-head"><h3 id="devices-title"><span class="icon-chip icon-chip--emerald">${icon('devices',{size:17})}</span>Devices</h3><button type="button" class="icon-btn icon-btn--surface ${state.refreshing?'is-spinning':''}" data-action="refresh-devices" aria-label="Refresh devices" ${state.refreshing||!routerConnected()?'disabled':''}>${icon('refresh',{size:18})}</button></div>
      <div class="filters" aria-label="Device filters">
        ${tabs.map(t=>`<button type="button" class="filter-chip ${state.deviceFilter===t.id?'is-active':''} ${(t.id==='blocked'||t.id==='pending')&&t.count>0?'filter-chip--alert':''}" data-action="filter-devices" data-filter="${t.id}"><span>${t.label}</span><span class="chip-count">${t.count}</span></button>`).join('')}
      </div>
      ${body}
      <p class="list-foot">${esc(String(c.online||0))} online · ${esc(String(c.total||0))} known · ${state.lastSyncAt?`updated ${esc(formatClock(state.lastSyncAt))}`:'not synced'}</p>
    </section>`;
}

function deviceCardTemplate(d) {
  const meta = statusMeta(d.status);
  const online = d.online ? 'Online now' : 'Offline';
  const ttlSuspicious = isTtlSuspicious(d.ttl);
  const pending = d.status === 'pending';
  const alertActive = d.hotspot_detected && !d.hotspot_override;
  const blocked = d.status === 'blocked' || d.status === 'blocked for hotspot';
  const canAllow = d.status !== 'allowed';
  const canBlock = d.status !== 'blocked' && d.status !== 'blocked for hotspot';
  const busyAllow = state.busy?.mac===d.mac && state.busy?.action==='allow';
  const busyBlock = state.busy?.mac===d.mac && state.busy?.action==='block';
  const reasons = (d.reasons||[]).map(r=>`<span class="reason-chip">${esc(r)}</span>`).join('');
  return `
    <article class="device-card ${alertActive?'device-card--alert':''} ${!d.online?'device-card--offline':''}" id="${esc(deviceDomId(d.mac))}">
      <div class="device-head">
        <div class="device-avatar device-avatar--${meta.tone}">${icon(deviceIcon(d.name),{size:22})}<span class="online-dot ${d.online?'is-online':''}"></span></div>
        <div class="device-title"><h3>${esc(d.name||'Unknown device')}</h3><p><span>${esc(d.ip||'No IP')}</span><span class="sep">·</span><span>${esc(d.connection||'LAN')}</span><span class="sep">·</span><span>${esc(online)}</span></p></div>
        <span class="badge badge--${meta.tone}">${icon(meta.icon,{size:13})}<span>${esc(meta.label)}</span></span>
      </div>
      <div class="device-meta-grid">
        <span class="meta-item"><span class="meta-k">MAC</span><code class="meta-v">${esc(d.mac)}</code></span>
        <span class="meta-item"><span class="meta-k">TTL</span><span class="meta-v ${ttlSuspicious?'is-bad':''}">${d.ttl ?? '—'}</span></span>
        <span class="meta-item"><span class="meta-k">Connected</span><span class="meta-v">${esc(formatDuration(d.connected_minutes))}</span></span>
        <span class="meta-item"><span class="meta-k">Status</span><span class="meta-v">${esc(meta.label)}</span></span>
      </div>
      ${reasons ? `<div class="reason-row">${reasons}</div>` : ''}
      ${d.blocked_reason ? `<p class="device-note ${alertActive||blocked?'device-note--danger':''}">${icon(alertActive||blocked?'alert':'info',{size:14})}<span>${esc(d.blocked_reason)}</span></p>` : ''}
      ${alertActive ? `<p class="device-note device-note--danger">${icon('alert',{size:14})}<span><strong>Owner override:</strong> Allow only if you trust this device. Blocking stops internet sharing through this MAC.</span></p>` : ''}
      <div class="device-actions">
        <button type="button" class="btn ${pending||alertActive?'btn-primary':'btn-allow'} btn-mini" data-action="allow-device" data-mac="${esc(d.mac)}" ${!canAllow||state.busy?'disabled':''}>${busyAllow?spinner():icon('check',{size:15})}<span>${alertActive?'Allow Sharing':'Allow'}</span></button>
        <button type="button" class="btn btn-ghost btn-mini" data-action="block-device" data-mac="${esc(d.mac)}" ${!canBlock||state.busy?'disabled':''}>${busyBlock?spinner():icon('ban',{size:15})}<span>${blocked?'Blocked':'Block'}</span></button>
      </div>
    </article>`;
}

function wifiPanelBody(embedded=false) {
  const w = state.wifi;
  const strength = passwordStrength(w.password);
  const connected = routerConnected();
  return `
    <section class="card panel" aria-labelledby="wifi-title">
      <div class="panel-head"><h3 id="wifi-title"><span class="icon-chip icon-chip--cyan">${icon('wifi',{size:17})}</span>WiFi Names &amp; Password</h3><span class="pill ${connected?'pill--ok':'pill--muted'}">${connected?'Router connected':'Connect to apply'}</span></div>
      ${!connected ? `<p class="panel-note">${icon('info',{size:14})}<span>Connect to the router to read and update SSIDs/password.</span></p>` : `
      <form id="wifi-form" class="stack" novalidate>
        <div class="field"><label class="field-label" for="wifi-ssid24"><span class="band-dot band-dot--24"></span>2.4G SSID</label><div class="input-wrap"><span class="input-lead">${icon('wifi',{size:18})}</span><input id="wifi-ssid24" type="text" value="${esc(w.ssid24)}" placeholder="ChinaNet-vVMD" maxlength="32" autocomplete="off"></div></div>
        <div class="field"><label class="field-label" for="wifi-ssid5"><span class="band-dot band-dot--5"></span>5G SSID</label><div class="input-wrap"><span class="input-lead">${icon('wifi',{size:18})}</span><input id="wifi-ssid5" type="text" value="${esc(w.ssid5)}" placeholder="ChinaNet-vVMD-5G" maxlength="32" autocomplete="off"></div></div>
        <div class="field"><label class="field-label" for="wifi-guest-ssid"><span class="band-dot band-dot--guest"></span>Guest SSID <span class="label-optional">(optional)</span></label><div class="input-wrap"><span class="input-lead">${icon('users',{size:18})}</span><input id="wifi-guest-ssid" type="text" value="${esc(w.guestSsid)}" placeholder="Guest network name" maxlength="32" autocomplete="off"></div></div>
        <div class="field"><label class="field-label" for="wifi-password">New shared WiFi password</label><div class="input-wrap"><span class="input-lead">${icon('lock',{size:18})}</span><input id="wifi-password" type="${w.showPassword?'text':'password'}" value="${esc(w.password)}" placeholder="Minimum 8 characters" autocomplete="new-password" spellcheck="false"><button type="button" class="icon-btn in-field" data-action="toggle-wifi-password" aria-label="${w.showPassword?'Hide password':'Show password'}">${icon(w.showPassword?'eye-off':'eye',{size:18})}</button></div><div class="password-meta"><div class="strength" id="pw-strength" data-score="${strength.score}"><span></span><span></span><span></span><span></span></div><span class="strength-label" id="pw-strength-label">${esc(strength.label)}</span></div><div class="password-tools"><button type="button" class="btn btn-soft btn-mini" data-action="generate-password">${icon('wand',{size:15})}<span>Generate strong</span></button><button type="button" class="btn btn-soft btn-mini" data-action="copy-password">${icon('copy',{size:15})}<span>Copy</span></button></div></div>
        <div class="switch-row switch-row--boxed"><div class="switch-copy"><label class="switch-title" for="logout-all">Log out all devices after saving</label><p>Disconnects current WiFi clients so old passwords stop working.</p></div><label class="switch"><input type="checkbox" id="logout-all" ${w.logoutAll?'checked':''}><span class="switch-track" aria-hidden="true"></span></label></div>
        ${wifiFeedbackTemplate()}
        <button type="submit" class="btn btn-primary btn-block btn-lg" ${w.submitting?'disabled':''}>${w.submitting?`${spinner()}<span>Saving to router…</span>`:`${icon('check',{size:18})}<span>Save All WiFi Settings</span>`}</button>
      </form>`}
    </section>`;
}

function wifiFeedbackTemplate() {
  const w = state.wifi;
  if (w.error) return `<div class="alert alert--error" role="alert"><span class="alert-icon">${icon('alert',{size:18})}</span><div><strong>WiFi settings were not changed</strong><p>${esc(w.error)}</p></div></div>`;
  if (w.result) {
    const labels = {'2.4G':'2.4G','5G':'5G',guest:'Guest'};
    const changed = (w.result.changed ?? []).map(c=>labels[c.target]??c.target).join(', ') || 'None';
    const warnings = (w.result.warnings ?? []).map(msg=>`<li>${esc(msg)}</li>`).join('');
    return `<div class="alert alert--success" role="status"><span class="alert-icon">${icon('check-circle',{size:20})}</span><div><strong>WiFi settings saved to the router</strong><p>Updated: <b>${esc(changed)}</b>${w.result.sessions_terminated==='all'?' · all devices signed out':''}</p>${warnings?`<ul class="alert-list">${warnings}</ul>`:''}</div></div>`;
  }
  return '';
}

function hotspotPanelBody(embedded=false) {
  const s = state.hotspot.settings || state.status?.hotspot_settings || { enabled:true, block_mode:'auto_block', block_duration:'permanent', ttl_threshold:63, rules:{ttl:true,nat:true,fingerprint:true,hostname:true}, notifications:{push:true,sound:false,vibration:false}, whitelist:[] };
  const caps = state.status?.capabilities || {};
  return `
    <section class="card panel" aria-labelledby="hotspot-title">
      <div class="panel-head"><h3 id="hotspot-title"><span class="icon-chip icon-chip--amber">${icon('alert',{size:17})}</span>Hotspot Sharing Control</h3><span class="pill ${s.enabled?'pill--ok':'pill--muted'}">${s.enabled?'Enabled':'Disabled'}</span></div>
      <p class="panel-note">${icon('info',{size:14})}<span>Detects tethering/hotspot sharing (TTL/NAT/fingerprint heuristics). Enforcement is <b>${esc(caps.hotspot_block || 'limited')}</b> on this setup.</span></p>
      <form id="hotspot-form" class="stack">
        <div class="switch-row switch-row--boxed"><div class="switch-copy"><label class="switch-title" for="hs-enabled">Hotspot Sharing Block</label><p>Master toggle. When off, sharing is only logged.</p></div><label class="switch"><input type="checkbox" id="hs-enabled" name="enabled" ${s.enabled?'checked':''}><span class="switch-track"></span></label></div>
        <div class="field"><label class="field-label" for="hs-mode">Block mode</label><div class="input-wrap input-wrap--select"><span class="input-lead">${icon('sliders',{size:18})}</span><select id="hs-mode" name="block_mode"><option value="auto_block" ${s.block_mode==='auto_block'?'selected':''}>Auto Block</option><option value="ask_first" ${s.block_mode==='ask_first'?'selected':''}>Ask First</option><option value="log_only" ${s.block_mode==='log_only'?'selected':''}>Log Only</option></select></div></div>
        <div class="field"><label class="field-label" for="hs-duration">Block duration</label><div class="input-wrap input-wrap--select"><span class="input-lead">${icon('clock',{size:18})}</span><select id="hs-duration" name="block_duration"><option value="permanent" ${s.block_duration==='permanent'?'selected':''}>Permanent until Allow</option><option value="1h" ${s.block_duration==='1h'?'selected':''}>1 hour</option><option value="6h" ${s.block_duration==='6h'?'selected':''}>6 hours</option><option value="24h" ${s.block_duration==='24h'?'selected':''}>24 hours</option></select></div></div>
        <div class="field"><label class="field-label" for="hs-ttl">TTL threshold</label><div class="input-wrap"><span class="input-lead">${icon('activity',{size:18})}</span><input id="hs-ttl" name="ttl_threshold" type="number" min="1" max="255" value="${esc(String(s.ttl_threshold ?? 63))}"></div><p class="field-hint">Default 63. TTL ≤ threshold is treated as sharing (one NAT hop below normal 64).</p></div>
        <div class="panel-subhead">Detection rules</div>
        ${toggleRow('hs-rule-ttl','TTL inspection','Flag packets/devices with suspicious TTL.', s.rules?.ttl!==false)}
        ${toggleRow('hs-rule-nat','NAT / multiple source IP per MAC','Detect multiple source IPs behind one MAC (gateway mode).', s.rules?.nat!==false)}
        ${toggleRow('hs-rule-fp','Device fingerprint','Multiple User-Agent/OS fingerprints behind one MAC.', s.rules?.fingerprint!==false)}
        ${toggleRow('hs-rule-host','DHCP hostname pattern','AndroidAP, iPhone hotspot, etc. (heuristic).', s.rules?.hostname!==false)}
        <div class="panel-subhead">Notifications</div>
        ${toggleRow('hs-notif-push','Push / browser alerts','Notify on new devices and hotspot detection.', s.notifications?.push!==false)}
        ${toggleRow('hs-notif-sound','Sound','Play a sound for alerts (device-dependent).', Boolean(s.notifications?.sound))}
        ${toggleRow('hs-notif-vibe','Vibration','Vibrate on alerts (device-dependent).', Boolean(s.notifications?.vibration))}
        <div class="field"><label class="field-label" for="hs-whitelist">Whitelist (MACs allowed to share, one per line)</label><div class="input-wrap input-wrap--textarea"><textarea id="hs-whitelist" name="whitelist" rows="3" placeholder="aa:bb:cc:dd:ee:ff">${esc((s.whitelist||[]).join('\n'))}</textarea></div></div>
        <button type="submit" class="btn btn-primary" ${state.hotspot.saving||!routerConnected()?'disabled':''}>${state.hotspot.saving?`${spinner()}<span>Saving…</span>`:`${icon('check',{size:17})}<span>Save Hotspot Settings</span>`}</button>
      </form>
      ${!routerConnected() ? `<p class="panel-note">${icon('info',{size:14})}<span>Connect to the router to save and enforce hotspot settings.</span></p>` : ''}
    </section>`;
}
function toggleRow(id, title, desc, checked) {
  return `<div class="switch-row switch-row--plain"><div class="switch-copy"><label class="switch-title" for="${id}">${esc(title)}</label><p>${esc(desc)}</p></div><label class="switch"><input type="checkbox" id="${id}" ${checked?'checked':''}><span class="switch-track"></span></label></div>`;
}

function scanPanelBody() {
  return `
    ${wifiScanPanelTemplate({context:'panel'})}
    <section class="card panel">
      <div class="panel-head"><h3><span class="icon-chip icon-chip--emerald">${icon('radar',{size:17})}</span>Router subnet scan</h3></div>
      <p class="panel-note">${icon('info',{size:14})}<span>Scans local subnet for router admin pages (HTTP). No passwords are tried.</span></p>
      <button type="button" class="btn btn-soft" data-action="scan-network">${icon('radar',{size:16})}<span>Scan for routers</span></button>
      ${networkScanPanelTemplate()}
    </section>`;
}

function appearancePanelBody() {
  return `
    <section class="card panel">
      <div class="panel-head"><h3><span class="icon-chip icon-chip--cyan">${icon('sun',{size:17})}</span>Theme</h3></div>
      <div class="theme-grid">
        ${THEME_OPTIONS.map(o=>`<button type="button" class="theme-option ${state.theme===o.value?'is-active':''}" data-action="set-theme" data-theme="${o.value}"><span class="theme-option-icon">${icon(o.icon,{size:20})}</span><strong>${esc(o.label)}</strong><span>${esc(o.hint)}</span></button>`).join('')}
      </div>
    </section>
    <section class="card panel">
      <div class="panel-head"><h3><span class="icon-chip icon-chip--emerald">${icon('sliders',{size:17})}</span>Dashboard pills</h3></div>
      ${pillsSettingsTemplate()}
      <div class="switch-row switch-row--plain" style="margin-top:10px"><div class="switch-copy"><label class="switch-title">Show pill row</label><p>Hide the whole info-pills row from the dashboard.</p></div><button type="button" class="btn btn-soft btn-mini" data-action="${state.pillsRowHidden?'show-pills-row':'hide-pills-row'}">${icon(state.pillsRowHidden?'eye':'eye-off',{size:15})}<span>${state.pillsRowHidden?'Show':'Hide'}</span></button></div>
    </section>
    <section class="card panel">
      <div class="panel-head"><h3><span class="icon-chip icon-chip--amber">${icon('bell',{size:17})}</span>Notifications</h3></div>
      <div class="switch-row switch-row--plain">
        <div class="switch-copy"><label class="switch-title" for="alerts-toggle">Browser alerts for new devices &amp; hotspots</label><p>${!('Notification' in window)?'This browser does not support notifications.':Notification.permission==='denied'?'Blocked in browser settings.':'Shows a system notification when needed.'}</p></div>
        <label class="switch"><input type="checkbox" id="alerts-toggle" ${state.notifications && (typeof Notification!=='undefined' && Notification.permission==='granted')?'checked':''} ${!('Notification' in window)|| (typeof Notification!=='undefined'&&Notification.permission==='denied')?'disabled':''}><span class="switch-track"></span></label>
      </div>
    </section>`;
}

function logsPanelBody(embedded=false) {
  const logs = state.hotspot.logs || [];
  const speedHistory = loadSpeedHistory();
  return `
    <section class="card panel" aria-labelledby="logs-title">
      <div class="panel-head"><h3 id="logs-title"><span class="icon-chip icon-chip--amber">${icon('clock',{size:17})}</span>Sharing events</h3><button type="button" class="btn btn-soft btn-mini" data-action="refresh-logs" ${!routerConnected()?'disabled':''}>${icon('refresh',{size:14})}<span>Refresh</span></button></div>
      ${!routerConnected() ? `<p class="panel-note">${icon('info',{size:14})}<span>Connect to load hotspot sharing logs from the Local Agent.</span></p>` : logs.length ? `
      <div class="log-table-wrap"><table class="log-table"><thead><tr><th>Time</th><th>Device</th><th>MAC</th><th>Action</th><th>TTL</th></tr></thead><tbody>
        ${logs.map(l=>`<tr><td>${esc(formatClock(l.at)||'')}</td><td>${esc(l.name||'—')}</td><td><code>${esc(l.mac||'—')}</code></td><td>${esc(l.action||'—')}</td><td>${esc(l.ttl ?? '—')}</td></tr>`).join('')}
      </tbody></table></div>` : `<div class="empty-inline">${icon('check-circle',{size:20})}<div><strong>No sharing events</strong><span>Hotspot detections and actions will appear here.</span></div></div>`}
    </section>
    <section class="card panel">
      <div class="panel-head"><h3><span class="icon-chip icon-chip--cyan">${icon('gauge',{size:17})}</span>Speed test history</h3></div>
      ${speedHistory.length ? `<div class="log-table-wrap"><table class="log-table"><thead><tr><th>Time</th><th>Ping</th><th>Down</th><th>Up</th></tr></thead><tbody>${speedHistory.map(h=>`<tr><td>${esc(formatClock(h.tested_at)||'')}</td><td>${esc(h.ping_ms ?? '—')} ms</td><td>${esc(h.download_mbps ?? '—')} Mbps</td><td>${esc(h.upload_mbps ?? '—')} Mbps</td></tr>`).join('')}</tbody></table></div>` : `<p class="panel-note">${icon('info',{size:14})}<span>Run a speed test to build local history.</span></p>`}
    </section>`;
}

function loadSpeedHistory() {
  try { const raw = localStorage.getItem('wifiguard_speed_history'); const v = raw?JSON.parse(raw):[]; return Array.isArray(v)?v.slice(0,20):[]; } catch { return []; }
}
function saveSpeedHistory(entry) {
  try {
    const list = loadSpeedHistory();
    list.unshift(entry);
    localStorage.setItem('wifiguard_speed_history', JSON.stringify(list.slice(0,20)));
  } catch {}
}

function aboutPanelBody(embedded=false) {
  const r = state.status?.router || {};
  const caps = state.status?.capabilities || { hotspot_block:'limited' };
  return `
    <section class="card panel">
      <div class="panel-head"><h3><span class="icon-chip icon-chip--emerald">${icon('shield-check',{size:17})}</span>WiFiGuard</h3><span class="pill pill--muted">v2.0.0</span></div>
      <dl class="info-list">
        ${infoRow('Version', '2.0.0')}
        ${infoRow('Router model', esc(r.model || 'Not connected'))}
        ${infoRow('Router IP', `<code>${esc(r.ip || state.prefs.ip || '192.168.100.1')}</code>`)}
        ${infoRow('Adapter', esc(r.adapter || state.prefs.adapter || '—'))}
        ${infoRow('Hotspot block capability', `<span class="pill ${caps.hotspot_block==='full'?'pill--ok':caps.hotspot_block==='limited'?'pill--warn':'pill--muted'}">${esc(caps.hotspot_block || 'limited')}</span>`)}
        ${infoRow('Firewall', esc(state.status?.enforcement?.driver || 'simulated'))}
        ${infoRow('Mode', routerConnected() ? (r.demo ? 'Demo router' : 'Live router') : 'Offline / not connected')}
      </dl>
      <p class="panel-note">${icon('info',{size:14})}<span>Full hotspot TTL/NAT enforcement requires the Local Agent running as gateway (OpenWrt/Linux). Huawei HS8145C5 direct mode reports limited capability.</span></p>
      <p class="panel-note">${icon('lock',{size:14})}<span>Never factory-reset your ONT. Passwords are not stored by the Local Agent. Android stores credentials in encrypted storage when available.</span></p>
    </section>`;
}
function infoRow(label, valueHtml) {
  return `<div class="info-row"><dt>${esc(label)}</dt><dd>${valueHtml}</dd></div>`;
}

// --------------------------------------------------------------- scan UI
function signalBarsHtml(percent) {
  const pct = Number(percent);
  const level = !Number.isFinite(pct) ? 0 : pct >= 75 ? 4 : pct >= 50 ? 3 : pct >= 25 ? 2 : 1;
  return `<span class="signal-bars signal-bars--${level}" aria-hidden="true"><i></i><i></i><i></i><i></i></span>`;
}

function networkScanPanelTemplate() {
  const scan = state.networkScan;
  if (!scan.active && state.panel !== 'router-settings' && state.panel !== 'connect' && state.panel !== 'scan') return '';
  if (!scan.active) return '';
  const baseLabel = scan.result?.subnet ? scan.result.subnet.replace(/\.0\/24$/, '') : (scan.result?.base ?? '192.168.100');
  let body = '';
  if (scan.loading) {
    body = `<div class="scan-loading">${spinner()}<div><strong>Scanning ${esc(baseLabel)}.1–.254…</strong><span>Checking HTTP admin pages in parallel.</span></div></div>`;
  } else if (scan.error) {
    body = `<div class="alert alert--error alert--compact" role="alert">${icon('alert',{size:17})}<div><strong>Network scan failed</strong><p>${esc(scan.error)}</p></div></div>`;
  } else if (scan.result) {
    const routers = Array.isArray(scan.result.routers) ? scan.result.routers : [];
    body = routers.length
      ? `<div class="scan-list">${routers.map(r=>`<button type="button" class="scan-result" data-action="pick-router-ip" data-ip="${esc(r.ip)}"><span class="scan-result-icon">${icon('server',{size:18})}</span><span class="scan-result-copy"><strong>${esc(r.title||r.ip)}</strong><span><code>${esc(r.ip)}</code> · ${esc((r.adapter||'router').toLowerCase())} admin page</span></span><span class="scan-result-use">Use IP ${icon('chevron-right',{size:15})}</span></button>`).join('')}</div>`
      : `<div class="empty-inline">${icon('info',{size:20})}<div><strong>No router admin pages found</strong><span>Try the gateway IP button or enter IP manually.</span></div></div>`;
  } else {
    body = `<p class="scan-help">Checks ${esc(baseLabel)}.1–.254 over HTTP for router login pages.</p>`;
  }
  return `<section class="tool-panel"><div class="tool-panel-head"><div class="tool-panel-title"><span class="tool-panel-icon">${icon('radar',{size:17})}</span><div><strong>Scan Network</strong><span>${esc(baseLabel)}.1–.254</span></div></div><button type="button" class="icon-btn tool-panel-close" data-action="close-scan-panel" data-scan="network" aria-label="Close">${icon('x',{size:17})}</button></div>${body}${scan.loading?'':`<div class="tool-panel-actions"><button type="button" class="btn btn-soft btn-mini" data-action="scan-network">${icon('refresh',{size:15})}<span>${scan.result||scan.error?'Scan again':'Start scan'}</span></button></div>`}</section>`;
}

function savedPasswordHtml(result) {
  if (!result) return '';
  const connectedSsid = result.connected_ssid || result.connected_network?.ssid || null;
  const hasPassword = Boolean(result.saved_password_available && result.saved_password);
  if (hasPassword) {
    const revealed = Boolean(state.wifiScan.reveal);
    return `<div class="saved-password"><div class="saved-password-head"><span class="saved-password-label">${icon('key',{size:15})}<span>Saved password · <b>${esc(connectedSsid)}</b></span></span><span class="pill pill--ok">Connected WiFi only</span></div><div class="saved-password-value"><code>${revealed?esc(result.saved_password):'••••••••'}</code><button type="button" class="icon-btn icon-btn--surface" data-action="toggle-saved-password" aria-label="${revealed?'Hide':'Show'} saved password">${icon(revealed?'eye-off':'eye',{size:18})}</button><button type="button" class="icon-btn icon-btn--surface" data-action="copy-saved-password" aria-label="Copy saved password">${icon('copy',{size:17})}</button></div><p class="saved-password-note">${icon('lock',{size:13})}<span>Only for the WiFi this device is currently connected to. Third-party networks are never touched.</span></p></div>`;
  }
  const note = result.password_note || 'Saved password unavailable. Enter the WiFi password manually, or connect this device to the WiFi and sign in to the Local Agent.';
  return `<div class="saved-password saved-password--fallback"><div class="saved-password-head"><span class="saved-password-label">${icon('key',{size:15})}<span>Saved password unavailable</span></span><span class="pill pill--muted">Fallback</span></div><p class="saved-password-note">${icon('info',{size:13})}<span>${esc(note)}</span></p></div>`;
}

function wifiNetworksHtml(result) {
  const networks = Array.isArray(result?.networks) ? result.networks : [];
  if (!networks.length) return `<div class="empty-inline">${icon('wifi',{size:20})}<div><strong>No WiFi networks found</strong><span>${esc(result?.reason||'Move closer and scan again.')}</span></div></div>`;
  const rows = networks.map(n => {
    const dbm = Number.isFinite(Number(n.signal_dbm)) ? `${Math.round(Number(n.signal_dbm))} dBm` : '';
    const pct = Number.isFinite(Number(n.signal_percent)) ? `${Math.round(Number(n.signal_percent))}%` : '';
    const meta = [n.band, dbm?`${dbm}${pct?` · ${pct}`:''}`:pct].filter(Boolean).join(' · ');
    const security = String(n.security||'Open');
    const tone = security==='Open'?'warn':security==='WEP'?'danger':security==='WPA'?'warn':'ok';
    return `<div class="wifi-net ${n.connected?'is-connected':''}"><span class="wifi-net-signal">${signalBarsHtml(n.signal_percent)}</span><span class="wifi-net-copy"><strong>${esc(n.ssid)}${n.connected?' <span class="connected-tag">Connected</span>':''}</strong><span>${esc(meta||'Signal unavailable')}</span></span><span class="security-badge security-badge--${tone}">${esc(security)}</span></div>`;
  }).join('');
  const sourceLabel = result.source === 'android' ? 'Android WiFi scanner' : result.source === 'nmcli' ? 'NetworkManager' : result.source === 'termux' ? 'Termux WiFi API' : (result.source || 'Local Agent');
  return `${savedPasswordHtml(result)}<div class="scan-summary"><span class="pill pill--ok">${networks.length} network${networks.length===1?'':'s'}</span><span class="scan-meta">via ${esc(sourceLabel)}</span></div><div class="wifi-net-list">${rows}</div>`;
}

function wifiScanPanelTemplate({context='login'}={}) {
  const scan = state.wifiScan;
  const active = scan.active || context==='panel';
  if (!active && context!=='panel') return '';
  let body = '';
  if (scan.loading) body = `<div class="scan-loading">${spinner()}<div><strong>Scanning nearby WiFi…</strong><span>${hasNativeBridge()?'Android may ask for Location / Nearby WiFi permission.':'Asking the Local Agent host for nearby networks.'}</span></div></div>`;
  else if (scan.error) body = `<div class="alert alert--error alert--compact" role="alert">${icon('alert',{size:17})}<div><strong>WiFi scan failed</strong><p>${esc(scan.error)}</p></div></div>`;
  else if (scan.result) body = wifiNetworksHtml(scan.result);
  else body = `<p class="scan-help">Lists nearby SSIDs, signal strength and security. Saved password is shown only for the WiFi this device is currently connected to, and only when the system allows it.</p>`;
  return `<section class="tool-panel"><div class="tool-panel-head"><div class="tool-panel-title"><span class="tool-panel-icon">${icon('wifi',{size:17})}</span><div><strong>WiFi Scan</strong><span>Nearby SSIDs · signal · security</span></div></div>${context!=='panel'?`<button type="button" class="icon-btn tool-panel-close" data-action="close-scan-panel" data-scan="wifi" aria-label="Close">${icon('x',{size:17})}</button>`:''}</div>${body}<p class="scan-ethics">${icon('shield-check',{size:14})}<span>WiFiGuard <b>never cracks or brute-forces</b> third-party WiFi. Saved keys come only from this device's own authorized network profile.</span></p>${scan.loading?'':`<div class="tool-panel-actions"><button type="button" class="btn btn-soft btn-mini" data-action="wifi-scan">${icon('refresh',{size:15})}<span>${scan.result||scan.error?'Scan again':'Scan WiFi'}</span></button></div>`}</section>`;
}

function confirmTemplate() {
  const c = state.confirm; if (!c) return '';
  if (c.type === 'wifi') {
    const p = c.preview;
    return `<div class="sheet-backdrop" data-action="close-sheet"></div><section class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title" tabindex="-1"><div class="sheet-grip" aria-hidden="true"></div><h2 id="sheet-title">Apply new WiFi settings?</h2><p class="sheet-desc">These changes are written to your router now. Devices using the old settings will need the new details.</p><dl class="sheet-list"><div><dt>2.4G SSID</dt><dd>${esc(p.ssid24)}</dd></div><div><dt>5G SSID</dt><dd>${esc(p.ssid5)}</dd></div>${p.guestSsid?`<div><dt>Guest SSID</dt><dd>${esc(p.guestSsid)}</dd></div>`:''}<div><dt>Password</dt><dd>•••••••• <span class="sheet-muted">new shared key</span></dd></div><div><dt>After saving</dt><dd>${p.logoutAll?'Log out all devices':'Keep devices signed in'}</dd></div></dl><div class="sheet-actions"><button type="button" class="btn btn-ghost" data-action="close-sheet">Cancel</button><button type="button" class="btn btn-primary" data-action="confirm-wifi">${icon('check',{size:17})}<span>Save to Router</span></button></div></section>`;
  }
  return '';
}

// ------------------------------------------------------------------ actions
function openDrawer() { state.drawerOpen = true; render(); }
function closeDrawer() { state.drawerOpen = false; render(); }
function openPanel(panel) {
  state.panel = panel;
  state.drawerOpen = false;
  if (panel === 'wifi') ensureWifiDraft();
  if (panel === 'hotspot') void loadHotspotSettings();
  if (panel === 'logs') void loadHotspotLogs();
  if (panel === 'router-settings') { ensureWifiDraft(); void loadHotspotSettings(); void loadHotspotLogs(); if (routerConnected()) void refreshPills({silent:false}); }
  render();
  window.scrollTo(0,0);
}
function closePanel() { state.panel = null; render(); }

function goDashboard() { state.panel = null; state.drawerOpen = false; render(); window.scrollTo(0,0); }

function setLoginBusy(busy) {
  state.connectBusy = busy;
  const btn = document.getElementById('login-submit');
  if (btn) { btn.disabled = busy; btn.classList.toggle('is-loading', busy); btn.innerHTML = busy ? `${spinner()}<span>Connecting…</span>` : `${icon('shield-check',{size:18})}<span id="login-submit-label">Connect Router</span>`; }
}
function clearLoginInvalid() {
  document.querySelectorAll('#connect-form .has-error').forEach(el=>el.classList.remove('has-error'));
  document.querySelectorAll('#connect-form [aria-invalid="true"]').forEach(el=>el.removeAttribute('aria-invalid'));
}
function showLoginError(message, fieldId=null) {
  state.loginError = message;
  render();
  if (fieldId) {
    const input = document.getElementById(fieldId);
    if (input) { input.setAttribute('aria-invalid','true'); input.closest('.field')?.classList.add('has-error'); input.focus(); }
  }
}
function validateLoginClient(values, adapter) {
  const ip = values.ip.trim();
  const parts = ip.split('.');
  const validIp = parts.length===4 && parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255) && ip !== '0.0.0.0';
  if (!validIp) return { field:'login-ip', message:'Enter a valid router IPv4 address, for example 192.168.100.1.' };
  const needsCredentials = adapter === 'auto' || adapter === 'huawei';
  if (needsCredentials) {
    if (!values.username.trim()) return { field:'login-username', message:'Admin username is required.' };
    if (!values.password) return { field:'login-password', message:'Admin password is required.' };
  }
  return null;
}
function loginFieldForError(error) {
  const message = String(error?.message ?? '').toLowerCase();
  if (error?.code === 'router_auth_failed' || error?.code === 'router_permission_denied') return 'login-password';
  if (message.includes('password')) return 'login-password';
  if (message.includes('username')) return 'login-username';
  if (message.includes('ip') || message.includes('address') || error?.code === 'router_unreachable' || error?.code === 'adapter_error') return 'login-ip';
  return null;
}

async function handleConnectSubmit() {
  if (state.connectBusy) return;
  const form = document.getElementById('connect-form'); if (!form) return;
  const fd = new FormData(form);
  const values = {
    ip: String(fd.get('ip') ?? ''), adapter: String(fd.get('adapter') ?? 'auto'),
    username: String(fd.get('username') ?? ''), password: String(fd.get('password') ?? ''),
    superAdmin: fd.get('super_admin') === 'on',
  };
  const clientError = validateLoginClient(values, values.adapter);
  if (clientError) { showLoginError(clientError.message, clientError.field); return; }
  state.loginError = null; state.loginNotice = null; clearLoginInvalid(); setLoginBusy(true);
  try {
    if (hasNativeBridge()) {
      const agentUrl = String(document.getElementById('agent-url')?.value || '').trim();
      if (agentUrl) { window.WIFIGUARD_AGENT_URL = agentUrl.replace(/\/+$/, ''); nativeSetAgentUrl(window.WIFIGUARD_AGENT_URL); }
    }
    const payload = {
      ip: values.ip.trim(),
      username: values.username.trim() || (values.adapter === 'mock' ? 'demo' : values.adapter === 'openwrt' ? 'root' : ''),
      password: values.password,
      adapter: values.adapter,
      super_admin: values.superAdmin,
    };
    const result = await api.login(payload);
    state.prefs = { ip: payload.ip, username: values.adapter === 'mock' ? (state.prefs.username || 'useradmin') : payload.username, adapter: values.adapter };
    persistPrefs();
    await enterConnected(result);
  } catch (error) {
    state.connectBusy = false;
    state.loginError = error?.message || 'Could not connect. Check IP/credentials and that the Local Agent is running.';
    render();
    const field = loginFieldForError(error);
    if (field) {
      const input = document.getElementById(field);
      if (input) { input.setAttribute('aria-invalid','true'); input.closest('.field')?.classList.add('has-error'); }
    }
  } finally {
    state.connectBusy = false;
  }
}

async function enterConnected(result) {
  state.token = result.token; saveSession(state.token);
  state.loginError = null; state.loginNotice = null; state.offlineMode = false;
  applyStatus(result.status);
  ensureWifiDraft();
  state.wifi.password = ''; state.wifi.dirty = false;
  state.panel = 'router-settings';
  state.drawerOpen = false;
  try {
    const [devicesPayload, pills] = await Promise.allSettled([api.devices(state.token), api.pills(state.token)]);
    if (devicesPayload.status === 'fulfilled') applyDevices(devicesPayload.value);
    if (pills.status === 'fulfilled') applyPills(pills.value);
  } catch {}
  render();
  window.scrollTo(0,0);
  connectWebSocket();
  startFallbackPolling();
  startPillsAutoRefresh();
  pushToast({ type:'success', title:'Router connected', message:`Connected to ${state.status?.router?.ip || 'router'}.` });
}

async function restoreSession() {
  if (!state.token) return false;
  try {
    const [status, devices, pills] = await Promise.allSettled([api.status(state.token), api.devices(state.token), api.pills(state.token)]);
    if (status.status !== 'fulfilled') throw status.reason || new Error('Session restore failed');
    applyStatus(status.value);
    if (devices.status === 'fulfilled') applyDevices(devices.value);
    if (pills.status === 'fulfilled') applyPills(pills.value);
    ensureWifiDraft();
    connectWebSocket();
    startFallbackPolling();
    startPillsAutoRefresh();
    return true;
  } catch (error) {
    clearSession(); state.token = null; resetAppState();
    state.loginNotice = isUnauthorized(error) ? 'Session expired. Connect again when you want router controls.' : null;
    return false;
  }
}

async function performLogout() {
  if (state.logoutBusy) return;
  const token = state.token;
  state.logoutBusy = true; render();
  stopWebSocket(); stopFallbackPolling(); stopPillsAutoRefresh();
  try { await api.logout(token); } catch {}
  clearSession(); state.token = null;
  resetAppState();
  resetWifiDraft();
  state.panel = 'connect';
  state.loginNotice = 'Signed out. The app is still usable offline.';
  state.logoutBusy = false;
  render();
}

function useOffline() {
  state.offlineMode = true;
  state.loginError = null;
  state.loginNotice = 'Offline mode enabled. Speed test works; connect a router any time for live controls.';
  state.panel = null;
  state.drawerOpen = false;
  render();
}

async function refreshDevices({ announce=true } = {}) {
  if (state.refreshing || !state.token) return;
  state.refreshing = true; if (announce) renderIfSafe();
  try {
    const res = await api.refreshDevices(state.token);
    applyStatus(res.status);
    applyDevices({ devices: res.devices, counts: res.counts, last_sync_at: res.last_sync_at, sync_error: res.sync_error });
    if (announce) pushToast({ type:'success', message:'Device list refreshed.', title:'Devices up to date' });
  } catch (error) {
    if (isUnauthorized(error)) { handleSessionLost('Your session expired. Connect again.'); return; }
    state.syncError = error?.message || 'Could not refresh devices.';
    if (announce) pushToast({ type:'error', message: state.syncError, title:'Refresh failed' });
  } finally { state.refreshing = false; renderIfSafe(); }
}

async function refreshPills({ silent=false } = {}) {
  if (!state.token || state.pillsRefreshing) return;
  state.pillsRefreshing = true;
  if (!silent) renderIfSafe();
  try {
    const pills = await api.refreshPills(state.token);
    applyPills(pills);
  } catch (error) {
    if (isUnauthorized(error)) { handleSessionLost('Your session expired. Connect again.'); return; }
    state.pillsError = error?.message || 'Could not refresh info pills.';
    if (!silent) pushToast({ type:'error', title:'Pills refresh failed', message: state.pillsError });
  } finally {
    state.pillsRefreshing = false;
    renderIfSafe();
  }
}

function stopPillsAutoRefresh() { if (pillsTimer) { clearInterval(pillsTimer); pillsTimer = null; } }
function startPillsAutoRefresh() {
  stopPillsAutoRefresh();
  const sec = Number(state.pillsAutoRefresh);
  if (!sec || !state.token) return;
  pillsTimer = window.setInterval(() => { if (state.token && !state.pillsRefreshing) void refreshPills({silent:true}); }, sec * 1000);
}

async function actOnDevice(mac, action) {
  if (!state.token || (state.busy && state.busy.mac === mac)) return;
  const device = state.devices.find(d => d.mac === mac);
  state.busy = { mac, action }; renderIfSafe();
  try {
    const res = action === 'allow' ? await api.allowDevice(state.token, mac) : await api.blockDevice(state.token, mac);
    applyStatus(res.status); applyDevices({ devices: res.devices, counts: res.counts, last_sync_at: new Date().toISOString(), sync_error: null });
    const name = device?.name || mac;
    pushToast({ type: action==='allow' ? 'success':'info', title: action==='allow'?'Device allowed':'Device blocked', message: action==='allow' ? `${name} can now use the internet.` : `${name} is now blocked from this network.` });
  } catch (error) {
    if (isUnauthorized(error)) { handleSessionLost('Your session expired. Connect again.'); return; }
    pushToast({ type:'error', title:'Action failed', message: error?.message || 'Could not update the device.' });
  } finally { state.busy = null; renderIfSafe(); }
}

async function startSpeedTest() {
  if (state.speed.running) return;
  state.speed = { running:true, phase:'ping', ping_ms:null, download_mbps:null, upload_mbps:null, fallback:false, reason:null, tested_at:null };
  renderIfSafe();
  const result = await runSpeedTest({
    onProgress(update) {
      state.speed.phase = update.phase;
      if (update.ping_ms !== undefined && update.ping_ms !== null) state.speed.ping_ms = update.ping_ms;
      if (update.download_mbps !== undefined && update.download_mbps !== null) state.speed.download_mbps = update.download_mbps;
      if (update.upload_mbps !== undefined && update.upload_mbps !== null) state.speed.upload_mbps = update.upload_mbps;
      // update metrics without full rerender for smoothness
      const p = document.getElementById('metric-ping'); if (p && state.speed.ping_ms!==null) p.textContent = String(Math.round(state.speed.ping_ms));
      const d = document.getElementById('metric-download'); if (d && state.speed.download_mbps!==null) d.textContent = formatSpeed(state.speed.download_mbps,1);
      const u = document.getElementById('metric-upload'); if (u && state.speed.upload_mbps!==null) u.textContent = formatSpeed(state.speed.upload_mbps,1);
      const st = document.querySelector('.speed-status'); if (st) st.textContent = update.phase==='ping'?'Measuring ping…':update.phase==='download'?'Measuring download speed…':'Measuring upload speed…';
      const prog = document.querySelector('.speed-progress'); if (prog) prog.dataset.phase = update.phase;
    }
  });
  state.speed = { running:false, phase:'done', ping_ms:result.ping_ms, download_mbps:result.download_mbps, upload_mbps:result.upload_mbps, fallback:Boolean(result.fallback), reason:result.reason ?? null, tested_at:result.tested_at ?? new Date().toISOString() };
  saveSpeedHistory({ tested_at: state.speed.tested_at, ping_ms: state.speed.ping_ms, download_mbps: state.speed.download_mbps, upload_mbps: state.speed.upload_mbps, fallback: state.speed.fallback });
  renderIfSafe();
  if (result.fallback) pushToast({ type:'info', title:'Offline estimate', message:'Cloudflare was unreachable, so sample values are shown and clearly labelled.' });
}

function clearWifiFeedbackDom() { const fb = document.getElementById('wifi-feedback'); if (fb) fb.innerHTML = ''; }
function markWifiEdited() { state.wifi.dirty = true; state.wifi.error = null; state.wifi.result = null; clearWifiFeedbackDom(); }
function updatePasswordStrengthUI() {
  const strength = passwordStrength(state.wifi.password);
  const meter = document.getElementById('pw-strength'); const label = document.getElementById('pw-strength-label');
  if (meter) meter.dataset.score = String(strength.score); if (label) label.textContent = strength.label;
}
function readWifiForm() {
  const val = id => document.getElementById(id)?.value ?? '';
  state.wifi.ssid24 = val('wifi-ssid24'); state.wifi.ssid5 = val('wifi-ssid5');
  state.wifi.guestSsid = val('wifi-guest-ssid'); state.wifi.password = val('wifi-password');
  state.wifi.logoutAll = Boolean(document.getElementById('logout-all')?.checked);
}
function validateWifiDraft() {
  const encoder = new TextEncoder(); const control = /[\x00-\x1f\x7f]/;
  const checks = [['wifi-ssid24', state.wifi.ssid24, '2.4G SSID'], ['wifi-ssid5', state.wifi.ssid5, '5G SSID']];
  for (const [field, value, label] of checks) {
    if (!value) return { field, message:`${label} cannot be empty.` };
    if (control.test(value)) return { field, message:`${label} cannot contain control characters or line breaks.` };
    if (!value.trim()) return { field, message:`${label} cannot be only spaces.` };
    if (encoder.encode(value).length > 32) return { field, message:`${label} must be 32 bytes or fewer.` };
  }
  const guest = state.wifi.guestSsid;
  if (guest) {
    if (control.test(guest)) return { field:'wifi-guest-ssid', message:'Guest SSID cannot contain control characters or line breaks.' };
    if (!guest.trim()) return { field:'wifi-guest-ssid', message:'Guest SSID cannot be only spaces.' };
    if (encoder.encode(guest).length > 32) return { field:'wifi-guest-ssid', message:'Guest SSID must be 32 bytes or fewer.' };
    if (guest === state.wifi.ssid24 || guest === state.wifi.ssid5) return { field:'wifi-guest-ssid', message:'Guest SSID must be different from the 2.4G and 5G SSIDs.' };
  }
  const password = state.wifi.password;
  if (password.length < 8 || password.length > 63) return { field:'wifi-password', message:'WiFi password must be between 8 and 63 characters.' };
  if (!/^[\x20-\x7e]+$/.test(password)) return { field:'wifi-password', message:'WiFi password can only use printable ASCII characters.' };
  return null;
}
function handleWifiSubmit() {
  if (state.wifi.submitting) return;
  readWifiForm();
  const problem = validateWifiDraft();
  if (problem) { state.wifi.error = problem.message; state.wifi.result = null; render(); const input = document.getElementById(problem.field); if (input) { input.setAttribute('aria-invalid','true'); input.focus(); } return; }
  state.wifi.error = null; state.wifi.result = null;
  state.confirm = { type:'wifi', payload:{ ssid_24: state.wifi.ssid24, ssid_5: state.wifi.ssid5, guest_ssid: state.wifi.guestSsid || null, password: state.wifi.password, logout_all: Boolean(state.wifi.logoutAll) }, preview:{ ssid24:state.wifi.ssid24, ssid5:state.wifi.ssid5, guestSsid:state.wifi.guestSsid, logoutAll:Boolean(state.wifi.logoutAll) } };
  render();
}
async function performWifiSave() {
  if (!state.confirm || state.confirm.type !== 'wifi' || state.wifi.submitting) return;
  const payload = state.confirm.payload;
  state.confirm = null; state.wifi.submitting = true; render();
  try {
    const res = await api.updateWifi(state.token, payload);
    if (res.status) applyStatus(res.status);
    state.wifi.submitting = false; state.wifi.password=''; state.wifi.showPassword=false; state.wifi.dirty=false; state.wifi.error=null;
    const wifi = state.status?.wifi;
    state.wifi.ssid24 = wifi?.primary?.['2.4G']?.ssid ?? payload.ssid_24;
    state.wifi.ssid5 = wifi?.primary?.['5G']?.ssid ?? payload.ssid_5;
    state.wifi.guestSsid = wifi ? (wifi.guest?.ssid ?? '') : (payload.guest_ssid ?? '');
    state.wifi.loaded = true;
    state.wifi.result = { changed: res.changed ?? [], warnings: res.warnings ?? [], notes: res.notes ?? [], sessions_terminated: res.sessions_terminated ?? 'wifi' };
    pushToast({ type:'success', title:'WiFi saved', message:'Router is applying the new wireless settings.' });
  } catch (error) {
    state.wifi.submitting = false;
    if (isUnauthorized(error)) { handleSessionLost('Your session expired. Connect again.'); return; }
    state.wifi.error = error?.message || 'Could not save WiFi settings.';
  }
  render();
}

function toggleWifiPasswordVisibility() {
  const input = document.getElementById('wifi-password');
  state.wifi.showPassword = !state.wifi.showPassword;
  if (input) { input.type = state.wifi.showPassword ? 'text' : 'password'; }
  const button = document.querySelector('[data-action="toggle-wifi-password"]');
  if (button) { button.innerHTML = icon(state.wifi.showPassword ? 'eye-off' : 'eye', {size:18}); button.setAttribute('aria-label', state.wifi.showPassword ? 'Hide password':'Show password'); }
}
function generatePassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%&*?';
  const bytes = new Uint32Array(18); crypto.getRandomValues(bytes);
  let password = ''; for (const b of bytes) password += alphabet[b % alphabet.length];
  state.wifi.password = password; state.wifi.showPassword = true;
  const input = document.getElementById('wifi-password'); if (input) { input.value = password; input.type = 'text'; }
  markWifiEdited(); updatePasswordStrengthUI();
  pushToast({ type:'info', title:'Strong password generated', message:'It is shown above — save to apply it to the router.' });
}
async function copyText(value, ok='Copied to clipboard.', fail='Clipboard unavailable.') {
  if (!value) { pushToast({type:'info', message:'Nothing to copy yet.'}); return; }
  let copied = false;
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); copied = true; } } catch {}
  if (!copied) { try { const t=document.createElement('textarea'); t.value=value; t.setAttribute('readonly',''); t.className='copy-helper'; document.body.appendChild(t); t.select(); copied = document.execCommand('copy'); t.remove(); } catch {} }
  pushToast({ type: copied?'success':'error', message: copied?ok:fail });
}

async function loadHotspotSettings() {
  if (!state.token) return;
  try {
    const res = await apiRequestHotspotSettings();
    state.hotspot.settings = res.settings || res;
  } catch {}
}
async function loadHotspotLogs() {
  if (!state.token) return;
  try {
    const res = await apiRequest('/hotspot/logs', { token: state.token });
    state.hotspot.logs = Array.isArray(res.logs) ? res.logs : [];
    if (state.panel === 'logs' || state.panel === 'router-settings') renderIfSafe();
  } catch {}
}
async function apiRequestHotspotSettings() { return apiRequest('/settings/hotspot', { token: state.token }); }

async function saveHotspotSettings() {
  if (!state.token) { pushToast({type:'error', message:'Connect to the router first.'}); return; }
  const enabled = Boolean(document.getElementById('hs-enabled')?.checked);
  const block_mode = document.getElementById('hs-mode')?.value || 'auto_block';
  const block_duration = document.getElementById('hs-duration')?.value || 'permanent';
  const ttl_threshold = Number(document.getElementById('hs-ttl')?.value || 63);
  const whitelist = String(document.getElementById('hs-whitelist')?.value || '').split(/\n|,/) .map(s=>s.trim()).filter(Boolean);
  const body = {
    enabled, block_mode, block_duration, ttl_threshold,
    rules: {
      ttl: Boolean(document.getElementById('hs-rule-ttl')?.checked),
      nat: Boolean(document.getElementById('hs-rule-nat')?.checked),
      fingerprint: Boolean(document.getElementById('hs-rule-fp')?.checked),
      hostname: Boolean(document.getElementById('hs-rule-host')?.checked),
    },
    notifications: {
      push: Boolean(document.getElementById('hs-notif-push')?.checked),
      sound: Boolean(document.getElementById('hs-notif-sound')?.checked),
      vibration: Boolean(document.getElementById('hs-notif-vibe')?.checked),
    },
    whitelist,
  };
  state.hotspot.saving = true; render();
  try {
    const res = await apiRequest('/settings/hotspot', { method:'POST', token: state.token, body });
    state.hotspot.settings = res.settings || body;
    pushToast({type:'success', title:'Hotspot settings saved', message:'Settings were saved to the Local Agent.'});
  } catch (error) {
    if (isUnauthorized(error)) { handleSessionLost('Your session expired. Connect again.'); return; }
    pushToast({type:'error', title:'Save failed', message: error?.message || 'Could not save hotspot settings.'});
  } finally { state.hotspot.saving = false; render(); }
}

async function savePlanForm() {
  if (!state.token) return;
  const name = document.getElementById('plan-name')?.value?.trim() || '';
  const quotaRaw = document.getElementById('plan-quota')?.value;
  const quota = quotaRaw === '' || quotaRaw === null || quotaRaw === undefined ? null : Number(quotaRaw);
  state.planBusy = true; render();
  try {
    const res = await api.updatePlan(state.token, { name: name || null, quota_gb: Number.isFinite(quota) ? quota : null });
    if (res.pills) applyPills(res.pills); else await refreshPills({silent:true});
    pushToast({type:'success', title:'Plan saved', message:'Bundle/plan settings updated.'});
  } catch (error) {
    if (isUnauthorized(error)) { handleSessionLost('Your session expired. Connect again.'); return; }
    pushToast({type:'error', title:'Save failed', message:error?.message || 'Could not save plan.'});
  } finally { state.planBusy = false; render(); }
}

function openRouterAdminWeb() {
  const ip = state.status?.router?.ip || state.prefs.ip || '192.168.100.1';
  const url = `http://${ip}/`;
  // In Android WebView this will open in browser/WebView depending on bridge; use window.open.
  window.open(url, '_blank', 'noopener');
}

async function connectViaIp() {
  if (state.gatewayBusy) return;
  state.gatewayBusy = true; state.loginToolError = null; state.loginToolNotice = null; render();
  try {
    let ip = nativeGatewayIp();
    let source = 'android';
    if (!ip) { const res = await api.gateway(); ip = res?.ip || null; source = res?.source || 'agent'; }
    if (!ip) {
      state.loginToolError = 'Could not detect the gateway IP automatically. Enter the router IP manually or use Scan Network.';
    } else {
      state.prefs.ip = ip;
      persistPrefs();
      state.loginToolNotice = `Gateway detected (${source}): ${ip}. IP field filled in.`;
      const input = document.getElementById('login-ip'); if (input) input.value = ip;
    }
  } catch (error) {
    state.loginToolError = error?.message || 'Could not detect gateway IP.';
  } finally { state.gatewayBusy = false; render(); }
}

async function scanNetwork() {
  if (state.networkScan.loading) return;
  state.networkScan = { active:true, loading:true, result:null, error:null };
  state.loginToolError = null; state.loginToolNotice = null;
  render();
  try {
    const base = (state.prefs.ip || '192.168.100.1').trim();
    const res = await api.scanRouters({ base, port: 80 });
    state.networkScan = { active:true, loading:false, result:res, error:null };
  } catch (error) {
    state.networkScan = { active:true, loading:false, result:null, error:error?.message || 'Network scan failed.' };
  }
  render();
}

async function wifiScan() {
  if (state.wifiScan.loading) return;
  state.wifiScan = { ...state.wifiScan, active:true, loading:true, error:null, result:null, reveal:false };
  render();
  try {
    let result = null;
    if (hasNativeBridge()) {
      const native = await nativeScanWifi({ timeoutMs: 20000 });
      if (native?.ok) {
        // also try to enrich with connected saved password via agent when logged in
        if (state.token && native.connected_ssid) {
          try {
            const agent = await api.scanWifi(state.token);
            if (agent && agent.saved_password && agent.connected_ssid === native.connected_ssid) {
              native.saved_password = agent.saved_password;
              native.saved_password_available = true;
              native.password_note = agent.password_note || native.password_note;
              native.networks = (native.networks||[]).map(n => n.ssid===agent.connected_ssid ? { ...n, saved_password: agent.saved_password } : n);
            }
          } catch {}
        }
        result = native;
      } else if (!native?.unavailable) {
        throw new Error(native?.error || 'WiFi scan failed.');
      }
    }
    if (!result) {
      result = await api.scanWifi(state.token);
    }
    state.wifiScan = { ...state.wifiScan, active:true, loading:false, result, error:null, reveal:false };
  } catch (error) {
    state.wifiScan = { ...state.wifiScan, active:true, loading:false, error:error?.message || 'WiFi scan failed.' };
  }
  render();
}

function pickRouterIp(ip) {
  if (!ip) return;
  state.prefs.ip = ip; persistPrefs();
  const input = document.getElementById('login-ip'); if (input) input.value = ip;
  state.loginToolNotice = `Router IP set to ${ip}. Enter credentials and connect.`;
  render();
}

function handleSessionLost(message) {
  if (sessionEnding) return;
  sessionEnding = true;
  try {
    stopWebSocket(); stopFallbackPolling(); stopPillsAutoRefresh();
    clearSession();
    state.token = null;
    resetAppState();
    state.loginNotice = message;
    state.panel = 'connect';
    state.drawerOpen = false;
    render();
  } finally {
    sessionEnding = false;
  }
}

// ------------------------------------------------------------ realtime/poll
function stopWebSocket() {
  if (wsRetryTimer) { clearTimeout(wsRetryTimer); wsRetryTimer = null; }
  if (wsHeartbeat) { clearInterval(wsHeartbeat); wsHeartbeat = null; }
  const socket = ws; ws = null;
  if (socket) { socket._intentional = true; try { socket.close(1000,'client closing'); } catch {} }
  state.wsState = 'disconnected';
}
function connectWebSocket() {
  stopWebSocket();
  if (!state.token) return;
  const agent = (window.WIFIGUARD_AGENT_URL || window.WiFiGuardNative?.getAgentUrl?.() || '').trim().replace(/\/+$/, '');
  const wsBase = agent ? agent.replace(/^http/i, 'ws') : `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}`;
  const socket = new WebSocket(`${wsBase}/events?token=${encodeURIComponent(state.token)}`);
  ws = socket; state.wsState = 'connecting';
  socket.onopen = () => {
    if (ws !== socket) return;
    wsRetryCount = 0; state.wsState = 'connected';
    wsHeartbeat = window.setInterval(() => { if (socket.readyState === WebSocket.OPEN) try { socket.send(JSON.stringify({type:'ping'})); } catch {} }, 25000);
  };
  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let message; try { message = JSON.parse(event.data); } catch { return; }
    if (message && typeof message.type === 'string') handleSocketMessage(message);
  };
  socket.onclose = (event) => {
    if (ws === socket) ws = null;
    if (wsHeartbeat) { clearInterval(wsHeartbeat); wsHeartbeat = null; }
    if (socket._intentional) return;
    if (!state.token) return;
    if (event.code === 4001) { handleSessionLost('Your session ended. Connect again.'); return; }
    state.wsState = 'disconnected';
    scheduleReconnect();
  };
  socket.onerror = () => {};
}
function scheduleReconnect() {
  if (wsRetryTimer || !state.token) return;
  const delay = Math.min(10000, 1000 * 2 ** Math.min(wsRetryCount, 4)) + Math.floor(Math.random()*250);
  wsRetryCount += 1;
  wsRetryTimer = window.setTimeout(() => { wsRetryTimer = null; if (state.token) connectWebSocket(); }, delay);
}
function handleSocketMessage(message) {
  switch (message.type) {
    case 'hello':
      applyStatus(message.status); if (!state.wifi.dirty) ensureWifiDraft(); renderIfSafe(); break;
    case 'devices_updated':
      if (Array.isArray(message.devices)) { applyDevices({ devices: message.devices, counts: message.counts, last_sync_at: new Date().toISOString(), sync_error:null }); renderIfSafe(); }
      break;
    case 'pending_device':
      pushToast({ type:'info', title:'New device wants to join', message: message.message });
      notifyBrowser('WiFiGuard · New device', message.message, `pending-${message.mac}`);
      break;
    case 'hotspot_detected':
      pushToast({ type:'alert', title:'Hotspot sharing alert', message: message.message });
      notifyBrowser('WiFiGuard · Hotspot alert', `${message.message} — tap Allow only if you trust this device.`, `hotspot-${message.mac}`);
      nativeVibrate(40);
      break;
    case 'wifi_updated':
      if (!state.wifi.dirty && state.status) { if (message.wifi) state.status.wifi = message.wifi; ensureWifiDraft(); }
      renderIfSafe(); break;
    case 'pills_updated':
      applyPills(message); renderIfSafe(); break;
    case 'firewall_error':
      pushToast({ type:'error', title:'Firewall rules not applied', message: message.message });
      break;
    case 'connection_error':
      state.syncError = message.message || 'Could not refresh devices from the router.';
      if (state.status) state.status.sync_error = state.syncError;
      { const now = Date.now(); if (state.syncError !== lastConnectionToastMessage || now-lastConnectionToastAt > 30000) { lastConnectionToastAt = now; lastConnectionToastMessage = state.syncError; pushToast({ type:'error', title:'Router sync problem', message: state.syncError }); } }
      renderIfSafe(); break;
    case 'session_ended':
      handleSessionLost('Your session ended. Connect again.'); break;
    default: break;
  }
}
function startFallbackPolling() {
  stopFallbackPolling();
  fallbackTimer = window.setInterval(() => {
    if (!state.token) return;
    if (state.wsState !== 'connected') void syncFullQuietly();
  }, 12000);
}
function stopFallbackPolling() { if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null; } }
async function syncFullQuietly() {
  if (!state.token || silentSyncing) return;
  silentSyncing = true;
  try {
    const [status, devices] = await Promise.all([api.status(state.token), api.devices(state.token)]);
    applyStatus(status); applyDevices(devices);
    if (!state.wifi.dirty) ensureWifiDraft();
    renderIfSafe();
  } catch (error) {
    if (isUnauthorized(error)) handleSessionLost('Your session expired. Connect again.');
  } finally { silentSyncing = false; }
}

// -------------------------------------------------------------- events
function onClick(event) {
  const trigger = event.target.closest('[data-action]');
  if (!trigger || trigger.disabled) return;
  const action = trigger.dataset.action;
  switch (action) {
    case 'toggle-drawer': state.drawerOpen ? closeDrawer() : openDrawer(); break;
    case 'close-drawer': closeDrawer(); break;
    case 'go-dashboard': goDashboard(); break;
    case 'open-panel': openPanel(trigger.dataset.panel); break;
    case 'close-panel': closePanel(); break;
    case 'open-connect': openPanel('connect'); break;
    case 'use-offline': useOffline(); break;
    case 'logout': void performLogout(); break;
    case 'refresh-devices': void refreshDevices(); break;
    case 'refresh-pills': void refreshPills(); break;
    case 'refresh-logs': void loadHotspotLogs(); break;
    case 'allow-device': void actOnDevice(trigger.dataset.mac, 'allow'); break;
    case 'block-device': void actOnDevice(trigger.dataset.mac, 'block'); break;
    case 'speed-test':
    case 'pill-speed': void startSpeedTest(); break;
    case 'pill-devices': openPanel('devices'); break;
    case 'toggle-pill-expand': {
      const id = trigger.dataset.pill; state.pillsExpanded = state.pillsExpanded === id ? null : id; renderIfSafe(); break;
    }
    case 'close-pill-detail': state.pillsExpanded = null; renderIfSafe(); break;
    case 'toggle-pills-settings': state.pillsSettingsOpen = !state.pillsSettingsOpen; renderIfSafe(); break;
    case 'toggle-pill-visibility': {
      const id = trigger.dataset.pill; if (!id) break;
      state.pillsHidden = state.pillsHidden.includes(id) ? state.pillsHidden.filter(x=>x!==id) : [...state.pillsHidden, id];
      persistPrefs(); renderIfSafe(); break;
    }
    case 'hide-pills-row': state.pillsRowHidden = true; state.pillsSettingsOpen = false; persistPrefs(); render(); break;
    case 'show-pills-row': state.pillsRowHidden = false; persistPrefs(); render(); break;
    case 'toggle-wifi-password': toggleWifiPasswordVisibility(); break;
    case 'generate-password': generatePassword(); break;
    case 'copy-password': void copyText(document.getElementById('wifi-password')?.value ?? state.wifi.password, 'Password copied to the clipboard.'); break;
    case 'toggle-password': {
      const input = document.getElementById('login-password'); if (!input) return;
      const show = input.type === 'password'; input.type = show ? 'text' : 'password';
      trigger.innerHTML = icon(show ? 'eye-off':'eye', {size:18}); trigger.setAttribute('aria-label', show?'Hide password':'Show password'); break;
    }
    case 'connect-via-ip': void connectViaIp(); break;
    case 'scan-network': void scanNetwork(); break;
    case 'wifi-scan': void wifiScan(); break;
    case 'close-scan-panel':
      if (trigger.dataset.scan === 'network') state.networkScan.active = false;
      if (trigger.dataset.scan === 'wifi') { state.wifiScan.active = false; state.wifiScan.result = null; state.wifiScan.error = null; }
      render(); break;
    case 'pick-router-ip': pickRouterIp(trigger.dataset.ip); break;
    case 'toggle-saved-password': state.wifiScan.reveal = !state.wifiScan.reveal; renderIfSafe(); break;
    case 'copy-saved-password': void copyText(state.wifiScan?.result?.saved_password || '', 'Saved password copied.'); break;
    case 'open-router-admin-web': openRouterAdminWeb(); break;
    case 'close-sheet': state.confirm = null; renderIfSafe(); break;
    case 'confirm-wifi': void performWifiSave(); break;
    case 'dismiss-toast': dismissToast(Number(trigger.dataset.id)); break;
    case 'set-theme': setTheme(trigger.dataset.theme); break;
    case 'filter-devices': state.deviceFilter = trigger.dataset.filter || 'approved'; renderIfSafe(); break;
    default: break;
  }
}

function onSubmit(event) {
  if (event.target.id === 'connect-form') { event.preventDefault(); void handleConnectSubmit(); }
  else if (event.target.id === 'wifi-form') { event.preventDefault(); handleWifiSubmit(); }
  else if (event.target.id === 'hotspot-form') { event.preventDefault(); void saveHotspotSettings(); }
  else if (event.target.id === 'plan-form') { event.preventDefault(); void savePlanForm(); }
}

function onInput(event) {
  const target = event.target; if (!(target instanceof HTMLElement)) return;
  if (target.closest('#connect-form')) { if (target.getAttribute('aria-invalid')==='true') { target.removeAttribute('aria-invalid'); target.closest('.field')?.classList.remove('has-error'); } return; }
  if (target.closest('#wifi-form')) {
    const map = { 'wifi-ssid24':'ssid24', 'wifi-ssid5':'ssid5', 'wifi-guest-ssid':'guestSsid', 'wifi-password':'password' };
    const key = map[target.id]; if (!key) return;
    state.wifi[key] = target.value; target.removeAttribute('aria-invalid'); markWifiEdited(); if (key==='password') updatePasswordStrengthUI();
  }
}
function onChange(event) {
  const target = event.target; if (!(target instanceof HTMLElement)) return;
  if (target.id === 'pills-auto-refresh') { state.pillsAutoRefresh = Number(target.value); persistPrefs(); startPillsAutoRefresh(); renderIfSafe(); return; }
  if (target.id === 'login-adapter') { syncLoginAdapterUI(); return; }
  if (target.id === 'login-superadmin') {
    const username = document.getElementById('login-username'); const adapter = document.getElementById('login-adapter')?.value;
    if (username && (adapter==='auto'||adapter==='huawei')) username.value = target.checked ? 'telecomadmin' : 'useradmin';
    return;
  }
  if (target.id === 'logout-all') { state.wifi.logoutAll = target.checked; markWifiEdited(); return; }
  if (target.id === 'alerts-toggle') { void handleNotificationsToggle(target.checked); }
}

async function handleNotificationsToggle(checked) {
  let enabled = false;
  if (checked) {
    if (!('Notification' in window)) { pushToast({ type:'error', message:'This browser does not support system notifications.' }); }
    else {
      let permission = Notification.permission;
      if (permission === 'default') { try { permission = await Notification.requestPermission(); } catch { permission = 'denied'; } }
      if (permission === 'granted') { enabled = true; pushToast({ type:'success', message:'Browser alerts enabled.' }); }
      else { pushToast({ type:'error', message:'Notification permission was not granted.' }); }
    }
  } else {
    pushToast({ type:'info', message:'Browser alerts turned off.' });
  }
  state.notifications = enabled; persistPrefs(); render();
}

function syncLoginAdapterUI() {
  const select = document.getElementById('login-adapter'); if (!select) return;
  const adapter = select.value;
  const hint = document.getElementById('login-password-hint');
  const superRow = document.getElementById('superadmin-row');
  const usernameInput = document.getElementById('login-username');
  const submitLabel = document.getElementById('login-submit-label');
  if (superRow) superRow.hidden = !(adapter === 'auto' || adapter === 'huawei');
  if (hint) hint.textContent = adapter === 'mock' ? 'Demo mode ignores the password.' : adapter === 'openwrt' ? 'OpenWrt uses Local Agent ubus/SSH access; password is usually not required.' : 'Saved securely on Android; web uses session only.';
  if (usernameInput) {
    const v = usernameInput.value.trim();
    if (adapter === 'mock' && ['','useradmin','telecomadmin','root'].includes(v)) usernameInput.value = 'demo';
    if (adapter === 'openwrt' && ['','useradmin','telecomadmin','demo'].includes(v)) usernameInput.value = 'root';
    if ((adapter === 'auto' || adapter === 'huawei') && ['demo','root',''].includes(v)) usernameInput.value = 'useradmin';
  }
  if (submitLabel) submitLabel.textContent = adapter === 'mock' ? 'Open Demo Dashboard' : 'Connect Router';
}

function onKeydown(event) {
  if (event.key === 'Escape') {
    if (state.confirm) { state.confirm = null; renderIfSafe(); return; }
    if (state.panel) { closePanel(); return; }
    if (state.drawerOpen) { closeDrawer(); return; }
  }
}
function onFocusOut() {
  if (!pendingRender) return;
  window.setTimeout(() => { if (pendingRender && !isEditing()) { pendingRender = false; render(); } }, 0);
}
function onVisibilityChange() {
  if (document.visibilityState !== 'visible' || !state.token) return;
  if (!ws || ws.readyState === WebSocket.CLOSED) { wsRetryCount = 0; connectWebSocket(); }
  void syncFullQuietly();
}

// pull-to-refresh (simple)
function onTouchStart(e) {
  if (window.scrollY > 0 || state.panel || state.drawerOpen) return;
  const t = e.touches?.[0]; if (!t) return;
  pullStartY = t.clientY;
}
function onTouchMove(e) {
  if (pullStartY === null) return;
  const t = e.touches?.[0]; if (!t) return;
  const dy = t.clientY - pullStartY;
  if (dy > 70 && !state.ptr.refreshing) {
    pullStartY = null;
    void doPullRefresh();
  }
}
function onTouchEnd() { pullStartY = null; }
async function doPullRefresh() {
  if (state.ptr.refreshing) return;
  state.ptr.refreshing = true;
  pushToast({type:'info', message:'Refreshing…', ttl:1200});
  try {
    if (state.token) await Promise.allSettled([refreshDevices({announce:false}), refreshPills({silent:true})]);
  } finally { state.ptr.refreshing = false; }
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });
}
function bindEvents() {
  appEl.addEventListener('click', onClick);
  appEl.addEventListener('submit', onSubmit);
  appEl.addEventListener('input', onInput);
  appEl.addEventListener('change', onChange);
  appEl.addEventListener('focusout', onFocusOut);
  document.addEventListener('keydown', onKeydown);
  document.addEventListener('visibilitychange', onVisibilityChange);
  document.addEventListener('touchstart', onTouchStart, {passive:true});
  document.addEventListener('touchmove', onTouchMove, {passive:true});
  document.addEventListener('touchend', onTouchEnd, {passive:true});
}

// ---------------------------------------------------------------------- init
async function init() {
  applyTheme(state.theme);
  watchSystemTheme();
  bindEvents();
  registerServiceWorker();

  // App ALWAYS opens to dashboard.
  state.screen = 'dashboard';
  render();

  // Restore session in background (never blocks dashboard).
  if (state.token) {
    state.pillsLoading = true;
    await restoreSession();
    state.pillsLoading = false;
    if (!state.token) { /* session invalid, stay on dashboard */ }
    render();
  } else {
    // No token: show dashboard in offline/not-connected state.
    render();
  }
}

void init();
