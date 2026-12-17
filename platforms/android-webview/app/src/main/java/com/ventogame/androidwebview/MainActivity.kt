package com.ventogame.androidwebview

import android.app.Activity
import android.content.pm.ApplicationInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.View
import android.view.WindowInsets
import android.webkit.ConsoleMessage
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject
import java.io.File

/**
 * VentoGame Android WebView 容器骨架（**未编译、未真机验证**）。
 *
 * 架构：
 * - 原生只负责承载全屏 WebView、提供 `window.__ventoAndroid` 原生桥、
 *   限制导航与本地资源加载，并把 Activity 生命周期 / 尺寸 / 返回键 /
 *   低内存事件通过 `evaluateJavascript` 分发到页面 `window.__ventoHost` hub。
 * - 游戏与渲染逻辑全部在 WebView 页面内，经页面胶水层映射为
 *   `@ventogame/platform-android-webview` 的 `AndroidWebViewRuntime`
 *   （`bridge` = `__ventoAndroid` 包装 + `__ventoHost` 事件订阅；`page` = Canvas /
 *   rAF / 输入 / fetch / WebAudio 工厂）。
 * - 容器不实现 WebGPU / WebGL2 选择或降级；WebGPU 优先 / WebGL2 降级由上层按
 *   ADR-0011 顺序探测并在同一 Canvas 互斥时重建 Canvas 与资源。
 */
class MainActivity : Activity() {

    private lateinit var webView: WebView
    private var jsReady = false

    /** 仅当主框架当前页面是本地 Vento assets 页面时为 true；外部导航 / 重定向会立即置 false。 */
    @Volatile
    private var trustedPage = false

    @Volatile
    private var screenInfoJson: String = "{}"

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val debuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        // 仅 debug 构建允许 WebView 远程调试；release 构建保持关闭。
        WebView.setWebContentsDebuggingEnabled(debuggable)

        val userDir = File(filesDir, "vento-user")
        if (!userDir.exists()) {
            userDir.mkdirs()
        }
        screenInfoJson = buildScreenInfoJson(null)

        webView = WebView(this)
        configureWebView(webView)

        webView.addJavascriptInterface(
            VentoBridge(
                context = applicationContext,
                screenInfoProvider = { screenInfoJson },
                onExitRequested = { runOnUiThread { finish() } },
                isTrustedPage = { trustedPage },
            ),
            BRIDGE_NAME,
        )

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                // 只允许本地 assets 页面；外部 URL 一律拦截，避免 WebView 成为任意浏览器。
                return !isLocalAssetUrl(request.url.toString())
            }

            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean {
                return !isLocalAssetUrl(url)
            }

            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                trustedPage = isLocalAssetUrl(url)
                if (!trustedPage) {
                    jsReady = false
                }
            }

            override fun onPageFinished(view: WebView, url: String) {
                super.onPageFinished(view, url)
                trustedPage = isLocalAssetUrl(url)
                if (trustedPage) {
                    jsReady = true
                    dispatchHostEvent("resize")
                }
            }

            override fun onReceivedSslError(
                view: WebView,
                handler: SslErrorHandler,
                error: SslError,
            ) {
                // 资源加载一律不接受证书错误，避免 MITM 降级。
                handler.cancel()
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
                Log.d(
                    TAG,
                    "[web] ${consoleMessage.message()} " +
                        "(${consoleMessage.sourceId()}:${consoleMessage.lineNumber()})",
                )
                return true
            }
        }

        webView.setOnApplyWindowInsetsListener { _, insets ->
            screenInfoJson = buildScreenInfoJson(insets)
            insets
        }

        setContentView(webView)
        webView.loadUrl(LOAD_URL)
        webView.requestApplyInsets()
    }

    @Suppress("DEPRECATION")
    private fun configureWebView(view: WebView) {
        view.setBackgroundColor(Color.BLACK)
        view.isVerticalScrollBarEnabled = false
        view.isHorizontalScrollBarEnabled = false
        view.overScrollMode = View.OVER_SCROLL_NEVER
        view.settings.apply {
            javaScriptEnabled = true
            // 核心存储统一走 SharedPreferences（__ventoAndroid.storage*），不启用 WebView DOM Storage。
            domStorageEnabled = false
            databaseEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            allowFileAccessFromFileURLs = false
            allowUniversalAccessFromFileURLs = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            // 保持系统默认（需要用户手势才能播放媒体）；若产品需要自动播放，需另行评估
            // 并在真机验证 WebView 策略，不在此处盲目放开。
            mediaPlaybackRequiresUserGesture = true
        }
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        screenInfoJson = buildScreenInfoJson(webView.rootWindowInsets)
        webView.requestApplyInsets()
        dispatchHostEvent("resume")
    }

    override fun onPause() {
        dispatchHostEvent("pause")
        webView.onPause()
        super.onPause()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        screenInfoJson = buildScreenInfoJson(webView.rootWindowInsets)
        webView.requestApplyInsets()
        dispatchHostEvent("resize")
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        dispatchHostEvent("memoryWarning", "{\"level\":$level}")
    }

    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        if (!jsReady) {
            super.onBackPressed()
            return
        }
        // 交给页面 __ventoHost.backPressed()：返回 true 表示页面消费返回键，否则结束 Activity。
        webView.evaluateJavascript(BACK_SCRIPT) { result ->
            runOnUiThread {
                if (result != "true") {
                    finish()
                }
            }
        }
    }

    override fun onDestroy() {
        jsReady = false
        trustedPage = false
        webView.removeJavascriptInterface(BRIDGE_NAME)
        (webView.parent as? android.view.ViewGroup)?.removeView(webView)
        webView.destroy()
        super.onDestroy()
    }

    /**
     * 仅接受本 APK assets/vento/ 下的普通文件 URL：
     * 拒绝非 file scheme、非空 authority、编码或明文的 `..` 路径段与反斜杠。
     */
    private fun isLocalAssetUrl(url: String): Boolean {
        if (!url.startsWith(ASSET_BASE_URL)) return false
        val uri = Uri.parse(url)
        if (uri.scheme != "file" || !uri.authority.isNullOrEmpty()) return false
        val decoded = Uri.decode(uri.path ?: return false)
        if (decoded.contains("..") || decoded.contains('\\')) return false
        return decoded.startsWith("/android_asset/vento/")
    }

    private fun dispatchHostEvent(event: String, payloadJson: String = "null") {
        if (!jsReady) return
        val script = "(function(){try{" +
            "var h=window.__ventoHost;" +
            "if(h&&typeof h.dispatch==='function'){h.dispatch(${JSONObject.quote(event)},$payloadJson);}" +
            "}catch(e){}})()"
        webView.evaluateJavascript(script, null)
    }

    private fun buildScreenInfoJson(insets: WindowInsets?): String {
        val metrics = resources.displayMetrics
        val density = if (metrics.density > 0f) metrics.density.toDouble() else 1.0
        val widthDp = metrics.widthPixels.toDouble() / density
        val heightDp = metrics.heightPixels.toDouble() / density

        val orientation = if (
            resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
        ) {
            "landscape"
        } else {
            "portrait"
        }

        var topPx = 0
        var rightPx = 0
        var bottomPx = 0
        var leftPx = 0
        if (insets != null) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bars = insets.getInsets(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout(),
                )
                topPx = bars.top
                rightPx = bars.right
                bottomPx = bars.bottom
                leftPx = bars.left
            } else {
                @Suppress("DEPRECATION")
                topPx = insets.systemWindowInsetTop
                @Suppress("DEPRECATION")
                rightPx = insets.systemWindowInsetRight
                @Suppress("DEPRECATION")
                bottomPx = insets.systemWindowInsetBottom
                @Suppress("DEPRECATION")
                leftPx = insets.systemWindowInsetLeft
            }
        }

        val safeArea = JSONObject()
        safeArea.put("top", topPx.toDouble() / density)
        safeArea.put("right", rightPx.toDouble() / density)
        safeArea.put("bottom", bottomPx.toDouble() / density)
        safeArea.put("left", leftPx.toDouble() / density)

        val info = JSONObject()
        info.put("width", widthDp)
        info.put("height", heightDp)
        info.put("dpr", density)
        info.put("orientation", orientation)
        info.put("safeArea", safeArea)
        return info.toString()
    }

    companion object {
        private const val TAG = "VentoWebView"
        private const val BRIDGE_NAME = "__ventoAndroid"
        private const val ASSET_BASE_URL = "file:///android_asset/vento/"
        private const val LOAD_URL = "file:///android_asset/vento/index.html"
        private const val BACK_SCRIPT =
            "(function(){try{var h=window.__ventoHost;" +
                "return !!(h&&typeof h.backPressed==='function'&&h.backPressed());}" +
                "catch(e){return false;}})()"
    }
}
