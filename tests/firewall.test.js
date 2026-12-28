import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NftablesFirewallDriver,
  SimulatedFirewallDriver,
  IptablesFirewallDriver,
  createFirewall,
  detectFirewallMode,
} from '../backend/network/firewall.js';
import { normalizeMac } from '../backend/validate.js';

function fakeRunner(handler) {
  const calls = [];
  return {
    calls,
    async run(cmd, args = [], opts = {}) {
      calls.push({ cmd, args, opts });
      return handler(cmd, args, calls.length) ?? { code: 0, stdout: '', stderr: '' };
    },
  };
}

test('normalizeMac canonicalises and validates MAC addresses', () => {
  assert.equal(normalizeMac('AA-BB-CC-DD-EE-FF'), 'aa:bb:cc:dd:ee:ff');
  assert.equal(normalizeMac('aa:bb:cc:dd:ee:01'), 'aa:bb:cc:dd:ee:01');
  assert.throws(() => normalizeMac('not-a-mac'), /Invalid MAC/);
  assert.throws(() => normalizeMac('aa:bb:cc'), /Invalid MAC/);
});

test('SimulatedFirewallDriver records the enforced block list', async () => {
  const fw = new SimulatedFirewallDriver();
  assert.equal(fw.live, false);
  assert.equal(fw.name, 'simulated');
  const result = await fw.apply(['AA:BB:CC:DD:EE:02', 'aa:bb:cc:dd:ee:01', 'aa:bb:cc:dd:ee:02']);
  assert.equal(result.ok, true);
  assert.deepEqual(result.blocked_macs, ['aa:bb:cc:dd:ee:01', 'aa:bb:cc:dd:ee:02']);
  assert.deepEqual([...fw.blocked].sort(), result.blocked_macs);
  await fw.apply([]);
  assert.equal(fw.blocked.size, 0);
});

test('IptablesFirewallDriver installs one jump and DROP rules for each MAC', async () => {
  let created = false;
  const runner = fakeRunner((cmd, args) => {
    if (cmd === 'ip6tables') return { code: 127, stdout: '', stderr: 'ip6tables: not found' };
    if (args.includes('-N') && !created) {
      created = true;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args.includes('-N')) return { code: 1, stdout: '', stderr: 'iptables: Chain already exists.' };
    if (args.includes('-C')) return { code: 1, stdout: '', stderr: 'No chain/target/match by that name.' };
    return { code: 0, stdout: '', stderr: '' };
  });
  const fw = new IptablesFirewallDriver({ runner });
  const result = await fw.apply(['AA-BB-CC-DD-EE-02', 'AA:BB:CC:DD:EE:01']);

  assert.equal(result.ok, true);
  assert.equal(result.live, true);
  assert.equal(result.ipv6, false);
  assert.deepEqual(result.blocked_macs, ['aa:bb:cc:dd:ee:01', 'aa:bb:cc:dd:ee:02']);

  const iptablesCalls = runner.calls.filter((c) => c.cmd === 'iptables');
  const flat = iptablesCalls.map((c) => c.args.join(' '));
  assert.ok(flat.some((line) => line.includes('-N WIFIGUARD')));
  assert.ok(flat.some((line) => line.includes('-I FORWARD 1 -j WIFIGUARD')));
  assert.ok(flat.some((line) => line.includes('-F WIFIGUARD')));
  const dropRules = flat.filter((line) => line.includes('-A WIFIGUARD'));
  assert.equal(dropRules.length, 2);
  assert.ok(dropRules[0].includes('-m mac --mac-source aa:bb:cc:dd:ee:01'));
  assert.ok(dropRules[0].includes('-j DROP'));
  assert.ok(dropRules[1].includes('aa:bb:cc:dd:ee:02'));
  // An existing jump must not be duplicated.
  assert.equal(flat.filter((line) => line.includes('-I FORWARD')).length, 1);
});

test('IptablesFirewallDriver is idempotent across repeated apply calls', async () => {
  let chainExists = false;
  let jumpExists = false;
  const runner = fakeRunner((cmd, args) => {
    if (cmd === 'ip6tables') return { code: 127, error: 'ENOENT', stdout: '', stderr: 'not found' };
    if (args.includes('-N')) {
      if (chainExists) return { code: 1, stdout: '', stderr: 'Chain already exists' };
      chainExists = true;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args.includes('-C')) {
      return jumpExists ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'No chain' };
    }
    if (args.includes('-I')) {
      jumpExists = true;
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  });
  const fw = new IptablesFirewallDriver({ runner });
  await fw.apply(['aa:bb:cc:dd:ee:01']);
  await fw.apply(['aa:bb:cc:dd:ee:01']);
  const flat = runner.calls.filter((c) => c.cmd === 'iptables').map((c) => c.args.join(' '));
  assert.equal(flat.filter((line) => line.includes('-I FORWARD')).length, 1);
  assert.equal(flat.filter((line) => line.includes('-F WIFIGUARD')).length, 2);
  assert.equal(flat.filter((line) => line.includes('-A WIFIGUARD')).length, 2);
});

test('IptablesFirewallDriver reports an error when a rule cannot be installed', async () => {
  const runner = fakeRunner((cmd, args) => {
    if (cmd === 'ip6tables') return { code: 127, stdout: '', stderr: 'not found' };
    if (args.includes('-A')) return { code: 2, stdout: '', stderr: 'Permission denied' };
    if (args.includes('-N')) return { code: 1, stdout: '', stderr: 'Chain already exists' };
    if (args.includes('-C')) return { code: 0, stdout: '', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  });
  const fw = new IptablesFirewallDriver({ runner });
  await assert.rejects(() => fw.apply(['aa:bb:cc:dd:ee:01']), /Permission denied/);
});

test('IptablesFirewallDriver enforces IPv6 too when ip6tables is available', async () => {
  const runner = fakeRunner((cmd, args) => {
    if (args.includes('-C')) return { code: 0, stdout: '', stderr: '' };
    if (args.includes('-N')) return { code: 1, stdout: '', stderr: 'Chain already exists' };
    return { code: 0, stdout: '', stderr: '' };
  });
  const fw = new IptablesFirewallDriver({ runner });
  const result = await fw.apply(['aa:bb:cc:dd:ee:01']);
  assert.equal(result.ipv6, true);
  const v6 = runner.calls.filter((c) => c.cmd === 'ip6tables');
  assert.ok(v6.length >= 4);
  assert.ok(v6.some((c) => c.args.join(' ').includes('--mac-source aa:bb:cc:dd:ee:01')));
});

test('NftablesFirewallDriver manages a dedicated inet table and drops by ether saddr', async () => {
  let table = false;
  let chain = false;
  const runner = fakeRunner((cmd, args) => {
    const line = args.join(' ');
    if (line.startsWith('list table')) return table ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'No such file' };
    if (line.startsWith('add table')) { table = true; return { code: 0, stdout: '', stderr: '' }; }
    if (line.startsWith('list chain')) return chain ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'No such file' };
    if (line.startsWith('add chain')) { chain = true; return { code: 0, stdout: '', stderr: '' }; }
    return { code: 0, stdout: '', stderr: '' };
  });
  const fw = new NftablesFirewallDriver({ runner });
  const result = await fw.apply(['AA:BB:CC:DD:EE:01']);
  assert.equal(result.ok, true);
  assert.equal(result.live, true);
  assert.deepEqual(result.blocked_macs, ['aa:bb:cc:dd:ee:01']);
  const lines = runner.calls.map((c) => `${c.cmd} ${c.args.join(' ')}`);
  assert.ok(lines.includes('nft add table inet wifiguard'));
  assert.ok(lines.some((l) => l.includes('add chain inet wifiguard forward') && l.includes('hook forward')));
  assert.ok(lines.includes('nft flush chain inet wifiguard forward'));
  assert.ok(lines.includes('nft add rule inet wifiguard forward ether saddr aa:bb:cc:dd:ee:01 drop'));
});

test('detectFirewallMode and createFirewall choose a driver based on availability', async () => {
  const noTools = fakeRunner(() => ({ code: 1, stdout: '', stderr: 'not found' }));
  assert.equal(await detectFirewallMode(noTools), 'simulated');
  const ipt = fakeRunner((cmd) => ({ code: cmd === 'which' ? 0 : 1, stdout: '/usr/sbin/iptables', stderr: '' }));
  assert.equal(await detectFirewallMode(ipt), 'iptables');

  assert.equal((await createFirewall({ mode: 'auto', adapterKind: 'mock', runner: ipt })).name, 'simulated');
  assert.equal((await createFirewall({ mode: 'auto', adapterKind: 'openwrt', runner: ipt })).name, 'iptables');
  assert.equal((await createFirewall({ mode: 'auto', adapterKind: 'openwrt', runner: noTools })).name, 'simulated');
  assert.equal((await createFirewall({ mode: 'nftables', runner: noTools })).name, 'nftables');
  await assert.rejects(() => createFirewall({ mode: 'bogus', runner: noTools }), /Unknown firewall mode/);
});
