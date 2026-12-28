/**
 * Optional bridge to the WiFiGuard Android wrapper. In a regular browser every
 * helper degrades cleanly: the PWA uses the Local Agent HTTP API instead.
 */
export function nativeBridge() {
  try {
    return window.WiFiGuardNative ?? null;
  } catch {
    return null;
  }
}

export function hasNativeBridge() {
  const bridge = nativeBridge();
  return Boolean(bridge && typeof bridge === 'object');
}

export function nativeGatewayIp() {
  try {
    const value = nativeBridge()?.getGatewayIp?.();
    return typeof value === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(value.trim()) ? value.trim() : null;
  } catch {
    return null;
  }
}

export function nativeAgentUrl() {
  try {
    const value = nativeBridge()?.getAgentUrl?.();
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

export function nativeSetAgentUrl(url) {
  try {
    const bridge = nativeBridge();
    if (!bridge || typeof bridge.setAgentUrl !== 'function') return false;
    bridge.setAgentUrl(String(url));
    return true;
  } catch {
    return false;
  }
}

export function nativeNotify(title, body) {
  try {
    const bridge = nativeBridge();
    if (!bridge || typeof bridge.notify !== 'function') return false;
    bridge.notify(String(title ?? ''), String(body ?? ''));
    return true;
  } catch {
    return false;
  }
}

export function nativeVibrate(ms = 30) {
  try {
    const bridge = nativeBridge();
    if (!bridge || typeof bridge.vibrate !== 'function') return false;
    bridge.vibrate(Number(ms) || 30);
    return true;
  } catch {
    return false;
  }
}

function normalizeSignalPercent(level, maxLevel) {
  if (!Number.isFinite(level)) return null;
  const max = Number.isFinite(maxLevel) && maxLevel > 0 ? maxLevel : 4;
  return Math.max(0, Math.min(100, Math.round((level / max) * 100)));
}

function normalizeNativeNetwork(item) {
  if (!item || typeof item !== 'object') return null;
  const ssid = typeof item.ssid === 'string' ? item.ssid.trim() : '';
  if (!ssid) return null;
  const dbm = Number.isFinite(Number(item.signal_dbm)) ? Number(item.signal_dbm) : null;
  const percent = Number.isFinite(Number(item.signal_percent))
    ? Math.max(0, Math.min(100, Math.round(Number(item.signal_percent))))
    : dbm !== null
      ? Math.max(0, Math.min(100, Math.round(2 * (dbm + 100))))
      : normalizeSignalPercent(Number(item.level), Number(item.max_level));
  const cap = String(item.capabilities ?? item.security ?? '');
  let security = item.security;
  if (typeof security !== 'string' || !security) {
    if (/WPA3|SAE/i.test(cap)) security = 'WPA3';
    else if (/WPA2|RSN/i.test(cap)) security = 'WPA2';
    else if (/WPA/i.test(cap)) security = 'WPA';
    else if (/WEP/i.test(cap)) security = 'WEP';
    else security = 'Open';
  } else if (item.security === security && /WPA3-PSK|WPA3-SAE|\[/.test(security)) {
    if (/WPA3|SAE/i.test(security)) security = 'WPA3';
    else if (/WPA2|RSN/i.test(security)) security = 'WPA2';
    else if (/WPA/i.test(security)) security = 'WPA';
    else if (/WEP/i.test(security)) security = 'WEP';
    else security = 'Open';
  }
  let band = item.band;
  if (band !== '2.4GHz' && band !== '5GHz' && band !== '6GHz') {
    const freq = Number(item.frequency ?? item.freq_mhz);
    if (Number.isFinite(freq) && freq > 0) {
      if (freq < 3000) band = '2.4GHz';
      else if (freq < 5925) band = '5GHz';
      else band = '6GHz';
    } else band = '';
  }
  return {
    ssid,
    bssid: typeof item.bssid === 'string' ? item.bssid : '',
    signal_dbm: dbm,
    signal_percent: percent,
    security,
    band,
    frequency_mhz: Number.isFinite(Number(item.frequency ?? item.freq_mhz)) ? Number(item.frequency ?? item.freq_mhz) : null,
    connected: Boolean(item.connected),
    saved_password: null,
  };
}

function parsePayload(payload) {
  if (typeof payload === 'string') {
    try {
      return JSON.parse(payload);
    } catch {
      return { ok: false, error: 'The Android WiFi scanner returned an unreadable result.' };
    }
  }
  return payload && typeof payload === 'object' ? payload : null;
}

function finishNativePayload(payload) {
  const data = parsePayload(payload);
  if (!data) return { ok: false, error: 'The Android WiFi scanner returned no result.' };
  if (data.ok === false) return { ok: false, error: data.error || data.reason || 'WiFi scan failed.' };
  const connectedSsid = typeof data.connected_ssid === 'string' && data.connected_ssid ? data.connected_ssid : null;
  const rawNetworks = Array.isArray(data.networks) ? data.networks : [];
  const seen = new Set();
  const networks = [];
  for (const raw of rawNetworks) {
    const net = normalizeNativeNetwork(raw);
    if (!net) continue;
    const key = `${net.ssid}|${net.bssid || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (connectedSsid && net.ssid === connectedSsid) net.connected = true;
    networks.push(net);
  }
  networks.sort((a, b) => Number(b.connected) - Number(a.connected) || (b.signal_percent ?? -1) - (a.signal_percent ?? -1) || a.ssid.localeCompare(b.ssid));
  return {
    ok: true,
    available: true,
    source: 'android',
    connected_ssid: connectedSsid,
    connected_network: networks.find((n) => n.connected) ?? null,
    networks,
    saved_password: null,
    saved_password_available: false,
    password_note:
      'Android does not expose saved WiFi passwords to apps. Sign in and use the Local Agent lookup for the currently connected network if it is authorized.',
    reason: networks.length ? null : 'No WiFi networks were found. Make sure Location is on and try again near a router.',
  };
}

let pendingNativeScan = null;

function settleNativeScan(payload) {
  if (!pendingNativeScan) return;
  const { resolve, timer } = pendingNativeScan;
  pendingNativeScan = null;
  if (timer) clearTimeout(timer);
  resolve(finishNativePayload(payload));
}

/**
 * Ask the Android wrapper to run a WiFi scan. The wrapper requests the runtime
 * permission, calls WifiManager.startScan and then invokes the receiver below.
 */
export function nativeScanWifi({ timeoutMs = 20000 } = {}) {
  const bridge = nativeBridge();
  if (!bridge || typeof bridge.scanWifi !== 'function') {
    return Promise.resolve({ ok: false, unavailable: true, error: 'Native WiFi scanning is not available in this browser.' });
  }
  if (pendingNativeScan) {
    return Promise.resolve({ ok: false, error: 'A WiFi scan is already running.' });
  }
  window.__wifiguardWifiScanResult = (payload) => settleNativeScan(payload);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (!pendingNativeScan) return;
      pendingNativeScan = null;
      resolve({ ok: false, error: 'The WiFi scan timed out. Move closer to the router and try again.' });
    }, timeoutMs);
    pendingNativeScan = { resolve, timer };
    try {
      const immediate = bridge.scanWifi();
      // The wrapper normally calls the JS receiver asynchronously; if a future
      // version returns a JSON string directly, accept that too.
      if (typeof immediate === 'string' && immediate.trim()) settleNativeScan(immediate);
    } catch (error) {
      settleNativeScan({ ok: false, error: error?.message || 'Could not start the Android WiFi scanner.' });
    }
  });
}
