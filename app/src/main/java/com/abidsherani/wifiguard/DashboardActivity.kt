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
import com.abidsherani.wifiguard.databinding.ActivityDashboardBinding
import com.abidsherani.wifiguard.databinding.BottomSheetDeviceActionsBinding
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.chip.Chip
import kotlinx.coroutines.launch

class DashboardActivity : AppCompatActivity() {

    private lateinit var binding: ActivityDashboardBinding
    private lateinit var prefs: PrefsManager

    private var routerIp: String = "192.168.1.1"
    private var currentDevices: List<DeviceInfo> = emptyList()

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            startMonitorService()
        } else {
            Toast.makeText(this, "Notification permission denied. Monitor may run silently.", Toast.LENGTH_LONG).show()
            startMonitorService()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        ThemeManager.applyTheme(this)
        super.onCreate(savedInstanceState)
        binding = ActivityDashboardBinding.inflate(layoutInflater)
        setContentView(binding.root)

        prefs = PrefsManager(this)
        routerIp = intent.getStringExtra(MainActivity.EXTRA_IP)?.ifBlank { null } ?: prefs.getIp()

        KeyboardStick.attach(binding.rootDashboard, binding.bottomPillBarDash)
        setupThemeChips()
        setupUi()
        refreshConnectionInfo()
        refreshUsage()
        updateMonitorButton()

        // Initial scan
        scanDevices()
    }

    override fun onResume() {
        super.onResume()
        refreshConnectionInfo()
        refreshUsage()
        updateMonitorButton()
    }

    private fun setupThemeChips() {
        val current = ThemeManager.getCurrentTheme(this)
        val chipId = when (current) {
            AppTheme.BLUE -> binding.chipBlueDash.id
            AppTheme.GREEN -> binding.chipGreenDash.id
            AppTheme.RED -> binding.chipRedDash.id
            AppTheme.DARK -> binding.chipDarkDash.id
        }
        binding.chipGroupThemesDash.check(chipId)

        binding.chipGroupThemesDash.setOnCheckedStateChangeListener { _, checkedIds ->
            val checked = checkedIds.firstOrNull() ?: return@setOnCheckedStateChangeListener
            val theme = when (checked) {
                binding.chipBlueDash.id -> AppTheme.BLUE
                binding.chipGreenDash.id -> AppTheme.GREEN
                binding.chipRedDash.id -> AppTheme.RED
                binding.chipDarkDash.id -> AppTheme.DARK
                else -> AppTheme.BLUE
            }
            ThemeManager.setTheme(this, theme)
        }
    }

    private fun setupUi() {
        binding.tvRouterTarget.text = "Router: $routerIp"
        binding.etBundleName.setText(prefs.getBundleName())
        binding.etQuickNoteDash.setText(prefs.getQuickNote())

        binding.btnSaveBundle.setOnClickListener {
            val name = binding.etBundleName.text?.toString()?.trim().orEmpty()
            prefs.setBundleName(name)
            Toast.makeText(this, if (name.isBlank()) "Bundle name cleared" else "Bundle saved: $name", Toast.LENGTH_SHORT).show()
            refreshConnectionInfo()
        }

        binding.btnRefreshUsage.setOnClickListener { refreshUsage() }

        binding.btnUsageAccess.setOnClickListener {
            UsageManager.openUsageAccessSettings(this)
            Toast.makeText(this, "Grant Usage Access to WiFi Guard, then come back and refresh.", Toast.LENGTH_LONG).show()
        }

        binding.btnScan.setOnClickListener { scanDevices() }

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

        binding.btnOpenWeb.setOnClickListener {
            val intent = Intent(this, WebAdminActivity::class.java).apply {
                putExtra(MainActivity.EXTRA_IP, routerIp)
                putExtra(MainActivity.EXTRA_USERNAME, prefs.getUsername())
                putExtra(MainActivity.EXTRA_PASSWORD, prefs.getPassword())
            }
            startActivity(intent)
        }

        binding.btnQuickGoDash.setOnClickListener {
            val value = binding.etQuickNoteDash.text?.toString()?.trim().orEmpty()
            if (value.isBlank()) {
                Toast.makeText(this, "Type an IP or note first", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            prefs.setQuickNote(value)
            if (looksLikeHost(value)) {
                routerIp = value
                prefs.saveCredentials(routerIp, prefs.getUsername(), prefs.getPassword(), prefs.isRememberEnabled())
                binding.tvRouterTarget.text = "Router: $routerIp"
                Toast.makeText(this, "Router target set to $routerIp", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(this, "Note saved", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun refreshConnectionInfo() {
        val (label, detail) = UsageManager.getActiveConnectionLabel(this)
        val bundle = prefs.getBundleName()
        binding.tvActiveConnection.text = label
        binding.tvConnectionDetail.text = if (bundle.isBlank()) detail else "$detail\nBundle: $bundle"
    }

    private fun refreshUsage() {
        val usage = UsageManager.getTodayUsage(this)
        binding.tvWifiUsage.text = String.format("%.2f MB", usage.wifiMb)
        binding.tvMobileUsage.text = String.format("%.2f MB", usage.mobileMb)

        val access = if (UsageManager.hasUsageAccess(this)) "Usage Access: granted" else "Usage Access: not granted (fallback active)"
        binding.tvUsageNote.text = "$access • Today's totals are best-effort on this device."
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
        DeviceMonitorService.start(this)
        prefs.setMonitoringEnabled(true)
        updateMonitorButton()
        Toast.makeText(this, "Device monitor started (scans every 30s)", Toast.LENGTH_SHORT).show()
    }

    private fun updateMonitorButton() {
        binding.btnToggleMonitor.text = if (prefs.isMonitoringEnabled()) getString(R.string.stop_monitor) else getString(R.string.start_monitor)
    }

    private fun scanDevices() {
        binding.btnScan.isEnabled = false
        binding.btnScan.text = "Scanning..."
        binding.tvScanStatus.text = "Scanning router and local network..."

        lifecycleScope.launch {
            val routerDevices = try {
                val client = RouterClient(routerIp)
                val user = prefs.getUsername()
                val pass = prefs.getPassword()
                if (user.isNotBlank() || pass.isNotBlank()) {
                    client.login(user, pass)
                }
                client.fetchLanDevices()
            } catch (_: Throwable) {
                emptyList()
            }

            val localDevices = try {
                NetworkScanner.scanLocalDevices(this@DashboardActivity)
            } catch (_: Throwable) {
                emptyList()
            }

            val merged = mergeDevices(routerDevices, localDevices)
            currentDevices = merged
            renderDevices(merged)

            // Save known MACs so monitor can detect truly new ones later.
            val macs = merged.map { it.normalizedMac() }.filter { it.isNotBlank() }
            if (macs.isNotEmpty()) prefs.addKnownMacs(macs)

            binding.btnScan.isEnabled = true
            binding.btnScan.text = getString(R.string.scan_devices)
            val online = merged.count { it.isOnline }
            binding.tvScanStatus.text = if (merged.isEmpty()) {
                "No devices found. Make sure you are on WiFi and router is reachable."
            } else {
                "Found ${merged.size} device(s) • $online online • Tap a device for actions"
            }
            binding.tvDeviceCount.text = merged.size.toString()
        }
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

    private fun renderDevices(devices: List<DeviceInfo>) {
        val group = binding.chipGroupDevices
        group.removeAllViews()
        if (devices.isEmpty()) {
            val chip = Chip(this).apply {
                text = "No devices found"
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
        val sheetBinding = BottomSheetDeviceActionsBinding.inflate(layoutInflater)
        sheetBinding.tvDeviceName.text = device.displayName()
        sheetBinding.tvDeviceIp.text = "IP: ${device.ip.ifBlank { "-" }}"
        sheetBinding.tvDeviceMac.text = "MAC: ${device.mac.ifBlank { "-" }}"
        sheetBinding.tvDeviceStatus.text = if (device.isOnline) "Status: 🟢 Online" else "Status: ⚪ Offline"

        sheetBinding.btnBlockInternet.setOnClickListener {
            dialog.dismiss()
            performBlockAction(device, BlockMode.INTERNET)
        }
        sheetBinding.btnBlockWifi.setOnClickListener {
            dialog.dismiss()
            performBlockAction(device, BlockMode.WIFI)
        }
        sheetBinding.btnBlockMac.setOnClickListener {
            dialog.dismiss()
            performBlockAction(device, BlockMode.MAC)
        }
        sheetBinding.btnUnblock.setOnClickListener {
            dialog.dismiss()
            performBlockAction(device, BlockMode.UNBLOCK)
        }

        dialog.setContentView(sheetBinding.root)
        dialog.show()
    }

    private fun performBlockAction(device: DeviceInfo, mode: BlockMode) {
        Toast.makeText(this, "Sending ${mode.label} for ${device.displayName()}...", Toast.LENGTH_SHORT).show()
        lifecycleScope.launch {
            val result = try {
                val client = RouterClient(routerIp)
                val user = prefs.getUsername()
                val pass = prefs.getPassword()
                if (user.isNotBlank() || pass.isNotBlank()) {
                    client.login(user, pass)
                }
                client.blockDevice(device, mode)
            } catch (t: Throwable) {
                RouterClient.ActionResult(false, "Error: ${t.message ?: "unknown"}")
            }

            Toast.makeText(this@DashboardActivity, result.message, Toast.LENGTH_LONG).show()

            if (!result.success) {
                // Offer web admin fallback by opening it directly
                val open = Intent(this@DashboardActivity, WebAdminActivity::class.java).apply {
                    putExtra(MainActivity.EXTRA_IP, routerIp)
                    putExtra(MainActivity.EXTRA_USERNAME, prefs.getUsername())
                    putExtra(MainActivity.EXTRA_PASSWORD, prefs.getPassword())
                }
                startActivity(open)
            }

            // Refresh list after action
            scanDevices()
        }
    }

    private fun looksLikeHost(value: String): Boolean {
        val v = value.trim()
        val ipLike = Regex("^((25[0-5]|2[0-4]\\d|[01]?\\d\\d?)\\.){3}(25[0-5]|2[0-4]\\d|[01]?\\d\\d?)$").matches(v)
        val hostLike = v.contains(".") && !v.contains(" ")
        return ipLike || hostLike
    }
}
