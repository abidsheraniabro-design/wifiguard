/**
 * Cloudflare speed test with honest offline fallback.
 * Endpoints:
 *   https://speed.cloudflare.com/__down?bytes=1000      (ping samples)
 *   https://speed.cloudflare.com/__down?bytes=5000000   (download)
 *   https://speed.cloudflare.com/__up                   (upload, 2 MB)
 * If Cloudflare cannot be reached (offline, captive portal, blocked CORS), the
 * result is flagged `fallback: true` so the UI can label it as an estimate.
 */
export const SPEEDTEST_ENDPOINTS = Object.freeze({
  ping: 'https://speed.cloudflare.com/__down?bytes=1000',
  download: 'https://speed.cloudflare.com/__down?bytes=5000000',
  upload: 'https://speed.cloudflare.com/__up',
  uploadBytes: 2_000_000,
});

export const OFFLINE_ESTIMATE = Object.freeze({
  ping_ms: 24,
  download_mbps: 94.2,
  upload_mbps: 23.8,
  fallback: true,
});

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

async function timedFetch(fetchImpl, url, init, timeoutMs, now, consume = (response) => response.arrayBuffer()) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = now();
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal, cache: 'no-store', mode: 'cors' });
    if (!response || !response.ok) {
      throw new Error(`Speed test endpoint responded with HTTP ${response?.status ?? 'error'}.`);
    }
    const data = await consume(response);
    return { data, elapsedMs: Math.max(0.01, now() - started) };
  } finally {
    clearTimeout(timer);
  }
}

export async function cloudflareSpeedTest({
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => globalThis.performance.now(),
  onProgress = () => {},
  timeouts = { ping: 6000, download: 25000, upload: 30000 },
  pingSamples = 3,
} = {}) {
  const progress = (update) => {
    try {
      onProgress(update);
    } catch {
      /* UI callbacks must never break the measurement */
    }
  };

  // 1) Ping: three tiny downloads, median round-trip time.
  progress({ phase: 'ping', ping_ms: null, download_mbps: null, upload_mbps: null });
  const pings = [];
  for (let i = 0; i < pingSamples; i += 1) {
    const { elapsedMs } = await timedFetch(fetchImpl, SPEEDTEST_ENDPOINTS.ping, { method: 'GET' }, timeouts.ping, now);
    pings.push(elapsedMs);
  }
  const pingMs = Math.max(1, Math.round(median(pings)));
  progress({ phase: 'download', ping_ms: pingMs, download_mbps: null, upload_mbps: null });

  // 2) Download: 5 MB payload; timing includes reading the whole body.
  const down = await timedFetch(fetchImpl, SPEEDTEST_ENDPOINTS.download, { method: 'GET' }, timeouts.download, now);
  const receivedBytes = down.data?.byteLength ?? 0;
  if (receivedBytes <= 0) throw new Error('Download endpoint returned an empty body.');
  const downloadMbps = round1((receivedBytes * 8) / (down.elapsedMs / 1000) / 1_000_000);
  progress({ phase: 'upload', ping_ms: pingMs, download_mbps: downloadMbps, upload_mbps: null });

  // 3) Upload: 2 MB of zero bytes; timing includes the response.
  const payload = new Blob([new Uint8Array(SPEEDTEST_ENDPOINTS.uploadBytes)]);
  const up = await timedFetch(
    fetchImpl,
    SPEEDTEST_ENDPOINTS.upload,
    { method: 'POST', body: payload },
    timeouts.upload,
    now,
    (response) => response.text(),
  );
  const uploadMbps = round1((SPEEDTEST_ENDPOINTS.uploadBytes * 8) / (up.elapsedMs / 1000) / 1_000_000);

  const result = {
    ping_ms: pingMs,
    download_mbps: downloadMbps,
    upload_mbps: uploadMbps,
    fallback: false,
    tested_at: new Date().toISOString(),
  };
  progress({ phase: 'done', ...result });
  return result;
}

/**
 * Run a speed test; never throws for network problems. Instead returns sample
 * values flagged as an offline estimate so the card is still useful in demos.
 */
export async function runSpeedTest(options = {}) {
  const { onProgress = () => {} } = options;
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new Error('Browser reports no network connection.');
    }
    const result = await cloudflareSpeedTest(options);
    return { ...result, reason: null };
  } catch (error) {
    const isAbort = error?.name === 'AbortError';
    const reason = isAbort
      ? 'Cloudflare took too long to answer.'
      : 'Cloudflare could not be reached from this network.';
    const fallback = { ...OFFLINE_ESTIMATE, tested_at: new Date().toISOString(), reason };
    try {
      onProgress({ phase: 'done', ...fallback });
    } catch {
      /* ignore */
    }
    return fallback;
  }
}
