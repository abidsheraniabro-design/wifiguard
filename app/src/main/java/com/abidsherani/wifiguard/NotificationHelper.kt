package com.abidsherani.wifiguard

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

object NotificationHelper {

    const val CHANNEL_MONITOR = "wifi_guard_monitor"
    const val CHANNEL_ALERTS = "wifi_guard_alerts"
    const val MONITOR_NOTIFICATION_ID = 1001
    private const val ALERT_BASE_ID = 2000

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

            val monitor = NotificationChannel(
                CHANNEL_MONITOR,
                context.getString(R.string.monitor_channel_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = context.getString(R.string.monitor_channel_desc)
                setShowBadge(false)
            }

            val alerts = NotificationChannel(
                CHANNEL_ALERTS,
                context.getString(R.string.notification_channel_name),
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = context.getString(R.string.notification_channel_desc)
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 350, 200, 350, 200, 500)
                enableLights(true)
                lightColor = Color.RED
            }

            manager.createNotificationChannel(monitor)
            manager.createNotificationChannel(alerts)
        }
    }

    fun buildMonitorNotification(context: Context, text: String): Notification {
        ensureChannels(context)
        val intent = Intent(context, DashboardActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pending = PendingIntent.getActivity(
            context, 0, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or pendingFlags()
        )
        return NotificationCompat.Builder(context, CHANNEL_MONITOR)
            .setSmallIcon(R.drawable.ic_wifi_guard)
            .setContentTitle(context.getString(R.string.app_name))
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(pending)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    fun showNewDeviceAlert(context: Context, device: DeviceInfo) {
        ensureChannels(context)
        val intent = Intent(context, DashboardActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pending = PendingIntent.getActivity(
            context, device.normalizedMac().hashCode(), intent,
            PendingIntent.FLAG_UPDATE_CURRENT or pendingFlags()
        )

        val title = context.getString(R.string.new_device_title)
        val body = "${device.displayName()} joined • IP ${device.ip.ifBlank { "-" }} • MAC ${device.mac.ifBlank { "-" }}"

        val notification = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_wifi_guard)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(pending)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setVibrate(longArrayOf(0, 350, 200, 350, 200, 500))
            .build()

        try {
            NotificationManagerCompat.from(context)
                .notify(ALERT_BASE_ID + (device.normalizedMac().hashCode() and 0xFFFF), notification)
        } catch (_: SecurityException) {
            // POST_NOTIFICATIONS not granted; ignore safely.
        }
    }

    private fun pendingFlags(): Int {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
    }
}
