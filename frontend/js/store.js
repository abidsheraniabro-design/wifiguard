/**
 * Small browser persistence helpers. Only the Local Agent session token and
 * harmless UI preferences live in localStorage — never router passwords or
 * WiFi keys.
 */
export const SESSION_KEY = 'wifiguard_session';
export const PREFS_KEY = 'wifiguard_prefs';

export const PILL_IDS = ['bundle', 'network', 'data', 'wan_ip', 'uptime', 'clients'];
export const THEMES = ['system', 'light', 'dark'];
export const PILLS_AUTO_REFRESH_OPTIONS = [0, 10, 15, 30];

function safeGet(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* private mode or storage disabled: the app still works for this tab */
  }
}

function safeRemove(key) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

export function loadSession() {
  const raw = safeGet(SESSION_KEY);
  if (!raw) return null;
  return raw;
}

export function saveSession(token) {
  if (token) safeSet(SESSION_KEY, token);
}

export function clearSession() {
  safeRemove(SESSION_KEY);
}

const DEFAULT_PREFS = Object.freeze({
  ip: '192.168.100.1',
  username: 'useradmin',
  adapter: 'auto',
  notifications: false,
  theme: 'system',
  pillsAutoRefresh: 15,
  pillsHidden: [],
  pillsRowHidden: false,
});

function normalizeHidden(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id) => PILL_IDS.includes(id)))];
}

export function loadPrefs() {
  try {
    const raw = safeGet(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS, pillsHidden: [] };
    const parsed = JSON.parse(raw);
    const auto = Number(parsed.pillsAutoRefresh);
    return {
      ip: typeof parsed.ip === 'string' && parsed.ip ? parsed.ip : DEFAULT_PREFS.ip,
      username: typeof parsed.username === 'string' && parsed.username ? parsed.username : DEFAULT_PREFS.username,
      adapter: ['auto', 'huawei', 'openwrt', 'mock'].includes(parsed.adapter) ? parsed.adapter : DEFAULT_PREFS.adapter,
      notifications: Boolean(parsed.notifications),
      theme: THEMES.includes(parsed.theme) ? parsed.theme : DEFAULT_PREFS.theme,
      pillsAutoRefresh: PILLS_AUTO_REFRESH_OPTIONS.includes(auto) ? auto : DEFAULT_PREFS.pillsAutoRefresh,
      pillsHidden: normalizeHidden(parsed.pillsHidden),
      pillsRowHidden: Boolean(parsed.pillsRowHidden),
    };
  } catch {
    return { ...DEFAULT_PREFS, pillsHidden: [] };
  }
}

export function savePrefs(prefs) {
  safeSet(
    PREFS_KEY,
    JSON.stringify({
      ip: prefs.ip,
      username: prefs.username,
      adapter: prefs.adapter,
      notifications: Boolean(prefs.notifications),
      theme: THEMES.includes(prefs.theme) ? prefs.theme : 'system',
      pillsAutoRefresh: PILLS_AUTO_REFRESH_OPTIONS.includes(Number(prefs.pillsAutoRefresh))
        ? Number(prefs.pillsAutoRefresh)
        : DEFAULT_PREFS.pillsAutoRefresh,
      pillsHidden: normalizeHidden(prefs.pillsHidden),
      pillsRowHidden: Boolean(prefs.pillsRowHidden),
    }),
  );
}
