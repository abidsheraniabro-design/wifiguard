package com.abidsherani.wifiguard

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import java.io.BufferedReader
import java.io.FileReader
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface

object NetworkScanner {

    suspend fun scanLocalDevices(context: Context): List<DeviceInfo> = withContext(Dispatchers.IO) {
        val byKey = linkedMapOf<String, DeviceInfo>()

        readArpTable().forEach { merge(byKey, it) }
        readIpNeigh().forEach { merge(byKey, it) }

        // Light ping sweep on local /24 to populate ARP (best-effort, quick)
        val localIp = getLocalIpv4()
        if (localIp != null) {
            val prefix = localIp.substringBeforeLast(".")
            val reachable = pingSweep(prefix)
            reachable.forEach { ip ->
                if (!byKey.containsKey(ip)) {
                    merge(byKey, DeviceInfo(name = "LAN Device", ip = ip, mac = "", isOnline = true, source = "LAN"))
                }
            }
            // read ARP again after ping sweep
            readArpTable().forEach { merge(byKey, it) }
        }

        // Mark current device
        val selfIp = localIp ?: ""
        if (selfIp.isNotBlank()) {
            val selfKey = byKey.keys.firstOrNull { it == selfIp } ?: selfIp
            val existing = byKey[selfKey]
            if (existing != null) {
                byKey[selfKey] = existing.copy(name = existing.name.ifBlank { "This Phone" }, isOnline = true)
            } else {
                byKey[selfKey] = DeviceInfo("This Phone", selfIp, getSelfMac(), true, "LAN")
            }
        }

        byKey.values.sortedWith(compareByDescending<DeviceInfo> { it.isOnline }.thenBy { it.ip })
    }

    private fun merge(map: MutableMap<String, DeviceInfo>, device: DeviceInfo) {
        val key = device.normalizedMac().ifBlank { device.ip }
        if (key.isBlank()) return
        val existing = map[key]
        if (existing == null) {
            map[key] = device
        } else {
            map[key] = existing.copy(
                name = if (existing.name.isBlank() || existing.name == "LAN Device") device.name.ifBlank { existing.name } else existing.name,
                ip = if (existing.ip.isBlank()) device.ip else existing.ip,
                mac = if (existing.mac.isBlank()) device.mac else existing.mac,
                isOnline = existing.isOnline || device.isOnline,
                source = existing.source
            )
        }
    }

    private fun readArpTable(): List<DeviceInfo> {
        val out = mutableListOf<DeviceInfo>()
        try {
            BufferedReader(FileReader("/proc/net/arp")).use { br ->
                val lines = br.readLines()
                // Skip header
                for (line in lines.drop(1)) {
                    val parts = line.trim().split(Regex("\\s+"))
                    if (parts.size < 6) continue
                    val ip = parts[0]
                    val flags = parts[2]
                    val mac = parts[3]
                    if (mac == "00:00:00:00:00:00") continue
                    if (!looksLikeIpv4(ip)) continue
                    val online = flags != "0x0"
                    out.add(DeviceInfo(name = "", ip = ip, mac = mac, isOnline = online, source = "ARP"))
                }
            }
        } catch (_: Throwable) {
        }
        return out
    }

    private fun readIpNeigh(): List<DeviceInfo> {
        val out = mutableListOf<DeviceInfo>()
        try {
            val proc = Runtime.getRuntime().exec(arrayOf("sh", "-c", "ip neigh show 2>/dev/null"))
            val text = proc.inputStream.bufferedReader().readText()
            proc.waitFor()
            for (line in text.lines()) {
                val parts = line.trim().split(Regex("\\s+"))
                if (parts.isEmpty()) continue
                val ip = parts.firstOrNull { looksLikeIpv4(it) } ?: continue
                val macIndex = parts.indexOf("lladdr")
                val mac = if (macIndex >= 0 && macIndex + 1 < parts.size) parts[macIndex + 1] else ""
                if (mac.isBlank() || mac == "00:00:00:00:00:00") continue
                val online = line.contains("REACHABLE") || line.contains("STALE") || line.contains("DELAY") || line.contains("PROBE")
                out.add(DeviceInfo(name = "", ip = ip, mac = mac, isOnline = online, source = "ARP"))
            }
        } catch (_: Throwable) {
        }
        return out
    }

    private suspend fun pingSweep(prefix: String): List<String> = coroutineScope {
        val self = getLocalIpv4()
        val targets = (1..254).map { "$prefix.$it" }.filter { it != self }
        // Limit concurrency by chunking
        val reachable = mutableListOf<String>()
        val chunks = targets.chunked(64)
        for (chunk in chunks) {
            val results = chunk.map { ip ->
                async(Dispatchers.IO) {
                    try {
                        val addr = InetAddress.getByName(ip)
                        if (addr.isReachable(250)) ip else null
                    } catch (_: Throwable) {
                        null
                    }
                }
            }.awaitAll().filterNotNull()
            reachable.addAll(results)
        }
        reachable
    }

    fun getLocalIpv4(): String? {
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return null
            for (intf in interfaces) {
                if (!intf.isUp || intf.isLoopback) continue
                for (addr in intf.inetAddresses) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val host = addr.hostAddress ?: continue
                        if (host.startsWith("192.") || host.startsWith("10.") || host.startsWith("172.")) {
                            return host
                        }
                    }
                }
            }
        } catch (_: Throwable) {
        }
        return null
    }

    private fun getSelfMac(): String {
        return try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return ""
            for (intf in interfaces) {
                if (!intf.isUp || intf.isLoopback) continue
                val mac = intf.hardwareAddress ?: continue
                if (mac.isNotEmpty()) {
                    return mac.joinToString(":") { "%02x".format(it) }
                }
            }
            ""
        } catch (_: Throwable) {
            ""
        }
    }

    fun isWifiConnected(context: Context): Boolean {
        return try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
        } catch (_: Throwable) {
            false
        }
    }

    private fun looksLikeIpv4(s: String): Boolean =
        Regex("^((25[0-5]|2[0-4]\\d|[01]?\\d\\d?)\\.){3}(25[0-5]|2[0-4]\\d|[01]?\\d\\d?)$").matches(s.trim())
}
