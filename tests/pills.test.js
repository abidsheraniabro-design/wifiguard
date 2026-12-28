import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createWiFiGuardServer } from '../backend/app.js';
import { WiFiGuardService } from '../backend/service.js';
import { MockAdapter } from '../backend/adapters/mock.js';
import { SimulatedFirewallDriver } from '../backend/network/firewall.js';
import { MemoryStore, PolicyStore } from '../backend/store.js';
import { ValidationError } from '../backend/errors.js';

const CREDS = { ip: '192.168.100.1', username: 'useradmin', password: '5jyvf', adapter: 'mock' };
const GIB = 1024 * 1024 * 1024;

function makeService({ adapter = new MockAdapter({ delayMs: 0 }), store = new MemoryStore(), config = {}, scanner = null, hostTrafficReader = null } = {}) {
  const service = new WiFiGuardService({
    adapterFactory: async () => adapter,
    store,
    firewall: new SimulatedFirewallDriver(),
    pollIntervalMs: 0,
    ttlSampler: null,
    scanner,
    hostTrafficReader,
    config: { firewallMode: 'simulated', usageFile: null, ...config },
  });
  return { service, adapter };
}

async function api(base, route, { method = 'GET', token = null, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${base}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* static */ }
  return { status: res.status, json, text };
}

async function startServer(t, options = {}) {
  const { service, adapter } = makeService(options);
  const instance = createWiFiGuardServer({ service, heartbeatMs: 100 });
  const address = await instance.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await instance.close();
    await service.shutdown();
  });
  return { service, adapter, instance, base, port: address.port };
}

test('login prepares info pills for bundle, network, data, WAN IP, uptime and devices', async () => {
  const { service } = makeService();
  try {
    await service.login(CREDS);
    const pills = await service.getPills();
    assert.match(pills.updated_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(pills.pills.map((p) => p.id), ['bundle', 'network', 'data', 'wan_ip', 'uptime', 'clients']);

    const byId = Object.fromEntries(pills.pills.map((p) => [p.id, p]));
    assert.equal(byId.bundle.label, 'Active Bundle');
    assert.equal(byId.bundle.value, 'Fiber Home 100M');
    assert.equal(byId.bundle.source, 'router');
    assert.equal(pills.bundle.quota_bytes, 500 * GIB);
    assert.equal(byId.bundle.metrics.find((m) => m.label === 'Quota').value, '500 GB');

    assert.equal(byId.network.value, 'WAN Connected');
    assert.match(byId.network.detail, /PPPoE/);
    assert.match(byId.network.detail, /ChinaNet-vVMD-5G/);
    assert.equal(pills.network.wan.connected, true);
    assert.equal(pills.network.wan.ip, '203.0.113.24');
    assert.equal(pills.network.bands.length, 2);
    assert.equal(pills.network.connected_clients, 4);

    assert.equal(byId.data.value, pills.usage.formatted.today);
    assert.match(byId.data.value, /^(\d+(\.\d+)? (B|KB|MB|GB)|0 MB)$/);
    assert.equal(byId.data.available, true);
    assert.equal(byId.data.estimated, false);
    assert.match(byId.data.detail, /^Today · This Month .* · Session .*$/);
    assert.deepEqual(byId.data.metrics.map((m) => m.label), ['Today', 'This Month', 'Session']);
    assert.deepEqual(byId.data.metrics.map((m) => m.value), [pills.usage.formatted.today, pills.usage.formatted.month, pills.usage.formatted.session]);
    assert.equal(byId.data.source, 'router');

    assert.equal(byId.wan_ip.value, '203.0.113.24');
    assert.equal(byId.uptime.value, '3d 2h');
    assert.equal(byId.clients.value, '4 online');
    assert.equal(byId.clients.available, true);
  } finally {
    await service.shutdown();
  }
});

test('data pill accumulates router counter deltas across refreshes and updates daily/monthly/session totals', async () => {
  const { service, adapter } = makeService();
  try {
    await service.login(CREDS);
    // Simulate 10 seconds of traffic on the stateful demo router.
    adapter.mockStartedAt -= 10_000;
    const pills = await service.getPills();
    const usage = pills.usage;
    const expected = 10 * (2_350_000 + 410_000);
    assert.ok(usage.day_bytes >= expected, `expected at least ${expected} bytes, got ${usage.day_bytes}`);
    assert.equal(usage.month_bytes, usage.day_bytes);
    assert.equal(usage.session_bytes, usage.day_bytes);
    assert.notEqual(pills.pills.find((p) => p.id === 'data').value, '0 MB');
    assert.match(pills.pills.find((p) => p.id === 'data').detail, /Today · This Month .* Session /);
    assert.ok(pills.bundle.used_bytes >= expected);
  } finally {
    await service.shutdown();
  }
});

test('bundle falls back from router plan to manual plan settings and then to Unknown Bundle', async () => {
  const adapter = new MockAdapter({ delayMs: 0 });
  adapter.getPlan = async () => null;
  const { service } = makeService({ adapter });
  try {
    await service.login(CREDS);
    let pills = await service.getPills();
    assert.equal(pills.bundle.name, 'Unknown Bundle');
    assert.equal(pills.bundle.source, 'default');
    assert.equal(pills.bundle.quota_bytes, null);
    assert.equal(pills.pills[0].value, 'Unknown Bundle');

    const saved = await service.setPlanSettings({ name: 'Home 200M', quota_gb: 200 });
    assert.equal(saved.ok, true);
    assert.equal(saved.plan.name, 'Home 200M');
    assert.equal(saved.plan.quota_gb, 200);
    assert.equal(saved.plan.quota_bytes, 200 * GIB);
    assert.equal(saved.plan.source, 'manual');
    assert.equal(saved.pills.pills.find((p) => p.id === 'bundle').value, 'Home 200M');

    pills = await service.getPills();
    assert.equal(pills.bundle.name, 'Home 200M');
    assert.equal(pills.bundle.quota_bytes, 200 * GIB);
    assert.equal(pills.bundle.source, 'manual');
    assert.match(pills.pills[0].detail, /Manual plan/);

    // Quota without a name still produces a usable manual plan.
    await service.setPlanSettings({ name: null, quota_gb: 50 });
    pills = await service.getPills();
    assert.equal(pills.bundle.name, 'Custom plan');
    assert.equal(pills.bundle.quota_gb, 50);

    // Clearing both fields returns to Unknown Bundle.
    await service.setPlanSettings({ name: '', quota_gb: null });
    pills = await service.getPills();
    assert.equal(pills.bundle.name, 'Unknown Bundle');
    assert.equal(pills.bundle.source, 'default');

    await assert.rejects(() => service.setPlanSettings({ name: 'X', quota_gb: -5 }), ValidationError);
    await assert.rejects(() => service.setPlanSettings({ name: 42, quota_gb: 10 }), ValidationError);
    await assert.rejects(() => service.setPlanSettings({ name: 'bad\u0000name', quota_gb: 10 }), ValidationError);
  } finally {
    await service.shutdown();
  }
});

test('a plan reported by the router takes precedence over the manual setting', async () => {
  const { service } = makeService();
  try {
    await service.login(CREDS);
    await service.setPlanSettings({ name: 'Manual 200M', quota_gb: 200 });
    const pills = await service.getPills();
    assert.equal(pills.bundle.name, 'Fiber Home 100M');
    assert.equal(pills.bundle.source, 'router');
  } finally {
    await service.shutdown();
  }
});

test('manual plan and monthly usage persist on disk across sign-out and sign-in', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wg-persist-'));
  const stateFile = path.join(dir, 'state.json');
  const usageFile = path.join(dir, 'usage.json');
  const created = [];
  const factory = async () => {
    const adapter = new MockAdapter({ delayMs: 0 });
    adapter.getPlan = async () => null;
    created.push(adapter);
    return adapter;
  };
  const service = new WiFiGuardService({
    adapterFactory: factory,
    store: new PolicyStore(stateFile),
    firewall: new SimulatedFirewallDriver(),
    pollIntervalMs: 0,
    ttlSampler: null,
    config: { firewallMode: 'simulated', stateFile, usageFile },
  });
  try {
    await service.login(CREDS);
    await service.setPlanSettings({ name: 'Persisted 300M', quota_gb: 300 });
    created[0].mockStartedAt -= 5_000;
    const first = await service.getPills();
    assert.ok(first.usage.month_bytes > 0);
    assert.ok(first.usage.session_bytes > 5_000_000);
    const monthBefore = first.usage.month_bytes;
    const oldSession = first.usage.session_bytes;
    await service.logout();

    await service.login(CREDS);
    const second = await service.getPills();
    assert.equal(second.bundle.name, 'Persisted 300M');
    assert.equal(second.bundle.quota_gb, 300);
    assert.equal(second.bundle.source, 'manual');
    assert.ok(second.usage.month_bytes >= monthBefore, 'monthly total must survive sign-out');
    assert.ok(second.usage.session_bytes < oldSession / 10, 'a new sign-in starts a fresh session total');
    assert.ok(second.usage.month_bytes >= monthBefore + second.usage.session_bytes);

    const onDisk = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    assert.equal(onDisk.settings[Object.keys(onDisk.settings)[0]].plan.name, 'Persisted 300M');
    assert.equal(JSON.stringify(onDisk).includes('5jyvf'), false, 'router password must never be persisted');
    const usageDisk = JSON.parse(await fs.readFile(usageFile, 'utf8'));
    assert.ok(Object.keys(usageDisk.routers).length >= 1);
    await fs.rm(dir, { recursive: true, force: true });
  } finally {
    await service.shutdown();
  }
});

test('usage is labelled Estimated when falling back to host counters and Unavailable when no counters exist', async () => {
  const adapter = new MockAdapter({ delayMs: 0 });
  adapter.getTraffic = async () => null;
  const hostTrafficReader = async () => ({ rx_bytes: 1_000_000, tx_bytes: 500_000, source: 'agent', estimated: true, ifname: 'wlan0' });
  const { service } = makeService({ adapter, config: { hostTrafficFallback: true }, hostTrafficReader });
  try {
    await service.login(CREDS);
    const pills = await service.getPills();
    assert.equal(pills.usage.estimated, true);
    assert.equal(pills.usage.host_fallback, true);
    assert.equal(pills.usage.source, 'agent');
    assert.match(pills.usage.note, /Estimated from Local Agent host counters/);
    const data = pills.pills.find((p) => p.id === 'data');
    assert.equal(data.estimated, true);
    assert.match(data.detail, /Estimated/);
  } finally {
    await service.shutdown();
  }

  const adapter2 = new MockAdapter({ delayMs: 0 });
  adapter2.getTraffic = async () => null;
  const second = makeService({ adapter: adapter2, config: { hostTrafficFallback: false } });
  try {
    await second.service.login(CREDS);
    const pills = await second.service.getPills();
    assert.equal(pills.usage.available, false);
    const data = pills.pills.find((p) => p.id === 'data');
    assert.equal(data.available, false);
    assert.equal(data.value, 'Unavailable');
    assert.match(data.detail, /No traffic counters available · Estimated unavailable/);
  } finally {
    await second.service.shutdown();
  }
});

test('pills and settings endpoints require auth; plan updates flow through the API', async (t) => {
  const { base } = await startServer(t);
  assert.equal((await api(base, '/pills')).status, 401);
  assert.equal((await api(base, '/pills/refresh', { method: 'POST' })).status, 401);
  assert.equal((await api(base, '/settings/plan', { method: 'POST', body: { name: 'X', quota_gb: 1 } })).status, 401);

  const login = await api(base, '/login', { method: 'POST', body: CREDS });
  assert.equal(login.status, 200);
  const token = login.json.token;

  const pills = await api(base, '/pills', { token });
  assert.equal(pills.status, 200);
  assert.equal(pills.json.pills.length, 6);
  assert.equal(pills.json.pills[0].id, 'bundle');

  const refresh = await api(base, '/pills/refresh', { method: 'POST', token });
  assert.equal(refresh.status, 200);
  assert.ok(refresh.json.updated_at);

  const update = await api(base, '/settings/plan', { method: 'POST', token, body: { name: 'Studio 500', quota_gb: 500 } });
  assert.equal(update.status, 200);
  assert.equal(update.json.plan.name, 'Studio 500');
  assert.equal(update.json.plan.quota_bytes, 500 * GIB);

  const bad = await api(base, '/settings/plan', { method: 'POST', token, body: { name: 'Bad', quota_gb: 'lots' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'validation_error');
});

test('scan and gateway endpoints work before login; saved password is only included for authenticated requests', async (t) => {
  const scannerCalls = [];
  const scanner = {
    async scanWifiNetworks({ includeSavedPassword }) {
      scannerCalls.push({ includeSavedPassword });
      return {
        available: true,
        source: 'nmcli',
        connected_ssid: 'HomeNet',
        connected_network: { ssid: 'HomeNet', signal_dbm: -50, security: 'WPA2' },
        networks: [
          { ssid: 'HomeNet', signal_dbm: -50, signal_percent: 100, security: 'WPA2', band: '2.4GHz', connected: true, ...(includeSavedPassword ? { saved_password: 'agent-secret' } : {}) },
          { ssid: 'Neighbour', signal_dbm: -70, signal_percent: 60, security: 'WPA2', band: '5GHz', connected: false },
        ],
        saved_password_available: includeSavedPassword,
        saved_password: includeSavedPassword ? 'agent-secret' : null,
        password_note: includeSavedPassword ? 'Saved password retrieved only for the connected network.' : 'Sign in to reveal a saved password.',
        reason: null,
      };
    },
    async scanSubnet(args) {
      scannerCalls.push({ scanSubnet: args });
      return { ...args, subnet: `${args.base}.0/24`, scanned: 254, found: 1, routers: [{ ip: `${args.base}.1`, adapter: 'huawei', isAdmin: true, title: 'EchoLife HS8145C5' }], hosts: [], took_ms: 12 };
    },
    async getDefaultGateway() {
      return { ip: '192.168.100.1', source: 'ip-route' };
    },
  };
  const { base } = await startServer(t, { scanner, config: { allowSavedWifiPassword: true } });

  const pre = await api(base, '/scan/wifi');
  assert.equal(pre.status, 200);
  assert.equal(scannerCalls[0].includeSavedPassword, false);
  assert.equal(pre.json.saved_password, null);
  assert.equal(JSON.stringify(pre.json).includes('agent-secret'), false);

  const login = await api(base, '/login', { method: 'POST', body: CREDS });
  const token = login.json.token;

  const post = await api(base, '/scan/wifi', { token });
  assert.equal(post.status, 200);
  assert.equal(scannerCalls[1].includeSavedPassword, true);
  assert.equal(post.json.saved_password, 'agent-secret');
  const connected = post.json.networks.find((n) => n.connected);
  const other = post.json.networks.find((n) => !n.connected);
  assert.equal(connected.saved_password, 'agent-secret');
  assert.equal('saved_password' in other, false);

  const badToken = await api(base, '/scan/wifi', { token: 'not-a-real-token' });
  assert.equal(badToken.json.saved_password, null, 'invalid tokens are treated as anonymous');

  const routeScan = await api(base, '/scan/router?base=192.168.100.1&port=8080');
  assert.equal(routeScan.status, 200);
  assert.deepEqual(scannerCalls.find((c) => c.scanSubnet)?.scanSubnet, { base: '192.168.100', port: 8080 });
  assert.equal(routeScan.json.routers[0].ip, '192.168.100.1');

  const publicScan = await api(base, '/scan/router?base=8.8.8.8');
  assert.equal(publicScan.status, 400);
  assert.equal(publicScan.json.error.code, 'validation_error');

  const gateway = await api(base, '/network/gateway');
  assert.equal(gateway.status, 200);
  assert.deepEqual(gateway.json, { ip: '192.168.100.1', source: 'ip-route' });
});

test('allowSavedWifiPassword=false disables saved-password lookup even after login', async (t) => {
  const seen = [];
  const scanner = {
    async scanWifiNetworks({ includeSavedPassword }) {
      seen.push(includeSavedPassword);
      return { available: true, source: 'nmcli', networks: [], connected_ssid: null, saved_password: null, saved_password_available: false, password_note: 'n/a', reason: null };
    },
    async scanSubnet() { throw new Error('not used'); },
    async getDefaultGateway() { return { ip: null, source: 'unavailable' }; },
  };
  const { base } = await startServer(t, { scanner, config: { allowSavedWifiPassword: false } });
  const login = await api(base, '/login', { method: 'POST', body: CREDS });
  const res = await api(base, '/scan/wifi', { token: login.json.token });
  assert.equal(res.status, 200);
  assert.equal(seen[0], false);
});
