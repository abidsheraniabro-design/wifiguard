import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(here, '..');

function intFromEnv(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function boolFromEnv(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(value).trim().toLowerCase());
}

/**
 * Runtime configuration comes from environment variables so the Local Agent
 * can run on a laptop, a phone (Termux) or directly on the router.
 */
export function loadConfig(env = process.env) {
  const dataDir = env.WIFIGUARD_DATA_DIR ? path.resolve(env.WIFIGUARD_DATA_DIR) : path.join(PROJECT_ROOT, 'data');
  const stateFile = env.WIFIGUARD_STATE_FILE ? path.resolve(env.WIFIGUARD_STATE_FILE) : path.join(dataDir, 'state.json');
  const usageFile = env.WIFIGUARD_USAGE_FILE ? path.resolve(env.WIFIGUARD_USAGE_FILE) : path.join(dataDir, 'usage.json');
  const firewallMode = (env.WIFIGUARD_FIREWALL_MODE || 'auto').trim().toLowerCase();
  const planQuotaRaw = Number.parseFloat(env.WIFIGUARD_PLAN_QUOTA_GB ?? '');
  return {
    port: intFromEnv(env.PORT, 8787, { min: 0, max: 65535 }),
    host: env.HOST || '0.0.0.0',
    dataDir,
    stateFile,
    usageFile,
    pollIntervalMs: intFromEnv(env.WIFIGUARD_POLL_INTERVAL_MS, 15000, { min: 0, max: 3600000 }),
    firewallMode,
    defaultAdapter: (env.WIFIGUARD_ADAPTER || 'auto').trim().toLowerCase(),
    openwrtSsh: env.WIFIGUARD_OPENWRT_SSH || null,
    requestDelayMs: intFromEnv(env.WIFIGUARD_REQUEST_DELAY_MS, 120, { min: 0, max: 10000 }),
    huaweiTimeoutMs: intFromEnv(env.WIFIGUARD_HUAWEI_TIMEOUT_MS, 6000, { min: 500, max: 120000 }),
    pingEnabled: boolFromEnv(env.WIFIGUARD_PING, true),
    pingTimeoutMs: intFromEnv(env.WIFIGUARD_PING_TIMEOUT_MS, 1600, { min: 300, max: 10000 }),
    // Optional plan defaults (the app can override these in More → Bundle & plan).
    defaultPlanName: (env.WIFIGUARD_PLAN_NAME || '').trim() || null,
    defaultPlanQuotaGb: Number.isFinite(planQuotaRaw) && planQuotaRaw > 0 ? planQuotaRaw : null,
    // Read the saved key of the CURRENTLY CONNECTED WiFi network when the host's
    // NetworkManager policy allows it. Never used for other networks.
    allowSavedWifiPassword: boolFromEnv(env.WIFIGUARD_ALLOW_SAVED_WIFI_PASSWORD, true),
    // Estimate data usage from the Local Agent host's /proc/net/dev when the router
    // exposes no WAN counters (clearly labelled "Estimated").
    hostTrafficFallback: boolFromEnv(env.WIFIGUARD_HOST_TRAFFIC_FALLBACK, true),
    trafficInterface: (env.WIFIGUARD_TRAFFIC_INTERFACE || '').trim() || null,
    wifiScanTimeoutMs: intFromEnv(env.WIFIGUARD_WIFI_SCAN_TIMEOUT_MS, 7000, { min: 1000, max: 60000 }),
    staticDir: path.join(PROJECT_ROOT, 'frontend'),
  };
}

export const DEFAULT_CONFIG = Object.freeze(loadConfig({}));
