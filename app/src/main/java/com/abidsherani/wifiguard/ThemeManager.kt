package com.abidsherani.wifiguard

import android.app.Activity
import androidx.annotation.StyleRes

enum class AppTheme(@StyleRes val styleRes: Int) {
    BLUE(R.style.Theme_WifiGuard_Blue),
    GREEN(R.style.Theme_WifiGuard_Green),
    RED(R.style.Theme_WifiGuard_Red),
    DARK(R.style.Theme_WifiGuard_DarkGold);

    companion object {
        fun fromName(name: String?): AppTheme {
            return entries.firstOrNull { it.name == name } ?: BLUE
        }
    }
}

object ThemeManager {

    fun applyTheme(activity: Activity) {
        val prefs = PrefsManager(activity)
        val theme = AppTheme.fromName(prefs.getTheme())
        activity.setTheme(theme.styleRes)
    }

    fun getCurrentTheme(activity: Activity): AppTheme {
        val prefs = PrefsManager(activity)
        return AppTheme.fromName(prefs.getTheme())
    }

    fun setTheme(activity: Activity, theme: AppTheme) {
        val prefs = PrefsManager(activity)
        val current = prefs.getTheme()
        if (current == theme.name) return
        prefs.setTheme(theme.name)
        activity.recreate()
    }
}
