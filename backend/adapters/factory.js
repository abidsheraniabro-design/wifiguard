import http from 'node:http';
import { HuaweiHS8145C5Adapter, probeHuawei } from './huawei.js';
import { OpenWrtAdapter } from './openwrt.js';
import { MockAdapter } from './mock.js';
import { LocalRunner, SshRunner } from '../network/system.js';
import { RouterError, RouterUnreachableError, ValidationError } from '../errors.js';
import { ADAPTER_KINDS } from '../validate.js';

function httpProbe(ip, { port = 80, timeoutMs = 2500 } = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: ip, port, path: '/', method: 'GET', timeout: timeoutMs, headers: { 'User-Agent': 'WiFiGuard/1.0' } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => {
          if (chunks.length < 16) chunks.push(chunk);
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const headers = res.headers;
          resolve({
            reachable: true,
            status: res.statusCode,
            body,
            headers,
            isOpenWrt: /luci|openwrt/i.test(body) || /luci|openwrt/i.test(String(headers.server ?? '')),
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => resolve({ reachable: false, error: error.code ?? error.message }));
    req.end();
  });
}

/**
 * Decide which adapter to use for `auto`.
 * Huawei login pages are fingerprinted first; a locally installed OpenWrt
 * (ubus) or an OpenWrt/LuCI web UI selects the OpenWrt adapter. Anything else
 * fails with an actionable message instead of silently doing nothing.
 */
export async function resolveAdapterKind({
  ip,
  config = {},
  runner = new LocalRunner(),
  probeHuaweiFn = probeHuawei,
  probeHttpFn = httpProbe,
} = {}) {
  const huawei = await probeHuaweiFn(ip, { timeoutMs: config.huaweiTimeoutMs ?? 2500 });
  if (huawei.reachable && huawei.isHuawei) return 'huawei';

  const web = huawei.reachable ? huawei : await probeHttpFn(ip, { timeoutMs: config.huaweiTimeoutMs ?? 2500 });
  if (web.reachable && (web.isOpenWrt || /luci|openwrt/i.test(web.body ?? '') || /luci|openwrt/i.test(String(web.headers?.server ?? '')))) {
    return 'openwrt';
  }
  if (config.openwrtSsh) return 'openwrt';

  const ubus = await runner.run('ubus', ['call', 'system', 'board']);
  if (ubus.code === 0) return 'openwrt';

  if (!huawei.reachable && !web.reachable) {
    throw new RouterUnreachableError(
      `Could not reach a router web interface at http://${ip}. Check the router IP, that this device is on its WiFi/LAN, and try again.`,
    );
  }
  throw new RouterError(
    `The web page at http://${ip} does not look like a Huawei HS8145C5 or OpenWrt router. ` +
      'Try choosing Huawei or OpenWrt manually, or use Demo mode to explore WiFiGuard.',
    { code: 'unsupported_router' },
  );
}

/**
 * Build an adapter for a login attempt.
 * `config` is the object returned by loadConfig(); tests may inject runners.
 */
export async function createAdapter({
  kind = 'auto',
  ip,
  config = {},
  runner,
  probeHuaweiFn,
  probeHttpFn,
  mockOptions,
} = {}) {
  if (!ADAPTER_KINDS.includes(kind)) {
    throw new ValidationError(`Unknown adapter "${String(kind).slice(0, 20)}". Use auto, huawei, openwrt or mock.`);
  }
  if (kind === 'mock') return new MockAdapter({ delayMs: config.mockDelayMs ?? 220, ...mockOptions });

  let resolved = kind;
  const localRunner = runner ?? new LocalRunner();
  if (resolved === 'auto') {
    resolved = await resolveAdapterKind({ ip, config, runner: localRunner, probeHuaweiFn, probeHttpFn });
  }

  if (resolved === 'huawei') {
    return new HuaweiHS8145C5Adapter({
      ip,
      requestDelayMs: config.requestDelayMs ?? 120,
      timeoutMs: config.huaweiTimeoutMs ?? 6000,
    });
  }
  if (resolved === 'openwrt') {
    const openwrtRunner = runner ?? (config.openwrtSsh ? new SshRunner(config.openwrtSsh) : new LocalRunner());
    return new OpenWrtAdapter({ runner: openwrtRunner, ip });
  }
  throw new ValidationError(`Unsupported adapter "${resolved}".`);
}
