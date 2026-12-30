package com.abidsherani.wifiguard

import android.content.Context
import android.net.wifi.WifiManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import java.io.BufferedReader
import java.io.File
import java.io.FileReader
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket

data class LanDevice(
    val ip: String,
    val mac: String,
    val name: String = "",
    val isOnline: Boolean = true,
    val source: String = "LAN"
) {
    fun displayLabel(): String {
        val cleanName = name.trim()
        return when {
            cleanName.isNotEmpty() && cleanName != "*" && !cleanName.equals("unknown", true) -> cleanName
            ip.isNotEmpty() -> ip
            else -> mac
        }
    }
}

object NetworkScanner {

    private val MAC_REGEX = Regex("^([0-9A-Fa-f]{2}[:\\-]){5}([0-9A-Fa-f]{2})$")

    suspend fun scanLocalNetwork(context: Context): List<LanDevice> = withContext(Dispatchers.IO) {
        val byKey = LinkedHashMap<String, LanDevice>()

        // 1. Read existing ARP cache first (fast)
        readArpTable().forEach { device ->
            byKey[device.mac.uppercase()] = device
        }

        // 2. Determine local subnet prefix and run quick reachability sweep
        val prefix = getSubnetPrefix(context)
        if (prefix != null) {
            val reachableIps = sweepSubnet(prefix)
            // Re-read ARP table after probing so freshly discovered neighbors appear
            readArpTable().forEach { device ->
                byKey[device.mac.uppercase()] = device
            }

            // Ensure reachable IPs are shown even on Android 10+ where /proc/net/arp is restricted
            val existingIps = byKey.values.map { it.ip }.toSet()
            for (ip in reachableIps) {
                if (!existingIps.contains(ip)) {
                    val hostName = resolveHostName(ip)
                    val syntheticMac = "IP-${ip.replace('.', '-')}"
                    byKey.putIfAbsent(
                        syntheticMac,
                        LanDevice(
                            ip = ip,
                            mac = syntheticMac,
                            name = hostName,
                            isOnline = true,
                            source = "Subnet"
                        )
                    )
                }
            }
        }

        // Always include local device IP if connected
        val localIp = getLocalIpv4(context)
        if (!localIp.isNullOrBlank() && byKey.values.none { it.ip == localIp }) {
            val key = "SELF-${localIp.replace('.', '-')}"
            byKey[key] = LanDevice(
                ip = localIp,
                mac = getLocalMacFallback(),
                name = "This Phone",
                isOnline = true,
                source = "Local"
            )
        }

        byKey.values.sortedWith(compareByDescending<LanDevice> { it.isOnline }.thenBy { ipSortValue(it.ip) })
    }

    fun mergeDevices(routerDevices: List<LanDevice>, localDevices: List<LanDevice>): List<LanDevice> {
        val merged = LinkedHashMap<String, LanDevice>()
        for (d in routerDevices) {
            val key = normalizeKey(d)
            merged[key] = d
        }
        for (d in localDevices) {
            val key = normalizeKey(d)
            val existing = merged[key]
            if (existing == null) {
                // Also avoid duplicate IP entries
                val ipMatch = merged.entries.firstOrNull { it.value.ip == d.ip && d.ip.isNotEmpty() }
                if (ipMatch != null) {
                    val prev = ipMatch.value
                    merged[ipMatch.key] = prev.copy(
                        isOnline = prev.isOnline || d.isOnline,
                        mac = if (prev.mac.startsWith("IP-") && MAC_REGEX.matches(d.mac)) d.mac else prev.mac,
                        name = if (prev.name.isBlank()) d.name else prev.name
                    )
                } else {
                    merged[key] = d
                }
            } else {
                merged[key] = existing.copy(
                    isOnline = existing.isOnline || d.isOnline,
                    name = if (existing.name.isBlank()) d.name else existing.name
                )
            }
        }
        return merged.values.sortedWith(compareByDescending<LanDevice> { it.isOnline }.thenBy { ipSortValue(it.ip) })
    }

    private fun readArpTable(): List<LanDevice> {
        val arpFile = File("/proc/net/arp")
        if (!arpFile.exists() || !arpFile.canRead()) return emptyList()

        val devices = mutableListOf<LanDevice>()
        try {
            BufferedReader(FileReader(arpFile)).use { reader ->
                reader.readLine() // Skip header
                var line: String? = reader.readLine()
                while (line != null) {
                    val parts = line.trim().split(Regex("\\s+"))
                    if (parts.size >= 4) {
                        val ip = parts[0]
                        val flags = parts[2]
                        val mac = parts[3].uppercase()
                        if (MAC_REGEX.matches(mac) && mac != "00:00:00:00:00:00") {
                            val online = flags != "0x0"
                            devices.add(
                                LanDevice(
                                    ip = ip,
                                    mac = mac,
                                    name = "",
                                    isOnline = online,
                                    source = "ARP"
                                )
                            )
                        }
                    }
                    line = reader.readLine()
                }
            }
        } catch (_: Exception) {
            // Restricted on newer Android versions; fallback handles it
        }
        return devices
    }

    private suspend fun sweepSubnet(prefix: String): List<String> = coroutineScope {
        // Probe common LAN host range in small parallel batches
        val commonPorts = intArrayOf(80, 443, 53, 8080)
        val targets = (1..254).map { "$prefix$it" }
        targets.chunked(32).flatMap { batch ->
            batch.map { ip ->
                async(Dispatchers.IO) {
                    if (isHostReachable(ip, commonPorts)) ip else null
                }
            }.awaitAll().filterNotNull()
        }
    }

    private fun isHostReachable(ip: String, ports: IntArray): Boolean {
        try {
            val addr = InetAddress.getByName(ip)
            if (addr.isReachable(180)) return true
        } catch (_: Exception) {
        }
        for (port in ports) {
            try {
                Socket().use { socket ->
                    socket.connect(InetSocketAddress(ip, port), 120)
                    return true
                }
            } catch (_: Exception) {
            }
        }
        return false
    }

    private fun resolveHostName(ip: String): String {
        return try {
            val host = InetAddress.getByName(ip).canonicalHostName
            if (host == ip) "" else host
        } catch (_: Exception) {
            ""
        }
    }

    private fun getSubnetPrefix(context: Context): String? {
        val ip = getLocalIpv4(context) ?: return null
        val lastDot = ip.lastIndexOf('.')
        return if (lastDot > 0) ip.substring(0, lastDot + 1) else null
    }

    @Suppress("DEPRECATION")
    fun getLocalIpv4(context: Context): String? {
        try {
            val wifiManager = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            val ipInt = wifiManager.connectionInfo?.ipAddress ?: 0
            if (ipInt != 0) {
                return String.format(
                    "%d.%d.%d.%d",
                    ipInt and 0xff,
                    ipInt shr 8 and 0xff,
                    ipInt shr 16 and 0xff,
                    ipInt shr 24 and 0xff
                )
            }
        } catch (_: Exception) {
        }

        try {
            val interfaces = NetworkInterface.getNetworkInterfaces()
            while (interfaces.hasMoreElements()) {
                val iface = interfaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress && addr.isSiteLocalAddress) {
                        return addr.hostAddress
                    }
                }
            }
        } catch (_: Exception) {
        }
        return null
    }

    private fun getLocalMacFallback(): String {
        return try {
            val iface = NetworkInterface.getByName("wlan0")
            val bytes = iface?.hardwareAddress
            if (bytes != null && bytes.isNotEmpty()) {
                bytes.joinToString(":") { String.format("%02X", it) }
            } else {
                "LOCAL-DEVICE"
            }
        } catch (_: Exception) {
            "LOCAL-DEVICE"
        }
    }

    private fun normalizeKey(device: LanDevice): String {
        return if (device.mac.isNotBlank()) device.mac.uppercase() else device.ip
    }

    private fun ipSortValue(ip: String): Long {
        val parts = ip.split(".")
        if (parts.size != 4) return Long.MAX_VALUE
        return try {
            parts.fold(0L) { acc, s -> (acc shl 8) + s.toLong() }
        } catch (_: Exception) {
            Long.MAX_VALUE
        }
    }
}
