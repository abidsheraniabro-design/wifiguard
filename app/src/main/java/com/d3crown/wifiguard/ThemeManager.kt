package com.d3crown.wifiguard

import android.app.Activity
import androidx.annotation.StyleRes
import com.google.android.material.chip.ChipGroup

enum class AppTheme(val key: String, val displayName: String, @StyleRes val styleRes: Int) {
    BLUE("blue", "Blue", R.style.Theme_WiFiGuard_Blue),
    GREEN("green", "Green", R.style.Theme_WiFiGuard_Green),
    RED("red", "Red", R.style.Theme_WiFiGuard_Red),
    DARK("dark", "Dark Gold", R.style.Theme_WiFiGuard_Dark);

    companion object {
        fun fromKey(key: String?): AppTheme {
            return entries.firstOrNull { it.key.equals(key, ignoreCase = true) } ?: BLUE
        }
    }
}

object ThemeManager {

    fun getCurrentTheme(activity: Activity): AppTheme {
        return AppTheme.fromKey(PrefsManager(activity).themeKey)
    }

    fun applyTheme(activity: Activity) {
        val theme = getCurrentTheme(activity)
        activity.setTheme(theme.styleRes)
    }

    fun setTheme(activity: Activity, theme: AppTheme) {
        val prefs = PrefsManager(activity)
        if (prefs.themeKey != theme.key) {
            prefs.themeKey = theme.key
            activity.recreate()
        }
    }

    fun bindThemeChips(
        activity: Activity,
        chipGroup: ChipGroup,
        blueChipId: Int,
        greenChipId: Int,
        redChipId: Int,
        darkChipId: Int
    ) {
        val current = getCurrentTheme(activity)
        val initialId = when (current) {
            AppTheme.BLUE -> blueChipId
            AppTheme.GREEN -> greenChipId
            AppTheme.RED -> redChipId
            AppTheme.DARK -> darkChipId
        }
        chipGroup.setOnCheckedStateChangeListener(null)
        chipGroup.check(initialId)
        chipGroup.setOnCheckedStateChangeListener { _, checkedIds ->
            val selectedId = checkedIds.firstOrNull() ?: return@setOnCheckedStateChangeListener
            val chosen = when (selectedId) {
                greenChipId -> AppTheme.GREEN
                redChipId -> AppTheme.RED
                darkChipId -> AppTheme.DARK
                else -> AppTheme.BLUE
            }
            if (chosen != current) {
                setTheme(activity, chosen)
            }
        }
    }
}
