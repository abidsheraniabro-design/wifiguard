package com.abidsherani.wifiguard

import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.FormBody
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import org.jsoup.Jsoup
import org.jsoup.nodes.Document
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

class RouterClient(rawHost: String) {

    data class LoginResult(val success: Boolean, val message: String)
    data class ActionResult(val success: Boolean, val message: String)

    private val baseUrl: String = normalizeBaseUrl(rawHost)

    private val cookieStore = ConcurrentHashMap<String, MutableList<Cookie>>()

    private val client: OkHttpClient = OkHttpClient.Builder()
        .cookieJar(object : CookieJar {
            override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
                val key = url.host
                val existing = cookieStore.getOrPut(key) { mutableListOf() }
                cookies.forEach { newCookie ->
                    existing.removeAll { it.name == newCookie.name }
                    existing.add(newCookie)
                }
            }

            override fun loadForRequest(url: HttpUrl): List<Cookie> {
                val now = System.currentTimeMillis()
                val list = cookieStore[url.host] ?: return emptyList()
                list.removeAll { it.expiresAt < now }
                return list
            }
        })
        .followRedirects(true)
        .followSslRedirects(true)
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .writeTimeout(10, TimeUnit.SECONDS)
        .build()

    private var lastLoginUser: String = ""
    private var lastLoginPass: String = ""
    private var loggedIn: Boolean = false

    suspend fun login(username: String, password: String): LoginResult = withContext(Dispatchers.IO) {
        lastLoginUser = username
        lastLoginPass = password
        cookieStore.clear()

        val attempts = listOf(
            suspend { loginZte(username, password) },
            suspend { loginHuaweiLike(username, password) },
            suspend { loginGenericForm(username, password) },
            suspend { loginBasicAuthProbe(username, password) }
        )

        for (attempt in attempts) {
            try {
                val result = attempt()
                if (result.success) {
                    loggedIn = true
                    return@withContext result
                }
            } catch (_: Throwable) {
                // try next
            }
        }

        // Even if direct login not confirmed, we can still try fetching pages; some routers don't need auth on LAN.
        val probe = try { fetchLanDevicesInternal() } catch (_: Throwable) { emptyList() }
        if (probe.isNotEmpty()) {
            loggedIn = true
            return@withContext LoginResult(true, "Connected (router pages accessible on LAN).")
        }

        LoginResult(false, "Direct login not confirmed. Use Web Admin fallback.")
    }

    private fun loginZte(username: String, password: String): LoginResult {
        // Common ZTE: GET / for token, POST /login.gch
        val home = get("$baseUrl/") ?: get("$baseUrl/login.gch")
        val token = home?.let { extractHiddenInput(it, "Frm_Logintoken") }
            ?: home?.let { extractJsVar(it, "logintoken") }
            ?: ""

        val formBuilder = FormBody.Builder()
            .add("Username", username)
            .add("Password", password)
            .add("action", "login")
        if (token.isNotBlank()) formBuilder.add("Frm_Logintoken", token)

        val response = post("$baseUrl/login.gch", formBuilder.build())
        val body = response?.body ?: ""
        val ok = response != null && !looksLikeLoginPage(body) && (response.code in 200..399)
        return if (ok) {
            LoginResult(true, "Logged in to ZTE/router (login.gch).")
        } else {
            // Try another ZTE style
            val form2 = FormBody.Builder()
                .add("frashnum", "")
                .add("Frm_Logintoken", token)
                .add("Username", username)
                .add("Password", sha256(password))
                .add("action", "login")
                .build()
            val r2 = post("$baseUrl/login.gch", form2)
            val b2 = r2?.body ?: ""
            val ok2 = r2 != null && !looksLikeLoginPage(b2) && (r2.code in 200..399)
            if (ok2) LoginResult(true, "Logged in to ZTE/router (hashed).") else LoginResult(false, "ZTE login failed")
        }
    }

    private fun loginHuaweiLike(username: String, password: String): LoginResult {
        // Generic Huawei-ish / userlogin.cgi style attempts
        val candidates = listOf(
            "$baseUrl/userlogin.cgi",
            "$baseUrl/login.cgi",
            "$baseUrl/goform/goform_set_cmd_process"
        )
        for (url in candidates) {
            try {
                val form = FormBody.Builder()
                    .add("Username", username)
                    .add("Password", password)
                    .add("username", username)
                    .add("password", password)
                    .build()
                val r = post(url, form)
                val body = r?.body ?: ""
                if (r != null && r.code in 200..399 && !looksLikeLoginPage(body)) {
                    return LoginResult(true, "Logged in via $url")
                }
            } catch (_: Throwable) {
            }
        }
        return LoginResult(false, "Huawei/generic CGI login failed")
    }

    private fun loginGenericForm(username: String, password: String): LoginResult {
        val loginPages = listOf("/", "/login.html", "/index.html", "/admin/login.asp", "/cgi-bin/luci")
        for (page in loginPages) {
            val docStr = get("$baseUrl$page") ?: continue
            val doc = Jsoup.parse(docStr, "$baseUrl$page")
            val form = doc.select("form").firstOrNull() ?: continue
            val action = form.attr("action").ifBlank { page }
            val method = form.attr("method").ifBlank { "post" }.lowercase()
            val actionUrl = resolveUrl(action)

            val formBuilder = FormBody.Builder()
            var hasUser = false
            var hasPass = false
            for (el in form.select("input")) {
                val name = el.attr("name")
                if (name.isBlank()) continue
                val type = el.attr("type").lowercase()
                val value = el.attr("value")
                when {
                    type == "password" || name.contains("pass", true) || name.contains("pwd", true) -> {
                        formBuilder.add(name, password)
                        hasPass = true
                    }
                    name.contains("user", true) || name.contains("name", true) || name.contains("account", true) -> {
                        formBuilder.add(name, username)
                        hasUser = true
                    }
                    type == "hidden" || type == "submit" || type == "text" -> {
                        formBuilder.add(name, value)
                    }
                }
            }
            // Ensure credentials included even if names were unusual
            if (!hasUser) formBuilder.add("username", username)
            if (!hasPass) formBuilder.add("password", password)

            val r = if (method == "get") {
                getWithQuery(actionUrl, username, password)
            } else {
                post(actionUrl, formBuilder.build())
            }
            val body = r?.body ?: ""
            if (r != null && r.code in 200..399 && !looksLikeLoginPage(body)) {
                return LoginResult(true, "Logged in via form $actionUrl")
            }
        }
        return LoginResult(false, "Generic form login failed")
    }

    private fun loginBasicAuthProbe(username: String, password: String): LoginResult {
        val cred = Base64.encodeToString("$username:$password".toByteArray(), Base64.NO_WRAP)
        val req = Request.Builder()
            .url("$baseUrl/")
            .header("Authorization", "Basic $cred")
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            return if (resp.isSuccessful && !looksLikeLoginPage(body)) {
                LoginResult(true, "Connected with HTTP Basic auth.")
            } else {
                LoginResult(false, "Basic auth failed")
            }
        }
    }

    suspend fun fetchLanDevices(): List<DeviceInfo> = withContext(Dispatchers.IO) {
        ensureSession()
        fetchLanDevicesInternal()
    }

    private fun fetchLanDevicesInternal(): List<DeviceInfo> {
        val devices = linkedMapOf<String, DeviceInfo>()

        val pageCandidates = listOf(
            "$baseUrl/",
            "$baseUrl/status.html",
            "$baseUrl/html/status/deviceinfo.html",
            "$baseUrl/html/home/home.html",
            "$baseUrl/cgi-bin/luci/admin/status/overview",
            "$baseUrl/client_list.html",
            "$baseUrl/dhcpinfo.html",
            "$baseUrl/lan_dhcp_clients.cgi",
            "$baseUrl/html/bbsp/common/dhcpinfo.asp",
            "$baseUrl/html/bbsp/common/GetLanDhcpClientInfo.asp"
        )

        for (url in pageCandidates) {
            val body = get(url) ?: continue
            parseDevicesFromHtml(url, body).forEach { mergeDevice(devices, it) }
            parseDevicesFromScript(body).forEach { mergeDevice(devices, it) }
        }

        // Common ZTE JSON-ish endpoints
        val jsonish = listOf(
            "$baseUrl/cgi-bin/luci/admin/status/dhcplease_status",
            "$baseUrl/cgi-bin/luci/admin/network/iface_status/lan"
        )
        for (url in jsonish) {
            val body = get(url) ?: continue
            parseDevicesFromScript(body).forEach { mergeDevice(devices, it) }
        }

        return devices.values.sortedWith(compareByDescending<DeviceInfo> { it.isOnline }.thenBy { it.ip })
    }

    private fun mergeDevice(map: MutableMap<String, DeviceInfo>, device: DeviceInfo) {
        val key = device.normalizedMac().ifBlank { device.ip }
        if (key.isBlank()) return
        val existing = map[key]
        if (existing == null) {
            map[key] = device
        } else {
            map[key] = existing.copy(
                name = if (existing.name.isBlank() || existing.name == "-") device.name else existing.name,
                ip = if (existing.ip.isBlank()) device.ip else existing.ip,
                mac = if (existing.mac.isBlank()) device.mac else existing.mac,
                isOnline = existing.isOnline || device.isOnline,
                source = existing.source
            )
        }
    }

    private fun parseDevicesFromHtml(base: String, html: String): List<DeviceInfo> {
        val out = mutableListOf<DeviceInfo>()
        val doc: Document = Jsoup.parse(html, base)
        val tables = doc.select("table")
        for (table in tables) {
            val headers = table.select("th").map { it.text().lowercase() }
            val rows = table.select("tr")
            for (row in rows) {
                val cells = row.select("td")
                if (cells.isEmpty()) continue
                val texts = cells.map { it.text().trim() }
                val joined = texts.joinToString(" ").lowercase()
                val mac = texts.firstOrNull { looksLikeMac(it) } ?: extractMac(joined)
                val ip = texts.firstOrNull { looksLikeIpv4(it) } ?: extractIpv4(joined)
                if (mac.isBlank() && ip.isBlank()) continue

                val name = guessName(texts, headers, ip, mac)
                val online = when {
                    joined.contains("offline") || joined.contains("inactive") -> false
                    joined.contains("online") || joined.contains("active") || joined.contains("connected") -> true
                    else -> ip.isNotBlank() // if listed in DHCP/ARP table, usually active/recent
                }
                out.add(DeviceInfo(name = name, ip = ip, mac = mac, isOnline = online, source = "Router"))
            }
        }
        return out
    }

    private fun guessName(cells: List<String>, headers: List<String>, ip: String, mac: String): String {
        // Try to map by header
        if (headers.isNotEmpty()) {
            val nameIdx = headers.indexOfFirst { it.contains("name") || it.contains("host") || it.contains("device") }
            if (nameIdx >= 0 && nameIdx < cells.size) {
                val v = cells[nameIdx].trim()
                if (v.isNotBlank() && v != ip && !looksLikeMac(v)) return v
            }
        }
        // Fallback: first non-ip/non-mac cell
        return cells.firstOrNull { v ->
            val t = v.trim()
            t.isNotBlank() && t != ip && !looksLikeMac(t) && !looksLikeIpv4(t) && t.length <= 40
        } ?: ""
    }

    private fun parseDevicesFromScript(body: String): List<DeviceInfo> {
        val out = mutableListOf<DeviceInfo>()
        // Extract chunks that contain an IP and/or MAC
        val macRegex = Regex("([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}")
        val ipRegex = Regex("\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b")

        // Common JS object patterns: {ip:"192.168.1.2", mac:"aa:bb:..."}
        val objectRegex = Regex("\\{[^{}]{0,300}\\}", RegexOption.DOT_MATCHES_ALL)
        for (m in objectRegex.findAll(body)) {
            val chunk = m.value
            val mac = macRegex.find(chunk)?.value ?: ""
            val ip = ipRegex.find(chunk)?.value ?: ""
            if (mac.isBlank() && ip.isBlank()) continue
            if (ip.startsWith("127.") || ip == "0.0.0.0") continue
            val name = Regex("(?:hostname|name|devname|host)\\s*[:=]\\s*['\"]([^'\"]{1,40})['\"]", RegexOption.IGNORE_CASE)
                .find(chunk)?.groupValues?.getOrNull(1) ?: ""
            val online = !chunk.contains("offline", true) && !chunk.contains("inactive", true)
            out.add(DeviceInfo(name = name, ip = ip, mac = mac, isOnline = online, source = "Router"))
        }

        // Line-based fallback
        for (line in body.lines()) {
            val mac = macRegex.find(line)?.value ?: continue
            val ip = ipRegex.find(line)?.value ?: ""
            if (ip.startsWith("127.")) continue
            out.add(DeviceInfo(name = "", ip = ip, mac = mac, isOnline = !line.contains("offline", true), source = "Router"))
        }
        return out
    }

    suspend fun blockDevice(device: DeviceInfo, mode: BlockMode): ActionResult = withContext(Dispatchers.IO) {
        ensureSession()
        val mac = device.normalizedMac()
        val ip = device.ip
        if (mac.isBlank() && ip.isBlank()) return@withContext ActionResult(false, "Device has no MAC/IP to block.")

        // Try common ZTE/Huawei/OpenWRT style endpoints. We attempt a few safe, common patterns.
        val attempts = mutableListOf<Pair<String, FormBody>>()

        // ZTE style (MAC filter / firewall)
        attempts += "$baseUrl/goform/goform_set_cmd_process" to FormBody.Builder()
            .add("isTest", "false")
            .add("goformId", when (mode) {
                BlockMode.INTERNET -> "URL_FILTER_ADD"
                BlockMode.WIFI -> "WLAN_MAC_FILTER"
                BlockMode.MAC -> "MAC_FILTER"
                BlockMode.UNBLOCK -> "URL_FILTER_DEL"
            })
            .add("mac", mac)
            .add("ip", ip)
            .add("action", if (mode == BlockMode.UNBLOCK) "del" else "add")
            .build()

        // Generic firewall/macfilter
        attempts += "$baseUrl/apply.cgi" to FormBody.Builder()
            .add("submit_button", "mac_filter")
            .add("action", "Apply")
            .add("maclist", mac)
            .add("mac", mac)
            .add("ip", ip)
            .build()

        // Huawei-like
        attempts += "$baseUrl/api/ntwk/macfilter" to FormBody.Builder()
            .add("MacAddress", mac)
            .add("Status", if (mode == BlockMode.UNBLOCK) "0" else "1")
            .build()

        for ((url, body) in attempts) {
            try {
                val r = post(url, body)
                val text = (r?.body ?: "").lowercase()
                if (r != null && r.code in 200..399) {
                    // Heuristic: many routers return {"result":"success"} or similar; accept 2xx as attempted.
                    val looksOk = text.contains("success") || text.contains("ok") || text.contains("true") || r.code == 200
                    if (looksOk) {
                        return@withContext ActionResult(
                            true,
                            "Command sent to router (${mode.label}). If it didn't apply, use Web Admin fallback."
                        )
                    }
                }
            } catch (_: Throwable) {
            }
        }

        // Last resort: return actionable failure so UI can open Web Admin
        ActionResult(false, "Router did not accept direct ${mode.label} command. Open Web Admin fallback to apply it.")
    }

    suspend fun fetchWanUsage(): String = withContext(Dispatchers.IO) {
        ensureSession()
        val pages = listOf(
            "$baseUrl/getpage.gch?pid=1002&nextpage=IPv46_status_wan2_if_t.gch",
            "$baseUrl/html/status/waninfo.html",
            "$baseUrl/api/monitoring/traffic-statistics"
        )
        for (url in pages) {
            val body = get(url) ?: continue
            val doc = Jsoup.parse(body)
            val text = doc.text().replace("\\s+".toRegex(), " ").trim()
            if (text.length > 20) {
                return@withContext text.take(240)
            }
        }
        "WAN usage info not available from router."
    }

    private suspend fun ensureSession() {
        if (!loggedIn && lastLoginUser.isNotBlank()) {
            try {
                login(lastLoginUser, lastLoginPass)
            } catch (_: Throwable) {
            }
        }
    }

    private fun looksLikeLoginPage(body: String): Boolean {
        val b = body.lowercase()
        return (b.contains("password") && (b.contains("login") || b.contains("username") || b.contains("frm_logintoken")))
                || b.contains("name=\"username\"") && b.contains("name=\"password\"")
    }

    private fun extractHiddenInput(html: String, name: String): String? {
        val doc = Jsoup.parse(html)
        val el = doc.select("input[name=$name]").firstOrNull() ?: return null
        val v = el.attr("value")
        return v.ifBlank { null }
    }

    private fun extractJsVar(html: String, varName: String): String? {
        val regex = Regex("""$varName\s*[:=]\s*["']([^"']+)["']""", RegexOption.IGNORE_CASE)
        return regex.find(html)?.groupValues?.getOrNull(1)
    }

    private fun sha256(input: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        val bytes = md.digest(input.toByteArray())
        return bytes.joinToString("") { "%02x".format(it) }
    }

    private fun get(url: String): String? {
        return try {
            val req = Request.Builder().url(url).get()
                .header("User-Agent", UA)
                .build()
            client.newCall(req).execute().use { resp ->
                val body = resp.body?.string()
                if (resp.isSuccessful || resp.code in 300..399) body else body
            }
        } catch (_: Throwable) {
            null
        }
    }

    private data class HttpResp(val code: Int, val body: String)

    private fun post(url: String, form: FormBody): HttpResp? {
        return try {
            val req = Request.Builder().url(url).post(form)
                .header("User-Agent", UA)
                .header("Origin", baseUrl)
                .header("Referer", "$baseUrl/")
                .build()
            client.newCall(req).execute().use { resp ->
                HttpResp(resp.code, resp.body?.string().orEmpty())
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun getWithQuery(url: String, username: String, password: String): HttpResp? {
        return try {
            val sep = if (url.contains("?")) "&" else "?"
            val full = "$url${sep}username=$username&password=$password"
            val req = Request.Builder().url(full).get().header("User-Agent", UA).build()
            client.newCall(req).execute().use { resp ->
                HttpResp(resp.code, resp.body?.string().orEmpty())
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun resolveUrl(action: String): String {
        if (action.startsWith("http://") || action.startsWith("https://")) return action
        if (action.startsWith("/")) return "$baseUrl$action"
        return "$baseUrl/$action"
    }

    private fun looksLikeMac(s: String): Boolean = Regex("^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$").matches(s.trim())
    private fun looksLikeIpv4(s: String): Boolean = Regex("^((25[0-5]|2[0-4]\\d|[01]?\\d\\d?)\\.){3}(25[0-5]|2[0-4]\\d|[01]?\\d\\d?)$").matches(s.trim())
    private fun extractMac(s: String): String = Regex("([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}").find(s)?.value ?: ""
    private fun extractIpv4(s: String): String = Regex("\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b").find(s)?.value ?: ""

    companion object {
        private const val UA = "Mozilla/5.0 (Linux; Android 14; WiFiGuard) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Mobile Safari/537.36"

        fun normalizeBaseUrl(raw: String): String {
            var v = raw.trim()
            if (v.isEmpty()) v = "192.168.1.1"
            if (!v.startsWith("http://") && !v.startsWith("https://")) {
                v = "http://$v"
            }
            return v.removeSuffix("/")
        }
    }
}

enum class BlockMode(val label: String) {
    INTERNET("Internet block"),
    WIFI("WiFi/Modem block"),
    MAC("Guest/MAC block"),
    UNBLOCK("Unblock")
}
