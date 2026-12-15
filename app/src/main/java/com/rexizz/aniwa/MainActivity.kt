package com.rexizz.aniwa

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import java.net.HttpURLConnection
import java.net.URL

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var loadingOverlay: LinearLayout
    private lateinit var statusLabel: TextView
    private val handler = Handler(Looper.getMainLooper())
    private var loaded = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        requestNotifPermission()
        startBotService()

        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#0B141A"))
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#0B141A"))
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            }
            webChromeClient = WebChromeClient()
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    loadingOverlay.visibility = View.GONE
                }
            }
        }

        statusLabel = TextView(this).apply {
            text = NodeService.statusText
            setTextColor(Color.parseColor("#E9EDEF"))
            textSize = 15f
            gravity = Gravity.CENTER
            setPadding(48, 32, 48, 0)
        }

        loadingOverlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#0B141A"))
            addView(ProgressBar(this@MainActivity))
            addView(statusLabel)
        }

        root.addView(webView)
        root.addView(loadingOverlay)
        setContentView(root)

        waitForServerAndLoad()
    }

    private fun startBotService() {
        val intent = Intent(this, NodeService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent)
        } else {
            startService(intent)
        }
    }

    private fun requestNotifPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                ActivityCompat.requestPermissions(
                    this,
                    arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                    101
                )
            }
        }
    }

    private fun waitForServerAndLoad() {
        if (loaded) return
        statusLabel.text = NodeService.statusText
        Thread {
            var ready = false
            try {
                val conn = URL("http://127.0.0.1:3000/api/state").openConnection() as HttpURLConnection
                conn.connectTimeout = 800
                conn.readTimeout = 800
                if (conn.responseCode == 200) ready = true
                conn.disconnect()
            } catch (_: Exception) {}

            handler.post {
                statusLabel.text = NodeService.statusText
                if (ready && !loaded) {
                    loaded = true
                    webView.loadUrl("http://127.0.0.1:3000/")
                } else if (!loaded) {
                    handler.postDelayed({ waitForServerAndLoad() }, 450)
                }
            }
        }.start()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (this::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }
}
