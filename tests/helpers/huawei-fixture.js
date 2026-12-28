import http from 'node:http';
import { once } from 'node:events';

/**
 * A small fake EchoLife ONT web UI used by adapter tests. It implements the
 * HiSilicon flow we rely on: GetRandCount -> login.cgi, page tokens, set.cgi
 * writes and WlanBasic.asp JavaScript objects. It is intentionally independent
 * from the production adapter.
 */
export async function startHuaweiFixture(options = {}) {
  const state = {
    users: { useradmin: '5jyvf', telecomadmin: 'nE7jA%5m' },
    rejectWrites: new Set(),
    failWriteCode: null,
    failAddcfg: false,
    loginTimes: 0,
    lockLeft: 0,
    failStat: '0',
    tokens: new Set(),
    sessions: new Set(),
    currentUser: null,
    loginPosts: 0,
    loginSuccesses: 0,
    setWrites: [],
    addCalls: [],
    radioSeq: 0,
    tokenSeq: 0,
    sessionSeq: 0,
    radios: [],
  };

  function addRadio({ instance, band, ifName, ssid, password, lowerLayers, iface = 'InternetGatewayDevice.LANDevice.1.WLANConfiguration' }) {
    const radio = {
      domain: `${iface}.${instance}`,
      instance: String(instance),
      band,
      ifName,
      ssid,
      password,
      enabled: true,
      advertised: true,
      deviceNum: '32',
      wmm: '1',
      beaconType: 'WPAand11i',
      authMode: 'PSKAuthentication',
      encModes: 'TKIPandAESEncryption',
      rekey: '3600',
      lowerLayers,
      guest: false,
    };
    state.radios.push(radio);
    return radio;
  }

  addRadio({
    instance: 1, band: '2.4G', ifName: 'ath0', ssid: options.ssid24 ?? 'ChinaNet-vVMD', password: options.password ?? 'jrad6mqw',
    lowerLayers: 'InternetGatewayDevice.LANDevice.1.WiFi.Radio.1',
  });
  addRadio({
    instance: 5, band: '5G', ifName: 'ath4', ssid: options.ssid5 ?? 'ChinaNet-vVMD-5G', password: options.password ?? 'jrad6mqw',
    lowerLayers: 'InternetGatewayDevice.LANDevice.1.WiFi.Radio.2',
  });

  function issueToken() {
    state.tokenSeq += 1;
    const token = `token${state.tokenSeq.toString(16).padStart(24, '0')}`;
    state.tokens.add(token);
    return token;
  }

  function jsString(value) {
    return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  }

  function loginPage() {
    return `<html><head><title></title><script>
      var FailStat = '${state.failStat}';
      var LoginTimes = '${state.loginTimes}';
      var ModeCheckTimes = '0';
      var LockLeftTime = '${state.lockLeft}';
      var errloginlockNum = '3';
      var ProductName = 'HS8145C5';
      var CfgMode = 'COMMON';
      function LoginSubmit() { /* posts login.cgi */ }
    </script></head><body>
      <input type="text" id="txt_Username" /><input type="password" id="txt_Password" />
      <input type="button" id="loginbutton" />
    </body></html>`;
  }

  function wlanPage() {
    const token = issueToken();
    const radios = state.radios.map((r) => {
      const a = Array(24).fill('');
      a[0] = r.domain; a[1] = r.ifName; a[2] = r.enabled ? '1' : '0'; a[3] = r.ssid; a[4] = r.advertised ? '1' : '0';
      a[5] = r.deviceNum; a[6] = r.wmm; a[7] = r.beaconType;
      a[8] = '1'; a[9] = '1'; a[10] = '1'; a[11] = '1';
      a[12] = r.encModes; a[13] = r.authMode; a[14] = 'AESEncryption'; a[15] = 'PSKAuthentication';
      a[16] = r.encModes; a[17] = r.authMode; a[18] = r.rekey;
      a[19] = ''; a[20] = ''; a[21] = ''; a[22] = ''; a[23] = r.lowerLayers;
      return `new stWlan(${a.map(jsString).join(',')})`;
    });
    const keys = state.radios.map((r) => `new stPreSharedKey(${jsString(`${r.domain}.PreSharedKey.1`)},${jsString(r.password)},"")`);
    return `<html><body>
      <input type="hidden" id="hwonttoken" value="${token}">
      <script>
        var WlanArr = new Array(${radios.join(',\n')}, null);
        var wpaPskKey = new Array(${keys.join(',\n')}, null);
      </script>
    </body></html>`;
  }

  function devicesPage() {
    const rows = [
      `new USERDevice("InternetGatewayDevice\\x2eLANDevice\\x2e1\\x2eX_HW_UserDev\\x2e1","192\\x2e168\\x2e100\\x2e101","AA\\x3a11\\x3a22\\x3a33\\x3a44\\x3a55","SSID5","DHCP","Computer","Online","SSID5","02:14","Ayesha's iPhone","","","","")`,
      `new USERDevice("InternetGatewayDevice\\x2eLANDevice\\x2e1\\x2eX_HW_UserDev\\x2e2","192.168.100.102","B4:2E:99:0C:1A:7F","SSID1","DHCP","STB","Online","SSID1","05:12","Living Room TV","","","","")`,
      `new USERDevice("InternetGatewayDevice.LANDevice.1.X_HW_UserDev.3","192.168.100.160","EE:11:22:33:44:55","LAN1","DHCP","PC","Offline","LAN1","00:01","Old PC","","","","")`,
    ];
    return `<html><body><script>
      var UserDevinfo = new Array(${rows.join(',\n')}, null);
    </script></body></html>`;
  }

  function readBody(req) {
    return new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
  }

  function hasSession(req) {
    const match = /sid=([^;]+)/.exec(req.headers.cookie ?? '');
    return Boolean(match && state.sessions.has(match[1]));
  }

  async function handler(req, res) {
    const url = new URL(req.url, 'http://fixture.local');
    const path = url.pathname;
    const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : '';
    const send = (status, text, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
      res.end(text);
    };

    if (path === '/' && req.method === 'GET') return send(200, loginPage());

    if (path === '/asp/GetRandCount.asp' && req.method === 'POST') {
      return send(200, `\ufeff${issueToken()}`);
    }

    if (path === '/login.cgi' && req.method === 'POST') {
      state.loginPosts += 1;
      const form = new URLSearchParams(body);
      const token = form.get('x.X_HW_Token');
      if (!token || !state.tokens.has(token)) return send(400, 'bad token');
      state.tokens.delete(token);
      const username = form.get('UserName') ?? '';
      const password = Buffer.from(form.get('PassWord') ?? '', 'base64').toString('utf8');
      const locked = state.failStat === '1' || (state.loginTimes >= 3 && state.lockLeft > 0);
      if (!locked && state.users[username] !== undefined && state.users[username] === password) {
        state.sessionSeq += 1;
        const sid = `sid${state.sessionSeq}`;
        state.sessions.add(sid);
        state.currentUser = username;
        state.loginSuccesses += 1;
        return send(200, "<html>Waiting...<script>top.location.replace('index.asp');</script></html>", {
          'Set-Cookie': `Cookie=sid=${sid}; path=/`,
        });
      }
      if (!locked) {
        state.loginTimes += 1;
        if (state.loginTimes >= 3) {
          state.failStat = '1';
          state.lockLeft = 42;
        }
      }
      return send(200, "<html><script>top.location.replace('/');</script></html>");
    }

    if (path === '/index.asp' && req.method === 'GET') {
      if (!hasSession(req)) return send(403, 'Forbidden');
      return send(200, '<html><frameset><frame src="CustomApp/mainpage.asp"></frameset></html>');
    }

    if (path === '/html/bbsp/common/GetLanUserDevInfo.asp' && req.method === 'GET') {
      if (!hasSession(req)) return send(403, 'Forbidden');
      return send(200, devicesPage());
    }

    if (path === '/html/ssmp/deviceinfo/deviceinfo.asp' && req.method === 'GET') {
      if (!hasSession(req)) return send(403, 'Forbidden');
      return send(200, `<html><script>var ProductName = 'HS8145C5'; var SoftwareVersion = 'V5.19.C20S135'; var SerialNumber = "48575443TEST"; var uptime = '${options.uptime ?? 123456}'; var WANIP = '${options.wanIp ?? '203.0.113.24'}'; var WANConnectionStatus = '${options.wanStatus ?? 'Connected'}'; var WANMode = '${options.wanMode ?? 'PPPoE'}'; var WANGateway = '203.0.113.1'; var DNSServers = '203.0.113.53,1.1.1.1'; var BundleName = '${options.bundleName ?? 'Fiber Home 100M'}'; var WanRxBytes = '${options.wanRxBytes ?? 3412000000}'; var WanTxBytes = '${options.wanTxBytes ?? 742000000}';</script></html>`);
    }

    if (path === '/html/amp/wlanbasic/WlanBasic.asp' && req.method === 'GET') {
      if (!hasSession(req)) return send(403, 'Forbidden');
      return send(200, wlanPage());
    }

    if (path === '/html/ssmp/common/GetRandToken.asp' && req.method === 'GET') {
      if (!hasSession(req)) return send(403, 'Forbidden');
      return send(200, issueToken());
    }

    if (path === '/set.cgi' && req.method === 'POST') {
      if (!hasSession(req)) return send(403, 'Forbidden');
      const form = new URLSearchParams(body);
      const token = form.get('x.X_HW_Token');
      if (!token || !state.tokens.has(token)) return send(200, '<html>ErrCode = "0x2"</html>');
      state.tokens.delete(token);
      if (state.rejectWrites.has(state.currentUser)) return send(200, '<html>ErrCode = "0x1"</html>');
      if (state.failWriteCode) return send(200, `<html>ErrCode = "${state.failWriteCode}"</html>`);

      const node = url.searchParams.get('y') ?? '';
      if (node.endsWith('.X_HW_AttachConf')) return send(200, '<html><script>ErrCode = "0x0"</script></html>');
      const radio = state.radios.find((r) => r.domain === node);
      if (radio && form.has('y.SSID')) {
        state.setWrites.push({ domain: node, params: Object.fromEntries(form.entries()), query: url.search });
        radio.ssid = form.get('y.SSID');
        radio.enabled = form.get('y.Enable') === '1';
        radio.password = form.get('k.PreSharedKey') ?? radio.password;
        radio.beaconType = form.get('y.BeaconType') ?? radio.beaconType;
        return send(200, '<html><script>ErrCode = "0x0"</script></html>');
      }
      return send(200, '<html><script>ErrCode = "0x0"</script></html>');
    }

    if (path === '/addcfg.cgi' && req.method === 'POST') {
      if (!hasSession(req)) return send(403, 'Forbidden');
      const form = new URLSearchParams(body);
      const token = form.get('x.X_HW_Token');
      if (!token || !state.tokens.has(token)) return send(200, '<html>ErrCode = "0x2"</html>');
      state.tokens.delete(token);
      if (state.rejectWrites.has(state.currentUser)) return send(200, '<html>ErrCode = "0x1"</html>');
      if (state.failAddcfg) return send(200, '<html>ErrCode = "0x5"</html>');
      const params = Object.fromEntries(form.entries());
      state.addCalls.push({ params, query: url.search });
      const fiveG = String(params['y.LowerLayers'] ?? '').endsWith('.2');
      const radio = addRadio({
        instance: fiveG ? 6 : 2,
        band: fiveG ? '5G' : '2.4G',
        ifName: fiveG ? 'ath5' : 'ath1',
        ssid: params['y.SSID'] ?? '',
        password: '',
        lowerLayers: params['y.LowerLayers'] ?? '',
      });
      radio.guest = true;
      return send(200, '<html><script>ErrCode = "0x0"</script></html>');
    }

    if (path === '/logout.cgi') {
      if (hasSession(req)) {
        const sid = /sid=([^;]+)/.exec(req.headers.cookie ?? '')[1];
        state.sessions.delete(sid);
      }
      return send(200, '<html>ok</html>', { 'Set-Cookie': 'Cookie=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/' });
    }

    return send(404, 'not found');
  }

  const server = http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(String(error?.stack ?? error));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    state,
    expireSessions() {
      state.sessions.clear();
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
