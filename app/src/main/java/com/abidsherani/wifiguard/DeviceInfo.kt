package com.abidsherani.wifiguard

data class DeviceInfo(
    val name: String,
    val ip: String,
    val mac: String,
    val isOnline: Boolean,
    val source: String = "LAN",
    val isBlocked: Boolean = false
) {
    fun displayName(): String {
        return when {
            name.isNotBlank() && name != "-" -> name
            ip.isNotBlank() -> "Device $ip"
            mac.isNotBlank() -> "Device ${mac.takeLast(5)}"
            else -> "Unknown Device"
        }
    }

    fun normalizedMac(): String = PrefsManager.normalizeMac(mac)
}
