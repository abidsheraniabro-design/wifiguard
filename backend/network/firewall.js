import { FirewallError, ValidationError } from '../errors.js';
import { normalizeMac } from '../validate.js';
import { LocalRunner, commandMissing } from './system.js';

const CHAIN = 'WIFIGUARD';
const WAIT = ['-w', '5'];
export const FIREWALL_MODES = ['auto', 'iptables', 'nftables', 'simulated'];

function canonicalList(macs) {
  return [...new Set((macs ?? []).map((mac) => normalizeMac(mac)))].sort();
}

function describe(result) {
  return (result?.stderr || result?.stdout || result?.error || `exit ${result?.code}`).trim().slice(0, 300);
}

function chainExists(result) {
  return /already exists|exists/i.test(`${result?.stderr ?? ''} ${result?.stdout ?? ''}`);
}

/**
 * Dry-run driver used for the demo adapter and for explicit simulated mode.
 * It remembers which MACs *would* be blocked and never touches the host.
 */
export class SimulatedFirewallDriver {
  constructor() {
    this.name = 'simulated';
    this.live = false;
    this.blocked = new Set();
    this.applyCount = 0;
  }

  async apply(macs) {
    this.blocked = new Set(canonicalList(macs));
    this.applyCount += 1;
    return {
      ok: true,
      driver: this.name,
      live: false,
      blocked_macs: [...this.blocked],
      ipv6: false,
    };
  }
}

/**
 * Enforce MAC blocks in a dedicated iptables chain jumped to from FORWARD.
 * The chain only drops forwarded traffic, so DHCP/DNS still work while a device
 * is quarantined and the owner can see it and approve it.
 */
export class IptablesFirewallDriver {
  constructor({ runner = new LocalRunner(), waitSeconds = 5 } = {}) {
    this.name = 'iptables';
    this.live = true;
    this.runner = runner;
    this.wait = waitSeconds ? ['-w', String(waitSeconds)] : [];
  }

  async #must(cmd, args, action) {
    const result = await this.runner.run(cmd, args);
    if (result.code !== 0) {
      throw new FirewallError(`Firewall ${action} failed (${cmd} ${args.join(' ')}): ${describe(result)}`);
    }
    return result;
  }

  async #applyFamily(cmd, macs, { optional = false } = {}) {
    const create = await this.runner.run(cmd, [...this.wait, '-N', CHAIN]);
    if (create.code !== 0 && !chainExists(create)) {
      if (optional && commandMissing(create)) return false;
      throw new FirewallError(`Firewall could not create the ${CHAIN} chain (${cmd}): ${describe(create)}`);
    }
    const checkJump = await this.runner.run(cmd, [...this.wait, '-C', 'FORWARD', '-j', CHAIN]);
    if (checkJump.code !== 0) {
      await this.#must(cmd, [...this.wait, '-I', 'FORWARD', '1', '-j', CHAIN], 'jump installation');
    }
    await this.#must(cmd, [...this.wait, '-F', CHAIN], `chain flush (${cmd})`);
    for (const mac of macs) {
      await this.#must(
        cmd,
        [
          ...this.wait, '-A', CHAIN,
          '-m', 'mac', '--mac-source', mac,
          '-m', 'comment', '--comment', 'WiFiGuard:blocked',
          '-j', 'DROP',
        ],
        `rule installation (${cmd})`,
      );
    }
    return true;
  }

  async apply(macs) {
    const list = canonicalList(macs);
    await this.#applyFamily('iptables', list);
    const ipv6 = await this.#applyFamily('ip6tables', list, { optional: true });
    return { ok: true, driver: this.name, live: true, blocked_macs: list, ipv6 };
  }
}

/**
 * nftables driver for OpenWrt 22.03+ (fw4) or any host without iptables.
 * A dedicated `inet wifiguard` table means we never edit the distro's ruleset;
 * matching `ether saddr` covers IPv4 and IPv6 in one rule per MAC.
 */
export class NftablesFirewallDriver {
  constructor({ runner = new LocalRunner() } = {}) {
    this.name = 'nftables';
    this.live = true;
    this.runner = runner;
  }

  async #must(args, action) {
    const result = await this.runner.run('nft', args);
    if (result.code !== 0) {
      throw new FirewallError(`nftables ${action} failed: ${describe(result)}`);
    }
    return result;
  }

  async apply(macs) {
    const list = canonicalList(macs);
    const table = await this.runner.run('nft', ['list', 'table', 'inet', 'wifiguard']);
    if (table.code !== 0) await this.#must(['add', 'table', 'inet', 'wifiguard'], 'table creation');

    const chain = await this.runner.run('nft', ['list', 'chain', 'inet', 'wifiguard', 'forward']);
    if (chain.code !== 0) {
      await this.#must(
        ['add', 'chain', 'inet', 'wifiguard', 'forward', '{ type filter hook forward priority -5; policy accept; }'],
        'chain creation',
      );
    }
    await this.#must(['flush', 'chain', 'inet', 'wifiguard', 'forward'], 'chain flush');
    for (const mac of list) {
      await this.#must(['add', 'rule', 'inet', 'wifiguard', 'forward', 'ether', 'saddr', mac, 'drop'], 'rule installation');
    }
    return { ok: true, driver: this.name, live: true, blocked_macs: list, ipv6: true };
  }
}

export async function detectFirewallMode(runner = new LocalRunner()) {
  const ipt = await runner.run('which', ['iptables']);
  if (ipt.code === 0) return 'iptables';
  const nft = await runner.run('which', ['nft']);
  if (nft.code === 0) return 'nftables';
  return 'simulated';
}

/**
 * Build the firewall driver for a session.
 * Auto mode never tries to run iptables in demo mode, and degrades to a clearly
 * labelled simulated driver when the host lacks the tools.
 */
export async function createFirewall({ mode = 'auto', runner = new LocalRunner(), adapterKind = 'huawei' } = {}) {
  if (!FIREWALL_MODES.includes(mode)) {
    throw new ValidationError(`Unknown firewall mode "${mode}". Use one of: ${FIREWALL_MODES.join(', ')}.`);
  }
  if (mode === 'simulated' || (mode === 'auto' && adapterKind === 'mock')) {
    return new SimulatedFirewallDriver();
  }
  if (mode === 'iptables') return new IptablesFirewallDriver({ runner });
  if (mode === 'nftables') return new NftablesFirewallDriver({ runner });

  const detected = await detectFirewallMode(runner);
  if (detected === 'iptables') return new IptablesFirewallDriver({ runner });
  if (detected === 'nftables') return new NftablesFirewallDriver({ runner });
  return new SimulatedFirewallDriver();
}
