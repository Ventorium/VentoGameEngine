# VentoGame Android WebView 容器骨架（`platforms/android-webview`）

**状态：可静态审查的 Kotlin 容器骨架；未编译、未生成 APK、未运行、未真机验证。**

本目录只提供 Android WebView 第一阶段（AGENTS.md §6.3：唯一排期路线）的最小原生壳：

- `MainActivity.kt`：全屏承载 `WebView`，加载 APK 内置 `assets/vento/index.html`，配置安全设置与导航白名单，把生命周期 / 尺寸 / 低内存 / 返回键事件经 `evaluateJavascript` 分发到页面 `window.__ventoHost`。
- `VentoBridge.kt`：`@JavascriptInterface` 对象 `window.__ventoAndroid`，提供屏幕信息、应用私有目录文件、SharedPreferences 存储、配额、退出等能力。
- `assets/vento/index.html`：占位页 + 最小 `window.__ventoHost` 事件 hub 骨架；**不包含游戏或引擎产物**。
- Gradle 配置与 Manifest：应用代码只使用 Android 平台 API（`android.app.Activity` / `android.webkit.WebView` / `org.json`），**无 AndroidX、无第三方运行时应用库**。构建期仍依赖 Android Gradle Plugin 8.7.3 与 Kotlin Gradle Plugin 2.0.21（见根 `AGENTS.md` §7 依赖登记；二者不进入 APK 运行时类路径）。

> **证据等级：等级 0（仅文件存在与静态审查）**。本机没有 Gradle，未执行 `assembleDebug`，未在模拟器或真机运行；**未在 Android SDK / 真机验证**。**模拟器 / 静态审查通过 ≠ 真机通过**。真实构建与真机验证清单见下文。

## 目录结构

```
platforms/android-webview/
├── README.md
├── settings.gradle.kts
├── build.gradle.kts
├── gradle.properties
└── app/
    ├── build.gradle.kts
    ├── proguard-rules.pro
    └── src/main/
        ├── AndroidManifest.xml
        ├── assets/vento/index.html
        ├── java/com/ventogame/androidwebview/
        │   ├── MainActivity.kt
        │   └── VentoBridge.kt
        └── res/values/
            ├── strings.xml
            └── themes.xml
```

## 与 `@ventogame/platform-android-webview` 的边界

```
Android Activity / WebView (Kotlin, 本目录)
  ├─ @JavascriptInterface window.__ventoAndroid  ← 同步字符串 / 布尔桥（VentoBridge.kt）
  ├─ evaluateJavascript → window.__ventoHost.dispatch(event, payload) / backPressed()
  └─ 加载 file:///android_asset/vento/index.html（+ 未来注入的游戏 / 引擎页面产物）
             │
             ▼ 页面 JS 胶水层（**尚未随骨架实现**，需由打包器 / 应用壳补齐）
  AndroidWebViewRuntime = { bridge, page }
             │
             ▼ 注入
  @ventogame/platform-android-webview（TypeScript 平台适配器）
```

适配器源码不访问任何宿主全局；本容器的职责只是把原生能力变成适配器约定的 `bridge` / `page` 注入对象。**页面胶水层（把 `__ventoAndroid` 与 `__ventoHost` 包装成 `AndroidWebViewRuntime`，以及把页面 Canvas / `requestAnimationFrame` / 输入事件 / `fetch` / WebAudio 工厂包装成 `page`）尚未实现**；骨架只固定了原生侧契约和 `__ventoHost` 事件 hub 的事件名。

### `window.__ventoAndroid`（`VentoBridge.kt` `@JavascriptInterface`）→ 适配器 `bridge`

| Kotlin 方法 | 返回 / 参数 | 适配器 `bridge` 方法 | 说明 |
|---|---|---|---|
| `getScreenInfo()` | JSON 字符串 | `getScreenInfo()` | 胶水层 `JSON.parse` 后交给适配器；字段 `width` / `height`（逻辑 px）、`dpr`、`orientation`、`safeArea`（逻辑 px 内边距）。 |
| `getUserDataPath()` | 字符串（canonical 绝对路径） | `getUserDataPath()` | `filesDir/vento-user`，初始化时 `mkdirs()`。 |
| `readFile(path, scope)` | 单行 Base64 字符串 | `readFile(path, scope)` | `scope="package"` 读 APK assets 的 `vento/<path>`；`scope="user"` 读私有目录，路径越界抛 `SecurityException`，缺失抛 `FileNotFoundException("not found: …")`。 |
| `writeFile(path, base64)` | Boolean | `writeFile(path, base64)` | 仅写私有目录内规范路径；自动创建父目录；Base64 非法抛 `IllegalArgumentException`。 |
| `deleteFile(path)` | Boolean | `deleteFile(path)` | 缺失抛 `FileNotFoundException`，删除失败抛 `IOException`。 |
| `fileExists(path, scope)` | Boolean | `fileExists(path, scope)` | 非法路径 / 越界返回 `false`。 |
| `stat(path, scope)` | JSON 字符串 `{ exists, size?, isDirectory? }` | `stat(path, scope)` | 胶水层 `JSON.parse`；适配器 `exists` 回退使用。 |
| `getQuota()` | JSON 字符串 `{ total, used }`（字节） | `getQuota()` | `total` 为 `filesDir` 所在分区 `totalSpace`，`used` 为用户目录文件字节和；**估算值，不是 per-app 精确配额**。 |
| `storageGet(key)` | `String?` | `storageGet(key)` | SharedPreferences `vento_core`，JSON 文本由适配器编码 / 解码。 |
| `storageSet(key, value)` | Boolean（`commit()` 结果） | `storageSet(key, value)` | 同步写入（`commit`）以保证跨桥顺序。 |
| `storageRemove(key)` | Boolean（`commit()` 结果） | `storageRemove(key)` | — |
| `storageKeys()` | JSON 数组字符串 | `storageKeys()` | 胶水层 `JSON.parse` 后交给适配器。 |
| `exitApp()` | 无 | `exitApp()` | 回调 Activity `runOnUiThread { finish() }`。 |

**胶水层补充的 `bridge` 方法（不是 Kotlin `@JavascriptInterface`）：**

| `bridge` 方法 | 实现方式 |
|---|---|
| `onResume/offResume`、`onPause/offPause`、`onResize/offResize`、`onBack/offBack`、`onMemoryWarning/offMemoryWarning` | 基于 `window.__ventoHost.on/off` 订阅事件名 `resume` / `pause` / `resize` / `back` / `memoryWarning`。`memoryWarning` 的事件 payload 为 `{ level: Int }`，胶水层需转成数字传给监听者，并保存 listener → wrapper 映射，确保 `offMemoryWarning(listener)` 能正确注销。 |
| `request(url, init)` | 可选。当前 `VentoBridge` **未实现**原生 HTTP；优先在页面侧以 `fetch` 实现 `page.httpRequest`，`bridge.request` 可留空或后续补原生实现。 |

**事件名与 `__ventoHost` hub（`assets/vento/index.html` 已提供骨架）：**

| 原生触发 | `evaluateJavascript` 调用 | 事件名 / 消费 |
|---|---|---|
| `onResume` | `window.__ventoHost.dispatch("resume", null)` | `resume`；页面 `onPageFinished` 后还会补发 `resize`。 |
| `onPause` | `dispatch("pause", null)`（在 `webView.onPause()` 之前） | `pause`。 |
| `onConfigurationChanged` / `onPageFinished` | `dispatch("resize", null)` | `resize`；适配器收到后重新读取 `getScreenInfo`。 |
| `onTrimMemory(level)` | `dispatch("memoryWarning", {"level": level})` | `memoryWarning`；适配器把 ≥15 映射为 `critical`，其余 `moderate`。 |
| 系统返回键 | `window.__ventoHost.backPressed()` | 遍历 `back` 监听，任一返回 `true` 则回调结果 `"true"` 消费返回键，否则 `finish()`。 |

> 注意：`onResume` 在页面加载完成前（`jsReady = false`）分发会被跳过；页面胶水层初始化时应默认可见状态为 `true`，并以 `getScreenInfo()` 初始化尺寸。`onPause` / `resume` 的极早期事件在真机上需按生命周期顺序验证。

### `page`（**未在容器中实现**，胶水层 / 打包器待补）

适配器需要页面胶水层提供 `AndroidWebViewPageLike`，包含：

- `getScreenCanvas()`：返回唯一上屏 Canvas（引擎必须只创建 / 使用一次）；
- `createCanvas(width, height)` / `createImage()`；
- `getGPU()`：有 `navigator.gpu` 时返回入口，否则 `null`（适配器只用于探测，不保证 WebGPU 可用）；
- `getScreenInfo()`：回退屏幕信息（若 bridge 缺失）；
- `requestAnimationFrame` / `cancelAnimationFrame` / `now`；
- 事件目标（`inputTarget` 或 `addEventListener` / `removeEventListener`）与 `maxTouchPoints` / `supportsTouch`；
- `httpRequest(url, init)`（页面 `fetch` 封装，需按 `init.timeoutMs` 中止）；
- `audio` 工厂（`createStreamPlayer` / `createBufferPlayer` / `decodeAudioData`，可选 `webAudio` 声明与 `maxConcurrentVoices`）。

### 胶水层示意（仅 README 示例，骨架未实现）

```js
// 伪代码示意：真实实现需保存 listener→wrapper 映射、处理异常并补充 page 对象。
const nativeBridge = window.__ventoAndroid;
const host = window.__ventoHost;
const memoryWrappers = new WeakMap();

const bridge = {
  getScreenInfo: () => JSON.parse(nativeBridge.getScreenInfo()),
  getUserDataPath: () => nativeBridge.getUserDataPath(),
  readFile: (path, scope) => nativeBridge.readFile(path, scope),
  writeFile: (path, base64) => nativeBridge.writeFile(path, base64),
  deleteFile: (path) => nativeBridge.deleteFile(path),
  fileExists: (path, scope) => nativeBridge.fileExists(path, scope),
  stat: (path, scope) => JSON.parse(nativeBridge.stat(path, scope)),
  getQuota: () => JSON.parse(nativeBridge.getQuota()),
  storageGet: (key) => nativeBridge.storageGet(key),
  storageSet: (key, value) => nativeBridge.storageSet(key, value),
  storageRemove: (key) => nativeBridge.storageRemove(key),
  storageKeys: () => JSON.parse(nativeBridge.storageKeys()),
  exitApp: () => nativeBridge.exitApp(),
  onResume: (listener) => host.on('resume', listener),
  offResume: (listener) => host.off('resume', listener),
  onPause: (listener) => host.on('pause', listener),
  offPause: (listener) => host.off('pause', listener),
  onResize: (listener) => host.on('resize', listener),
  offResize: (listener) => host.off('resize', listener),
  onBack: (listener) => host.on('back', listener),
  offBack: (listener) => host.off('back', listener),
  onMemoryWarning: (listener) => {
    const wrapped = (payload) => listener(payload && typeof payload === 'object' ? payload.level : payload);
    memoryWrappers.set(listener, wrapped);
    host.on('memoryWarning', wrapped);
  },
  offMemoryWarning: (listener) => {
    const wrapped = memoryWrappers.get(listener);
    if (wrapped) {
      host.off('memoryWarning', wrapped);
      memoryWrappers.delete(listener);
    }
  },
};

// const runtime = { bridge, page }; // page 由游戏壳 / 打包器提供
// const platform = createAndroidWebViewPlatform(runtime);
```

## WebView 安全设置与 Manifest（`MainActivity.kt` / `AndroidManifest.xml`）

| 项 | 设置 | 说明 |
|---|---|---|
| 权限 | 仅 `android.permission.INTERNET` | 不声明存储 / 相机 / 麦克风 / 定位 / 通知等危险权限。 |
| 明文流量 | `android:usesCleartextTraffic="false"` | 仅 HTTPS；本地调试若需 HTTP，需另行设计 debug-only network security config（未包含）。 |
| 备份 | `android:allowBackup="false"`、`fullBackupContent="false"` | 私有存储与 SharedPreferences 不参与自动备份。 |
| 硬件加速 | `android:hardwareAccelerated="true"` | WebView 渲染依赖。 |
| 导出 | `MainActivity` `exported="true"`（仅 launcher intent-filter） | 正常启动入口；`launchMode="singleTask"`。 |
| 配置变化 | `configChanges="orientation|screenSize|screenLayout|smallestScreenSize|keyboardHidden|keyboard|uiMode|density"` | 旋转 / 分屏不重建 Activity，由 `onConfigurationChanged` 分发 `resize`。 |
| JavaScript | `javaScriptEnabled = true` | 游戏运行必需；页面仅加载本地 assets，导航由 `WebViewClient` 白名单限制。 |
| DOM Storage | `domStorageEnabled = false`、`databaseEnabled = false` | 核心存储走 SharedPreferences bridge，不开放 WebView 本地 DOM 存储。 |
| 文件访问 | `allowFileAccess = false`、`allowContentAccess = false`、`allowFileAccessFromFileURLs = false`、`allowUniversalAccessFromFileURLs = false` | 页面不能读取任意本地文件 / `content://`；assets 通过 `bridge.readFile` 读取。 |
| 混合内容 | `mixedContentMode = MIXED_CONTENT_NEVER_ALLOW` | 禁止 HTTPS 页面加载 HTTP 子资源。 |
| 弹窗 | `javaScriptCanOpenWindowsAutomatically = false`、`setSupportMultipleWindows(false)` | 不允许脚本弹窗 / 多窗口。 |
| 缩放 | `setSupportZoom(false)`、`builtInZoomControls = false`、`displayZoomControls = false` | 游戏画布固定视口；不显示缩放控件。 |
| 媒体手势 | `mediaPlaybackRequiresUserGesture = true` | 保持默认策略；自动播放需另行评估和真机验证。 |
| 调试 | `setWebContentsDebuggingEnabled(debuggable)`（`applicationInfo.flags and FLAG_DEBUGGABLE`） | 仅 debug 构建可远程调试；release 关闭。 |
| 导航白名单 | `shouldOverrideUrlLoading` 仅允许 `file:///android_asset/vento/` 下的普通文件 URL | 以 `Uri.parse` 校验 `file` scheme、空 authority、解码路径无 `..` / 反斜杠；外部 URL、`javascript:` / `intent://` 一律拦截。 |
| 桥信任域 | `VentoBridge` 每个 `@JavascriptInterface` 方法先调用 `requireTrustedPage()` | `MainActivity` 仅在主框架 `onPageStarted` / `onPageFinished` 确认本地 assets URL 时置 `trustedPage=true`；外部导航 / 重定向立即失效，桥调用抛 `SecurityException`。 |
| SSL 错误 | `onReceivedSslError` 无条件 `handler.cancel()` | 不接受证书错误，避免资源加载被降级。 |
| release 构建 | R8：`isMinifyEnabled = true`、`isShrinkResources = true` | `proguard-rules.pro` 仅 `-keepclassmembers` 保留 `@JavascriptInterface` 方法（debug 保持不混淆）。 |
| 资源根 | 页面加载 `file:///android_asset/vento/index.html`；包资源读取 `assets/vento/<path>` | 打包器需把引擎 / 游戏页面注入 `assets/vento/`。 |
| 销毁 | `onDestroy` 中 `removeJavascriptInterface("__ventoAndroid")` + 从父容器移除 + `webView.destroy()` | 解除桥引用、清理 WebView 引用并释放。 |

> 待真机核验的假设：`allowFileAccess=false` 时 `file:///android_asset/...` 仍可被 WebView 加载（依赖 Android WebView 对 assets 的处理）；不同厂商 / System WebView 版本是否一致需真机验证。若不一致，应评估 `WebViewAssetLoader`（需引入 AndroidX，违反当前零依赖约束）或其他本地服务方案，并在 README / ADR 记录。

## 路径与文件安全（`VentoBridge.kt`）

- 资源包：只读 `assets/vento/`；路径规范化拒绝空、`.` / `..`、反斜杠、`://`。
- 用户目录：`filesDir/vento-user/`；适配器传入 `${userDataPath}/${relative}` 的完整路径，Kotlin 再次用 `canonicalFile` 校验必须位于 `userDir` 内（且不能等于目录本身），任何 `..` / 绝对路径 / 符号链接逃逸抛 `SecurityException`。
- 文件内容跨 `@JavascriptInterface` 以 Base64 文本传输（编码 `Base64.NO_WRAP`，解码 `Base64.DEFAULT`）。
- 删除不存在的文件抛 `FileNotFoundException("not found: …")`；适配器识别为 `NOT_FOUND`。
- 磁盘写失败包装为 `IOException("write failed for …: <原 message>")`，保留 `ENOSPC` / `No space left` 文本，适配器映射为 `OUT_OF_MEMORY`（需真机验证具体异常文本）。

## 构建环境与版本（仅声明，**未验证**）

| 项 | 声明值 | 状态 |
|---|---|---|
| Android Gradle Plugin | `8.7.3` | 仅声明，未下载 / 未解析 |
| Kotlin Android Plugin | `2.0.21` | 仅声明，未编译 |
| `compileSdk` / `targetSdk` | `35` | 未用 SDK 35 编译验证 |
| `minSdk` | `26` | 未在 API 26 设备验证 |
| Java / Kotlin JVM target | `17` | 需本机 JDK 17 与 Gradle 兼容 |
| Gradle | **未提供 wrapper**，依赖本机 Gradle | 本机 `gradle` 不在 PATH，未构建 |
| 运行时应用依赖 | 无（仅 Android 平台 API + `org.json`） | 无第三方运行时库 / 无 AndroidX；构建期有 AGP 8.7.3 + KGP 2.0.21（见 AGENTS §7） |
| release 压缩/裁剪 | R8（`isMinifyEnabled = true` / `isShrinkResources = true`） | 仅声明，未实际构建验证混淆后桥反射仍可用 |

本机环境检查（2026-12-16）：`gradle` 不在 PATH；`java` / `javac` 存在；`ANDROID_HOME` / `ANDROID_SDK_ROOT` 未设置；`~/Library/Android/sdk` 目录存在但未执行任何构建。未来在具备 Android SDK + Gradle 的环境可尝试（**以下命令未在本机执行**）：

```bash
# 仅示意；需要 Gradle 8.9+ / JDK 17 / Android SDK 35 与 local.properties 或 ANDROID_HOME。
gradle :app:assembleDebug
```

若实际构建暴露出 AGP / Kotlin / SDK 版本不兼容，应以构建结果为准更新本表，并记录到 `docs/platform/web-and-android.md`。

## 真机验证清单（全部未验证）

- [ ] 最小构建：`:app:assembleDebug` 成功、APK 可安装、`file:///android_asset/vento/index.html` 正常加载且 `window.__ventoAndroid` 存在。
- [ ] 安全设置：外部 URL / `intent://` / `javascript:` 导航被拦截；`allowFileAccess=false` 下 assets 加载仍正常；cleartext HTTP 被拒绝；release 构建无法远程调试 WebView。
- [ ] 桥调用：`getScreenInfo` 在各 Android 版本（API 26–29 旧 insets 路径 vs API 30+ `WindowInsets.Type`）与刘海屏 / 手势导航 / 横竖屏下的数值正确；`safeArea` 与逻辑像素约定一致。
- [ ] 生命周期：`onResume` / `onPause` / `onConfigurationChanged` / `onTrimMemory` / 返回键（消费 vs 退出）/ `exitApp` 与页面 `__ventoHost` 事件顺序一致；页面加载前事件不丢 / 不重复。
- [ ] 存储：SharedPreferences `vento_core` 读写 / 删除 / 枚举 / JSON 编码往返，杀进程后数据保留。
- [ ] 文件：assets 读取（含缺失 → `NOT_FOUND`）、私有目录写入 / 读取 / 删除 / `fileExists` / `stat` / 配额；`..` 与绝对路径 / 符号链接越界被拒绝；核验原生异常消息在 JS 侧的可读性（见已知限制 9）。
- [ ] 页面 `page` 胶水层：上屏 Canvas、`requestAnimationFrame` 时间戳、指针 / 触摸 / 键盘 / 滚轮坐标（含 DPR、safeArea、visualViewport）、`fetch` 超时 / CORS、WebAudio 工厂与自动播放策略。
- [ ] 图形：`probeGPU()` 与 `createGraphicsContext` 在真实 System WebView 上的 WebGPU / WebGL2 结果；同一 Canvas 互斥；上层按 ADR-0011 顺序降级时重建 Canvas 与资源成功；WebGPU experimental flag 需求（若需要由容器 / 页面策略显式开启并记录）。
- [ ] 性能基线：冷启动时间、P95 / P99 帧时间、内存占用与 WebView 进程稳定性（必须真机实测，不得以未经验证数字验收）。
- [ ] 音频：用户手势、切后台、来电 / 其他音频焦点、并发语音上限 16 的引擎预算表现。

## 已知限制

1. **未编译、未运行、未真机验证**：Kotlin 语法 / API 级别 / Gradle 配置只做静态编写；可能存在编译错误或运行期行为差异，必须由后续具备 Android 工具链的环境验证并修正。
2. **页面胶水层与 `page` 注入缺失**：本目录不包含把 `__ventoAndroid` / `__ventoHost` 包装为 `AndroidWebViewRuntime` 的 JS 胶水层，也不包含游戏 / 引擎页面产物；assets 只有占位页。
3. **网络未走原生桥**：`VentoBridge` 无 `request` 方法；网络需由页面 `fetch` + `page.httpRequest` 实现，超时 / CORS / 取消由胶水层负责。
4. **配额为近似值**：`getQuota().total` 是分区总容量而非应用配额；Android 没有公开的 per-app 精确存储配额 API。
5. **预测性返回未适配**：使用已弃用的 `onBackPressed`（未启用 `enableOnBackInvokedCallback`）；Android 15+ 预测性返回手势的最终行为需真机验证。
6. **页面加载前事件**：`jsReady=false` 时的生命周期事件会被跳过；初始可见 / 尺寸状态由页面胶水层初始化，可能错过极早期事件。
7. **无自动化构建 / 单测**：本目录没有 Gradle wrapper、没有 Android 仪器测试；根仓库测试仅做容器文件静态检查（`tests/platform-android-webview-container.test.ts`）。`.gitignore` 已忽略 `.gradle/`、`build/`、`local.properties`、`*.iml`、`.idea/` 等本机构建产物。
8. **未纳入根配置 / 文档**：本切片禁止修改根配置与 docs；`docs/platform/web-and-android.md`、`docs/roadmap.md` 需主智能体登记本骨架与真机验证状态。
9. **`@JavascriptInterface` 异常消息透传待真机核验**：Kotlin 侧 `FileNotFoundException("not found: …")` / `IOException` 等异常在 WebView JS 桥上的可见消息，在部分 System WebView 版本可能被包装成通用 Java 调用错误（丢失原始 message）。若真机验证确认丢失，需要由页面胶水层引入显式错误信封（例如返回错误码 JSON 并让适配器识别）或调整容器返回约定，才能稳定映射 `NOT_FOUND` / `OUT_OF_MEMORY`。
