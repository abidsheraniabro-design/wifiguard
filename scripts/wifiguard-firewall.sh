#!/bin/sh
# WiFiGuard firewall enforcement helper.
#
# Applies the same MAC-drop rules the Local Agent uses (iptables chain
# WIFIGUARD, or nftables table inet wifiguard) from the command line. Rules only
# drop forwarded traffic, so a blocked device can still reach DHCP/DNS and the
# owner can see it in the app and tap Allow.
#
# Usage:
#   wifiguard-firewall.sh apply  [--backend iptables|nftables] <mac> [<mac> ...]
#   wifiguard-firewall.sh clear  [--backend iptables|nftables]
#   wifiguard-firewall.sh status [--backend iptables|nftables]
#
# `apply` with no MAC addresses flushes the WiFiGuard rules (equivalent to
# unblocking everyone) while leaving the chain in place.
# Must be run as root (sudo) on the router or on the Linux host that forwards
# the WiFi traffic.

set -eu

CHAIN="WIFIGUARD"

usage() {
  cat <<'EOF'
Usage:
  wifiguard-firewall.sh apply  [--backend iptables|nftables] <mac> [<mac> ...]
  wifiguard-firewall.sh clear  [--backend iptables|nftables]
  wifiguard-firewall.sh status [--backend iptables|nftables]

Backend defaults to $WIFIGUARD_FIREWALL_BACKEND or auto-detection
(iptables if installed, otherwise nftables).

Examples:
  sudo ./scripts/wifiguard-firewall.sh apply aa:bb:cc:dd:ee:ff 11-22-33-44-55-66
  sudo ./scripts/wifiguard-firewall.sh clear
  sudo ./scripts/wifiguard-firewall.sh status
EOF
}

die() {
  printf 'wifiguard-firewall: %s\n' "$*" >&2
  exit 1
}

normalize_mac() {
  case "$1" in
    *[!0-9A-Fa-f:-]*) die "invalid MAC address: $1" ;;
  esac
  normalized=$(printf '%s' "$1" | tr 'A-F' 'a-f' | tr '-' ':')
  case "$normalized" in
    [0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]:[0-9a-f][0-9a-f]) ;;
    *) die "invalid MAC address: $1" ;;
  esac
  printf '%s\n' "$normalized"
}

ACTION="${1:-}"
if [ -z "$ACTION" ]; then
  usage >&2
  exit 2
fi
case "$ACTION" in
  -h|--help|help) usage; exit 0 ;;
  apply|clear|status) ;;
  *) printf 'wifiguard-firewall: unknown action "%s"\n' "$ACTION" >&2; usage >&2; exit 2 ;;
esac
shift

BACKEND="${WIFIGUARD_FIREWALL_BACKEND:-auto}"
MACS=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --backend)
      [ "$#" -ge 2 ] || die "--backend needs a value"
      BACKEND="$2"
      shift 2
      ;;
    --backend=*)
      BACKEND="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --*)
      die "unknown option: $1"
      ;;
    *)
      if [ "$ACTION" != "apply" ]; then
        die "unexpected argument: $1"
      fi
      MACS="$MACS $(normalize_mac "$1")"
      shift
      ;;
  esac
done

case "$BACKEND" in
  auto)
    if command -v iptables >/dev/null 2>&1; then
      BACKEND="iptables"
    elif command -v nft >/dev/null 2>&1; then
      BACKEND="nftables"
    else
      die "neither iptables nor nftables is installed; install one or use WIFIGUARD_FIREWALL_MODE=simulated in the Local Agent"
    fi
    ;;
  iptables|nftables) ;;
  *) die "unknown backend: $BACKEND (use auto, iptables or nftables)" ;;
esac

if [ "$(id -u)" -ne 0 ]; then
  die "must run as root (try: sudo $0 $ACTION ...)"
fi

iptables_apply_family() {
  cmd="$1"
  required="$2"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    if [ "$required" = "1" ]; then
      die "$cmd not found"
    fi
    return 0
  fi

  create_out=$("$cmd" -w 5 -N "$CHAIN" 2>&1) || {
    case "$create_out" in
      *exists*|*Exists*) ;;
      *) die "$cmd could not create chain $CHAIN: $create_out" ;;
    esac
  }

  if ! "$cmd" -w 5 -C FORWARD -j "$CHAIN" >/dev/null 2>&1; then
    "$cmd" -w 5 -I FORWARD 1 -j "$CHAIN" || die "$cmd could not install the FORWARD jump"
  fi

  "$cmd" -w 5 -F "$CHAIN" || die "$cmd could not flush chain $CHAIN"
  for mac in $MACS; do
    "$cmd" -w 5 -A "$CHAIN" \
      -m mac --mac-source "$mac" \
      -m comment --comment "WiFiGuard:blocked" \
      -j DROP || die "$cmd could not block $mac"
  done
}

iptables_apply() {
  iptables_apply_family iptables 1
  iptables_apply_family ip6tables 0
}

iptables_clear() {
  for cmd in iptables ip6tables; do
    command -v "$cmd" >/dev/null 2>&1 || continue
    while "$cmd" -w 5 -C FORWARD -j "$CHAIN" >/dev/null 2>&1; do
      "$cmd" -w 5 -D FORWARD -j "$CHAIN" >/dev/null 2>&1 || break
    done
    "$cmd" -w 5 -F "$CHAIN" >/dev/null 2>&1 || true
    "$cmd" -w 5 -X "$CHAIN" >/dev/null 2>&1 || true
  done
}

iptables_status() {
  for cmd in iptables ip6tables; do
    command -v "$cmd" >/dev/null 2>&1 || continue
    if "$cmd" -w 5 -S "$CHAIN" >/dev/null 2>&1; then
      printf '%s rules:\n' "$cmd"
      "$cmd" -w 5 -S "$CHAIN"
      if "$cmd" -w 5 -C FORWARD -j "$CHAIN" >/dev/null 2>&1; then
        printf 'FORWARD jump: present\n'
      else
        printf 'FORWARD jump: missing (rules are not enforced)\n'
      fi
    fi
  done
}

nftables_apply() {
  command -v nft >/dev/null 2>&1 || die "nft not found"
  if ! nft list table inet wifiguard >/dev/null 2>&1; then
    nft add table inet wifiguard || die "nft could not create table inet wifiguard"
  fi
  if ! nft list chain inet wifiguard forward >/dev/null 2>&1; then
    nft 'add chain inet wifiguard forward { type filter hook forward priority -5; policy accept; }' ||
      die "nft could not create chain inet wifiguard forward"
  fi
  nft flush chain inet wifiguard forward || die "nft could not flush chain inet wifiguard forward"
  for mac in $MACS; do
    nft add rule inet wifiguard forward ether saddr "$mac" drop || die "nft could not block $mac"
  done
}

nftables_clear() {
  command -v nft >/dev/null 2>&1 || return 0
  nft delete table inet wifiguard 2>/dev/null || true
}

nftables_status() {
  if command -v nft >/dev/null 2>&1 && nft list table inet wifiguard >/dev/null 2>&1; then
    nft list table inet wifiguard
  fi
}

count_macs() {
  count=0
  for _ in $MACS; do
    count=$((count + 1))
  done
  printf '%s\n' "$count"
}

case "$BACKEND:$ACTION" in
  iptables:apply) iptables_apply; printf 'Applied %s MAC block(s) with iptables (chain %s).\n' "$(count_macs)" "$CHAIN" ;;
  iptables:clear) iptables_clear; printf 'Cleared %s rules.\n' "$CHAIN" ;;
  iptables:status) iptables_status ;;
  nftables:apply) nftables_apply; printf 'Applied %s MAC block(s) with nftables (inet wifiguard).\n' "$(count_macs)" ;;
  nftables:clear) nftables_clear; printf 'Removed nftables table inet wifiguard.\n' ;;
  nftables:status) nftables_status ;;
esac
