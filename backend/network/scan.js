import http from 'node:http';
import { ValidationError } from '../errors.js';
import { LocalRunner } from './system.js';

const HOST_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

function validOctets(parts) {
  return parts.length === 4 && parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

/** RFC1918 private ranges plus IPv4 link-local. Public ranges are never scanned. */
export function isPrivateIpv4(ip) {
  if (typeof ip !== 'string' || !HOST_RE.test(ip.trim())) return false;
  const parts = ip.trim().split('.');
  if (!validOctets(parts)) return false;
  const [a, b] = parts.map(Number);
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

/**
 * Accept "192.168.100", "192.168.100.1", "192.168.100.0/24" or a URL and
 * return the /24 prefix "192.168.100". Rejects public/non-IPv4 targets.
 */
export function normalizeSubnetBase(input = '192.168.100') {
  let raw = String(input ?? '').trim();
  if (!raw) raw = '192.168.100';
  raw = raw.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const parts = raw.split('.');
  let base;
  if (parts.length === 4) {
    if (!validOctets(parts) || !isPrivateIpv4(raw)) {
      throw new ValidationError('Router scan is limited to private IPv4 LAN addresses (for example 192.168.100.1).');
    }
    base = parts.slice(0, 3).join('.');
  } else if (parts.length === 3) {
    const probe = `${raw}.1`;
    if (!validOctets([...parts, '1']) || !isPrivateIpv4(probe)) {
      throw new ValidationError('Router scan is limited to private IPv4 LAN addresses (for example 192.168.100).');
    }
    base = raw;
  } else {
    throw new ValidationError('Enter a private IPv4 address or /24 subnet such as 192.168.100.1 or 192.168.100.0/24.');
  }
  const [a, b] = base.split('.').map(Number);
  return `${a}.${b === undefined ? 0 : base.split('.')[1]}.${base.split('.')[2]}`;
}

function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, num) => String.fromCodePoint(Number(num)));
}

export function htmlTitle(body = '') {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(body ?? ''));
  if (!match) return null;
  const title = decodeEntities(match[1]).replace(/\s+/g, ' ').trim();
  return title ? title.slice(0, 120) : null;
}

/** Classify a router admin HTTP response without following any external links. */
export function classifyRouterPage({ status = 0, body = '', headers = {} } = {}) {
  const headerServer = headers.server ?? headers.Server ?? '';
  const server = Array.isArray(headerServer) ? headerServer.join(' ') : String(headerServer ?? '');
  const text = `${String(body ?? '').slice(0, 32768)}\n${server}`;
  let adapter = null;
  if (/GetRandCount|login\.cgi|hwonttoken|Huawei|EchoLife|HS8145|HG8145|HG8245|ChinaNet/i.test(text)) adapter = 'huawei';
  else if (/luci|openwrt|uhttpd/i.test(text)) adapter = 'openwrt';
  const authChallenge = status === 401 || status === 403;
  const adminMarkers = /<input[^>]+type\s*=\s*["']?password|login|log\s*in|sign\s*in|admin|router|web\s*management|password|luci|wireless/i.test(text);
  return {
    adapter,
    isAdmin: Boolean(adapter || authChallenge || adminMarkers),
    title: htmlTitle(body),
    server: server.slice(0, 80) || null,
  };
}

function rawGet(ip, path, { port = 80, timeoutMs = 900, maxBody = 32768 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = http.request(
      {
        host: ip,
        port,
        path,
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          'User-Agent': 'WiFiGuard-Scanner/1.0',
          Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
          Connection: 'close',
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          if (total >= maxBody) return;
          const remaining = maxBody - total;
          const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          chunks.push(slice);
          total += slice.length;
        });
        res.on('end', () => {
          done({
            reachable: true,
            status: res.statusCode ?? 0,
            headers: res.headers ?? {},
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', () => done({ reachable: true, status: res.statusCode ?? 0, headers: res.headers ?? {}, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', () => done({ reachable: false }));
    req.end();
  });
}

/**
 * Probe http://<ip>/ for a router admin page. Only a single same-host redirect
 * is followed; the probe never leaves the scanned host.
 */
export async function probeRouterHttp(ip, { port = 80, timeoutMs = 900 } = {}) {
  const first = await rawGet(ip, '/', { port, timeoutMs });
  if (!first.reachable) return { ip, url: `http://${ip}:${port}/`, reachable: false };
  let response = first;
  let path = '/';
  const location = response.headers?.location;
  if (response.status >= 300 && response.status < 400 && typeof location === 'string') {
    if (location.startsWith('/')) {
      path = location.slice(0, 160);
      const second = await rawGet(ip, path, { port, timeoutMs });
      if (second.reachable) response = second;
    } else if (location.startsWith(`http://${ip}:${port}/`) || location.startsWith(`http://${ip}/`)) {
      try {
        const parsed = new URL(location);
        path = parsed.pathname.slice(0, 160) || '/';
        const second = await rawGet(ip, path, { port, timeoutMs });
        if (second.reachable) response = second;
      } catch {
        /* keep the first response */
      }
    }
  }
  const classified = classifyRouterPage(response);
  const isDefaultPort = port === 80;
  return {
    ip,
    url: `http://${ip}${isDefaultPort ? '' : `:${port}`}${path === '/' ? '/' : path}`,
    reachable: true,
    status: response.status,
    ...classified,
  };
}

/**
 * Scan a private /24 subnet for hosts answering HTTP on the admin port.
 * Runs with a bounded worker pool and a short timeout per host.
 */
export async function scanSubnet({
  base = '192.168.100',
  port = 80,
  concurrency = 32,
  timeoutMs = 900,
  probe = probeRouterHttp,
} = {}) {
  const prefix = normalizeSubnetBase(base);
  const started = Date.now();
  const ips = Array.from({ length: 254 }, (_, index) => `${prefix}.${index + 1}`);
  const hosts = [];
  let cursor = 0;
  const safeConcurrency = Math.max(1, Math.min(64, Number(concurrency) || 32));
  const worker = async () => {
    while (cursor < ips.length) {
      const index = cursor;
      cursor += 1;
      const ip = ips[index];
      try {
        const result = await probe(ip, { port, timeoutMs });
        if (result?.reachable) hosts.push({ ...result, ip });
      } catch {
        /* unreachable or malformed response: move on */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(safeConcurrency, ips.length) }, worker));

  const ipSort = (a, b) => {
    const an = a.ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
    const bn = b.ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
    return an - bn;
  };
  hosts.sort(ipSort);
  const routers = hosts.filter((host) => host.isAdmin);
  return {
    base: prefix,
    subnet: `${prefix}.0/24`,
    scanned: ips.length,
    found: hosts.length,
    routers,
    hosts,
    took_ms: Date.now() - started,
  };
}

// ----------------------------------------------------------------- WiFi scan

function bandFromFrequency(frequency) {
  const f = Number(frequency);
  if (!Number.isFinite(f) || f <= 0) return 'Unknown';
  if (f >= 5925) return '6GHz';
  if (f >= 4900) return '5GHz';
  if (f >= 2400 && f <= 2500) return '2.4GHz';
  return 'Unknown';
}

function signalPercentFromDbm(dbm) {
  const value = Number(dbm);
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(2 * (value + 100))));
}

function dbmFromPercent(percent) {
  const value = Number(percent);
  if (!Number.isFinite(value)) return null;
  return Math.round(value / 2 - 100);
}

export function securityFromCapabilities(capabilities = '') {
  const text = String(capabilities ?? '');
  if (/WPA3|SAE/i.test(text)) return 'WPA3';
  if (/RSN|WPA2/i.test(text)) return /802\.1X|EAP/i.test(text) ? 'WPA2-Enterprise' : 'WPA2';
  if (/WPA/i.test(text)) return /802\.1X|EAP/i.test(text) ? 'WPA-Enterprise' : 'WPA';
  if (/WEP/i.test(text)) return 'WEP';
  return 'Open';
}

function finalizeNetworks(list) {
  const seen = new Map();
  for (const item of list) {
    if (!item || !item.ssid) continue;
    const key = `${item.bssid ?? ''}|${item.ssid}`;
    if (!seen.has(key)) seen.set(key, item);
    else {
      const prev = seen.get(key);
      if ((item.signal_dbm ?? -999) > (prev.signal_dbm ?? -999)) seen.set(key, item);
    }
  }
  return [...seen.values()].sort((a, b) => (b.signal_dbm ?? -999) - (a.signal_dbm ?? -999));
}

export function parseTermuxWifiScan(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? ''));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const networks = parsed.map((entry) => {
    const rssi = Number(entry.rssi ?? entry.RSSI ?? entry.signal);
    const level = Number(entry.level);
    const signalDbm = Number.isFinite(rssi) && rssi < 0 ? Math.round(rssi) : Number.isFinite(rssi) && rssi > 0 ? rssi : null;
    const percent = Number.isFinite(signalDbm) ? signalPercentFromDbm(signalDbm) : Number.isFinite(level) ? Math.max(0, Math.min(100, level * 25)) : null;
    const frequency = Number(entry.frequency ?? entry.freq);
    return {
      ssid: String(entry.ssid ?? entry.SSID ?? '').trim(),
      bssid: String(entry.bssid ?? entry.BSSID ?? entry.mac ?? '').toLowerCase() || null,
      signal_dbm: signalDbm,
      signal_percent: percent,
      security: securityFromCapabilities(entry.capabilities ?? entry.security ?? ''),
      capabilities: String(entry.capabilities ?? entry.security ?? '').slice(0, 160) || null,
      frequency: Number.isFinite(frequency) && frequency > 0 ? frequency : null,
      band: bandFromFrequency(frequency),
    };
  });
  return finalizeNetworks(networks);
}

function splitNmcli(line) {
  const fields = [];
  let current = '';
  let escaped = false;
  for (const ch of line) {
    if (escaped) {
      current += ch;
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === ':') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

export function parseNmcliWifi(text) {
  const networks = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const fields = splitNmcli(line);
    if (fields.length < 4) continue;
    const [ssid, bssid, signalRaw, securityRaw, freqRaw] = fields;
    const signalDbm = dbmFromPercent(signalRaw);
    const frequency = Number.parseInt(String(freqRaw ?? '').trim(), 10);
    networks.push({
      ssid: ssid.trim(),
      bssid: bssid.trim().toLowerCase() || null,
      signal_dbm: signalDbm,
      signal_percent: Number.isFinite(Number(signalRaw)) ? Math.max(0, Math.min(100, Number(signalRaw))) : signalPercentFromDbm(signalDbm),
      security: securityFromCapabilities(securityRaw),
      capabilities: securityRaw || null,
      frequency: Number.isFinite(frequency) && frequency > 0 ? frequency : null,
      band: bandFromFrequency(frequency),
    });
  }
  return finalizeNetworks(networks);
}

export function parseIwScan(text) {
  const networks = [];
  let current = null;
  const push = () => {
    if (!current || !current.ssid) return;
    const security = securityFromCapabilities(current.capabilities);
    networks.push({
      ssid: current.ssid,
      bssid: current.bssid,
      signal_dbm: current.signal_dbm,
      signal_percent: signalPercentFromDbm(current.signal_dbm),
      security,
      capabilities: current.capabilities || null,
      frequency: current.frequency,
      band: bandFromFrequency(current.frequency),
    });
  };
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const bssMatch = /^BSS\s+([0-9a-f:]{17})/i.exec(line);
    if (bssMatch) {
      push();
      current = { bssid: bssMatch[1].toLowerCase(), ssid: '', signal_dbm: null, frequency: null, capabilities: '' };
      continue;
    }
    if (!current) continue;
    const signalMatch = /^signal:\s*(-?\d+(?:\.\d+)?)\s*dBm/i.exec(line);
    if (signalMatch) current.signal_dbm = Math.round(Number(signalMatch[1]));
    const freqMatch = /^freq:\s*(\d+(?:\.\d+)?)/i.exec(line);
    if (freqMatch) current.frequency = Math.round(Number(freqMatch[1]));
    const ssidMatch = /^SSID:\s*(.*)$/.exec(line);
    if (ssidMatch) current.ssid = ssidMatch[1].trim();
    const capMatch = /^capability:\s*(.*)$/i.exec(line);
    if (capMatch) current.capabilities = capMatch[1].trim();
  }
  push();
  return finalizeNetworks(networks);
}

/**
 * Detect the default IPv4 gateway of the Local Agent host. Used by the
 * "Connect via IP" button in a browser. Android calls WifiManager directly via
 * the native bridge instead.
 */
export function parseIpRouteDefault(text = '') {
  const match = /^default\s+via\s+(\d{1,3}(?:\.\d{1,3}){3})/m.exec(String(text ?? ''));
  return match && isPrivateIpv4(match[1]) ? match[1] : null;
}

function decodeProcRouteGateway(hex) {
  if (!/^[0-9a-fA-F]{8}$/.test(String(hex ?? ''))) return null;
  const bytes = [6, 4, 2, 0].map((shift) => Number.parseInt(String(hex).slice(shift, shift + 2), 16));
  return bytes.join('.');
}

export function parseProcNetRoute(text = '') {
  for (const line of String(text ?? '').split(/\r?\n/).slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    if (parts[1] !== '00000000') continue;
    const gateway = decodeProcRouteGateway(parts[2]);
    if (gateway && isPrivateIpv4(gateway)) return gateway;
  }
  return null;
}

export async function getDefaultGateway({ runner = new LocalRunner(), routeFile = '/proc/net/route' } = {}) {
  try {
    const ipRoute = await runner.run('ip', ['route', 'show', 'default'], { timeoutMs: 2500 });
    if (ipRoute.code === 0) {
      const ip = parseIpRouteDefault(ipRoute.stdout);
      if (ip) return { ip, source: 'ip-route' };
    }
  } catch {
    /* fall back to /proc/net/route */
  }
  try {
    const fs = await import('node:fs/promises');
    const raw = await fs.readFile(routeFile, 'utf8');
    const ip = parseProcNetRoute(raw);
    if (ip) return { ip, source: 'proc-net-route' };
  } catch {
    /* unavailable */
  }
  return { ip: null, source: 'unavailable' };
}

/** Resolve the SSID this host is currently associated with, if any. */
export async function detectConnectedSsid({ runner = new LocalRunner(), timeoutMs = 3500 } = {}) {
  try {
    const termux = await runner.run('termux-wifi-connectioninfo', [], { timeoutMs });
    if (termux.code === 0) {
      try {
        const parsed = JSON.parse(termux.stdout);
        const ssid = String(parsed?.ssid ?? '').trim();
        if (ssid && !/^<.*>$/.test(ssid) && ssid !== 'unknown ssid') return ssid;
      } catch {
        /* keep trying */
      }
    }
  } catch {
    /* try iwgetid */
  }
  try {
    const iwgetid = await runner.run('iwgetid', ['-r'], { timeoutMs });
    const ssid = String(iwgetid.stdout ?? '').trim();
    if (iwgetid.code === 0 && ssid) return ssid;
  } catch {
    /* try nmcli */
  }
  try {
    const nmcli = await runner.run('nmcli', ['-t', '-f', 'active,ssid', 'dev', 'wifi'], { timeoutMs });
    if (nmcli.code === 0) {
      for (const line of String(nmcli.stdout ?? '').split(/\r?\n/)) {
        const match = /^yes:(.*)$/i.exec(line.trim());
        const ssid = match?.[1]?.replace(/\\:/g, ':').trim();
        if (ssid) return ssid;
      }
    }
  } catch {
    /* no connected WiFi detected */
  }
  return null;
}

/**
 * Read the saved passphrase for the CURRENTLY CONNECTED network only, using
 * NetworkManager's own secret lookup. This never cracks, guesses or scans for
 * third-party keys: NetworkManager returns a secret only for a connection owned
 * by the invoking user/policy. The caller must pass the SSID that was just
 * detected as active.
 */
export async function readSavedWifiPassword(connectedSsid, { runner = new LocalRunner(), timeoutMs = 4000 } = {}) {
  const ssid = typeof connectedSsid === 'string' ? connectedSsid.trim() : '';
  if (!ssid) {
    return {
      password: null,
      source: null,
      available: false,
      reason: 'No WiFi network is currently connected on the Local Agent host.',
    };
  }
  try {
    const result = await runner.run('nmcli', ['-s', '-g', '802-11-wireless-security.psk', 'connection', 'show', ssid], {
      timeoutMs,
    });
    const value = String(result.stdout ?? '').trim().replace(/\r?\n.*$/s, '');
    if (result.code === 0 && value && !/^Error|^error:|No such|not found/i.test(value) && !/[\u0000-\u001f]/.test(value)) {
      return { password: value, source: 'nmcli', available: true, reason: null };
    }
    const detail = String(result.stderr || result.stdout || '').trim();
    return {
      password: null,
      source: null,
      available: false,
      reason: /not authorized|insufficient|permission|denied/i.test(detail)
        ? 'The Local Agent is not authorized to read NetworkManager secrets for this connection. Enter the WiFi password manually.'
        : 'No saved password is readable from the Local Agent host for this network. Enter the WiFi password manually (the router admin login does not need it).',
    };
  } catch {
    return {
      password: null,
      source: null,
      available: false,
      reason: 'This host has no saved-password helper (NetworkManager is not available). Enter the WiFi password manually.',
    };
  }
}

/**
 * Best-effort WiFi scan on the Local Agent host. Android phones scan with
 * their own radio in the app; this endpoint works when the agent runs on a
 * Linux laptop or router with termux-api / nmcli / iw available.
 * With `includeSavedPassword`, the saved key is looked up ONLY for the network
 * this host is currently connected to, and only if NetworkManager permits it.
 */
export async function scanWifiNetworks({
  runner = new LocalRunner(),
  timeoutMs = 7000,
  includeSavedPassword = false,
} = {}) {
  const attempts = [];
  let result = null;

  try {
    const termux = await runner.run('termux-wifi-scaninfo', [], { timeoutMs });
    if (termux.code === 0) {
      attempts.push('termux-wifi-scaninfo');
      result = {
        available: true,
        source: 'termux',
        networks: parseTermuxWifiScan(termux.stdout),
        note: 'Scanned on this device with Termux:API. Only networks in range are listed; no third-party passwords are read.',
      };
    }
  } catch {
    /* try the next tool */
  }

  if (!result) {
    try {
      const nmcli = await runner.run(
        'nmcli',
        ['-t', '-f', 'SSID,BSSID,SIGNAL,SECURITY,FREQ', 'device', 'wifi', 'list', '--rescan', 'yes'],
        { timeoutMs },
      );
      if (nmcli.code === 0) {
        const networks = parseNmcliWifi(nmcli.stdout);
        if (networks.length) {
          attempts.push('nmcli');
          result = {
            available: true,
            source: 'nmcli',
            networks,
            note: 'Scanned with NetworkManager (nmcli). Only networks in range are listed.',
          };
        }
      }
    } catch {
      /* try the next tool */
    }
  }

  if (!result) {
    try {
      const dev = await runner.run('iw', ['dev'], { timeoutMs: 3000 });
      if (dev.code === 0) {
        const iface = /Interface\s+(\S+)/.exec(dev.stdout)?.[1];
        if (iface) {
          const scan = await runner.run('iw', ['dev', iface, 'scan'], { timeoutMs });
          if (scan.code === 0) {
            const networks = parseIwScan(scan.stdout);
            if (networks.length) {
              attempts.push(`iw:${iface}`);
              result = {
                available: true,
                source: 'iw',
                networks,
                note: `Scanned with iw on ${iface}. Only networks in range are listed.`,
              };
            }
          }
        }
      }
    } catch {
      /* no WiFi scan tool available */
    }
  }

  if (!result) {
    return {
      available: false,
      source: 'unsupported',
      networks: [],
      connected_ssid: null,
      saved_password_available: false,
      saved_password: null,
      password_source: null,
      password_note:
        'No saved password can be read here. Enter the WiFi password manually, or sign in through the router admin page. WiFiGuard never cracks or brute-forces third-party WiFi.',
      reason:
        'No WiFi scan tool (termux-wifi-scaninfo, nmcli or iw) is available on the Local Agent host. ' +
        'Open the WiFi Scan screen in the Android app to scan with the phone radio, or use the router admin login flow.',
      note: 'The Local Agent cannot scan radio frequencies by itself; WiFi scanning needs the phone app or a host adapter.',
      attempts,
    };
  }

  const connectedSsid = await detectConnectedSsid({ runner, timeoutMs: 3000 });
  let saved = { password: null, source: null, available: false, reason: null };
  if (includeSavedPassword) {
    saved = await readSavedWifiPassword(connectedSsid, { runner, timeoutMs: 4000 });
  }
  const networks = result.networks.map((network) => {
    const connected = Boolean(connectedSsid && network.ssid === connectedSsid);
    const item = { ...network, connected };
    if (connected && includeSavedPassword && saved.password) {
      item.saved_password = saved.password;
      item.saved_password_source = saved.source;
    }
    return item;
  });
  const connectedNetwork = networks.find((network) => network.connected) ?? null;
  return {
    ...result,
    networks,
    connected_ssid: connectedSsid,
    connected_network: connectedNetwork
      ? { ssid: connectedNetwork.ssid, bssid: connectedNetwork.bssid, security: connectedNetwork.security, signal_dbm: connectedNetwork.signal_dbm }
      : null,
    saved_password_available: Boolean(includeSavedPassword && saved.password),
    saved_password: includeSavedPassword && saved.password ? saved.password : null,
    password_source: includeSavedPassword ? saved.source : null,
    password_note: includeSavedPassword
      ? saved.password
        ? 'Saved password retrieved only for the WiFi network this agent is currently connected to.'
        : saved.reason
      : 'Sign in to reveal a saved password for the currently connected network, when the Local Agent host legitimately allows it. WiFiGuard never cracks or brute-forces third-party WiFi.',
    reason: null,
    attempts,
  };
}

export { HOST_RE };
