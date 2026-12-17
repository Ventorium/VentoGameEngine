package com.ventogame.androidwebview

import android.content.Context
import android.util.Base64
import android.webkit.JavascriptInterface
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException

/**
 * `window.__ventoAndroid` 的原生桥接实现（`@JavascriptInterface`）。
 *
 * 边界说明：
 * - 方法集合与 `@ventogame/platform-android-webview` 的 `AndroidWebViewBridgeLike`
 *   核心方法一一对应：screen info / 生命周期出口 / SharedPreferences 存储 /
 *   应用私有目录文件 / 配额 / exitApp。
 * - 生命周期事件订阅（onResume/offResume 等）与可选 `request` 由页面胶水层
 *   （assets 内 JS）基于本桥和 `window.__ventoHost` 事件 hub 实现，不直接暴露为
 *   原生方法。
 * - 所有方法在 WebView JavaBridge 后台线程调用：本类不触碰 View / Activity UI，
 *   不做跨线程 UI 操作；`exitApp` 通过回调让 Activity 切回主线程结束。
 * - 文件范围严格限制在 APK assets 的 `vento/`（只读）与 app 私有目录
 *   `filesDir/vento-user/`（读写），并在读写前做 canonical 路径边界校验。
 * - 本文件为**未编译、未真机验证**的骨架代码，接口与安全意图可静态审查。
 */
class VentoBridge(
    context: Context,
    private val screenInfoProvider: () -> String,
    private val onExitRequested: () -> Unit,
    private val isTrustedPage: () -> Boolean,
) {
    private val appContext: Context = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val userDir: File = File(appContext.filesDir, USER_DIR_NAME).apply {
        if (!exists()) {
            mkdirs()
        }
    }

    /** 所有桥方法只对已确认加载本地 Vento assets 页面的主框架开放。 */
    private fun requireTrustedPage() {
        if (!isTrustedPage()) {
            throw SecurityException("bridge is only available to the local Vento page")
        }
    }

    @JavascriptInterface
    fun getScreenInfo(): String {
        requireTrustedPage()
        return screenInfoProvider()
    }

    @JavascriptInterface
    fun getUserDataPath(): String {
        requireTrustedPage()
        if (!userDir.exists() && !userDir.mkdirs()) {
            throw IOException("failed to create user data directory")
        }
        return userDir.canonicalPath
    }

    /**
     * 读取资源包或用户文件，返回单行 Base64 文本。
     * `scope` 为 `"package"`（APK assets 的 `vento/` 只读）或 `"user"`（私有目录）。
     */
    @JavascriptInterface
    fun readFile(path: String, scope: String?): String {
        requireTrustedPage()
        val bytes: ByteArray = when (scope ?: SCOPE_USER) {
            SCOPE_PACKAGE -> readPackageAssetBytes(path)
            SCOPE_USER -> {
                val file = resolveUserFile(path)
                if (!file.isFile) {
                    throw FileNotFoundException("not found: $path")
                }
                file.readBytes()
            }
            else -> throw IllegalArgumentException("invalid scope: $scope")
        }
        return Base64.encodeToString(bytes, Base64.NO_WRAP)
    }

    /**
     * 写入用户私有目录文件。`path` 是适配器拼接好的完整路径，必须位于用户目录内。
     * 失败抛出带上下文的 IOException（如磁盘满时保留 ENOSPC / No space left 文本供适配器映射）。
     */
    @JavascriptInterface
    fun writeFile(path: String, base64: String): Boolean {
        requireTrustedPage()
        val target = resolveUserFile(path)
        val bytes = try {
            Base64.decode(base64, Base64.DEFAULT)
        } catch (err: IllegalArgumentException) {
            throw IllegalArgumentException("invalid base64 data", err)
        }
        val parent = target.parentFile
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw IOException("failed to create parent directory for $path")
        }
        try {
            target.writeBytes(bytes)
        } catch (err: IOException) {
            throw IOException("write failed for $path: ${err.message}", err)
        }
        return true
    }

    @JavascriptInterface
    fun deleteFile(path: String): Boolean {
        requireTrustedPage()
        val target = resolveUserFile(path)
        if (!target.exists()) {
            throw FileNotFoundException("not found: $path")
        }
        if (!target.delete()) {
            throw IOException("failed to delete: $path")
        }
        return true
    }

    @JavascriptInterface
    fun fileExists(path: String, scope: String?): Boolean {
        requireTrustedPage()
        return try {
            when (scope ?: SCOPE_USER) {
                SCOPE_PACKAGE -> packageAssetExists(path)
                SCOPE_USER -> resolveUserFile(path).isFile
                else -> false
            }
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun stat(path: String, scope: String?): String {
        requireTrustedPage()
        val json = JSONObject()
        when (scope ?: SCOPE_USER) {
            SCOPE_PACKAGE -> {
                val exists = packageAssetExists(path)
                json.put("exists", exists)
                json.put("isDirectory", false)
            }
            SCOPE_USER -> {
                val target = resolveUserFile(path)
                val exists = target.exists()
                json.put("exists", exists)
                if (exists) {
                    json.put("size", target.length())
                    json.put("isDirectory", target.isDirectory)
                }
            }
            else -> throw IllegalArgumentException("invalid scope: $scope")
        }
        return json.toString()
    }

    /**
     * 返回 `{ total, used }`（字节）。`total` 为应用私有目录所在分区总容量，
     * `used` 为用户目录文件字节和；这是估算值，不是 Android 的 per-app 精确配额。
     */
    @JavascriptInterface
    fun getQuota(): String {
        requireTrustedPage()
        val json = JSONObject()
        json.put("total", maxOf(0L, userDir.totalSpace))
        json.put("used", directoryBytes(userDir))
        return json.toString()
    }

    @JavascriptInterface
    fun storageGet(key: String): String? {
        requireTrustedPage()
        return prefs.getString(key, null)
    }

    @JavascriptInterface
    fun storageSet(key: String, value: String): Boolean {
        requireTrustedPage()
        return prefs.edit().putString(key, value).commit()
    }

    @JavascriptInterface
    fun storageRemove(key: String): Boolean {
        requireTrustedPage()
        return prefs.edit().remove(key).commit()
    }

    @JavascriptInterface
    fun storageKeys(): String {
        requireTrustedPage()
        return JSONArray(prefs.all.keys.toList()).toString()
    }

    @JavascriptInterface
    fun exitApp() {
        requireTrustedPage()
        onExitRequested()
    }

    // ── 路径安全与文件辅助 ─────────────────────────────────────────

    private fun normalizePackagePath(path: String): String {
        if (path.isEmpty() || path.contains('\\') || path.contains("://")) {
            throw IllegalArgumentException("invalid package path")
        }
        val segments = path.split('/').filter { it.isNotEmpty() }
        if (segments.isEmpty() || segments.any { it == "." || it == ".." }) {
            throw IllegalArgumentException("invalid package path")
        }
        return segments.joinToString("/")
    }

    private fun readPackageAssetBytes(path: String): ByteArray {
        val normalized = normalizePackagePath(path)
        val assetPath = "$ASSET_ROOT/$normalized"
        val stream = try {
            appContext.assets.open(assetPath)
        } catch (_: FileNotFoundException) {
            throw FileNotFoundException("not found: $path")
        } catch (err: IOException) {
            throw IOException("failed to open asset: $path", err)
        }
        return stream.use { it.readBytes() }
    }

    private fun packageAssetExists(path: String): Boolean {
        val normalized = try {
            normalizePackagePath(path)
        } catch (_: IllegalArgumentException) {
            return false
        }
        return try {
            appContext.assets.open("$ASSET_ROOT/$normalized").use { true }
        } catch (_: IOException) {
            false
        }
    }

    /**
     * 把任意传入路径解析为 app 私有用户目录内的规范文件路径；
     * 任何越界（`..`、绝对路径、符号链接逃逸、目录本身）都抛 SecurityException。
     */
    private fun resolveUserFile(path: String): File {
        if (path.isEmpty() || path.contains('\\')) {
            throw IllegalArgumentException("invalid user path")
        }
        val root = try {
            userDir.canonicalFile
        } catch (err: IOException) {
            throw IOException("failed to resolve user data directory", err)
        }
        val candidate = try {
            File(path).canonicalFile
        } catch (err: IOException) {
            throw IllegalArgumentException("invalid user path: $path", err)
        }
        val rootPrefix = root.path + File.separator
        if (candidate == root || !candidate.path.startsWith(rootPrefix)) {
            throw SecurityException("path escapes user data directory: $path")
        }
        return candidate
    }

    private fun directoryBytes(dir: File): Long {
        var total = 0L
        val entries = dir.listFiles() ?: return 0L
        for (entry in entries) {
            total += when {
                entry.isDirectory -> directoryBytes(entry)
                entry.isFile -> entry.length()
                else -> 0L
            }
        }
        return total
    }

    companion object {
        private const val PREFS_NAME = "vento_core"
        private const val USER_DIR_NAME = "vento-user"
        private const val ASSET_ROOT = "vento"
        private const val SCOPE_PACKAGE = "package"
        private const val SCOPE_USER = "user"
    }
}
