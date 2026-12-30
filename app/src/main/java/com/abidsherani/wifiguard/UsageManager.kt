package com.abidsherani.wifiguard

import android.app.AppOpsManager
import android.app.usage.NetworkStats
import android.app.usage.NetworkStatsManager
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.TrafficStats
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Process
import android.provider.Settings
import android.telephony.TelephonyManager
import java.util.Calendar
import java.util.Locale

data class UsageSummary(
    val connectionType: String,
    val connectionName: String,
    val wifiMbToday: Double,
    val mobileMbToday: Double,
    val hasUsagePermission: Boolean,
    val usedFallback: Boolean
)

object UsageManager {

    fun hasUsageStatsPermission(context: Context): Boolean {
        return try {
            val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                appOps.unsafeCheckOpNoThrow(
                    AppOpsManager.OPSTR_GET_USAGE_STATS,
                    Process.myUid(),
                    context.packageName
                )
            } else {
                @Suppress("DEPRECATION")
                appOps.checkOpNoThrow(
                    AppOpsManager.OPSTR_GET_USAGE_STATS,
                    Process.myUid(),
                    context.packageName
                )
            }
            mode == AppOpsManager.MODE_ALLOWED
        } catch (_: Exception) {
            false
        }
    }

    fun openUsageAccessIntent(): Intent {
        return Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK
        }
    }

    fun getTodayUsageSummary(context: Context, prefs: PrefsManager): UsageSummary {
        val (type, name) = detectActiveConnection(context)
        val granted = hasUsageStatsPermission(context)

        var wifiBytes = 0L
        var mobileBytes = 0L
        var usedFallback = false

        if (granted) {
            try {
                val nsm = context.getSystemService(Context.NETWORK_STATS_SERVICE) as NetworkStatsManager
                val startOfDay = getStartOfTodayMillis()
                val now = System.currentTimeMillis()
                wifiBytes = querySummaryBytes(nsm, ConnectivityManager.TYPE_WIFI, null, startOfDay, now)
                val subId = getSubscriberIdSafe(context)
                mobileBytes = querySummaryBytes(nsm, ConnectivityManager.TYPE_MOBILE, subId, startOfDay, now)
            } catch (_: Exception) {
                usedFallback = true
            }
        } else {
            usedFallback = true
        }

        // TrafficStats fallback if permission missing or query returned 0 on active network
        if (usedFallback || (wifiBytes == 0L && mobileBytes == 0L)) {
            val totalRx = TrafficStats.getTotalRxBytes().coerceAtLeast(0L)
            val totalTx = TrafficStats.getTotalTxBytes().coerceAtLeast(0L)
            val mobileRx = TrafficStats.getMobileRxBytes().coerceAtLeast(0L)
            val mobileTx = TrafficStats.getMobileTxBytes().coerceAtLeast(0L)

            if (prefs.baselineRxBytes == 0L && totalRx > 0L) {
                prefs.baselineRxBytes = totalRx
                prefs.baselineTxBytes = totalTx
            }

            val deltaMobile = mobileRx + mobileTx
            val deltaWifi = ((totalRx + totalTx) - deltaMobile).coerceAtLeast(0L)

            if (mobileBytes == 0L) mobileBytes = deltaMobile
            if (wifiBytes == 0L) wifiBytes = deltaWifi
            usedFallback = !granted
        }

        return UsageSummary(
            connectionType = type,
            connectionName = name,
            wifiMbToday = wifiBytes / (1024.0 * 1024.0),
            mobileMbToday = mobileBytes / (1024.0 * 1024.0),
            hasUsagePermission = granted,
            usedFallback = usedFallback
        )
    }

    @Suppress("DEPRECATION")
    private fun querySummaryBytes(
        nsm: NetworkStatsManager,
        networkType: Int,
        subscriberId: String?,
        startMillis: Long,
        endMillis: Long
    ): Long {
        val bucket: NetworkStats.Bucket = nsm.querySummaryForDevice(
            networkType,
            subscriberId,
            startMillis,
            endMillis
        )
        return (bucket.rxBytes + bucket.txBytes).coerceAtLeast(0L)
    }

    @Suppress("DEPRECATION", "MissingPermission")
    private fun getSubscriberIdSafe(context: Context): String? {
        return try {
            val tm = context.getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
            tm.subscriberId
        } catch (_: Exception) {
            null
        }
    }

    @Suppress("DEPRECATION")
    fun detectActiveConnection(context: Context): Pair<String, String> {
        return try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val network = cm.activeNetwork
            val caps = if (network != null) cm.getNetworkCapabilities(network) else null

            when {
                caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> {
                    "WiFi" to getWifiSsid(context)
                }
                caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> {
                    "Mobile Data" to getCarrierName(context)
                }
                caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> {
                    "Ethernet" to "LAN"
                }
                else -> "Offline" to "Offline"
            }
        } catch (_: Exception) {
            "Offline" to "Offline"
        }
    }

    @Suppress("DEPRECATION")
    private fun getWifiSsid(context: Context): String {
        return try {
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val raw = wm.connectionInfo?.ssid ?: ""
            val clean = raw.removePrefix("\"").removeSuffix("\"")
            if (clean.isBlank() || clean.equals("<unknown ssid>", true)) {
                "WiFi Connected"
            } else {
                clean
            }
        } catch (_: Exception) {
            "WiFi Connected"
        }
    }

    private fun getCarrierName(context: Context): String {
        return try {
            val tm = context.getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
            val name = tm.networkOperatorName?.trim().orEmpty()
            val sim = tm.simOperatorName?.trim().orEmpty()
            when {
                name.isNotEmpty() -> name
                sim.isNotEmpty() -> sim
                else -> "SIM Carrier"
            }
        } catch (_: Exception) {
            "SIM Carrier"
        }
    }

    private fun getStartOfTodayMillis(): Long {
        return Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
        }.timeInMillis
    }

    fun formatActiveLine(summary: UsageSummary): String {
        return when (summary.connectionType) {
            "Offline" -> "Active: Offline"
            else -> "Active: ${summary.connectionType} • ${summary.connectionName}"
        }
    }

    fun formatBundleLine(savedBundle: String): String {
        val label = savedBundle.trim().ifEmpty { "ISP/Router WiFi" }
        return "Bundle: $label"
    }

    fun formatTodayLine(summary: UsageSummary): String {
        val suffix = if (summary.usedFallback) " (est.)" else ""
        return "Today: WiFi ${formatMb(summary.wifiMbToday)} • Mobile ${formatMb(summary.mobileMbToday)}$suffix"
    }

    fun formatMb(mb: Double): String {
        return if (mb >= 1024.0) {
            String.format(Locale.US, "%.2f GB", mb / 1024.0)
        } else {
            String.format(Locale.US, "%.1f MB", mb)
        }
    }
}
