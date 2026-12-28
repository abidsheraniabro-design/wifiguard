import test from 'node:test';
import assert from 'node:assert/strict';

import { MockAdapter } from '../backend/adapters/mock.js';

test('MockAdapter logs in, reports router details and never leaks its WiFi password', async () => {
  const adapter = new MockAdapter({ delayMs: 0 });
  assert.equal(adapter.kind, 'mock');
  const info = await adapter.login({ ip: '192.168.100.1', username: 'useradmin', password: '' });
  assert.match(info.model, /HS8145C5/);
  const status = await adapter.getStatus();
  assert.match(status.model, /HS8145C5/);
  assert.equal(status.demo, true);

  const wifi = await adapter.getWifi();
  assert.equal(wifi.primary['2.4G'].ssid, 'ChinaNet-vVMD');
  assert.equal(wifi.primary['5G'].ssid, 'ChinaNet-vVMD-5G');
  assert.equal(wifi.guest, null);
  assert.equal(JSON.stringify(wifi).includes('jrad6mqw'), false);
  assert.equal(JSON.stringify(status).includes('jrad6mqw'), false);
});

test('MockAdapter exposes live devices with one TTL-63 hotspot', async () => {
  const adapter = new MockAdapter({ delayMs: 0 });
  await adapter.login({ ip: '192.168.100.1', username: 'useradmin', password: '' });
  const devices = await adapter.getDevices();
  assert.equal(devices.length, 4);
  const tv = devices.find((d) => d.name === 'Living Room TV');
  assert.ok(tv);
  assert.equal(tv.mac, 'b4:2e:99:0c:1a:7f');
  assert.equal(tv.ip, '192.168.100.102');
  assert.equal(tv.online, true);
  assert.equal(tv.connected_minutes, 312);

  const ttls = await adapter.getTtlObservations();
  assert.equal(ttls.get(tv.mac).ttl, 63);
  assert.equal(ttls.get('aa:11:22:33:44:55').ttl, 64);
});

test('MockAdapter updates both bands and optional guest in one call', async () => {
  const adapter = new MockAdapter({ delayMs: 0 });
  await adapter.login({ ip: '192.168.100.1', username: 'useradmin', password: '' });
  const result = await adapter.updateWifi({
    ssid24: 'Guardian-2.4',
    ssid5: 'Guardian-5G',
    guestSsid: 'Guardian-Guest',
    password: 'supersecret123',
    logoutAll: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.sessions_terminated, 'all');
  assert.deepEqual(result.changed.map((c) => c.target), ['2.4G', '5G', 'guest']);

  const wifi = await adapter.getWifi();
  assert.equal(wifi.primary['2.4G'].ssid, 'Guardian-2.4');
  assert.equal(wifi.primary['5G'].ssid, 'Guardian-5G');
  assert.equal(wifi.guest.ssid, 'Guardian-Guest');
  assert.equal(JSON.stringify(wifi).includes('supersecret123'), false);

  // A later update with guestSsid null leaves the guest network untouched.
  await adapter.updateWifi({
    ssid24: 'Guardian-2.4b',
    ssid5: 'Guardian-5Gb',
    guestSsid: null,
    password: 'anothersecret456',
    logoutAll: false,
  });
  const wifi2 = await adapter.getWifi();
  assert.equal(wifi2.guest.ssid, 'Guardian-Guest');
  assert.equal(wifi2.primary['2.4G'].ssid, 'Guardian-2.4b');
});
