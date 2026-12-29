package com.abidsherani.wifiguard

import android.app.AppOpsManager
import android.app.usage.NetworkStats
import android.app.usage.NetworkStatsManager
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.TrafficStats
import android.os.Build
import android.os.Process
import android.provider.Settings
import android.telephony.TelephonyManager
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

object UsageManager {

    data class Usage(val wifiMb: Double, val mobileMb: Double)

    private const val PREFS = "wifi_guard_usage"
    private const val KEY_DATE = "date"
    private const val KEY_WIFI_BASE = "wifi_base"
    private const val KEY_MOBILE_BASE = "mobile_base"

    fun hasUsageAccess(context: Context): Boolean {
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
        return mode == AppOpsManager.MODE_ALLOWED
    }

    fun openUsageAccessSettings(context: Context) {
        val intent = Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    fun getTodayUsage(context: Context): Usage {
        if (hasUsageAccess(context)) {
            try {
                val stats = queryNetworkStatsManager(context)
                if (stats != null) return stats
            } catch (_: Throwable) {
                // fall through to TrafficStats
            }
        }
        return trafficStatsFallback(context)
    }

    private fun queryNetworkStatsManager(context: Context): Usage? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return null
        val nsm = context.getSystemService(Context.NETWORK_STATS_SERVICE) as NetworkStatsManager
        val start = startOfTodayMillis()
        val end = System.currentTimeMillis()

        val wifiBytes = querySummaryBytes(nsm, NetworkCapabilities.TRANSPORT_WIFI, null, start, end)
        val mobileBytes = queryMobileBytes(context, nsm, start, end)

        if (wifiBytes < 0 && mobileBytes < 0) return null
        return Usage(
            wifiMb = (wifiBytes.coerceAtLeast(0L)).toDouble() / (1024.0 * 1024.0),
            mobileMb = (mobileBytes.coerceAtLeast(0L)).toDouble() / (1024.0 * 1024.0)
        )
    }

    private fun querySummaryBytes(
        nsm: NetworkStatsManager,
        transport: Int,
        subscriberId: String?,
        start: Long,
        end: Long
    ): Long {
        return try {
            val bucket = nsm.querySummaryForDevice(transport, subscriberId, start, end)
            val rx = bucket.rxBytes
            val tx = bucket.txBytes
            if (rx < 0 || tx < 0) -1L else rx + tx
        } catch (_: Throwable) {
            try {
                val stats = nsm.querySummary(transport, subscriberId, start, end)
                var total = 0L
                val bucket = NetworkStats.Bucket()
                while (stats.hasNextBucket()) {
                    stats.getNextBucket(bucket)
                    val rx = bucket.rxBytes
                    val tx = bucket.txBytes
                    if (rx > 0) total += rx
                    if (tx > 0) total += tx
                }
                stats.close()
                total
            } catch (_: Throwable) {
                -1L
            }
        }
    }

    private fun queryMobileBytes(context: Context, nsm: NetworkStatsManager, start: Long, end: Long): Long {
        // Try without subscriber id first (works on many devices), then with subscriber id.
        val noSub = querySummaryBytes(nsm, NetworkCapabilities.TRANSPORT_CELLULAR, null, start, end)
        if (noSub >= 0) return noSub
        val subscriberId = getSubscriberId(context) ?: return -1L
        return querySummaryBytes(nsm, NetworkCapabilities.TRANSPORT_CELLULAR, subscriberId, start, end)
    }

    @Suppress("DEPRECATION")
    private fun getSubscriberId(context: Context): String? {
        return try {
            val tm = context.getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                null // subscriberId restricted on Q+
            } else {
                tm.subscriberId
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun trafficStatsFallback(context: Context): Usage {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val today = todayKey()
        val savedDate = prefs.getString(KEY_DATE, null)

        val totalRx = TrafficStats.getTotalRxBytes().coerceAtLeast(0L)
        val totalTx = TrafficStats.getTotalTxBytes().coerceAtLeast(0L)
        val total = totalRx + totalTx

        val mobileRx = TrafficStats.getMobileRxBytes().coerceAtLeast(0L)
        val mobileTx = TrafficStats.getMobileTxBytes().coerceAtLeast(0L)
        val mobile = mobileRx + mobileTx

        val wifi = (total - mobile).coerceAtLeast(0L)

        if (savedDate != today) {
            prefs.edit()
                .putString(KEY_DATE, today)
                .putLong(KEY_WIFI_BASE, wifi)
                .putLong(KEY_MOBILE_BASE, mobile)
                .apply()
            return Usage(0.0, 0.0)
        }

        val wifiBase = prefs.getLong(KEY_WIFI_BASE, wifi)
        val mobileBase = prefs.getLong(KEY_MOBILE_BASE, mobile)

        // Handle counter reset (reboot)
        val wifiDelta = if (wifi >= wifiBase) wifi - wifiBase else wifi
        val mobileDelta = if (mobile >= mobileBase) mobile - mobileBase else mobile

        if (wifi < wifiBase || mobile < mobileBase) {
            prefs.edit()
                .putLong(KEY_WIFI_BASE, if (wifi < wifiBase) 0L else wifiBase)
                .putLong(KEY_MOBILE_BASE, if (mobile < mobileBase) 0L else mobileBase)
                .apply()
        }

        return Usage(
            wifiMb = wifiDelta.toDouble() / (1024.0 * 1024.0),
            mobileMb = mobileDelta.toDouble() / (1024.0 * 1024.0)
        )
    }

    private fun startOfTodayMillis(): Long {
        val cal = Calendar.getInstance()
        cal.set(Calendar.HOUR_OF_DAY, 0)
        cal.set(Calendar.MINUTE, 0)
        cal.set(Calendar.SECOND, 0)
        cal.set(Calendar.MILLISECOND, 0)
        return cal.timeInMillis
    }

    private fun todayKey(): String {
        val sdf = SimpleDateFormat("yyyy-MM-dd", Locale.US)
        return sdf.format(Date())
    }

    fun getActiveConnectionLabel(context: Context): Pair<String, String> {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val active = cm.activeNetwork
        if (active == null) {
            return "No active connection" to "Connect to WiFi or Mobile Data"
        }
        val caps = cm.getNetworkCapabilities(active)
        if (caps == null) {
            return "Connected" to "Network details unavailable"
        }
        return when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> {
                val ssid = getWifiSsid(context)
                "WiFi Connected" to "SSID: $ssid"
            }
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> {
                val carrier = getCarrierName(context)
                "Mobile Data Connected" to "Carrier: $carrier"
            }
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> {
                "Ethernet Connected" to "Wired network"
            }
            else -> {
                "Connected" to "Other network"
            }
        }
    }

    private fun getWifiSsid(context: Context): String {
        return try {
            val wifiManager = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as android.net.wifi.WifiManager
            @Suppress("DEPRECATION")
            val info = wifiManager.connectionInfo
            val ssid = info?.ssid?.replace("\"", "") ?: "Unknown"
            if (ssid == "<unknown ssid>" || ssid.isBlank()) "Unknown (location permission may be needed)" else ssid
        } catch (_: Throwable) {
            "Unknown"
        }
    }

    private fun getCarrierName(context: Context): String {
        return try {
            val tm = context.getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
            val name = tm.networkOperatorName
            if (name.isNullOrBlank()) "Unknown SIM" else name
        } catch (_: Throwable) {
            "Unknown SIM"
        }
    }
}
