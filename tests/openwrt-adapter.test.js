import test from 'node:test';
import assert from 'node:assert/strict';

import { OpenWrtAdapter } from '../backend/adapters/openwrt.js';
import { SshRunner, LocalRunner } from '../backend/network/system.js';
import { RouterError, RouterUnreachableError } from '../backend/errors.js';

const BOARD = JSON.stringify({
  model: 'Netgear R7800',
  board_name: 'netgear_r7800',
  release: { description: 'OpenWrt 23.05.5 r24106-10cc5fcd00' },
});

const UCI_WIRELESS = `wireless.radio0=wifi-device
wireless.radio0.type='mac80211'
wireless.radio0.band='2g'
wireless.radio0.channel='6'
wireless.radio1=wifi-device
wireless.radio1.type='mac80211'
wireless.radio1.band='5g'
wireless.radio1.channel='36'
wireless.default_radio0=wifi-iface
wireless.default_radio0.device='radio0'
wireless.default_radio0.network='lan'
wireless.default_radio0.mode='ap'
wireless.default_radio0.ssid='Home 2.4'
wireless.default_radio0.encryption='psk2'
wireless.default_radio0.key='oldpassword'
wireless.default_radio1=wifi-iface
wireless.default_radio1.device='radio1'
wireless.default_radio1.network='lan'
wireless.default_radio1.mode='ap'
wireless.default_radio1.ssid='Home 5G'
wireless.default_radio1.encryption='psk2'
wireless.default_radio1.key='oldpassword'
wireless.guest0=wifi-iface
wireless.guest0.device='radio0'
wireless.guest0.network='guest'
wireless.guest0.mode='ap'
wireless.guest0.ssid='Home Guest'
wireless.guest0.encryption='psk2'
wireless.guest0.key='oldpassword'
wireless.guest0.isolate='1'
`;

function makeRunner(overrides = {}) {
  const calls = [];
  return {
    calls,
    async run(cmd, args = [], opts = {}) {
      calls.push({ cmd, args, opts });
      const line = `${cmd} ${args.join(' ')}`.trim();
      if (overrides[line]) return overrides[line](cmd, args, opts);
      if (line === 'ubus call system board') return { code: 0, stdout: BOARD, stderr: '' };
      if (line === 'uci show wireless') return { code: 0, stdout: UCI_WIRELESS, stderr: '' };
      if (cmd === 'cat' && args[0] === '/tmp/dhcp.leases') {
        return {
          code: 0,
          stdout: [
            '1712345678 aa:bb:cc:00:00:01 192.168.1.101 phone *',
            '1712345678 aa:bb:cc:00:00:02 192.168.1.102 * *',
          ].join('\n'),
          stderr: '',
        };
      }
      if (line === 'ip neigh show') {
        return {
          code: 0,
          stdout: [
            '192.168.1.101 dev br-lan lladdr aa:bb:cc:00:00:01 REACHABLE',
            '192.168.1.102 dev br-lan lladdr aa:bb:cc:00:00:02 STALE',
            '192.168.1.150 dev br-lan lladdr bb:bb:cc:00:00:03 DELAY',
            '192.168.1.160 dev br-lan lladdr cc:cc:cc:00:00:04 FAILED',
          ].join('\n'),
          stderr: '',
        };
      }
      if (cmd === 'uci' || cmd === 'wifi') return { code: 0, stdout: '', stderr: '' };
      return { code: 1, stdout: '', stderr: `unexpected command: ${line}` };
    },
  };
}

test('OpenWrtAdapter logs in through ubus and reports board details', async () => {
  const runner = makeRunner();
  const adapter = new OpenWrtAdapter({ runner });
  const info = await adapter.login({ ip: '192.168.1.1', username: '', password: '' });
  assert.equal(info.model, 'Netgear R7800');
  assert.match(info.firmware, /OpenWrt 23\.05\.5/);
  const status = await adapter.getStatus();
  assert.equal(status.model, 'Netgear R7800');
  const call = runner.calls.find((c) => c.cmd === 'ubus' && c.args[0] === 'call');
  assert.deepEqual(call.args, ['call', 'system', 'board']);
});

test('OpenWrtAdapter explains how to fix missing ubus access', async () => {
  const runner = makeRunner({
    'ubus call system board': () => ({ code: 127, stdout: '', stderr: 'ubus: not found' }),
  });
  const adapter = new OpenWrtAdapter({ runner });
  await assert.rejects(
    () => adapter.login({ ip: '192.168.1.1', username: 'root', password: 'secret' }),
    (err) => err instanceof RouterUnreachableError && /run the Local Agent on the OpenWrt router/i.test(err.message),
  );
});

test('OpenWrtAdapter reads 2.4G, 5G and guest networks from uci without exposing keys', async () => {
  const runner = makeRunner();
  const adapter = new OpenWrtAdapter({ runner });
  await adapter.login({ ip: '192.168.1.1', username: '', password: '' });
  const wifi = await adapter.getWifi();
  assert.equal(wifi.primary['2.4G'].ssid, 'Home 2.4');
  assert.equal(wifi.primary['5G'].ssid, 'Home 5G');
  assert.equal(wifi.guest.ssid, 'Home Guest');
  assert.equal(wifi.guest.band, '2.4G');
  assert.equal(JSON.stringify(wifi).includes('oldpassword'), false);
});

test('OpenWrtAdapter combines DHCP leases and ARP/neighbour entries into live devices', async () => {
  const runner = makeRunner();
  const adapter = new OpenWrtAdapter({ runner });
  await adapter.login({ ip: '192.168.1.1', username: '', password: '' });
  const devices = await adapter.getDevices();
  assert.deepEqual(devices.map((d) => d.mac), ['aa:bb:cc:00:00:01', 'aa:bb:cc:00:00:02', 'bb:bb:cc:00:00:03']);
  assert.equal(devices[0].name, 'phone');
  assert.equal(devices[0].ip, '192.168.1.101');
  assert.equal(devices[1].name, 'Unknown device');
  assert.equal(devices[2].ip, '192.168.1.150');
  assert.ok(devices.every((d) => d.online === true));
});

test('OpenWrtAdapter falls back to /proc/net/arp when ip neigh is unavailable', async () => {
  const runner = makeRunner({
    'ip neigh show': () => ({ code: 127, stdout: '', stderr: 'ip: not found' }),
    'cat /proc/net/arp': () => ({
      code: 0,
      stdout: [
        'IP address       HW type     Flags       HW address            Mask     Device',
        '192.168.1.120    0x1         0x2         dd:ee:ff:00:11:22     *        br-lan',
        '192.168.1.121    0x1         0x0         00:00:00:00:00:00     *        br-lan',
      ].join('\n'),
      stderr: '',
    }),
  });
  const adapter = new OpenWrtAdapter({ runner });
  await adapter.login({ ip: '192.168.1.1', username: '', password: '' });
  const devices = await adapter.getDevices();
  assert.equal(devices.length, 1);
  assert.equal(devices[0].mac, 'dd:ee:ff:00:11:22');
  assert.equal(devices[0].ip, '192.168.1.120');
});

test('OpenWrtAdapter updates each band and guest through uci, commits and reloads wifi', async () => {
  const runner = makeRunner();
  const adapter = new OpenWrtAdapter({ runner });
  await adapter.login({ ip: '192.168.1.1', username: '', password: '' });
  runner.calls.length = 0;

  const result = await adapter.updateWifi({
    ssid24: 'Fortress 2.4',
    ssid5: 'Fortress 5G',
    guestSsid: 'Fortress Guest',
    password: 'longpassword1',
    logoutAll: true,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.changed.map((c) => c.target), ['2.4G', '5G', 'guest']);
  assert.equal(result.sessions_terminated, 'wifi');
  assert.equal(result.errors.length, 0);

  const lines = runner.calls.map((c) => `${c.cmd} ${c.args.join(' ')}`);
  assert.ok(lines.includes('uci set wireless.default_radio0.ssid=Fortress 2.4'));
  assert.ok(lines.includes('uci set wireless.default_radio0.key=longpassword1'));
  assert.ok(lines.includes('uci set wireless.default_radio0.encryption=psk2'));
  assert.ok(lines.includes('uci set wireless.default_radio1.ssid=Fortress 5G'));
  assert.ok(lines.includes('uci set wireless.default_radio1.key=longpassword1'));
  assert.ok(lines.includes('uci set wireless.guest0.ssid=Fortress Guest'));
  assert.ok(lines.includes('uci set wireless.guest0.key=longpassword1'));
  assert.ok(lines.includes('uci commit wireless'));
  assert.ok(lines.includes('wifi reload'));
  assert.equal(JSON.stringify(result).includes('longpassword1'), false);
});

test('OpenWrtAdapter warns instead of inventing a guest network when none exists', async () => {
  const noGuest = UCI_WIRELESS.split('\n').filter((line) => !line.startsWith('wireless.guest0.')).join('\n');
  const runner = makeRunner({
    'uci show wireless': () => ({ code: 0, stdout: noGuest, stderr: '' }),
  });
  const adapter = new OpenWrtAdapter({ runner });
  await adapter.login({ ip: '192.168.1.1', username: '', password: '' });
  const result = await adapter.updateWifi({
    ssid24: 'Fortress 2.4',
    ssid5: 'Fortress 5G',
    guestSsid: 'Fortress Guest',
    password: 'longpassword1',
    logoutAll: false,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.changed.map((c) => c.target), ['2.4G', '5G']);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /No existing guest network/i);
});

test('OpenWrtAdapter rolls back uci changes and reports a failed commit', async () => {
  const runner = makeRunner({
    'uci commit wireless': () => ({ code: 1, stdout: '', stderr: 'I/O error' }),
  });
  const adapter = new OpenWrtAdapter({ runner });
  await adapter.login({ ip: '192.168.1.1', username: '', password: '' });
  await assert.rejects(
    () =>
      adapter.updateWifi({
        ssid24: 'Fortress 2.4',
        ssid5: 'Fortress 5G',
        guestSsid: null,
        password: 'longpassword1',
        logoutAll: false,
      }),
    (err) => err instanceof RouterError && /commit/i.test(err.message),
  );
  const lines = runner.calls.map((c) => `${c.cmd} ${c.args.join(' ')}`);
  assert.ok(lines.includes('uci revert wireless'));
  assert.equal(lines.includes('wifi reload'), false);
});

test('SshRunner tunnels quoted commands through key-based SSH', async () => {
  const local = {
    calls: [],
    async run(cmd, args) {
      this.calls.push({ cmd, args });
      return { code: 0, stdout: 'ok', stderr: '' };
    },
  };
  const ssh = new SshRunner('root@192.168.1.1', { local });
  const result = await ssh.run('uci', ['set', "wireless.default_radio0.ssid=Home's WiFi"]);
  assert.equal(result.stdout, 'ok');
  const call = local.calls[0];
  assert.equal(call.cmd, 'ssh');
  assert.ok(call.args.includes('root@192.168.1.1'));
  assert.match(call.args.at(-1), /^'uci' 'set' 'wireless\.default_radio0\.ssid=Home'\\''s WiFi'$/);
  assert.ok(new LocalRunner() instanceof LocalRunner);
});

const UBUS_NETWORK_DUMP = JSON.stringify({
  interface: [
    { interface: 'lan', up: true, proto: 'static', 'ipv4-address': [{ address: '192.168.1.1', mask: 24 }] },
    { interface: 'loopback', up: true, proto: 'static', 'ipv4-address': [{ address: '127.0.0.1', mask: 8 }] },
    {
      interface: 'wan',
      up: true,
      proto: 'pppoe',
      l3_device: 'pppoe-wan',
      'ipv4-address': [{ address: '203.0.113.9', mask: 32 }],
      route: [{ target: '0.0.0.0', mask: 0, nexthop: '203.0.113.1' }],
      'dns-server': ['203.0.113.53', '1.1.1.1'],
      uptime: 4321,
    },
  ],
});

const UCI_PLAN = `wifiguard.plan=plan
wifiguard.plan.name='Fibre 250M'
wifiguard.plan.quota_gb='250'
`;

test('OpenWrtAdapter reads WAN status, active bands, plan and device counters for info pills', async () => {
  const runner = makeRunner({
    'ubus call network.interface dump': () => ({ code: 0, stdout: UBUS_NETWORK_DUMP, stderr: '' }),
    'uci show wifiguard': () => ({ code: 0, stdout: UCI_PLAN, stderr: '' }),
    'ubus call network.device status {"name":"pppoe-wan"}': () => ({
      code: 0,
      stdout: JSON.stringify({ statistics: { rx_bytes: 9000000000, tx_bytes: 2000000000 } }),
      stderr: '',
    }),
  });
  const adapter = new OpenWrtAdapter({ runner });
  await adapter.login({ ip: '192.168.1.1', username: '', password: '' });

  const network = await adapter.getNetworkInfo();
  assert.equal(network.wan.connected, true);
  assert.equal(network.wan.ip, '203.0.113.9');
  assert.equal(network.wan.gateway, '203.0.113.1');
  assert.equal(network.wan.protocol, 'PPPoE');
  assert.equal(network.wan.interface, 'wan');
  assert.deepEqual(network.wan.dns, ['203.0.113.53', '1.1.1.1']);
  assert.match(network.active_network, /PPPoE · 203\.0\.113\.9/);
  assert.deepEqual(network.bands.map((b) => b.ssid).sort(), ['Home 2.4', 'Home 5G', 'Home Guest']);

  const plan = await adapter.getPlan();
  assert.equal(plan.name, 'Fibre 250M');
  assert.equal(plan.quota_gb, 250);
  assert.equal(plan.quota_bytes, 250 * 1024 ** 3);
  assert.equal(plan.source, 'router');

  const traffic = await adapter.getTraffic();
  assert.deepEqual(traffic, { rx_bytes: 9000000000, tx_bytes: 2000000000, source: 'router', estimated: false });
  assert.ok(runner.calls.some((c) => c.cmd === 'ubus' && c.args[1] === 'network.device'));
});

test('OpenWrtAdapter falls back to /proc/net/dev counters and returns null plan when uci has none', async () => {
  const procNetDev = [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0',
    ' pppoe-wan: 5000 5 0 0 0 0 0 0 2000 2 0 0 0 0 0 0',
    ' br-lan: 9000 9 0 0 0 0 0 0 3000 3 0 0 0 0 0 0',
  ].join('\n');
  const runner = makeRunner({
    'ubus call network.interface dump': () => ({ code: 0, stdout: UBUS_NETWORK_DUMP, stderr: '' }),
    'ubus call network.device status {"name":"pppoe-wan"}': () => ({ code: 1, stdout: '', stderr: 'not found' }),
    'cat /proc/net/dev': () => ({ code: 0, stdout: procNetDev, stderr: '' }),
    'uci show wifiguard': () => ({ code: 1, stdout: '', stderr: 'uci: Entry not found' }),
  });
  const adapter = new OpenWrtAdapter({ runner });
  await adapter.login({ ip: '192.168.1.1', username: '', password: '' });
  const plan = await adapter.getPlan();
  assert.equal(plan, null);
  const traffic = await adapter.getTraffic();
  assert.deepEqual(traffic, { rx_bytes: 5000, tx_bytes: 2000, source: 'router', estimated: false });
});

test('OpenWrtAdapter reports a down WAN as disconnected', async () => {
  const downDump = JSON.stringify({
    interface: [{ interface: 'wan', up: false, proto: 'dhcp', route: [] }],
  });
  const runner = makeRunner({
    'ubus call network.interface dump': () => ({ code: 0, stdout: downDump, stderr: '' }),
  });
  const adapter = new OpenWrtAdapter({ runner });
  await adapter.login({ ip: '192.168.1.1', username: '', password: '' });
  const network = await adapter.getNetworkInfo();
  assert.equal(network.wan.connected, false);
  assert.equal(network.wan.ip, null);
  assert.equal(network.active_network, 'DHCP disconnected');
});
