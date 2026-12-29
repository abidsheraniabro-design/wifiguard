package com.abidsherani.wifiguard

import android.view.View
import android.view.ViewGroup
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updateLayoutParams

/**
 * Keeps a bottom sticky bar visible above the keyboard.
 * Use together with android:windowSoftInputMode="adjustResize".
 */
object KeyboardStick {

    fun attach(root: View, stickyBar: View) {
        val initialBottomMargin = (stickyBar.layoutParams as? ViewGroup.MarginLayoutParams)?.bottomMargin ?: 0
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val navBottom = insets.getInsets(WindowInsetsCompat.Type.systemBars()).bottom
            val extra = (imeBottom - navBottom).coerceAtLeast(0)
            stickyBar.updateLayoutParams<ViewGroup.MarginLayoutParams> {
                bottomMargin = initialBottomMargin + extra
            }
            insets
        }
        ViewCompat.requestApplyInsets(root)
    }
}
