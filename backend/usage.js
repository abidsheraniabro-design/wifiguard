import fs from 'node:fs/promises';
import path from 'node:path';

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

/** Local calendar day key (YYYY-MM-DD). */
export function dayKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Local calendar month key (YYYY-MM). */
export function monthKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function formatOne(value) {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** Human readable traffic size: 245 MB, 1.2 GB, 900 KB. */
export function formatUsageBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 MB';
  if (value >= GIB) return `${formatOne(value / GIB)} GB`;
  if (value >= MIB) return `${formatOne(value / MIB)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${Math.round(value)} B`;
}

/** Human readable uptime: 3d 2h, 4h 12m, 45m, 30s. */
export function formatUptime(seconds) {
  if (seconds === null || seconds === undefined || seconds === '') return 'Unknown';
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return 'Unknown';
  const total = Math.floor(value);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${total}s`;
}

/**
 * Parse /proc/net/dev. Returns { interfaces: Map<name,{rx_bytes,tx_bytes}>, total }.
 * The total excludes loopback and sums every other interface.
 */
export function parseProcNetDev(text = '') {
  const interfaces = new Map();
  let total = { rx_bytes: 0, tx_bytes: 0 };
  for (const line of String(text).split(/\r?\n/).slice(2)) {
    const match = /^\s*([^:]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const name = match[1].trim();
    const parts = match[2].trim().split(/\s+/).map((v) => Number.parseInt(v, 10));
    if (parts.length < 9) continue;
    const rx = parts[0];
    const tx = parts[8];
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    interfaces.set(name, { rx_bytes: rx, tx_bytes: tx });
    if (name !== 'lo') {
      total.rx_bytes += rx;
      total.tx_bytes += tx;
    }
  }
  return { interfaces, total: interfaces.size ? total : null };
}

/** Read host interface counters from /proc/net/dev (agent-side fallback estimate). */
export async function readHostTrafficCounters({ file = '/proc/net/dev', ifName = null } = {}) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = parseProcNetDev(raw);
    const picked = ifName ? parsed.interfaces.get(ifName) : parsed.total;
    if (!picked) return null;
    return {
      rx_bytes: picked.rx_bytes,
      tx_bytes: picked.tx_bytes,
      source: 'agent',
      estimated: true,
      ifname: ifName ?? 'host-total',
    };
  } catch {
    return null;
  }
}

function emptyRecord(now) {
  return {
    day: dayKey(now),
    month: monthKey(now),
    day_bytes: 0,
    month_bytes: 0,
    session_bytes: 0,
    last_rx: null,
    last_tx: null,
    last_sample_at: null,
    source: 'unavailable',
    estimated: false,
    seeded: false,
  };
}

function normaliseRecord(rec, now) {
  const base = emptyRecord(now);
  if (!rec || typeof rec !== 'object') return base;
  const merged = { ...base, ...rec };
  merged.day = typeof merged.day === 'string' ? merged.day : base.day;
  merged.month = typeof merged.month === 'string' ? merged.month : base.month;
  for (const field of ['day_bytes', 'month_bytes', 'session_bytes']) {
    merged[field] = Number.isFinite(merged[field]) && merged[field] >= 0 ? Math.floor(merged[field]) : 0;
  }
  merged.last_rx = Number.isFinite(merged.last_rx) && merged.last_rx >= 0 ? Math.floor(merged.last_rx) : null;
  merged.last_tx = Number.isFinite(merged.last_tx) && merged.last_tx >= 0 ? Math.floor(merged.last_tx) : null;
  merged.last_sample_at = typeof merged.last_sample_at === 'string' ? merged.last_sample_at : null;
  merged.source = ['router', 'agent', 'unavailable'].includes(merged.source) ? merged.source : 'unavailable';
  merged.estimated = Boolean(merged.estimated);
  merged.seeded = Boolean(merged.seeded);
  return merged;
}

/**
 * Tracks daily / monthly / session data usage per router by integrating deltas
 * of cumulative byte counters. Counters are never summed from zero on the first
 * sample; the first reading becomes the baseline. A counter reset (reboot) is
 * treated as the new baseline rather than negative usage.
 */
export class UsageTracker {
  constructor({ filePath = null, now = () => new Date() } = {}) {
    this.filePath = filePath;
    this.now = now;
    this.state = { version: 1, routers: {} };
    this.loaded = false;
    this.writeChain = Promise.resolve();
  }

  async load() {
    if (this.loaded) return this;
    this.loaded = true;
    if (!this.filePath) return this;
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.routers && typeof parsed.routers === 'object') {
        this.state = { version: 1, routers: parsed.routers };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // Corrupt usage history should not stop the agent; keep a copy and start over.
        try {
          await fs.rename(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
        } catch {
          /* ignore */
        }
      }
      this.state = { version: 1, routers: {} };
    }
    return this;
  }

  async #save() {
    if (!this.filePath) return;
    const snapshot = JSON.stringify(this.state, null, 2);
    const run = async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, snapshot, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, this.filePath);
    };
    this.writeChain = this.writeChain.then(run, run);
    await this.writeChain;
  }

  async #record(routerKey, now = this.now()) {
    await this.load();
    const rec = normaliseRecord(this.state.routers[routerKey], now);
    this.state.routers[routerKey] = rec;
    return rec;
  }

  /** Start a new sign-in session; daily/monthly totals are preserved, session total resets. */
  async startSession(routerKey) {
    const rec = await this.#record(routerKey);
    rec.session_bytes = 0;
    rec.seeded = rec.seeded;
    await this.#save();
    return rec;
  }

  /**
   * Record one snapshot of cumulative counters.
   * @param {string} routerKey
   * @param {{ traffic?: {rx_bytes:number,tx_bytes:number,source?:string,estimated?:boolean}|null, seed?: {day_bytes?:number,month_bytes?:number}|null, now?: Date }} options
   */
  async record(routerKey, { traffic = null, seed = null, now = this.now() } = {}) {
    const rec = await this.#record(routerKey, now);
    const today = dayKey(now);
    const month = monthKey(now);

    if (rec.day !== today) {
      rec.day = today;
      rec.day_bytes = 0;
    }
    if (rec.month !== month) {
      rec.month = month;
      rec.month_bytes = 0;
    }

    if (!rec.seeded && seed && typeof seed === 'object') {
      const seedDay = Number(seed.day_bytes);
      const seedMonth = Number(seed.month_bytes);
      if (Number.isFinite(seedDay) || Number.isFinite(seedMonth)) {
        rec.day_bytes = Math.max(0, rec.day_bytes + (Number.isFinite(seedDay) ? Math.max(0, Math.floor(seedDay)) : 0));
        rec.month_bytes = Math.max(0, rec.month_bytes + (Number.isFinite(seedMonth) ? Math.max(0, Math.floor(seedMonth)) : 0));
        rec.seeded = true;
      }
    }

    let delta = 0;
    let reset = false;
    if (traffic && Number.isFinite(traffic.rx_bytes) && Number.isFinite(traffic.tx_bytes) && traffic.rx_bytes >= 0 && traffic.tx_bytes >= 0) {
      const rx = Math.floor(traffic.rx_bytes);
      const tx = Math.floor(traffic.tx_bytes);
      if (rec.last_rx !== null && rec.last_tx !== null) {
        if (rx >= rec.last_rx && tx >= rec.last_tx) {
          delta = rx - rec.last_rx + (tx - rec.last_tx);
        } else {
          reset = true;
        }
      }
      rec.last_rx = rx;
      rec.last_tx = tx;
      rec.last_sample_at = now.toISOString();
      rec.source = traffic.source === 'agent' ? 'agent' : 'router';
      rec.estimated = Boolean(traffic.estimated);
    } else if (!rec.last_sample_at) {
      rec.source = 'unavailable';
      rec.estimated = false;
    }

    if (delta > 0) {
      rec.day_bytes += delta;
      rec.month_bytes += delta;
      rec.session_bytes += delta;
    }

    await this.#save();

    const hasCounters = rec.last_sample_at !== null;
    const snapshot = {
      day: rec.day,
      month: rec.month,
      day_bytes: rec.day_bytes,
      month_bytes: rec.month_bytes,
      session_bytes: rec.session_bytes,
      source: rec.source,
      estimated: rec.estimated,
      available: hasCounters || rec.seeded,
      last_sample_at: rec.last_sample_at,
      counter_reset: reset,
    };
    return {
      ...snapshot,
      formatted: {
        today: formatUsageBytes(rec.day_bytes),
        month: formatUsageBytes(rec.month_bytes),
        session: formatUsageBytes(rec.session_bytes),
      },
    };
  }

  async getSnapshot(routerKey) {
    const rec = await this.#record(routerKey);
    return {
      day: rec.day,
      month: rec.month,
      day_bytes: rec.day_bytes,
      month_bytes: rec.month_bytes,
      session_bytes: rec.session_bytes,
      source: rec.source,
      estimated: rec.estimated,
      available: rec.last_sample_at !== null || rec.seeded,
      last_sample_at: rec.last_sample_at,
      formatted: {
        today: formatUsageBytes(rec.day_bytes),
        month: formatUsageBytes(rec.month_bytes),
        session: formatUsageBytes(rec.session_bytes),
      },
    };
  }
}
