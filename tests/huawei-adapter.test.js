import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';

import { startHuaweiFixture } from './helpers/huawei-fixture.js';
import { HuaweiHS8145C5Adapter } from '../backend/adapters/huawei.js';
import { RouterAuthError, RouterPermissionError, RouterUnreachableError } from '../backend/errors.js';

async function setup(t, options = {}) {
  const fixture = await startHuaweiFixture(options);
  t.after(() => fixture.close());
  const makeAdapter = () =>
    new HuaweiHS8145C5Adapter({ ip: '127.0.0.1', port: fixture.port, requestDelayMs: 0, timeoutMs: 1500 });
  return { fixture, makeAdapter };
}

async function loginAs(fixture, makeAdapter, username = 'useradmin', password = '5jyvf') {
  const adapter = makeAdapter();
  const info = await adapter.login({ ip: '127.0.0.1', username, password });
  return { adapter, info };
}

test('Huawei adapter completes the challenge login, reads device info and logs out', async (t) => {
  const { fixture, makeAdapter } = await setup(t);
  const { adapter, info } = await loginAs(fixture, makeAdapter);
  assert.equal(info.model, 'HS8145C5');
  assert.equal(fixture.state.loginSuccesses, 1);
  assert.equal(fixture.state.loginPosts, 1);

  const status = await adapter.getStatus();
  assert.equal(status.model, 'HS8145C5');
  assert.equal(status.firmware, 'V5.19.C20S135');
  assert.equal(status.uptime_s, 123456);

  await adapter.logout();
  assert.equal(fixture.state.sessions.size, 0);
});

test('Huawei adapter reports a wrong password without retrying and surfaces lockout', async (t) => {
  const { fixture, makeAdapter } = await setup(t);
  const adapter = makeAdapter();
  await assert.rejects(
    () => adapter.login({ ip: '127.0.0.1', username: 'useradmin', password: 'wrong' }),
    (err) => err instanceof RouterAuthError && /password|login/i.test(err.message),
  );
  assert.equal(fixture.state.loginPosts, 1, 'must not burn attempts in a retry loop');

  // Second failure leaves one attempt before lockout.
  const adapter2 = makeAdapter();
  await assert.rejects(() => adapter2.login({ ip: '127.0.0.1', username: 'useradmin', password: 'wrong2' }), RouterAuthError);
  assert.equal(fixture.state.loginPosts, 2);

  // Third failure locks the router.
  const adapter3 = makeAdapter();
  await assert.rejects(
    () => adapter3.login({ ip: '127.0.0.1', username: 'useradmin', password: 'wrong3' }),
    (err) => err instanceof RouterAuthError && /locked|wait/i.test(err.message),
  );
  assert.equal(fixture.state.loginPosts, 3);

  // While locked, no login POST is made at all.
  const adapter4 = makeAdapter();
  await assert.rejects(
    () => adapter4.login({ ip: '127.0.0.1', username: 'useradmin', password: '5jyvf' }),
    (err) => err instanceof RouterAuthError && /locked|wait/i.test(err.message),
  );
  assert.equal(fixture.state.loginPosts, 3);
});

test('Huawei adapter parses online devices, decodes JS escapes and ignores offline rows', async (t) => {
  const { fixture, makeAdapter } = await setup(t);
  const { adapter } = await loginAs(fixture, makeAdapter);
  const devices = await adapter.getDevices();
  assert.equal(devices.length, 2);
  assert.deepEqual(devices.map((d) => d.mac), ['aa:11:22:33:44:55', 'b4:2e:99:0c:1a:7f']);
  assert.equal(devices[0].name, "Ayesha's iPhone");
  assert.equal(devices[0].ip, '192.168.100.101');
  assert.equal(devices[0].connection, '5G');
  assert.equal(devices[0].connected_minutes, 134);
  assert.equal(devices[1].name, 'Living Room TV');
  assert.equal(devices[1].ip, '192.168.100.102');
  assert.equal(devices[1].connection, '2.4G');
  assert.equal(devices[1].connected_minutes, 312);
  assert.ok(devices.every((d) => d.online === true));
});

test('Huawei adapter discovers the existing radios and never returns PSKs', async (t) => {
  const { fixture, makeAdapter } = await setup(t);
  const { adapter } = await loginAs(fixture, makeAdapter);
  const wifi = await adapter.getWifi();
  assert.equal(wifi.primary['2.4G'].ssid, 'ChinaNet-vVMD');
  assert.equal(wifi.primary['5G'].ssid, 'ChinaNet-vVMD-5G');
  assert.equal(wifi.guest, null);
  assert.equal(JSON.stringify(wifi).includes('jrad6mqw'), false);
});

test('Huawei adapter updates both bands, creates a guest SSID and echoes every expected field', async (t) => {
  const { fixture, makeAdapter } = await setup(t);
  const { adapter } = await loginAs(fixture, makeAdapter);
  const password = 'NewStrongPass!2026';
  const result = await adapter.updateWifi({
    ssid24: 'Guardian-2.4',
    ssid5: 'Guardian-5G',
    guestSsid: 'Guardian-Guest',
    password,
    logoutAll: true,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.changed.map((c) => c.target), ['2.4G', '5G', 'guest']);
  assert.equal(result.sessions_terminated, 'wifi');
  assert.equal(result.logout_requested, true);
  assert.equal(result.errors.length, 0);
  assert.equal(JSON.stringify(result).includes(password), false);

  const wifi = await adapter.getWifi();
  assert.equal(wifi.primary['2.4G'].ssid, 'Guardian-2.4');
  assert.equal(wifi.primary['5G'].ssid, 'Guardian-5G');
  assert.equal(wifi.guest.ssid, 'Guardian-Guest');
  assert.equal(JSON.stringify(wifi).includes(password), false);

  assert.equal(fixture.state.addCalls.length, 1);
  const radio24 = fixture.state.radios.find((r) => r.domain.endsWith('.1'));
  const radio5 = fixture.state.radios.find((r) => r.domain.endsWith('.5'));
  const guest = fixture.state.radios.find((r) => r.domain.endsWith('.2'));
  assert.equal(radio24.ssid, 'Guardian-2.4');
  assert.equal(radio24.password, password);
  assert.equal(radio5.ssid, 'Guardian-5G');
  assert.equal(radio5.password, password);
  assert.equal(guest.guest, true);
  assert.equal(guest.ssid, 'Guardian-Guest');
  assert.equal(guest.password, password);

  const write24 = fixture.state.setWrites.find((w) => w.domain.endsWith('.1'));
  assert.equal(write24.params['y.Enable'], '1');
  assert.equal(write24.params['y.SSID'], 'Guardian-2.4');
  assert.equal(write24.params['y.SSIDAdvertisementEnabled'], '1');
  assert.equal(write24.params['y.X_HW_WPAand11iAuthenticationMode'], 'PSKAuthentication');
  assert.equal(write24.params['y.X_HW_WPAand11iEncryptionModes'], 'TKIPandAESEncryption');
  assert.equal(write24.params['y.BeaconType'], 'WPAand11i');
  assert.equal(write24.params['y.X_HW_GroupRekey'], '3600');
  assert.equal(write24.params['k.PreSharedKey'], password);
  assert.equal(write24.params['c1.ActionType'], '0');
  assert.equal(write24.params['c2.ActionType'], '1');
  assert.equal(write24.params['c2.SSIDList'], '1');
  assert.match(write24.params['x.X_HW_Token'], /^token/);
  assert.ok(write24.query.includes('k=InternetGatewayDevice.LANDevice.1.WLANConfiguration.1.PreSharedKey.1'));
});

test('Huawei adapter translates a WLAN write denial into a Super-Admin hint', async (t) => {
  const { fixture, makeAdapter } = await setup(t);
  fixture.state.rejectWrites.add('useradmin');
  const { adapter } = await loginAs(fixture, makeAdapter, 'useradmin', '5jyvf');
  await assert.rejects(
    () =>
      adapter.updateWifi({
        ssid24: 'Guardian-2.4',
        ssid5: 'Guardian-5G',
        guestSsid: null,
        password: 'NewStrongPass!2026',
        logoutAll: false,
      }),
    (err) => err instanceof RouterPermissionError && /telecomadmin|super-admin/i.test(err.message),
  );

  const admin = makeAdapter();
  await admin.login({ ip: '127.0.0.1', username: 'telecomadmin', password: 'nE7jA%5m' });
  const result = await admin.updateWifi({
    ssid24: 'Guardian-2.4',
    ssid5: 'Guardian-5G',
    guestSsid: null,
    password: 'NewStrongPass!2026',
    logoutAll: false,
  });
  assert.equal(result.ok, true);
});

test('Huawei adapter warns and still updates both bands when guest creation is unsupported', async (t) => {
  const { fixture, makeAdapter } = await setup(t);
  fixture.state.failAddcfg = true;
  const { adapter } = await loginAs(fixture, makeAdapter);
  const result = await adapter.updateWifi({
    ssid24: 'Guardian-2.4',
    ssid5: 'Guardian-5G',
    guestSsid: 'Guardian-Guest',
    password: 'NewStrongPass!2026',
    logoutAll: false,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.changed.map((c) => c.target), ['2.4G', '5G']);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /guest/i);
  const wifi = await adapter.getWifi();
  assert.equal(wifi.primary['2.4G'].ssid, 'Guardian-2.4');
  assert.equal(wifi.guest, null);
});

test('Huawei adapter reports unrecognised router errors clearly', async (t) => {
  const { fixture, makeAdapter } = await setup(t);
  fixture.state.failWriteCode = '0x5';
  const { adapter } = await loginAs(fixture, makeAdapter);
  await assert.rejects(
    () =>
      adapter.updateWifi({
        ssid24: 'Guardian-2.4',
        ssid5: 'Guardian-5G',
        guestSsid: null,
        password: 'NewStrongPass!2026',
        logoutAll: false,
      }),
    /ErrCode 0x5/,
  );
});

test('Huawei adapter transparently re-authenticates after the router expires the session', async (t) => {
  const { fixture, makeAdapter } = await setup(t);
  const { adapter } = await loginAs(fixture, makeAdapter);
  assert.equal((await adapter.getDevices()).length, 2);
  fixture.expireSessions();
  const devices = await adapter.getDevices();
  assert.equal(devices.length, 2);
  assert.equal(fixture.state.loginSuccesses, 2);
  assert.equal(fixture.state.loginPosts, 2);
});

test('Huawei adapter explains an unreachable router', async (t) => {
  const temp = http.createServer();
  temp.listen(0, '127.0.0.1');
  await once(temp, 'listening');
  const deadPort = temp.address().port;
  await new Promise((resolve) => temp.close(resolve));

  const adapter = new HuaweiHS8145C5Adapter({ ip: '127.0.0.1', port: deadPort, requestDelayMs: 0, timeoutMs: 600 });
  await assert.rejects(
    () => adapter.login({ ip: '127.0.0.1', username: 'useradmin', password: '5jyvf' }),
    (err) => err instanceof RouterUnreachableError && /Could not reach the router/i.test(err.message) && /192\.168|127\.0\.0\.1|http/i.test(err.message),
  );
});

test('Huawei adapter reads WAN summary, plan and cumulative traffic counters for info pills', async (t) => {
  const { fixture, makeAdapter } = await setup(t);
  const { adapter } = await loginAs(fixture, makeAdapter);

  const network = await adapter.getNetworkInfo();
  assert.equal(network.wan.connected, true);
  assert.equal(network.wan.ip, '203.0.113.24');
  assert.equal(network.wan.protocol, 'PPPoE');
  assert.equal(network.wan.gateway, '203.0.113.1');
  assert.deepEqual(network.wan.dns, ['203.0.113.53', '1.1.1.1']);
  assert.equal(network.service, 'Fiber Home 100M');
  assert.match(network.active_network, /PPPoE/);

  const plan = await adapter.getPlan();
  assert.equal(plan.name, 'Fiber Home 100M');
  assert.equal(plan.source, 'router');

  const traffic = await adapter.getTraffic();
  assert.deepEqual(traffic, { rx_bytes: 3412000000, tx_bytes: 742000000, source: 'router', estimated: false });
});

test('Huawei adapter reports a disconnected WAN and returns null plan/traffic when firmware exposes none', async (t) => {
  const { fixture, makeAdapter } = await setup(t, {
    wanStatus: 'Disconnected',
    wanIp: '',
    bundleName: '',
    wanRxBytes: '',
    wanTxBytes: '',
  });
  const { adapter } = await loginAs(fixture, makeAdapter);

  const network = await adapter.getNetworkInfo();
  assert.equal(network.wan.connected, false);
  assert.equal(network.wan.ip, null);
  assert.equal(network.active_network, 'WAN disconnected');
  assert.equal(await adapter.getPlan(), null);
  assert.equal(await adapter.getTraffic(), null);
});
