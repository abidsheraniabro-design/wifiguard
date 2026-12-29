package com.abidsherani.wifiguard

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.os.Bundle
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import com.abidsherani.wifiguard.databinding.ActivityWebAdminBinding

class WebAdminActivity : AppCompatActivity() {

    private lateinit var binding: ActivityWebAdminBinding
    private lateinit var prefs: PrefsManager

    private var username: String = ""
    private var password: String = ""
    private var routerUrl: String = "http://192.168.1.1"

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        ThemeManager.applyTheme(this)
        super.onCreate(savedInstanceState)
        binding = ActivityWebAdminBinding.inflate(layoutInflater)
        setContentView(binding.root)

        prefs = PrefsManager(this)

        val ip = intent.getStringExtra(MainActivity.EXTRA_IP)?.ifBlank { null } ?: prefs.getIp()
        routerUrl = RouterClient.normalizeBaseUrl(ip)
        username = intent.getStringExtra(MainActivity.EXTRA_USERNAME) ?: prefs.getUsername()
        password = intent.getStringExtra(MainActivity.EXTRA_PASSWORD) ?: prefs.getPassword()

        binding.tvWebTitle.text = "Router: $routerUrl"
        binding.btnBackWeb.setOnClickListener { onBackPressedDispatcher.onBackPressed() }
        binding.btnReloadWeb.setOnClickListener { binding.webViewAdmin.reload() }

        setupWebView()
        binding.webViewAdmin.loadUrl(routerUrl)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        val webView = binding.webViewAdmin
        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.loadsImagesAutomatically = true
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.builtInZoomControls = true
        settings.displayZoomControls = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        settings.userAgentString = settings.userAgentString + " WiFiGuard/1.0"

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                binding.progressWeb.visibility = View.VISIBLE
                binding.progressWeb.progress = 10
                super.onPageStarted(view, url, favicon)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                binding.progressWeb.visibility = View.GONE
                binding.tvWebTitle.text = url ?: routerUrl
                injectAutoFill(view)
                super.onPageFinished(view, url)
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                binding.progressWeb.progress = newProgress
                binding.progressWeb.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }
        }
    }

    private fun injectAutoFill(view: WebView?) {
        if (view == null) return
        if (username.isBlank() && password.isBlank()) return

        val safeUser = escapeJs(username)
        val safePass = escapeJs(password)

        val js = """
            (function() {
              try {
                var u = '$safeUser';
                var p = '$safePass';
                function setVal(el, val) {
                  if (!el || !val) return;
                  el.focus();
                  el.value = val;
                  el.dispatchEvent(new Event('input', {bubbles:true}));
                  el.dispatchEvent(new Event('change', {bubbles:true}));
                }
                var pass = document.querySelector('input[type="password"]');
                if (pass) setVal(pass, p);
                var userSelectors = [
                  'input[name="Username"]','input[name="username"]','input[id="Username"]','input[id="username"]',
                  'input[name="user"]','input[id="user"]','input[name="loginUsername"]','input[name="Frm_Username"]',
                  'input[type="text"]','input:not([type])'
                ];
                var user = null;
                for (var i=0;i<userSelectors.length;i++) {
                  var cand = document.querySelector(userSelectors[i]);
                  if (cand && cand !== pass) { user = cand; break; }
                }
                if (!user) {
                  var inputs = Array.from(document.querySelectorAll('input'));
                  user = inputs.find(function(i){ return i.type !== 'password' && i.type !== 'hidden' && i.type !== 'submit'; });
                }
                if (user) setVal(user, u);
                return true;
              } catch(e) { return false; }
            })();
        """.trimIndent()

        view.evaluateJavascript(js, null)
        Toast.makeText(this, "Auto-fill attempted (if login form detected)", Toast.LENGTH_SHORT).show()
    }

    private fun escapeJs(value: String): String {
        return value
            .replace("\\", "\\\\")
            .replace("'", "\\'")
            .replace("\n", "\\n")
            .replace("\r", "")
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (binding.webViewAdmin.canGoBack()) {
            binding.webViewAdmin.goBack()
        } else {
            super.onBackPressed()
        }
    }
}
