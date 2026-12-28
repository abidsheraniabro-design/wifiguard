import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

import {
  AppError,
  FirewallError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from './errors.js';
import { DEFAULT_CONFIG } from './config.js';
import { MemoryStore } from './store.js';
import { detectHotspot, PingTtlSampler } from './network/ttl.js';
import { createFirewall } from './network/firewall.js';
import { LocalRunner } from './network/system.js';
import { createAdapter } from './adapters/factory.js';
import { formatUptime, formatUsageBytes, readHostTrafficCounters, UsageTracker } from './usage.js';
import {
  getDefaultGateway,
  normalizeSubnetBase,
  scanSubnet,
  scanWifiNetworks,
} from './network/scan.js';
import {
  normalizeMac,
  validateHotspotAction,
  validateHotspotSettings,
  validateLogin,
  validatePlanSettings,
  validateTelemetry,
  validateWifiUpdate,
} from './validate.js';

const PENDING_STATUS = 'pending';
const ALLOWED_STATUS = 'allowed';
const BLOCKED_STATUS = 'blocked';
const HOTSPOT_STATUS = 'HOTSPOT_SHARING_DETECTED';
const HOTSPOT_BLOCKED_STATUS = 'blocked for hotspot';

const STATUS_ORDER = {
  [HOTSPOT_STATUS]: 0,
  [PENDING_STATUS]: 1,
  [HOTSPOT_BLOCKED_STATUS]: 1,
  [BLOCKED_STATUS]: 2,
  [ALLOWED_STATUS]: 3,
};

const MAC_RE = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/;

function ipKey(ip) {
  return `ip:${ip}`;
}

function ipSortKey(ip) {
  if (typeof ip !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return Number.MAX_SAFE_INTEGER;
  return ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
}

function cleanName(value) {
  if (typeof value !== 'string') return null;
  const name = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
  return name || null;
}

function cleanIp(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed) ? trimmed : '';
}

function newRecord(mac, nowIso) {
  return {
    mac,
    access: PENDING_STATUS,
    first_seen: nowIso,
    last_seen: nowIso,
    name: 'Unknown device',
    ip: '',
    connection: 'LAN',
    pending_notified: false,
    hotspot_detected: false,
    hotspot_override: false,
    hotspot_notified: false,
    hotspot_signature: null,
    hotspot_reasons: [],
    last_ttl: null,
    last_ttl_source: null,
  };
}

function normaliseRecord(rec, mac, nowIso) {
  if (!rec || typeof rec !== 'object') return newRecord(mac, nowIso);
  const base = newRecord(mac, nowIso);
  const merged = { ...base, ...rec, mac };
  if (![PENDING_STATUS, ALLOWED_STATUS, BLOCKED_STATUS].includes(merged.access)) merged.access = PENDING_STATUS;
  if (!Array.isArray(merged.hotspot_reasons)) merged.hotspot_reasons = [];
  merged.first_seen = merged.first_seen ?? nowIso;
  merged.last_seen = merged.last_seen ?? nowIso;
  merged.name = cleanName(merged.name) ?? 'Unknown device';
  merged.ip = cleanIp(merged.ip);
  merged.connection = typeof merged.connection === 'string' && merged.connection ? merged.connection : 'LAN';
  if (!Number.isInteger(merged.last_ttl)) merged.last_ttl = null;
  for (const flag of ['pending_notified', 'hotspot_detected', 'hotspot_override', 'hotspot_notified']) {
    merged[flag] = Boolean(merged[flag]);
  }
  return merged;
}

/**
 * Core state machine for WiFiGuard.
 *
 * Zero-trust policy: every known device starts `pending` and is kept off the
 * internet until the owner allows it. Hotspot sharing is detected from TTL or
 * multiple fingerprints, latched until the owner overrides it, and enforced by
 * the same MAC block list as pending/blocked devices.
 */
export class WiFiGuardService extends EventEmitter {
  constructor({
    config = {},
    store = null,
    adapterFactory = null,
    firewall = null,
    ttlSampler,
    pollIntervalMs,
    usageTracker = null,
    scanner = null,
    hostTrafficReader = null,
  } = {}) {
    super();
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.store = store ?? new MemoryStore();
    this.adapterFactory =
      adapterFactory ?? ((options) => createAdapter({ ...options, config: this.config }));
    this._injectedFirewall = Boolean(firewall);
    this.firewall = firewall;
    this.pollIntervalMs = pollIntervalMs === undefined ? this.config.pollIntervalMs : pollIntervalMs;
    this.ttlSampler =
      ttlSampler === undefined
        ? new PingTtlSampler({
            runner: this.config.ttlRunner ?? new LocalRunner(),
            timeoutMs: this.config.pingTimeoutMs ?? 1600,
          })
        : ttlSampler;

    this.token = null;
    this.adapter = null;
    this.adapterKind = null;
    this.routerKey = null;
    this.credentials = null;
    this.info = { model: null, firmware: null, uptime_s: null, demo: false };
    this.policy = { devices: {}, updated_at: null };
    this.hardware = new Map();
    this.telemetry = new Map();
    this.wifi = null;
    this.wifiError = null;
    this.enforcement = {
      driver: null,
      live: false,
      applied: false,
      blocked_macs: [],
      last_applied_at: null,
      error: null,
    };
    this.lastSyncAt = null;
    this.syncError = null;
    this.timer = null;
    this._lock = Promise.resolve();
    this._storeLoaded = false;

    // Usage / plan / info-pills state
    this.usageTracker = usageTracker ?? new UsageTracker({ filePath: this.config.usageFile ?? null });
    this.scanner = scanner ?? { scanWifiNetworks, scanSubnet, getDefaultGateway };
    this.hostTrafficReader = hostTrafficReader ?? readHostTrafficCounters;
    this._usageLoaded = false;
    this._pillsRefresh = null;
    this.pills = null;
    this.pillsError = null;
    this.planSettings = { name: null, quota_gb: null, quota_bytes: null };

    // Hotspot-sharing control (per router, persisted).
    this.hotspotSettings = this.#defaultHotspotSettings();
    this.hotspotLogs = [];
  }

  #defaultHotspotSettings() {
    return {
      enabled: true,
      block_mode: 'auto_block', // auto_block | ask_first | log_only
      block_duration: 'permanent',
      ttl_threshold: 63,
      rules: { ttl: true, nat: true, fingerprint: true, hostname: true },
      notifications: { push: true, sound: false, vibration: false },
      whitelist: [],
    };
  }

  #normalizeHotspotSettings(raw = {}) {
    const d = this.#defaultHotspotSettings();
    const merged = { ...d, ...(raw && typeof raw === 'object' ? raw : {}) };
    merged.rules = { ...d.rules, ...(merged.rules ?? {}) };
    merged.notifications = { ...d.notifications, ...(merged.notifications ?? {}) };
    merged.whitelist = Array.isArray(merged.whitelist) ? [...new Set(merged.whitelist.map((m) => { try { return normalizeMac(m); } catch { return null; } }).filter(Boolean))] : [];
    merged.ttl_threshold = Number.isInteger(Number(merged.ttl_threshold)) ? Number(merged.ttl_threshold) : 63;
    if (!['auto_block', 'ask_first', 'log_only'].includes(merged.block_mode)) merged.block_mode = 'auto_block';
    if (!['permanent', '1h', '6h', '24h'].includes(merged.block_duration)) merged.block_duration = 'permanent';
    merged.enabled = Boolean(merged.enabled);
    return merged;
  }

  async #loadHotspotState() {
    if (typeof this.store.getHotspot !== 'function') {
      this.hotspotSettings = this.#defaultHotspotSettings();
      this.hotspotLogs = [];
      return;
    }
    const bucket = this.store.getHotspot(this.routerKey);
    this.hotspotSettings = this.#normalizeHotspotSettings(bucket?.settings ?? {});
    this.hotspotLogs = Array.isArray(bucket?.logs) ? bucket.logs.slice(-200) : [];
  }

  async #persistHotspotState() {
    if (typeof this.store.saveHotspot !== 'function') return;
    await this.store.saveHotspot(this.routerKey, { settings: this.hotspotSettings, logs: this.hotspotLogs });
  }

  async #logHotspotEvent(entry) {
    const item = {
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      at: new Date().toISOString(),
      router_key: this.routerKey,
      ...entry,
    };
    this.hotspotLogs = [...(this.hotspotLogs ?? []), item].slice(-500);
    try {
      if (typeof this.store.appendHotspotLog === 'function') {
        await this.store.appendHotspotLog(this.routerKey, item);
      } else {
        await this.#persistHotspotState();
      }
    } catch {
      /* logging must not break enforcement */
    }
    this.#emitEvent({ type: 'hotspot_log', entry: item });
    return item;
  }

  getCapabilities() {
    const firewall = this.enforcement ?? {};
    const adapter = this.adapterKind ?? 'none';
    const live = Boolean(firewall.live);
    const driver = firewall.driver ?? 'simulated';
    const supported = this.adapter?.supportedOperations?.() ?? ['monitor'];
    const hotspotBlock =
      live && (driver === 'iptables' || driver === 'nftables')
        ? 'full'
        : adapter === 'huawei'
          ? 'limited'
          : adapter === 'openwrt'
            ? 'limited'
            : live
              ? 'full'
              : 'limited';
    return {
      adapter,
      router_connected: Boolean(this.adapter && this.token),
      router_model: this.info?.model ?? null,
      monitor: true,
      wifi_update: supported.includes('wifi_update'),
      device_control: supported.includes('device_control') || live,
      hotspot_block: hotspotBlock,
      enforcement: { driver, live, applied: Boolean(firewall.applied) },
      notes:
        hotspotBlock === 'full'
          ? ['Hotspot sharing is enforced by the Local Agent firewall (TTL/MAC rules).']
          : adapter === 'huawei'
            ? ['Huawei HS8145C5 has limited native hotspot blocking. MAC/access-control may be available, but full TTL/NAT enforcement requires running WiFiGuard as the gateway or using Bridge Mode + OpenWrt.']
            : ['Hotspot detection is active, but live firewall enforcement is limited in the current mode.'],
    };
  }

  async getHotspotSettings() {
    this.#requireSession();
    return { settings: this.hotspotSettings, capabilities: this.getCapabilities() };
  }

  async setHotspotSettings(input) {
    const settings = validateHotspotSettings(input);
    return this.#withLock(async () => {
      this.#requireSession();
      await this.#ensureStoreLoaded();
      this.hotspotSettings = this.#normalizeHotspotSettings({ ...this.hotspotSettings, ...settings, rules: { ...this.hotspotSettings.rules, ...(settings.rules ?? {}) }, notifications: { ...this.hotspotSettings.notifications, ...(settings.notifications ?? {}) } });
      await this.#persistHotspotState();
      this.#emitEvent({ type: 'hotspot_settings_updated', settings: this.hotspotSettings });
      await this.refresh();
      return { ok: true, settings: this.hotspotSettings, capabilities: this.getCapabilities() };
    });
  }

  async getHotspotLogs({ limit = 100 } = {}) {
    this.#requireSession();
    const lim = Math.max(1, Math.min(500, Number(limit) || 100));
    return { logs: [...(this.hotspotLogs ?? [])].slice(-lim).reverse(), total: (this.hotspotLogs ?? []).length };
  }

  async allowHotspotSharing(mac, body = {}) {
    const { duration } = validateHotspotAction(body);
    return this.#withLock(async () => {
      this.#requireSession();
      const normalized = normalizeMac(mac);
      const known = this.devices.get(normalized);
      if (!known) throw new NotFoundError(`Device ${normalized} is not currently known to the router.`);
      await this.#ensureStoreLoaded();
      // Whitelist for future detections and allow the device now.
      const wl = new Set(this.hotspotSettings.whitelist ?? []);
      wl.add(normalized);
      this.hotspotSettings.whitelist = [...wl];
      await this.#persistHotspotState();
      const result = await this.allowDevice(normalized);
      await this.#logHotspotEvent({ action: 'allow_sharing', mac: normalized, name: known.name ?? normalized, duration: duration ?? 'permanent', reason: 'owner_allow_sharing' });
      return { ...result, hotspot: { whitelisted: true, duration: duration ?? 'permanent' } };
    });
  }

  async denyHotspotSharing(mac, body = {}) {
    const { duration } = validateHotspotAction(body);
    return this.#withLock(async () => {
      this.#requireSession();
      const normalized = normalizeMac(mac);
      const known = this.devices.get(normalized);
      if (!known) throw new NotFoundError(`Device ${normalized} is not currently known to the router.`);
      const wl = new Set(this.hotspotSettings.whitelist ?? []);
      wl.delete(normalized);
      this.hotspotSettings.whitelist = [...wl];
      await this.#persistHotspotState();
      const result = await this.blockDevice(normalized);
      await this.#logHotspotEvent({ action: 'deny_sharing', mac: normalized, name: known.name ?? normalized, duration: duration ?? this.hotspotSettings.block_duration ?? 'permanent', reason: 'owner_deny_sharing' });
      return { ...result, hotspot: { whitelisted: false, duration: duration ?? this.hotspotSettings.block_duration ?? 'permanent' } };
    });
  }

  async runSpeedTest() {
    // Server-side probe (useful for Android WebView / diagnostics). The PWA also
    // runs the Cloudflare speed test client-side.
    const started = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const safeFetch = async (url, options = {}) => {
      const res = await fetch(url, { ...options, signal: controller.signal, cache: 'no-store' });
      await res.arrayBuffer().catch(() => null);
      return res;
    };
    try {
      const pingSamples = [];
      for (let i = 0; i < 3; i += 1) {
        const t0 = performance.now();
        await safeFetch('https://speed.cloudflare.com/__down?bytes=1000', { method: 'GET' });
        pingSamples.push(performance.now() - t0);
      }
      const pingMs = Math.round(Math.min(...pingSamples));

      const dlBytes = 5_000_000;
      const dl0 = performance.now();
      await safeFetch(`https://speed.cloudflare.com/__down?bytes=${dlBytes}`, { method: 'GET' });
      const dlSec = Math.max(0.001, (performance.now() - dl0) / 1000);
      const downloadMbps = Math.round(((dlBytes * 8) / dlSec / 1_000_000) * 10) / 10;

      const ulBytes = 1_000_000;
      const ul0 = performance.now();
      await safeFetch('https://speed.cloudflare.com/__up', { method: 'POST', body: new Uint8Array(ulBytes), headers: { 'content-type': 'application/octet-stream' } });
      const ulSec = Math.max(0.001, (performance.now() - ul0) / 1000);
      const uploadMbps = Math.round(((ulBytes * 8) / ulSec / 1_000_000) * 10) / 10;

      return {
        ok: true,
        source: 'cloudflare',
        ping_ms: pingMs,
        download_mbps: downloadMbps,
        upload_mbps: uploadMbps,
        tested_at: new Date().toISOString(),
        duration_ms: Date.now() - started,
      };
    } catch (error) {
      return {
        ok: false,
        source: 'cloudflare',
        ping_ms: null,
        download_mbps: null,
        upload_mbps: null,
        tested_at: new Date().toISOString(),
        duration_ms: Date.now() - started,
        error: error?.name === 'AbortError' ? 'Speed test timed out.' : (error?.message ?? 'Speed test failed.'),
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  // ------------------------------------------------------- pills / usage / scan

  async #ensureUsageLoaded() {
    if (this._usageLoaded) return;
    if (typeof this.usageTracker?.load === 'function') await this.usageTracker.load();
    this._usageLoaded = true;
  }

  #normalizeRouterPlan(raw, usage = null) {
    if (!raw || typeof raw !== 'object') return null;
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) return null;
    let quotaBytes = Number.isFinite(Number(raw.quota_bytes)) && Number(raw.quota_bytes) > 0 ? Math.floor(Number(raw.quota_bytes)) : null;
    if (quotaBytes === null && Number.isFinite(Number(raw.quota_gb)) && Number(raw.quota_gb) > 0) {
      quotaBytes = Math.round(Number(raw.quota_gb) * 1024 * 1024 * 1024);
    }
    const used = usage?.month_bytes ?? null;
    return {
      name: name.slice(0, 80),
      quota_bytes: quotaBytes,
      quota_gb: quotaBytes === null ? null : Math.round((quotaBytes / 1024 ** 3) * 100) / 100,
      source: raw.source === 'manual' ? 'manual' : 'router',
      detail: typeof raw.detail === 'string' ? raw.detail.slice(0, 160) : 'Reported by router',
      used_bytes: used,
      percent_used: quotaBytes && used !== null ? Math.min(9999, Math.round((used / quotaBytes) * 1000) / 10) : null,
    };
  }

  #manualPlan(usage = null) {
    const s = this.planSettings ?? {};
    const name = typeof s.name === 'string' && s.name.trim() ? s.name.trim() : null;
    const hasQuota = Number.isFinite(Number(s.quota_bytes)) && Number(s.quota_bytes) > 0;
    if (!name && !hasQuota) return null;
    const quotaBytes = hasQuota ? Math.floor(Number(s.quota_bytes)) : null;
    const used = usage?.month_bytes ?? null;
    return {
      name: name ?? 'Custom plan',
      quota_bytes: quotaBytes,
      quota_gb: quotaBytes === null ? null : Math.round((quotaBytes / 1024 ** 3) * 100) / 100,
      source: 'manual',
      detail: 'Set in WiFiGuard → Bundle & plan',
      used_bytes: used,
      percent_used: quotaBytes && used !== null ? Math.min(9999, Math.round((used / quotaBytes) * 1000) / 10) : null,
    };
  }

  #defaultPlanConfigPlan() {
    // Env-provided defaults behave like a pre-filled manual plan.
    const name = typeof this.config.defaultPlanName === 'string' && this.config.defaultPlanName.trim() ? this.config.defaultPlanName.trim().slice(0, 80) : null;
    const quotaGb = Number.isFinite(Number(this.config.defaultPlanQuotaGb)) && Number(this.config.defaultPlanQuotaGb) > 0 ? Number(this.config.defaultPlanQuotaGb) : null;
    if (!name && quotaGb === null) return null;
    return { name, quota_gb: quotaGb, quota_bytes: quotaGb === null ? null : Math.round(quotaGb * 1024 * 1024 * 1024) };
  }

  async #resolvePlan(usage = null) {
    let routerPlan = null;
    try {
      if (typeof this.adapter?.getPlan === 'function') routerPlan = this.#normalizeRouterPlan(await this.adapter.getPlan(), usage);
    } catch {
      routerPlan = null;
    }
    if (routerPlan) return routerPlan;
    const manual = this.#manualPlan(usage);
    if (manual) return manual;
    const configured = this.#defaultPlanConfigPlan();
    if (configured) {
      const stored = { name: configured.name ?? 'Custom plan', quota_gb: configured.quota_gb, quota_bytes: configured.quota_bytes };
      this.planSettings = { ...this.planSettings, ...stored };
      return this.#manualPlan(usage);
    }
    return {
      name: 'Unknown Bundle',
      quota_bytes: null,
      quota_gb: null,
      source: 'default',
      detail: 'No bundle reported by the router. Set your plan in More → Bundle & plan.',
      used_bytes: usage?.month_bytes ?? null,
      percent_used: null,
    };
  }

  #bandsFromWifi() {
    const bands = [];
    const wifi = this.wifi ?? { primary: {}, guest: null };
    for (const name of ['2.4G', '5G']) {
      const item = wifi.primary?.[name];
      if (item) bands.push({ name, ssid: item.ssid ?? '', enabled: item.enabled !== false, guest: false });
    }
    if (wifi.guest) bands.push({ name: 'Guest', ssid: wifi.guest.ssid ?? '', enabled: wifi.guest.enabled !== false, guest: true });
    return bands;
  }

  async #resolveNetwork() {
    let raw = null;
    let networkError = null;
    try {
      if (typeof this.adapter?.getNetworkInfo === 'function') raw = await this.adapter.getNetworkInfo();
    } catch (error) {
      networkError = error?.message ?? 'Could not read WAN status from the router.';
    }
    const wanRaw = raw?.wan && typeof raw.wan === 'object' ? raw.wan : {};
    const battery = Number.isFinite(Number(wanRaw.uptime_s)) ? Number(wanRaw.uptime_s) : null;
    const wan = {
      connected: wanRaw.connected === true,
      ip: typeof wanRaw.ip === 'string' ? wanRaw.ip : null,
      gateway: typeof wanRaw.gateway === 'string' ? wanRaw.gateway : null,
      protocol: typeof wanRaw.protocol === 'string' ? wanRaw.protocol : null,
      dns: Array.isArray(wanRaw.dns) ? wanRaw.dns.filter((v) => typeof v === 'string').slice(0, 4) : [],
      uptime_s: battery,
      interface: typeof wanRaw.interface === 'string' ? wanRaw.interface : null,
    };
    const routerBands = Array.isArray(raw?.bands)
      ? raw.bands
          .filter((b) => b && typeof b.ssid === 'string' && b.ssid)
          .map((b) => ({
            name: String(b.name ?? 'WiFi').slice(0, 20),
            ssid: b.ssid,
            enabled: b.enabled !== false,
            guest: Boolean(b.guest),
            clients: Number.isFinite(Number(b.clients)) ? Number(b.clients) : null,
          }))
      : [];
    const bands = routerBands.length ? routerBands : this.#bandsFromWifi();
    const counts = this.#counts();
    const active =
      typeof raw?.active_network === 'string' && raw.active_network.trim()
        ? raw.active_network.trim()
        : wan.connected
          ? `${wan.protocol ?? 'WAN'} connected`
          : 'WAN disconnected';
    return {
      wan,
      bands,
      connected_clients: counts.online,
      router_reported_clients: Number.isFinite(Number(raw?.connected_clients)) ? Number(raw.connected_clients) : null,
      service: typeof raw?.service === 'string' ? raw.service : null,
      active_network: active.slice(0, 80),
      error: networkError,
    };
  }

  async #sampleUsage() {
    await this.#ensureUsageLoaded();
    let traffic = null;
    let sourceError = null;
    try {
      if (typeof this.adapter?.getTraffic === 'function') traffic = await this.adapter.getTraffic();
    } catch (error) {
      sourceError = error?.message ?? 'Reading router traffic counters failed.';
    }
    const valid = (value) =>
      value && Number.isFinite(Number(value.rx_bytes)) && Number.isFinite(Number(value.tx_bytes)) && Number(value.rx_bytes) >= 0 && Number(value.tx_bytes) >= 0;
    let usedHostFallback = false;
    if (!valid(traffic) && this.config.hostTrafficFallback !== false) {
      traffic = await this.hostTrafficReader({ ifName: this.config.trafficInterface ?? null });
      usedHostFallback = Boolean(traffic);
    }
    let snapshot;
    try {
      snapshot = await this.usageTracker.record(this.routerKey, { traffic: valid(traffic) ? traffic : null });
    } catch (error) {
      sourceError = sourceError ?? error?.message ?? 'Could not update usage statistics.';
      try {
        snapshot = await this.usageTracker.getSnapshot(this.routerKey);
      } catch {
        snapshot = {
          day_bytes: 0,
          month_bytes: 0,
          session_bytes: 0,
          source: 'unavailable',
          estimated: false,
          available: false,
          last_sample_at: null,
          formatted: { today: '0 MB', month: '0 MB', session: '0 MB' },
          day: null,
          month: null,
        };
      }
    }
    return {
      ...snapshot,
      estimated: Boolean(snapshot.estimated || usedHostFallback),
      host_fallback: usedHostFallback,
      source_error: sourceError,
      note:
        !snapshot.available
          ? 'Traffic counters are unavailable on this router and on the Local Agent host.'
          : snapshot.estimated || usedHostFallback
            ? 'Estimated from Local Agent host counters (/proc/net/dev) because the router exposes no WAN counters.'
            : 'Measured from router WAN counters; daily and monthly totals are tracked by the Local Agent.',
    };
  }

  async #collectPills() {
    if (!this.adapter || !this.token) throw new UnauthorizedError('You are not signed in. Sign in to your router first.');
    const updatedAt = new Date().toISOString();

    const usageResult = await this.#sampleUsage().then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    );
    let usage;
    if (usageResult.ok) {
      usage = usageResult.value;
    } else {
      let snapshot;
      try {
        snapshot = await this.usageTracker.getSnapshot(this.routerKey);
      } catch {
        snapshot = null;
      }
      usage = {
        ...(snapshot ?? { day_bytes: 0, month_bytes: 0, session_bytes: 0, source: 'unavailable', estimated: false, available: false, formatted: { today: '0 MB', month: '0 MB', session: '0 MB' } }),
        estimated: Boolean(snapshot?.estimated),
        host_fallback: false,
        source_error: usageResult.error?.message ?? 'Usage sample failed.',
        note: 'Usage counters are temporarily unavailable.',
      };
    }

    const [plan, network] = await Promise.all([this.#resolvePlan(usage), this.#resolveNetwork()]);
    const counts = this.#counts();
    const today = usage.formatted?.today ?? formatUsageBytes(usage.day_bytes);
    const month = usage.formatted?.month ?? formatUsageBytes(usage.month_bytes);
    const session = usage.formatted?.session ?? formatUsageBytes(usage.session_bytes);
    const usageAvailable = Boolean(usage.available);
    const uptimeSeconds = Number.isFinite(Number(network.wan.uptime_s)) ? Number(network.wan.uptime_s) : Number.isFinite(Number(this.info.uptime_s)) ? Number(this.info.uptime_s) : null;

    const bundleDetail = [];
    if (plan.quota_bytes) bundleDetail.push(`${formatUsageBytes(plan.quota_bytes)} plan`);
    if (plan.quota_bytes && plan.percent_used !== null) bundleDetail.push(`${plan.percent_used}% of quota used this month`);
    if (plan.source === 'manual') bundleDetail.push('Manual plan');
    else if (plan.source === 'router') bundleDetail.push('From router');
    else bundleDetail.push('Not reported by router');

    const networkDetail = [];
    if (network.wan.protocol) networkDetail.push(network.wan.protocol);
    if (network.wan.ip) networkDetail.push(network.wan.ip);
    if (network.bands.length) networkDetail.push(network.bands.map((b) => b.ssid).filter(Boolean).join(' · '));

    const pills = [
      {
        id: 'bundle',
        label: 'Active Bundle',
        short_label: 'Bundle',
        icon: 'bundle',
        value: plan.name,
        detail: bundleDetail.join(' · '),
        available: true,
        source: plan.source,
        expandable: true,
        metrics: [
          { label: 'Plan', value: plan.name },
          { label: 'Quota', value: plan.quota_bytes ? formatUsageBytes(plan.quota_bytes) : 'Not set' },
          { label: 'Used this month', value: usageAvailable ? month : 'Unavailable' },
          { label: 'Source', value: plan.source === 'router' ? 'Router (WAN / TR-069)' : plan.source === 'manual' ? 'Manual app setting' : 'Fallback' },
        ],
        note: plan.detail,
      },
      {
        id: 'network',
        label: 'Active Network',
        short_label: 'Network',
        icon: 'wifi',
        value: network.wan.connected ? 'WAN Connected' : 'WAN Disconnected',
        detail: networkDetail.join(' · ') || network.active_network,
        available: true,
        source: network.error ? 'error' : 'router',
        expandable: true,
        metrics: [
          { label: 'Status', value: network.wan.connected ? 'Connected' : 'Disconnected' },
          { label: 'Protocol', value: network.wan.protocol ?? 'Unknown' },
          { label: 'WAN IP', value: network.wan.ip ?? 'Unavailable' },
          { label: 'Bands', value: network.bands.length ? network.bands.map((b) => `${b.name}: ${b.ssid}`).join(', ') : 'Unavailable' },
        ],
        note: network.error ? `Router WAN info unavailable: ${network.error}` : network.active_network,
      },
      {
        id: 'data',
        label: 'Data Used',
        short_label: 'Data',
        icon: 'data',
        value: usageAvailable ? today : 'Unavailable',
        detail: usageAvailable
          ? `Today · This Month ${month} · Session ${session}${usage.estimated ? ' · Estimated' : ''}`
          : 'No traffic counters available · Estimated unavailable',
        available: usageAvailable,
        estimated: Boolean(usage.estimated),
        source: usage.source,
        expandable: true,
        metrics: [
          { label: 'Today', value: usageAvailable ? today : 'Unavailable' },
          { label: 'This Month', value: usageAvailable ? month : 'Unavailable' },
          { label: 'Session', value: usageAvailable ? session : 'Unavailable' },
        ],
        note: usage.note,
        source_error: usage.source_error ?? null,
      },
      {
        id: 'wan_ip',
        label: 'WAN IP',
        short_label: 'WAN IP',
        icon: 'globe',
        value: network.wan.ip ?? 'Unavailable',
        detail: network.wan.protocol ? `${network.wan.protocol}${network.wan.gateway ? ` · Gateway ${network.wan.gateway}` : ''}` : 'Not reported by router',
        available: Boolean(network.wan.ip),
        source: 'router',
        expandable: true,
        metrics: [
          { label: 'WAN IP', value: network.wan.ip ?? 'Unavailable' },
          { label: 'Gateway', value: network.wan.gateway ?? 'Unavailable' },
          { label: 'DNS', value: network.wan.dns.length ? network.wan.dns.join(', ') : 'Unavailable' },
          { label: 'Interface', value: network.wan.interface ?? '—' },
        ],
        note: 'Public WAN address reported by the router.',
      },
      {
        id: 'uptime',
        label: 'Uptime',
        short_label: 'Uptime',
        icon: 'clock',
        value: uptimeSeconds !== null ? formatUptime(uptimeSeconds) : 'Unavailable',
        detail: uptimeSeconds !== null ? 'Router uptime' : 'Not reported by router',
        available: uptimeSeconds !== null,
        source: 'router',
        expandable: false,
        metrics: [{ label: 'Uptime', value: uptimeSeconds !== null ? formatUptime(uptimeSeconds) : 'Unavailable' }],
        note: 'Time since the router last booted.',
      },
      {
        id: 'clients',
        label: 'Connected Devices',
        short_label: 'Devices',
        icon: 'devices',
        value: `${counts.online} online`,
        detail: `${counts.total} known · ${counts.pending + counts.hotspot} need review`,
        available: true,
        source: 'leases',
        expandable: true,
        metrics: [
          { label: 'Online', value: String(counts.online) },
          { label: 'Known', value: String(counts.total) },
          { label: 'Pending / hotspot', value: String(counts.pending + counts.hotspot) },
          { label: 'Blocked', value: String(counts.blocked) },
        ],
        note: 'Counted from the router DHCP lease and ARP list.',
      },
    ];

    return {
      updated_at: updatedAt,
      router: {
        ip: this.credentials?.ip ?? null,
        adapter: this.adapterKind,
        model: this.info.model,
        demo: Boolean(this.info.demo || this.adapterKind === 'mock'),
      },
      bundle: plan,
      network,
      usage,
      counts,
      pills,
    };
  }

  /** Refresh every dashboard info pill (plan, network, usage, WAN IP, uptime, devices). */
  async refreshPills({ emit = false } = {}) {
    if (!this.adapter || !this.token) throw new UnauthorizedError('You are not signed in. Sign in to your router first.');
    if (this._pillsRefresh) return this._pillsRefresh;
    const adapterAtStart = this.adapter;
    const run = (async () => {
      const payload = await this.#collectPills();
      if (this.adapter !== adapterAtStart || !this.token) {
        throw new UnauthorizedError('Your session ended. Sign in again.');
      }
      this.pills = payload;
      this.pillsError = null;
      if (emit) this.#emitEvent({ type: 'pills_updated', ...payload });
      return payload;
    })();
    this._pillsRefresh = run;
    try {
      return await run;
    } catch (error) {
      this.pillsError = error?.message ?? 'Could not refresh info pills.';
      throw error;
    } finally {
      if (this._pillsRefresh === run) this._pillsRefresh = null;
    }
  }

  async getPills() {
    this.#requireSession();
    return this.refreshPills({ emit: false });
  }

  /** Configure the manual bundle/plan fallback used when the router reports none. */
  async setPlanSettings(input) {
    const settings = validatePlanSettings(input);
    return this.#withLock(async () => {
      this.#requireSession();
      await this.#ensureStoreLoaded();
      this.planSettings = { name: settings.name, quota_gb: settings.quota_gb, quota_bytes: settings.quota_bytes };
      if (typeof this.store.saveSettings === 'function') {
        await this.store.saveSettings(this.routerKey, { plan: this.planSettings });
      }
      this.#emitEvent({ type: 'plan_updated', plan: this.planSettings });
      let pills = null;
      try {
        pills = await this.refreshPills({ emit: false });
      } catch {
        pills = null;
      }
      return { ok: true, plan: this.#manualPlan(pills?.usage ?? null), plan_settings: this.planSettings, pills };
    });
  }

  // Scanner endpoints work before sign-in so the login screen can find a router
  // or phone gateway. Saved-password lookup is only attempted when the caller
  // is authenticated AND the config allows it, and only for the connected SSID.
  async scanWifi({ includeSavedPassword = false } = {}) {
    const runner = this.config.wifiScanRunner ?? new LocalRunner();
    const result = await this.scanner.scanWifiNetworks({
      runner,
      timeoutMs: this.config.wifiScanTimeoutMs ?? 7000,
      includeSavedPassword: Boolean(includeSavedPassword && this.config.allowSavedWifiPassword),
    });
    return result;
  }

  async scanRouters({ base = '192.168.100', port = 80 } = {}) {
    const prefix = normalizeSubnetBase(base);
    const numericPort = Number(port);
    const safePort = Number.isInteger(numericPort) && numericPort > 0 && numericPort <= 65535 ? numericPort : 80;
    return this.scanner.scanSubnet({ base: prefix, port: safePort });
  }

  async getGateway() {
    return this.scanner.getDefaultGateway();
  }

  // ---------------------------------------------------------------- locking

  async #withLock(fn) {
    const previous = this._lock;
    let release;
    this._lock = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  #requireSession() {
    if (!this.adapter || !this.token) {
      throw new UnauthorizedError('You are not signed in. Sign in to your router first.');
    }
  }

  #emitEvent(payload) {
    const event = { ...payload, at: new Date().toISOString() };
    if (event.type) {
      this.emit('event', event);
      this.emit(event.type, event);
    }
  }

  async #ensureStoreLoaded() {
    if (this._storeLoaded) return;
    await this.store.load();
    this._storeLoaded = true;
  }

  async #savePolicy() {
    this.policy.updated_at = new Date().toISOString();
    await this.store.saveRouter(this.routerKey, this.policy);
  }

  // ----------------------------------------------------------- view helpers

  #rec(mac) {
    const nowIso = new Date().toISOString();
    const existing = this.policy.devices[mac];
    if (!existing) {
      const created = newRecord(mac, nowIso);
      this.policy.devices[mac] = created;
      return created;
    }
    // Keep object identity (callers may hold the record) while applying schema defaults.
    const normalised = normaliseRecord(existing, mac, nowIso);
    for (const [key, value] of Object.entries(normalised)) existing[key] = value;
    return existing;
  }

  #buildDevice(mac) {
    const rec = this.#rec(mac);
    const hw = this.hardware.get(mac) ?? { online: false, connected_minutes: null };
    const online = Boolean(hw.online);
    const hs = this.hotspotSettings ?? this.#defaultHotspotSettings();
    const alertActive = rec.hotspot_detected && !rec.hotspot_override && hs.block_mode !== 'log_only';

    let status;
    let reasons = [];
    let blockedReason = null;
    if (alertActive) {
      reasons = [...(rec.hotspot_reasons ?? [])];
      if (rec.access === BLOCKED_STATUS) {
        status = HOTSPOT_BLOCKED_STATUS;
        blockedReason = `Blocked by owner; hotspot sharing still detected: ${reasons.join('; ') || 'suspicious traffic'}`;
      } else {
        status = HOTSPOT_STATUS;
        blockedReason = `Auto-blocked for hotspot sharing: ${reasons.join('; ') || 'suspicious traffic'}`;
      }
    } else if (rec.access === ALLOWED_STATUS) {
      status = ALLOWED_STATUS;
    } else if (rec.access === BLOCKED_STATUS) {
      status = BLOCKED_STATUS;
      blockedReason = 'Blocked by owner';
    } else {
      status = PENDING_STATUS;
      blockedReason = 'Not approved yet — new devices stay blocked until you tap Allow.';
    }

    const connectedMinutes = online && Number.isFinite(hw.connected_minutes) ? hw.connected_minutes : null;
    const connectedSince =
      connectedMinutes !== null ? new Date(Date.now() - connectedMinutes * 60_000).toISOString() : null;

    return {
      mac,
      name: rec.name,
      ip: rec.ip,
      connection: rec.connection,
      online,
      ttl: rec.last_ttl,
      ttl_source: rec.last_ttl_source,
      connected_minutes: connectedMinutes,
      connected_since: connectedSince,
      status,
      access: rec.access,
      hotspot_detected: Boolean(rec.hotspot_detected),
      hotspot_override: Boolean(rec.hotspot_override),
      reasons,
      blocked_reason: blockedReason,
      first_seen: rec.first_seen,
    };
  }

  #sortDevices(devices) {
    return devices.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      const order = (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9);
      if (order !== 0) return order;
      const ipOrder = ipSortKey(a.ip) - ipSortKey(b.ip);
      if (ipOrder !== 0) return ipOrder;
      return a.mac.localeCompare(b.mac);
    });
  }

  #listDevices() {
    return this.#sortDevices(Object.keys(this.policy.devices).map((mac) => this.#buildDevice(mac)));
  }

  #counts(devices = this.#listDevices()) {
    const counts = { total: devices.length, online: 0, allowed: 0, pending: 0, blocked: 0, hotspot: 0 };
    for (const device of devices) {
      if (device.online) counts.online += 1;
      if (device.status === ALLOWED_STATUS) counts.allowed += 1;
      else if (device.status === PENDING_STATUS) counts.pending += 1;
      else if (device.status === BLOCKED_STATUS || device.status === HOTSPOT_BLOCKED_STATUS) counts.blocked += 1;
      else if (device.status === HOTSPOT_STATUS) counts.hotspot += 1;
    }
    return counts;
  }

  #blockedMacs() {
    return this.#listDevices()
      .filter((device) => device.status !== ALLOWED_STATUS)
      .map((device) => device.mac)
      .sort();
  }

  #devicesPayload() {
    const devices = this.#listDevices();
    return {
      devices,
      counts: this.#counts(devices),
      last_sync_at: this.lastSyncAt,
      sync_error: this.syncError,
    };
  }

  // -------------------------------------------------------------- telemetry

  #telemetryEntry(key) {
    let entry = this.telemetry.get(key);
    if (!entry) {
      entry = { ttl: null, ttl_source: null, userAgents: [], fingerprints: [] };
      this.telemetry.set(key, entry);
    }
    return entry;
  }

  #evidenceFor(mac, ip) {
    const entries = [];
    if (this.telemetry.has(mac)) entries.push(this.telemetry.get(mac));
    if (ip && this.telemetry.has(ipKey(ip))) entries.push(this.telemetry.get(ipKey(ip)));
    if (!entries.length) return null;
    const result = { ttls: [], userAgents: [], fingerprints: [] };
    for (const entry of entries) {
      if (Number.isInteger(entry.ttl)) result.ttls.push({ ttl: entry.ttl, source: entry.ttl_source ?? 'telemetry' });
      for (const ua of entry.userAgents ?? []) if (!result.userAgents.includes(ua)) result.userAgents.push(ua);
      for (const fp of entry.fingerprints ?? []) if (!result.fingerprints.includes(fp)) result.fingerprints.push(fp);
    }
    return result;
  }

  // ------------------------------------------------------------------ merge

  #mergeDevices(rawDevices, ttlMap, { deliver = true } = {}) {
    const nowIso = new Date().toISOString();
    const rawByMac = new Map();
    for (const raw of rawDevices ?? []) {
      if (!raw || typeof raw !== 'object') continue;
      let mac;
      try {
        mac = normalizeMac(String(raw.mac ?? ''));
      } catch {
        continue;
      }
      if (mac === '00:00:00:00:00:00' || !MAC_RE.test(mac)) continue;
      rawByMac.set(mac, raw);
    }

    const knownMacs = new Set([...Object.keys(this.policy.devices), ...rawByMac.keys()]);
    const newHardware = new Map();
    const eventsToEmit = [];

    for (const mac of knownMacs) {
      const rec = this.#rec(mac);
      const raw = rawByMac.get(mac);
      if (!raw) {
        newHardware.set(mac, { online: false, connected_minutes: null });
        continue;
      }

      const name = cleanName(raw.name);
      if (name) rec.name = name;
      const ip = cleanIp(raw.ip);
      if (ip) rec.ip = ip;
      if (typeof raw.connection === 'string' && raw.connection.trim()) rec.connection = raw.connection.trim().slice(0, 40);
      rec.last_seen = nowIso;

      const minutes = Number(raw.connected_minutes);
      newHardware.set(mac, {
        online: raw.online !== false,
        connected_minutes: raw.connected_minutes !== null && raw.connected_minutes !== undefined && Number.isFinite(minutes) && minutes >= 0 ? Math.floor(minutes) : null,
      });

      const ttlEntry = ttlMap.get(mac) ?? null;
      const tele = this.#evidenceFor(mac, rec.ip);
      if (ttlEntry && Number.isInteger(ttlEntry.ttl)) {
        rec.last_ttl = ttlEntry.ttl;
        rec.last_ttl_source = ttlEntry.source ?? 'probe';
      } else if (tele && tele.ttls.length) {
        rec.last_ttl = tele.ttls.at(-1).ttl;
        rec.last_ttl_source = tele.ttls.at(-1).source;
      }

      const ttls = [];
      if (ttlEntry && Number.isInteger(ttlEntry.ttl)) ttls.push(ttlEntry.ttl);
      if (tele) for (const item of tele.ttls) ttls.push(item.ttl);

      const hs = this.hotspotSettings ?? this.#defaultHotspotSettings();
      const whitelisted = Array.isArray(hs.whitelist) && hs.whitelist.includes(mac);
      const detection = detectHotspot({
        ttls,
        userAgents: tele?.userAgents ?? [],
        fingerprints: tele?.fingerprints ?? [],
      });

      // Apply settings/rules.
      let reasons = [...(detection.reasons ?? [])];
      const threshold = Number.isInteger(Number(hs.ttl_threshold)) ? Number(hs.ttl_threshold) : 63;
      if (!hs.rules?.ttl) {
        reasons = reasons.filter((r) => !String(r).startsWith('TTL='));
      } else if (threshold !== 63) {
        // Custom threshold: flag any TTL <= threshold as suspicious (one-hop/NAT heuristic).
        const suspicious = [...new Set(ttls.filter((v) => Number.isInteger(v)))].filter((v) => v > 0 && v <= threshold);
        if (suspicious.length && !reasons.some((r) => String(r).startsWith('TTL='))) {
          const bad = Math.min(...suspicious);
          reasons.unshift(`TTL=${bad} (at or below configured threshold ${threshold})`);
        }
        if (threshold < 63) {
          // stricter threshold means ignore 63..threshold? (no, threshold smaller means only very low TTLs)
          reasons = reasons.filter((r) => {
            const m = /^TTL=(\d+)/.exec(String(r));
            if (!m) return true;
            return Number(m[1]) <= threshold;
          });
        }
      }
      if (!hs.rules?.fingerprint) {
        reasons = reasons.filter((r) => !/fingerprint|user agent/i.test(String(r)));
      }
      // NAT/hostname rules are placeholders for future deep inspection; keep detection signal but allow toggle to suppress.
      if (!hs.rules?.nat) {
        reasons = reasons.filter((r) => !/NAT|multiple source/i.test(String(r)));
      }
      if (!hs.rules?.hostname) {
        reasons = reasons.filter((r) => !/hostname/i.test(String(r)));
      }

      const detected = Boolean(hs.enabled) && !whitelisted && reasons.length > 0;
      if (detected) {
        const signature = reasons.join(' | ');
        const wasDetected = Boolean(rec.hotspot_detected);
        if (!rec.hotspot_detected) {
          rec.hotspot_detected = true;
          rec.hotspot_override = false;
          rec.hotspot_notified = false;
          rec.hotspot_signature = signature;
          rec.hotspot_block_mode = hs.block_mode;
        } else if (rec.hotspot_override && rec.hotspot_signature !== signature) {
          // New, different evidence reopens the alert after a previous owner override.
          rec.hotspot_override = false;
          rec.hotspot_notified = false;
          rec.hotspot_signature = signature;
          rec.hotspot_block_mode = hs.block_mode;
        }
        if (!rec.hotspot_override) {
          rec.hotspot_signature = signature;
          rec.hotspot_reasons = reasons;
          rec.hotspot_block_mode = hs.block_mode;
          if (!wasDetected) {
            void this.#logHotspotEvent({
              action: hs.block_mode === 'log_only' ? 'detected_log_only' : hs.block_mode === 'ask_first' ? 'detected_ask_first' : 'detected_auto_block',
              mac,
              name: rec.name ?? raw.name ?? mac,
              ip: rec.ip ?? raw.ip ?? null,
              ttl: rec.last_ttl ?? null,
              reasons,
              block_mode: hs.block_mode,
            });
          }
        }
      } else if (!detected && rec.hotspot_detected && whitelisted) {
        // Whitelisted devices are not treated as active hotspot alerts.
        rec.hotspot_override = true;
      }
    }

    this.hardware = newHardware;
    // Notifications are generated from the freshly merged state, after all flags are stored.
    for (const mac of knownMacs) {
      const rec = this.policy.devices[mac];
      const hs = this.hotspotSettings ?? this.#defaultHotspotSettings();
      const alertActive = rec.hotspot_detected && !rec.hotspot_override && hs.block_mode !== 'log_only';
      if (alertActive) {
        // A device that is already alerted is never also announced as a plain pending device.
        rec.pending_notified = true;
        if (!rec.hotspot_notified) {
          rec.hotspot_notified = true;
          if (deliver) {
            const device = this.#buildDevice(mac);
            eventsToEmit.push({
              type: 'hotspot_detected',
              mac,
              name: device.name,
              ip: device.ip,
              ttl: device.ttl,
              reasons: device.reasons,
              device,
              message: `Hotspot Sharing Detected: ${device.name}, TTL=${device.ttl ?? 'unknown'}`,
            });
          }
        }
      } else if (rec.access === PENDING_STATUS && !rec.pending_notified) {
        rec.pending_notified = true;
        if (deliver) {
          const device = this.#buildDevice(mac);
          eventsToEmit.push({
            type: 'pending_device',
            mac,
            name: device.name,
            ip: device.ip,
            device,
            message: `New device wants to join: ${device.name} (${mac})`,
          });
        }
      }
    }

    for (const event of eventsToEmit) this.#emitEvent(event);
  }

  // ------------------------------------------------------------- enforcement

  async #applyEnforcement({ throwOnError = true } = {}) {
    const firewall = this.firewall;
    if (!firewall) return this.enforcement;
    const blocked = this.#blockedMacs();
    try {
      const result = await firewall.apply(blocked);
      this.enforcement = {
        driver: firewall.name,
        live: Boolean(firewall.live),
        applied: true,
        blocked_macs: result?.blocked_macs ?? blocked,
        last_applied_at: new Date().toISOString(),
        error: null,
      };
    } catch (error) {
      const message = error?.message ?? 'Firewall driver failed.';
      this.enforcement = {
        driver: firewall.name,
        live: Boolean(firewall.live),
        applied: false,
        blocked_macs: blocked,
        last_applied_at: this.enforcement.last_applied_at,
        error: message,
      };
      this.#emitEvent({
        type: 'firewall_error',
        message: `Firewall rules could not be applied: ${message}`,
        error: message,
        blocked_macs: blocked,
      });
      if (throwOnError) {
        throw error instanceof AppError ? error : new FirewallError(`Firewall rules could not be applied: ${message}`);
      }
    }
    return this.enforcement;
  }

  // ------------------------------------------------------------------ sync

  async #syncNow({ deliver = true, throwOnFirewall = true } = {}) {
    const adapter = this.adapter;
    if (!adapter) throw new UnauthorizedError('You are not signed in.');

    let rawDevices;
    try {
      rawDevices = await adapter.getDevices();
    } catch (error) {
      this.syncError = error?.message ?? 'Could not refresh devices from the router.';
      this.#emitEvent({ type: 'connection_error', message: this.syncError });
      throw error;
    }

    const ttlMap = new Map();
    try {
      const native = typeof adapter.getTtlObservations === 'function' ? await adapter.getTtlObservations() : null;
      if (native instanceof Map) {
        for (const [mac, value] of native) {
          if (!value) continue;
          let key;
          try {
            key = normalizeMac(String(mac));
          } catch {
            continue;
          }
          const ttl = typeof value === 'number' ? value : value.ttl;
          if (Number.isInteger(ttl)) ttlMap.set(key, { ttl, source: value.source ?? 'router' });
        }
      }
    } catch {
      /* TTL observations are optional; device sync continues. */
    }

    if (adapter.kind !== 'mock' && this.ttlSampler) {
      try {
        const sampled = await this.ttlSampler.sample(rawDevices);
        if (sampled instanceof Map) {
          for (const [mac, value] of sampled) {
            if (value && Number.isInteger(value.ttl) && !ttlMap.has(mac)) {
              ttlMap.set(mac, { ttl: value.ttl, source: value.source ?? 'ping' });
            }
          }
        }
      } catch {
        /* ping is best-effort: many phones block ICMP. */
      }
    }

    this.#mergeDevices(rawDevices, ttlMap, { deliver });
    const nowIso = new Date().toISOString();
    this.lastSyncAt = nowIso;
    this.syncError = null;

    try {
      await this.#savePolicy();
    } catch (error) {
      this.syncError = `Could not save WiFiGuard policy: ${error.message}`;
      throw new AppError(this.syncError, { status: 500, code: 'state_write_failed' });
    }

    if (deliver) {
      this.#emitEvent({ type: 'devices_updated', devices: this.#listDevices(), counts: this.#counts() });
    }
    await this.#applyEnforcement({ throwOnError: throwOnFirewall });
    return this.#devicesPayload();
  }

  // --------------------------------------------------------------- lifecycle

  #startPolling() {
    this.#stopPolling();
    if (!(this.pollIntervalMs > 0)) return;
    this.timer = setInterval(() => {
      if (!this.adapter) return;
      this.refresh()
        .then(() => this.refreshPills({ emit: true }))
        .catch(() => {
          /* errors are recorded in sync_state and broadcast to clients */
        });
    }, this.pollIntervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  #stopPolling() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async #endSession(reason, keepAdapter = null) {
    const hadSession = Boolean(this.adapter || this.token);
    this.#stopPolling();
    const oldAdapter = this.adapter;
    const oldFirewall = this.firewall;
    this.adapter = null;
    this.token = null;
    this.credentials = null;
    this.routerKey = null;

    if (hadSession && oldFirewall) {
      try {
        await oldFirewall.apply([]);
      } catch {
        /* local rules may already be gone */
      }
    }
    if (oldAdapter && oldAdapter !== keepAdapter) {
      try {
        await oldAdapter.logout();
      } catch {
        /* best effort: local cleanup always proceeds */
      }
    }

    this.enforcement = { driver: null, live: false, applied: false, blocked_macs: [], last_applied_at: null, error: null };
    if (!this._injectedFirewall) this.firewall = null;
    this.policy = { devices: {}, updated_at: null };
    this.hardware = new Map();
    this.telemetry = new Map();
    this.wifi = null;
    this.wifiError = null;
    this.info = { model: null, firmware: null, uptime_s: null, demo: false };
    this.lastSyncAt = null;
    this.syncError = null;
    this.pills = null;
    this.pillsError = null;
    this.planSettings = { name: null, quota_gb: null, quota_bytes: null };
    this.hotspotSettings = this.#defaultHotspotSettings();
    this.hotspotLogs = [];
    if (hadSession) this.#emitEvent({ type: 'session_ended', reason });
  }

  /**
   * Sign in to a router. The adapter is only swapped in after its login
   * succeeds, so a typo never destroys an existing working session.
   */
  async login(input) {
    const creds = validateLogin(input);
    return this.#withLock(async () => {
      let adapter;
      try {
        adapter = await this.adapterFactory({ kind: creds.adapter, ip: creds.ip, credentials: { ...creds } });
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(`Could not prepare the router connection: ${error?.message ?? 'unknown error'}`, {
          status: 502,
          code: 'adapter_error',
        });
      }
      if (!adapter) throw new AppError('No router adapter was created.', { status: 500, code: 'adapter_error' });

      let loginInfo;
      try {
        loginInfo = await adapter.login({
          ip: creds.ip,
          username: creds.username,
          password: creds.password,
          superAdmin: creds.superAdmin,
        });
      } catch (error) {
        // No authenticated router session was established, so the existing agent session stays untouched.
        throw error;
      }

      await this.#ensureStoreLoaded();

      let firewall;
      if (this._injectedFirewall && this.firewall) {
        firewall = this.firewall;
      } else {
        firewall = await createFirewall({
          mode: this.config.firewallMode,
          runner: this.config.firewallRunner ?? new LocalRunner(),
          adapterKind: adapter.kind,
        });
        this.firewall = firewall;
      }

      // Everything that could reasonably fail has now succeeded; replace the old session.
      // (If a test or custom factory reuses one adapter object, never log out the fresh login.)
      await this.#endSession('replaced', adapter);

      this.adapter = adapter;
      this.adapterKind = adapter.kind;
      this.firewall = firewall;
      this.credentials = creds;
      this.routerKey = `${adapter.kind}:${creds.ip.toLowerCase()}`;
      this.token = crypto.randomBytes(32).toString('base64url');
      this.policy = this.store.getRouter(this.routerKey);
      this.policy.devices = this.policy.devices ?? {};
      this.hardware = new Map();
      this.telemetry = new Map();
      this.wifi = null;
      this.wifiError = null;
      this.lastSyncAt = null;
      this.syncError = null;
      this.pills = null;
      this.pillsError = null;
      const storedSettings = typeof this.store.getSettings === 'function' ? this.store.getSettings(this.routerKey) : null;
      const storedPlan = storedSettings?.plan ?? {};
      this.planSettings = {
        name: typeof storedPlan.name === 'string' && storedPlan.name.trim() ? storedPlan.name.trim() : null,
        quota_gb: Number.isFinite(Number(storedPlan.quota_gb)) && storedPlan.quota_gb !== null ? Number(storedPlan.quota_gb) : null,
        quota_bytes: Number.isFinite(Number(storedPlan.quota_bytes)) && storedPlan.quota_bytes !== null ? Number(storedPlan.quota_bytes) : null,
      };
      try {
        await this.#loadHotspotState();
      } catch {
        this.hotspotSettings = this.#defaultHotspotSettings();
      }
      try {
        await this.#ensureUsageLoaded();
        await this.usageTracker.startSession(this.routerKey);
      } catch {
        /* usage tracking is optional; login still succeeds */
      }
      this.enforcement = { driver: firewall?.name ?? null, live: Boolean(firewall?.live), applied: false, blocked_macs: [], last_applied_at: null, error: null };
      this.info = {
        model: loginInfo?.model ?? adapter.model ?? 'Router',
        firmware: loginInfo?.firmware ?? adapter.firmware ?? 'Unknown firmware',
        uptime_s: null,
        demo: false,
      };

      try {
        const info = await adapter.getStatus();
        if (info) {
          this.info.model = info.model ?? this.info.model;
          this.info.firmware = info.firmware ?? this.info.firmware;
          this.info.uptime_s = info.uptime_s ?? null;
          this.info.demo = Boolean(info.demo ?? adapter.kind === 'mock');
        }
      } catch {
        this.info.demo = adapter.kind === 'mock';
      }

      try {
        this.wifi = this.#publicWifi(await adapter.getWifi());
      } catch (error) {
        this.wifiError = error?.message ?? 'Could not read WiFi settings from the router.';
        this.wifi = { primary: {}, guest: null };
      }

      try {
        // Initial sync marks existing devices as already-notified without firing toasts.
        await this.#syncNow({ deliver: false, throwOnFirewall: false });
      } catch (error) {
        if (!this.syncError) this.syncError = error?.message ?? 'Could not read initial device list.';
      }

      if (!this.wifi || !this.wifi.primary || Object.keys(this.wifi.primary).length === 0) {
        try {
          this.wifi = this.#publicWifi(await adapter.getWifi());
          this.wifiError = null;
        } catch (error) {
          this.wifiError = error?.message ?? this.wifiError;
        }
      }

      this.#startPolling();
      try {
        await this.refreshPills({ emit: false });
      } catch {
        /* Pills are fetched by the dashboard independently; a slow WAN page must not block login. */
      }
      return { token: this.token, status: this.getStatus() };
    });
  }

  #publicWifi(wifi) {
    const primary = {};
    for (const band of ['2.4G', '5G']) {
      const item = wifi?.primary?.[band];
      if (item) primary[band] = { ssid: item.ssid ?? '', enabled: item.enabled !== false };
    }
    const guest = wifi?.guest
      ? { ssid: wifi.guest.ssid ?? '', enabled: wifi.guest.enabled !== false, band: wifi.guest.band ?? null }
      : null;
    return { primary, guest };
  }

  async logout() {
    return this.#withLock(async () => {
      if (!this.adapter && !this.token) return { ok: true };
      await this.#endSession('logout');
      return { ok: true };
    });
  }

  async shutdown() {
    return this.#withLock(async () => {
      this.#stopPolling();
      if (this.adapter || this.token) await this.#endSession('shutdown');
    });
  }

  authenticate(token) {
    if (typeof token !== 'string' || !token || !this.token || !this.adapter) return false;
    const a = crypto.createHash('sha256').update(token).digest();
    const b = crypto.createHash('sha256').update(this.token).digest();
    return crypto.timingSafeEqual(a, b);
  }

  // ------------------------------------------------------------- public API

  getStatus() {
    this.#requireSession();
    const devices = this.#listDevices();
    const counts = this.#counts(devices);
    return {
      authenticated: true,
      router: {
        ip: this.credentials?.ip ?? this.adapter.ip ?? null,
        adapter: this.adapterKind,
        model: this.info.model,
        firmware: this.info.firmware,
        uptime_s: this.info.uptime_s,
        username: this.credentials?.username ?? null,
        super_admin: Boolean(this.credentials?.superAdmin),
        demo: Boolean(this.info.demo || this.adapterKind === 'mock'),
        live: this.adapterKind !== 'mock',
      },
      counts,
      hotspot_alerts: devices
        .filter((device) => device.hotspot_detected && !device.hotspot_override)
        .map((device) => ({
          mac: device.mac,
          name: device.name,
          ip: device.ip,
          ttl: device.ttl,
          reasons: device.reasons,
          status: device.status,
          message: `Hotspot Sharing Detected: ${device.name}, TTL=${device.ttl ?? 'unknown'}`,
        })),
      wifi: this.wifi ?? { primary: {}, guest: null },
      wifi_error: this.wifiError,
      enforcement: { ...this.enforcement, blocked_macs: [...this.enforcement.blocked_macs] },
      last_sync_at: this.lastSyncAt,
      sync_error: this.syncError,
      pills_updated_at: this.pills?.updated_at ?? null,
      hotspot_settings: this.hotspotSettings,
      capabilities: this.getCapabilities(),
      settings: {
        poll_interval_seconds: Math.round(this.pollIntervalMs / 1000),
        firewall_mode: this.config.firewallMode,
        ping_enabled: Boolean(this.ttlSampler) && this.adapterKind !== 'mock',
      },
    };
  }

  getDevices() {
    this.#requireSession();
    return this.#devicesPayload();
  }

  async refresh() {
    return this.#withLock(async () => {
      this.#requireSession();
      const payload = await this.#syncNow({ deliver: true, throwOnFirewall: true });
      return { ...payload, status: this.getStatus() };
    });
  }

  async updateWifi(body) {
    const settings = validateWifiUpdate(body);
    return this.#withLock(async () => {
      this.#requireSession();
      const result = await this.adapter.updateWifi(settings);
      try {
        this.wifi = this.#publicWifi(await this.adapter.getWifi());
        this.wifiError = null;
      } catch (error) {
        this.wifiError = error?.message ?? this.wifiError;
      }
      this.#emitEvent({ type: 'wifi_updated', wifi: this.wifi, changed: result?.changed ?? [] });
      try {
        await this.#syncNow({ deliver: true, throwOnFirewall: false });
      } catch {
        /* WiFi was saved; a later device refresh failure is reported via sync_error. */
      }
      const warnings = Array.isArray(result?.warnings) ? [...result.warnings] : [];
      return {
        ok: true,
        changed: Array.isArray(result?.changed) ? result.changed.map((item) => ({ target: item.target, ssid: item.ssid })) : [],
        warnings,
        errors: Array.isArray(result?.errors) ? result.errors : [],
        sessions_terminated: result?.sessions_terminated ?? 'wifi',
        logout_all: settings.logoutAll,
        logout_requested: Boolean(result?.logout_requested ?? settings.logoutAll),
        notes: Array.isArray(result?.notes) ? result.notes : [],
        status: this.getStatus(),
      };
    });
  }

  async #setAccess(macInput, target) {
    const mac = normalizeMac(String(macInput ?? ''));
    return this.#withLock(async () => {
      this.#requireSession();
      const rec = this.policy.devices[mac];
      if (!rec) {
        throw new NotFoundError(`Device ${mac} was not found. Refresh the device list and try again.`);
      }
      const snapshot = JSON.parse(JSON.stringify(rec));
      rec.access = target;
      rec.pending_notified = true;
      if (target === ALLOWED_STATUS) {
        // Allowing a device also clears an active hotspot alert (owner override).
        if (rec.hotspot_detected) {
          rec.hotspot_override = true;
          rec.hotspot_notified = true;
          rec.hotspot_reasons = [];
        }
      } else {
        if (rec.hotspot_detected) {
          rec.hotspot_override = true;
          rec.hotspot_notified = true;
          rec.hotspot_reasons = [];
        }
        if (!this.hardware.has(mac)) this.hardware.set(mac, { online: false, connected_minutes: null });
      }

      try {
        await this.#applyEnforcement({ throwOnError: true });
      } catch (error) {
        // Enforcement failed: restore the previous decision so UI and firewall do not disagree.
        this.policy.devices[mac] = snapshot;
        throw error;
      }

      await this.#savePolicy();
      const device = this.#buildDevice(mac);
      const devices = this.#listDevices();
      if (target === ALLOWED_STATUS) {
        this.#emitEvent({
          type: 'device_allowed',
          mac,
          device,
          message: `${device.name} is now allowed.`,
        });
      } else {
        this.#emitEvent({
          type: 'device_blocked',
          mac,
          device,
          message: `${device.name} is now blocked.`,
        });
      }
      this.#emitEvent({ type: 'devices_updated', devices, counts: this.#counts(devices) });
      return { device, devices, status: this.getStatus() };
    });
  }

  async allowDevice(mac) {
    return this.#setAccess(mac, ALLOWED_STATUS);
  }

  async blockDevice(mac) {
    return this.#setAccess(mac, BLOCKED_STATUS);
  }

  /**
   * Accept external TTL / user-agent / fingerprint observations.
   * This backs the agent's telemetry endpoint used by router-side probes.
   */
  async recordTelemetry(input) {
    const obs = validateTelemetry(input);
    return this.#withLock(async () => {
      this.#requireSession();
      const keys = [];
      if (obs.mac) keys.push(obs.mac);
      if (obs.ip) keys.push(ipKey(obs.ip));
      for (const key of keys) {
        const entry = this.#telemetryEntry(key);
        if (obs.ttl !== null) {
          entry.ttl = obs.ttl;
          entry.ttl_source = 'telemetry';
        }
        if (obs.user_agent && !entry.userAgents.includes(obs.user_agent)) {
          entry.userAgents.push(obs.user_agent);
          if (entry.userAgents.length > 8) entry.userAgents.splice(0, entry.userAgents.length - 8);
        }
        if (obs.fingerprint && !entry.fingerprints.includes(obs.fingerprint)) {
          entry.fingerprints.push(obs.fingerprint);
          if (entry.fingerprints.length > 8) entry.fingerprints.splice(0, entry.fingerprints.length - 8);
        }
      }

      let syncFailed = null;
      try {
        await this.#syncNow({ deliver: true, throwOnFirewall: false });
      } catch (error) {
        syncFailed = error?.message ?? 'Router sync failed after telemetry.';
      }
      if (syncFailed) {
        // Still return the recorded observation so a probe is not told its data was lost.
        return { ok: true, telemetry_recorded: true, sync_error: syncFailed, ...this.#devicesPayload(), status: this.getStatus() };
      }
      return { ok: true, telemetry_recorded: true, ...this.#devicesPayload(), status: this.getStatus() };
    });
  }
}
