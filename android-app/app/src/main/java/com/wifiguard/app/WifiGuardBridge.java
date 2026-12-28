package com.wifiguard.app;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.DhcpInfo;
import android.net.wifi.ScanResult;
import android.net.wifi.WifiInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.provider.Settings;
import android.webkit.JavascriptInterface;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.List;

public class WifiGuardBridge {
    static final int REQ_WIFI_SCAN = 4101;
    static final String PREFS = "wifiguard_native";
    static final String KEY_AGENT_URL = "agent_url";
    static final String DEFAULT_AGENT_URL = "http://127.0.0.1:8787";

    private final MainActivity activity;

    WifiGuardBridge(MainActivity activity) {
        this.activity = activity;
    }

    private SharedPreferences prefs() {
        return activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    @JavascriptInterface
    public String getAgentUrl() {
        return prefs().getString(KEY_AGENT_URL, DEFAULT_AGENT_URL);
    }

    @JavascriptInterface
    public void setAgentUrl(String url) {
        String value = url == null ? "" : url.trim();
        if (value.isEmpty()) value = DEFAULT_AGENT_URL;
        prefs().edit().putString(KEY_AGENT_URL, value).apply();
    }

    @JavascriptInterface
    public String getGatewayIp() {
        try {
            WifiManager wm = (WifiManager) activity.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm == null) return "";
            DhcpInfo dhcp = wm.getDhcpInfo();
            if (dhcp == null) return "";
            int ip = dhcp.gateway;
            if (ip == 0) return "";
            return String.format(java.util.Locale.US, "%d.%d.%d.%d",
                    (ip & 0xff), (ip >> 8 & 0xff), (ip >> 16 & 0xff), (ip >> 24 & 0xff));
        } catch (Exception e) {
            return "";
        }
    }

    @JavascriptInterface
    public String getConnectedWifi() {
        try {
            WifiManager wm = (WifiManager) activity.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm == null) return "";
            WifiInfo info = wm.getConnectionInfo();
            if (info == null) return "";
            String ssid = info.getSSID();
            if (ssid == null) return "";
            ssid = ssid.replaceAll("^\"|\"$", "");
            if ("<unknown ssid>".equalsIgnoreCase(ssid)) return "";
            return ssid;
        } catch (Exception e) {
            return "";
        }
    }

    @JavascriptInterface
    public void scanWifi() {
        activity.runOnUiThread(() -> activity.startWifiScan());
    }

    @JavascriptInterface
    public void notify(String title, String body) {
        activity.runOnUiThread(() -> activity.showNotification(title, body));
    }

    @JavascriptInterface
    public void vibrate(int ms) {
        activity.runOnUiThread(() -> activity.vibrateMs(ms));
    }

    @JavascriptInterface
    public void openAppSettings() {
        activity.runOnUiThread(() -> {
            Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            intent.setData(android.net.Uri.parse("package:" + activity.getPackageName()));
            activity.startActivity(intent);
        });
    }

    @JavascriptInterface
    public String getVersion() {
        try {
            return activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "2.0.0";
        }
    }

    @JavascriptInterface
    public boolean isNative() {
        return true;
    }

    String[] scanPermissions() {
        if (Build.VERSION.SDK_INT >= 33) {
            return new String[] { Manifest.permission.NEARBY_WIFI_DEVICES, Manifest.permission.ACCESS_FINE_LOCATION };
        }
        return new String[] { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION };
    }

    boolean hasScanPermissions() {
        for (String p : scanPermissions()) {
            if (ContextCompat.checkSelfPermission(activity, p) != PackageManager.PERMISSION_GRANTED) return false;
        }
        return true;
    }

    void requestScanPermissions() {
        ActivityCompat.requestPermissions(activity, scanPermissions(), REQ_WIFI_SCAN);
    }

    JSONObject buildScanResult(boolean ok, String error) {
        JSONObject out = new JSONObject();
        try {
            out.put("ok", ok);
            if (error != null) out.put("error", error);
            out.put("connected_ssid", getConnectedWifi());
            out.put("source", "android");
            out.put("networks", new JSONArray());
            out.put("saved_password", JSONObject.NULL);
            out.put("saved_password_available", false);
            out.put("password_note", "Android does not expose saved WiFi passwords to apps. Sign in to WiFiGuard Local Agent on this device for connected-network lookup when authorized.");
        } catch (Exception ignored) {}
        return out;
    }

    JSONObject readScanResults() {
        JSONObject out = buildScanResult(true, null);
        try {
            WifiManager wm = (WifiManager) activity.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm == null) return buildScanResult(false, "WiFi manager unavailable.");
            List<ScanResult> results = wm.getScanResults();
            JSONArray networks = new JSONArray();
            String connected = getConnectedWifi();
            if (results != null) {
                for (ScanResult r : results) {
                    if (r == null || r.SSID == null || r.SSID.trim().isEmpty()) continue;
                    JSONObject n = new JSONObject();
                    n.put("ssid", r.SSID);
                    n.put("bssid", r.BSSID == null ? "" : r.BSSID);
                    n.put("signal_dbm", r.level);
                    n.put("frequency", r.frequency);
                    n.put("capabilities", r.capabilities == null ? "" : r.capabilities);
                    n.put("connected", !connected.isEmpty() && connected.equals(r.SSID));
                    networks.put(n);
                }
            }
            out.put("networks", networks);
            out.put("connected_ssid", connected);
            if (networks.length() == 0) {
                out.put("reason", "No WiFi networks found. Make sure WiFi and Location are enabled, then try again.");
            }
        } catch (Exception e) {
            return buildScanResult(false, e.getMessage() == null ? "Could not read scan results." : e.getMessage());
        }
        return out;
    }
}
