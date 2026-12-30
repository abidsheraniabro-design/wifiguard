package com.abidsherani.wifiguard

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.abidsherani.wifiguard.databinding.ActivityDashboardBinding
import com.abidsherani.wifiguard.databinding.DialogDeviceActionsBinding
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.chip.Chip
import kotlinx.coroutines.launch

class DashboardActivity : AppCompatActivity() {

    private lateinit var binding: ActivityDashboardBinding
    private lateinit var prefs: PrefsManager
    private var currentDevices: List<LanDevice> = emptyList()
    private var updatingSwitchSilently = false
    private var appliedTheme: AppTheme? = null

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (!granted) {
            Toast.makeText(
                this,
                "Allow notifications to see new device alerts (vibration will still trigger).",
                Toast.LENGTH_LONG
            ).show()
        }
        updateMonitorUi()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        ThemeManager.applyTheme(this)
        super.onCreate(savedInstanceState)
        KeyboardStick.prepare(this)
        binding = ActivityDashboardBinding.inflate(layoutInflater)
        setContentView(binding.root)

        prefs = PrefsManager(this)

        KeyboardStick.attach(
            activity = this,
            rootView = binding.rootDashboard,
            bottomBar = binding.bottomPillDash,
            topHeader = binding.headerContainer
        )

        applyThemeToScreen(ThemeManager.getCurrentTheme(this), rebindChips = true)

        binding.tvHeaderSubtitle.text = "Modem: ${prefs.modemIp} • Developer: Abid Sherani"
        binding.etBundleName.setText(prefs.bundleName)
        showQuickNote(prefs.quickNote)

        setupListeners()
        updateMonitorUi()
        refreshUsageCard()
        scanAndDisplayDevices()
    }

    override fun onResume() {
        super.onResume()
        val currentTheme = ThemeManager.getCurrentTheme(this)
        if (currentTheme != appliedTheme) {
            applyThemeToScreen(currentTheme, rebindChips = true)
        }
        refreshUsageCard()
        updateMonitorUi()
    }

    private fun applyThemeToScreen(theme: AppTheme, rebindChips: Boolean) {
        appliedTheme = theme
        ThemeManager.applyPaletteToDashboard(this, binding, theme)
        if (rebindChips) {
            ThemeManager.bindThemeChips(
                activity = this,
                chipGroup = binding.chipGroupThemeDash,
                blueChipId = R.id.chipDashBlue,
                greenChipId = R.id.chipDashGreen,
                redChipId = R.id.chipDashRed,
                darkChipId = R.id.chipDashDark
            ) { selectedTheme ->
                appliedTheme = selectedTheme
                ThemeManager.applyPaletteToDashboard(this, binding, selectedTheme)
            }
        }
    }

    private fun setupListeners() {
        binding.btnRefreshDevices.setOnClickListener {
            refreshUsageCard()
            scanAndDisplayDevices()
        }

        binding.btnGrantUsage.setOnClickListener {
            try {
                startActivity(UsageManager.openUsageAccessIntent())
            } catch (_: Exception) {
                Toast.makeText(this, "Usage Access settings unavailable on this device", Toast.LENGTH_SHORT).show()
            }
        }

        binding.btnSaveBundle.setOnClickListener {
            val name = binding.etBundleName.text?.toString()?.trim().orEmpty()
            prefs.bundleName = name
            refreshUsageCard()
            Toast.makeText(this, if (name.isEmpty()) "Bundle cleared" else "Bundle saved: $name", Toast.LENGTH_SHORT).show()
        }

        binding.switchMonitor.setOnCheckedChangeListener { _, isChecked ->
            if (updatingSwitchSilently) return@setOnCheckedChangeListener
            if (isChecked) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                    !NotificationHelper.hasNotificationPermission(this)
                ) {
                    notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                }
                DeviceMonitorService.start(this)
                Toast.makeText(this, "30s new device monitor active", Toast.LENGTH_SHORT).show()
            } else {
                DeviceMonitorService.stop(this)
                Toast.makeText(this, "Device monitor paused", Toast.LENGTH_SHORT).show()
            }
            updateMonitorUi()
        }

        binding.btnOpenWebAdminDash.setOnClickListener { openWebAdmin() }
        binding.btnBackLogin.setOnClickListener {
            startActivity(Intent(this, MainActivity::class.java))
            finish()
        }

        binding.btnQuickGoDash.setOnClickListener { handleQuickInput() }
        binding.etQuickInputDash.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO) {
                handleQuickInput()
                true
            } else {
                false
            }
        }
    }

    private fun refreshUsageCard() {
        val summary = UsageManager.getTodayUsageSummary(this, prefs)
        val bundleLabel = prefs.bundleName.takeIf { it.isNotBlank() }?.let { " • Bundle: $it" }.orEmpty()
        binding.tvConnectionInfo.text = "Active: ${summary.connectionType} — ${summary.connectionName}$bundleLabel"
        binding.tvWifiUsage.text = UsageManager.formatMb(summary.wifiMbToday)
        binding.tvMobileUsage.text = UsageManager.formatMb(summary.mobileMbToday)
        binding.btnGrantUsage.visibility = if (summary.hasUsagePermission) View.GONE else View.VISIBLE

        lifecycleScope.launch {
            val wan = RouterClient.fetchWanUsage(prefs.modemIp)
            binding.tvWanUsage.text = wan.summary
        }
    }

    private fun scanAndDisplayDevices() {
        binding.progressScan.visibility = View.VISIBLE
        binding.btnRefreshDevices.isEnabled = false
        binding.tvDeviceSummary.text = "Scanning router & local LAN..."

        lifecycleScope.launch {
            val routerDevices = RouterClient.fetchLanDevices(prefs.modemIp)
            val localDevices = NetworkScanner.scanLocalNetwork(this@DashboardActivity)
            currentDevices = NetworkScanner.mergeDevices(routerDevices, localDevices)

            val macs = currentDevices.map { it.mac }
                .filter { !it.startsWith("LOCAL") && !it.startsWith("IP-") }
            if (prefs.getKnownMacs().isEmpty() && macs.isNotEmpty()) {
                prefs.addKnownMacs(macs)
            }

            renderDevicePills(currentDevices)
            updateMonitorUi()

            binding.progressScan.visibility = View.GONE
            binding.btnRefreshDevices.isEnabled = true
        }
    }

    private fun renderDevicePills(devices: List<LanDevice>) {
        val group = binding.chipGroupDevices
        group.removeAllViews()

        if (devices.isEmpty()) {
            binding.tvEmptyDevices.visibility = View.VISIBLE
            binding.tvDeviceSummary.text = "0 devices detected"
            return
        }

        binding.tvEmptyDevices.visibility = View.GONE
        val onlineCount = devices.count { it.isOnline }
        binding.tvDeviceSummary.text = "${devices.size} device(s) • $onlineCount online • Tap pill for actions"

        val inflater = LayoutInflater.from(this)
        val activeTheme = ThemeManager.getCurrentTheme(this)
        for (device in devices) {
            val chip = inflater.inflate(R.layout.item_device_chip, group, false) as Chip
            val blockedTag = prefs.getBlockLabel(device.mac)?.let { " [Blocked]" }.orEmpty()
            val dot = if (device.isOnline) "🟢" else "⚪"
            val label = device.displayLabel()
            chip.text = "$dot $label (${device.ip})$blockedTag"
            ThemeManager.styleDeviceChip(chip, activeTheme)
            chip.setOnClickListener { showDeviceActionSheet(device) }
            group.addView(chip)
        }
    }

    private fun showDeviceActionSheet(device: LanDevice) {
        val dialog = BottomSheetDialog(this)
        val sheet = DialogDeviceActionsBinding.inflate(layoutInflater)
        dialog.setContentView(sheet.root)

        val activeTheme = ThemeManager.getCurrentTheme(this)
        ThemeManager.applyPaletteToBottomSheet(sheet, activeTheme)
        ThemeManager.applyPaletteToBottomSheetWindow(dialog, activeTheme)

        dialog.setOnShowListener {
            dialog.behavior.state = BottomSheetBehavior.STATE_EXPANDED
            dialog.behavior.skipCollapsed = true
            ThemeManager.applyPaletteToBottomSheetWindow(dialog, activeTheme)
            KeyboardStick.applyBottomSheetInsets(sheet.root, dialog.window)
        }

        val currentBlock = prefs.getBlockLabel(device.mac) ?: "Allowed"
        val statusText = if (device.isOnline) "🟢 Online" else "⚪ Offline"
        sheet.tvSheetTitle.text = device.displayLabel()
        sheet.tvSheetDetails.text =
            "IP: ${device.ip}\nMAC: ${device.mac}\nStatus: $statusText • Source: ${device.source}\nPolicy: $currentBlock"

        fun runBlockAction(mode: BlockMode) {
            dialog.dismiss()
            lifecycleScope.launch {
                val res = RouterClient.blockDevice(prefs.modemIp, device.mac, device.ip, mode)
                if (mode == BlockMode.UNBLOCK) {
                    prefs.setMacBlockState(device.mac, null)
                } else {
                    prefs.setMacBlockState(device.mac, mode.label)
                }
                Toast.makeText(this@DashboardActivity, res.message, Toast.LENGTH_LONG).show()
                scanAndDisplayDevices()
            }
        }

        sheet.btnActionInternetBlock.setOnClickListener { runBlockAction(BlockMode.INTERNET_BLOCK) }
        sheet.btnActionWifiBlock.setOnClickListener { runBlockAction(BlockMode.WIFI_BLOCK) }
        sheet.btnActionGuestMacBlock.setOnClickListener { runBlockAction(BlockMode.GUEST_MAC_BLOCK) }
        sheet.btnActionUnblock.setOnClickListener { runBlockAction(BlockMode.UNBLOCK) }
        sheet.btnActionOpenWeb.setOnClickListener {
            dialog.dismiss()
            openWebAdmin()
        }

        dialog.show()
    }

    private fun updateMonitorUi() {
        val active = DeviceMonitorService.isRunning || prefs.monitorEnabled
        updatingSwitchSilently = true
        binding.switchMonitor.isChecked = active
        updatingSwitchSilently = false

        val state = if (active) {
            "🟢 Active (every 30s)"
        } else {
            "⚪ Stopped"
        }
        val notifNote = if (active && !NotificationHelper.hasNotificationPermission(this)) {
            " • Allow notifications"
        } else {
            ""
        }
        binding.tvMonitorStatus.text = "$state • Known MACs: ${prefs.getKnownMacs().size}$notifNote"
    }

    private fun handleQuickInput() {
        val input = binding.etQuickInputDash.text?.toString()?.trim().orEmpty()
        if (input.isEmpty()) {
            Toast.makeText(this, "Enter an IP or note", Toast.LENGTH_SHORT).show()
            return
        }
        val ipRegex = Regex("""^(https?://)?(\d{1,3}\.){3}\d{1,3}(:\d+)?$""")
        if (ipRegex.matches(input)) {
            prefs.modemIp = input
            binding.tvHeaderSubtitle.text = "Modem: $input • Developer: Abid Sherani"
            Toast.makeText(this, "Modem IP set to $input — rescanning", Toast.LENGTH_SHORT).show()
            scanAndDisplayDevices()
        } else {
            prefs.quickNote = input
            showQuickNote(input)
            Toast.makeText(this, "Note saved", Toast.LENGTH_SHORT).show()
        }
        binding.etQuickInputDash.text?.clear()
    }

    private fun showQuickNote(note: String) {
        if (note.isNotBlank()) {
            binding.tvQuickNoteDash.text = "Saved Note: $note"
            binding.tvQuickNoteDash.visibility = View.VISIBLE
        } else {
            binding.tvQuickNoteDash.visibility = View.GONE
        }
    }

    private fun openWebAdmin() {
        val intent = Intent(this, WebAdminActivity::class.java).apply {
            putExtra(WebAdminActivity.EXTRA_HOST, prefs.modemIp)
            putExtra(WebAdminActivity.EXTRA_USER, prefs.username)
            putExtra(WebAdminActivity.EXTRA_PASS, prefs.password)
        }
        startActivity(intent)
    }
}
