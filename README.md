# WiFi Guard

Native offline-first Android LAN & router guard app built in Kotlin by **Abid Sherani**.

- **Package:** `com.abidsherani.wifiguard`
- **Min SDK:** 24 | **Target / Compile SDK:** 34
- **Offline First:** No Firebase, no license key, no trial timer, no remote login server, no ads/analytics.

## Features
- **Router Login & Universal Web Fallback:** Direct LAN login via OkHttp + CookieJar + Jsoup (ZTE `login.gch`/token, Huawei `X_HW_Token`, generic form, Basic Auth) with remembered credentials and a `WebAdminActivity` WebView JS auto-fill fallback.
- **Device Scanning & Pills:** Combines router DHCP/status table parsing with ARP/subnet fallback and displays each device as a Material pill (`🟢 Online` / `⚪ Offline`). Tap any pill to open a `BottomSheetDialog` with Internet Block, WiFi/Modem Block, Guest/MAC Block, and Unblock actions.
- **New Device Alerts:** Foreground `DeviceMonitorService` scans every 30 seconds, compares MACs against known devices in `SharedPreferences`, and triggers a high-priority notification + vibration pattern for new devices.
- **Active Bundle & MB Usage:** Shows active WiFi SSID / SIM carrier, saves custom bundle names (e.g. PTCL 200GB / Jazz), and tracks today's WiFi & Mobile MB separately via `NetworkStatsManager` (with `Usage Access` shortcut) and `TrafficStats` fallback.
- **4 Instant Themes:** Blue (default), Green, Red, and Dark Gold via `ThemeManager` with top chip switcher.
- **Keyboard-Sticky Pill Bar:** Bottom quick IP/note pill input bar pinned directly above the keyboard via `KeyboardStick.kt` (`WindowInsetsCompat.Type.ime()`).

## Build APK Locally
```bash
gradle assembleDebug
```
Output APK: `app/build/outputs/apk/debug/app-debug.apk`

## GitHub Actions CI
Pushes to `main`/`master` or manual `workflow_dispatch` automatically run `.github/workflows/build.yml` and upload the built `app-debug.apk` as the `app-debug` artifact.
