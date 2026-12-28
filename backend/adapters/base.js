import { RouterError } from '../errors.js';

/**
 * Common contract for router adapters.
 * A session is created by `login()` and released with `logout()`.
 * Adapters must never return PSK/password fields from getWifi().
 */
export class RouterAdapter {
  constructor() {
    this.kind = 'base';
    this.live = true;
    this.loggedIn = false;
    this.model = null;
    this.firmware = null;
  }

  // eslint-disable-next-line no-unused-vars
  async login(credentials) {
    throw new RouterError('This adapter does not implement login().', { code: 'not_implemented' });
  }

  async logout() {
    this.loggedIn = false;
  }

  async getStatus() {
    throw new RouterError('This adapter does not implement getStatus().', { code: 'not_implemented' });
  }

  async getDevices() {
    throw new RouterError('This adapter does not implement getDevices().', { code: 'not_implemented' });
  }

  async getWifi() {
    throw new RouterError('This adapter does not implement getWifi().', { code: 'not_implemented' });
  }

  // eslint-disable-next-line no-unused-vars
  async updateWifi(settings) {
    throw new RouterError('This adapter does not implement updateWifi().', { code: 'not_implemented' });
  }

  /** Optional router-native TTL observations. Returns Map<mac, {ttl, source}>. */
  async getTtlObservations() {
    return null;
  }

  /**
   * Optional WAN / active-network summary:
   * {wan:{connected,ip,gateway,protocol,dns,uptime_s}, bands:[{name,ssid,enabled}],
   *  connected_clients, active_network, service}. Return null when unsupported.
   */
  async getNetworkInfo() {
    return null;
  }

  /**
   * Optional router-derived bundle/plan: {name, quota_bytes?, source:'router', detail?}.
   * Return null so the agent falls back to manual plan settings, then "Unknown Bundle".
   */
  async getPlan() {
    return null;
  }

  /**
   * Optional cumulative WAN byte counters: {rx_bytes, tx_bytes, source:'router', estimated:false}.
   * Return null so the agent falls back to estimated host counters.
   */
  async getTraffic() {
    return null;
  }
}
