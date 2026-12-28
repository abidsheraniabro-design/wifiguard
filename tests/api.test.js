import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

import { createWiFiGuardServer } from '../backend/app.js';
import { WiFiGuardService } from '../backend/service.js';
import { MockAdapter } from '../backend/adapters/mock.js';
import { SimulatedFirewallDriver } from '../backend/network/firewall.js';
import { MemoryStore } from '../backend/store.js';

const LOGIN = { ip: '192.168.100.1', username: 'useradmin', password: '5jyvf', adapter: 'mock' };

async function start(t, { adapter = new MockAdapter({ delayMs: 0 }), staticDir = null } = {}) {
  const service = new WiFiGuardService({
    adapterFactory: async () => adapter,
    store: new MemoryStore(),
    firewall: new SimulatedFirewallDriver(),
    pollIntervalMs: 0,
    ttlSampler: null,
    config: { firewallMode: 'simulated', usageFile: null },
  });
  const instance = createWiFiGuardServer({ service, heartbeatMs: 100, staticDir });
  const address = await instance.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await instance.close();
    await service.shutdown();
  });
  return { service, adapter, instance, base, port: address.port };
}

async function api(base, route, { method = 'GET', token = null, body, rawBody, headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (token) finalHeaders.Authorization = `Bearer ${token}`;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    finalHeaders['Content-Type'] = finalHeaders['Content-Type'] ?? 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    finalHeaders['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${base}${route}`, { method, headers: finalHeaders, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON response (static files) */
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function signIn(base, overrides = {}) {
  const res = await api(base, '/login', { method: 'POST', body: { ...LOGIN, ...overrides } });
  assert.equal(res.status, 200, `login failed: ${res.text}`);
  return res.json;
}

function openEvents(port, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/events?token=${encodeURIComponent(token)}`);
    const messages = [];
    const waiters = [];
    let closed = null;
    const closePromise = new Promise((res) => {
      ws.on('close', (code, reason) => {
        closed = { code, reason: reason.toString() };
        res(closed);
      });
    });
    ws.on('message', (data) => {
      const message = JSON.parse(String(data));
      messages.push(message);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(message)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          clearTimeout(waiter.timer);
          waiter.resolve(message);
        }
      }
    });
    ws.once('open', () => resolve({ ws, messages, closePromise, waitFor, closedCode: () => closed?.code }));
    ws.once('error', reject);
    ws.once('unexpected-response', (req, res) => reject(Object.assign(new Error(`unexpected ${res.statusCode}`), { statusCode: res.statusCode })));

    function waitFor(predicate, timeoutMs = 4000) {
      const existing = messages.find((m) => predicate(m) && !m.__seen);
      if (existing) {
        existing.__seen = true;
        return Promise.resolve(existing);
      }
      return new Promise((resolve, rejectWait) => {
        const waiter = {
          predicate,
          resolve: (message) => {
            message.__seen = true;
            resolve(message);
          },
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(waiter), 1);
            rejectWait(new Error(`Timed out waiting for event. Seen: ${messages.map((m) => m.type).join(', ')}`));
          }, timeoutMs),
        };
        waiters.push(waiter);
      });
    }
  });
}

test('health check, JSON errors and static security headers', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wifiguard-static-'));
  await fs.writeFile(path.join(dir, 'index.html'), '<!doctype html><title>WiFiGuard</title><div id="app"></div>');
  await fs.writeFile(path.join(dir, 'sw.js'), 'self.addEventListener("install", () => {});');
  await fs.writeFile(
    path.join(dir, 'manifest.webmanifest'),
    JSON.stringify({ name: 'WiFiGuard', start_url: '/', display: 'standalone' }),
  );
  await fs.mkdir(path.join(dir, 'js'));
  await fs.writeFile(path.join(dir, 'js', 'app.js'), 'console.log("ok");');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const { base } = await start(t, { staticDir: dir });
  const health = await api(base, '/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.name, 'wifiguard');
  assert.equal(health.headers.get('cache-control'), 'no-store');

  const index = await api(base, '/');
  assert.equal(index.status, 200);
  assert.match(index.text, /WiFiGuard/);
  assert.equal(index.headers.get('cache-control'), 'no-cache');
  assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(index.headers.get('x-frame-options'), 'DENY');
  const csp = index.headers.get('content-security-policy');
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /connect-src 'self' https:\/\/speed\.cloudflare\.com/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);

  const sw = await api(base, '/sw.js');
  assert.equal(sw.status, 200);
  assert.equal(sw.headers.get('service-worker-allowed'), '/');
  assert.equal(sw.headers.get('cache-control'), 'no-cache');
  const manifest = await api(base, '/manifest.webmanifest');
  assert.equal(manifest.status, 200);
  assert.match(manifest.headers.get('content-type'), /application\/manifest\+json/);
  const js = await api(base, '/js/app.js');
  assert.equal(js.status, 200);

  const missing = await api(base, '/api/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'not_found');

  const badJson = await api(base, '/login', { method: 'POST', rawBody: '{"ip":' });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error.code, 'invalid_json');

  const badType = await api(base, '/login', { method: 'POST', rawBody: 'ip=1', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(badType.status, 400);
  assert.equal(badType.json.error.code, 'validation_error');

  const tooBig = await api(base, '/login', { method: 'POST', rawBody: JSON.stringify({ password: 'x'.repeat(40_000) }) });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.json.error.code, 'payload_too_large');
});

test('login validates input without echoing passwords and rejects non-JSON or bad fields', async (t) => {
  const { base } = await start(t);
  const secret = 'SuperSecretWrongPassword!';

  const noPassword = await api(base, '/login', { method: 'POST', body: { ...LOGIN, adapter: 'huawei', password: '' } });
  assert.equal(noPassword.status, 400);
  assert.equal(noPassword.json.error.code, 'validation_error');
  assert.match(noPassword.json.error.message, /password is required/i);

  const badIp = await api(base, '/login', { method: 'POST', body: { ...LOGIN, ip: '192.168.100.999' } });
  assert.equal(badIp.status, 400);
  assert.equal(badIp.json.error.code, 'validation_error');
  assert.match(badIp.json.error.message, /IPv4/);

  const badAdapter = await api(base, '/login', { method: 'POST', body: { ...LOGIN, adapter: 'telnet' } });
  assert.equal(badAdapter.status, 400);
  assert.match(badAdapter.json.error.message, /Unknown adapter/);

  const longPassword = await api(base, '/login', { method: 'POST', body: { ...LOGIN, password: secret + 'x'.repeat(200) } });
  assert.equal(longPassword.status, 400);
  assert.equal(longPassword.text.includes(secret), false, 'validation errors must never echo the password');

  const noAuth = await api(base, '/status');
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.json.error.code, 'unauthorized');
  const badAuth = await api(base, '/status', { token: 'not-a-real-token' });
  assert.equal(badAuth.status, 401);
  assert.equal(badAuth.json.error.code, 'unauthorized');

  const refresh = await api(base, '/devices/refresh', { method: 'POST' });
  assert.equal(refresh.status, 401);
  const allow = await api(base, '/devices/aa:11:22:33:44:55/allow', { method: 'POST' });
  assert.equal(allow.status, 401);
});

test('login, status, devices, allow and block work end-to-end through HTTP', async (t) => {
  const { service, base } = await start(t);
  const login = await signIn(base);
  assert.equal(typeof login.token, 'string');
  assert.equal(login.status.counts.total, 4);
  assert.equal(login.status.hotspot_alerts.length, 1);
  assert.equal(JSON.stringify(login).includes('jrad6mqw'), false);
  assert.equal(JSON.stringify(login).includes('5jyvf'), false);

  const status = await api(base, '/status', { token: login.token });
  assert.equal(status.status, 200);
  assert.equal(status.headers.get('cache-control'), 'no-store');
  assert.deepEqual(status.json.counts, login.status.counts);
  assert.equal(status.json.router.adapter, 'mock');
  assert.equal(status.json.enforcement.driver, 'simulated');

  const devices = await api(base, '/devices', { token: login.token });
  assert.equal(devices.status, 200);
  assert.equal(devices.json.devices.length, 4);
  assert.equal(devices.json.counts.hotspot, 1);
  assert.ok(devices.json.last_sync_at);
  assert.equal(devices.json.sync_error, null);

  const allowed = await api(base, '/devices/AA:11:22:33:44:55/allow', { method: 'POST', token: login.token });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.json.device.mac, 'aa:11:22:33:44:55');
  assert.equal(allowed.json.device.status, 'allowed');
  assert.equal(allowed.json.status.counts.allowed, 1);
  assert.equal(allowed.json.devices.length, 4);
  assert.equal(allowed.json.status.enforcement.blocked_macs.includes('aa:11:22:33:44:55'), false);

  const blocked = await api(base, '/devices/aa:11:22:33:44:55/block', { method: 'POST', token: login.token });
  assert.equal(blocked.status, 200);
  assert.equal(blocked.json.device.status, 'blocked');
  assert.equal(blocked.json.status.enforcement.blocked_macs.includes('aa:11:22:33:44:55'), true);

  const badMac = await api(base, '/devices/not-a-mac/allow', { method: 'POST', token: login.token });
  assert.equal(badMac.status, 400);
  assert.equal(badMac.json.error.code, 'validation_error');
  const unknownMac = await api(base, '/devices/de:ad:be:ef:00:01/allow', { method: 'POST', token: login.token });
  assert.equal(unknownMac.status, 404);
  assert.equal(unknownMac.json.error.code, 'not_found');

  // Hotspot override by allow.
  const tv = await api(base, '/devices/b4:2e:99:0c:1a:7f/allow', { method: 'POST', token: login.token });
  assert.equal(tv.status, 200);
  assert.equal(tv.json.device.status, 'allowed');
  assert.equal(tv.json.device.hotspot_override, true);
  assert.equal(tv.json.status.hotspot_alerts.length, 0);
  assert.equal(service.getStatus().counts.hotspot, 0);

  const refreshed = await api(base, '/devices/refresh', { method: 'POST', token: login.token });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.json.devices.length, 4);
  assert.equal(refreshed.json.status.router.adapter, 'mock');
});

test('wifi update validates fields and writes through the adapter without leaking the password', async (t) => {
  const { adapter, base } = await start(t);
  const { token } = await signIn(base);
  const secret = 'MyVerySecretPass!42';

  const short = await api(base, '/wifi/update', {
    method: 'POST', token, body: { ssid_24: 'Home 2.4', ssid_5: 'Home 5G', guest_ssid: null, password: 'short', logout_all: false },
  });
  assert.equal(short.status, 400);
  assert.equal(short.json.error.code, 'validation_error');
  assert.match(short.json.error.message, /between 8 and 63/);
  assert.equal(short.text.includes('short'), false);

  const nonAscii = await api(base, '/wifi/update', {
    method: 'POST', token, body: { ssid_24: 'Home 2.4', ssid_5: 'Home 5G', guest_ssid: null, password: 'pässwörd123', logout_all: false },
  });
  assert.equal(nonAscii.status, 400);
  assert.match(nonAscii.json.error.message, /printable ASCII/);
  assert.equal(nonAscii.text.includes('pässwörd123'), false);

  const longSsid = await api(base, '/wifi/update', {
    method: 'POST', token, body: { ssid_24: 'x'.repeat(33), ssid_5: 'Home 5G', guest_ssid: null, password: secret, logout_all: false },
  });
  assert.equal(longSsid.status, 400);
  assert.match(longSsid.json.error.message, /32 bytes/);
  assert.equal(longSsid.text.includes(secret), false);

  const guestClash = await api(base, '/wifi/update', {
    method: 'POST', token, body: { ssid_24: 'Home 2.4', ssid_5: 'Home 5G', guest_ssid: 'Home 2.4', password: secret, logout_all: false },
  });
  assert.equal(guestClash.status, 400);
  assert.match(guestClash.json.error.message, /Guest SSID must be different/);
  assert.equal(guestClash.text.includes(secret), false);

  const ok = await api(base, '/wifi/update', {
    method: 'POST', token,
    body: { ssid_24: 'Guardian 2.4', ssid_5: 'Guardian 5G', guest_ssid: 'Guardian Guest', password: secret, logout_all: true },
  });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.logout_all, true);
  assert.equal(ok.json.sessions_terminated, 'all');
  assert.deepEqual(ok.json.changed.map((c) => c.target), ['2.4G', '5G', 'guest']);
  assert.equal(ok.json.status.wifi.primary['2.4G'].ssid, 'Guardian 2.4');
  assert.equal(ok.json.status.wifi.primary['5G'].ssid, 'Guardian 5G');
  assert.equal(ok.json.status.wifi.guest.ssid, 'Guardian Guest');
  assert.equal(ok.text.includes(secret), false);
  assert.equal(adapter.logoutAllCount, 1);

  const status = await api(base, '/status', { token });
  assert.equal(status.json.wifi.primary['2.4G'].ssid, 'Guardian 2.4');
});

test('telemetry endpoint flags sharing through multiple fingerprints and validates payloads', async (t) => {
  const { base } = await start(t);
  const { token } = await signIn(base);
  await api(base, '/devices/d8:3a:dd:11:20:9c/allow', { method: 'POST', token });

  const one = await api(base, '/telemetry', { method: 'POST', token, body: { mac: 'd8:3a:dd:11:20:9c', fingerprint: 'iphone-15' } });
  assert.equal(one.status, 200, one.text);
  assert.equal(one.json.ok, true);
  assert.equal(one.json.devices.find((d) => d.mac === 'd8:3a:dd:11:20:9c').status, 'allowed');

  const two = await api(base, '/telemetry', { method: 'POST', token, body: { mac: 'd8:3a:dd:11:20:9c', fingerprint: 'windows-11-chrome', ttl: 64 } });
  assert.equal(two.status, 200);
  const flagged = two.json.devices.find((d) => d.mac === 'd8:3a:dd:11:20:9c');
  assert.equal(flagged.status, 'HOTSPOT_SHARING_DETECTED');
  assert.match(flagged.reasons.join(' '), /2 distinct device fingerprints/);
  assert.equal(two.json.status.hotspot_alerts.some((a) => a.mac === 'd8:3a:dd:11:20:9c'), true);

  const invalid = await api(base, '/telemetry', { method: 'POST', token, body: { mac: 'd8:3a:dd:11:20:9c', ttl: 0 } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error.code, 'validation_error');
  const noAuth = await api(base, '/telemetry', { method: 'POST', body: { mac: 'd8:3a:dd:11:20:9c', ttl: 63 } });
  assert.equal(noAuth.status, 401);
});

test('WebSocket /events rejects bad tokens and streams hello, device, hotspot and firewall events', async (t) => {
  const { adapter, base, port } = await start(t);
  const { token } = await signIn(base);

  const rejected = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/events?token=wrong`);
    ws.once('open', () => resolve({ opened: true }));
    ws.once('error', (error) => resolve({ opened: false, status: error.statusCode }));
    ws.once('unexpected-response', (req, res) => resolve({ opened: false, status: res.statusCode }));
  });
  assert.equal(rejected.opened, false);
  assert.equal(rejected.status, 401);

  const client = await openEvents(port, token);
  t.after(() => client.ws.terminate());
  const hello = await client.waitFor((m) => m.type === 'hello');
  assert.equal(hello.status.router.adapter, 'mock');
  assert.equal(hello.status.counts.total, 4);

  // Allow through REST -> device_allowed + devices_updated arrive over the socket.
  const allow = await api(base, '/devices/aa:11:22:33:44:55/allow', { method: 'POST', token });
  assert.equal(allow.status, 200);
  const allowedEvent = await client.waitFor((m) => m.type === 'device_allowed');
  assert.equal(allowedEvent.mac, 'aa:11:22:33:44:55');
  await client.waitFor((m) => m.type === 'devices_updated' && m.counts.allowed === 1);

  // A new normal device produces a pending_device notification with the required wording.
  adapter.demoDevices.push({
    mac: '12:34:56:78:9A:BC', ip: '192.168.100.150', name: 'Pixel Tablet', online: true, connection: '5G', connected_minutes: 0, ttl: 64, ttl_source: 'demo',
  });
  const refresh = await api(base, '/devices/refresh', { method: 'POST', token });
  assert.equal(refresh.status, 200);
  const pending = await client.waitFor((m) => m.type === 'pending_device');
  assert.equal(pending.message, 'New device wants to join: Pixel Tablet (12:34:56:78:9a:bc)');
  assert.equal(pending.mac, '12:34:56:78:9a:bc');

  // A new tethering device produces the hotspot alert wording.
  adapter.demoDevices.push({
    mac: 'CA:FE:BA:BE:00:01', ip: '192.168.100.151', name: 'Guest Hotspot', online: true, connection: '2.4G', connected_minutes: 0, ttl: 63, ttl_source: 'demo',
  });
  await api(base, '/devices/refresh', { method: 'POST', token });
  const hotspot = await client.waitFor((m) => m.type === 'hotspot_detected');
  assert.equal(hotspot.message, 'Hotspot Sharing Detected: Guest Hotspot, TTL=63');
  assert.equal(hotspot.mac, 'ca:fe:ba:be:00:01');
  assert.deepEqual(hotspot.reasons, ['TTL=63 (one hop below the normal 64)']);

  // Polling again does not duplicate notifications.
  await api(base, '/devices/refresh', { method: 'POST', token });
  const types = client.messages.map((m) => m.type);
  assert.equal(types.filter((x) => x === 'pending_device').length, 1);
  assert.equal(types.filter((x) => x === 'hotspot_detected').length, 1);

  // Client ping/pong keeps the socket alive through intermediaries.
  client.ws.send(JSON.stringify({ type: 'ping' }));
  const pong = await client.waitFor((m) => m.type === 'pong');
  assert.equal(pong.type, 'pong');
});

test('logout invalidates the token, closes live sockets with 4001 and rejects further API calls', async (t) => {
  const { base, port } = await start(t);
  const { token } = await signIn(base);
  const client = await openEvents(port, token);
  t.after(() => client.ws.terminate());
  await client.waitFor((m) => m.type === 'hello');

  const logout = await api(base, '/logout', { method: 'POST', token });
  assert.equal(logout.status, 200);
  assert.deepEqual(logout.json, { ok: true });

  const ended = await client.waitFor((m) => m.type === 'session_ended');
  assert.equal(ended.reason, 'logout');
  const closed = await client.closePromise;
  assert.equal(closed.code, 4001);

  const after = await api(base, '/status', { token });
  assert.equal(after.status, 401);
  assert.equal(after.json.error.code, 'unauthorized');
  const devicesAfter = await api(base, '/devices', { token });
  assert.equal(devicesAfter.status, 401);
  const logoutAgain = await api(base, '/logout', { method: 'POST', token });
  assert.equal(logoutAgain.status, 401);
});

test('a new login replaces the session: old token and sockets stop working, new token succeeds', async (t) => {
  const adapter = new MockAdapter({ delayMs: 0 });
  let loginCalls = 0;
  // Each login gets a fresh adapter object, as in production.
  const factory = async () => {
    loginCalls += 1;
    return new MockAdapter({ delayMs: 0, devices: adapter.demoDevices, wifi: adapter.wifi });
  };
  const service = new WiFiGuardService({
    adapterFactory: factory,
    store: new MemoryStore(),
    firewall: new SimulatedFirewallDriver(),
    pollIntervalMs: 0,
    ttlSampler: null,
    config: { firewallMode: 'simulated', usageFile: null },
  });
  const instance = createWiFiGuardServer({ service, heartbeatMs: 100 });
  const address = await instance.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await instance.close();
    await service.shutdown();
  });

  const first = await signIn(base);
  const client = await openEvents(address.port, first.token);
  t.after(() => client.ws.terminate());
  await client.waitFor((m) => m.type === 'hello');

  // Pre-approve a device so the second session should restore its policy.
  await api(base, '/devices/aa:11:22:33:44:55/allow', { method: 'POST', token: first.token });

  const second = await signIn(base);
  assert.notEqual(second.token, first.token);
  assert.equal(second.status.counts.allowed, 1);
  assert.equal(second.status.counts.pending, 2);
  assert.equal(loginCalls, 2);

  const ended = await client.waitFor((m) => m.type === 'session_ended');
  assert.equal(ended.reason, 'replaced');
  const closed = await client.closePromise;
  assert.equal(closed.code, 4001);

  assert.equal((await api(base, '/status', { token: first.token })).status, 401);
  const status = await api(base, '/status', { token: second.token });
  assert.equal(status.status, 200);
  assert.equal(status.json.counts.allowed, 1);

  const fresh = await openEvents(address.port, second.token);
  t.after(() => fresh.ws.terminate());
  const hello = await fresh.waitFor((m) => m.type === 'hello');
  assert.equal(hello.status.counts.allowed, 1);
});

test('a router that rejects credentials returns router_auth_failed (not an agent 401) and leaks nothing', async (t) => {
  const adapter = new MockAdapter({ delayMs: 0 });
  adapter.login = async () => {
    const { RouterAuthError } = await import('../backend/errors.js');
    throw new RouterAuthError('Router rejected the username or password. Check the credentials and try again.');
  };
  const service = new WiFiGuardService({
    adapterFactory: async () => adapter,
    store: new MemoryStore(),
    firewall: new SimulatedFirewallDriver(),
    pollIntervalMs: 0,
    ttlSampler: null,
    config: { firewallMode: 'simulated', usageFile: null },
  });
  const instance = createWiFiGuardServer({ service });
  const address = await instance.listen(0, '127.0.0.1');
  t.after(async () => {
    await instance.close();
    await service.shutdown();
  });
  const password = 'DefinitelyWrongSecret!';
  const res = await api(`http://127.0.0.1:${address.port}`, '/login', {
    method: 'POST',
    body: { ...LOGIN, password },
  });
  assert.equal(res.status, 401);
  assert.equal(res.json.error.code, 'router_auth_failed');
  assert.match(res.json.error.message, /rejected|password/i);
  assert.equal(res.text.includes(password), false);
  // No Authorization header is issued; the client must not treat this as its own expired agent session.
  assert.equal((await api(`http://127.0.0.1:${address.port}`, '/status', { token: password })).status, 401);
});
