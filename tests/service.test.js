import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { WiFiGuardService } from '../backend/service.js';
import { MockAdapter } from '../backend/adapters/mock.js';
import { SimulatedFirewallDriver } from '../backend/network/firewall.js';
import { MemoryStore, PolicyStore } from '../backend/store.js';
import { FirewallError, NotFoundError, RouterAuthError, UnauthorizedError } from '../backend/errors.js';

const CREDS = { ip: '192.168.100.1', username: 'useradmin', password: '5jyvf', adapter: 'mock' };

function makeService({ adapter = new MockAdapter({ delayMs: 0 }), store = new MemoryStore(), firewall = new SimulatedFirewallDriver(), extra = {} } = {}) {
  const service = new WiFiGuardService({
    adapterFactory: async () => adapter,
    store,
    firewall,
    pollIntervalMs: 0,
    ttlSampler: null,
    config: { firewallMode: 'simulated', usageFile: null },
    ...extra,
  });
  return { service, adapter, firewall };
}

async function login(service, creds = CREDS) {
  const { token, status } = await service.login(creds);
  return { token, status, headers: { Authorization: `Bearer ${token}` } };
}

function macByName(devices, name) {
  const found = devices.find((d) => d.name === name);
  assert.ok(found, `device ${name} should exist`);
  return found.mac;
}

test('login establishes a zero-trust session: every device starts pending and is blocked', async () => {
  const { service, adapter, firewall } = makeService();
  const events = [];
  service.on('event', (e) => events.push(e));
  const { token, status } = await login(service);

  assert.equal(typeof token, 'string');
  assert.ok(token.length >= 32);
  assert.equal(adapter.loggedIn, true);
  assert.equal(status.router.adapter, 'mock');
  assert.equal(status.router.ip, '192.168.100.1');
  assert.equal(status.router.demo, true);
  assert.equal(status.router.username, 'useradmin');
  assert.equal(status.router.super_admin, false);
  assert.equal(status.router.model, 'Huawei EchoLife HS8145C5 (Demo)');

  // 4 demo devices: 3 pending + 1 hotspot (TTL 63). Nothing is allowed yet.
  assert.deepEqual(status.counts, { total: 4, online: 4, allowed: 0, pending: 3, blocked: 0, hotspot: 1 });
  assert.equal(status.hotspot_alerts.length, 1);
  assert.equal(status.hotspot_alerts[0].name, 'Living Room TV');
  assert.equal(status.hotspot_alerts[0].ttl, 63);
  assert.match(status.hotspot_alerts[0].message, /Hotspot Sharing Detected: Living Room TV, TTL=63/);
  assert.match(status.hotspot_alerts[0].reasons.join(' '), /TTL=63/);

  assert.equal(status.enforcement.driver, 'simulated');
  assert.equal(status.enforcement.live, false);
  assert.equal(status.enforcement.applied, true);
  assert.equal(status.enforcement.error, null);
  assert.equal(status.enforcement.blocked_macs.length, 4);
  assert.equal(firewall.blocked.size, 4);
  assert.equal(firewall.applyCount, 1);

  // Wi-Fi is present, password-free.
  assert.equal(status.wifi.primary['2.4G'].ssid, 'ChinaNet-vVMD');
  assert.equal(status.wifi.primary['5G'].ssid, 'ChinaNet-vVMD-5G');
  assert.equal(status.wifi.guest, null);
  assert.equal(JSON.stringify(status).includes('jrad6mqw'), false);
  assert.equal(JSON.stringify(status).includes('5jyvf'), false);

  // Initial sync must not fire pending/hotspot toasts for devices that already existed.
  assert.equal(events.filter((e) => e.type === 'pending_device' || e.type === 'hotspot_detected').length, 0);

  const payload = service.getDevices();
  assert.equal(payload.devices.length, 4);
  const tv = payload.devices.find((d) => d.name === 'Living Room TV');
  assert.equal(tv.status, 'HOTSPOT_SHARING_DETECTED');
  assert.equal(tv.access, 'pending');
  assert.equal(tv.online, true);
  assert.equal(tv.ttl, 63);
  assert.equal(tv.ttl_source, 'demo');
  assert.equal(tv.connected_minutes, 312);
  assert.equal(tv.hotspot_detected, true);
  assert.equal(tv.hotspot_override, false);
  assert.match(tv.blocked_reason, /Auto-blocked for hotspot sharing/);
  const iphone = payload.devices.find((d) => d.name === "Ayesha's iPhone");
  assert.equal(iphone.status, 'pending');
  assert.equal(iphone.hotspot_detected, false);
  assert.equal(iphone.ttl, 64);
  assert.equal(iphone.connection, '5G');

  assert.equal(service.authenticate(token), true);
  assert.equal(service.authenticate('wrong-token'), false);
  assert.equal(service.authenticate(''), false);
});

test('allowing a pending device removes it from the firewall block list; blocking adds it back', async () => {
  const { service, firewall } = makeService();
  await login(service);
  const iphoneMac = 'aa:11:22:33:44:55';

  const allowed = await service.allowDevice(iphoneMac.toUpperCase());
  assert.equal(allowed.device.status, 'allowed');
  assert.equal(allowed.device.access, 'allowed');
  assert.equal(allowed.device.blocked_reason, null);
  assert.equal(allowed.status.counts.allowed, 1);
  assert.equal(allowed.status.counts.pending, 2);
  assert.equal(allowed.status.enforcement.blocked_macs.includes(iphoneMac), false);
  assert.equal(firewall.blocked.has(iphoneMac), false);
  assert.equal(firewall.blocked.size, 3);

  const blocked = await service.blockDevice(iphoneMac);
  assert.equal(blocked.device.status, 'blocked');
  assert.equal(blocked.device.access, 'blocked');
  assert.equal(blocked.device.blocked_reason, 'Blocked by owner');
  assert.equal(blocked.status.counts.allowed, 0);
  assert.equal(blocked.status.counts.pending, 2);
  assert.equal(blocked.status.counts.blocked, 1);
  assert.equal(blocked.status.enforcement.blocked_macs.includes(iphoneMac), true);
  assert.equal(firewall.blocked.size, 4);

  // A refresh keeps the decision and zero-trust for others.
  await service.refresh();
  const devices = service.getDevices().devices;
  assert.equal(devices.find((d) => d.mac === iphoneMac).status, 'blocked');
  assert.equal(devices.find((d) => d.name === 'Work Laptop').status, 'pending');
});

test('owner can override a hotspot alert by tapping Allow; the device stays allowed on later polls', async () => {
  const { service, firewall } = makeService();
  await login(service);
  const tvMac = 'b4:2e:99:0c:1a:7f';

  const result = await service.allowDevice(tvMac);
  assert.equal(result.device.status, 'allowed');
  assert.equal(result.device.hotspot_detected, true);
  assert.equal(result.device.hotspot_override, true);
  assert.deepEqual(result.device.reasons, []);
  assert.equal(result.status.hotspot_alerts.length, 0);
  assert.equal(result.status.counts.hotspot, 0);
  assert.equal(result.status.counts.allowed, 1);
  assert.equal(result.status.counts.pending, 3);
  assert.equal(result.status.enforcement.blocked_macs.includes(tvMac), false);
  assert.equal(firewall.blocked.has(tvMac), false);

  // The router still reports TTL=63: the owner's override keeps it allowed, with no new alert.
  const events = [];
  service.on('event', (e) => events.push(e));
  await service.refresh();
  const tv = service.getDevices().devices.find((d) => d.mac === tvMac);
  assert.equal(tv.status, 'allowed');
  assert.equal(tv.hotspot_detected, true);
  assert.equal(tv.hotspot_override, true);
  assert.equal(events.filter((e) => e.type === 'hotspot_detected').length, 0);
});

test('tapping Block on a hotspot alert records a normal owner block', async () => {
  const { service } = makeService();
  await login(service);
  const tvMac = 'b4:2e:99:0c:1a:7f';
  const result = await service.blockDevice(tvMac);
  assert.equal(result.device.status, 'blocked');
  assert.equal(result.device.access, 'blocked');
  assert.equal(result.device.access, 'blocked');
  assert.equal(result.device.hotspot_override, true);
  assert.equal(result.status.hotspot_alerts.length, 0);
  assert.equal(result.status.counts.blocked, 1);
  assert.equal(result.status.enforcement.blocked_macs.includes(tvMac), true);

  await service.refresh();
  assert.equal(service.getDevices().devices.find((d) => d.mac === tvMac).status, 'blocked');
});

test('a device blocked before it starts sharing is relabelled "blocked for hotspot" when suspicious TTL appears', async () => {
  const { service, adapter } = makeService();
  await login(service);
  const laptop = adapter.demoDevices.find((d) => d.name === 'Work Laptop');
  // Owner blocks the laptop while it looks normal (TTL 128).
  await service.blockDevice(laptop.mac);
  assert.equal(service.getDevices().devices.find((d) => d.mac === laptop.mac).status, 'blocked');

  // Later it starts tethering: TTL drops to 127.
  laptop.ttl = 127;
  await service.refresh();
  const device = service.getDevices().devices.find((d) => d.mac === laptop.mac);
  assert.equal(device.status, 'blocked for hotspot');
  assert.equal(device.access, 'blocked');
  assert.equal(device.hotspot_override, false);
  assert.match(device.reasons.join(' '), /TTL=127/);
  assert.match(device.blocked_reason, /Blocked by owner/);
  const alerts = service.getStatus().hotspot_alerts;
  assert.equal(alerts.length, 2);
  const laptopAlert = alerts.find((a) => a.mac === laptop.mac);
  assert.ok(laptopAlert);
  assert.match(laptopAlert.message, /TTL=127/);
});

test('new devices trigger pending_device once; new hotspot devices trigger hotspot_detected once', async () => {
  const { service, adapter } = makeService();
  await login(service);
  const events = [];
  service.on('event', (e) => events.push(e));

  adapter.demoDevices.push({
    mac: '12:34:56:78:9A:BC',
    ip: '192.168.100.150',
    name: 'Pixel Tablet',
    online: true,
    connection: '5G',
    connected_minutes: 0,
    ttl: 64,
    ttl_source: 'demo',
  });
  adapter.demoDevices.push({
    mac: 'CA:FE:BA:BE:00:01',
    ip: '192.168.100.151',
    name: 'Guest Hotspot',
    online: true,
    connection: '2.4G',
    connected_minutes: 0,
    ttl: 63,
    ttl_source: 'demo',
  });

  const result = await service.refresh();
  const pendingEvents = events.filter((e) => e.type === 'pending_device');
  const hotspotEvents = events.filter((e) => e.type === 'hotspot_detected');
  assert.equal(pendingEvents.length, 1);
  assert.equal(pendingEvents[0].message, 'New device wants to join: Pixel Tablet (12:34:56:78:9a:bc)');
  assert.equal(pendingEvents[0].mac, '12:34:56:78:9a:bc');
  assert.equal(hotspotEvents.length, 1);
  assert.equal(hotspotEvents[0].message, 'Hotspot Sharing Detected: Guest Hotspot, TTL=63');
  assert.deepEqual(hotspotEvents[0].reasons, ['TTL=63 (one hop below the normal 64)']);
  assert.equal(result.status.counts.total, 6);
  assert.equal(result.status.counts.pending, 4);
  assert.equal(result.status.counts.hotspot, 2);
  assert.equal(result.status.enforcement.blocked_macs.includes('ca:fe:ba:be:00:01'), true);
  assert.equal(result.status.enforcement.blocked_macs.includes('12:34:56:78:9a:bc'), true);

  // Second poll: no duplicates.
  await service.refresh();
  assert.equal(events.filter((e) => e.type === 'pending_device').length, 1);
  assert.equal(events.filter((e) => e.type === 'hotspot_detected').length, 1);
  assert.ok(events.some((e) => e.type === 'devices_updated'));
});

test('hotspot evidence is latched until the owner overrides it, then new evidence reopens it', async () => {
  const { service, adapter } = makeService();
  await login(service);
  const tv = adapter.demoDevices.find((d) => d.name === 'Living Room TV');
  const laptop = adapter.demoDevices.find((d) => d.name === 'Work Laptop');

  // TV TTL returns to normal: alert remains latched.
  tv.ttl = 64;
  await service.refresh();
  let devices = service.getDevices().devices;
  assert.equal(devices.find((d) => d.mac === tv.mac).status, 'HOTSPOT_SHARING_DETECTED');
  assert.equal(service.getStatus().hotspot_alerts.length, 1);

  // Owner allows TV -> override.
  await service.allowDevice(tv.mac);
  devices = service.getDevices().devices;
  assert.equal(devices.find((d) => d.mac === tv.mac).status, 'allowed');

  // Re-running with the same old evidence doesn't reopen it.
  await service.refresh();
  assert.equal(service.getDevices().devices.find((d) => d.mac === tv.mac).status, 'allowed');

  // New, different evidence (TTL 62) reopens the alert even after the previous override.
  const events = [];
  service.on('event', (e) => events.push(e));
  tv.ttl = 62;
  await service.refresh();
  const tvAfter = service.getDevices().devices.find((d) => d.mac === tv.mac);
  assert.equal(tvAfter.status, 'HOTSPOT_SHARING_DETECTED');
  assert.equal(tvAfter.hotspot_override, false);
  assert.match(tvAfter.reasons.join(' '), /TTL=62/);
  const reopened = events.filter((e) => e.type === 'hotspot_detected');
  assert.equal(reopened.length, 1);
  assert.equal(reopened[0].message, 'Hotspot Sharing Detected: Living Room TV, TTL=62');

  // The laptop can be flagged through fingerprints alone even with a normal TTL.
  const loginResult = await service.login(CREDS);
  assert.equal(loginResult.status.hotspot_alerts.length, 1);
  await service.allowDevice(laptop.mac);
  const telemetry = await service.recordTelemetry({ mac: laptop.mac, fingerprint: 'iphone-15' });
  assert.equal(telemetry.devices.find((d) => d.mac === laptop.mac).status, 'allowed');
  const shared = await service.recordTelemetry({ mac: laptop.mac, fingerprint: 'windows-11-chrome' });
  const flagged = shared.devices.find((d) => d.mac === laptop.mac);
  assert.equal(flagged.status, 'HOTSPOT_SHARING_DETECTED');
  assert.match(flagged.reasons.join(' '), /2 distinct device fingerprints/);
  assert.equal(shared.status.hotspot_alerts.some((a) => a.mac === laptop.mac), true);
});

test('a device that leaves the router list becomes offline but keeps its policy and returns allowed', async () => {
  const { service, adapter } = makeService();
  await login(service);
  const iphoneMac = 'aa:11:22:33:44:55';
  await service.allowDevice(iphoneMac);
  adapter.demoDevices = adapter.demoDevices.filter((d) => d.mac !== iphoneMac);

  const refreshed = await service.refresh();
  const offline = refreshed.devices.find((d) => d.mac === iphoneMac);
  assert.equal(offline.online, false);
  assert.equal(offline.status, 'allowed');
  assert.equal(offline.connected_minutes, null);
  assert.equal(refreshed.counts.online, 3);
  assert.equal(refreshed.counts.allowed, 1);

  // It comes back online still allowed.
  adapter.demoDevices.push({
    mac: iphoneMac, ip: '192.168.100.101', name: "Ayesha's iPhone", online: true, connection: '5G', connected_minutes: 1, ttl: 64, ttl_source: 'demo',
  });
  const back = await service.refresh();
  assert.equal(back.devices.find((d) => d.mac === iphoneMac).online, true);
  assert.equal(back.devices.find((d) => d.mac === iphoneMac).status, 'allowed');
});

test('policy decisions and alert latches persist in the JSON store; passwords and tokens never do', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wifiguard-test-'));
  const file = path.join(dir, 'state.json');
  try {
    const store1 = new PolicyStore(file);
    const first = makeService({ store: store1 });
    const { token } = await login(first.service);
    await first.service.allowDevice('aa:11:22:33:44:55');
    await first.service.blockDevice('f0:18:98:22:aa:10');
    await first.service.allowDevice('b4:2e:99:0c:1a:7f');
    await first.service.shutdown();

    const raw = await fs.readFile(file, 'utf8');
    assert.equal(raw.includes('5jyvf'), false, 'admin password must not be stored');
    assert.equal(raw.includes('jrad6mqw'), false, 'wifi password must not be stored');
    assert.equal(raw.includes(token), false, 'agent token must not be stored');
    const parsed = JSON.parse(raw);
    const bucket = parsed.routers['mock:192.168.100.1'];
    assert.ok(bucket);
    assert.equal(bucket.devices['aa:11:22:33:44:55'].access, 'allowed');
    assert.equal(bucket.devices['f0:18:98:22:aa:10'].access, 'blocked');
    assert.equal(bucket.devices['b4:2e:99:0c:1a:7f'].hotspot_override, true);

    const second = makeService({ store: new PolicyStore(file), firewall: new SimulatedFirewallDriver() });
    const events = [];
    second.service.on('event', (e) => events.push(e));
    const relogin = await login(second.service);
    assert.equal(relogin.status.counts.allowed, 2);
    assert.equal(relogin.status.counts.blocked, 1);
    assert.equal(relogin.status.counts.pending, 1);
    assert.equal(relogin.status.counts.hotspot, 0);
    assert.equal(relogin.status.enforcement.blocked_macs.includes('aa:11:22:33:44:55'), false);
    assert.equal(relogin.status.enforcement.blocked_macs.includes('b4:2e:99:0c:1a:7f'), false);
    assert.equal(relogin.status.enforcement.blocked_macs.includes('f0:18:98:22:aa:10'), true);
    // Devices existing at login never re-announce themselves.
    assert.equal(events.filter((e) => e.type === 'pending_device' || e.type === 'hotspot_detected').length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a firewall failure rolls the access decision back and exposes the error', async () => {
  let fail = false;
  const applied = [];
  const firewall = {
    name: 'fake-live',
    live: true,
    blocked: new Set(),
    async apply(macs) {
      if (fail) throw new Error('iptables: Permission denied');
      applied.push([...macs]);
      this.blocked = new Set(macs);
      return { ok: true, driver: this.name, live: true, blocked_macs: [...macs] };
    },
  };
  const { service } = makeService({ firewall });
  await login(service);
  fail = true;
  await assert.rejects(() => service.allowDevice('aa:11:22:33:44:55'), FirewallError);
  const after = service.getDevices().devices.find((d) => d.mac === 'aa:11:22:33:44:55');
  assert.equal(after.status, 'pending', 'decision must roll back when enforcement fails');
  assert.equal(service.getStatus().enforcement.applied, false);
  assert.match(service.getStatus().enforcement.error, /Permission denied/);

  fail = false;
  const ok = await service.allowDevice('aa:11:22:33:44:55');
  assert.equal(ok.device.status, 'allowed');
  assert.equal(ok.status.enforcement.applied, true);
  assert.equal(ok.status.enforcement.error, null);
});

test('unknown devices, bad input and unauthenticated calls are rejected clearly', async () => {
  const { service } = makeService();
  await assert.rejects(() => service.allowDevice('aa:11:22:33:44:55'), UnauthorizedError);
  await assert.rejects(() => service.refresh(), UnauthorizedError);
  await login(service);
  await assert.rejects(() => service.allowDevice('de:ad:be:ef:00:99'), NotFoundError);
  await assert.rejects(() => service.allowDevice('nonsense'), /Invalid MAC/);
  await assert.rejects(() => service.login({ ...CREDS, ip: '999.1.1.1' }), /IPv4/);
  await assert.rejects(() => service.login({ ...CREDS, adapter: 'telnet' }), /Unknown adapter/);
  await service.logout();
  assert.equal(service.authenticate('anything'), false);
  await assert.rejects(async () => service.getStatus(), UnauthorizedError);
});

test('logout ends the session, clears firewall rules and emits session_ended; a new login gets a new token', async () => {
  const { service, adapter, firewall } = makeService();
  const first = await login(service);
  assert.equal(firewall.blocked.size, 4);
  const events = [];
  service.on('event', (e) => events.push(e));
  await service.logout();
  assert.equal(adapter.loggedIn, false);
  assert.equal(firewall.blocked.size, 0);
  assert.equal(service.authenticate(first.token), false);
  assert.equal(events.filter((e) => e.type === 'session_ended').length, 1);
  await assert.rejects(async () => service.getDevices(), UnauthorizedError);

  const second = await login(service);
  assert.notEqual(second.token, first.token);
  assert.equal(service.authenticate(first.token), false);
  assert.equal(service.authenticate(second.token), true);
});

test('a failed re-login keeps the existing session and credentials untouched', async () => {
  let failNext = false;
  const adapter = new MockAdapter({ delayMs: 0 });
  const originalLogin = adapter.login.bind(adapter);
  adapter.login = async (creds) => {
    if (failNext) throw new RouterAuthError('Router rejected the username or password.');
    return originalLogin(creds);
  };
  const { service } = makeService({ adapter });
  const first = await login(service);
  failNext = true;
  await assert.rejects(() => service.login({ ...CREDS, password: 'wrong-password' }), RouterAuthError);
  assert.equal(service.authenticate(first.token), true);
  assert.equal(service.getStatus().router.model, 'Huawei EchoLife HS8145C5 (Demo)');
  const devices = await service.refresh();
  assert.equal(devices.devices.length, 4);
});

test('WiFi updates validate input, apply through the adapter, refresh status and never echo the password', async () => {
  const { service, adapter } = makeService();
  await login(service);
  const events = [];
  service.on('event', (e) => events.push(e));

  await assert.rejects(
    () => service.updateWifi({ ssid_24: 'A', ssid_5: 'B', password: 'short', logout_all: false }),
    /between 8 and 63/,
  );
  await assert.rejects(
    () => service.updateWifi({ ssid_24: 'A', ssid_5: 'B', password: 'has space and ok', logout_all: 'yes' }),
    /logout_all must be true or false/,
  );
  await assert.rejects(
    () => service.updateWifi({ ssid_24: '', ssid_5: 'B', password: 'longenough1', logout_all: false }),
    /2\.4G SSID cannot be empty/,
  );
  await assert.rejects(
    () => service.updateWifi({ ssid_24: 'A', ssid_5: 'B', guest_ssid: 'A', password: 'longenough1', logout_all: false }),
    /Guest SSID must be different/,
  );
  const password = 'VeryStrongPass!2026';
  const result = await service.updateWifi({
    ssid_24: 'Fortress 2.4',
    ssid_5: 'Fortress 5G',
    guest_ssid: 'Fortress Guest',
    password,
    logout_all: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.logout_all, true);
  assert.equal(result.sessions_terminated, 'all');
  assert.deepEqual(result.changed.map((c) => c.target), ['2.4G', '5G', 'guest']);
  assert.equal(result.status.wifi.primary['2.4G'].ssid, 'Fortress 2.4');
  assert.equal(result.status.wifi.primary['5G'].ssid, 'Fortress 5G');
  assert.equal(result.status.wifi.guest.ssid, 'Fortress Guest');
  assert.equal(adapter.logoutAllCount, 1);
  assert.equal(JSON.stringify(result).includes(password), false);
  assert.equal(events.some((e) => e.type === 'wifi_updated'), true);
  assert.equal(events.some((e) => e.type === 'devices_updated'), true);
  assert.equal(events.some((e) => e.type === 'pending_device'), false, 'wifi update must not re-announce pending devices');

  // Existing guest network can later be changed without resending anything unexpected.
  const second = await service.updateWifi({
    ssid_24: 'Fortress 2.4', ssid_5: 'Fortress 5G', guest_ssid: null, password, logout_all: false,
  });
  assert.equal(second.logout_all, false);
  assert.equal(second.status.wifi.guest.ssid, 'Fortress Guest');
});

test('telemetry rejects empty or out-of-range payloads', async () => {
  const { service } = makeService();
  await login(service);
  await assert.rejects(() => service.recordTelemetry({ mac: 'aa:11:22:33:44:55' }), /at least one/);
  await assert.rejects(() => service.recordTelemetry({ mac: 'aa:11:22:33:44:55', ttl: 300 }), /between 1 and 255/);
  await assert.rejects(() => service.recordTelemetry({ ttl: 63 }), /mac or ip/);
  await assert.rejects(() => service.recordTelemetry({ ip: '192.168.100.101', ttl: '63abc' }), /between 1 and 255/);
});
