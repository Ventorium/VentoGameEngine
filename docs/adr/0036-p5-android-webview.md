# ADR-0036：P5 Android WebView Platform Adapter 与容器骨架

- 状态：已生效（适配器等级 1；Kotlin 容器等级 0，未编译/未运行）
- 日期：2026-12-16
- 相关：[ADR-0011](0011-android-native-render-escalation.md)、[02-platform-adapter.md](../architecture/02-platform-adapter.md)、[ADR-0035](0035-p5-platform-packager-wasm.md)

## 背景

P5 要求 Android WebView 容器（Kotlin），WebGPU 优先 / WebGL2 降级，与 Web 同构（ADR-0011 指定这是 Android 唯一排期路线）。本机具备 JDK 与 Android SDK 目录但无 `gradle` wrapper/`ANDROID_HOME`，无法进行真实构建与真机验证；本切片只交付可在本机验证的注入式平台适配器、静态可审查的 Kotlin 容器骨架与静态测试，明确记录等级 0/1 阻塞。

## 决策

### 1. `@ventogame/platform-android-webview`（等级 1）

- 依赖仅 `@ventogame/core`、`@ventogame/platform`；纯 TS、无 DOM lib/Node/第三方/全局 `window`/`document`/`navigator`/`fetch`/`localStorage`/`globalThis`；无 graphics/engine/渠道/业务依赖。
- **注入式 `AndroidWebViewRuntime = { bridge?, page? }`**：`bridge` 表示原生容器桥（屏幕信息/用户数据路径/存储/文件/请求/生命周期/返回键/退出应用等可选方法）；`page` 表示 WebView 页面胶水层（上屏/离屏 Canvas、`getContext`、`getGPU`、rAF/cancel、时钟、屏幕信息、HTTP、输入事件源、音频工厂等可选方法）；构造时逐字段校验类型（`INVALID_ARGUMENT` + path/hint），不存在的方法能力如实为 false，调用抛 `CAPABILITY_UNAVAILABLE`，底层异常包装 `INTERNAL` 并保留 cause。
- 实现 `Platform`：`type:'android-webview'`，`info {name:'android-webview', headless:false}`，子平台 graphics/frame/clock/lifecycle/storage/fs/network/input/audio，幂等 `dispose()`（清理帧/生命周期/输入/音频；不销毁图形上下文）。
- **图形**：唯一上屏 Canvas 缓存；`createCanvas` 离屏；`probeGPU()` 仅报告注入 `page.getGPU()` 是否存在；`createGraphicsContext(canvas, preferred, options)` 严格按 preferred 返回 `{kind, raw}`，不 configure、不自动降级（上层按 ADR-0011 顺序探测/重建 Canvas 降级）；同一 Canvas 仅锁定首个成功 kind，不同 kind 返回 `null` 且不重复 `getContext`；WebGPU 入口不存在时不触碰 Canvas。
- **屏幕/帧/生命周期**：`bridge.getScreenInfo` 优先、`page.getScreenInfo` 回退，safeArea/insets 映射逻辑像素内边距并 clamp，无提供者 `CAPABILITY_UNAVAILABLE`；注入 rAF/cancel（取消竞态防护/异常传播/句柄校验），无 rAF 时 `requestFrame` 抛 `CAPABILITY_UNAVAILABLE`（不伪造 timers）；`page.now` 优先、非有限值错误、缺失回退 `SystemClock`；生命周期事件惰性注册/多订阅共享/缺 `off*` 停止投递，支持 `onBack`（聚合消费返回值）与 `exitApp`，内存警告级别映射。
- **存储/文件/网络/输入/音频**：存储经 bridge JSON 字符串（SharedPreferences 场景，不依赖 DOM Storage）；文件经 bridge base64 跨桥，路径规范化 + 容器 canonical 二次边界校验（拒绝 `..`/绝对路径/逃逸），错误映射 `NOT_FOUND`/`OUT_OF_MEMORY`/`INTERNAL`，能力缺失如实；网络 `page.httpRequest` → `bridge.request` 回退，`timeoutMs` 透传，HTTP 非 2xx resolve `ok:false`，失败/超时/中止 reject `INTERNAL` + reason，不直接调用全局 `fetch`；输入将注入 pointer/keyboard/wheel 事件归一化为规范输入事件（`inputTarget` 优先/可禁用），能力按事件源/`supportsTouch`/`maxTouchPoints` 推导，注册失败回滚；音频流式/缓冲播放器状态机、异步 play rejection 记录 `lastError`、旧 token 不覆盖新 play、显式释放并关闭注入音频上下文（状态/能力按 `page.audio` 方法存在性如实推导，`webAudio` 仅胶水层显式声明）。
- 测试 **86 项**（`tests/platform-android-webview*.test.ts`：fake runtime 行为 63、包静态边界 11、容器静态审查 12）；未在 Android WebView/真机验证。

### 2. Kotlin 容器骨架 `platforms/android-webview/`（等级 0：未编译）

- 最小 Android 应用骨架：Gradle Kotlin DSL（AGP 8.7.3 / Kotlin 2.0.21 / compileSdk & targetSdk 35 / minSdk 26 / JVM 17，仅声明未验证，无 AndroidX/第三方依赖，无 wrapper/local.properties）、Manifest（仅 `INTERNET` 权限；`allowBackup=false`、`usesCleartextTraffic=false`、`hardwareAccelerated=true`；MainActivity `exported=true`、`singleTask`、完整 configChanges）、`MainActivity.kt`（原生 `android.app.Activity` + 全屏 `WebView`，加载 `file:///android_asset/vento/index.html`，仅允许该 asset 前缀导航，debug 才启用 WebContentsDebugging，生命周期/返回键/内存修剪经 `evaluateJavascript` 调用 `window.__ventoHost`，销毁时移除桥并 destroy）、`VentoBridge.kt`（13 个 `@JavascriptInterface` 方法：屏幕信息/用户目录/退出、Base64 文件读写/删除/存在/stat/配额、SharedPreferences 存储读写/删除/keys；用户文件私有目录 canonical 边界校验；package assets 路径规范化拒绝 `.`/`..`/反斜杠/协议；ProGuard 保留 `@JavascriptInterface`）、`assets/vento/index.html` 占位与 `window.__ventoHost` 事件 hub（不含引擎/游戏产物）。
- WebView 安全设置：JS 开启；`domStorageEnabled=false`、`databaseEnabled=false`、`allowFileAccess=false`、`allowContentAccess=false`、`allowFileAccessFromFileURLs=false`、`allowUniversalAccessFromFileURLs=false`、`mixedContentMode=NEVER_ALLOW`、禁止脚本开窗/多窗口、关闭缩放、`mediaPlaybackRequiresUserGesture=true`。
- **未验证/阻塞**：无 `gradle`、未设 `ANDROID_HOME`，未执行 `:app:assembleDebug`；未编译、未生成 APK、未运行模拟器/真机；页面胶水层（`page` 注入与事件包装）未实现；`@JavascriptInterface` 异常消息透传、WebView WebGPU 可用率、`allowFileAccess=false` 下 asset 加载、返回键预测式返回、文件配额估算等假设待真机核验；无 P95/P99 性能基线。

## 验证与限制

- `bun test tests/platform-android-webview*.test.ts` **86 pass / 0 fail**；根 `tsc` 与全量 `bun test` 通过（见 ADR-0037 汇总）。
- 证据等级 1（适配器 fake runtime）与等级 0（容器静态骨架，无构建）。不得把静态审查/模拟器当作 Android 构建或真机通过。后续需要：补 Gradle wrapper/Android SDK 构建、页面胶水层、真实容器集成、真机验证清单与性能基线（P5 验收项）。

## 后续

- Android 容器构建验证（填充真实 SDK 路径/CI）、页面胶水层与 `AndroidWebViewRuntime` 注入、真机 WebGPU/WebGL2 探测顺序与降级、生命周期/音频/输入/文件集成、P95/P99 基线实测；`advert` 桥（`admob-webview`）仍未实现。
