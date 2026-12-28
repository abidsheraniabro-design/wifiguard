# WiFiGuard

WiFiGuard is a local-first **Android app + PWA + Local Agent** for smart WiFi security, router management, speed testing, and data-usage monitoring.

It is designed for **Huawei EchoLife HS8145C5 (EPON ONU)** routers and also supports **OpenWrt** and a **Demo (Mock)** adapter.

> **Safety:** WiFiGuard never factory-resets the ONT/router and never reboots it. Factory reset can erase PON/LOID registration and break ISP service.

## What you get

### Clean dashboard (always opens)
The app opens directly to the dashboard — no mandatory login.

- **Top bar:** WiFiGuard logo/name + 3-dot menu (settings drawer)
- **Router status:** `Connected` / `Not Connected`
- **Info pills (hide/unhide, refresh, pull-to-refresh):**
  - WiFi Speed (last result, tap to run)
  - Connected Devices
  - Used MBs (today / month / session, estimated when needed)
  - Bundle / Plan
- **Speed Test card:** Ping (ms), Download (Mbps), Upload (Mbps), Cloudflare endpoint test with offline fallback

### 3-dot drawer (all settings)
- **Router Connection:** manual router IP (default `192.168.100.1`), username/password, super-admin toggle, auto-detect gateway IP, scan subnet, connect/logout.
- **Router Settings (one button):** consolidated screen with WiFi SSIDs/password, devices (Approved/Pending/Blocked), hotspot controls, WAN/usage/bundle, logs, and router admin.
- **Hotspot Sharing Control:** master on/off, auto-block/ask-first/log-only, TTL threshold, rule toggles, whitelist, block duration, notification toggles.
- **Devices:** Approved / Pending / Blocked tabs with Allow / Block actions and hotspot warning.
- **WiFi Names & Password:** 2.4G/5G/Guest SSID + WPA2 password (8+ chars), logout-all toggle.
- **WiFi Scan & Password Helper:** scans nearby SSIDs/signal/security. Shows saved password **only for the currently connected WiFi** when the platform/Local Agent can legitimately read it (masked + eye toggle). Never cracks/brute-forces third-party WiFi.
- **Appearance:** System/Light/Dark theme, pill visibility.
- **Logs & History:** hotspot events and local speed-test history.
- **About:** version, router model, capability status.

## Default/test credentials (editable)
These are sample defaults for the target HS8145C5 lab setup — not hardcoded as the only option:

- Router IP: `192.168.100.1`
- User admin: `useradmin` / `5jyvf`
- Super admin: `telecomadmin` / `nE7jA%5m`
- Sample SSIDs: `ChinaNet-vVMD` / `ChinaNet-vVMD-5G`
- Sample WiFi password: `jrad6mqw`

## Architecture

```text
Android app (WebView + native bridge) / Browser PWA
        |
        | HTTP + WS (Local Agent)
        v
WiFiGuard Local Agent (Node/Express + WS)
        |
        +-- HuaweiHS8145C5Adapter (HTTP admin UI)
        +-- OpenWrtAdapter (ubus/uci/ssh)
        +-- MockAdapter (demo)
        |
        +-- Firewall (simulated / iptables / nftables)
        +-- Usage tracker (router counters or host /proc/net/dev fallback)
```

## Project structure

```text
wifiguard/
  android-app/                 # Native Android WebView wrapper (Gradle)
  backend/                     # Local Agent (Express + WS)
    adapters/                  # Huawei/OpenWrt/Mock router adapters
    network/                   # firewall, scan, ttl, system runners
  frontend/                    # Mobile-first PWA UI
  scripts/                     # firewall helper + systemd unit
  tests/                       # Node test suite
  .github/workflows/build.yml  # CI: tests + release APK
  server.js
  README.md
```

## Run locally (Local Agent + PWA)

```bash
npm install
npm start
# open http://127.0.0.1:8787
```

Demo mode works without a router (select Demo in Router Connection).

## Android app

The Android app is a native WebView wrapper (`android-app/`) that loads the bundled WiFiGuard UI and talks to the configured Local Agent URL (default `http://127.0.0.1:8787`).

Native bridge features:
- Auto-detect gateway IP
- WiFi scan via `WifiManager` (runtime permission)
- Connected SSID lookup
- Native notifications / vibration
- Agent URL stored in app preferences

### Build locally

```bash
cd android-app
gradle assembleRelease
```

APK output: `android-app/app/build/outputs/apk/release/*.apk`

## CI/CD (GitHub Actions)

Workflow: `.github/workflows/build.yml`

- Runs backend tests (`npm test`)
- Builds Android release APK (`gradle assembleRelease`)
- Uploads APK artifact (`WiFiGuard-release-apk`)
- Publishes a GitHub Release when a `v*` tag is pushed

### Signing secrets (optional but recommended)

Configure repository secrets for release signing:

- `WIFIGUARD_KEYSTORE_BASE64` (base64-encoded `.jks`/`.keystore`)
- `WIFIGUARD_KEYSTORE_PASSWORD`
- `WIFIGUARD_KEY_ALIAS`
- `WIFIGUARD_KEY_PASSWORD`

If no keystore secrets are set, CI builds a debug-signed release APK for testing.

## Local Agent API

- `POST /login`
- `GET /status`
- `GET /pills`
- `POST /pills/refresh`
- `POST /settings/plan`
- `GET /speed-test` (server-side probe; UI also runs Cloudflare test client-side)
- `POST /wifi/update`
- `GET /devices`
- `POST /devices/:mac/allow`
- `POST /devices/:mac/block`
- `GET /settings/hotspot`
- `POST /settings/hotspot`
- `POST /hotspot/:mac/allow-sharing`
- `POST /hotspot/:mac/deny-sharing`
- `GET /hotspot/logs`
- `GET /capabilities`
- `GET /scan/wifi`
- `GET /scan/router`
- `GET /network/gateway`
- `GET /healthz`
- `WS /events`

## Hotspot sharing detection & enforcement

- Heuristics: suspicious TTL (default <= 63), fingerprint/user-agent anomalies, hostname/NAT rule hooks.
- Modes: Auto Block / Ask First / Log Only.
- Enforcement:
  - **Full (gateway mode):** iptables/nftables via Local Agent on Linux/OpenWrt gateway.
  - **Limited (direct Huawei mode):** detection/logging/approval workflow; MAC/access control where supported. For full NAT/TTL enforcement use Bridge Mode + OpenWrt or run WiFiGuard as gateway.

## Security notes

- Never factory-reset the ONT.
- Router passwords are not persisted by the Local Agent.
- The Android app stores connection settings locally; use Android encrypted storage/keystore-backed storage for secrets (the wrapper keeps agent URL in app prefs; router credentials should be entered manually or stored via secure mechanism).
- WiFi passwords must be 8+ chars (WPA2).
- Router admin actions are routed through the Local Agent.

## License

MIT (add a LICENSE file if you want to publish under MIT explicitly).
