package com.superwzbc.androidauth

import androidx.core.content.FileProvider

/**
 * 专用 APK 安装 FileProvider 子类，避免与 Tauri 默认 FileProvider 在 Manifest 合并时冲突。
 */
class ApkInstallFileProvider : FileProvider()
