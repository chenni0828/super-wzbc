package com.superwzbc.androidauth

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebStorage
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File
import java.util.Locale

@InvokeArg
class OpenAuthSessionArgs {
    lateinit var title: String
    lateinit var url: String
    var clearBrowsingData: Boolean = false
    var interceptHosts: List<String> = emptyList()
}

@InvokeArg
class PollAuthSessionArgs {
    var urls: List<String> = emptyList()
}

@InvokeArg
class NavigateAuthSessionArgs {
    lateinit var url: String
}

@InvokeArg
class SetAuthTitleArgs {
    lateinit var title: String
}

@InvokeArg
class BytesArgs {
    lateinit var dataBase64: String
}

@InvokeArg
class InstallApkArgs {
    lateinit var filePath: String
}

@InvokeArg
class SetSystemBarsThemeArgs {
    var dark: Boolean = false
}

@InvokeArg
class ShareFileArgs {
    lateinit var filePath: String
    var mimeType: String = "text/plain"
    var title: String = "导出诊断日志"
}

@TauriPlugin
class AndroidAuthPlugin(private val activity: Activity) : Plugin(activity) {
    @Volatile
    private var activeDialog: AuthWebViewDialog? = null

    private var hostWebView: WebView? = null
    private var lastInjectedSafeAreaKey: String? = null
    private val webViewLayoutListener =
        View.OnLayoutChangeListener { view, _, _, _, _, _, _, _, _ ->
            val target = view as? WebView ?: return@OnLayoutChangeListener
            pushSafeAreaInsetsToWebView(target)
        }

    override fun load(webView: WebView) {
        super.load(webView)
        hostWebView?.removeOnLayoutChangeListener(webViewLayoutListener)
        hostWebView = webView
        lastInjectedSafeAreaKey = null
        webView.addOnLayoutChangeListener(webViewLayoutListener)
        webView.post {
            pushSafeAreaInsetsToWebView(webView)
        }
    }

    override fun onDestroy(activity: AppCompatActivity) {
        super.onDestroy(activity)
        val currentWebView = hostWebView
        hostWebView = null
        lastInjectedSafeAreaKey = null
        if (currentWebView != null) {
            activity.runOnUiThread {
                currentWebView.removeOnLayoutChangeListener(webViewLayoutListener)
            }
        }
        val current = activeDialog
        activeDialog = null
        if (current != null) {
            activity.runOnUiThread {
                current.close()
            }
        }
    }

    private fun readSafeAreaInsetsDp(anchorView: View? = null): Map<String, Double> {
        val decor = activity.window.decorView
        val target = anchorView
            ?: hostWebView
            ?: activity.findViewById<View>(android.R.id.content)
            ?: decor
        val density = activity.resources.displayMetrics.density.coerceAtLeast(1f)
        val rootInsets = ViewCompat.getRootWindowInsets(target)
        val bars = rootInsets?.getInsets(
            WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        )

        val topPx: Int
        val rightPx: Int
        val bottomPx: Int
        val leftPx: Int

        if (bars != null) {
            if (target.width > 0 && target.height > 0 && decor.width > 0 && decor.height > 0) {
                val loc = IntArray(2)
                target.getLocationInWindow(loc)
                val rightGap = (decor.width - (loc[0] + target.width)).coerceAtLeast(0)
                val bottomGap = (decor.height - (loc[1] + target.height)).coerceAtLeast(0)
                topPx = (bars.top - loc[1]).coerceAtLeast(0)
                leftPx = (bars.left - loc[0]).coerceAtLeast(0)
                rightPx = (bars.right - rightGap).coerceAtLeast(0)
                bottomPx = (bars.bottom - bottomGap).coerceAtLeast(0)
            } else {
                topPx = bars.top
                rightPx = bars.right
                bottomPx = bars.bottom
                leftPx = bars.left
            }
        } else {
            val resId = activity.resources.getIdentifier("status_bar_height", "dimen", "android")
            topPx = if (resId > 0) activity.resources.getDimensionPixelSize(resId) else 0
            rightPx = 0
            bottomPx = 0
            leftPx = 0
        }

        return mapOf(
            "top" to (topPx / density).toDouble(),
            "right" to (rightPx / density).toDouble(),
            "bottom" to (bottomPx / density).toDouble(),
            "left" to (leftPx / density).toDouble()
        )
    }

    private fun pushSafeAreaInsetsToWebView(webView: WebView) {
        if (activity.isFinishing || activity.isDestroyed) return
        val insets = readSafeAreaInsetsDp(webView)
        val top = String.format(Locale.US, "%.2f", insets["top"] ?: 0.0)
        val right = String.format(Locale.US, "%.2f", insets["right"] ?: 0.0)
        val bottom = String.format(Locale.US, "%.2f", insets["bottom"] ?: 0.0)
        val left = String.format(Locale.US, "%.2f", insets["left"] ?: 0.0)
        val key = "$top|$right|$bottom|$left"
        if (key == lastInjectedSafeAreaKey) return
        lastInjectedSafeAreaKey = key

        val js =
            "(function(){var s=document.documentElement&&document.documentElement.style;if(!s)return;" +
                "s.setProperty('--native-safe-top','${top}px');" +
                "s.setProperty('--native-safe-right','${right}px');" +
                "s.setProperty('--native-safe-bottom','${bottom}px');" +
                "s.setProperty('--native-safe-left','${left}px');})();"
        webView.evaluateJavascript(js, null)
    }

    @Command
    fun getSafeAreaInsets(invoke: Invoke) {
        if (activity.isFinishing || activity.isDestroyed) {
            invoke.resolveObject(
                mapOf("top" to 0.0, "right" to 0.0, "bottom" to 0.0, "left" to 0.0)
            )
            return
        }

        activity.runOnUiThread {
            try {
                val insets = readSafeAreaInsetsDp()
                hostWebView?.let { pushSafeAreaInsetsToWebView(it) }
                invoke.resolveObject(insets)
            } catch (ex: Exception) {
                invoke.reject("读取 Android 安全区边距失败：${ex.message}")
            }
        }
    }

    @Command
    fun openAuthSession(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(OpenAuthSessionArgs::class.java)
        } catch (ex: Exception) {
            invoke.reject("解析授权弹窗参数失败：${ex.message}")
            return
        }

        if (activity.isFinishing || activity.isDestroyed) {
            invoke.reject("当前 Android 界面已关闭，无法启动授权窗口")
            return
        }

        activity.runOnUiThread {
            try {
                activeDialog?.close()
                var createdDialog: AuthWebViewDialog? = null
                val dialog = AuthWebViewDialog(
                    activity = activity,
                    initialTitle = args.title,
                    initialUrl = args.url,
                    clearBrowsingData = args.clearBrowsingData,
                    interceptHosts = args.interceptHosts
                ) {
                    if (activeDialog === createdDialog) {
                        activeDialog = null
                    }
                }
                createdDialog = dialog
                activeDialog = dialog
                dialog.show()
                invoke.resolve()
            } catch (ex: Exception) {
                activeDialog = null
                invoke.reject("打开 Android 授权 WebView 失败：${ex.message}")
            }
        }
    }

    @Command
    fun pollAuthSession(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(PollAuthSessionArgs::class.java)
        } catch (ex: Exception) {
            invoke.reject("解析 Cookie 轮询参数失败：${ex.message}")
            return
        }

        try {
            val dialog = activeDialog
            val alive = dialog?.isAlive == true
            val currentUrl = dialog?.currentUrl ?: ""
            val cookiesByUrl = HashMap<String, String>()
            if (alive && args.urls.isNotEmpty()) {
                val cookieManager = CookieManager.getInstance()
                for (url in args.urls) {
                    val raw = cookieManager.getCookie(url)
                    if (!raw.isNullOrBlank()) {
                        cookiesByUrl[url] = raw
                    }
                }
            }
            invoke.resolveObject(
                mapOf(
                    "alive" to alive,
                    "currentUrl" to currentUrl,
                    "cookiesByUrl" to cookiesByUrl
                )
            )
        } catch (ex: Exception) {
            invoke.reject("读取 Android CookieManager 失败：${ex.message}")
        }
    }

    @Command
    fun navigateAuthSession(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(NavigateAuthSessionArgs::class.java)
        } catch (ex: Exception) {
            invoke.reject("解析导航参数失败：${ex.message}")
            return
        }

        activity.runOnUiThread {
            try {
                activeDialog?.navigate(args.url)
                invoke.resolve()
            } catch (ex: Exception) {
                invoke.reject("Android 授权页导航失败：${ex.message}")
            }
        }
    }

    @Command
    fun setAuthTitle(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(SetAuthTitleArgs::class.java)
        } catch (ex: Exception) {
            invoke.reject("解析标题参数失败：${ex.message}")
            return
        }

        activity.runOnUiThread {
            try {
                activeDialog?.setTitle(args.title)
                invoke.resolve()
            } catch (ex: Exception) {
                invoke.reject("更新授权页标题失败：${ex.message}")
            }
        }
    }

    @Command
    fun closeAuthSession(invoke: Invoke) {
        activity.runOnUiThread {
            try {
                val dialog = activeDialog
                activeDialog = null
                dialog?.close()
                invoke.resolve()
            } catch (ex: Exception) {
                invoke.reject("关闭 Android 授权页失败：${ex.message}")
            }
        }
    }

    @Command
    fun protectBytes(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(BytesArgs::class.java)
            val plain = Base64.decode(args.dataBase64, Base64.DEFAULT)
            val sealed = KeystoreCipher.protect(plain)
            val encoded = Base64.encodeToString(sealed, Base64.NO_WRAP)
            invoke.resolveObject(mapOf("dataBase64" to encoded))
        } catch (ex: Exception) {
            invoke.reject("AndroidKeyStore 加密失败：${ex.message}")
        }
    }

    @Command
    fun unprotectBytes(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(BytesArgs::class.java)
            val sealed = Base64.decode(args.dataBase64, Base64.DEFAULT)
            val plain = KeystoreCipher.unprotect(sealed)
            val encoded = Base64.encodeToString(plain, Base64.NO_WRAP)
            invoke.resolveObject(mapOf("dataBase64" to encoded))
        } catch (ex: Exception) {
            invoke.reject("AndroidKeyStore 解密失败：${ex.message}")
        }
    }

    @Command
    fun installApk(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(InstallApkArgs::class.java)
        } catch (ex: Exception) {
            invoke.reject("解析 APK 安装参数失败：${ex.message}")
            return
        }

        val apkFile = File(args.filePath)
        if (!apkFile.exists() || !apkFile.isFile || apkFile.length() <= 0L) {
            invoke.reject("待安装的 APK 文件不存在或为空")
            return
        }
        if (!apkFile.name.endsWith(".apk", ignoreCase = true)) {
            invoke.reject("仅允许安装 .apk 格式安装包")
            return
        }

        if (activity.isFinishing || activity.isDestroyed) {
            invoke.reject("当前 Android 界面已关闭，无法调起安装器")
            return
        }

        activity.runOnUiThread {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                    !activity.packageManager.canRequestPackageInstalls()
                ) {
                    val settingsIntent = Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${activity.packageName}")
                    ).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    activity.startActivity(settingsIntent)
                    invoke.resolveObject(
                        mapOf(
                            "launched" to false,
                            "needsPermission" to true,
                            "message" to "请在系统设置中开启「允许安装来自此来源的应用」，开启后返回点击「授权后继续安装」即可直接安装（无需重新下载）。"
                        )
                    )
                    return@runOnUiThread
                }

                val authority = "${activity.packageName}.superwzbc.apkprovider"
                val apkUri = FileProvider.getUriForFile(activity, authority, apkFile)
                val installIntent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(apkUri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                activity.startActivity(installIntent)
                invoke.resolveObject(
                    mapOf(
                        "launched" to true,
                        "needsPermission" to false,
                        "message" to "已调起系统安装器，请按提示完成覆盖升级。"
                    )
                )
            } catch (ex: Exception) {
                invoke.reject("调起 Android 系统安装器失败：${ex.message}")
            }
        }
    }

    @Command
    fun setSystemBarsTheme(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(SetSystemBarsThemeArgs::class.java)
        } catch (ex: Exception) {
            invoke.reject("解析系统栏主题参数失败：${ex.message}")
            return
        }

        if (activity.isFinishing || activity.isDestroyed) {
            invoke.resolve()
            return
        }

        activity.runOnUiThread {
            try {
                val window = activity.window
                val controller = WindowCompat.getInsetsController(window, window.decorView)
                controller.isAppearanceLightStatusBars = !args.dark
                controller.isAppearanceLightNavigationBars = !args.dark
                window.decorView.setBackgroundColor(if (args.dark) Color.BLACK else Color.WHITE)
                invoke.resolve()
            } catch (ex: Exception) {
                invoke.reject("同步 Android 状态栏主题失败：${ex.message}")
            }
        }
    }

    @Command
    fun clearWebViewData(invoke: Invoke) {
        activity.runOnUiThread {
            try {
                val current = activeDialog
                activeDialog = null
                current?.close()

                val cookieManager = CookieManager.getInstance()
                cookieManager.removeAllCookies {
                    try {
                        cookieManager.flush()
                        WebStorage.getInstance().deleteAllData()
                        invoke.resolve()
                    } catch (ex: Exception) {
                        invoke.reject("清理 Android WebView 数据失败：${ex.message}")
                    }
                }
            } catch (ex: Exception) {
                invoke.reject("清理 Android WebView 数据失败：${ex.message}")
            }
        }
    }

    @Command
    fun shareFile(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(ShareFileArgs::class.java)
        } catch (ex: Exception) {
            invoke.reject("解析文件分享参数失败：${ex.message}")
            return
        }

        val targetFile = File(args.filePath)
        if (!targetFile.exists() || !targetFile.isFile || targetFile.length() <= 0L) {
            invoke.reject("待分享的日志文件不存在或为空")
            return
        }

        if (activity.isFinishing || activity.isDestroyed) {
            invoke.reject("当前 Android 界面已关闭，无法调起系统分享")
            return
        }

        activity.runOnUiThread {
            try {
                val authority = "${activity.packageName}.superwzbc.apkprovider"
                val fileUri = FileProvider.getUriForFile(activity, authority, targetFile)
                val mime = args.mimeType.ifBlank { "text/plain" }
                val shareTitle = args.title.ifBlank { "导出诊断日志" }

                val sendIntent = Intent(Intent.ACTION_SEND).apply {
                    type = mime
                    putExtra(Intent.EXTRA_STREAM, fileUri)
                    putExtra(Intent.EXTRA_SUBJECT, targetFile.name)
                    clipData = ClipData.newUri(activity.contentResolver, targetFile.name, fileUri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                val chooser = Intent.createChooser(sendIntent, shareTitle).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                activity.startActivity(chooser)
                invoke.resolve()
            } catch (ex: Exception) {
                invoke.reject("调起 Android 系统分享面板失败：${ex.message}")
            }
        }
    }
}
