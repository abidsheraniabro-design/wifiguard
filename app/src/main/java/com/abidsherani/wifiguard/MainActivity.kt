package com.abidsherani.wifiguard

import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.abidsherani.wifiguard.databinding.ActivityMainBinding
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var prefs: PrefsManager

    override fun onCreate(savedInstanceState: Bundle?) {
        ThemeManager.applyTheme(this)
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        prefs = PrefsManager(this)

        KeyboardStick.attach(binding.rootMain, binding.bottomPillBar)
        setupThemeChips()
        loadSavedValues()
        setupActions()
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
        binding.etQuickNote.setText(prefs.getQuickNote())
        binding.cbRemember.isChecked = prefs.isRememberEnabled()

        if (prefs.isRememberEnabled()) {
            binding.etUsername.setText(prefs.getUsername())
            binding.etPassword.setText(prefs.getPassword())
        }
    }

    private fun setupActions() {
        binding.btnLogin.setOnClickListener {
            val ip = binding.etModemIp.text?.toString()?.trim().orEmpty().ifBlank { "192.168.1.1" }
            val username = binding.etUsername.text?.toString()?.trim().orEmpty()
            val password = binding.etPassword.text?.toString().orEmpty()
            val remember = binding.cbRemember.isChecked

            if (remember) {
                prefs.saveCredentials(ip, username, password, true)
            } else {
                prefs.saveCredentials(ip, "", "", false)
            }

            doLogin(ip, username, password)
        }

        binding.btnWebAdmin.setOnClickListener {
            val ip = binding.etModemIp.text?.toString()?.trim().orEmpty().ifBlank { prefs.getIp() }
            persistIfRemember(ip)
            openWebAdmin(ip)
        }

        binding.btnQuickGo.setOnClickListener {
            val value = binding.etQuickNote.text?.toString()?.trim().orEmpty()
            if (value.isBlank()) {
                Toast.makeText(this, "Type an IP or note first", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            prefs.setQuickNote(value)
            if (looksLikeHost(value)) {
                val ip = value
                binding.etModemIp.setText(ip)
                persistIfRemember(ip)
                Toast.makeText(this, "Router IP set to $ip", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(this, "Note saved", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun persistIfRemember(ip: String) {
        val remember = binding.cbRemember.isChecked
        val username = binding.etUsername.text?.toString()?.trim().orEmpty()
        val password = binding.etPassword.text?.toString().orEmpty()
        if (remember) {
            prefs.saveCredentials(ip, username, password, true)
        } else {
            prefs.saveCredentials(ip, "", "", false)
        }
    }

    private fun doLogin(ip: String, username: String, password: String) {
        binding.btnLogin.isEnabled = false
        binding.btnLogin.text = "Connecting..."
        Toast.makeText(this, "Connecting to $ip...", Toast.LENGTH_SHORT).show()

        lifecycleScope.launch {
            val client = RouterClient(ip)
            val result = try {
                client.login(username, password)
            } catch (t: Throwable) {
                RouterClient.LoginResult(false, "Error: ${t.message ?: "unknown"}")
            }

            binding.btnLogin.isEnabled = true
            binding.btnLogin.text = getString(R.string.login_connect)

            Toast.makeText(this@MainActivity, result.message, Toast.LENGTH_LONG).show()

            if (result.success) {
                openDashboard(ip)
            } else {
                // Still allow dashboard; it can use ARP fallback and Web Admin.
                Toast.makeText(
                    this@MainActivity,
                    "You can still open Dashboard or Web Admin fallback.",
                    Toast.LENGTH_LONG
                ).show()
                openDashboard(ip)
            }
        }
    }

    private fun openDashboard(ip: String) {
        val intent = Intent(this, DashboardActivity::class.java).apply {
            putExtra(EXTRA_IP, ip)
        }
        startActivity(intent)
    }

    private fun openWebAdmin(ip: String) {
        val intent = Intent(this, WebAdminActivity::class.java).apply {
            putExtra(EXTRA_IP, ip)
            putExtra(EXTRA_USERNAME, binding.etUsername.text?.toString()?.trim().orEmpty())
            putExtra(EXTRA_PASSWORD, binding.etPassword.text?.toString().orEmpty())
        }
        startActivity(intent)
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
