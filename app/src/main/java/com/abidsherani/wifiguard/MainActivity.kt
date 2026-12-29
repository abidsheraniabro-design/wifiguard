package com.abidsherani.wifiguard

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.abidsherani.wifiguard.databinding.ActivityMainBinding
import com.abidsherani.wifiguard.databinding.BottomSheetDeviceActionsBinding
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.chip.Chip
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var prefs: PrefsManager
    private var currentDevices: List<DeviceInfo> = emptyList()

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (!granted) {
            Toast.makeText(this, "Notification permission denied. Monitor may run silently.", Toast.LENGTH_LONG).show()
        }
        startMonitorService()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        ThemeManager.applyTheme(this)
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        prefs = PrefsManager(this)

        // Render UI instantly (no network calls here)
        KeyboardStick.attach(binding.rootMain, binding.bottomPillBar)
        setupThemeChips()
        loadSavedValues()
        setupActions()
        refreshConnectionInfo()
        refreshUsage()
        updateMonitorButton()
        renderDevices(emptyList(), "No scan yet. Tap Connect & Scan Devices.")
    }

    override fun onResume() {
        super.onResume()
        // Safe local refresh only
        refreshConnectionInfo()
        refreshUsage()
        updateMonitorButton()
    }

    private fun setupThemeChips() {
        val current = ThemeManager.getCurrentTheme(this)
        val chipId = when (current) {
            AppTheme.BLUE -> binding.chipBlue.id
            AppTheme.GREEN -> binding.chipGreen.id
            AppTheme.RED -> binding.chipRed.id
            AppTheme.DARK -> binding.chipDark.id
        }
        binding.chipGroupThemes.check(chipId)

        binding.chipGroupThemes.setOnCheckedStateChangeListener { _, checkedIds ->
            val checked = checkedIds.firstOrNull() ?: return@setOnCheckedStateChangeListener
            val theme = when (checked) {
                binding.chipBlue.id -> AppTheme.BLUE
                binding.chipGreen.id -> AppTheme.GREEN
                binding.chipRed.id -> AppTheme.RED
                binding.chipDark.id -> AppTheme.DARK
                else -> AppTheme.BLUE
            }
            ThemeManager.setTheme(this, theme)
        }
    }

    private fun loadSavedValues() {
        binding.etModemIp.setText(prefs.getIp())
        binding.etBundleName.setText(prefs.getBundleName())
        binding.etQuickNote.setText(prefs.getQuickNote())
        binding.cbRemember.isChecked = prefs.isRememberEnabled()
        if (prefs.isRememberEnabled()) {
            binding.etUsername.setText(prefs.getUsername())
            binding.etPassword.setText(prefs.getPassword())
        }
    }

    private fun setupActions() {
        binding.btnSaveBundle.setOnClickListener {
            val name = binding.etBundleName.text?.toString()?.trim().orEmpty()
            prefs.setBundleName(name)
            refreshConnectionInfo()
            Toast.makeText(this, if (name.isBlank()) "Bundle name cleared" else "Bundle saved: $name", Toast.LENGTH_SHORT).show()
        }

        binding.btnRefreshUsage.setOnClickListener { refreshUsage() }

        binding.btnUsageAccess.setOnClickListener {
            try {
                UsageManager.openUsageAccessSettings(this)
                Toast.makeText(this, "Grant Usage Access to WiFi Guard, then return and tap Refresh Usage.", Toast.LENGTH_LONG).show()
            } catch (t: Throwable) {
                Toast.makeText(this, "Could not open settings: ${t.message}", Toast.LENGTH_SHORT).show()
            }
        }

        binding.btnConnectScan.setOnClickListener { connectAndScan() }
        binding.btnScanOnly.setOnClickListener { scanDevicesOnly() }

        binding.btnWebAdmin.setOnClickListener {
            val ip = currentIp()
            persistCredentials(ip)
            openWebAdmin(ip)
        }

        binding.btnToggleMonitor.setOnClickListener {
            if (prefs.isMonitoringEnabled()) {
                DeviceMonitorService.stop(this)
                prefs.setMonitoringEnabled(false)
                updateMonitorButton()
                Toast.makeText(this, "Monitoring stopped", Toast.LENGTH_SHORT).show()
            } else {
                requestNotificationPermissionThenStart()
            }
        }

        binding.btnQuickGo.setOnClickListener {
            val value = binding.etQuickNote.text?.toString()?.trim().orEmpty()
            if (value.isBlank()) {
                Toast.makeText(this, "Type an IP or note first", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            prefs.setQuickNote(value)
            if (looksLikeHost(value)) {
                binding.etModemIp.setText(value)
                persistCredentials(value)
                Toast.makeText(this, "Router IP set to $value", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(this, "Note saved", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun currentIp(): String {
        return binding.etModemIp.text?.toString()?.trim().orEmpty().ifBlank { "192.168.1.1" }
    }

    private fun persistCredentials(ip: String) {
        val remember = binding.cbRemember.isChecked
        val username = binding.etUsername.text?.toString()?.trim().orEmpty()
        val password = binding.etPassword.text?.toString().orEmpty()
        if (remember) {
            prefs.saveCredentials(ip, username, password, true)
        } else {
            prefs.saveCredentials(ip, "", "", false)
        }
    }

    private fun connectAndScan() {
        val ip = currentIp()
        val username = binding.etUsername.text?.toString()?.trim().orEmpty()
        val password = binding.etPassword.text?.toString().orEmpty()
        persistCredentials(ip)

        binding.btnConnectScan.isEnabled = false
        binding.btnConnectScan.text = "Connecting..."
        binding.tvStatus.text = "Connecting to $ip ..."

        lifecycleScope.launch {
            val client = RouterClient(ip)
            val loginResult = try {
                client.login(username, password)
            } catch (t: Throwable) {
                RouterClient.LoginResult(false, "Login error: ${t.message ?: "unknown"}")
            }

            binding.tvStatus.text = loginResult.message
            Toast.makeText(this@MainActivity, loginResult.message, Toast.LENGTH_LONG).show()

            // Scan regardless of login result (ARP fallback still works)
            scanDevicesInternal(ip, showToast = false)

            binding.btnConnectScan.isEnabled = true
            binding.btnConnectScan.text = "Connect & Scan Devices"
        }
    }

    private fun scanDevicesOnly() {
        val ip = currentIp()
        persistCredentials(ip)
        binding.tvStatus.text = "Scanning devices..."
        lifecycleScope.launch {
            scanDevicesInternal(ip, showToast = true)
        }
    }

    private suspend fun scanDevicesInternal(ip: String, showToast: Boolean) {
        binding.btnScanOnly.isEnabled = false
        binding.btnScanOnly.text = "Scanning..."
        binding.tvScanStatus.text = "Scanning router and local network..."

        val username = prefs.getUsername()
        val password = prefs.getPassword()

        val routerDevices = try {
            val client = RouterClient(ip)
            if (username.isNotBlank() || password.isNotBlank()) {
                try { client.login(username, password) } catch (_: Throwable) {}
            }
            client.fetchLanDevices()
        } catch (_: Throwable) {
            emptyList()
        }

        val localDevices = try {
            NetworkScanner.scanLocalDevices(this@MainActivity)
        } catch (_: Throwable) {
            emptyList()
        }

        val merged = mergeDevices(routerDevices, localDevices)
        currentDevices = merged
        val online = merged.count { it.isOnline }
        val status = if (merged.isEmpty()) {
            "No devices found. Check WiFi/LAN connection and router IP."
        } else {
            "Found ${merged.size} device(s) • $online online • Tap a device for actions"
        }
        renderDevices(merged, status)

        val macs = merged.map { it.normalizedMac() }.filter { it.isNotBlank() }
        if (macs.isNotEmpty()) prefs.addKnownMacs(macs)

        binding.btnScanOnly.isEnabled = true
        binding.btnScanOnly.text = "Scan Devices"
        binding.tvStatus.text = if (merged.isEmpty()) "Scan finished. No devices found." else "Scan finished. ${merged.size} device(s) found."
        if (showToast) Toast.makeText(this, status, Toast.LENGTH_SHORT).show()
    }

    private fun mergeDevices(router: List<DeviceInfo>, local: List<DeviceInfo>): List<DeviceInfo> {
        val map = linkedMapOf<String, DeviceInfo>()
        fun put(d: DeviceInfo) {
            val key = d.normalizedMac().ifBlank { d.ip }
            if (key.isBlank()) return
            val ex = map[key]
            if (ex == null) map[key] = d else map[key] = ex.copy(
                name = when {
                    ex.name.isNotBlank() && ex.name != "-" && ex.name != "LAN Device" -> ex.name
                    d.name.isNotBlank() -> d.name
                    else -> ex.name
                },
                ip = ex.ip.ifBlank { d.ip },
                mac = ex.mac.ifBlank { d.mac },
                isOnline = ex.isOnline || d.isOnline,
                source = if (ex.source == "Router") ex.source else d.source
            )
        }
        router.forEach { put(it) }
        local.forEach { put(it) }
        return map.values.sortedWith(compareByDescending<DeviceInfo> { it.isOnline }.thenBy { it.ip.ifBlank { "zzz" } })
    }

    private fun renderDevices(devices: List<DeviceInfo>, status: String) {
        binding.tvScanStatus.text = status
        binding.tvDeviceCount.text = devices.size.toString()
        val group = binding.chipGroupDevices
        group.removeAllViews()

        if (devices.isEmpty()) {
            val chip = Chip(this).apply {
                text = "No devices yet"
                isClickable = false
                isCheckable = false
            }
            group.addView(chip)
            return
        }

        devices.forEach { device ->
            val label = buildString {
                append(if (device.isOnline) "🟢 " else "⚪ ")
                append(device.displayName())
                if (device.ip.isNotBlank()) append("\n${device.ip}")
            }
            val chip = Chip(this).apply {
                text = label
                isCheckable = false
                isClickable = true
                isChipIconVisible = false
                chipCornerRadius = 40f
                setEnsureMinTouchTargetSize(true)
                setOnClickListener { showDeviceActions(device) }
            }
            group.addView(chip)
        }
    }

    private fun showDeviceActions(device: DeviceInfo) {
        val dialog = BottomSheetDialog(this)
        val sheet = BottomSheetDeviceActionsBinding.inflate(layoutInflater)
        sheet.tvDeviceName.text = device.displayName()
        sheet.tvDeviceIp.text = "IP: ${device.ip.ifBlank { "-" }}"
        sheet.tvDeviceMac.text = "MAC: ${device.mac.ifBlank { "-" }}"
        sheet.tvDeviceStatus.text = if (device.isOnline) "Status: 🟢 Online" else "Status: ⚪ Offline"

        sheet.btnBlockInternet.setOnClickListener { dialog.dismiss(); performBlockAction(device, BlockMode.INTERNET) }
        sheet.btnBlockWifi.setOnClickListener { dialog.dismiss(); performBlockAction(device, BlockMode.WIFI) }
        sheet.btnBlockMac.setOnClickListener { dialog.dismiss(); performBlockAction(device, BlockMode.MAC) }
        sheet.btnUnblock.setOnClickListener { dialog.dismiss(); performBlockAction(device, BlockMode.UNBLOCK) }

        dialog.setContentView(sheet.root)
        dialog.show()
    }

    private fun performBlockAction(device: DeviceInfo, mode: BlockMode) {
        val ip = currentIp()
        persistCredentials(ip)
        Toast.makeText(this, "Sending ${mode.label} for ${device.displayName()}...", Toast.LENGTH_SHORT).show()
        binding.tvStatus.text = "Applying ${mode.label}..."

        lifecycleScope.launch {
            val result = try {
                val client = RouterClient(ip)
                val user = prefs.getUsername()
                val pass = prefs.getPassword()
                if (user.isNotBlank() || pass.isNotBlank()) {
                    try { client.login(user, pass) } catch (_: Throwable) {}
                }
                client.blockDevice(device, mode)
            } catch (t: Throwable) {
                RouterClient.ActionResult(false, "Error: ${t.message ?: "unknown"}")
            }

            binding.tvStatus.text = result.message
            Toast.makeText(this@MainActivity, result.message, Toast.LENGTH_LONG).show()

            if (!result.success) {
                openWebAdmin(ip)
            }
            scanDevicesInternal(ip, showToast = false)
        }
    }

    private fun refreshConnectionInfo() {
        try {
            val (label, detail) = UsageManager.getActiveConnectionLabel(this)
            val bundle = prefs.getBundleName()
            binding.tvActiveNetwork.text = "Active: $detail".replace("SSID: ", "WiFi • ").replace("Carrier: ", "Mobile Data • ")
                .let { if (label.contains("WiFi")) "Active: WiFi • ${detail.removePrefix("SSID: ")}"
                       else if (label.contains("Mobile")) "Active: Mobile Data • ${detail.removePrefix("Carrier: ")}"
                       else "Active: $label • $detail" }
            binding.tvBundleLabel.text = if (bundle.isBlank()) "Bundle: Not set" else "Bundle: $bundle"
        } catch (_: Throwable) {
            binding.tvActiveNetwork.text = "Active: Unavailable"
        }
    }

    private fun refreshUsage() {
        try {
            val usage = UsageManager.getTodayUsage(this)
            binding.tvTodayUsage.text = String.format("Today: WiFi %.2f MB • Mobile %.2f MB", usage.wifiMb, usage.mobileMb)
        } catch (_: Throwable) {
            binding.tvTodayUsage.text = "Today: WiFi -- MB • Mobile -- MB"
        }
    }

    private fun requestNotificationPermissionThenStart() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                return
            }
        }
        startMonitorService()
    }

    private fun startMonitorService() {
        try {
            DeviceMonitorService.start(this)
            prefs.setMonitoringEnabled(true)
            updateMonitorButton()
            Toast.makeText(this, "Device monitor started (30s scan)", Toast.LENGTH_SHORT).show()
        } catch (t: Throwable) {
            Toast.makeText(this, "Could not start monitor: ${t.message}", Toast.LENGTH_LONG).show()
        }
    }

    private fun updateMonitorButton() {
        binding.btnToggleMonitor.text = if (prefs.isMonitoringEnabled()) "Stop Monitor" else "Start Monitor"
    }

    private fun openWebAdmin(ip: String) {
        try {
            val intent = Intent(this, WebAdminActivity::class.java).apply {
                putExtra(EXTRA_IP, ip)
                putExtra(EXTRA_USERNAME, binding.etUsername.text?.toString()?.trim().orEmpty())
                putExtra(EXTRA_PASSWORD, binding.etPassword.text?.toString().orEmpty())
            }
            startActivity(intent)
        } catch (t: Throwable) {
            Toast.makeText(this, "Could not open Web Admin: ${t.message}", Toast.LENGTH_SHORT).show()
        }
    }

    private fun looksLikeHost(value: String): Boolean {
        val v = value.trim()
        val ipLike = Regex("^((25[0-5]|2[0-4]\\d|[01]?\\d\\d?)\\.){3}(25[0-5]|2[0-4]\\d|[01]?\\d\\d?)$").matches(v)
        val hostLike = v.contains(".") && !v.contains(" ")
        return ipLike || hostLike
    }

    companion object {
        const val EXTRA_IP = "extra_ip"
        const val EXTRA_USERNAME = "extra_username"
        const val EXTRA_PASSWORD = "extra_password"
    }
}
