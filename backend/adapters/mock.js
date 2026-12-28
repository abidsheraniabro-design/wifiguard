import { RouterAdapter } from './base.js';
import { RouterAuthError } from '../errors.js';

const DEFAULT_WIFI = {
  primary: {
    '2.4G': { ssid: 'ChinaNet-vVMD', enabled: true },
    '5G': { ssid: 'ChinaNet-vVMD-5G', enabled: true },
  },
  guest: null,
  password: 'jrad6mqw',
  updated_at: null,
};

const DEMO_DEVICES = [
  {
    mac: 'aa:11:22:33:44:55',
    ip: '192.168.100.101',
    name: "Ayesha's iPhone",
    online: true,
    connection: '5G',
    connected_minutes: 134,
    ttl: 64,
    ttl_source: 'demo',
  },
  {
    mac: 'b4:2e:99:0c:1a:7f',
    ip: '192.168.100.102',
    name: 'Living Room TV',
    online: true,
    connection: '2.4G',
    connected_minutes: 312,
    ttl: 63,
    ttl_source: 'demo',
  },
  {
    mac: 'd8:3a:dd:11:20:9c',
    ip: '192.168.100.103',
    name: 'Work Laptop',
    online: true,
    connection: '5G',
    connected_minutes: 45,
    ttl: 128,
    ttl_source: 'demo',
  },
  {
    mac: 'f0:18:98:22:aa:10',
    ip: '192.168.100.104',
    name: 'Unknown Device',
    online: true,
    connection: '2.4G',
    connected_minutes: 3,
    ttl: 64,
    ttl_source: 'demo',
  },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Stateful in-memory router for demos, UI testing and offline development.
 * It models an EchoLife HS8145C5 with two radios, an optional guest network,
 * four clients and one tethering TV (TTL=63). No network calls are made.
 */
export class MockAdapter extends RouterAdapter {
  constructor({ delayMs = 220, devices = DEMO_DEVICES, wifi = DEFAULT_WIFI } = {}) {
    super();
    this.kind = 'mock';
    this.live = false;
    this.delayMs = delayMs;
    this.demoDevices = devices.map((d) => ({ ...d }));
    this.wifi = {
      primary: {
        '2.4G': { ...wifi.primary['2.4G'] },
        '5G': { ...wifi.primary['5G'] },
      },
      guest: wifi.guest ? { ...wifi.guest } : null,
      password: wifi.password,
      updated_at: wifi.updated_at ?? null,
    };
    this.model = 'Huawei EchoLife HS8145C5 (Demo)';
    this.firmware = 'V5.19.C20S135 · simulated';
    this.loggedInAt = null;
    this.logoutAllCount = 0;
    this.mockStartedAt = Date.now();
    this.baseRxBytes = 3_412_000_000;
    this.baseTxBytes = 742_000_000;
  }

  /** Simulated cumulative WAN counters that grow with real elapsed time. */
  async getTraffic() {
    this.#requireSession();
    const elapsedSeconds = Math.max(0, (Date.now() - this.mockStartedAt) / 1000);
    return {
      rx_bytes: Math.floor(this.baseRxBytes + elapsedSeconds * 2_350_000),
      tx_bytes: Math.floor(this.baseTxBytes + elapsedSeconds * 410_000),
      source: 'router',
      estimated: false,
    };
  }

  async getNetworkInfo() {
    await this.#wait();
    this.#requireSession();
    const online = this.demoDevices.filter((device) => device.online !== false).length;
    const bands = [];
    for (const name of ['2.4G', '5G']) {
      const band = this.wifi.primary[name];
      if (band) {
        bands.push({
          name,
          ssid: band.ssid,
          enabled: band.enabled !== false,
          clients: this.demoDevices.filter((device) => device.online !== false && device.connection === name).length,
        });
      }
    }
    if (this.wifi.guest) {
      bands.push({ name: 'Guest', ssid: this.wifi.guest.ssid, enabled: this.wifi.guest.enabled !== false, clients: 0 });
    }
    return {
      wan: {
        connected: true,
        ip: '203.0.113.24',
        gateway: '192.168.100.1',
        protocol: 'PPPoE',
        dns: ['203.0.113.53', '1.1.1.1'],
        uptime_s: 268920,
      },
      bands,
      connected_clients: online,
      active_network: 'PPPoE · Fibre 100M',
      service: 'Fiber Home 100M',
    };
  }

  async getPlan() {
    await this.#wait();
    this.#requireSession();
    return {
      name: 'Fiber Home 100M',
      quota_bytes: 500 * 1024 * 1024 * 1024,
      source: 'router',
      detail: 'Fibre 100M broadband bundle (demo TR-069 service profile)',
    };
  }

  async #wait() {
    if (this.delayMs > 0) await sleep(this.delayMs);
  }

  #requireSession() {
    if (!this.loggedIn) throw new RouterAuthError('Demo session is not active. Sign in again.');
  }

  async login({ ip } = {}) {
    await this.#wait();
    this.loggedIn = true;
    this.loggedInAt = new Date().toISOString();
    this.ip = ip ?? '192.168.100.1';
    return { model: this.model, firmware: this.firmware };
  }

  async logout() {
    await this.#wait();
    this.loggedIn = false;
  }

  async getStatus() {
    await this.#wait();
    this.#requireSession();
    return {
      model: this.model,
      firmware: this.firmware,
      uptime_s: 268920,
      demo: true,
      wan: { status: 'Connected', ip: '203.0.113.24' },
    };
  }

  async getDevices() {
    await this.#wait();
    this.#requireSession();
    return this.demoDevices.map(({ ttl, ttl_source, ...device }) => ({ ...device }));
  }

  async getTtlObservations() {
    this.#requireSession();
    const map = new Map();
    for (const device of this.demoDevices) {
      map.set(device.mac, { ttl: device.ttl, source: device.ttl_source ?? 'demo' });
    }
    return map;
  }

  async getWifi() {
    await this.#wait();
    this.#requireSession();
    return {
      primary: {
        '2.4G': { ...this.wifi.primary['2.4G'] },
        '5G': { ...this.wifi.primary['5G'] },
      },
      guest: this.wifi.guest ? { ssid: this.wifi.guest.ssid, enabled: this.wifi.guest.enabled !== false } : null,
      updated_at: this.wifi.updated_at,
    };
  }

  async updateWifi({ ssid24, ssid5, guestSsid = null, password, logoutAll = false }) {
    await this.#wait();
    this.#requireSession();
    const changed = [];
    this.wifi.primary['2.4G'].ssid = ssid24;
    changed.push({ target: '2.4G', ssid: ssid24 });
    this.wifi.primary['5G'].ssid = ssid5;
    changed.push({ target: '5G', ssid: ssid5 });
    if (guestSsid) {
      this.wifi.guest = { ssid: guestSsid, enabled: true };
      changed.push({ target: 'guest', ssid: guestSsid });
    }
    this.wifi.password = password;
    this.wifi.updated_at = new Date().toISOString();
    if (logoutAll) this.logoutAllCount += 1;
    return {
      ok: true,
      changed,
      warnings: [],
      errors: [],
      sessions_terminated: logoutAll ? 'all' : 'none',
      notes: logoutAll ? ['Demo mode: all connected devices were signed out.'] : [],
    };
  }
}
