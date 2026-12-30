package com.abidsherani.wifiguard

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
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
    private var scanJob: Job? = null
    private lateinit var prefs: PrefsManager

    override fun onCreate() {
        super.onCreate()
        prefs = PrefsManager(this)
        NotificationHelper.ensureChannels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            prefs.monitorEnabled = false
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }

        prefs.monitorEnabled = true
        val initialNotif = NotificationHelper.buildMonitorNotification(
            this,
            "Monitoring WiFi every 30 seconds for new MACs..."
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NotificationHelper.MONITOR_NOTIFICATION_ID,
                initialNotif,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(NotificationHelper.MONITOR_NOTIFICATION_ID, initialNotif)
        }

        startMonitorLoop()
        return START_STICKY
    }

    private fun startMonitorLoop() {
        if (scanJob?.isActive == true) return
        scanJob = serviceScope.launch {
            while (isActive) {
                try {
                    val routerDevices = RouterClient.fetchLanDevices(prefs.modemIp)
                    val localDevices = NetworkScanner.scanLocalNetwork(applicationContext)
                    val allDevices = NetworkScanner.mergeDevices(routerDevices, localDevices)

                    val known = prefs.getKnownMacs()
                    val discoveredMacs = allDevices
                        .map { it.mac.uppercase() }
                        .filter { it.isNotEmpty() && !it.startsWith("LOCAL") && !it.startsWith("IP-") }

                    if (known.isEmpty()) {
                        // First baseline scan: remember currently connected devices without spamming alerts
                        prefs.addKnownMacs(discoveredMacs)
                    } else {
                        val newlyJoined = allDevices.filter { d ->
                            val mac = d.mac.uppercase()
                            mac.isNotEmpty() &&
                                !mac.startsWith("LOCAL") &&
                                !mac.startsWith("IP-") &&
                                !known.contains(mac)
                        }
                        if (newlyJoined.isNotEmpty()) {
                            newlyJoined.forEach { device ->
                                NotificationHelper.showNewDeviceAlert(applicationContext, device)
                            }
                            prefs.addKnownMacs(newlyJoined.map { it.mac })
                        }
                    }

                    val updatedNotif = NotificationHelper.buildMonitorNotification(
                        applicationContext,
                        "Active • ${allDevices.size} device(s) • ${prefs.getKnownMacs().size} known MACs"
                    )
                    val nm = getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
                    nm.notify(NotificationHelper.MONITOR_NOTIFICATION_ID, updatedNotif)
                } catch (_: Exception) {
                    // Keep monitoring resilient across network switches
                }

                delay(SCAN_INTERVAL_MS)
            }
        }
    }

    override fun onDestroy() {
        scanJob?.cancel()
        serviceScope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val ACTION_START = "com.abidsherani.wifiguard.ACTION_START_MONITOR"
        const val ACTION_STOP = "com.abidsherani.wifiguard.ACTION_STOP_MONITOR"
        private const val SCAN_INTERVAL_MS = 30_000L

        fun start(context: Context) {
            PrefsManager(context).monitorEnabled = true
            val intent = Intent(context, DeviceMonitorService::class.java).apply {
                action = ACTION_START
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, DeviceMonitorService::class.java).apply {
                action = ACTION_STOP
            }
            context.startService(intent)
        }
    }
}
