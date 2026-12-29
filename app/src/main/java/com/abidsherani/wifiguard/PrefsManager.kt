package com.abidsherani.wifiguard

import android.content.Context
import android.content.SharedPreferences

class PrefsManager(context: Context) {

    private val prefs: SharedPreferences =
        context.getSharedPreferences("wifi_guard_prefs", Context.MODE_PRIVATE)

    fun saveCredentials(ip: String, username: String, password: String, remember: Boolean) {
        prefs.edit()
            .putString(KEY_IP, ip)
            .putString(KEY_USERNAME, username)
            .putString(KEY_PASSWORD, password)
            .putBoolean(KEY_REMEMBER, remember)
            .apply()
    }

    fun getIp(): String = prefs.getString(KEY_IP, "192.168.1.1") ?: "192.168.1.1"
    fun getUsername(): String = prefs.getString(KEY_USERNAME, "") ?: ""
    fun getPassword(): String = prefs.getString(KEY_PASSWORD, "") ?: ""
    fun isRememberEnabled(): Boolean = prefs.getBoolean(KEY_REMEMBER, true)

    fun clearCredentials() {
        prefs.edit()
            .remove(KEY_USERNAME)
            .remove(KEY_PASSWORD)
            .putBoolean(KEY_REMEMBER, false)
            .apply()
    }

    fun setTheme(themeName: String) {
        prefs.edit().putString(KEY_THEME, themeName).apply()
    }

    fun getTheme(): String = prefs.getString(KEY_THEME, AppTheme.BLUE.name) ?: AppTheme.BLUE.name

    fun setBundleName(name: String) {
        prefs.edit().putString(KEY_BUNDLE, name).apply()
    }

    fun getBundleName(): String = prefs.getString(KEY_BUNDLE, "") ?: ""

    fun getKnownMacs(): MutableSet<String> {
        return prefs.getStringSet(KEY_KNOWN_MACS, emptySet())?.toMutableSet() ?: mutableSetOf()
    }

    fun addKnownMacs(macs: Collection<String>) {
        val current = getKnownMacs()
        val cleaned = macs.map { normalizeMac(it) }.filter { it.isNotBlank() }
        current.addAll(cleaned)
        prefs.edit().putStringSet(KEY_KNOWN_MACS, current).apply()
    }

    fun setKnownMacs(macs: Collection<String>) {
        val cleaned = macs.map { normalizeMac(it) }.filter { it.isNotBlank() }.toSet()
        prefs.edit().putStringSet(KEY_KNOWN_MACS, cleaned).apply()
    }

    fun isMonitoringEnabled(): Boolean = prefs.getBoolean(KEY_MONITORING, false)

    fun setMonitoringEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_MONITORING, enabled).apply()
    }

    fun setQuickNote(note: String) {
        prefs.edit().putString(KEY_QUICK_NOTE, note).apply()
    }

    fun getQuickNote(): String = prefs.getString(KEY_QUICK_NOTE, "") ?: ""

    fun setLastScanSummary(summary: String) {
        prefs.edit().putString(KEY_LAST_SCAN, summary).apply()
    }

    fun getLastScanSummary(): String = prefs.getString(KEY_LAST_SCAN, "") ?: ""

    companion object {
        private const val KEY_IP = "modem_ip"
        private const val KEY_USERNAME = "username"
        private const val KEY_PASSWORD = "password"
        private const val KEY_REMEMBER = "remember"
        private const val KEY_THEME = "theme"
        private const val KEY_BUNDLE = "bundle_name"
        private const val KEY_KNOWN_MACS = "known_macs"
        private const val KEY_MONITORING = "monitoring_enabled"
        private const val KEY_QUICK_NOTE = "quick_note"
        private const val KEY_LAST_SCAN = "last_scan_summary"

        fun normalizeMac(mac: String): String {
            return mac.trim().lowercase().replace("-", ":")
        }
    }
}
