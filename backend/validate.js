import { ValidationError } from './errors.js';

const MAC_RE = /^[0-9a-f]{2}([:-][0-9a-f]{2}){5}$/i;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
export const ADAPTER_KINDS = ['auto', 'huawei', 'openwrt', 'mock'];
export const MAX_SSID_BYTES = 32;

/** Canonical lower-case, colon-separated MAC address. Throws ValidationError on bad input. */
export function normalizeMac(value) {
  if (typeof value !== 'string') throw new ValidationError('Invalid MAC address.');
  const trimmed = value.trim();
  if (!MAC_RE.test(trimmed)) {
    throw new ValidationError(`Invalid MAC address: "${String(value).slice(0, 40)}".`);
  }
  return trimmed.toLowerCase().replaceAll('-', ':');
}

/** Strict dotted-quad IPv4 validation (no hostnames, ports or leading zeros). */
export function validateIpv4(value, { field = 'Router IP address', allowEmpty = false } = {}) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    if (allowEmpty) return null;
    throw new ValidationError(`${field} is required, for example 192.168.100.1.`);
  }
  if (typeof value !== 'string') throw new ValidationError(`${field} must be an IPv4 address such as 192.168.100.1.`);
  const trimmed = value.trim();
  const parts = trimmed.split('.');
  const valid =
    parts.length === 4 &&
    parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
  if (!valid || trimmed === '0.0.0.0') {
    throw new ValidationError(`${field} must be a valid IPv4 address such as 192.168.100.1.`);
  }
  return trimmed;
}

export function isIpv4(value) {
  try {
    validateIpv4(value);
    return true;
  } catch {
    return false;
  }
}

function validateSsid(value, label, { required = true } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new ValidationError(`${label} is required.`);
    return null;
  }
  if (typeof value !== 'string') throw new ValidationError(`${label} must be text.`);
  const ssid = value;
  if (ssid.length === 0) {
    if (required) throw new ValidationError(`${label} cannot be empty.`);
    return null;
  }
  if (CONTROL_CHAR_RE.test(ssid)) {
    throw new ValidationError(`${label} cannot contain control characters or line breaks.`);
  }
  if (ssid.trim().length === 0) throw new ValidationError(`${label} cannot be only spaces.`);
  if (Buffer.byteLength(ssid, 'utf8') > MAX_SSID_BYTES) {
    throw new ValidationError(`${label} must be ${MAX_SSID_BYTES} bytes or fewer (about 32 English characters).`);
  }
  return ssid;
}

export function validateLogin(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Request body must be a JSON object.');
  }
  const ip = validateIpv4(body.ip);
  const adapter = body.adapter === undefined || body.adapter === null || body.adapter === '' ? 'auto' : body.adapter;
  if (!ADAPTER_KINDS.includes(adapter)) {
    throw new ValidationError(`Unknown adapter "${String(adapter).slice(0, 20)}". Use auto, huawei, openwrt or mock.`);
  }
  // Demo mode and OpenWrt (ubus/SSH access) do not authenticate with a web password.
  const credentialsOptional = adapter === 'mock' || adapter === 'openwrt';
  const rawUsername = typeof body.username === 'string' ? body.username.trim() : '';
  if (!rawUsername && !credentialsOptional) {
    throw new ValidationError('Admin username is required.');
  }
  const username = rawUsername || (adapter === 'mock' ? 'demo' : 'root');
  if (username.length > 64 || CONTROL_CHAR_RE.test(username)) {
    throw new ValidationError('Admin username is not valid.');
  }
  const rawPassword = body.password === undefined || body.password === null ? '' : body.password;
  if (typeof rawPassword !== 'string') throw new ValidationError('Admin password must be text.');
  if (rawPassword.length === 0 && !credentialsOptional) {
    throw new ValidationError('Admin password is required.');
  }
  if (rawPassword.length > 128) throw new ValidationError('Admin password is too long.');
  if (body.super_admin !== undefined && typeof body.super_admin !== 'boolean') {
    throw new ValidationError('super_admin must be true or false.');
  }
  const superAdmin = body.super_admin === true;
  // A custom username may be supplied when the super-admin toggle is on; otherwise default to the typed one.
  return { ip, username, password: rawPassword, superAdmin, adapter };
}

export function validateWifiUpdate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Request body must be a JSON object.');
  }
  const ssid24 = validateSsid(body.ssid_24, '2.4G SSID');
  const ssid5 = validateSsid(body.ssid_5, '5G SSID');
  const guestSsid = validateSsid(body.guest_ssid, 'Guest SSID', { required: false });

  if (typeof body.password !== 'string') {
    throw new ValidationError('WiFi password is required.');
  }
  const password = body.password;
  if (password.length < 8 || password.length > 63) {
    throw new ValidationError('WiFi password must be between 8 and 63 characters.');
  }
  if (!PRINTABLE_ASCII_RE.test(password)) {
    throw new ValidationError('WiFi password can only use printable ASCII characters (letters, numbers and symbols).');
  }
  if (body.logout_all !== undefined && typeof body.logout_all !== 'boolean') {
    throw new ValidationError('logout_all must be true or false.');
  }
  if (guestSsid && (guestSsid === ssid24 || guestSsid === ssid5)) {
    throw new ValidationError('Guest SSID must be different from the 2.4G and 5G SSIDs.');
  }
  const logoutAll = Boolean(body.logout_all);
  return {
    ssid_24: ssid24,
    ssid_5: ssid5,
    guest_ssid: guestSsid,
    ssid24,
    ssid5,
    guestSsid,
    password,
    logout_all: logoutAll,
    logoutAll,
  };
}

export const HOTSPOT_BLOCK_MODES = ['auto_block', 'ask_first', 'log_only'];
export const HOTSPOT_BLOCK_DURATIONS = ['permanent', '1h', '6h', '24h'];

function asBool(value, name, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new ValidationError(`${name} must be true or false.`);
  return value;
}

export function validateHotspotSettings(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Request body must be a JSON object.');
  }
  const mode = body.block_mode ?? 'auto_block';
  if (!HOTSPOT_BLOCK_MODES.includes(mode)) {
    throw new ValidationError(`block_mode must be one of: ${HOTSPOT_BLOCK_MODES.join(', ')}.`);
  }
  const duration = body.block_duration ?? 'permanent';
  if (!HOTSPOT_BLOCK_DURATIONS.includes(duration)) {
    throw new ValidationError(`block_duration must be one of: ${HOTSPOT_BLOCK_DURATIONS.join(', ')}.`);
  }
  const ttlRaw = body.ttl_threshold ?? 63;
  const ttl = Number(ttlRaw);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 255) {
    throw new ValidationError('ttl_threshold must be an integer between 1 and 255.');
  }
  const rulesIn = body.rules && typeof body.rules === 'object' && !Array.isArray(body.rules) ? body.rules : {};
  const notificationsIn = body.notifications && typeof body.notifications === 'object' && !Array.isArray(body.notifications) ? body.notifications : {};
  const whitelistIn = Array.isArray(body.whitelist) ? body.whitelist : (body.whitelist === undefined ? undefined : null);
  if (whitelistIn === null) throw new ValidationError('whitelist must be an array of MAC addresses.');
  const whitelist = whitelistIn === undefined ? undefined : [...new Set(whitelistIn.map((v) => normalizeMac(v)))].slice(0, 200);
  return {
    enabled: asBool(body.enabled, 'enabled', true),
    block_mode: mode,
    block_duration: duration,
    ttl_threshold: ttl,
    rules: {
      ttl: asBool(rulesIn.ttl, 'rules.ttl', true),
      nat: asBool(rulesIn.nat, 'rules.nat', true),
      fingerprint: asBool(rulesIn.fingerprint, 'rules.fingerprint', true),
      hostname: asBool(rulesIn.hostname, 'rules.hostname', true),
    },
    notifications: {
      push: asBool(notificationsIn.push, 'notifications.push', true),
      sound: asBool(notificationsIn.sound, 'notifications.sound', false),
      vibration: asBool(notificationsIn.vibration, 'notifications.vibration', false),
    },
    ...(whitelist !== undefined ? { whitelist } : {}),
  };
}

export function validateHotspotAction(body = {}) {
  if (body === undefined || body === null) return { duration: null };
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Request body must be a JSON object.');
  }
  const duration = body.duration ?? null;
  if (duration === null || duration === undefined || duration === '') return { duration: null };
  if (!HOTSPOT_BLOCK_DURATIONS.includes(duration)) {
    throw new ValidationError(`duration must be one of: ${HOTSPOT_BLOCK_DURATIONS.join(', ')}.`);
  }
  return { duration };
}

export function validateTelemetry(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Request body must be a JSON object.');
  }
  const mac = body.mac !== undefined && body.mac !== null && body.mac !== '' ? normalizeMac(body.mac) : null;
  const ip = body.ip !== undefined && body.ip !== null && body.ip !== '' ? validateIpv4(body.ip, { field: 'Device IP address' }) : null;
  if (!mac && !ip) throw new ValidationError('Telemetry needs the device mac or ip so it can be matched.');

  const out = { mac, ip, ttl: null, user_agent: null, fingerprint: null };
  if (body.ttl !== undefined && body.ttl !== null) {
    const ttl = typeof body.ttl === 'string' && /^\d{1,3}$/.test(body.ttl) ? Number(body.ttl) : body.ttl;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > 255) {
      throw new ValidationError('Telemetry ttl must be an integer between 1 and 255.');
    }
    out.ttl = ttl;
  }
  for (const [key, limit] of [['user_agent', 300], ['fingerprint', 160]]) {
    const value = body[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') throw new ValidationError(`Telemetry ${key} must be text.`);
    const clean = value.trim();
    if (!clean) continue;
    if (clean.length > limit) throw new ValidationError(`Telemetry ${key} is too long.`);
    if (CONTROL_CHAR_RE.test(clean)) throw new ValidationError(`Telemetry ${key} contains control characters.`);
    out[key] = clean;
  }
  if (out.ttl === null && !out.user_agent && !out.fingerprint) {
    throw new ValidationError('Telemetry needs at least one of ttl, user_agent or fingerprint.');
  }
  return out;
}

/**
 * Manual bundle/plan settings. Used only when the router does not expose a
 * plan (WAN/PPPoE/service/TR-069). An empty name and null quota clears the
 * manual override, returning the pill to "Unknown Bundle".
 */
export function validatePlanSettings(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Request body must be a JSON object.');
  }
  let name = null;
  if (body.name !== undefined && body.name !== null) {
    if (typeof body.name !== 'string') throw new ValidationError('Plan name must be text.');
    const trimmed = body.name.trim();
    if (trimmed.length > 60) throw new ValidationError('Plan name must be 60 characters or fewer.');
    if (CONTROL_CHAR_RE.test(trimmed)) throw new ValidationError('Plan name contains invalid control characters.');
    name = trimmed || null;
  }
  let quotaGb = null;
  const rawQuota = body.quota_gb;
  if (rawQuota !== undefined && rawQuota !== null && rawQuota !== '') {
    const n = typeof rawQuota === 'string' ? Number(rawQuota) : rawQuota;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 1_000_000) {
      throw new ValidationError('Quota must be a number of GB between 0 and 1,000,000.');
    }
    quotaGb = n === 0 ? 0 : Math.round(n * 100) / 100;
  }
  if (!name && quotaGb === null) {
    return { name: null, quota_bytes: null, quota_gb: null };
  }
  return {
    name,
    quota_gb: quotaGb,
    quota_bytes: quotaGb === null ? null : Math.round(quotaGb * 1024 * 1024 * 1024),
  };
}

export { CONTROL_CHAR_RE, PRINTABLE_ASCII_RE };
