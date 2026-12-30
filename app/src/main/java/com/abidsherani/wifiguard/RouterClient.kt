package com.abidsherani.wifiguard

import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.FormBody
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.jsoup.Jsoup
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

enum class BlockMode(val modeKey: String, val label: String) {
    INTERNET_BLOCK("internet", "Internet Blocked"),
    WIFI_BLOCK("wifi", "WiFi / Modem Blocked"),
    GUEST_MAC_BLOCK("guest", "Guest / MAC Blocked"),
    UNBLOCK("unblock", "Allowed");

    companion object {
        fun fromKey(mode: String): BlockMode {
            return when (mode.trim().lowercase()) {
                "internet", "internet_block", "wan" -> INTERNET_BLOCK
                "wifi", "wifi_block", "wlan", "modem" -> WIFI_BLOCK
                "guest", "mac", "guest_mac", "guest_mac_block" -> GUEST_MAC_BLOCK
                else -> UNBLOCK
            }
        }
    }
}

data class LoginResult(
    val success: Boolean,
    val message: String,
    val routerType: String = "Generic",
    val needsWebFallback: Boolean = false
)

data class BlockResult(
    val routerAccepted: Boolean,
    val message: String
)

data class WanUsageInfo(
    val summary: String,
    val found: Boolean
)

object RouterClient {

    private val cookieStore = ConcurrentHashMap<String, MutableList<Cookie>>()

    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(4, TimeUnit.SECONDS)
            .readTimeout(6, TimeUnit.SECONDS)
            .writeTimeout(5, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .cookieJar(object : CookieJar {
                override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
                    val host = url.host
                    val list = cookieStore.getOrPut(host) { mutableListOf() }
                    synchronized(list) {
                        for (c in cookies) {
                            list.removeAll { it.name == c.name }
                            list.add(c)
                        }
                    }
                }

                override fun loadForRequest(url: HttpUrl): List<Cookie> {
                    val now = System.currentTimeMillis()
                    val list = cookieStore[url.host] ?: return emptyList()
                    synchronized(list) {
                        list.removeAll { it.expiresAt < now }
                        return list.toList()
                    }
                }
            })
            .build()
    }

    @Volatile
    private var lastAuthHeader: String? = null

    @Volatile
    private var lastDetectedType: String = "Generic"

    @Volatile
    private var lastConnectedHost: String = PrefsManager.DEFAULT_MODEM_IP

    fun normalizeBaseUrl(rawHost: String): String {
        val trimmed = rawHost.trim().trimEnd('/')
        if (trimmed.isEmpty()) return "http://192.168.1.1"
        return if (trimmed.startsWith("http://", true) || trimmed.startsWith("https://", true)) {
            trimmed
        } else {
            "http://$trimmed"
        }
    }

    suspend fun login(rawHost: String, username: String, password: String): LoginResult =
        withContext(Dispatchers.IO) {
            val baseUrl = normalizeBaseUrl(rawHost)
            lastConnectedHost = rawHost.trim().ifEmpty { PrefsManager.DEFAULT_MODEM_IP }
            val user = username.trim()
            val pass = password
            lastAuthHeader = null

            val rootHtml = try {
                executeGet(baseUrl)
            } catch (e: Exception) {
                return@withContext LoginResult(
                    success = false,
                    message = "Cannot reach $baseUrl (${e.javaClass.simpleName}). Check WiFi connection or use Web Admin.",
                    needsWebFallback = true
                )
            }

            if (rootHtml == null) {
                return@withContext LoginResult(
                    success = false,
                    message = "Router did not respond at $baseUrl. Try Web Admin fallback.",
                    needsWebFallback = true
                )
            }

            // 1. Detect ZTE (PTCL / ZTE F660 / F670 / H108N / login.gch)
            if (rootHtml.contains("Frm_Logintoken", true) ||
                rootHtml.contains("login.gch", true) ||
                rootHtml.contains("ZTE", true)
            ) {
                lastDetectedType = "ZTE"
                val zteResult = attemptZteLogin(baseUrl, rootHtml, user, pass)
                if (zteResult.success) return@withContext zteResult
            }

            // 2. Detect Huawei (HG8245 / EG8145 / onttoken / hw_token)
            if (rootHtml.contains("onttoken", true) ||
                rootHtml.contains("X_HW_Token", true) ||
                rootHtml.contains("Huawei", true) ||
                rootHtml.contains("asp/GetRandCount.asp", true)
            ) {
                lastDetectedType = "Huawei"
                val huaweiResult = attemptHuaweiLogin(baseUrl, rootHtml, user, pass)
                if (huaweiResult.success) return@withContext huaweiResult
            }

            // 3. Generic Jsoup form login parser
            lastDetectedType = "Generic"
            val formResult = attemptGenericFormLogin(baseUrl, rootHtml, user, pass)
            if (formResult.success) return@withContext formResult

            // 4. HTTP Basic Auth fallback
            val basicToken = "Basic " + Base64.encodeToString("$user:$pass".toByteArray(), Base64.NO_WRAP)
            val basicBody = executeGet(baseUrl, basicToken)
            if (basicBody != null && !looksLikeLoginPage(basicBody)) {
                lastAuthHeader = basicToken
                return@withContext LoginResult(
                    success = true,
                    message = "Connected via HTTP Basic Auth",
                    routerType = "Generic-Basic"
                )
            }

            LoginResult(
                success = false,
                message = "Direct login could not confirm session on $lastDetectedType router. Open Web Admin for universal auto-fill.",
                routerType = lastDetectedType,
                needsWebFallback = true
            )
        }

    private fun attemptZteLogin(baseUrl: String, html: String, user: String, pass: String): LoginResult {
        val doc = Jsoup.parse(html, baseUrl)
        val tokenFromInput = doc.select("input[name=Frm_Logintoken]").attr("value")
        val tokenFromScript = Regex("""Frm_Logintoken['"]?\s*[:=]\s*['"]?(\d+)['"]?""")
            .find(html)?.groupValues?.getOrNull(1)
            ?: Regex("""getObj\("Frm_Logintoken"\)\.value\s*=\s*"([^"]+)"""")
                .find(html)?.groupValues?.getOrNull(1)
            ?: ""
        val token = tokenFromInput.ifEmpty { tokenFromScript }
        val randomNum = (10000000..99999999).random().toString()
        val hashedPass = sha256Hex(pass + randomNum)

        val candidates = listOf(
            FormBody.Builder()
                .add("action", "login")
                .add("Username", user)
                .add("Password", pass)
                .add("Frm_Logintoken", token)
                .add("UserRandomNum", randomNum)
                .build(),
            FormBody.Builder()
                .add("action", "login")
                .add("Username", user)
                .add("Password", hashedPass)
                .add("Frm_Logintoken", token)
                .add("UserRandomNum", randomNum)
                .build(),
            FormBody.Builder()
                .add("frashnum", "")
                .add("action", "login")
                .add("Frm_Logintoken", token)
                .add("Username", user)
                .add("Password", pass)
                .build(),
            FormBody.Builder()
                .add("action", "login")
                .add("Frm_Logintoken", token)
                .add("Frm_Username", user)
                .add("Frm_Password", pass)
                .build()
        )

        val loginUrls = listOf("$baseUrl/login.gch", "$baseUrl/")
        for (url in loginUrls) {
            for (body in candidates) {
                val resp = executePost(url, body, baseUrl) ?: continue
                if (!looksLikeLoginPage(resp) && (resp.contains("logout", true) ||
                        resp.contains("getpage.gch", true) ||
                        resp.contains("frame", true) ||
                        resp.contains("status", true) ||
                        resp.contains("main", true))
                ) {
                    return LoginResult(
                        success = true,
                        message = "Connected to ZTE router ($baseUrl)",
                        routerType = "ZTE"
                    )
                }
            }
        }
        return LoginResult(false, "ZTE token login failed", "ZTE", needsWebFallback = true)
    }

    private fun attemptHuaweiLogin(baseUrl: String, html: String, user: String, pass: String): LoginResult {
        val randToken = executeGet("$baseUrl/asp/GetRandCount.asp")?.trim().orEmpty()
        val doc = Jsoup.parse(html, baseUrl)
        val hiddenToken = doc.select("input[name=x.X_HW_Token], input[name=onttoken]").attr("value")
        val token = randToken.ifEmpty { hiddenToken }
        val encodedPass = Base64.encodeToString(pass.toByteArray(), Base64.NO_WRAP)

        val loginEndpoints = listOf("$baseUrl/login.cgi", "$baseUrl/index/login.cgi")
        val formBody = FormBody.Builder()
            .add("UserName", user)
            .add("PassWord", encodedPass)
            .add("Language", "english")
            .add("x.X_HW_Token", token)
            .build()

        for (endpoint in loginEndpoints) {
            val resp = executePost(endpoint, formBody, baseUrl) ?: continue
            if (!looksLikeLoginPage(resp) || resp.contains("index.asp", true) || resp.contains("mainpage", true)) {
                return LoginResult(
                    success = true,
                    message = "Connected to Huawei router ($baseUrl)",
                    routerType = "Huawei"
                )
            }
        }
        return LoginResult(false, "Huawei login failed", "Huawei", needsWebFallback = true)
    }

    private fun attemptGenericFormLogin(baseUrl: String, html: String, user: String, pass: String): LoginResult {
        val doc = Jsoup.parse(html, baseUrl)
        val form = doc.selectFirst("form:has(input[type=password])") ?: return LoginResult(
            success = false,
            message = "No HTML login form found.",
            needsWebFallback = true
        )

        val actionAttr = form.attr("abs:action").ifBlank { baseUrl }
        val builder = FormBody.Builder()
        var filledUser = false
        var filledPass = false

        for (input in form.select("input[name]")) {
            val name = input.attr("name")
            val type = input.attr("type").lowercase()
            val value = input.attr("value")
            when {
                type == "password" && !filledPass -> {
                    builder.add(name, pass)
                    filledPass = true
                }
                (type == "text" || type == "email" || name.contains("user", true) || name.contains("name", true)) && !filledUser -> {
                    builder.add(name, user)
                    filledUser = true
                }
                type == "hidden" || type == "submit" -> {
                    builder.add(name, value)
                }
            }
        }

        if (!filledPass) return LoginResult(false, "Password field not detected", needsWebFallback = true)

        val resp = executePost(actionAttr, builder.build(), baseUrl)
        return if (resp != null && !looksLikeLoginPage(resp)) {
            LoginResult(true, "Connected to router ($baseUrl)", "Generic")
        } else {
            LoginResult(false, "Generic form login did not open dashboard", "Generic", needsWebFallback = true)
        }
    }

    suspend fun fetchLanDevices(rawHost: String): List<LanDevice> = withContext(Dispatchers.IO) {
        val baseUrl = normalizeBaseUrl(rawHost)
        val paths = listOf(
            "/",
            "/getpage.gch?pid=1002&nextpage=status_lan_info_t.gch",
            "/getpage.gch?pid=1002&nextpage=net_dhcp_dynamic_t.gch",
            "/getpage.gch?pid=1002&nextpage=net_wlan_assoc_t.gch",
            "/html/bbsp/userdevinfo/userdevinfo.asp",
            "/html/bbsp/common/GetLanUserDevInfo.asp",
            "/status_dhcp.asp",
            "/dhcp_clients.asp",
            "/userRpm/AssignedIpAddrListRpm.htm",
            "/cgi-bin/luci/admin/network/dhcp"
        )

        val devices = LinkedHashMap<String, LanDevice>()
        for (path in paths) {
            val html = executeGet("$baseUrl$path") ?: continue
            extractDevicesFromHtml(html).forEach { d ->
                devices.putIfAbsent(d.mac.uppercase(), d)
            }
            if (devices.size >= 2) break
        }
        devices.values.toList()
    }

    suspend fun blockDevice(mac: String, mode: String): BlockResult {
        return blockDevice(lastConnectedHost, mac, "", BlockMode.fromKey(mode))
    }

    suspend fun blockDevice(
        rawHost: String,
        mac: String,
        ip: String,
        mode: BlockMode
    ): BlockResult = withContext(Dispatchers.IO) {
        val baseUrl = normalizeBaseUrl(rawHost)
        val cleanMac = mac.trim().uppercase()
        val encodedMac = URLEncoder.encode(cleanMac, "UTF-8")

        val actionPaths = when (mode) {
            BlockMode.INTERNET_BLOCK -> listOf(
                "/getpage.gch?pid=1002&nextpage=sec_ipfilter_conf_t.gch",
                "/html/bbsp/ipincoming/ipincoming.asp"
            )
            BlockMode.WIFI_BLOCK -> listOf(
                "/getpage.gch?pid=1002&nextpage=net_wlan_macfilter_t.gch",
                "/html/bbsp/wlanmacfilter/wlanmacfilter.asp"
            )
            BlockMode.GUEST_MAC_BLOCK -> listOf(
                "/getpage.gch?pid=1002&nextpage=sec_macfilter_conf_t.gch",
                "/html/bbsp/macfilter/macfilter.asp"
            )
            BlockMode.UNBLOCK -> listOf(
                "/getpage.gch?pid=1002&nextpage=sec_macfilter_conf_t.gch",
                "/html/bbsp/macfilter/macfilter.asp"
            )
        }

        val form = FormBody.Builder()
            .add("IF_ACTION", if (mode == BlockMode.UNBLOCK) "delete" else "new")
            .add("IF_ERRORSTR", "SUCC")
            .add("MacAddr", cleanMac)
            .add("MACAddress", cleanMac)
            .add("SourceMac", cleanMac)
            .add("SrcIPAddr", ip)
            .add("Name", "WiFiGuard_${cleanMac.takeLast(5).replace(":", "")}")
            .add("Enable", if (mode == BlockMode.UNBLOCK) "0" else "1")
            .add("mac", encodedMac)
            .build()

        var accepted = false
        for (path in actionPaths) {
            val resp = executePost("$baseUrl$path", form, baseUrl) ?: continue
            if (!looksLikeLoginPage(resp) && (
                    resp.contains("SUCC", true) ||
                        resp.contains("success", true) ||
                        resp.contains(cleanMac, true)
                    )
            ) {
                accepted = true
                break
            }
        }

        if (accepted) {
            BlockResult(true, "Router accepted: ${mode.label} ($cleanMac)")
        } else {
            BlockResult(
                false,
                "Saved locally as ${mode.label}. Open Web Admin if your modem requires manual confirmation."
            )
        }
    }

    suspend fun fetchWanUsage(rawHost: String): WanUsageInfo = withContext(Dispatchers.IO) {
        val baseUrl = normalizeBaseUrl(rawHost)
        val wanPaths = listOf(
            "/getpage.gch?pid=1002&nextpage=status_wan_if_t.gch",
            "/getpage.gch?pid=1002&nextpage=status_dsl_info_t.gch",
            "/html/bbsp/common/wan_list_info.asp",
            "/status_wan.asp",
            "/stats.asp"
        )

        val rxRegex = Regex("""(?:rx|download|recv|received)[^\d]{0,20}(\d+(?:\.\d+)?\s*(?:GB|MB|KB|Bytes|B))""", RegexOption.IGNORE_CASE)
        val txRegex = Regex("""(?:tx|upload|sent|transmit)[^\d]{0,20}(\d+(?:\.\d+)?\s*(?:GB|MB|KB|Bytes|B))""", RegexOption.IGNORE_CASE)

        for (path in wanPaths) {
            val html = executeGet("$baseUrl$path") ?: continue
            val text = Jsoup.parse(html).text()
            val rx = rxRegex.find(text)?.groupValues?.getOrNull(1)
            val tx = txRegex.find(text)?.groupValues?.getOrNull(1)
            if (rx != null || tx != null) {
                return@withContext WanUsageInfo(
                    summary = "Router WAN • Down: ${rx ?: "—"} | Up: ${tx ?: "—"}",
                    found = true
                )
            }
        }

        WanUsageInfo(
            summary = "Router WAN: Not exposed by this modem (showing phone stats above)",
            found = false
        )
    }

    private fun extractDevicesFromHtml(html: String): List<LanDevice> {
        val doc = Jsoup.parse(html)
        val found = LinkedHashMap<String, LanDevice>()
        val macRegex = Regex("""([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})""")
        val ipRegex = Regex("""\b(\d{1,3}(?:\.\d{1,3}){3})\b""")

        // Strategy 1: Table rows containing both IP and MAC
        for (row in doc.select("tr")) {
            val rowText = row.text()
            val macMatch = macRegex.find(rowText) ?: continue
            val ipMatch = ipRegex.find(rowText) ?: continue
            val mac = macMatch.value.uppercase()
            val ip = ipMatch.value
            if (ip.startsWith("0.") || ip == "255.255.255.255") continue

            val cells = row.select("td").map { it.text().trim() }
            val name = cells.firstOrNull { cell ->
                cell.isNotEmpty() &&
                    !macRegex.containsMatchIn(cell) &&
                    !ipRegex.containsMatchIn(cell) &&
                    cell.length in 2..32 &&
                    !cell.all { it.isDigit() }
            }.orEmpty()

            val offline = rowText.contains("offline", true) || rowText.contains("inactive", true)
            found[mac] = LanDevice(ip = ip, mac = mac, name = name, isOnline = !offline, source = "Router")
        }

        // Strategy 2: Inline script/text lines containing IP and MAC nearby
        if (found.isEmpty()) {
            for (line in html.lines()) {
                val macMatch = macRegex.find(line) ?: continue
                val ipMatch = ipRegex.find(line) ?: continue
                val mac = macMatch.value.uppercase()
                val ip = ipMatch.value
                if (ip.startsWith("0.") || ip == "255.255.255.255") continue
                found.putIfAbsent(
                    mac,
                    LanDevice(ip = ip, mac = mac, name = "", isOnline = true, source = "Router")
                )
            }
        }

        return found.values.toList()
    }

    private fun looksLikeLoginPage(html: String): Boolean {
        val lower = html.lowercase()
        return lower.contains("type=\"password\"") ||
            lower.contains("type='password'") ||
            lower.contains("frm_logintoken") ||
            lower.contains("login_password")
    }

    private fun executeGet(url: String, authHeader: String? = lastAuthHeader): String? {
        return try {
            val reqBuilder = Request.Builder()
                .url(url)
                .header("User-Agent", "Mozilla/5.0 (Linux; Android 14) WiFiGuard/1.0")
            if (!authHeader.isNullOrBlank()) {
                reqBuilder.header("Authorization", authHeader)
            }
            client.newCall(reqBuilder.build()).execute().use { resp ->
                if (resp.isSuccessful || resp.code in 401..403) resp.body?.string() else null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun executePost(url: String, body: FormBody, referer: String): String? {
        return try {
            val reqBuilder = Request.Builder()
                .url(url)
                .post(body)
                .header("User-Agent", "Mozilla/5.0 (Linux; Android 14) WiFiGuard/1.0")
                .header("Referer", referer)
            val auth = lastAuthHeader
            if (!auth.isNullOrBlank()) {
                reqBuilder.header("Authorization", auth)
            }
            client.newCall(reqBuilder.build()).execute().use { resp ->
                if (resp.code in 200..399) resp.body?.string() else null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun sha256Hex(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray())
        return digest.joinToString("") { "%02x".format(it) }
    }
}
