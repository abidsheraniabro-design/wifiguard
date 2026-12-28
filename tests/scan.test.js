import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';

import {
  classifyRouterPage,
  detectConnectedSsid,
  getDefaultGateway,
  isPrivateIpv4,
  normalizeSubnetBase,
  parseIpRouteDefault,
  parseIwScan,
  parseNmcliWifi,
  parseProcNetRoute,
  parseTermuxWifiScan,
  probeRouterHttp,
  readSavedWifiPassword,
  scanSubnet,
  scanWifiNetworks,
  securityFromCapabilities,
} from '../backend/network/scan.js';
import { ValidationError } from '../backend/errors.js';

test('normalizeSubnetBase accepts private /24 forms and rejects public or malformed targets', () => {
  assert.equal(normalizeSubnetBase('192.168.100.1'), '192.168.100');
  assert.equal(normalizeSubnetBase('192.168.100'), '192.168.100');
  assert.equal(normalizeSubnetBase('192.168.100.0/24'), '192.168.100');
  assert.equal(normalizeSubnetBase('http://192.168.100.1/'), '192.168.100');
  assert.equal(normalizeSubnetBase(''), '192.168.100');
  assert.equal(normalizeSubnetBase('10.0.5.9'), '10.0.5');
  for (const bad of ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '192.169.1.1', 'not-an-ip', '192.168.100.999']) {
    assert.throws(() => normalizeSubnetBase(bad), ValidationError, `expected ${bad} to be rejected`);
  }
  assert.equal(isPrivateIpv4('192.168.100.1'), true);
  assert.equal(isPrivateIpv4('172.20.1.1'), true);
  assert.equal(isPrivateIpv4('172.40.1.1'), false);
  assert.equal(isPrivateIpv4('203.0.113.5'), false);
});

test('classifyRouterPage recognises Huawei and OpenWrt admin pages without external calls', () => {
  const huawei = classifyRouterPage({
    status: 200,
    body: '<html><head><title>EchoLife HS8145C5</title></head><body><input type="password"></body></html>',
    headers: { server: 'Server' },
  });
  assert.equal(huawei.adapter, 'huawei');
  assert.equal(huawei.isAdmin, true);
  assert.equal(huawei.title, 'EchoLife HS8145C5');
  const openwrt = classifyRouterPage({ status: 200, body: '<html><title>OpenWrt LuCI</title>router login</html>' });
  assert.equal(openwrt.adapter, 'openwrt');
  const challenge = classifyRouterPage({ status: 401, body: 'Login required' });
  assert.equal(challenge.isAdmin, true);
  const other = classifyRouterPage({ status: 200, body: '<html><body>hello world</body></html>' });
  assert.equal(other.isAdmin, false);
});

test('scanSubnet probes all 254 hosts concurrently, keeps only reachable hosts and sorts by IP', async () => {
  const probed = [];
  const result = await scanSubnet({
    base: '192.168.100',
    timeoutMs: 50,
    concurrency: 16,
    probe: async (ip) => {
      probed.push(ip);
      if (ip === '192.168.100.1') return { ip, reachable: true, status: 200, isAdmin: true, adapter: 'huawei', title: 'Huawei' };
      if (ip === '192.168.100.20') return { ip, reachable: true, status: 200, isAdmin: false, title: 'Printer' };
      if (ip === '192.168.100.10') return { ip, reachable: true, status: 200, isAdmin: true, adapter: 'openwrt', title: 'LuCI' };
      return { ip, reachable: false };
    },
  });
  assert.equal(result.scanned, 254);
  assert.equal(result.subnet, '192.168.100.0/24');
  assert.equal(probed.length, 254);
  assert.equal(new Set(probed).size, 254);
  assert.deepEqual(result.routers.map((r) => r.ip), ['192.168.100.1', '192.168.100.10']);
  assert.deepEqual(result.hosts.map((h) => h.ip), ['192.168.100.1', '192.168.100.10', '192.168.100.20']);
  assert.equal(result.found, 3);
});

test('scanSubnet rejects public ranges before probing', async () => {
  let probed = 0;
  await assert.rejects(
    () => scanSubnet({ base: '8.8.8.8', probe: async () => { probed += 1; return { reachable: true }; } }),
    ValidationError,
  );
  assert.equal(probed, 0);
});

test('router probe follows one same-host redirect and captures admin pages from a local HTTP server', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(302, { Location: '/login.asp' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><head><title>EchoLife HS8145C5</title></head><body><input type="password" id="txt_Password"><script>GetRandCount</script></body></html>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  try {
    const result = await probeRouterHttp('127.0.0.1', { port, timeoutMs: 400 });
    assert.equal(result.reachable, true);
    assert.equal(result.isAdmin, true);
    assert.equal(result.adapter, 'huawei');
    assert.equal(result.title, 'EchoLife HS8145C5');
    assert.match(result.url, /\/login\.asp$/);
    const dead = await probeRouterHttp('127.0.0.1', { port: 1, timeoutMs: 120 });
    assert.equal(dead.reachable, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('WiFi scan parsers handle Termux, nmcli and iw output', () => {
  assert.equal(securityFromCapabilities('[WPA2-PSK-CCMP][WPA3-SAE]'), 'WPA3');
  assert.equal(securityFromCapabilities('[WPA2-PSK-CCMP][RSN]'), 'WPA2');
  assert.equal(securityFromCapabilities('[WPA-PSK-TKIP]'), 'WPA');
  assert.equal(securityFromCapabilities('[WEP]'), 'WEP');
  assert.equal(securityFromCapabilities('[ESS]'), 'Open');

  const termux = parseTermuxWifiScan(JSON.stringify([
    { ssid: 'Home', bssid: 'AA:BB:CC:DD:EE:01', rssi: -55, frequency: 2437, capabilities: '[WPA2-PSK-CCMP]' },
    { ssid: 'Home', bssid: 'AA:BB:CC:DD:EE:02', rssi: -70, frequency: 5180, capabilities: '[WPA3-SAE]' },
    { ssid: 'Cafe', bssid: 'AA:BB:CC:DD:EE:03', rssi: -80, frequency: 2412, capabilities: '[ESS]' },
  ]));
  assert.equal(termux.length, 3, 'distinct BSSIDs and SSIDs are kept, sorted strongest first');
  assert.equal(termux[0].ssid, 'Home');
  assert.equal(termux[0].signal_dbm, -55);
  assert.equal(termux[0].band, '2.4GHz');
  assert.equal(termux[0].security, 'WPA2');
  assert.equal(termux[2].ssid, 'Cafe');
  assert.equal(termux[2].security, 'Open');

  const nmcli = parseNmcliWifi([
    'Home\\:5G:AA\\:BB\\:CC\\:DD\\:EE\\:01:82:WPA2:5180',
    'Neighbour:AA\\:BB\\:CC\\:DD\\:EE\\:02:34:WPA1 WPA2:2437',
    'OpenCafe:AA\\:BB\\:CC\\:DD\\:EE\\:03:20::2412',
  ].join('\n'));
  assert.equal(nmcli.length, 3);
  assert.equal(nmcli[0].ssid, 'Home:5G');
  assert.equal(nmcli[0].signal_percent, 82);
  assert.equal(nmcli[0].signal_dbm, -59);
  assert.equal(nmcli[0].security, 'WPA2');
  assert.equal(nmcli[2].security, 'Open');

  const iw = parseIwScan(`BSS aa:bb:cc:dd:ee:01(on wlan0)
    freq: 5180
    signal: -48.00 dBm
    capability: ESS Privacy RSN
    SSID: Home 5G
BSS aa:bb:cc:dd:ee:02(on wlan0)
    freq: 2437
    signal: -72.00 dBm
    capability: ESS Privacy WPA
    SSID: Home 2.4
`);
  assert.equal(iw.length, 2);
  assert.equal(iw[0].ssid, 'Home 5G');
  assert.equal(iw[0].signal_percent, 100);
  assert.equal(iw[0].band, '5GHz');
  assert.equal(iw[0].security, 'WPA2');
});

test('gateway detection parses ip route and /proc/net/route', async () => {
  assert.equal(parseIpRouteDefault('default via 192.168.100.1 dev wlan0 proto dhcp src 192.168.100.23 metric 303'), '192.168.100.1');
  assert.equal(parseIpRouteDefault('default via 8.8.8.8 dev eth0'), null);
  assert.equal(parseIpRouteDefault(''), null);
  assert.equal(parseProcNetRoute([
    'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
    'wlan0\t00000000\t0164A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0',
    'wlan0\t0000C0A8\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0',
  ].join('\n')), '192.168.100.1');

  const viaIp = await getDefaultGateway({
    runner: { async run() { return { code: 0, stdout: 'default via 10.0.0.1 dev wlan0\n', stderr: '' }; } },
  });
  assert.deepEqual(viaIp, { ip: '10.0.0.1', source: 'ip-route' });
  const missing = await getDefaultGateway({
    runner: { async run() { return { code: 127, stdout: '', stderr: 'ip: not found' }; } },
    routeFile: '/nonexistent/route',
  });
  assert.deepEqual(missing, { ip: null, source: 'unavailable' });
});

test('saved WiFi password lookup is limited to the connected SSID and NetworkManager-authorized result', async () => {
  const calls = [];
  const runner = {
    async run(cmd, args) {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'termux-wifi-connectioninfo') return { code: 0, stdout: JSON.stringify({ ssid: 'HomeNet' }), stderr: '' };
      if (cmd === 'nmcli' && args[0] === '-s') return { code: 0, stdout: 's3cret-pass\n', stderr: '' };
      return { code: 1, stdout: '', stderr: 'no' };
    },
  };
  assert.equal(await detectConnectedSsid({ runner }), 'HomeNet');
  const ok = await readSavedWifiPassword('HomeNet', { runner });
  assert.equal(ok.password, 's3cret-pass');
  assert.equal(ok.available, true);
  const none = await readSavedWifiPassword('', { runner });
  assert.equal(none.available, false);
  assert.match(none.reason, /No WiFi network is currently connected/);

  const deniedRunner = {
    async run() { return { code: 1, stdout: '', stderr: 'Error: not authorized to read secrets' }; },
  };
  const denied = await readSavedWifiPassword('HomeNet', { runner: deniedRunner });
  assert.equal(denied.password, null);
  assert.match(denied.reason, /not authorized|Enter the WiFi password manually/i);
});

test('scanWifiNetworks attaches saved_password only to the connected network and only when requested', async () => {
  const runner = {
    async run(cmd, args) {
      const line = [cmd, ...args].join(' ');
      if (line.startsWith('termux-wifi-scaninfo')) {
        return {
          code: 0,
          stdout: JSON.stringify([
            { ssid: 'HomeNet', bssid: 'AA:BB:CC:DD:EE:01', rssi: -50, frequency: 2437, capabilities: '[WPA2-PSK]' },
            { ssid: 'Neighbour', bssid: 'AA:BB:CC:DD:EE:02', rssi: -65, frequency: 5180, capabilities: '[WPA2-PSK]' },
          ]),
          stderr: '',
        };
      }
      if (line === 'termux-wifi-connectioninfo') return { code: 0, stdout: JSON.stringify({ ssid: 'HomeNet' }), stderr: '' };
      if (cmd === 'nmcli' && args[0] === '-s') return { code: 0, stdout: 'only-mine\n', stderr: '' };
      return { code: 1, stdout: '', stderr: 'unavailable' };
    },
  };

  const withSecret = await scanWifiNetworks({ runner, includeSavedPassword: true });
  assert.equal(withSecret.available, true);
  assert.equal(withSecret.connected_ssid, 'HomeNet');
  assert.equal(withSecret.saved_password_available, true);
  assert.equal(withSecret.saved_password, 'only-mine');
  const home = withSecret.networks.find((n) => n.ssid === 'HomeNet');
  const neighbour = withSecret.networks.find((n) => n.ssid === 'Neighbour');
  assert.equal(home.connected, true);
  assert.equal(home.saved_password, 'only-mine');
  assert.equal(neighbour.connected, false);
  assert.equal('saved_password' in neighbour, false, 'third-party networks never receive a password field');

  const withoutSecret = await scanWifiNetworks({ runner, includeSavedPassword: false });
  assert.equal(withoutSecret.saved_password, null);
  assert.equal(withoutSecret.saved_password_available, false);
  assert.equal(JSON.stringify(withoutSecret).includes('only-mine'), false);
  assert.match(withoutSecret.password_note, /Sign in|never cracks/i);
});

test('scanWifiNetworks explains unsupported hosts without faking results', async () => {
  const runner = { async run() { return { code: 127, stdout: '', stderr: 'not found' }; } };
  const result = await scanWifiNetworks({ runner, includeSavedPassword: true });
  assert.equal(result.available, false);
  assert.equal(result.source, 'unsupported');
  assert.deepEqual(result.networks, []);
  assert.match(result.reason, /No WiFi scan tool/);
  assert.match(result.password_note, /never cracks/i);
});
