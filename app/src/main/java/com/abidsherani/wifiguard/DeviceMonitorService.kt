package com.abidsherani.wifiguard

import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.ServiceCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

class DeviceMonitorService : Service() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var monitorJob: Job? = null

    override fun onCreate() {
        super.onCreate()
        NotificationHelper.ensureChannels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopMonitoring()
                return START_NOT_STICKY
            }
        }

        startForegroundSafe("Monitoring connected devices every 30 seconds...")
        PrefsManager(this).setMonitoringEnabled(true)

        if (monitorJob?.isActive != true) {
            monitorJob = serviceScope.launch { monitorLoop() }
        }

        return START_STICKY
    }

    private fun startForegroundSafe(text: String) {
        val notification = NotificationHelper.buildMonitorNotification(this, text)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceCompat.startForeground(
                    this,
                    NotificationHelper.MONITOR_NOTIFICATION_ID,
                    notification,
                    foregroundServiceType()
                )
            } else {
                startForeground(NotificationHelper.MONITOR_NOTIFICATION_ID, notification)
            }
        } catch (t: Throwable) {
            Log.e(TAG, "startForeground failed", t)
        }
    }

    private fun foregroundServiceType(): Int {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else 0
    }

    private suspend fun monitorLoop() {
        val prefs = PrefsManager(this)
        var firstRun = true

        while (serviceScope.isActive) {
            try {
                val devices = scanDevices(prefs)
                val known = prefs.getKnownMacs()
                val currentMacs = devices.map { it.normalizedMac() }.filter { it.isNotBlank() }.toSet()

                if (firstRun && known.isEmpty()) {
                    // Seed known MACs on first run to avoid alert storm.
                    prefs.setKnownMacs(currentMacs)
                    Log.i(TAG, "Seeded ${currentMacs.size} known MACs")
                } else {
                    val newMacs = currentMacs.filter { it !in known }
                    if (newMacs.isNotEmpty()) {
                        for (mac in newMacs) {
                            val device = devices.firstOrNull { it.normalizedMac() == mac }
                                ?: DeviceInfo("New Device", "", mac, true)
                            NotificationHelper.showNewDeviceAlert(this, device)
                        }
                        prefs.addKnownMacs(currentMacs)
                    } else {
                        // Keep set fresh with any seen MACs
                        if (currentMacs.isNotEmpty()) prefs.addKnownMacs(currentMacs)
                    }
                }

                val onlineCount = devices.count { it.isOnline }
                val text = "Monitoring active • ${devices.size} device(s) seen, $onlineCount online"
                startForegroundSafe(text)
                prefs.setLastScanSummary("$text • ${java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.getDefault()).format(java.util.Date())}")
                firstRun = false
            } catch (t: Throwable) {
                Log.e(TAG, "Monitor scan failed", t)
            }

            delay(30_000L)
        }
    }

    private suspend fun scanDevices(prefs: PrefsManager): List<DeviceInfo> {
        val combined = linkedMapOf<String, DeviceInfo>()

        // Router scan
        try {
            val ip = prefs.getIp()
            val user = prefs.getUsername()
            val pass = prefs.getPassword()
            if (user.isNotBlank() || pass.isNotBlank()) {
                val router = RouterClient(ip)
                router.login(user, pass)
                router.fetchLanDevices().forEach { d -> merge(combined, d) }
            }
        } catch (_: Throwable) {
        }

        // Local ARP/network fallback
        try {
            NetworkScanner.scanLocalDevices(this).forEach { d -> merge(combined, d) }
        } catch (_: Throwable) {
        }

        return combined.values.toList()
    }

    private fun merge(map: MutableMap<String, DeviceInfo>, device: DeviceInfo) {
        val key = device.normalizedMac().ifBlank { device.ip }
        if (key.isBlank()) return
        val existing = map[key]
        if (existing == null) map[key] = device else {
            map[key] = existing.copy(
                name = if (existing.name.isBlank()) device.name else existing.name,
                ip = if (existing.ip.isBlank()) device.ip else existing.ip,
                mac = if (existing.mac.isBlank()) device.mac else existing.mac,
                isOnline = existing.isOnline || device.isOnline
            )
        }
    }

    private fun stopMonitoring() {
        monitorJob?.cancel()
        monitorJob = null
        PrefsManager(this).setMonitoringEnabled(false)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        monitorJob?.cancel()
        serviceScope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        private const val TAG = "DeviceMonitorService"
        const val ACTION_STOP = "com.abidsherani.wifiguard.action.STOP_MONITOR"

        fun start(context: Context) {
            val intent = Intent(context, DeviceMonitorService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, DeviceMonitorService::class.java).apply { action = ACTION_STOP }
            context.startService(intent)
        }
    }
}
