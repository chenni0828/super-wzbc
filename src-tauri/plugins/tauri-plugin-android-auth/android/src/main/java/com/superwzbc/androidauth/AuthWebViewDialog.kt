package com.superwzbc.androidauth

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Message
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.Window
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

/**
 * Android 原生全屏模态授权 WebView 弹窗：
 * - 顶部栏展示实时状态标题，支持关闭、网页后退、刷新；
 * - 完整拦截 target="_blank" / window.open 校内与学习通新窗口；
 * - 支持拉起微信/企业微信/钉钉等第三方登录 Scheme；
 * - 在 onPageStarted / doUpdateVisitedHistory / onPageFinished 实时同步 SPA Hash URL；
 * - Cookie 通过 Android 原生 CookieManager 读取（支持 HttpOnly / Secure）。
 */
class AuthWebViewDialog(
    private val activity: Activity,
    initialTitle: String,
    private val initialUrl: String,
    private val clearBrowsingData: Boolean,
    private val interceptHosts: List<String>,
    private val onClosed: () -> Unit
) {
    private val dialog: Dialog
    private val titleView: TextView
    private val progressBar: ProgressBar
    private val webView: WebView

    @Volatile
    private var destroyed: Boolean = false

    @Volatile
    var isAlive: Boolean = true
        private set

    @Volatile
    var currentUrl: String = initialUrl
        private set

    init {
        val isDark = (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        val surfaceColor = if (isDark) Color.parseColor("#0E0F12") else Color.parseColor("#FFFFFF")
        val dividerColor = if (isDark) Color.parseColor("#24262D") else Color.parseColor("#E5E7EB")
        val textPrimary = if (isDark) Color.parseColor("#F5F6F8") else Color.parseColor("#111827")

        dialog = Dialog(activity, android.R.style.Theme_DeviceDefault_NoActionBar)
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE)
        dialog.setCancelable(true)
        dialog.setCanceledOnTouchOutside(false)

        val root = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(surfaceColor)
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        // 顶部工具栏
        val toolbar = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(surfaceColor)
            setPadding(dp(8), dp(4), dp(8), dp(4))
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(52)
            )
        }

        val closeBtn = createIconButton("✕", textPrimary, "关闭授权页") {
            close()
        }
        val backBtn = createIconButton("←", textPrimary, "返回上一页") {
            if (!destroyed && webView.canGoBack()) {
                webView.goBack()
            } else {
                close()
            }
        }

        titleView = TextView(activity).apply {
            text = initialTitle
            setTextColor(textPrimary)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            isSingleLine = true
            ellipsize = TextUtils.TruncateAt.END
            setPadding(dp(6), 0, dp(6), 0)
            layoutParams = LinearLayout.LayoutParams(
                0,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                1f
            )
        }

        val reloadBtn = createIconButton("↻", textPrimary, "刷新页面") {
            if (!destroyed) {
                webView.reload()
            }
        }

        toolbar.addView(closeBtn)
        toolbar.addView(backBtn)
        toolbar.addView(titleView)
        toolbar.addView(reloadBtn)

        progressBar = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 0
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(3)
            )
        }

        val divider = View(activity).apply {
            setBackgroundColor(dividerColor)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(1)
            )
        }

        webView = WebView(activity).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
        }
        configureWebView(webView)

        root.addView(toolbar)
        root.addView(progressBar)
        root.addView(divider)
        root.addView(webView)

        dialog.setContentView(root)
        dialog.window?.let { win ->
            win.setLayout(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            @Suppress("DEPRECATION")
            win.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
            WindowCompat.setDecorFitsSystemWindows(win, false)
            val insetsController = WindowCompat.getInsetsController(win, win.decorView)
            insetsController.isAppearanceLightStatusBars = !isDark
            insetsController.isAppearanceLightNavigationBars = !isDark
        }

        ViewCompat.setOnApplyWindowInsetsListener(root) { view, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime()
            )
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            windowInsets
        }

        dialog.setOnKeyListener { _, keyCode, event ->
            if (keyCode == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_UP) {
                if (!destroyed && webView.canGoBack()) {
                    webView.goBack()
                    return@setOnKeyListener true
                }
                close()
                return@setOnKeyListener true
            }
            false
        }

        dialog.setOnDismissListener {
            cleanup()
        }
    }

    fun show() {
        if (destroyed || activity.isFinishing || activity.isDestroyed) {
            isAlive = false
            return
        }
        dialog.show()
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)

        if (clearBrowsingData) {
            cookieManager.removeAllCookies {
                cookieManager.flush()
                activity.runOnUiThread {
                    if (!destroyed && isAlive) {
                        webView.clearCache(true)
                        webView.clearHistory()
                        webView.clearFormData()
                        currentUrl = initialUrl
                        webView.loadUrl(initialUrl)
                    }
                }
            }
        } else {
            currentUrl = initialUrl
            webView.loadUrl(initialUrl)
        }
    }

    fun navigate(url: String) {
        if (destroyed || !isAlive) return
        currentUrl = url
        webView.loadUrl(url)
    }

    fun setTitle(title: String) {
        if (destroyed || !isAlive) return
        titleView.text = title
    }

    fun close() {
        if (destroyed) return
        try {
            CookieManager.getInstance().flush()
        } catch (_: Throwable) {
        }
        if (dialog.isShowing) {
            dialog.dismiss()
        } else {
            cleanup()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView(targetWebView: WebView) {
        targetWebView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            @Suppress("DEPRECATION")
            allowFileAccessFromFileURLs = false
            @Suppress("DEPRECATION")
            allowUniversalAccessFromFileURLs = false
            javaScriptCanOpenWindowsAutomatically = true
            setSupportMultipleWindows(true)
            setSupportZoom(true)
            builtInZoomControls = true
            displayZoomControls = false
            useWideViewPort = true
            // 保留 MIXED_CONTENT_COMPATIBILITY_MODE 以兼容温州商学院校园旧页（如 http://qd.wzbc.edu.cn）
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            cacheMode = WebSettings.LOAD_DEFAULT
        }

        targetWebView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                val uri = request.url ?: return false
                val scheme = uri.scheme?.lowercase().orEmpty()
                if (scheme == "http" || scheme == "https") {
                    currentUrl = uri.toString()
                    return false
                }
                return handleExternalScheme(uri)
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                if (!url.isNullOrBlank()) {
                    currentUrl = url
                }
                super.onPageStarted(view, url, favicon)
            }

            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                if (!url.isNullOrBlank()) {
                    currentUrl = url
                }
                try {
                    CookieManager.getInstance().flush()
                } catch (_: Throwable) {
                }
                super.doUpdateVisitedHistory(view, url, isReload)
            }

            override fun onPageFinished(view: WebView, url: String?) {
                if (!url.isNullOrBlank()) {
                    currentUrl = url
                }
                try {
                    CookieManager.getInstance().flush()
                } catch (_: Throwable) {
                }
                super.onPageFinished(view, url)
            }
        }

        targetWebView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (destroyed) return
                if (newProgress in 1..99) {
                    progressBar.visibility = View.VISIBLE
                    progressBar.progress = newProgress
                } else {
                    progressBar.visibility = View.GONE
                }
            }

            override fun onCreateWindow(
                view: WebView,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message?
            ): Boolean {
                val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                val tempWebView = WebView(activity)
                tempWebView.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        childView: WebView,
                        request: WebResourceRequest
                    ): Boolean {
                        val uri = request.url
                        val urlStr = uri?.toString().orEmpty()
                        val scheme = uri?.scheme?.lowercase().orEmpty()
                        if (scheme == "http" || scheme == "https") {
                            if (shouldInterceptInApp(uri)) {
                                currentUrl = urlStr
                                targetWebView.loadUrl(urlStr)
                            } else {
                                openExternally(uri)
                            }
                        } else if (uri != null) {
                            handleExternalScheme(uri)
                        }
                        childView.post {
                            childView.stopLoading()
                            childView.destroy()
                        }
                        return true
                    }
                }
                transport.webView = tempWebView
                resultMsg.sendToTarget()
                return true
            }
        }
    }

    private fun shouldInterceptInApp(uri: Uri?): Boolean {
        val host = uri?.host?.lowercase() ?: return false
        return interceptHosts.any { allowed ->
            val normalized = allowed.trim().lowercase().trimStart('.')
            normalized.isNotEmpty() && (host == normalized || host.endsWith(".$normalized"))
        }
    }

    private fun handleExternalScheme(uri: Uri): Boolean {
        val urlStr = uri.toString()
        val scheme = uri.scheme?.lowercase().orEmpty()
        if (scheme == "about" || scheme == "javascript" || scheme == "data" || scheme == "blob") {
            return false
        }
        return try {
            val intent = if (scheme == "intent") {
                Intent.parseUri(urlStr, Intent.URI_INTENT_SCHEME)
            } else {
                Intent(Intent.ACTION_VIEW, uri)
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            activity.startActivity(intent)
            true
        } catch (_: ActivityNotFoundException) {
            if (scheme == "intent") {
                try {
                    val parsed = Intent.parseUri(urlStr, Intent.URI_INTENT_SCHEME)
                    val fallback = parsed.getStringExtra("browser_fallback_url")
                    if (!fallback.isNullOrBlank()) {
                        currentUrl = fallback
                        webView.loadUrl(fallback)
                        return true
                    }
                } catch (_: Throwable) {
                }
            }
            Toast.makeText(activity, "未检测到对应客户端，请使用账号密码继续登录", Toast.LENGTH_SHORT).show()
            true
        } catch (_: Throwable) {
            true
        }
    }

    private fun openExternally(uri: Uri) {
        try {
            val intent = Intent(Intent.ACTION_VIEW, uri).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(intent)
        } catch (_: Throwable) {
        }
    }

    private fun cleanup() {
        if (destroyed) return
        destroyed = true
        isAlive = false
        try {
            CookieManager.getInstance().flush()
        } catch (_: Throwable) {
        }
        try {
            (webView.parent as? ViewGroup)?.removeView(webView)
            webView.stopLoading()
            webView.webViewClient = WebViewClient()
            webView.webChromeClient = null
            webView.loadUrl("about:blank")
            webView.onPause()
            webView.removeAllViews()
            webView.destroy()
        } catch (_: Throwable) {
        }
        onClosed()
    }

    private fun createIconButton(
        symbol: String,
        textColor: Int,
        description: String,
        onClick: () -> Unit
    ): TextView {
        return TextView(activity).apply {
            text = symbol
            setTextColor(textColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
            gravity = Gravity.CENTER
            contentDescription = description
            layoutParams = LinearLayout.LayoutParams(dp(40), dp(40))
            setOnClickListener { onClick() }
        }
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            activity.resources.displayMetrics
        ).toInt()
    }
}
