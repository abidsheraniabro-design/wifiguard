package com.abidsherani.wifiguard

import android.app.Activity
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.view.View
import android.widget.EditText
import androidx.annotation.StyleRes
import androidx.core.view.WindowInsetsControllerCompat
import com.abidsherani.wifiguard.databinding.ActivityDashboardBinding
import com.abidsherani.wifiguard.databinding.ActivityMainBinding
import com.abidsherani.wifiguard.databinding.ActivityWebAdminBinding
import com.abidsherani.wifiguard.databinding.DialogDeviceActionsBinding
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.button.MaterialButton
import com.google.android.material.card.MaterialCardView
import com.google.android.material.chip.Chip
import com.google.android.material.chip.ChipGroup
import com.google.android.material.textfield.TextInputLayout

data class ThemePalette(
    val bgTop: Int,
    val bgBottom: Int,
    val cardBg: Int,
    val cardStroke: Int,
    val softBadgeBg: Int,
    val textPrimary: Int,
    val textSecondary: Int,
    val accent: Int,
    val accentText: Int,
    val primaryBtnBg: Int,
    val primaryBtnText: Int,
    val secondaryBtnBg: Int,
    val secondaryBtnText: Int,
    val pillBg: Int,
    val pillStroke: Int,
    val statusBar: Int,
    val lightStatusBar: Boolean,
    val chipCheckedBg: Int,
    val chipCheckedText: Int,
    val chipUncheckedBg: Int,
    val chipUncheckedText: Int,
    val chipStroke: Int,
    val darkTheme: Boolean = false
)

enum class AppTheme(
    val key: String,
    val displayName: String,
    @StyleRes val styleRes: Int,
    val palette: ThemePalette
) {
    BLUE(
        key = "blue",
        displayName = "Blue",
        styleRes = R.style.Theme_WiFiGuard_Blue,
        palette = ThemePalette(
            bgTop = Color.parseColor("#E3F0FF"),
            bgBottom = Color.parseColor("#F5F9FF"),
            cardBg = Color.parseColor("#FFFFFF"),
            cardStroke = Color.parseColor("#C2D8F2"),
            softBadgeBg = Color.parseColor("#E8F2FF"),
            textPrimary = Color.parseColor("#0F233C"),
            textSecondary = Color.parseColor("#4B6380"),
            accent = Color.parseColor("#1565C0"),
            accentText = Color.parseColor("#FFFFFF"),
            primaryBtnBg = Color.parseColor("#1B9E5A"),
            primaryBtnText = Color.parseColor("#FFFFFF"),
            secondaryBtnBg = Color.parseColor("#E3EFFD"),
            secondaryBtnText = Color.parseColor("#0D47A1"),
            pillBg = Color.parseColor("#FFFFFF"),
            pillStroke = Color.parseColor("#B8D2F0"),
            statusBar = Color.parseColor("#0D47A1"),
            lightStatusBar = false,
            chipCheckedBg = Color.parseColor("#1565C0"),
            chipCheckedText = Color.parseColor("#FFFFFF"),
            chipUncheckedBg = Color.parseColor("#FFFFFF"),
            chipUncheckedText = Color.parseColor("#15437A"),
            chipStroke = Color.parseColor("#B8D2F0")
        )
    ),
    GREEN(
        key = "green",
        displayName = "Green",
        styleRes = R.style.Theme_WiFiGuard_Green,
        palette = ThemePalette(
            bgTop = Color.parseColor("#DCF5E6"),
            bgBottom = Color.parseColor("#F3FAF6"),
            cardBg = Color.parseColor("#FFFFFF"),
            cardStroke = Color.parseColor("#B5DFC5"),
            softBadgeBg = Color.parseColor("#E3F6EA"),
            textPrimary = Color.parseColor("#0E2D1D"),
            textSecondary = Color.parseColor("#426953"),
            accent = Color.parseColor("#1B7F4B"),
            accentText = Color.parseColor("#FFFFFF"),
            primaryBtnBg = Color.parseColor("#147D47"),
            primaryBtnText = Color.parseColor("#FFFFFF"),
            secondaryBtnBg = Color.parseColor("#DEF2E6"),
            secondaryBtnText = Color.parseColor("#0F5B33"),
            pillBg = Color.parseColor("#FFFFFF"),
            pillStroke = Color.parseColor("#A7D9BA"),
            statusBar = Color.parseColor("#115C35"),
            lightStatusBar = false,
            chipCheckedBg = Color.parseColor("#1B7F4B"),
            chipCheckedText = Color.parseColor("#FFFFFF"),
            chipUncheckedBg = Color.parseColor("#FFFFFF"),
            chipUncheckedText = Color.parseColor("#135935"),
            chipStroke = Color.parseColor("#A7D9BA")
        )
    ),
    RED(
        key = "red",
        displayName = "Red",
        styleRes = R.style.Theme_WiFiGuard_Red,
        palette = ThemePalette(
            bgTop = Color.parseColor("#FDE4E4"),
            bgBottom = Color.parseColor("#FCF5F5"),
            cardBg = Color.parseColor("#FFFFFF"),
            cardStroke = Color.parseColor("#ECC1C1"),
            softBadgeBg = Color.parseColor("#FDECEC"),
            textPrimary = Color.parseColor("#331212"),
            textSecondary = Color.parseColor("#754949"),
            accent = Color.parseColor("#C62828"),
            accentText = Color.parseColor("#FFFFFF"),
            primaryBtnBg = Color.parseColor("#C62828"),
            primaryBtnText = Color.parseColor("#FFFFFF"),
            secondaryBtnBg = Color.parseColor("#FAE4E4"),
            secondaryBtnText = Color.parseColor("#8E0000"),
            pillBg = Color.parseColor("#FFFFFF"),
            pillStroke = Color.parseColor("#E8B4B4"),
            statusBar = Color.parseColor("#8E0000"),
            lightStatusBar = false,
            chipCheckedBg = Color.parseColor("#C62828"),
            chipCheckedText = Color.parseColor("#FFFFFF"),
            chipUncheckedBg = Color.parseColor("#FFFFFF"),
            chipUncheckedText = Color.parseColor("#8E1C1C"),
            chipStroke = Color.parseColor("#E8B4B4")
        )
    ),
    DARK(
        key = "dark",
        displayName = "Dark Gold",
        styleRes = R.style.Theme_WiFiGuard_Dark,
        palette = ThemePalette(
            bgTop = Color.parseColor("#0D1017"),
            bgBottom = Color.parseColor("#1D1A12"),
            cardBg = Color.parseColor("#1A1F28"),
            cardStroke = Color.parseColor("#5C4D26"),
            softBadgeBg = Color.parseColor("#2A2518"),
            textPrimary = Color.parseColor("#F8F3E4"),
            textSecondary = Color.parseColor("#C2BA9F"),
            accent = Color.parseColor("#D4AF37"),
            accentText = Color.parseColor("#11141A"),
            primaryBtnBg = Color.parseColor("#D4AF37"),
            primaryBtnText = Color.parseColor("#11141A"),
            secondaryBtnBg = Color.parseColor("#2A2518"),
            secondaryBtnText = Color.parseColor("#F2C94C"),
            pillBg = Color.parseColor("#1F242E"),
            pillStroke = Color.parseColor("#6E5B29"),
            statusBar = Color.parseColor("#0D1017"),
            lightStatusBar = false,
            chipCheckedBg = Color.parseColor("#D4AF37"),
            chipCheckedText = Color.parseColor("#11141A"),
            chipUncheckedBg = Color.parseColor("#1F242E"),
            chipUncheckedText = Color.parseColor("#E6D59D"),
            chipStroke = Color.parseColor("#5C4D26"),
            darkTheme = true
        )
    );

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
        activity.setTheme(getCurrentTheme(activity).styleRes)
    }

    fun saveTheme(activity: Activity, theme: AppTheme) {
        PrefsManager(activity).themeKey = theme.key
    }

    fun bindThemeChips(
        activity: Activity,
        chipGroup: ChipGroup,
        blueChipId: Int,
        greenChipId: Int,
        redChipId: Int,
        darkChipId: Int,
        onThemeSelected: (AppTheme) -> Unit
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
        styleThemeChips(chipGroup, current, initialId)

        chipGroup.setOnCheckedStateChangeListener { _, checkedIds ->
            val selectedId = checkedIds.firstOrNull() ?: return@setOnCheckedStateChangeListener
            val chosen = when (selectedId) {
                greenChipId -> AppTheme.GREEN
                redChipId -> AppTheme.RED
                darkChipId -> AppTheme.DARK
                else -> AppTheme.BLUE
            }
            saveTheme(activity, chosen)
            styleThemeChips(chipGroup, chosen, selectedId)
            onThemeSelected(chosen)
        }
    }

    private fun styleThemeChips(chipGroup: ChipGroup, theme: AppTheme, checkedId: Int) {
        val p = theme.palette
        val dp = chipGroup.resources.displayMetrics.density
        for (i in 0 until chipGroup.childCount) {
            val chip = chipGroup.getChildAt(i) as? Chip ?: continue
            val isChecked = chip.id == checkedId
            chip.chipBackgroundColor = ColorStateList.valueOf(
                if (isChecked) p.chipCheckedBg else p.chipUncheckedBg
            )
            chip.setTextColor(if (isChecked) p.chipCheckedText else p.chipUncheckedText)
            chip.chipStrokeColor = ColorStateList.valueOf(
                if (isChecked) p.chipCheckedBg else p.chipStroke
            )
            chip.chipStrokeWidth = 1.2f * dp
            chip.checkedIconTint = ColorStateList.valueOf(p.chipCheckedText)
        }
    }

    fun applyPaletteToMain(activity: Activity, b: ActivityMainBinding, theme: AppTheme) {
        val p = theme.palette
        val dp = activity.resources.displayMetrics.density

        applySystemBars(activity, p)
        b.rootMain.background = makeGradient(p.bgTop, p.bgBottom)
        b.bottomPillContainer.setBackgroundColor(Color.TRANSPARENT)

        b.tvAppTitle.setTextColor(p.textPrimary)
        b.tvDeveloperCredit.setTextColor(p.textSecondary)

        b.cardUsageMain.setCardBackgroundColor(p.cardBg)
        b.cardUsageMain.strokeColor = p.cardStroke
        b.tvUsageMainTitle.setTextColor(p.textPrimary)
        b.tvUsageLine1.setTextColor(p.textPrimary)
        b.tvUsageLine2.setTextColor(p.textSecondary)
        styleSoftBadge(b.tvUsageLine3, p, 12f * dp)
        b.tvUsageLine3.setTextColor(p.textPrimary)
        b.etBundleMain.background = makeRoundedRect(p.pillBg, p.pillStroke, 18f * dp, 1.2f * dp)
        b.etBundleMain.setTextColor(p.textPrimary)
        b.etBundleMain.setHintTextColor(p.textSecondary)
        stylePrimaryButton(b.btnSaveBundleMain, p)
        b.btnUsagePermMain.setTextColor(p.accent)

        b.cardCredentials.setCardBackgroundColor(p.cardBg)
        b.cardCredentials.strokeColor = p.cardStroke

        styleTextInput(b.tilModemIp, b.etModemIp, p)
        styleTextInput(b.tilUsername, b.etUsername, p)
        styleTextInput(b.tilPassword, b.etPassword, p)

        b.cbRemember.setTextColor(p.textPrimary)
        b.cbRemember.buttonTintList = ColorStateList.valueOf(p.accent)

        styleSoftBadge(b.tvLoginStatus, p, 14f * dp)
        b.tvLoginStatus.setTextColor(p.textPrimary)

        styleSoftBadge(b.tvQuickNoteMain, p, 14f * dp)
        b.tvQuickNoteMain.setTextColor(p.textSecondary)

        stylePrimaryButton(b.btnLogin, p)
        styleTonalButton(b.btnWebAdmin, p)
        styleOutlinedButton(b.btnOfflineScan, p)

        stylePillBar(b.pillBarMain, b.etQuickInput, b.btnQuickGo, p, dp)
        b.progressLogin.indeterminateTintList = ColorStateList.valueOf(p.accent)
    }

    fun applyPaletteToDashboard(activity: Activity, b: ActivityDashboardBinding, theme: AppTheme) {
        val p = theme.palette
        val dp = activity.resources.displayMetrics.density

        applySystemBars(activity, p)
        b.rootDashboard.background = makeGradient(p.bgTop, p.bgBottom)
        b.bottomPillDash.setBackgroundColor(Color.TRANSPARENT)

        b.tvDashTitle.setTextColor(p.textPrimary)
        b.tvHeaderSubtitle.setTextColor(p.textSecondary)

        listOf<MaterialCardView>(b.cardBundle, b.cardMonitor, b.cardDevices).forEach { card ->
            card.setCardBackgroundColor(p.cardBg)
            card.strokeColor = p.cardStroke
        }

        listOf(
            b.tvBundleTitle,
            b.tvWifiUsage,
            b.tvMobileUsage,
            b.tvMonitorTitle,
            b.tvDevicesTitle
        ).forEach { it.setTextColor(p.textPrimary) }

        listOf(
            b.tvWifiLabel,
            b.tvMobileLabel,
            b.tvWanUsage,
            b.tvMonitorStatus,
            b.tvDeviceSummary,
            b.tvEmptyDevices
        ).forEach { it.setTextColor(p.textSecondary) }

        styleSoftBadge(b.tvConnectionInfo, p, 12f * dp)
        b.tvConnectionInfo.setTextColor(p.textPrimary)
        styleSoftBadge(b.boxWifiUsage, p, 14f * dp)
        styleSoftBadge(b.boxMobileUsage, p, 14f * dp)
        styleSoftBadge(b.tvQuickNoteDash, p, 12f * dp)
        b.tvQuickNoteDash.setTextColor(p.textSecondary)

        b.etBundleName.background = makeRoundedRect(p.pillBg, p.pillStroke, 18f * dp, 1.2f * dp)
        b.etBundleName.setTextColor(p.textPrimary)
        b.etBundleName.setHintTextColor(p.textSecondary)

        stylePrimaryButton(b.btnSaveBundle, p)
        stylePrimaryButton(b.btnRefreshDevices, p)
        styleTonalButton(b.btnOpenWebAdminDash, p)
        styleOutlinedButton(b.btnBackLogin, p)
        b.btnGrantUsage.setTextColor(p.accent)

        val switchStates = arrayOf(
            intArrayOf(android.R.attr.state_checked),
            intArrayOf(-android.R.attr.state_checked)
        )
        b.switchMonitor.trackTintList = ColorStateList(
            switchStates,
            intArrayOf(p.accent, p.cardStroke)
        )
        b.switchMonitor.thumbTintList = ColorStateList(
            switchStates,
            intArrayOf(p.accentText, p.cardBg)
        )

        stylePillBar(b.pillBarDash, b.etQuickInputDash, b.btnQuickGoDash, p, dp)
        b.progressScan.indeterminateTintList = ColorStateList.valueOf(p.accent)

        // Update already-rendered device pills immediately
        for (i in 0 until b.chipGroupDevices.childCount) {
            val chip = b.chipGroupDevices.getChildAt(i) as? Chip ?: continue
            styleDeviceChip(chip, theme)
        }
    }

    fun styleDeviceChip(chip: Chip, theme: AppTheme) {
        val p = theme.palette
        chip.chipBackgroundColor = ColorStateList.valueOf(p.softBadgeBg)
        chip.chipStrokeColor = ColorStateList.valueOf(p.cardStroke)
        chip.setTextColor(p.textPrimary)
    }

    fun applyPaletteToWebAdmin(activity: Activity, b: ActivityWebAdminBinding, theme: AppTheme) {
        val p = theme.palette
        applySystemBars(activity, p)
        b.rootWebAdmin.setBackgroundColor(p.bgBottom)
        b.webToolbar.setBackgroundColor(p.cardBg)
        b.tvWebUrl.setTextColor(p.textPrimary)
        b.btnWebBack.setTextColor(p.accent)
        styleTonalButton(b.btnAutoFill, p)
        styleOutlinedButton(b.btnWebReload, p)
        b.progressWeb.progressTintList = ColorStateList.valueOf(p.accent)
    }

    fun applyPaletteToBottomSheet(b: DialogDeviceActionsBinding, theme: AppTheme) {
        val p = theme.palette
        val dp = b.root.resources.displayMetrics.density
        b.root.background = makeRoundedTopRect(p.cardBg, 22f * dp)
        b.tvSheetTitle.setTextColor(p.textPrimary)
        styleSoftBadge(b.tvSheetDetails, p, 14f * dp)
        b.tvSheetDetails.setTextColor(p.textSecondary)
        stylePrimaryButton(b.btnActionInternetBlock, p)
        styleTonalButton(b.btnActionWifiBlock, p)
        styleTonalButton(b.btnActionGuestMacBlock, p)
        styleTonalButton(b.btnActionUnblock, p)
        styleOutlinedButton(b.btnActionOpenWeb, p)
    }

    /** Theme the native BottomSheetDialog window/container for the active palette. */
    fun applyPaletteToBottomSheetWindow(dialog: BottomSheetDialog, theme: AppTheme) {
        val p = theme.palette
        val dp = dialog.context.resources.displayMetrics.density
        dialog.window?.let { window ->
            window.navigationBarColor = p.bgBottom
            window.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            val controller = WindowInsetsControllerCompat(window, window.decorView)
            controller.isAppearanceLightNavigationBars = !p.darkTheme
        }
        val bottomSheet = dialog.findViewById<View>(com.google.android.material.R.id.design_bottom_sheet)
        bottomSheet?.background = makeRoundedTopRect(p.cardBg, 22f * dp)
    }

    @Suppress("DEPRECATION")
    private fun applySystemBars(activity: Activity, p: ThemePalette) {
        activity.window.statusBarColor = p.statusBar
        activity.window.navigationBarColor = p.bgBottom
        val controller = WindowInsetsControllerCompat(activity.window, activity.window.decorView)
        controller.isAppearanceLightStatusBars = p.lightStatusBar
        controller.isAppearanceLightNavigationBars = !p.darkTheme
    }

    private fun styleTextInput(layout: TextInputLayout, editText: EditText, p: ThemePalette) {
        val states = arrayOf(
            intArrayOf(android.R.attr.state_focused),
            intArrayOf(-android.R.attr.state_focused)
        )
        layout.setBoxStrokeColorStateList(ColorStateList(states, intArrayOf(p.accent, p.cardStroke)))
        layout.setBoxBackgroundColor(p.pillBg)
        layout.defaultHintTextColor = ColorStateList.valueOf(p.textSecondary)
        layout.hintTextColor = ColorStateList.valueOf(p.accent)
        layout.setEndIconTintList(ColorStateList.valueOf(p.textSecondary))
        editText.setTextColor(p.textPrimary)
        editText.setHintTextColor(p.textSecondary)
    }

    private fun stylePrimaryButton(button: MaterialButton, p: ThemePalette) {
        button.backgroundTintList = ColorStateList.valueOf(p.primaryBtnBg)
        button.setTextColor(p.primaryBtnText)
    }

    private fun styleTonalButton(button: MaterialButton, p: ThemePalette) {
        button.backgroundTintList = ColorStateList.valueOf(p.secondaryBtnBg)
        button.setTextColor(p.secondaryBtnText)
    }

    private fun styleOutlinedButton(button: MaterialButton, p: ThemePalette) {
        button.backgroundTintList = ColorStateList.valueOf(Color.TRANSPARENT)
        button.setTextColor(p.textPrimary)
        button.strokeColor = ColorStateList.valueOf(p.cardStroke)
    }

    private fun stylePillBar(
        container: View,
        input: EditText,
        goButton: MaterialButton,
        p: ThemePalette,
        dp: Float
    ) {
        container.background = makeRoundedRect(p.pillBg, p.pillStroke, 28f * dp, 1.3f * dp)
        input.setTextColor(p.textPrimary)
        input.setHintTextColor(p.textSecondary)
        goButton.backgroundTintList = ColorStateList.valueOf(p.accent)
        goButton.setTextColor(p.accentText)
    }

    private fun styleSoftBadge(view: View, p: ThemePalette, cornerPx: Float) {
        view.background = makeRoundedRect(p.softBadgeBg, p.cardStroke, cornerPx, 0.8f)
    }

    private fun makeGradient(topColor: Int, bottomColor: Int): GradientDrawable {
        return GradientDrawable(
            GradientDrawable.Orientation.TOP_BOTTOM,
            intArrayOf(topColor, bottomColor)
        )
    }

    private fun makeRoundedTopRect(fill: Int, radiusPx: Float): GradientDrawable {
        return GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            setColor(fill)
            cornerRadii = floatArrayOf(
                radiusPx, radiusPx,
                radiusPx, radiusPx,
                0f, 0f,
                0f, 0f
            )
        }
    }

    private fun makeRoundedRect(fill: Int, stroke: Int, radiusPx: Float, strokeWidthPx: Float): GradientDrawable {
        return GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            setColor(fill)
            cornerRadius = radiusPx
            setStroke(strokeWidthPx.toInt().coerceAtLeast(1), stroke)
        }
    }
}
