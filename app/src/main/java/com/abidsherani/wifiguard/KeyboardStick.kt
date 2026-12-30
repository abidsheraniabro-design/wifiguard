package com.abidsherani.wifiguard

import android.app.Activity
import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding

/**
 * Keeps the bottom sticky pill input bar directly above the soft keyboard
 * using WindowInsetsCompat.Type.ime() alongside systemBars() insets.
 */
object KeyboardStick {

    fun attach(activity: Activity, rootView: View, bottomBar: View, topHeader: View? = null) {
        WindowCompat.setDecorFitsSystemWindows(activity.window, false)

        val baseBottomPadding = bottomBar.paddingBottom
        val baseTopPadding = topHeader?.paddingTop ?: 0

        ViewCompat.setOnApplyWindowInsetsListener(rootView) { _, insets ->
            val sysBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val bottomOffset = maxOf(sysBars.bottom, ime.bottom)

            topHeader?.updatePadding(top = baseTopPadding + sysBars.top)
            bottomBar.updatePadding(bottom = baseBottomPadding + bottomOffset)
            insets
        }

        ViewCompat.requestApplyInsets(rootView)
    }
}
