import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  dayKey,
  formatUptime,
  formatUsageBytes,
  monthKey,
  parseProcNetDev,
  UsageTracker,
} from '../backend/usage.js';

test('usage formatting: MB/GB labels and uptime', () => {
  assert.equal(formatUsageBytes(0), '0 MB');
  assert.equal(formatUsageBytes(512 * 1024), '512 KB');
  assert.equal(formatUsageBytes(5 * 1024 * 1024), '5 MB');
  assert.equal(formatUsageBytes(1.25 * 1024 * 1024 * 1024), '1.3 GB');
  assert.equal(formatUsageBytes(245.4 * 1024 * 1024), '245.4 MB');
  assert.equal(formatUsageBytes(Number.NaN), '0 MB');
  assert.equal(formatUptime(45), '45s');
  assert.equal(formatUptime(3 * 3600 + 12 * 60), '3h 12m');
  assert.equal(formatUptime(2 * 86400 + 5 * 3600), '2d 5h');
  assert.equal(formatUptime(null), 'Unknown');
  assert.equal(dayKey(new Date(2026, 0, 5)), '2026-01-05');
  assert.equal(monthKey(new Date(2026, 10, 5)), '2026-11');
});

test('parseProcNetDev sums non-loopback interfaces and ignores malformed lines', () => {
  const raw = [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    '    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0',
    '  wlan0: 5000 5 0 0 0 0 0 0 2000 4 0 0 0 0 0 0',
    '  eth0: 7000 7 0 0 0 0 0 0 3000 3 0 0 0 0 0 0',
    'broken line without colon',
  ].join('\n');
  const parsed = parseProcNetDev(raw);
  assert.equal(parsed.interfaces.get('wlan0').rx_bytes, 5000);
  assert.equal(parsed.interfaces.get('wlan0').tx_bytes, 2000);
  assert.deepEqual(parsed.total, { rx_bytes: 12000, tx_bytes: 5000 });
  assert.equal(parseProcNetDev('').total, null);
});

test('UsageTracker baselines on first sample, accumulates deltas, rolls over days and handles counter resets', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wg-usage-'));
  const filePath = path.join(dir, 'usage.json');
  let now = new Date(2026, 11, 28, 10, 0, 0);
  const tracker = new UsageTracker({ filePath, now: () => now });

  const first = await tracker.record('mock:1', { traffic: { rx_bytes: 1_000_000, tx_bytes: 100_000, source: 'router' } });
  assert.equal(first.day_bytes, 0, 'first reading is only a baseline');
  assert.equal(first.session_bytes, 0);
  assert.equal(first.available, true);
  assert.equal(first.estimated, false);
  assert.equal(first.source, 'router');

  const second = await tracker.record('mock:1', { traffic: { rx_bytes: 1_001_000, tx_bytes: 100_500, source: 'router' } });
  assert.equal(second.day_bytes, 1500);
  assert.equal(second.month_bytes, 1500);
  assert.equal(second.session_bytes, 1500);
  assert.equal(second.formatted.today, '1 KB');
  assert.equal(second.formatted.session, '1 KB');

  // Next calendar day: counters keep growing, daily total resets, monthly/session keep going.
  now = new Date(2026, 11, 29, 9, 0, 0);
  const nextDay = await tracker.record('mock:1', { traffic: { rx_bytes: 1_003_000, tx_bytes: 101_000, source: 'router' } });
  assert.equal(nextDay.day, '2026-12-29');
  assert.equal(nextDay.day_bytes, 2500);
  assert.equal(nextDay.month_bytes, 4000);
  assert.equal(nextDay.session_bytes, 4000);

  // Router reboot: counters reset lower; the new reading becomes the baseline instead of negative usage.
  const reset = await tracker.record('mock:1', { traffic: { rx_bytes: 500, tx_bytes: 100, source: 'router' } });
  assert.equal(reset.counter_reset, true);
  assert.equal(reset.day_bytes, 2500);
  assert.equal(reset.month_bytes, 4000);

  // New month resets monthly total.
  now = new Date(2027, 0, 1, 0, 5, 0);
  const newMonth = await tracker.record('mock:1', { traffic: { rx_bytes: 700, tx_bytes: 100, source: 'router' } });
  assert.equal(newMonth.month, '2027-01');
  assert.equal(newMonth.month_bytes, 200);
  assert.equal(newMonth.day_bytes, 200);
  assert.equal(newMonth.session_bytes, 4200);

  // Session reset on a new sign-in keeps daily/monthly totals.
  await tracker.startSession('mock:1');
  const snap = await tracker.getSnapshot('mock:1');
  assert.equal(snap.session_bytes, 0);
  assert.equal(snap.month_bytes, 200);
  assert.ok(snap.last_sample_at);

  // Persisted to disk and reloadable.
  const reloaded = new UsageTracker({ filePath });
  await reloaded.load();
  const persisted = await reloaded.getSnapshot('mock:1');
  assert.equal(persisted.month_bytes, 200);
  assert.equal(persisted.day_bytes, 200);
  await fs.rm(dir, { recursive: true, force: true });
});

test('UsageTracker marks agent counters as estimated and unavailable when no counters exist', async () => {
  const tracker = new UsageTracker({ filePath: null });
  const est = await tracker.record('mock:2', {
    traffic: { rx_bytes: 500, tx_bytes: 500, source: 'agent', estimated: true },
  });
  assert.equal(est.estimated, true);
  assert.equal(est.source, 'agent');
  assert.equal(est.available, true);

  const empty = await tracker.record('mock:3', { traffic: null });
  assert.equal(empty.available, false);
  assert.equal(empty.source, 'unavailable');
  assert.equal(empty.estimated, false);
  assert.equal(empty.formatted.today, '0 MB');
});

test('UsageTracker applies a one-time seed from router statistics', async () => {
  const tracker = new UsageTracker({ filePath: null });
  const seeded = await tracker.record('mock:4', {
    traffic: { rx_bytes: 1000, tx_bytes: 1000 },
    seed: { day_bytes: 4096, month_bytes: 8192 },
  });
  assert.equal(seeded.day_bytes, 4096);
  assert.equal(seeded.month_bytes, 8192);
  assert.equal(seeded.available, true);
  const second = await tracker.record('mock:4', {
    traffic: { rx_bytes: 1100, tx_bytes: 1000 },
    seed: { day_bytes: 4096, month_bytes: 8192 },
  });
  assert.equal(second.month_bytes, 8292, 'seed must only apply once');
});

test('UsageTracker isolates routers and recovers from corrupt files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wg-usage-corrupt-'));
  const filePath = path.join(dir, 'usage.json');
  await fs.writeFile(filePath, '{not json');
  const tracker = new UsageTracker({ filePath });
  await tracker.load();
  const entries = await fs.readdir(dir);
  assert.ok(entries.some((name) => name.includes('usage.json.corrupt-')));
  await tracker.record('a:1', { traffic: { rx_bytes: 10, tx_bytes: 10 } });
  await tracker.record('b:1', { traffic: { rx_bytes: 20, tx_bytes: 20 } });
  await tracker.record('a:1', { traffic: { rx_bytes: 110, tx_bytes: 10 } });
  const snapA = await tracker.getSnapshot('a:1');
  const snapB = await tracker.getSnapshot('b:1');
  assert.equal(snapA.session_bytes, 100);
  assert.equal(snapB.session_bytes, 0);
  await fs.rm(dir, { recursive: true, force: true });
});
