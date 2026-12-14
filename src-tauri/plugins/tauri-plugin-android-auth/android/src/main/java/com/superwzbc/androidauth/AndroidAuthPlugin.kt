package com.superwzbc.androidauth

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.WebStorage
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File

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

    override fun onDestroy(activity: AppCompatActivity) {
        super.onDestroy(activity)
        val current = activeDialog
        activeDialog = null
        if (current != null) {
            activity.runOnUiThread {
                current.close()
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
