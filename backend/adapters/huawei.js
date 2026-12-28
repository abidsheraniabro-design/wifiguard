import http from 'node:http';
import https from 'node:https';
import { Buffer } from 'node:buffer';
import { RouterAdapter } from './base.js';
import {
  AppError,
  RouterAuthError,
  RouterError,
  RouterPermissionError,
  RouterUnreachableError,
  ValidationError,
} from '../errors.js';
import { isIpv4, normalizeMac } from '../validate.js';

const ROOT_COOKIE = 'Cookie=body:Language:english:id=-1';
const WLAN_PAGE = 'html/amp/wlanbasic/WlanBasic.asp';
const WLAN_REQUEST_FILE = 'html/amp/wlanbasic/WlanBasic.asp';
const DEVICES_PAGE = 'html/bbsp/common/GetLanUserDevInfo.asp';
const DEVICE_DETAIL_PAGE = 'html/bbsp/userdevinfo/userdetdevinfo.asp';
const DEVICE_INFO_PAGE = 'html/ssmp/deviceinfo/deviceinfo.asp';
const WAN_INFO_PAGE = 'html/amp/wan/wan.asp';
const RAND_COUNT_PATH = 'asp/GetRandCount.asp';
const LOGIN_PATH = 'login.cgi';
const TOKEN_PATH = 'html/ssmp/common/GetRandToken.asp';
const LOGOUT_PATH = 'logout.cgi?RequestFile=html/logout.html';
const WIFI_ACTION = 'InternetGatewayDevice.X_HW_DEBUG.WLANConfigAction';
const WIFI_COVER_NODE = 'InternetGatewayDevice.X_HW_DEBUG.AMP.WifiCoverSetWlanBasic';
const USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Mobile) WiFiGuard/1.0';

class SessionExpired extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Decode JavaScript string escapes such as \x2e, \x3a and \" used by HiSilicon pages. */
export function decodeJsString(raw) {
  if (!raw || !raw.includes('\\')) return raw ?? '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 2, i + 4), 16));
      i += 3;
    } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
      out += String.fromCharCode(Number.parseInt(raw.slice(i + 2, i + 6), 16));
      i += 5;
    } else if (next !== undefined) {
      out += next;
      i += 1;
    }
  }
  // \xNN escapes encode UTF-8 bytes one at a time. Decode them back to real text when possible.
  try {
    const bytes = Buffer.from(out, 'latin1');
    const decoded = bytes.toString('utf8');
    if (!decoded.includes('\ufffd')) return decoded;
  } catch {
    /* keep the raw decoding */
  }
  return out;
}

function extractJsCalls(html, ctorName) {
  const callRe = new RegExp(`new\\s+${ctorName}\\s*\\(\\s*((?:"(?:[^"\\\\]|\\\\.)*"\\s*,?\\s*)*)\\)`, 'g');
  const stringRe = /"((?:[^"\\]|\\.)*)"/g;
  const calls = [];
  for (const match of String(html ?? '').matchAll(callRe)) {
    const args = [...match[1].matchAll(stringRe)].map((m) => decodeJsString(m[1]));
    if (args.length) calls.push(args);
  }
  return calls;
}

function jsRows(html, ctorName) {
  const sigRe = new RegExp(`function\\s+${ctorName}\\s*\\(([^)]*)\\)`);
  const signature = sigRe.exec(String(html ?? ''));
  const fields = signature ? signature[1].split(',').map((f) => f.trim()).filter(Boolean) : null;
  return extractJsCalls(html, ctorName).map((args) => {
    const named = fields ? Object.fromEntries(fields.map((field, index) => [field, args[index]])) : null;
    return { args, named };
  });
}

function pick(row, names, fallbackIndex) {
  if (row.named) {
    for (const name of names) {
      if (row.named[name] !== undefined) return row.named[name];
    }
  }
  return row.args[fallbackIndex];
}

function parseIntSafe(value, fallback = 0) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseHms(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const parts = text.split(':').map((p) => Number.parseInt(p, 10));
  if (parts.some((p) => !Number.isFinite(p))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 60 + parts[1] + Math.floor(parts[2] / 60);
  return null;
}

/** Parse the JS objects embedded in WlanBasic.asp into radio records. */
export function parseWlanPage(html) {
  const radioRows = jsRows(html, 'stWlan').filter((row) => {
    const domain = pick(row, ['domain', 'Domain'], 0);
    return typeof domain === 'string' && domain.includes('WLANConfiguration.');
  });
  const pskRows = jsRows(html, 'stPreSharedKey');
  const pskByNode = new Map();
  for (const row of pskRows) {
    const node = pick(row, ['domain', 'Domain', 'pskNode'], 0);
    const psk = pick(row, ['PreSharedKey', 'preSharedKey', 'key', 'Key', 'psk'], 1);
    if (node) pskByNode.set(node, psk ?? '');
  }

  const radios = [];
  for (const row of radioRows) {
    const domain = pick(row, ['domain', 'Domain'], 0);
    const instance = domain.split('.').at(-1);
    const args = row.args;
    const lowerRaw = pick(row, ['lowerLayers', 'LowerLayers', 'lowerLayer'], 23);
    const lowerFromScan = args.slice(20).find((v) => typeof v === 'string' && v.includes('WiFi.Radio.'));
    const lowerLayers = lowerRaw || lowerFromScan || '';
    let band;
    if (lowerLayers.endsWith('.2')) band = '5G';
    else if (lowerLayers.endsWith('.1')) band = '2.4G';
    else band = parseIntSafe(instance, 1) >= 5 ? '5G' : '2.4G';
    const beaconType = pick(row, ['beaconType', 'BeaconType'], 7) || 'WPAand11i';
    let authMode;
    let encModes;
    if (beaconType === '11i') {
      authMode = pick(row, ['IEEE11iAuthenticationMode'], 15) || 'PSKAuthentication';
      encModes = pick(row, ['IEEE11iEncryptionModes'], 14) || 'AESEncryption';
    } else if (beaconType === 'WPA') {
      authMode = pick(row, ['WPAAuthenticationMode'], 13) || 'PSKAuthentication';
      encModes = pick(row, ['WPAEncryptionModes'], 12) || 'TKIPandAESEncryption';
    } else {
      authMode = pick(row, ['X_HW_WPAand11iAuthenticationMode'], 17) || 'PSKAuthentication';
      encModes = pick(row, ['X_HW_WPAand11iEncryptionModes'], 16) || 'TKIPandAESEncryption';
    }
    const enabledRaw = pick(row, ['enable', 'Enable', 'enabled'], 2);
    const advertisedRaw = pick(row, ['advertised', 'SSIDAdvertisementEnabled'], 4);
    radios.push({
      domain,
      instance,
      band,
      ifName: pick(row, ['ifName', 'IfName', 'ifname'], 1) || '',
      ssid: pick(row, ['ssid', 'SSID', 'Ssid'], 3) ?? '',
      enabled: enabledRaw !== '0',
      advertised: advertisedRaw !== '0',
      deviceNum: pick(row, ['deviceNum', 'AssociateNum'], 5) || '32',
      wmm: pick(row, ['wmm', 'WMMEnable'], 6) || '1',
      beaconType,
      authMode,
      encModes,
      rekey: pick(row, ['rekey', 'GroupRekey'], 18) || '3600',
      password: pskByNode.get(`${domain}.PreSharedKey.1`) ?? '',
      pskNode: `${domain}.PreSharedKey.1`,
      lowerLayers,
    });
  }

  // Deduplicate by domain (pages sometimes repeat rows while timers tick).
  const unique = [...new Map(radios.map((radio) => [radio.domain, radio])).values()];
  const byBand = { '2.4G': [], '5G': [] };
  for (const radio of unique) byBand[radio.band].push(radio);
  for (const list of Object.values(byBand)) list.sort((a, b) => parseIntSafe(a.instance) - parseIntSafe(b.instance));

  const choosePrimary = (list) => {
    if (!list.length) return null;
    const preferred = list.find((r) => !r.guest && r.ssid && (list === byBand['5G'] ? parseIntSafe(r.instance) === 5 : parseIntSafe(r.instance) === 1));
    const fallback = list.find((r) => r.ssid);
    return preferred ?? fallback ?? list[0];
  };
  const primary = { '2.4G': choosePrimary(byBand['2.4G']), '5G': choosePrimary(byBand['5G']) };
  const primaryDomains = new Set(Object.values(primary).filter(Boolean).map((r) => r.domain));
  // Extra configured instances (instance 2-4 on 2.4G, 6-8 on 5G) act as guest networks.
  const extras = unique.filter((r) => !primaryDomains.has(r.domain));
  const guest = extras.find((r) => r.ssid) ?? extras[0] ?? null;
  if (guest) guest.guest = true;

  return { radios: unique, primary, guest, html };
}

function findLoginVars(html) {
  const vars = {};
  for (const match of String(html ?? '').matchAll(/var\s+(\w+)\s*=\s*'([^']*)'/g)) vars[match[1]] = match[2];
  return vars;
}

function loginLockState(html) {
  const vars = findLoginVars(html);
  const bad = parseIntSafe(vars.LoginTimes, 0);
  const other = parseIntSafe(vars.ModeCheckTimes, 0);
  const left = parseIntSafe(vars.LockLeftTime, 0);
  const limit = parseIntSafe(vars.errloginlockNum, 3) || 3;
  return {
    locked: vars.FailStat === '1' || ((bad >= limit || other >= limit) && left > 0),
    bad: Math.max(bad, other),
    limit,
    left,
    vars,
  };
}

function findTokenInHtml(html) {
  const tags = String(html ?? '').match(/<input\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    if (!/(?:id|name)\s*=\s*["'](?:hwonttoken|onttoken)["']/i.test(tag)) continue;
    const value = /value\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (value) return value[1];
  }
  const loose = /(?:id|name)\s*=\s*["'](?:hwonttoken|onttoken)["'][^>]*value\s*=\s*["']([^"']+)["']/i.exec(String(html ?? ''));
  return loose?.[1] ?? null;
}

function parseErrCode(body) {
  const match = /ErrCode\s*=\s*["']([^"']+)["']/i.exec(String(body ?? ''));
  return match ? match[1] : null;
}

function looksLikeLoginFailure(res) {
  const body = res.body ?? '';
  if (res.status === 401 || res.status === 403) return true;
  if (/location\.(?:replace|href)\s*\(\s*['"]\/(?:['"]|login\.asp)/i.test(body)) return true;
  if (/pageName\s*=\s*['"]\/['"]/i.test(body)) return true;
  if (/id\s*=\s*["']loginbutton["']/i.test(body)) return true;
  return false;
}

function looksLikeLoginSuccess(res) {
  const body = res.body ?? '';
  return /location\.(?:replace|href)\s*\(\s*['"]index\.asp/i.test(body) || /pageName\s*=\s*['"]index\.asp['"]/i.test(body);
}

/**
 * Adapter for Huawei EchoLife HS8145C5 (and closely related HiSilicon V5 ONTs).
 * Flow: GET / -> POST asp/GetRandCount.asp -> POST login.cgi (base64 password),
 * then live reads of WlanBasic.asp / GetLanUserDevInfo.asp and writes through
 * set.cgi / addcfg.cgi using a fresh page token. It never reboots the ONT.
 */

function jsVar(html, names) {
  for (const name of names) {
    const re = new RegExp(`(?:var\\s+)?${name}\\s*=\\s*['"]([^'"]*)['"]`, 'i');
    const match = re.exec(String(html ?? ''));
    if (match) return match[1].trim();
  }
  return null;
}

function firstIpv4(value) {
  if (typeof value !== 'string') return null;
  const match = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(value);
  if (!match) return null;
  const ip = match[1];
  return isIpv4(ip) && ip !== '0.0.0.0' ? ip : null;
}

/**
 * Extract WAN / network summary from a HiSilicon device-info or WAN page.
 * Firmware fields vary, so this is deliberately tolerant and returns only what
 * it can prove. Used by getNetworkInfo() and unit tests.
 */
export function parseHuaweiNetworkInfo(html) {
  const wanIp = firstIpv4(
    jsVar(html, ['ExternalIPAddress', 'WANIP', 'WAN_IP', 'WanIP', 'WANIPAddress', 'WANIPAddr', 'wanIp', 'X_HW_WANIP']),
  );
  const rawStatus = jsVar(html, ['WANConnectionStatus', 'WAN_ConnectStatus', 'WanStatus', 'WANStatus', 'ConnectionStatus', 'wanStatus']);
  let connected = null;
  if (rawStatus) {
    const lower = rawStatus.toLowerCase();
    if (/disconnect|down|offline|inactive|error|fail/.test(lower)) connected = false;
    else if (/connect|up|online|active|ok/.test(lower)) connected = true;
  }
  if (connected === null && wanIp) connected = true;
  if (connected === null) connected = false;
  const protoRaw = jsVar(html, ['WANConnectionType', 'ConnectionType', 'WANMode', 'WANType', 'WANProto', 'wanMode']);
  let protocol = null;
  if (protoRaw) {
    if (/pppoe/i.test(protoRaw)) protocol = 'PPPoE';
    else if (/ipoe|dhcp/i.test(protoRaw)) protocol = 'IPoE';
    else if (/static/i.test(protoRaw)) protocol = 'Static IP';
    else if (/bridge/i.test(protoRaw)) protocol = 'Bridge';
    else protocol = protoRaw.slice(0, 24);
  }
  const gateway = firstIpv4(jsVar(html, ['WANGateway', 'DefaultGateway', 'WANGateway', 'Gateway']));
  const dnsRaw = jsVar(html, ['DNSServers', 'WANDNS', 'DNS', 'PrimaryDNS']);
  const dns = dnsRaw ? dnsRaw.split(/[,\s]+/).filter((v) => isIpv4(v)) : [];
  const service = jsVar(html, ['ServiceList', 'X_HW_SERVICELIST', 'ServiceName', 'ServiceProfile', 'BundleName', 'PlanName', 'PackageName']);
  const existing = jsVar(html, ['WANConnectionStatus', 'WANConnectionType']);
  if (!wanIp && !rawStatus && !protoRaw && !service && !existing && !/wan/i.test(String(html ?? ''))) return null;
  return {
    wan: { connected, ip: wanIp, gateway, protocol, dns },
    service: service || null,
  };
}

/** Extract plan/bundle hints from a HiSilicon device-info / WAN page. */
export function parseHuaweiPlan(html) {
  const explicit = jsVar(html, ['BundleName', 'PlanName', 'PackageName', 'TR069Bundle', 'X_HW_BUNDLE_NAME']);
  const service = jsVar(html, ['ServiceName', 'ServiceList', 'X_HW_SERVICELIST', 'ServiceProfile']);
  const name = explicit || service;
  if (!name || name === '--' || name === '-') return null;
  return {
    name: name.replace(/\s*,\s*/g, ' · ').slice(0, 80),
    quota_bytes: null,
    source: 'router',
    detail: 'Reported by router service / TR-069 fields',
  };
}

/** Extract cumulative WAN byte counters from a HiSilicon page when present. */
export function parseHuaweiTraffic(html) {
  const rxRaw = jsVar(html, ['WanRxBytes', 'WANRxBytes', 'WAN_RX_BYTES', 'TotalRxBytes', 'WANReceiveBytes', 'RxBytes', 'X_HW_WANRXBYTES']);
  const txRaw = jsVar(html, ['WanTxBytes', 'WANTxBytes', 'WAN_TX_BYTES', 'TotalTxBytes', 'WANSendBytes', 'TxBytes', 'X_HW_WANTXBYTES']);
  const rx = Number.parseInt(rxRaw ?? '', 10);
  const tx = Number.parseInt(txRaw ?? '', 10);
  if (!Number.isFinite(rx) || !Number.isFinite(tx) || rx < 0 || tx < 0) return null;
  if (!rxRaw && !txRaw) return null;
  return { rx_bytes: rx, tx_bytes: tx, source: 'router', estimated: false };
}

export class HuaweiHS8145C5Adapter extends RouterAdapter {
  constructor({ ip = '192.168.100.1', port = 80, requestDelayMs = 120, timeoutMs = 6000, protocol = 'http' } = {}) {
    super();
    this.kind = 'huawei';
    this.live = true;
    this.ip = ip;
    this.port = port;
    this.protocol = protocol;
    this.requestDelayMs = requestDelayMs;
    this.timeoutMs = timeoutMs;
    this.username = null;
    this.password = null;
    this.superAdmin = false;
    this.sessionCookie = null;
    this.model = null;
    this.firmware = null;
    this._authenticated = false;
    this._infoCache = null;
    this._wanCache = null;
  }

  get origin() {
    const defaultPort = this.protocol === 'https' ? 443 : 80;
    return `${this.protocol}://${this.ip}${this.port === defaultPort ? '' : `:${this.port}`}`;
  }

  async #pace() {
    if (this.requestDelayMs > 0) await sleep(this.requestDelayMs);
  }

  async #rawHttp(method, path, { headers = {}, body = null, timeoutMs = this.timeoutMs } = {}) {
    await this.#pace();
    return new Promise((resolve, reject) => {
      const payload = body === null || body === undefined ? null : Buffer.from(body, 'utf8');
      const finalHeaders = {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        Connection: 'close',
        Referer: `${this.origin}/`,
        ...headers,
      };
      if (payload !== null) finalHeaders['Content-Length'] = String(payload.length);
      const lib = this.protocol === 'https' ? https : http;
      const req = lib.request(
        {
          host: this.ip,
          port: this.port,
          path: `/${String(path).replace(/^\/+/, '')}`,
          method,
          headers: finalHeaders,
          timeout: timeoutMs,
          rejectUnauthorized: false,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const rawHeaders = res.headers;
            const setCookie = rawHeaders['set-cookie'] ?? [];
            resolve({
              status: res.statusCode ?? 0,
              headers: rawHeaders,
              setCookie: Array.isArray(setCookie) ? setCookie : [setCookie],
              body: Buffer.concat(chunks).toString('utf8').replace(/^\ufeff/, ''),
            });
          });
        },
      );
      req.on('timeout', () => {
        const error = new Error('request timed out');
        error.code = 'ETIMEDOUT';
        req.destroy(error);
      });
      req.on('error', reject);
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  async #publicHttp(method, path, options = {}) {
    try {
      return await this.#rawHttp(method, path, options);
    } catch (error) {
      if (error instanceof AppError) throw error;
      const code = error?.code ? ` (${error.code})` : '';
      throw new RouterUnreachableError(
        `Could not reach the router at ${this.origin} over HTTP${code}. Check that this device is on the router's WiFi/LAN, the IP address is correct, and the admin page answers on plain HTTP.`,
      );
    }
  }

  #sessionHeaders(extra = {}) {
    return {
      Cookie: this.sessionCookie || ROOT_COOKIE,
      'X-Requested-With': 'XMLHttpRequest',
      ...extra,
    };
  }

  #captureCookie(res) {
    for (const raw of res.setCookie ?? []) {
      const match = /Cookie\w*=[^;]*sid=[^;]+/.exec(raw);
      if (match) {
        this.sessionCookie = match[0];
        return true;
      }
    }
    return false;
  }

  async #fetchRoot() {
    let res = await this.#publicHttp('GET', '/');
    if (res.status >= 400) throw new RouterUnreachableError(`Router web page at ${this.origin} answered HTTP ${res.status}.`);
    const sslPort = /var\s+SSLPort\s*=\s*['"](\d+)['"]/.exec(res.body);
    if (sslPort && !/txt_Username/.test(res.body) && this.protocol === 'http') {
      // Newer firmware redirects plain HTTP to its own TLS port with a Huawei-issued certificate.
      this.protocol = 'https';
      this.port = Number.parseInt(sslPort[1], 10);
      res = await this.#publicHttp('GET', '/');
      if (res.status >= 400) throw new RouterUnreachableError(`Router HTTPS page at ${this.origin} answered HTTP ${res.status}.`);
    }
    return res;
  }

  #isExpired(res) {
    if (res.status === 401 || res.status === 403) return true;
    const body = res.body ?? '';
    return /pageName\s*=\s*['"]\/['"]/i.test(body) || /top\.location\.replace\(\s*['"]\/['"]\s*\)/i.test(body) || body.includes('Waiting...');
  }

  async #request(method, path, { form = null, retry = true, referer, headers = {}, requireSession = true } = {}) {
    if (requireSession && !this.loggedIn) throw new RouterAuthError('Router session is not active. Sign in again.');
    const finalHeaders = { ...headers };
    let body = null;
    if (form !== null) {
      body = new URLSearchParams(form).toString();
      finalHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    if (requireSession) Object.assign(finalHeaders, this.#sessionHeaders());
    else if (!finalHeaders.Cookie) finalHeaders.Cookie = ROOT_COOKIE;
    if (referer) finalHeaders.Referer = `${this.origin}/${String(referer).replace(/^\/+/, '')}`;

    const res = await this.#publicHttp(method, path, { headers: finalHeaders, body });
    if (requireSession && this.#isExpired(res)) {
      if (!retry) throw new SessionExpired('Router session expired');
      await this.#relogin();
      return this.#request(method, path, { form, retry: false, referer, headers, requireSession });
    }
    if (res.status >= 400) throw new RouterError(`Router returned HTTP ${res.status} while reading ${path}.`);
    return res;
  }

  async #relogin() {
    if (!this.username || this.password === null) throw new RouterAuthError('Router session expired. Sign in again.');
    this.loggedIn = false;
    this._authenticated = false;
    this.sessionCookie = null;
    try {
      return await this.#loginInternal();
    } catch (error) {
      if (error instanceof RouterAuthError) {
        throw new RouterAuthError(`Router session expired and automatic sign-in failed: ${error.message}`);
      }
      throw error;
    }
  }

  async #loginInternal() {
    let root = await this.#fetchRoot();
    let lock = loginLockState(root.body);
    if (lock.locked) {
      throw new RouterAuthError(
        'Router login is temporarily locked after too many failed attempts. Wait about a minute, then try again.',
      );
    }

    const rand = await this.#request('POST', RAND_COUNT_PATH, {
      form: {},
      retry: false,
      requireSession: false,
      headers: { Cookie: ROOT_COOKIE },
    });
    const token = String(rand.body ?? '').replace(/^\ufeff/, '').trim().replace(/^"|"$/g, '');
    if (token.length < 8) {
      throw new RouterError('The router did not return a login challenge token. Its firmware may use a different login flow.');
    }

    this.sessionCookie = null;
    const login = await this.#request('POST', LOGIN_PATH, {
      form: {
        UserName: this.username,
        PassWord: Buffer.from(this.password, 'utf8').toString('base64'),
        Language: 'english',
        'x.X_HW_Token': token,
      },
      retry: false,
      requireSession: false,
      headers: { Cookie: ROOT_COOKIE, Referer: `${this.origin}/` },
    });
    const hasSid = this.#captureCookie(login);
    let success = !looksLikeLoginFailure(login) && (hasSid || looksLikeLoginSuccess(login));

    if (!success && !looksLikeLoginFailure(login)) {
      // IP-bound firmware may not send Set-Cookie. Confirm by reading a lightweight authed page.
      const probe = await this.#request('GET', 'index.asp', {
        retry: false,
        requireSession: false,
        headers: { Cookie: this.sessionCookie || ROOT_COOKIE },
      });
      success = probe.status === 200 && !looksLikeLoginFailure(probe);
    }

    if (!success) {
      root = await this.#fetchRoot();
      lock = loginLockState(root.body);
      if (lock.locked) {
        throw new RouterAuthError(
          'Router login is locked after failed attempts. Wait about a minute, then try again with the correct password.',
        );
      }
      const remaining = Math.max(0, lock.limit - lock.bad);
      const used = lock.bad > 0 ? ` (${lock.bad} of ${lock.limit} failed attempts used, ${remaining} left)` : '';
      throw new RouterAuthError(
        `Router rejected the username or password${used}. Check the credentials and try again; Huawei ONTs lock temporarily after ${lock.limit} failures.`,
      );
    }

    this.loggedIn = true;
    this._authenticated = true;
    const product = /var\s+ProductName\s*=\s*['"]([^'"]+)['"]/i.exec(root.body);
    this.model = product?.[1] || this.model || 'Huawei EchoLife ONT';
    return { model: this.model, firmware: this.firmware ?? 'Huawei ONT firmware' };
  }

  async login({ ip, username, password, superAdmin = false } = {}) {
    if (!ip || typeof ip !== 'string') throw new ValidationError('Router IP address is required.');
    if (!username || typeof username !== 'string') throw new ValidationError('Admin username is required.');
    if (typeof password !== 'string' || password.length === 0) throw new ValidationError('Admin password is required.');
    this.ip = ip.trim();
    this.username = username.trim();
    this.password = password;
    this.superAdmin = Boolean(superAdmin);
    return this.#loginInternal();
  }

  async #infoHtml({ fresh = false } = {}) {
    if (!fresh && this._infoCache && Date.now() - this._infoCache.at < 1500) return this._infoCache.html;
    const res = await this.#request('GET', DEVICE_INFO_PAGE, { referer: 'index.asp' });
    this._infoCache = { html: res.body ?? '', at: Date.now() };
    return this._infoCache.html;
  }

  async #wanHtml() {
    if (this._wanCache && Date.now() - this._wanCache.at < 1500) return this._wanCache.html;
    try {
      const res = await this.#request('GET', WAN_INFO_PAGE, { referer: 'index.asp' });
      if (res.status >= 200 && res.status < 300 && /wan|pppoe|connect/i.test(res.body ?? '')) {
        this._wanCache = { html: res.body ?? '', at: Date.now() };
        return this._wanCache.html;
      }
    } catch (error) {
      if (error instanceof RouterAuthError) throw error;
      /* The WAN page path varies by firmware; it is optional. */
    }
    this._wanCache = { html: '', at: Date.now() };
    return '';
  }

  async getNetworkInfo() {
    let body = '';
    try {
      body = await this.#infoHtml();
    } catch (error) {
      if (error instanceof RouterAuthError) throw error;
    }
    let parsed = parseHuaweiNetworkInfo(body);
    if (!parsed || (!parsed.wan.ip && !parsed.wan.protocol)) {
      try {
        const wan = await this.#wanHtml();
        const extra = parseHuaweiNetworkInfo(wan);
        if (extra) parsed = extra;
      } catch (error) {
        if (error instanceof RouterAuthError) throw error;
      }
    }
    if (!parsed) return null;
    const connected = Boolean(parsed.wan.connected && parsed.wan.ip);
    return {
      wan: {
        connected,
        ip: parsed.wan.ip,
        gateway: parsed.wan.gateway,
        protocol: parsed.wan.protocol,
        dns: parsed.wan.dns,
        uptime_s: this._lastUptime ?? null,
      },
      bands: [],
      connected_clients: null,
      service: parsed.service,
      active_network: connected
        ? `${parsed.wan.protocol ?? 'WAN'} · ${parsed.wan.ip}`
        : 'WAN disconnected',
    };
  }

  async getPlan() {
    try {
      const info = parseHuaweiPlan(await this.#infoHtml());
      if (info) return info;
      const wan = await this.#wanHtml();
      return parseHuaweiPlan(wan);
    } catch (error) {
      if (error instanceof RouterAuthError) throw error;
      return null;
    }
  }

  async getTraffic() {
    try {
      const fromInfo = parseHuaweiTraffic(await this.#infoHtml());
      if (fromInfo) return fromInfo;
      return parseHuaweiTraffic(await this.#wanHtml());
    } catch (error) {
      if (error instanceof RouterAuthError) throw error;
      return null;
    }
  }

  async getStatus() {
    let model = this.model;
    let firmware = this.firmware;
    let uptime = null;
    try {
      const body = await this.#infoHtml({ fresh: true });
      const product = /var\s+ProductName\s*=\s*['"]([^'"]+)['"]/i.exec(body) ?? /new\s+stDeviceInfo\(\s*"[^"]*"\s*,\s*"([^"]+)"/i.exec(body);
      const fw = /(?:var\s+)?SoftwareVersion\s*=\s*['"]([^'"]+)['"]/i.exec(body);
      const up = /(?:var\s+)?(?:dev_uptime|uptime)\s*=\s*['"](\d+)['"]/i.exec(body);
      if (product?.[1]) model = product[1];
      if (fw?.[1]) firmware = fw[1];
      if (up?.[1]) uptime = Number.parseInt(up[1], 10);
      this._lastUptime = uptime;
    } catch (error) {
      if (!(error instanceof RouterError) || error instanceof RouterPermissionError) throw error;
    }
    this.model = model;
    this.firmware = firmware;
    return { model: model ?? 'Huawei EchoLife ONT', firmware: firmware ?? 'Huawei ONT firmware', uptime_s: uptime, demo: false };
  }

  async getDevices() {
    const res = await this.#request('GET', DEVICES_PAGE, { referer: 'index.asp' });
    const html = res.body;
    const byMac = new Map();

    const add = (macRaw, fields) => {
      if (!macRaw || !/^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(macRaw.trim())) return;
      const mac = normalizeMac(macRaw);
      if (/^00:00:00:00:00:00$/.test(mac)) return;
      const existing = byMac.get(mac);
      if (!existing || (fields.online && !existing.online) || (!existing.name && fields.name)) {
        byMac.set(mac, { ...existing, ...fields, mac });
      }
    };

    // GetLanUserDevInfo.asp rows: USERDevice (classic) or USERDeviceNew.
    for (const ctor of ['USERDevice', 'USERDeviceNew']) {
      for (const row of jsRows(html, ctor)) {
        const status = pick(row, ['DevStatus', 'Status', 'status'], 6) || 'Online';
        const ip = pick(row, ['IpAddr', 'IPAddress', 'ip'], 1) || '';
        const mac = pick(row, ['MacAddr', 'MACAddress', 'mac'], 2) || '';
        const connection = pick(row, ['PortType', 'Port', 'ConnectInterface'], 7) || '';
        const time = pick(row, ['Time', 'time', 'LeaseTime'], 8);
        const host = pick(row, ['HostName', 'hostName', 'hostname'], 9);
        const alias = pick(row, ['Alias', 'alias', 'Name', 'name'], 13);
        const name = [alias, host].find((v) => v && v.trim() && v.trim() !== '--') || 'Unknown device';
        const ssidMatch = /^SSID\s*(\d+)$/i.exec(String(connection).trim());
        const connectionLabel = ssidMatch ? (Number(ssidMatch[1]) >= 5 ? '5G' : '2.4G') : connection || 'LAN';
        add(mac, {
          ip,
          name: name.trim(),
          online: String(status).toLowerCase() === 'online',
          connection: connectionLabel,
          connected_minutes: parseHms(time),
        });
      }
    }

    // Some firmwares expose a richer table on userdetdevinfo.asp. It is optional and best-effort.
    try {
      const detail = await this.#request('GET', DEVICE_DETAIL_PAGE, { referer: DEVICES_PAGE });
      for (const row of jsRows(detail.body, 'USERDev')) {
        const status = pick(row, ['DevStatus', 'Status'], 6) || 'Online';
        const macRaw = pick(row, ['MacAddr', 'mac'], 2);
        if (!macRaw) continue;
        const mac = normalizeMac(macRaw);
        const existing = byMac.get(mac);
        if (!existing || String(status).toLowerCase() !== 'online') continue;
        const minutes = parseHms(pick(row, ['time', 'Time'], 8));
        if (minutes !== null) existing.connected_minutes = minutes;
        const rssi = parseIntSafe(pick(row, ['RSSI', 'rssi'], 10), NaN);
        if (Number.isFinite(rssi) && rssi !== 0) existing.rssi_dbm = rssi;
      }
    } catch (error) {
      if (error instanceof RouterAuthError) throw error;
      // Detail page is optional; ignore 404/other router errors.
    }

    return [...byMac.values()]
      .filter((device) => device.online)
      .map(({ online, ...device }) => ({ ...device, online: true }))
      .sort((a, b) => String(a.ip).localeCompare(String(b.ip), undefined, { numeric: true }));
  }

  async #readWlan() {
    const res = await this.#request('GET', `${WLAN_PAGE}?2G`, { referer: 'index.asp' });
    const parsed = parseWlanPage(res.body);
    if (!parsed.radios.length) {
      throw new RouterError(
        'This Huawei firmware did not expose a compatible WLAN settings page (WlanBasic.asp). No WiFi settings were changed.',
        { code: 'unsupported_firmware' },
      );
    }
    return parsed;
  }

  publicWifi(state) {
    const primary = {};
    for (const band of ['2.4G', '5G']) {
      if (state.primary[band]) primary[band] = { ssid: state.primary[band].ssid, enabled: state.primary[band].enabled };
    }
    return {
      primary,
      guest: state.guest ? { ssid: state.guest.ssid, enabled: state.guest.enabled, band: state.guest.band } : null,
      updated_at: null,
    };
  }

  async getWifi() {
    const state = await this.#readWlan();
    return this.publicWifi(state);
  }

  async #wlanToken(state) {
    const token = findTokenInHtml(state?.html);
    if (token) return token;
    const res = await this.#request('GET', TOKEN_PATH, { referer: 'index.asp' });
    const fallback = String(res.body ?? '').trim();
    if (!fallback) throw new RouterError('The router did not provide a write token for WiFi changes.');
    return fallback;
  }

  #writeParams(radio, ssid, password, token) {
    return {
      'y.Enable': radio.enabled ? '1' : '0',
      'y.SSID': ssid,
      'y.SSIDAdvertisementEnabled': radio.advertised ? '1' : '0',
      'y.WMMEnable': radio.wmm,
      'y.X_HW_AssociateNum': radio.deviceNum,
      'y.BeaconType': radio.beaconType,
      'y.X_HW_GroupRekey': radio.rekey,
      'k.PreSharedKey': password,
      'c1.ActionType': '0',
      'c2.ActionType': '1',
      'c2.SSIDList': radio.instance,
      ...(radio.beaconType === '11i'
        ? { 'y.IEEE11iAuthenticationMode': radio.authMode, 'y.IEEE11iEncryptionModes': radio.encModes }
        : radio.beaconType === 'WPA'
          ? { 'y.WPAAuthenticationMode': radio.authMode, 'y.WPAEncryptionModes': radio.encModes }
          : {
              'y.X_HW_WPAand11iAuthenticationMode': radio.authMode,
              'y.X_HW_WPAand11iEncryptionModes': radio.encModes,
            }),
      'x.X_HW_Token': token,
    };
  }

  #assertWriteOk(body) {
    const code = parseErrCode(body);
    if (code === null || code === '0x0') return;
    if (code === '0x1') {
      throw new RouterPermissionError(
        'The router denied this WiFi change (ErrCode 0x1). Sign in with the Super-Admin account (telecomadmin) and try again.',
      );
    }
    throw new RouterError(`Router rejected the WiFi change (ErrCode ${code}).`);
  }

  async #runWifiWrite(action) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await action();
      } catch (error) {
        if (error instanceof SessionExpired && attempt === 0) {
          await this.#relogin();
          continue;
        }
        if (error instanceof SessionExpired) {
          throw new RouterAuthError('Router session expired while saving WiFi settings. Please try again.');
        }
        throw error;
      }
    }
    throw new RouterError('WiFi change did not complete.');
  }

  async #applyRadio(domain, ssid, password) {
    return this.#runWifiWrite(async () => {
      const state = await this.#readWlan();
      const radio = state.radios.find((r) => r.domain === domain);
      if (!radio) throw new RouterError('The WiFi radio disappeared from the router settings page. Nothing was changed for it.');
      const token = await this.#wlanToken(state);
      const query = new URLSearchParams({
        c1: WIFI_ACTION,
        w: WIFI_COVER_NODE,
        y: radio.domain,
        k: radio.pskNode,
        c2: WIFI_ACTION,
        RequestFile: WLAN_REQUEST_FILE,
      });
      const res = await this.#request('POST', `set.cgi?${query.toString()}`, {
        form: this.#writeParams(radio, ssid, password, token),
        retry: false,
        referer: `${WLAN_PAGE}?2G`,
      });
      this.#assertWriteOk(res.body);
    });
  }

  async #createGuest(ssid) {
    return this.#runWifiWrite(async () => {
      const state = await this.#readWlan();
      const token = await this.#wlanToken(state);
      const lowerLayers =
        state.primary['2.4G']?.lowerLayers || state.primary['5G']?.lowerLayers || 'InternetGatewayDevice.LANDevice.1.WiFi.Radio.1';
      const query = new URLSearchParams({
        y: 'InternetGatewayDevice.LANDevice.1.WLANConfiguration',
        RequestFile: WLAN_REQUEST_FILE,
      });
      const res = await this.#request('POST', `addcfg.cgi?${query.toString()}`, {
        form: {
          'y.Enable': '1',
          'y.SSID': ssid,
          'y.SSIDAdvertisementEnabled': '1',
          'y.WMMEnable': '1',
          'y.LowerLayers': lowerLayers,
          'y.X_HW_AssociateNum': '32',
          'y.BeaconType': '11i',
          'y.IEEE11iAuthenticationMode': 'PSKAuthentication',
          'y.IEEE11iEncryptionModes': 'AESEncryption',
          'y.X_HW_GroupRekey': '3600',
          'y.IsolationEnable': '1',
          'x.X_HW_Token': token,
        },
        retry: false,
        referer: `${WLAN_PAGE}?2G`,
      });
      this.#assertWriteOk(res.body);
    });
  }

  async updateWifi({ ssid24, ssid5, guestSsid = null, password, logoutAll = false }) {
    const initial = await this.#readWlan();
    for (const [band, ssid] of [['2.4G', ssid24], ['5G', ssid5]]) {
      if (!initial.primary[band]) {
        throw new RouterError(`The router did not report a ${band} WiFi radio, so it could not be updated.`, {
          code: 'radio_not_found',
        });
      }
      if (!ssid) throw new ValidationError(`The ${band} SSID cannot be empty.`);
    }

    const changed = [];
    const warnings = [];
    for (const [target, band, ssid] of [['2.4G', '2.4G', ssid24], ['5G', '5G', ssid5]]) {
      const radio = initial.primary[band];
      await this.#applyRadio(radio.domain, ssid, password);
      changed.push({ target, ssid });
    }

    if (guestSsid) {
      try {
        let state = await this.#readWlan();
        let guest = state.guest;
        if (!guest) {
          await this.#createGuest(guestSsid);
          state = await this.#readWlan();
          guest = state.guest;
          if (!guest) throw new RouterError('The router accepted the guest request but did not expose a new guest network.');
        }
        await this.#applyRadio(guest.domain, guestSsid, password);
        changed.push({ target: 'guest', ssid: guestSsid });
      } catch (error) {
        if (error instanceof RouterPermissionError || error instanceof RouterAuthError || error instanceof RouterUnreachableError) throw error;
        warnings.push(`Guest network could not be changed on this firmware: ${error.message}`);
      }
    }

    // Read back before claiming success.
    const finalState = await this.#readWlan();
    const mismatches = [];
    if (finalState.primary['2.4G']?.ssid !== ssid24) mismatches.push('2.4G');
    if (finalState.primary['5G']?.ssid !== ssid5) mismatches.push('5G');
    if (guestSsid && changed.some((c) => c.target === 'guest') && finalState.guest?.ssid !== guestSsid) mismatches.push('guest');
    if (mismatches.length) {
      throw new RouterError(
        `The router did not confirm the new SSID for ${mismatches.join(', ')}. Check the router's WiFi page; no password is shown in this message.`,
      );
    }

    const notes = logoutAll
      ? ['WiFi clients are disconnected when the new key is applied and must sign in again. Wired devices stay connected; the ONT is not rebooted.']
      : ['WiFi settings were applied live without rebooting the ONT; wireless clients reconnect with the new settings.'];
    return {
      ok: true,
      changed,
      warnings,
      errors: [],
      sessions_terminated: 'wifi',
      logout_requested: Boolean(logoutAll),
      notes,
    };
  }

  async logout() {
    if (!this.loggedIn) {
      this.password = null;
      this.sessionCookie = null;
      return;
    }
    try {
      const tokenRes = await this.#request('GET', TOKEN_PATH, { referer: 'index.asp' });
      const token = String(tokenRes.body ?? '').trim();
      if (token && !/<html/i.test(token)) {
        await this.#request('POST', LOGOUT_PATH, { form: { 'x.X_HW_Token': token }, referer: 'index.asp' });
      } else {
        await this.#request('GET', LOGOUT_PATH, { referer: 'index.asp' });
      }
    } catch (error) {
      if (process.env.WIFIGUARD_DEBUG) console.error('[huawei logout]', error);
      // A router reboot or dropped link removes the session anyway; local cleanup must still happen.
    } finally {
      this.loggedIn = false;
      this._authenticated = false;
      this.sessionCookie = null;
      this.password = null;
      this._infoCache = null;
      this._wanCache = null;
    }
  }
}

/** Cheap fingerprint of a Huawei/HiSilicon login page, used by auto-detection. */
export async function probeHuawei(ip, { port = 80, timeoutMs = 2500 } = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: ip, port, path: '/', method: 'GET', timeout: timeoutMs, headers: { 'User-Agent': USER_AGENT } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({
            reachable: true,
            status: res.statusCode,
            isHuawei: /GetRandCount|login\.cgi|hwonttoken|Huawei|EchoLife|HS8145|HG8145|HG8245/i.test(body),
            body: body.slice(0, 4096),
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => resolve({ reachable: false, isHuawei: false, error: error.code ?? error.message }));
    req.end();
  });
}
