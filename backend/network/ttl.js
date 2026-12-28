import { LocalRunner } from './system.js';

const NORMAL_TTLS = new Set([64, 128]);
const SUSPICIOUS_TTLS = new Set([63, 127]);

/**
 * A packet that left a device with a normal TTL (64 on Android/Linux/iOS, 128 on
 * Windows) and arrives one hop lower has passed through another NAT/forwarding
 * device — the signature of tethering or hotspot sharing.
 */
export function isSuspiciousTtl(ttl) {
  if (!Number.isInteger(ttl)) return false;
  if (SUSPICIOUS_TTLS.has(ttl)) return true;
  return ttl > 0 && ttl < 64; // 63 or lower is always one hop below a 64 baseline
}

function cleanList(values) {
  return [...new Set((values ?? []).map((v) => String(v ?? '').trim()).filter(Boolean))];
}

/**
 * Combine TTL evidence and device fingerprints.
 * Either a suspicious TTL or two distinct fingerprints/user agents flags sharing.
 * This is a heuristic: some apps use unusual UAs, so the UI lets the owner override.
 */
export function detectHotspot({ ttls = [], userAgents = [], fingerprints = [] } = {}) {
  const cleanTtls = [...new Set(ttls.filter((v) => Number.isInteger(v)))];
  const devices = cleanList(fingerprints);
  const agents = cleanList(userAgents);
  const reasons = [];
  let badTtl = null;

  for (const ttl of cleanTtls) {
    if (isSuspiciousTtl(ttl)) {
      badTtl = badTtl === null ? ttl : Math.min(badTtl, ttl);
      const baseline = ttl >= 100 ? 128 : 64;
      reasons.push(`TTL=${ttl} (one hop below the normal ${baseline})`);
    }
  }

  if (devices.length >= 2) {
    reasons.push(`${devices.length} distinct device fingerprints seen behind one MAC`);
  }
  if (devices.length < 2 && agents.length >= 2) {
    reasons.push(`${agents.length} distinct user agents seen behind one MAC`);
  }

  return { detected: reasons.length > 0, reasons, ttl: badTtl };
}

export function parsePingTtl(output) {
  const match = /ttl[= ](\d{1,3})/i.exec(output ?? '');
  if (!match) return null;
  const ttl = Number(match[1]);
  return Number.isInteger(ttl) && ttl > 0 && ttl <= 255 ? ttl : null;
}

/**
 * Sample device TTLs by asking each LAN address for one ICMP echo.
 * This is a best-effort signal: it sees the TTL of the device's own replies
 * (which can reveal a device that is itself behind another NAT) and is most
 * useful together with `/telemetry` observations. Many phones block ICMP.
 */
export class PingTtlSampler {
  constructor({ runner = new LocalRunner(), timeoutMs = 1600, concurrency = 6 } = {}) {
    this.runner = runner;
    this.timeoutMs = timeoutMs;
    this.concurrency = concurrency;
  }

  async sample(devices = []) {
    const targets = devices.filter((d) => d.online !== false && d.ip && /^[0-9a-fA-F:.]+$/.test(d.ip));
    const results = new Map();
    let cursor = 0;
    const worker = async () => {
      while (cursor < targets.length) {
        const device = targets[cursor++];
        const result = await this.runner.run(
          'ping',
          ['-c', '1', '-W', String(Math.max(1, Math.ceil(this.timeoutMs / 1000))), device.ip],
          { timeoutMs: this.timeoutMs + 1000 },
        );
        const ttl = result.code === 0 ? parsePingTtl(result.stdout) : null;
        if (ttl !== null) results.set(device.mac.toLowerCase(), { ttl, source: 'ping' });
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, Math.max(1, targets.length)) }, worker));
    return results;
  }
}

export { NORMAL_TTLS };
