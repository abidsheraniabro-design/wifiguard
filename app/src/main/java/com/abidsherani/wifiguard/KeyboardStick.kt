package com.abidsherani.wifiguard

import android.app.Activity
import android.view.View
import android.view.Window
import android.view.WindowManager
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding

/**
 * Edge-to-edge keyboard helper.
 *
 * Keeps the bottom sticky input bar directly above the soft keyboard using
 * WindowInsetsCompat.Type.ime() alongside systemBars() insets.
 */
object KeyboardStick {

    /** Call before setContentView() so the window is ready for edge-to-edge insets. */
    fun prepare(activity: Activity) {
        WindowCompat.setDecorFitsSystemWindows(activity.window, false)
    }

    fun attach(activity: Activity, rootView: View, bottomBar: View, topHeader: View? = null) {
        WindowCompat.setDecorFitsSystemWindows(activity.window, false)

        val baseBottomPadding = bottomBar.paddingBottom
        val baseTopPadding = topHeader?.paddingTop ?: 0
        val baseLeftPadding = rootView.paddingLeft
        val baseRightPadding = rootView.paddingRight

        ViewCompat.setOnApplyWindowInsetsListener(rootView) { _, insets ->
            val sysBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val bottomOffset = maxOf(sysBars.bottom, ime.bottom)

            topHeader?.updatePadding(top = baseTopPadding + sysBars.top)
            bottomBar.updatePadding(bottom = baseBottomPadding + bottomOffset)
            rootView.updatePadding(
                left = baseLeftPadding + sysBars.left,
                right = baseRightPadding + sysBars.right
            )
            insets
        }

        ViewCompat.requestApplyInsets(rootView)
    }

    /**
     * Keeps a BottomSheetDialog clear of the keyboard and system navigation bar.
     * Call from the dialog's onShow listener once its window exists.
     */
    fun applyBottomSheetInsets(contentRoot: View, window: Window?) {
        if (window != null) {
            WindowCompat.setDecorFitsSystemWindows(window, false)
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }

        val baseBottom = contentRoot.paddingBottom
        val baseLeft = contentRoot.paddingLeft
        val baseRight = contentRoot.paddingRight
        ViewCompat.setOnApplyWindowInsetsListener(contentRoot) { view, insets ->
            val sysBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.updatePadding(
                left = baseLeft + sysBars.left,
                right = baseRight + sysBars.right,
                bottom = baseBottom + maxOf(sysBars.bottom, ime.bottom)
            )
            insets
        }
        ViewCompat.requestApplyInsets(contentRoot)
    }
}
