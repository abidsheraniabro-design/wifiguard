/** Thin fetch wrapper for the WiFiGuard Local Agent API. */
export class ApiError extends Error {
  constructor(message, { status = 0, code = 'network_error' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

function agentBase() {
  try {
    const fromWindow = typeof window !== 'undefined' && window.WIFIGUARD_AGENT_URL;
    if (typeof fromWindow === 'string' && fromWindow.trim()) return fromWindow.trim().replace(/\/+$/, '');
    const fromBridge = typeof window !== 'undefined' && window.WiFiGuardNative?.getAgentUrl?.();
    if (typeof fromBridge === 'string' && fromBridge.trim()) return fromBridge.trim().replace(/\/+$/, '');
  } catch {}
  return '';
}

export async function apiRequest(path, { method = 'GET', token = null, body, signal } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const init = { method, headers, signal, cache: 'no-store' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  const base = agentBase();
  const url = /^https?:/i.test(path) ? path : `${base}${path.startsWith('/') ? '' : '/'}${path}`;
  let response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new ApiError('Could not reach the WiFiGuard Local Agent. Check that it is still running, then try again.', {
      status: 0,
      code: 'agent_unreachable',
    });
  }

  let data = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const detail = data?.error;
    throw new ApiError(detail?.message || `Request failed (HTTP ${response.status}).`, {
      status: response.status,
      code: detail?.code || 'request_failed',
    });
  }
  return data;
}

export const api = {
  login(payload) {
    return apiRequest('/login', { method: 'POST', body: payload });
  },
  status(token, signal) {
    return apiRequest('/status', { token, signal });
  },
  devices(token, signal) {
    return apiRequest('/devices', { token, signal });
  },
  refreshDevices(token) {
    return apiRequest('/devices/refresh', { method: 'POST', token });
  },
  allowDevice(token, mac) {
    return apiRequest(`/devices/${encodeURIComponent(mac)}/allow`, { method: 'POST', token });
  },
  blockDevice(token, mac) {
    return apiRequest(`/devices/${encodeURIComponent(mac)}/block`, { method: 'POST', token });
  },
  updateWifi(token, payload) {
    return apiRequest('/wifi/update', { method: 'POST', token, body: payload });
  },
  logout(token) {
    return apiRequest('/logout', { method: 'POST', token });
  },
  pills(token, signal) {
    return apiRequest('/pills', { token, signal });
  },
  refreshPills(token, signal) {
    return apiRequest('/pills/refresh', { method: 'POST', token, signal });
  },
  updatePlan(token, payload) {
    return apiRequest('/settings/plan', { method: 'POST', token, body: payload });
  },
  gateway(signal) {
    return apiRequest('/network/gateway', { signal });
  },
  scanRouters({ base = '', port = 80 } = {}, signal) {
    const params = new URLSearchParams();
    if (base) params.set('base', base);
    if (port) params.set('port', String(port));
    const query = params.toString();
    return apiRequest(`/scan/router${query ? `?${query}` : ''}`, { signal });
  },
  scanWifi(token = null, signal) {
    return apiRequest('/scan/wifi', { token, signal });
  },
};

export function isUnauthorized(error) {
  return Boolean(error) && error.status === 401 && error.code === 'unauthorized';
}
