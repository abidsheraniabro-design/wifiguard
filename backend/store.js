import fs from 'node:fs/promises';
import path from 'node:path';

const EMPTY_STATE = () => ({ version: 1, routers: {}, settings: {}, hotspot: {} });

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Policy store for per-router device decisions and alert latches.
 * It deliberately holds no admin passwords, router session cookies or agent
 * tokens — only what the owner allowed/blocked and which alerts were seen.
 */
export class PolicyStore {
  constructor(filePath = null) {
    this.filePath = filePath;
    this.state = EMPTY_STATE();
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
        this.state = {
          version: 1,
          routers: parsed.routers,
          settings: parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings) ? parsed.settings : {},
          hotspot: parsed.hotspot && typeof parsed.hotspot === 'object' && !Array.isArray(parsed.hotspot) ? parsed.hotspot : {},
        };
      } else {
        throw new Error('Unexpected state file shape');
      }
    } catch (error) {
      if (error?.code === 'ENOENT') return this;
      // A corrupt policy file must not stop the agent. Keep a copy for recovery and start clean.
      if (this.filePath) {
        try {
          await fs.rename(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
        } catch {
          /* ignore */
        }
      }
      this.state = EMPTY_STATE();
    }
    return this;
  }

  /** Return a deep copy of the router bucket, or an empty bucket. */
  getRouter(key) {
    const existing = this.state.routers[key];
    if (!existing) return { devices: {}, updated_at: null };
    return clone(existing);
  }

  async #persist() {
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

  /** Persist one router bucket atomically (write temp file + rename). */
  async saveRouter(key, bucket) {
    this.state.routers[key] = { devices: clone(bucket.devices ?? {}), updated_at: bucket.updated_at ?? new Date().toISOString() };
    await this.#persist();
  }

  /** Per-router non-secret app settings, e.g. a manually configured bundle/plan. */
  getSettings(key) {
    const existing = this.state.settings?.[key];
    if (!existing || typeof existing !== 'object') return { plan: { name: null, quota_gb: null, quota_bytes: null } };
    return clone(existing);
  }

  async saveSettings(key, settings) {
    this.state.settings = this.state.settings ?? {};
    this.state.settings[key] = clone(settings);
    await this.#persist();
  }

  getHotspot(key) {
    const existing = this.state.hotspot?.[key];
    const defaults = {
      settings: {
        enabled: true,
        block_mode: 'auto_block',
        block_duration: 'permanent',
        ttl_threshold: 63,
        rules: { ttl: true, nat: true, fingerprint: true, hostname: true },
        notifications: { push: true, sound: false, vibration: false },
        whitelist: [],
      },
      logs: [],
      updated_at: null,
    };
    if (!existing || typeof existing !== 'object') return defaults;
    const merged = { ...defaults, ...clone(existing) };
    merged.settings = { ...defaults.settings, ...(merged.settings ?? {}), rules: { ...defaults.settings.rules, ...(merged.settings?.rules ?? {}) }, notifications: { ...defaults.settings.notifications, ...(merged.settings?.notifications ?? {}) } };
    if (!Array.isArray(merged.settings.whitelist)) merged.settings.whitelist = [];
    if (!Array.isArray(merged.logs)) merged.logs = [];
    return merged;
  }

  async saveHotspot(key, value) {
    this.state.hotspot = this.state.hotspot ?? {};
    const existing = this.getHotspot(key);
    const next = {
      settings: value.settings ? { ...existing.settings, ...clone(value.settings), rules: { ...existing.settings.rules, ...(value.settings.rules ?? {}) }, notifications: { ...existing.settings.notifications, ...(value.settings.notifications ?? {}) } } : existing.settings,
      logs: Array.isArray(value.logs) ? clone(value.logs).slice(-500) : existing.logs,
      updated_at: new Date().toISOString(),
    };
    this.state.hotspot[key] = next;
    await this.#persist();
  }

  async appendHotspotLog(key, entry) {
    const bucket = this.getHotspot(key);
    bucket.logs = Array.isArray(bucket.logs) ? bucket.logs : [];
    bucket.logs.push(clone(entry));
    if (bucket.logs.length > 500) bucket.logs = bucket.logs.slice(-500);
    await this.saveHotspot(key, bucket);
    return entry;
  }
}

export class MemoryStore extends PolicyStore {
  constructor() {
    super(null);
  }
}
