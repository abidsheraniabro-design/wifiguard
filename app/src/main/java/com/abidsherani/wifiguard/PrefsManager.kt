package com.abidsherani.wifiguard

import android.content.Context
import android.content.SharedPreferences

class PrefsManager(context: Context) {

    private val prefs: SharedPreferences =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    var modemIp: String
        get() = prefs.getString(KEY_MODEM_IP, DEFAULT_MODEM_IP)
            ?.trim()
            ?.ifEmpty { DEFAULT_MODEM_IP }
            ?: DEFAULT_MODEM_IP
        set(value) {
            prefs.edit().putString(KEY_MODEM_IP, value.trim().ifEmpty { DEFAULT_MODEM_IP }).apply()
        }

    var rememberCredentials: Boolean
        get() = prefs.getBoolean(KEY_REMEMBER, true)
        set(value) {
            prefs.edit().putBoolean(KEY_REMEMBER, value).apply()
            if (!value) {
                prefs.edit().remove(KEY_USERNAME).remove(KEY_PASSWORD).apply()
            }
        }

    var username: String
        get() = if (rememberCredentials) prefs.getString(KEY_USERNAME, "") ?: "" else ""
        set(value) {
            if (rememberCredentials) {
                prefs.edit().putString(KEY_USERNAME, value).apply()
            } else {
                prefs.edit().remove(KEY_USERNAME).apply()
            }
        }

    var password: String
        get() = if (rememberCredentials) prefs.getString(KEY_PASSWORD, "") ?: "" else ""
        set(value) {
            if (rememberCredentials) {
                prefs.edit().putString(KEY_PASSWORD, value).apply()
            } else {
                prefs.edit().remove(KEY_PASSWORD).apply()
            }
        }

    fun saveCredentials(ip: String, user: String, pass: String, remember: Boolean) {
        modemIp = ip
        rememberCredentials = remember
        if (remember) {
            prefs.edit()
                .putString(KEY_USERNAME, user)
                .putString(KEY_PASSWORD, pass)
                .apply()
        } else {
            prefs.edit()
                .remove(KEY_USERNAME)
                .remove(KEY_PASSWORD)
                .apply()
        }
    }

    var themeKey: String
        get() = prefs.getString(KEY_THEME, AppTheme.BLUE.key) ?: AppTheme.BLUE.key
        set(value) {
            prefs.edit().putString(KEY_THEME, value).apply()
        }

    var bundleName: String
        get() = prefs.getString(KEY_BUNDLE_NAME, "") ?: ""
        set(value) {
            prefs.edit().putString(KEY_BUNDLE_NAME, value.trim()).apply()
        }

    var quickNote: String
        get() = prefs.getString(KEY_QUICK_NOTE, "") ?: ""
        set(value) {
            prefs.edit().putString(KEY_QUICK_NOTE, value.trim()).apply()
        }

    var monitorEnabled: Boolean
        get() = prefs.getBoolean(KEY_MONITOR_ENABLED, false)
        set(value) {
            prefs.edit().putBoolean(KEY_MONITOR_ENABLED, value).apply()
        }

    fun getKnownMacs(): Set<String> {
        return prefs.getStringSet(KEY_KNOWN_MACS, emptySet())
            ?.map { it.uppercase() }
            ?.toSet()
            ?: emptySet()
    }

    fun addKnownMacs(macs: Collection<String>) {
        if (macs.isEmpty()) return
        val updated = getKnownMacs().toMutableSet()
        macs.forEach { mac ->
            val clean = mac.trim().uppercase()
            if (clean.isNotEmpty() && clean != "00:00:00:00:00:00") {
                updated.add(clean)
            }
        }
        prefs.edit().putStringSet(KEY_KNOWN_MACS, updated).apply()
    }

    fun isMacBlocked(mac: String): Boolean {
        val clean = mac.trim().uppercase()
        return getBlockedMap().containsKey(clean)
    }

    fun getBlockLabel(mac: String): String? {
        return getBlockedMap()[mac.trim().uppercase()]
    }

    fun setMacBlockState(mac: String, blockLabel: String?) {
        val clean = mac.trim().uppercase()
        if (clean.isEmpty()) return
        val entries = getBlockedMap().toMutableMap()
        if (blockLabel.isNullOrBlank()) {
            entries.remove(clean)
        } else {
            entries[clean] = blockLabel
        }
        val serialized = entries.entries.map { "${it.key}=${it.value}" }.toSet()
        prefs.edit().putStringSet(KEY_BLOCKED_MACS, serialized).apply()
    }

    private fun getBlockedMap(): Map<String, String> {
        val raw = prefs.getStringSet(KEY_BLOCKED_MACS, emptySet()) ?: emptySet()
        val result = mutableMapOf<String, String>()
        for (entry in raw) {
            val idx = entry.indexOf('=')
            if (idx > 0) {
                result[entry.substring(0, idx).uppercase()] = entry.substring(idx + 1)
            }
        }
        return result
    }

    var baselineRxBytes: Long
        get() = prefs.getLong(KEY_BASELINE_RX, 0L)
        set(value) {
            prefs.edit().putLong(KEY_BASELINE_RX, value).apply()
        }

    var baselineTxBytes: Long
        get() = prefs.getLong(KEY_BASELINE_TX, 0L)
        set(value) {
            prefs.edit().putLong(KEY_BASELINE_TX, value).apply()
        }

    companion object {
        const val DEFAULT_MODEM_IP = "192.168.1.1"
        private const val PREFS_NAME = "wifi_guard_prefs"
        private const val KEY_MODEM_IP = "modem_ip"
        private const val KEY_USERNAME = "username"
        private const val KEY_PASSWORD = "password"
        private const val KEY_REMEMBER = "remember_creds"
        private const val KEY_THEME = "app_theme"
        private const val KEY_BUNDLE_NAME = "bundle_name"
        private const val KEY_QUICK_NOTE = "quick_note"
        private const val KEY_MONITOR_ENABLED = "monitor_enabled"
        private const val KEY_KNOWN_MACS = "known_macs"
        private const val KEY_BLOCKED_MACS = "blocked_macs"
        private const val KEY_BASELINE_RX = "baseline_rx_bytes"
        private const val KEY_BASELINE_TX = "baseline_tx_bytes"
    }
}
