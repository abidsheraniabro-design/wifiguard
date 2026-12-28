import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectHotspot,
  isSuspiciousTtl,
  parsePingTtl,
  PingTtlSampler,
} from '../backend/network/ttl.js';

test('normal single-hop TTLs are not suspicious', () => {
  assert.equal(isSuspiciousTtl(64), false);
  assert.equal(isSuspiciousTtl(128), false);
  assert.equal(isSuspiciousTtl(null), false);
  assert.equal(isSuspiciousTtl(undefined), false);
  assert.equal(isSuspiciousTtl('63'), false, 'non-numeric values are ignored');
});

test('TTL 63 or lower and the Windows tether signature 127 are suspicious', () => {
  assert.equal(isSuspiciousTtl(63), true);
  assert.equal(isSuspiciousTtl(62), true);
  assert.equal(isSuspiciousTtl(1), true);
  assert.equal(isSuspiciousTtl(127), true);
  assert.equal(isSuspiciousTtl(65), false);
});

test('detectHotspot flags a TTL that has crossed one extra hop', () => {
  const result = detectHotspot({ ttls: [64, 63] });
  assert.equal(result.detected, true);
  assert.match(result.reasons.join(' '), /TTL=63/);
  assert.equal(result.ttl, 63);
});

test('detectHotspot does not flag a normal device', () => {
  const result = detectHotspot({ ttls: [64], userAgents: ['Mozilla/5.0 Android'], fingerprints: ['android-phone'] });
  assert.equal(result.detected, false);
  assert.deepEqual(result.reasons, []);
});

test('multiple device fingerprints flag sharing even with a normal TTL', () => {
  const result = detectHotspot({
    ttls: [64],
    userAgents: ['Mozilla/5.0 (Linux; Android 14)', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'],
  });
  assert.equal(result.detected, true);
  assert.match(result.reasons.join(' '), /2 distinct user agents/);
});

test('two distinct fingerprints are enough; duplicates are not', () => {
  const single = detectHotspot({ fingerprints: ['iphone', 'iphone'] });
  assert.equal(single.detected, false);
  const shared = detectHotspot({ fingerprints: ['iphone', 'windows-laptop'] });
  assert.equal(shared.detected, true);
  assert.match(shared.reasons.join(' '), /2 distinct device fingerprints/);
});

test('parsePingTtl reads Linux, Android and macOS ping output', () => {
  assert.equal(parsePingTtl('64 bytes from 192.168.100.101: icmp_seq=1 ttl=63 time=4.2 ms'), 63);
  assert.equal(parsePingTtl('64 bytes from 192.168.100.101: icmp_seq=1 ttl=64 time=1.1 ms'), 64);
  assert.equal(parsePingTtl('no reply'), null);
});

test('PingTtlSampler samples online devices only and reports TTL with source', async () => {
  const calls = [];
  const runner = {
    async run(cmd, args) {
      calls.push([cmd, ...args]);
      if (args.at(-1) === '192.168.100.50') {
        return { code: 0, stdout: '64 bytes from 192.168.100.50: icmp_seq=1 ttl=63 time=3.0 ms', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unreachable' };
    },
  };
  const sampler = new PingTtlSampler({ runner, timeoutMs: 500 });
  const result = await sampler.sample([
    { mac: 'AA:BB:CC:DD:EE:01', ip: '192.168.100.50', online: true },
    { mac: 'AA:BB:CC:DD:EE:02', ip: '192.168.100.51', online: true },
    { mac: 'AA:BB:CC:DD:EE:03', ip: '192.168.100.52', online: false },
  ]);
  assert.equal(result.get('aa:bb:cc:dd:ee:01').ttl, 63);
  assert.equal(result.get('aa:bb:cc:dd:ee:01').source, 'ping');
  assert.equal(result.has('aa:bb:cc:dd:ee:02'), false);
  assert.equal(result.has('aa:bb:cc:dd:ee:03'), false);
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'ping');
  assert.ok(calls[0].includes('-W'));
});
