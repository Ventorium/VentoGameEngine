/**
 * Android WebView 容器骨架（`platforms/android-webview/**`）静态检查：
 * - 骨架文件齐全、仅两个 Kotlin 源文件；
 * - Kotlin `@JavascriptInterface` 方法集合与适配器 `AndroidWebViewBridgeLike`
 *   核心方法对齐（生命周期订阅 / request 由页面胶水层补充）；
 * - Manifest 权限最小化（仅 INTERNET），备份 / 明文 / 硬件加速 / 导出配置正确；
 * - MainActivity WebView 安全设置、调试开关仅在 debuggable 时开启、导航白名单、
 *   生命周期事件分发、返回键与销毁清理存在；
 * - VentoBridge 使用 SharedPreferences、Base64、私有目录 canonical 边界校验；
 * - Gradle 配置无 AndroidX / 第三方依赖，版本仅声明且 README 明确未构建未真机验证；
 * - assets 占位页只提供 __ventoHost 事件 hub 骨架，不含游戏 / 引擎产物；
 * - README 记录未构建 / 未真机验证、桥映射、安全设置、真机清单与限制。
 *
 * 本测试**不执行 Gradle、不编译 Kotlin、不运行 Android**，仅做静态审查。
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_DIR = fileURLToPath(new URL('../', import.meta.url));
const CONTAINER_DIR = join(REPO_DIR, 'platforms/android-webview');
const APP_DIR = join(CONTAINER_DIR, 'app');
const MAIN_DIR = join(APP_DIR, 'src/main');
const JAVA_DIR = join(MAIN_DIR, 'java/com/ventogame/androidwebview');
const PACKAGE_DIR = join(REPO_DIR, 'packages/platform-android-webview');

function readRequired(path: string): string {
  expect(existsSync(path), `缺少文件：${path}`).toBe(true);
  return readFileSync(path, 'utf8');
}

function listFilesRecursive(dir: string): string[] {
  const output: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      output.push(...listFilesRecursive(full));
    } else {
      output.push(full);
    }
  }
  return output.sort();
}

const mainActivity = readRequired(join(JAVA_DIR, 'MainActivity.kt'));
const ventoBridge = readRequired(join(JAVA_DIR, 'VentoBridge.kt'));
const manifest = readRequired(join(MAIN_DIR, 'AndroidManifest.xml'));
const containerReadme = readRequired(join(CONTAINER_DIR, 'README.md'));
const placeholderHtml = readRequired(join(MAIN_DIR, 'assets/vento/index.html'));
const runtimeSource = readRequired(join(PACKAGE_DIR, 'src/runtime.ts'));

const kotlinBridgeMethods = [...ventoBridge.matchAll(/@JavascriptInterface\s+fun\s+(\w+)\s*\(/g)]
  .map((match) => match[1])
  .filter((name): name is string => name !== undefined)
  .sort();

describe('容器骨架：文件与结构', () => {
  test('必需文件齐全，Kotlin 源文件仅 MainActivity 与 VentoBridge', () => {
    for (const path of [
      'README.md',
      'settings.gradle.kts',
      'build.gradle.kts',
      'gradle.properties',
      'app/build.gradle.kts',
      'app/proguard-rules.pro',
      'app/src/main/AndroidManifest.xml',
      'app/src/main/assets/vento/index.html',
      'app/src/main/java/com/ventogame/androidwebview/MainActivity.kt',
      'app/src/main/java/com/ventogame/androidwebview/VentoBridge.kt',
      'app/src/main/res/values/strings.xml',
      'app/src/main/res/values/themes.xml',
    ]) {
      expect(existsSync(join(CONTAINER_DIR, path)), `缺少：${path}`).toBe(true);
    }
    const kotlinFiles = listFilesRecursive(JAVA_DIR)
      .filter((file) => file.endsWith('.kt'))
      .map((file) => relative(JAVA_DIR, file).split(sep).join('/'));
    expect(kotlinFiles).toEqual(['MainActivity.kt', 'VentoBridge.kt']);
    // 不提交 Gradle wrapper / local.properties（本机无 Gradle，未构建）。
    expect(existsSync(join(CONTAINER_DIR, 'gradlew'))).toBe(false);
    expect(existsSync(join(CONTAINER_DIR, 'gradlew.bat'))).toBe(false);
    expect(existsSync(join(CONTAINER_DIR, 'local.properties'))).toBe(false);
  });

  test('.gitignore 忽略 Gradle / Android 本机构建产物与 local.properties', () => {
    const gitignorePath = join(CONTAINER_DIR, '.gitignore');
    expect(existsSync(gitignorePath)).toBe(true);
    const gitignore = readFileSync(gitignorePath, 'utf8');
    for (const entry of ['.gradle/', 'build/', 'local.properties', '*.iml', '.idea/']) {
      expect(gitignore.includes(entry), `缺少忽略项：${entry}`).toBe(true);
    }
  });

  test('assets 目录只包含占位页，页面不引用外部资源或游戏 / 引擎产物', () => {
    const assetFiles = listFilesRecursive(join(MAIN_DIR, 'assets'))
      .map((file) => relative(join(MAIN_DIR, 'assets'), file).split(sep).join('/'))
      .sort();
    expect(assetFiles).toEqual(['vento/index.html']);
    expect(placeholderHtml.includes('占位页')).toBe(true);
    expect(placeholderHtml.includes('window.__ventoHost')).toBe(true);
    expect(placeholderHtml.includes('window.__ventoAndroid')).toBe(true);
    expect(placeholderHtml.includes('dispatchLifecycle')).toBe(true);
    expect(placeholderHtml.includes('backPressed')).toBe(true);
    expect(placeholderHtml.includes('function dispatch(')).toBe(true);
    expect(placeholderHtml.includes('function on(')).toBe(true);
    expect(placeholderHtml.includes('function off(')).toBe(true);
    expect(/<script[^>]+src=/i.test(placeholderHtml)).toBe(false);
    expect(/https?:\/\//i.test(placeholderHtml)).toBe(false);
    expect(/@ventogame\/(engine|graphics|rpg)/.test(placeholderHtml)).toBe(false);
  });
});

describe('容器骨架：Bridge 与适配器契约对齐', () => {
  test('Kotlin @JavascriptInterface 方法集合与适配器 bridge 核心方法一致', () => {
    const adapterBridgeBlock =
      /export interface AndroidWebViewBridgeLike \{([\s\S]*?)\n\}/.exec(runtimeSource)?.[1] ?? '';
    expect(adapterBridgeBlock.length).toBeGreaterThan(0);
    const adapterMethods = [
      ...adapterBridgeBlock.matchAll(/^ {2}(\w+)\?\(/gm),
    ]
      .map((match) => match[1])
      .filter((name): name is string => name !== undefined)
      .sort();

    const glueImplemented = [
      'offBack',
      'offMemoryWarning',
      'offPause',
      'offResume',
      'offResize',
      'onBack',
      'onMemoryWarning',
      'onPause',
      'onResume',
      'onResize',
      'request',
    ].sort();
    expect([...kotlinBridgeMethods, ...glueImplemented].sort()).toEqual(adapterMethods);

    expect(kotlinBridgeMethods).toEqual([
      'deleteFile',
      'exitApp',
      'fileExists',
      'getQuota',
      'getScreenInfo',
      'getUserDataPath',
      'readFile',
      'stat',
      'storageGet',
      'storageKeys',
      'storageRemove',
      'storageSet',
      'writeFile',
    ]);
  });

  test('Kotlin 桥方法参数与适配器调用签名一致', () => {
    for (const signature of [
      'fun getScreenInfo(): String',
      'fun getUserDataPath(): String',
      'fun readFile(path: String, scope: String?): String',
      'fun writeFile(path: String, base64: String): Boolean',
      'fun deleteFile(path: String): Boolean',
      'fun fileExists(path: String, scope: String?): Boolean',
      'fun stat(path: String, scope: String?): String',
      'fun getQuota(): String',
      'fun storageGet(key: String): String?',
      'fun storageSet(key: String, value: String): Boolean',
      'fun storageRemove(key: String): Boolean',
      'fun storageKeys(): String',
      'fun exitApp()',
    ]) {
      expect(ventoBridge.includes(signature), `VentoBridge 缺少签名：${signature}`).toBe(true);
    }
  });

  test('VentoBridge 文件安全、Base64、SharedPreferences 与配额实现', () => {
    for (const required of [
      'getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)',
      'PREFS_NAME = "vento_core"',
      'Base64.encodeToString(bytes, Base64.NO_WRAP)',
      'Base64.decode(base64, Base64.DEFAULT)',
      'canonicalFile',
      'rootPrefix',
      'startsWith(rootPrefix)',
      'candidate == root',
      'SecurityException',
      'ASSET_ROOT = "vento"',
      'FileNotFoundException("not found: $path")',
      'prefs.edit().putString(key, value).commit()',
      'prefs.edit().remove(key).commit()',
      'JSONArray(prefs.all.keys.toList()).toString()',
      'userDir.totalSpace',
      'directoryBytes(userDir)',
      'onExitRequested()',
      'isTrustedPage: () -> Boolean',
      'requireTrustedPage()',
      'private fun requireTrustedPage()',
      'private val appContext: Context = context.applicationContext',
      'context.applicationContext',
    ]) {
      expect(ventoBridge.includes(required), `VentoBridge 缺少：${required}`).toBe(true);
    }
    // 不应把外部存储 / 危险操作引入桥。
    for (const forbidden of [
      'WRITE_EXTERNAL_STORAGE',
      'READ_EXTERNAL_STORAGE',
      'getExternalStorageDirectory',
      'getExternalFilesDir',
      'openFileOutput',
      'Runtime.getRuntime().exec',
      'WebSettings',
    ]) {
      expect(ventoBridge.includes(forbidden), `VentoBridge 出现禁止内容：${forbidden}`).toBe(false);
    }
    // WebView / Activity UI 不应出现在后台桥类里（exitApp 通过回调交给 Activity）。
    expect(ventoBridge.includes('evaluateJavascript')).toBe(false);
  });

  test('proguard 规则保留 @JavascriptInterface 方法（未来混淆可用）', () => {
    const proguard = readRequired(join(APP_DIR, 'proguard-rules.pro'));
    expect(proguard.includes('@android.webkit.JavascriptInterface <methods>')).toBe(true);
    expect(proguard.includes('com.ventogame.androidwebview.VentoBridge')).toBe(true);
  });
});

describe('容器骨架：Manifest 与 WebView 安全设置', () => {
  test('Manifest 仅声明 INTERNET 权限，无危险权限；备份 / 明文 / 硬件加速配置正确', () => {
    const permissions = [...manifest.matchAll(/<uses-permission\s+android:name="([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(permissions).toEqual(['android.permission.INTERNET']);
    for (const dangerous of [
      'READ_EXTERNAL_STORAGE',
      'WRITE_EXTERNAL_STORAGE',
      'MANAGE_EXTERNAL_STORAGE',
      'CAMERA',
      'RECORD_AUDIO',
      'ACCESS_FINE_LOCATION',
      'ACCESS_COARSE_LOCATION',
      'READ_CONTACTS',
      'READ_PHONE_STATE',
      'POST_NOTIFICATIONS',
      'READ_MEDIA_IMAGES',
      'READ_MEDIA_VIDEO',
      'READ_MEDIA_AUDIO',
    ]) {
      expect(manifest.includes(dangerous), `Manifest 不应包含危险权限：${dangerous}`).toBe(false);
    }
    expect(manifest.includes('android:allowBackup="false"')).toBe(true);
    expect(manifest.includes('android:fullBackupContent="false"')).toBe(true);
    expect(manifest.includes('android:usesCleartextTraffic="false"')).toBe(true);
    expect(manifest.includes('android:hardwareAccelerated="true"')).toBe(true);
    expect(manifest.includes('android:name=".MainActivity"')).toBe(true);
    expect(manifest.includes('android:exported="true"')).toBe(true);
    expect(manifest.includes('android:launchMode="singleTask"')).toBe(true);
    expect(manifest.includes('android:screenOrientation="unspecified"')).toBe(true);
    expect(manifest.includes('android:configChanges=')).toBe(true);
    for (const flag of [
      'orientation',
      'screenSize',
      'screenLayout',
      'smallestScreenSize',
      'keyboardHidden',
      'keyboard',
      'uiMode',
      'density',
    ]) {
      expect(manifest.includes(flag), `configChanges 缺少：${flag}`).toBe(true);
    }
    expect(manifest.includes('android.intent.action.MAIN')).toBe(true);
    expect(manifest.includes('android.intent.category.LAUNCHER')).toBe(true);
  });

  test('MainActivity 安全设置：关闭文件 / DOM 存储 / 混合内容 / 弹窗 / 缩放', () => {
    for (const required of [
      'javaScriptEnabled = true',
      'domStorageEnabled = false',
      'databaseEnabled = false',
      'allowFileAccess = false',
      'allowContentAccess = false',
      'allowFileAccessFromFileURLs = false',
      'allowUniversalAccessFromFileURLs = false',
      'mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW',
      'javaScriptCanOpenWindowsAutomatically = false',
      'setSupportMultipleWindows(false)',
      'setSupportZoom(false)',
      'builtInZoomControls = false',
      'displayZoomControls = false',
      'mediaPlaybackRequiresUserGesture = true',
    ]) {
      expect(mainActivity.includes(required), `MainActivity 缺少安全设置：${required}`).toBe(true);
    }
    // 调试开关必须仅在 debuggable 时启用，不得硬编码 true。
    expect(mainActivity.includes('ApplicationInfo.FLAG_DEBUGGABLE')).toBe(true);
    expect(mainActivity.includes('WebView.setWebContentsDebuggingEnabled(debuggable)')).toBe(true);
    expect(mainActivity.includes('setWebContentsDebuggingEnabled(true)')).toBe(false);
  });

  test('MainActivity 导航白名单、桥生命周期、事件分发与销毁清理', () => {
    for (const required of [
      'shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest)',
      'return !isLocalAssetUrl(request.url.toString())',
      'private fun isLocalAssetUrl(url: String): Boolean {',
      'ASSET_BASE_URL = "file:///android_asset/vento/"',
      'LOAD_URL = "file:///android_asset/vento/index.html"',
      'webView.loadUrl(LOAD_URL)',
      'BRIDGE_NAME = "__ventoAndroid"',
      'webView.addJavascriptInterface(',
      'webView.removeJavascriptInterface(BRIDGE_NAME)',
      'webView.destroy()',
      'webView.webViewClient = object : WebViewClient()',
      'webView.webChromeClient = object : WebChromeClient()',
      'override fun onResume()',
      'override fun onPause()',
      'override fun onConfigurationChanged(newConfig: Configuration)',
      'override fun onTrimMemory(level: Int)',
      'override fun onBackPressed()',
      'override fun onDestroy()',
      'webView.onResume()',
      'webView.onPause()',
      'dispatchHostEvent("resume")',
      'dispatchHostEvent("pause")',
      'dispatchHostEvent("resize")',
      'dispatchHostEvent("memoryWarning", "{\\"level\\":$level}")',
      'window.__ventoHost',
      'h.dispatch(',
      'h.backPressed()',
      'result != "true"',
      'evaluateJavascript',
      'runOnUiThread { finish() }',
      'jsReady = true',
      'trustedPage = isLocalAssetUrl(url)',
      'onPageStarted(view: WebView, url: String, favicon: Bitmap?)',
      'handler.cancel()',
      'Uri.parse(url)',
      'Uri.decode',
      'removeView(webView)',
      'rootWindowInsets',
      'WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()',
      'systemWindowInsetTop',
      'safeArea',
      'orientation',
    ]) {
      expect(mainActivity.includes(required), `MainActivity 缺少：${required}`).toBe(true);
    }
    expect(mainActivity.includes('http://')).toBe(false);
    expect(mainActivity.includes('https://')).toBe(false);
    // 返回键仅在页面返回 true 时消费，否则 finish；不直接无条件 finish。
    expect(mainActivity.includes('super.onBackPressed()')).toBe(true);
  });
});

describe('容器骨架：Gradle 与文档事实', () => {
  test('Gradle 配置零第三方 / 零 AndroidX 依赖，版本仅为声明', () => {
    const settings = readRequired(join(CONTAINER_DIR, 'settings.gradle.kts'));
    const rootBuild = readRequired(join(CONTAINER_DIR, 'build.gradle.kts'));
    const appBuild = readRequired(join(APP_DIR, 'build.gradle.kts'));
    const properties = readRequired(join(CONTAINER_DIR, 'gradle.properties'));

    expect(settings.includes('include(":app")')).toBe(true);
    expect(settings.includes('google()')).toBe(true);
    expect(settings.includes('mavenCentral()')).toBe(true);
    expect(rootBuild.includes('id("com.android.application") version "8.7.3"')).toBe(true);
    expect(rootBuild.includes('id("org.jetbrains.kotlin.android") version "2.0.21"')).toBe(true);
    expect(rootBuild.includes('apply false')).toBe(true);
    expect(appBuild.includes('namespace = "com.ventogame.androidwebview"')).toBe(true);
    expect(appBuild.includes('applicationId = "com.ventogame.androidwebview"')).toBe(true);
    expect(appBuild.includes('compileSdk = 35')).toBe(true);
    expect(appBuild.includes('minSdk = 26')).toBe(true);
    expect(appBuild.includes('targetSdk = 35')).toBe(true);
    expect(appBuild.includes('JavaVersion.VERSION_17')).toBe(true);
    expect(appBuild.includes('jvmTarget = "17"')).toBe(true);
    expect(appBuild.includes('isMinifyEnabled = false')).toBe(true); // debug 关闭
    expect(appBuild.includes('isMinifyEnabled = true')).toBe(true); // release R8
    expect(appBuild.includes('isShrinkResources = true')).toBe(true);
    expect(appBuild.includes('proguard-rules.pro')).toBe(true);
    expect(/\bdependencies\s*\{/.test(appBuild)).toBe(false);
    expect(appBuild.includes('androidx')).toBe(false);
    expect(properties.includes('android.useAndroidX=false')).toBe(true);
    expect(rootBuild.includes('未执行构建')).toBe(true);
  });

  test('README 明确未编译 / 未构建 / 未真机验证，并记录桥映射、安全设置与真机清单', () => {
    for (const required of [
      '未编译、未生成 APK、未运行、未真机验证',
      '未在 Android SDK / 真机验证',
      '模拟器 / 静态审查通过 ≠ 真机通过',
      '证据等级：等级 0',
      'AndroidWebViewRuntime',
      'window.__ventoAndroid',
      'window.__ventoHost',
      '@JavascriptInterface',
      'VentoBridge.kt',
      'MainActivity.kt',
      'getScreenInfo',
      'readFile',
      'writeFile',
      'deleteFile',
      'fileExists',
      'stat',
      'getQuota',
      'storageGet',
      'storageKeys',
      'exitApp',
      'onResume',
      'offMemoryWarning',
      'backPressed',
      'SharedPreferences',
      'Base64',
      'SecurityException',
      'canonicalFile',
      '页面胶水层',
      '尚未实现',
      'fetch',
      'page.httpRequest',
      'WebGPU',
      'WebGL2',
      'ADR-0011',
      'allowFileAccess',
      'allowContentAccess',
      'allowUniversalAccessFromFileURLs',
      'mixedContentMode',
      'usesCleartextTraffic',
      'allowBackup',
      'FLAG_DEBUGGABLE',
      'removeJavascriptInterface',
      '8.7.3',
      '2.0.21',
      'compileSdk',
      'minSdk',
      'gradle',
      '真机验证清单',
      '已知限制',
      'getQuota',
      '总容量',
    ]) {
      expect(containerReadme.includes(required), `容器 README 缺少：${required}`).toBe(true);
    }
    expect(containerReadme.includes('未提供 wrapper')).toBe(true);
  });

  test('容器 README 的 Gradle 构建命令明确标注未在本机执行', () => {
    expect(containerReadme.includes('gradle :app:assembleDebug')).toBe(true);
    expect(containerReadme.includes('未在本机执行')).toBe(true);
  });
});
