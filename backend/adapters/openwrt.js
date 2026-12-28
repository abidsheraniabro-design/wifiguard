import { isIP } from 'node:net';
import { RouterAdapter } from './base.js';
import { RouterError, RouterUnreachableError } from '../errors.js';
import { LocalRunner } from '../network/system.js';
import { parseProcNetDev } from '../usage.js';

const MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i;
const NEIGH_OFFLINE_STATES = new Set(['FAILED', 'INCOMPLETE']);

function trimResult(result) {
  return (result.stderr || result.stdout || result.error || `exit ${result.code}`).trim().slice(0, 240);
}

/** Parse `uci show <package>` output into ordered section descriptors. */
export function parseUciShow(text = '') {
  const sections = new Map();
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('=')) continue;
    const eq = line.indexOf('=');
    const left = line.slice(0, eq);
    let value = line.slice(eq + 1).trim();
    if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1).replaceAll("'\\''", "'");
    }
    const parts = left.split('.');
    const sectionName = parts[1];
    if (!sectionName) continue;
    if (parts.length === 2) {
      if (!sections.has(sectionName)) sections.set(sectionName, { name: sectionName, type: value, options: {} });
      else sections.get(sectionName).type = value;
    } else {
      if (!sections.has(sectionName)) sections.set(sectionName, { name: sectionName, type: null, options: {} });
      sections.get(sectionName).options[parts.slice(2).join('.')] = value;
    }
  }
  return [...sections.values()];
}

function radioBand(radio, index = 0) {
  const band = String(radio.options.band ?? '').toLowerCase();
  const hwmode = String(radio.options.hwmode ?? radio.options.hwmode ?? '').toLowerCase();
  const channel = Number.parseInt(radio.options.channel ?? '', 10);
  if (band === '2g' || band === '2.4g') return '2.4G';
  if (band === '5g') return '5G';
  if (['11g', '11b', '11ng', '11n'].includes(hwmode)) return '2.4G';
  if (['11a', '11ac', '11ax'].includes(hwmode)) return '5G';
  if (Number.isFinite(channel)) return channel <= 14 ? '2.4G' : '5G';
  return index === 0 ? '2.4G' : '5G';
}

function isGuestIface(section) {
  return /guest/i.test(section.name) || /(^|\s)guest(\s|$)/i.test(section.options.network ?? '');
}

/** Interpret a parsed `wireless` package into radios, primary APs and a guest AP. */
export function describeWireless(sections) {
  const radioBands = new Map();
  let index = 0;
  for (const section of sections) {
    if (section.type !== 'wifi-device') continue;
    radioBands.set(section.name, radioBand(section, index++));
  }
  const ifaces = sections
    .filter((s) => s.type === 'wifi-iface' && s.options.mode !== 'monitor' && s.options.mode !== 'sta' && s.options.mode !== 'mesh')
    .filter((s) => s.options.ssid !== undefined || s.options.device !== undefined)
    .map((s) => ({
      section: s.name,
      ssid: s.options.ssid ?? '',
      band: radioBands.get(s.options.device) ?? null,
      network: s.options.network ?? '',
      guest: isGuestIface(s),
      enabled: s.options.disabled !== '1',
    }));

  const primary = {};
  for (const band of ['2.4G', '5G']) {
    const candidates = ifaces.filter((i) => i.band === band && !i.guest);
    const chosen = candidates.find((i) => /(^|\s)lan(\s|$)/.test(i.network)) ?? candidates[0];
    if (chosen) primary[band] = chosen;
  }
  const guest = ifaces.find((i) => i.guest) ?? null;
  return { primary, guest, ifaces };
}

function parseLeases(text = '') {
  const leases = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [, macRaw, ip, host] = parts;
    const mac = macRaw.toLowerCase();
    if (!MAC_RE.test(mac) || isIP(ip) !== 4) continue;
    leases.set(mac, { mac, ip, name: host && host !== '*' ? host : null });
  }
  return leases;
}

function parseIpNeigh(text = '') {
  const entries = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^(\S+)\s+dev\s+(\S+)\s+lladdr\s+([0-9a-f:]{17})\s+(\S+)/i.exec(line.trim());
    if (!match) continue;
    const [, ip, , macRaw, stateRaw] = match;
    const state = stateRaw.toUpperCase();
    if (isIP(ip) !== 4 || NEIGH_OFFLINE_STATES.has(state)) continue;
    const mac = macRaw.toLowerCase();
    entries.set(mac, { mac, ip, state });
  }
  return entries;
}

function parseProcArp(text = '') {
  const entries = new Map();
  for (const line of String(text).split(/\r?\n/).slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [ip, , flagsRaw, macRaw] = parts;
    const flags = Number.parseInt(flagsRaw, 16);
    const mac = macRaw.toLowerCase();
    if (isIP(ip) !== 4 || !MAC_RE.test(mac) || !Number.isFinite(flags) || (flags & 0x2) === 0) continue;
    entries.set(mac, { mac, ip, state: 'REACHABLE' });
  }
  return entries;
}

function ipSortKey(ip) {
  return ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
}

/**
 * OpenWrt adapter using ubus/uci and standard OpenWrt tables.
 * It runs where the agent has ubus access (normally on the router itself) or
 * through a key-based SSH runner targeting the router.
 */

/** Pick the primary WAN interface from `ubus call network.interface dump` JSON. */
export function parseUbusNetworkDump(text) {
  let data;
  try {
    data = typeof text === 'string' ? JSON.parse(text) : text;
  } catch {
    return null;
  }
  const list = Array.isArray(data?.interface) ? data.interface : [];
  if (!list.length) return null;
  const score = (iface) => {
    let value = 0;
    if (iface.up) value += 8;
    if (iface.route?.some?.((route) => String(route.target ?? '').startsWith('0.0.0.0'))) value += 6;
    if (/^(wan|pppoe|wwan|usb|wwan0|wan6)$/i.test(String(iface.interface ?? ''))) value += 4;
    if (/^(wan|wwan|usb)/i.test(String(iface.interface ?? ''))) value += 2;
    if (iface.ipv4_address?.length || iface['ipv4-address']?.length) value += 3;
    if (/^(loopback|lan|guest)$/i.test(String(iface.interface ?? ''))) value -= 20;
    return value;
  };
  const wan = [...list].sort((a, b) => score(b) - score(a))[0];
  if (!wan || score(wan) <= 0) return null;
  const addressEntry = (wan['ipv4-address'] ?? wan.ipv4_address ?? [])[0] ?? null;
  const route = (wan.route ?? []).find((item) => /^0\.0\.0\.0/.test(String(item.target ?? ''))) ?? (wan.route ?? [])[0] ?? null;
  const protoRaw = String(wan.proto ?? '').trim();
  const protoLabel = { pppoe: 'PPPoE', dhcp: 'DHCP', static: 'Static IP', ppp: 'PPP' }[protoRaw.toLowerCase()] ?? (protoRaw ? protoRaw.toUpperCase() : 'WAN');
  return {
    interface: wan.interface ?? null,
    device: wan.l3_device ?? wan.device ?? null,
    up: Boolean(wan.up),
    ip: typeof addressEntry?.address === 'string' ? addressEntry.address : null,
    gateway: typeof route?.nexthop === 'string' ? route.nexthop : null,
    protocol: protoRaw ? protoLabel : null,
    dns: Array.isArray(wan['dns-server']) ? wan['dns-server'].filter((v) => typeof v === 'string').slice(0, 4) : [],
    uptime_s: Number.isFinite(Number(wan.uptime)) ? Number(wan.uptime) : null,
  };
}

/** Parse `uci show wifiguard` plan section: config plan 'plan' / option name 'X' / option quota_gb '500'. */
export function parseUciPlan(text = '') {
  for (const section of parseUciShow(text)) {
    const opts = section.options ?? {};
    const looksPlan = section.type === 'plan' || section.name === 'plan' || opts.name !== undefined || opts.quota_gb !== undefined;
    if (!looksPlan) continue;
    const name = typeof opts.name === 'string' ? opts.name.trim() : '';
    if (!name) continue;
    const quotaRaw = Number(opts.quota_gb);
    const quotaGb = Number.isFinite(quotaRaw) && quotaRaw > 0 ? quotaRaw : null;
    return {
      name: name.slice(0, 80),
      quota_bytes: quotaGb === null ? null : Math.round(quotaGb * 1024 * 1024 * 1024),
      quota_gb: quotaGb,
      source: 'router',
      detail: 'Configured on the OpenWrt router (uci wifiguard.plan)',
    };
  }
  return null;
}

export class OpenWrtAdapter extends RouterAdapter {
  constructor({ runner = new LocalRunner(), ip = null } = {}) {
    super();
    this.kind = 'openwrt';
    this.live = true;
    this.runner = runner;
    this.ip = ip;
    this.model = 'OpenWrt router';
    this.firmware = 'OpenWrt';
    this.board = null;
    this._wirelessState = null;
    this._lastWan = null;
  }

  async login({ ip } = {}) {
    this.ip = ip ?? this.ip;
    const board = await this.runner.run('ubus', ['call', 'system', 'board']);
    if (board.code !== 0) {
      throw new RouterUnreachableError(
        `Could not reach OpenWrt ubus on the Local Agent host (${trimResult(board)}). ` +
          'Run the Local Agent on the OpenWrt router, or set WIFIGUARD_OPENWRT_SSH=root@<router-ip> for key-based SSH.',
      );
    }
    try {
      this.board = JSON.parse(board.stdout);
    } catch {
      throw new RouterError('The OpenWrt board response was not valid JSON. Update ubus/OpenWrt and try again.');
    }
    const wireless = await this.runner.run('uci', ['show', 'wireless']);
    if (wireless.code !== 0) {
      throw new RouterUnreachableError(`OpenWrt is reachable, but reading its wireless config failed: ${trimResult(wireless)}`);
    }
    this._wirelessState = describeWireless(parseUciShow(wireless.stdout));
    this.model = this.board.model ?? this.board.board_name ?? 'OpenWrt router';
    this.firmware = this.board.release?.description ?? this.board.release?.version ?? 'OpenWrt';
    this.loggedIn = true;
    return { model: this.model, firmware: this.firmware };
  }

  async getStatus() {
    return { model: this.model, firmware: this.firmware, uptime_s: null, demo: false };
  }

  async _readWireless() {
    if (!this.loggedIn) throw new RouterError('OpenWrt session is not active.');
    const result = await this.runner.run('uci', ['show', 'wireless']);
    if (result.code !== 0) throw new RouterError(`Could not read OpenWrt wireless config: ${trimResult(result)}`);
    this._wirelessState = describeWireless(parseUciShow(result.stdout));
    return this._wirelessState;
  }

  async getWifi() {
    const state = await this._readWireless();
    const primary = {};
    for (const band of ['2.4G', '5G']) {
      const iface = state.primary[band];
      if (iface) primary[band] = { ssid: iface.ssid, enabled: iface.enabled };
    }
    return {
      primary,
      guest: state.guest ? { ssid: state.guest.ssid, enabled: state.guest.enabled, band: state.guest.band } : null,
      updated_at: null,
    };
  }

  async updateWifi({ ssid24, ssid5, guestSsid = null, password, logoutAll = false }) {
    const state = await this._readWireless();
    const targets = [];
    for (const [band, ssid] of [['2.4G', ssid24], ['5G', ssid5]]) {
      const iface = state.primary[band];
      if (!iface) throw new RouterError(`OpenWrt has no ${band} access point configured, so that band could not be updated.`);
      targets.push({ target: band, section: iface.section, ssid });
    }
    const warnings = [];
    if (guestSsid) {
      if (state.guest) targets.push({ target: 'guest', section: state.guest.section, ssid: guestSsid });
      else warnings.push('No existing guest network was found on OpenWrt, so the guest SSID was not changed.');
    }

    let touched = false;
    try {
      for (const item of targets) {
        for (const [option, value] of [['ssid', item.ssid], ['encryption', 'psk2'], ['key', password]]) {
          const result = await this.runner.run('uci', ['set', `wireless.${item.section}.${option}=${value}`]);
          touched = true;
          if (result.code !== 0) {
            throw new RouterError(`OpenWrt rejected the ${item.target} WiFi setting: ${trimResult(result)}`);
          }
        }
      }
      const commit = await this.runner.run('uci', ['commit', 'wireless']);
      if (commit.code !== 0) throw new RouterError(`OpenWrt could not commit the wireless config: ${trimResult(commit)}`);
    } catch (error) {
      if (touched) await this.runner.run('uci', ['revert', 'wireless']);
      throw error;
    }

    const reload = await this.runner.run('wifi', ['reload'], { timeoutMs: 25000 });
    if (reload.code !== 0) {
      throw new RouterError(`OpenWrt saved the wireless config, but reloading the radios failed: ${trimResult(reload)}`);
    }

    const notes = [
      logoutAll
        ? 'WiFi radios were reloaded: every WiFi client is disconnected and must use the new password. Wired clients stay connected.'
        : 'WiFi radios were reloaded; clients reconnect with the new settings.',
    ];
    return {
      ok: true,
      changed: targets.map(({ target, ssid }) => ({ target, ssid })),
      warnings,
      errors: [],
      sessions_terminated: 'wifi',
      logout_requested: Boolean(logoutAll),
      notes,
    };
  }

  async getDevices() {
    if (!this.loggedIn) throw new RouterError('OpenWrt session is not active.');
    const [leasesResult, neighResult] = await Promise.all([
      this.runner.run('cat', ['/tmp/dhcp.leases']),
      this.runner.run('ip', ['neigh', 'show']),
    ]);
    const leases = leasesResult.code === 0 ? parseLeases(leasesResult.stdout) : new Map();
    let neighbours;
    if (neighResult.code === 0) {
      neighbours = parseIpNeigh(neighResult.stdout);
    } else {
      const arp = await this.runner.run('cat', ['/proc/net/arp']);
      neighbours = arp.code === 0 ? parseProcArp(arp.stdout) : new Map();
    }
    const devices = [...neighbours.values()].map((neighbour) => {
      const lease = leases.get(neighbour.mac);
      return {
        mac: neighbour.mac,
        ip: neighbour.ip,
        name: lease?.name || 'Unknown device',
        online: true,
        connection: 'OpenWrt LAN',
        connected_minutes: null,
      };
    });
    return devices.sort((a, b) => ipSortKey(a.ip) - ipSortKey(b.ip));
  }

  async getNetworkInfo() {
    if (!this.loggedIn) throw new RouterError('OpenWrt session is not active.');
    const dump = await this.runner.run('ubus', ['call', 'network.interface', 'dump']);
    if (dump.code !== 0) return null;
    const wan = parseUbusNetworkDump(dump.stdout);
    if (!wan) return null;
    this._lastWan = wan;
    let bands = [];
    try {
      const state = this._wirelessState ?? (await this._readWireless());
      bands = state.ifaces
        .filter((iface) => iface.ssid && iface.enabled)
        .map((iface) => ({ name: iface.band ?? (iface.guest ? 'Guest' : 'WiFi'), ssid: iface.ssid, enabled: iface.enabled, guest: iface.guest }));
    } catch {
      bands = [];
    }
    const connected = Boolean(wan.up && wan.ip);
    return {
      wan: {
        connected,
        ip: wan.ip,
        gateway: wan.gateway,
        protocol: wan.protocol,
        dns: wan.dns,
        uptime_s: wan.uptime_s,
        interface: wan.interface,
        device: wan.device,
      },
      bands,
      connected_clients: null,
      service: null,
      active_network: connected ? `${wan.protocol ?? 'WAN'} · ${wan.ip}` : `${wan.protocol ?? 'WAN'} disconnected`,
    };
  }

  async getPlan() {
    if (!this.loggedIn) return null;
    const result = await this.runner.run('uci', ['show', 'wifiguard']);
    if (result.code !== 0) return null;
    return parseUciPlan(result.stdout);
  }

  async getTraffic() {
    if (!this.loggedIn) throw new RouterError('OpenWrt session is not active.');
    try {
      if (!this._lastWan) {
        const dump = await this.runner.run('ubus', ['call', 'network.interface', 'dump']);
        if (dump.code === 0) this._lastWan = parseUbusNetworkDump(dump.stdout);
      }
      const device = this._lastWan?.device;
      if (device) {
        const status = await this.runner.run('ubus', ['call', 'network.device', 'status', JSON.stringify({ name: device })]);
        if (status.code === 0) {
          try {
            const parsed = JSON.parse(status.stdout);
            const rx = Number(parsed?.statistics?.rx_bytes);
            const tx = Number(parsed?.statistics?.tx_bytes);
            if (Number.isFinite(rx) && Number.isFinite(tx) && rx >= 0 && tx >= 0) {
              return { rx_bytes: Math.floor(rx), tx_bytes: Math.floor(tx), source: 'router', estimated: false };
            }
          } catch {
            /* fall back to /proc/net/dev */
          }
        }
      }
      const proc = await this.runner.run('cat', ['/proc/net/dev']);
      if (proc.code === 0) {
        const parsed = parseProcNetDev(proc.stdout);
        const picked = device ? parsed.interfaces.get(device) : null;
        const counters = picked ?? parsed.total;
        if (counters) {
          return {
            rx_bytes: counters.rx_bytes,
            tx_bytes: counters.tx_bytes,
            source: 'router',
            estimated: false,
          };
        }
      }
    } catch (error) {
      if (error instanceof RouterError) throw error;
      return null;
    }
    return null;
  }

  async logout() {
    this.loggedIn = false;
    this._wirelessState = null;
    this._lastWan = null;
  }
}
