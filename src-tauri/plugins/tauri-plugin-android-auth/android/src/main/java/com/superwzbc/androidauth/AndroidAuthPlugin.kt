package com.superwzbc.androidauth

import android.app.Activity
import android.util.Base64
import android.webkit.CookieManager
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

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
}
