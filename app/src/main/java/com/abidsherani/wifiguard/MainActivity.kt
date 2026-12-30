package com.abidsherani.wifiguard

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.abidsherani.wifiguard.databinding.ActivityMainBinding
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var prefs: PrefsManager
    private var appliedTheme: AppTheme? = null

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { refreshUsageCard() }

    override fun onCreate(savedInstanceState: Bundle?) {
        ThemeManager.applyTheme(this)
        super.onCreate(savedInstanceState)
        KeyboardStick.prepare(this)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        prefs = PrefsManager(this)

        KeyboardStick.attach(
            activity = this,
            rootView = binding.rootMain,
            bottomBar = binding.bottomPillContainer,
            topHeader = binding.themeScroll
        )

        applyThemeToScreen(ThemeManager.getCurrentTheme(this), rebindChips = true)

        loadSavedFields()
        setupListeners()
        refreshUsageCard()
        requestRuntimePermissionsIfNeeded()
    }

    override fun onResume() {
        super.onResume()
        val currentTheme = ThemeManager.getCurrentTheme(this)
        if (currentTheme != appliedTheme) {
            applyThemeToScreen(currentTheme, rebindChips = true)
        }
        refreshUsageCard()
    }

    private fun applyThemeToScreen(theme: AppTheme, rebindChips: Boolean) {
        appliedTheme = theme
        ThemeManager.applyPaletteToMain(this, binding, theme)
        if (rebindChips) {
            ThemeManager.bindThemeChips(
                activity = this,
                chipGroup = binding.chipGroupTheme,
                blueChipId = R.id.chipThemeBlue,
                greenChipId = R.id.chipThemeGreen,
                redChipId = R.id.chipThemeRed,
                darkChipId = R.id.chipThemeDark
            ) { selectedTheme ->
                appliedTheme = selectedTheme
                ThemeManager.applyPaletteToMain(this, binding, selectedTheme)
            }
        }
    }

    private fun loadSavedFields() {
        binding.etModemIp.setText(prefs.modemIp)
        binding.cbRemember.isChecked = prefs.rememberCredentials
        if (prefs.rememberCredentials) {
            binding.etUsername.setText(prefs.username)
            binding.etPassword.setText(prefs.password)
        }
        binding.etBundleMain.setText(prefs.bundleName)
        showQuickNote(prefs.quickNote)
    }

    private fun setupListeners() {
        binding.btnSaveBundleMain.setOnClickListener { saveBundleAndRefresh() }
        binding.etBundleMain.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE) {
                saveBundleAndRefresh()
                true
            } else {
                false
            }
        }
        binding.btnUsagePermMain.setOnClickListener {
            try {
                startActivity(UsageManager.openUsageAccessIntent())
            } catch (_: Exception) {
                Toast.makeText(this, "Usage Access settings unavailable on this device", Toast.LENGTH_SHORT).show()
            }
        }

        binding.btnLogin.setOnClickListener { performRouterLogin() }
        binding.btnWebAdmin.setOnClickListener { openWebAdmin() }
        binding.btnOfflineScan.setOnClickListener {
            saveCurrentInputs()
            openDashboard()
        }

        binding.btnQuickGo.setOnClickListener { handleQuickInput() }
        binding.etQuickInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO) {
                handleQuickInput()
                true
            } else {
                false
            }
        }
    }

    private fun saveBundleAndRefresh() {
        val name = binding.etBundleMain.text?.toString()?.trim().orEmpty()
        prefs.bundleName = name
        refreshUsageCard()
        Toast.makeText(
            this,
            if (name.isEmpty()) "Bundle cleared" else "Bundle saved: $name",
            Toast.LENGTH_SHORT
        ).show()
    }

    private fun refreshUsageCard() {
        val summary = UsageManager.getTodayUsageSummary(this, prefs)
        binding.tvUsageLine1.text = UsageManager.formatActiveLine(summary)
        binding.tvUsageLine2.text = UsageManager.formatBundleLine(prefs.bundleName)
        binding.tvUsageLine3.text = UsageManager.formatTodayLine(summary)
        binding.btnUsagePermMain.text = if (summary.hasUsagePermission) {
            "Usage OK ✓"
        } else {
            getString(R.string.btn_usage_permission)
        }
    }

    private fun performRouterLogin() {
        val host = binding.etModemIp.text?.toString()?.trim().orEmpty().ifEmpty { PrefsManager.DEFAULT_MODEM_IP }
        val user = binding.etUsername.text?.toString()?.trim().orEmpty()
        val pass = binding.etPassword.text?.toString().orEmpty()
        saveCurrentInputs()

        if (user.isEmpty() || pass.isEmpty()) {
            showStatus("Enter router username and password, or tap Quick Local Scan.")
            Toast.makeText(this, "Please enter username & password", Toast.LENGTH_SHORT).show()
            return
        }

        binding.progressLogin.visibility = View.VISIBLE
        binding.btnLogin.isEnabled = false
        showStatus("Connecting to $host ...")

        lifecycleScope.launch {
            val result = RouterClient.login(host, user, pass)
            binding.progressLogin.visibility = View.GONE
            binding.btnLogin.isEnabled = true

            if (result.success) {
                showStatus("✅ ${result.message}")
                Toast.makeText(this@MainActivity, result.message, Toast.LENGTH_SHORT).show()
                DeviceMonitorService.start(this@MainActivity)
                openDashboard()
            } else {
                showStatus("⚠️ ${result.message} — Opening Web Admin fallback...")
                Toast.makeText(this@MainActivity, result.message, Toast.LENGTH_LONG).show()
                openWebAdmin()
            }
        }
    }

    private fun handleQuickInput() {
        val input = binding.etQuickInput.text?.toString()?.trim().orEmpty()
        if (input.isEmpty()) {
            Toast.makeText(this, "Type an IP address or note first", Toast.LENGTH_SHORT).show()
            return
        }
        val ipRegex = Regex("""^(https?://)?(\d{1,3}\.){3}\d{1,3}(:\d+)?$""")
        if (ipRegex.matches(input)) {
            binding.etModemIp.setText(input)
            prefs.modemIp = input
            Toast.makeText(this, "Modem IP updated to $input", Toast.LENGTH_SHORT).show()
        } else {
            prefs.quickNote = input
            showQuickNote(input)
            Toast.makeText(this, "Note saved", Toast.LENGTH_SHORT).show()
        }
        binding.etQuickInput.text?.clear()
    }

    private fun showQuickNote(note: String) {
        if (note.isNotBlank()) {
            binding.tvQuickNoteMain.text = "Saved Note: $note"
            binding.tvQuickNoteMain.visibility = View.VISIBLE
        } else {
            binding.tvQuickNoteMain.visibility = View.GONE
        }
    }

    private fun showStatus(msg: String) {
        binding.tvLoginStatus.text = msg
        binding.tvLoginStatus.visibility = View.VISIBLE
    }

    private fun saveCurrentInputs() {
        val host = binding.etModemIp.text?.toString()?.trim().orEmpty().ifEmpty { PrefsManager.DEFAULT_MODEM_IP }
        val user = binding.etUsername.text?.toString()?.trim().orEmpty()
        val pass = binding.etPassword.text?.toString().orEmpty()
        val remember = binding.cbRemember.isChecked
        prefs.saveCredentials(host, user, pass, remember)
    }

    private fun openDashboard() {
        startActivity(Intent(this, DashboardActivity::class.java))
    }

    private fun openWebAdmin() {
        saveCurrentInputs()
        val intent = Intent(this, WebAdminActivity::class.java).apply {
            putExtra(WebAdminActivity.EXTRA_HOST, binding.etModemIp.text?.toString()?.trim().orEmpty())
            putExtra(WebAdminActivity.EXTRA_USER, binding.etUsername.text?.toString()?.trim().orEmpty())
            putExtra(WebAdminActivity.EXTRA_PASS, binding.etPassword.text?.toString().orEmpty())
        }
        startActivity(intent)
    }

    private fun requestRuntimePermissionsIfNeeded() {
        val needed = mutableListOf<String>()
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
            != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.ACCESS_FINE_LOCATION)
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_PHONE_STATE)
            != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.READ_PHONE_STATE)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (needed.isNotEmpty()) {
            permissionLauncher.launch(needed.toTypedArray())
        }
    }
}
