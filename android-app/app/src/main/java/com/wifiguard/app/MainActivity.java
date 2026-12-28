package com.wifiguard.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Bundle;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.webkit.ConsoleMessage;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import androidx.activity.OnBackPressedCallback;
import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONObject;

public class MainActivity extends AppCompatActivity {
    private static final String CHANNEL_ID = "wifiguard_alerts";
    private WebView webView;
    private WifiGuardBridge bridge;
    private BroadcastReceiver scanReceiver;
    private boolean scanReceiverRegistered = false;

    @SuppressLint({"SetJavaScriptEnabled", "UnspecifiedRegisterReceiverFlag"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        setTheme(R.style.Theme_WiFiGuard);
        super.onCreate(savedInstanceState);
        createNotificationChannel();

        webView = new WebView(this);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUserAgentString(settings.getUserAgentString() + " WiFiGuardAndroid/2.0");

        bridge = new WifiGuardBridge(this);
        webView.addJavascriptInterface(bridge, "WiFiGuardNative");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return false;
                String scheme = uri.getScheme();
                if ("http".equals(scheme) || "https".equals(scheme) || "file".equals(scheme)) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, uri)); } catch (Exception ignored) {}
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                injectBootstrap();
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage consoleMessage) {
                return super.onConsoleMessage(consoleMessage);
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                result.confirm();
                return true;
            }
        });

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack();
                else finish();
            }
        });

        injectBootstrap();
        webView.loadUrl("file:///android_asset/www/index.html");
    }

    private void injectBootstrap() {
        String agent = bridge.getAgentUrl();
        String js = "window.WIFIGUARD_AGENT_URL=" + JSONObject.quote(agent) + ";"
                + "window.WIFIGUARD_ANDROID=true;"
                + "try{localStorage.setItem('wifiguard_agent_url'," + JSONObject.quote(agent) + ");}catch(e){}";
        webView.evaluateJavascript(js, null);
    }

    void startWifiScan() {
        if (!bridge.hasScanPermissions()) {
            bridge.requestScanPermissions();
            return;
        }
        performWifiScan();
    }

    @SuppressLint("UnspecifiedRegisterReceiverFlag")
    private void performWifiScan() {
        WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
        if (wm == null) {
            deliverScanResult(bridge.buildScanResult(false, "WiFi manager unavailable."));
            return;
        }
        try {
            if (!wm.isWifiEnabled()) {
                // still return current results if any
            }
            if (scanReceiver == null) {
                scanReceiver = new BroadcastReceiver() {
                    @Override
                    public void onReceive(Context context, Intent intent) {
                        try { unregisterReceiver(this); } catch (Exception ignored) {}
                        scanReceiverRegistered = false;
                        deliverScanResult(bridge.readScanResults());
                    }
                };
            }
            if (!scanReceiverRegistered) {
                IntentFilter filter = new IntentFilter(WifiManager.SCAN_RESULTS_AVAILABLE_ACTION);
                if (Build.VERSION.SDK_INT >= 33) {
                    registerReceiver(scanReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
                } else {
                    registerReceiver(scanReceiver, filter);
                }
                scanReceiverRegistered = true;
            }
            boolean started = wm.startScan();
            if (!started) {
                // Android may throttle scans; return latest available results.
                webView.postDelayed(() -> {
                    if (scanReceiverRegistered) {
                        try { unregisterReceiver(scanReceiver); } catch (Exception ignored) {}
                        scanReceiverRegistered = false;
                    }
                    deliverScanResult(bridge.readScanResults());
                }, 1200);
            }
        } catch (Exception e) {
            if (scanReceiverRegistered) {
                try { unregisterReceiver(scanReceiver); } catch (Exception ignored) {}
                scanReceiverRegistered = false;
            }
            deliverScanResult(bridge.buildScanResult(false, e.getMessage() == null ? "Could not start WiFi scan." : e.getMessage()));
        }
    }

    void deliverScanResult(JSONObject result) {
        final String json = result.toString();
        runOnUiThread(() -> webView.evaluateJavascript(
                "window.__wifiguardWifiScanResult && window.__wifiguardWifiScanResult(" + JSONObject.quote(json) + ");",
                null));
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, @NonNull String[] permissions, @NonNull int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == WifiGuardBridge.REQ_WIFI_SCAN) {
            boolean granted = grantResults.length > 0;
            for (int r : grantResults) { if (r != PackageManager.PERMISSION_GRANTED) { granted = false; break; } }
            if (granted) {
                performWifiScan();
            } else {
                deliverScanResult(bridge.buildScanResult(false, "WiFi scan permission was denied. Allow Location / Nearby WiFi permission and try again."));
            }
        }
    }

    void showNotification(String title, String body) {
        if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.POST_NOTIFICATIONS}, 4102);
            return;
        }
        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(title == null ? "WiFiGuard" : title)
                .setContentText(body == null ? "" : body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body == null ? "" : body))
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setAutoCancel(true);
        NotificationManagerCompat.from(this).notify((int) (System.currentTimeMillis() % Integer.MAX_VALUE), builder.build());
    }

    void vibrateMs(int ms) {
        try {
            Vibrator v = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            if (v == null) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                v.vibrate(VibrationEffect.createOneShot(Math.max(20, ms), VibrationEffect.DEFAULT_AMPLITUDE));
            } else {
                v.vibrate(Math.max(20, ms));
            }
        } catch (Exception ignored) {}
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "WiFiGuard alerts", NotificationManager.IMPORTANCE_DEFAULT);
            channel.setDescription("New device and hotspot sharing alerts");
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(channel);
        }
    }

    @Override
    protected void onDestroy() {
        if (scanReceiverRegistered) {
            try { unregisterReceiver(scanReceiver); } catch (Exception ignored) {}
            scanReceiverRegistered = false;
        }
        if (webView != null) {
            webView.destroy();
        }
        super.onDestroy();
    }
}
