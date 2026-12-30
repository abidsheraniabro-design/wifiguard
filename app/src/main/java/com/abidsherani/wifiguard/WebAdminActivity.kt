package com.abidsherani.wifiguard

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.net.http.SslError
import android.os.Bundle
import android.view.View
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import com.abidsherani.wifiguard.databinding.ActivityWebAdminBinding

class WebAdminActivity : AppCompatActivity() {

    private lateinit var binding: ActivityWebAdminBinding
    private lateinit var prefs: PrefsManager
    private var routerUser: String = ""
    private var routerPass: String = ""
    private var autoFillAttempted = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        ThemeManager.applyTheme(this)
        super.onCreate(savedInstanceState)
        KeyboardStick.prepare(this)
        binding = ActivityWebAdminBinding.inflate(layoutInflater)
        setContentView(binding.root)

        prefs = PrefsManager(this)
        ThemeManager.applyPaletteToWebAdmin(this, binding, ThemeManager.getCurrentTheme(this))

        val baseTop = binding.webToolbar.paddingTop
        ViewCompat.setOnApplyWindowInsetsListener(binding.rootWebAdmin) { _, insets ->
            val sysBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            binding.webToolbar.updatePadding(top = baseTop + sysBars.top)
            binding.rootWebAdmin.updatePadding(
                left = sysBars.left,
                right = sysBars.right,
                bottom = maxOf(sysBars.bottom, ime.bottom)
            )
            insets
        }
        ViewCompat.requestApplyInsets(binding.rootWebAdmin)

        val host = intent.getStringExtra(EXTRA_HOST)?.takeIf { it.isNotBlank() } ?: prefs.modemIp
        routerUser = intent.getStringExtra(EXTRA_USER)?.takeIf { it.isNotEmpty() } ?: prefs.username
        routerPass = intent.getStringExtra(EXTRA_PASS)?.takeIf { it.isNotEmpty() } ?: prefs.password
        val startUrl = RouterClient.normalizeBaseUrl(host)

        binding.tvWebUrl.text = startUrl

        binding.btnWebBack.setOnClickListener { finish() }
        binding.btnWebReload.setOnClickListener {
            autoFillAttempted = false
            binding.webViewRouter.reload()
        }
        binding.btnAutoFill.setOnClickListener { injectAutoFillJs() }

        binding.webViewRouter.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            builtInZoomControls = true
            displayZoomControls = false
            loadWithOverviewMode = true
            useWideViewPort = true
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            cacheMode = WebSettings.LOAD_DEFAULT
        }

        binding.webViewRouter.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                binding.progressWeb.progress = newProgress
                binding.progressWeb.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }
        }

        binding.webViewRouter.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                if (!url.isNullOrBlank()) binding.tvWebUrl.text = url
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (!url.isNullOrBlank()) binding.tvWebUrl.text = url
                if (!autoFillAttempted && routerUser.isNotEmpty() && routerPass.isNotEmpty()) {
                    autoFillAttempted = true
                    binding.webViewRouter.postDelayed({ injectAutoFillJs() }, 350)
                }
            }

            override fun onReceivedSslError(
                view: WebView?,
                handler: SslErrorHandler?,
                error: SslError?
            ) {
                AlertDialog.Builder(this@WebAdminActivity)
                    .setTitle("Router Certificate Notice")
                    .setMessage("This local router uses a self-signed HTTPS certificate. Continue to LAN admin page?")
                    .setPositiveButton("Continue") { _, _ -> handler?.proceed() }
                    .setNegativeButton("Cancel") { _, _ -> handler?.cancel() }
                    .show()
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (binding.webViewRouter.canGoBack()) {
                    binding.webViewRouter.goBack()
                } else {
                    finish()
                }
            }
        })

        binding.webViewRouter.loadUrl(startUrl)
    }

    private fun injectAutoFillJs() {
        if (routerUser.isEmpty() && routerPass.isEmpty()) {
            Toast.makeText(this, "No saved credentials to auto-fill", Toast.LENGTH_SHORT).show()
            return
        }
        val escapedUser = jsEscape(routerUser)
        val escapedPass = jsEscape(routerPass)
        val script = """
            (function() {
                function setVal(el, val) {
                    if (!el) return false;
                    el.focus();
                    el.value = val;
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                    el.dispatchEvent(new Event('keyup', { bubbles: true }));
                    return true;
                }
                function fillDoc(doc) {
                    var userSelectors = [
                        '#Frm_Username', 'input[name="Frm_Username"]', 'input[id="Frm_Username"]',
                        '#txt_Username', 'input[name="UserName"]', 'input[name="Username"]',
                        'input[name="username"]', 'input[id*="user" i]', 'input[name*="user" i]',
                        'input[type="text"]', 'input[type="email"]'
                    ];
                    var passSelectors = [
                        '#Frm_Password', 'input[name="Frm_Password"]', 'input[id="Frm_Password"]',
                        '#txt_Password', 'input[name="PassWord"]', 'input[name="Password"]',
                        'input[name="password"]', 'input[type="password"]'
                    ];
                    var uFilled = false, pFilled = false;
                    for (var i = 0; i < userSelectors.length; i++) {
                        var el = doc.querySelector(userSelectors[i]);
                        if (el && (el.offsetParent !== null || el.type === 'text' || el.type === 'email')) {
                            uFilled = setVal(el, '$escapedUser');
                            break;
                        }
                    }
                    for (var j = 0; j < passSelectors.length; j++) {
                        var pw = doc.querySelector(passSelectors[j]);
                        if (pw && (pw.offsetParent !== null || pw.type === 'password')) {
                            pFilled = setVal(pw, '$escapedPass');
                            break;
                        }
                    }
                    return (uFilled ? 'U' : '') + (pFilled ? 'P' : '');
                }
                var status = fillDoc(document);
                if (!status) {
                    var frames = document.querySelectorAll('iframe, frame');
                    for (var k = 0; k < frames.length; k++) {
                        try {
                            var fdoc = frames[k].contentDocument || frames[k].contentWindow.document;
                            if (fdoc) {
                                var fstatus = fillDoc(fdoc);
                                if (fstatus) { status = fstatus; break; }
                            }
                        } catch (e) {}
                    }
                }
                return status;
            })();
        """.trimIndent()

        binding.webViewRouter.evaluateJavascript(script) { result ->
            val clean = result?.replace("\"", "").orEmpty()
            if (clean.contains("P") || clean.contains("U")) {
                Toast.makeText(this, "Auto-filled router login fields", Toast.LENGTH_SHORT).show()
            } else {
                Toast.makeText(this, "Open router login form and tap Auto-Fill", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun jsEscape(value: String): String {
        return value
            .replace("\\", "\\\\")
            .replace("'", "\\'")
            .replace("\n", "\\n")
            .replace("\r", "")
    }

    companion object {
        const val EXTRA_HOST = "extra_host"
        const val EXTRA_USER = "extra_user"
        const val EXTRA_PASS = "extra_pass"
    }
}
