import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cloudflareSpeedTest,
  runSpeedTest,
  SPEEDTEST_ENDPOINTS,
  OFFLINE_ESTIMATE,
} from '../frontend/js/speedtest.js';

function responseWithBytes(bytes = 0) {
  const buffer = new ArrayBuffer(bytes);
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => buffer,
    text: async () => 'ok',
  };
}

test('cloudflareSpeedTest calls the documented endpoints and computes Mbps from measured elapsed time', async () => {
  let clock = 0;
  const calls = [];
  const onProgress = [];
  let pingIndex = 0;
  const pingDurations = [10, 14, 12]; // median = 12 ms

  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    if (url === SPEEDTEST_ENDPOINTS.ping) {
      clock += pingDurations[pingIndex++];
      return responseWithBytes(1000);
    }
    if (url === SPEEDTEST_ENDPOINTS.download) {
      clock += 1000; // 5 MB in 1 s = 40 Mbps
      return responseWithBytes(5_000_000);
    }
    if (url === SPEEDTEST_ENDPOINTS.upload) {
      clock += 500; // 2 MB in 0.5 s = 32 Mbps
      return responseWithBytes(0);
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  const result = await cloudflareSpeedTest({
    fetchImpl,
    now: () => clock,
    onProgress: (update) => onProgress.push(update),
  });

  assert.equal(result.ping_ms, 12);
  assert.equal(result.download_mbps, 40);
  assert.equal(result.upload_mbps, 32);
  assert.equal(result.fallback, false);
  assert.ok(!Number.isNaN(Date.parse(result.tested_at)));

  assert.deepEqual(
    calls.map((call) => call.url),
    [
      SPEEDTEST_ENDPOINTS.ping,
      SPEEDTEST_ENDPOINTS.ping,
      SPEEDTEST_ENDPOINTS.ping,
      SPEEDTEST_ENDPOINTS.download,
      SPEEDTEST_ENDPOINTS.upload,
    ],
  );
  assert.equal(calls[3].method, 'GET');
  assert.equal(calls[4].method, 'POST');
  assert.ok(calls[4].body instanceof Blob, 'upload uses a binary Blob body');
  assert.equal(calls[4].body.size, SPEEDTEST_ENDPOINTS.uploadBytes);
  assert.equal(SPEEDTEST_ENDPOINTS.download, 'https://speed.cloudflare.com/__down?bytes=5000000');
  assert.equal(SPEEDTEST_ENDPOINTS.upload, 'https://speed.cloudflare.com/__up');

  assert.deepEqual(
    onProgress.map((update) => update.phase),
    ['ping', 'download', 'upload', 'done'],
  );
  assert.equal(onProgress.at(-1).download_mbps, 40);
  assert.equal(onProgress.at(-1).fallback, false);
});

test('cloudflareSpeedTest rejects an empty download body', async () => {
  let clock = 0;
  const fetchImpl = async (url) => {
    clock += 5;
    if (url === SPEEDTEST_ENDPOINTS.download) return responseWithBytes(0);
    return responseWithBytes(url === SPEEDTEST_ENDPOINTS.ping ? 1000 : 0);
  };

  await assert.rejects(
    () => cloudflareSpeedTest({ fetchImpl, now: () => clock }),
    /empty body/i,
  );
});

test('runSpeedTest returns the labelled offline estimate when Cloudflare is unreachable', async () => {
  const updates = [];
  const result = await runSpeedTest({
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
    onProgress: (update) => updates.push(update),
  });

  assert.equal(result.fallback, true);
  assert.equal(result.download_mbps, OFFLINE_ESTIMATE.download_mbps);
  assert.equal(result.upload_mbps, OFFLINE_ESTIMATE.upload_mbps);
  assert.equal(result.ping_ms, OFFLINE_ESTIMATE.ping_ms);
  assert.match(result.reason, /could not be reached/i);
  assert.ok(!Number.isNaN(Date.parse(result.tested_at)));
  assert.equal(updates.at(-1).phase, 'done');
  assert.equal(updates.at(-1).fallback, true);
});

test('runSpeedTest treats an aborted request as a timeout and never throws', async () => {
  const abort = new Error('aborted');
  abort.name = 'AbortError';
  const result = await runSpeedTest({
    fetchImpl: async () => {
      throw abort;
    },
  });

  assert.equal(result.fallback, true);
  assert.match(result.reason, /too long/i);
});

test('runSpeedTest falls back when a speed test endpoint answers with an HTTP error', async () => {
  const result = await runSpeedTest({
    fetchImpl: async () => ({ ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) }),
  });

  assert.equal(result.fallback, true);
  assert.match(result.reason, /could not be reached/i);
});
