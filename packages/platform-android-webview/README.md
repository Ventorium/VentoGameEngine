# `@ventogame/platform-android-webview`

VentoGame **Android WebView 平台适配器**（P5 垂直切片）：把 Android WebView 容器里的宿主能力（原生 Activity / SharedPreferences / 应用私有目录 / assets / 生命周期 / 返回键，以及 WebView 页面侧的 Canvas / 图像 / GPU 入口 / rAF / 输入事件 / HTTP / 音频工厂）通过一个**完全注入的运行时边界**接入 `@ventogame/platform` 的 `Platform` 接口。

> **证据等级：等级 1（fake runtime 单元测试 + 静态边界检查）**
> 当前**未在 Android SDK 构建、未在 Android 模拟器、未在 Android 真机验证**。
> 本包没有在源码里访问任何宿主全局（`window` / `document` / `navigator` / `fetch` / `wx` 等），全部能力都由调用方注入的 `AndroidWebViewRuntime` 提供；测试只覆盖 fake runtime。**模拟器 / fake 通过 ≠ 真机通过**。真机验证清单见下文与 `platforms/android-webview/README.md`。

## 事实来源与依据（核验日期：2026-12-16）

| 来源 | 用到的约束 |
|---|---|
| `AGENTS.md` §3 / §6.3 | Android 第一阶段（唯一排期路线）是 WebView，与 Web 同构；原生渲染后端（wgpu）不排期；平台能力数字必须标注来源与核验日期；模拟器 / 工具通过不等于真机通过；能力缺失必须显式报错，不伪造。 |
| `docs/adr/0011-android-native-render-escalation.md` | 渲染后端优先级 WebGPU（优先）→ WebGL2（降级）→ Null；Feature Level 由 Capability 集合推导，不按后端名写业务分支；平台事实（WebView WebGPU 可用性）待真机核验。 |
| `docs/architecture/02-platform-adapter.md` | Platform Adapter 的职责边界：Platform（运行时基础设施）与 Channel（商业化）正交；适配器不依赖业务、渠道、渲染器；薄包装、显式错误码、Capability 如实描述当前 Platform 组合。 |
| `docs/platform/web-and-android.md` | Web 与 Android WebView 同构的运行时边界、宿主能力注入原则、真机验证要求。 |
| `docs/platform/wechat-minigame.md`（对照参考） | 同构的注入式 runtime 设计、能力按方法存在性推导、薄包装与静态边界测试模式。 |

> WebView 的 WebGPU 可用性、具体 Android System WebView 版本覆盖率、真机 P95/P99 帧时间基线目前均**无真机实测证据**，本包只如实表达页面注入的 `page.getGPU()` 是否存在，不做任何版本号断言。

## 职责与依赖边界

**职责**

- 将 `AndroidWebViewRuntime`（`{ bridge?, page? }`）适配为 `Platform`（`type = 'android-webview'`，`info = { name: 'android-webview', headless: false }`）。
- 适配 `graphics` / `frame` / `clock` / `lifecycle` / `storage` / `fs` / `net` / `input` / `audio` 九个子平台。
- 所有参数、返回值、异常都映射为 `@ventogame/core` 的 `EngineError` 与显式能力错误。
- 不持有业务逻辑、不引用渲染器 / 引擎 / RPG / 渠道 / 平台服务、不探测图形后端、不自动降级、不自动 `configure` WebGPU 设备。

**依赖**

- `dependencies` 仅 `@ventogame/core` 与 `@ventogame/platform`（`workspace:*`）。无 `devDependencies` / `peerDependencies` / `optionalDependencies` / 第三方依赖。
- 源码不使用 DOM lib、不使用 Node 内置、不使用宿主全局（`window` / `document` / `navigator` / `globalThis` / `localStorage` / `fetch` / `wx` / `tt` 等）、不使用 `Date` / `performance` / 计时器 / 随机数 / `TextEncoder` / `TextDecoder`（UTF-8 与 Base64 均为包内纯 JS 实现）。
- 测试位于仓库根部 `tests/platform-android-webview.test.ts`、`tests/platform-android-webview-boundary.test.ts`、`tests/platform-android-webview-container.test.ts`；根 `tsconfig.json` 尚未登记本包 `paths`（因本切片禁止改根配置），测试通过相对路径导入包源码。若后续要在其他包 / 示例中引用 `@ventogame/platform-android-webview`，需在根 `tsconfig.json` 增加 `paths` 并在根 `package.json` / workspace 依赖中登记（**待主智能体处理**）。

## 注入边界：`AndroidWebViewRuntime`

```ts
interface AndroidWebViewRuntime {
  bridge?: AndroidWebViewBridgeLike; // 原生侧（Activity / SharedPreferences / 私有目录 / assets / 生命周期 / 返回键）
  page?: AndroidWebViewPageLike;     // WebView 页面侧（Canvas / Image / GPU 入口 / rAF / 事件源 / HTTP / 音频工厂）
}
```

`bridge` 与 `page` 均可缺省；所有能力都按**方法是否存在**（以及构造时读取到的值是否合法）推导，缺失即能力 `false` 并返回 `CAPABILITY_UNAVAILABLE`，不伪造能力。构造时会对运行时逐字段校验：任何方法字段存在但不是函数、属性类型错误，都会以 `INVALID_ARGUMENT`（带 `details.path` 与 `hint`）拒绝构造。

### `bridge` 方法 → 真实容器映射

| `bridge` 方法 | 适配的子平台 | 真实 Kotlin 容器 `__ventoAndroid`（`@JavascriptInterface`） | 页面胶水层 / 说明 |
|---|---|---|---|
| `getScreenInfo()` | `graphics.getScreenInfo`（优先） | `getScreenInfo(): String`（JSON） | 逻辑像素宽高、dpr、orientation、safeArea/insets 内边距；胶水层解析 JSON。 |
| `onResume/offResume` | `lifecycle.onShow` | 无直接方法；Activity `onResume` → `evaluateJavascript` 分发 | 页面胶水层 `window.__ventoHost` 事件 hub 转成 bridge 监听注册 / 注销。 |
| `onPause/offPause` | `lifecycle.onHide` | Activity `onPause` 分发 | 同上；`onPause` 后 `lifecycle.visible = false`。 |
| `onResize/offResize` | `lifecycle.onResize` | Activity `onConfigurationChanged` / 尺寸变化分发 | 回调时重新读取 `getScreenInfo`，失败则抛出 `INTERNAL`。 |
| `onMemoryWarning/offMemoryWarning` | `lifecycle.onMemoryWarning` | Activity `onTrimMemory` 分发 | 级别映射：数字 ≥ 15 或含 `critical` → `critical`，其余 → `moderate`。 |
| `onBack/offBack` | `lifecycle.onBack`（扩展） | Activity 返回键 → 页面分发并等待 `"true"` | 任一处理器返回 `true` 表示消费返回键；否则容器 `finish()`。 |
| `exitApp()` | `lifecycle.exitApp`（扩展） | `exitApp()` | 容器在 UI 线程结束 Activity。 |
| `storageGet(key)` / `storageSet(key, value)` / `storageRemove(key)` / `storageKeys()` | `storage` | 同名 `@JavascriptInterface`，SharedPreferences | 值为 JSON 字符串；不依赖页面 `localStorage`。 |
| `getUserDataPath()` | `fs.userDataPath` | `getUserDataPath(): String` | 应用私有目录 `filesDir/vento-user`；构造时同步读取一次。 |
| `readFile(path, scope)` | `fs.readPackageFile` / `readUserFile` | `readFile(path, scope): String` | 返回 Base64 文本；`scope` 为 `'package'` 或 `'user'`。 |
| `writeFile(path, base64)` | `fs.writeUserFile` | `writeFile(path, base64): Boolean` | 仅允许写入用户私有目录内的已校验完整路径。 |
| `deleteFile(path)` | `fs.removeUserFile` | `deleteFile(path): Boolean` | 不存在抛 not found（映射 `NOT_FOUND`）。 |
| `fileExists(path, scope?)` | `fs.exists`（优先） | `fileExists(path, scope): Boolean` | 回退 `stat`。 |
| `stat(path, scope?)` | `fs.exists`（回退） | `stat(path, scope): String`（JSON） | `null` / `exists: false` → `false`，否则 `true`。 |
| `getQuota()` | `fs.getQuota` | `getQuota(): String`（JSON `{ total, used }`） | 容器返回估算值（见字段说明与已知限制）。 |
| `request(url, init)` | `net.request`（回退） | 当前容器骨架未实现 | 优先使用页面侧 `page.httpRequest`；bridge 回退可选。 |

### `page` 方法 → 真实容器映射

| `page` 方法 | 适配的子平台 | 真实 WebView 页面侧 | 说明 |
|---|---|---|---|
| `getScreenCanvas()` | `graphics.getScreenCanvas` | 页面唯一上屏 Canvas | 首次调用后缓存；容器应把同一 Canvas 交给引擎。 |
| `createCanvas(width, height)` | `graphics.createCanvas` | `document.createElement('canvas')`（或等价离屏 Canvas） | 适配器不缓存离屏 Canvas。 |
| `createImage()` | `graphics.createImage` | `new Image()` | — |
| `getGPU()` | `graphics.probeGPU` / `createGraphicsContext('webgpu')` | `navigator.gpu`（存在时返回） | 无入口返回 `null`；**不保证可用性**，只表示入口存在。 |
| `getScreenInfo()` | `graphics.getScreenInfo`（回退） | `window.screen` / `visualViewport` 等组合 | 仅当 bridge 无提供者或失败时使用。 |
| `requestAnimationFrame(cb)` / `cancelAnimationFrame(id)` | `frame` | 页面 `requestAnimationFrame` / `cancelAnimationFrame` | 适配器不裸调宿主 rAF，只调用注入函数。 |
| `now()` | `clock` | `performance.now()` 等单调时钟 | 缺失或返回非有限值时：缺失回退 `@ventogame/core` 的 `SystemClock`，非有限值抛 `INTERNAL`。 |
| `addEventListener/removeEventListener` 或 `inputTarget` | `input` | Canvas / Window / 事件源 | 若设置 `inputTarget: null` 则显式禁用输入能力；否则 `inputTarget` 优先于 `page` 自身。 |
| `maxTouchPoints` / `supportsTouch` | `input.capabilities.touch` / `multiTouch` | `navigator.maxTouchPoints` / 触摸支持声明 | `supportsTouch === true` 或 `maxTouchPoints > 0` 才声明触摸能力。 |
| `httpRequest(url, init)` | `net.request`（优先） | 页面 `fetch`（胶水层封装为返回 `{ status, ok?, headers, text/arrayBuffer/json }` 的对象） | 适配器不直接调用全局 `fetch`；`init` 含 `method/headers/body?/timeoutMs?`。 |
| `audio.createStreamPlayer()` / `createBufferPlayer()` / `decodeAudioData()` | `audio` | 页面 `HTMLAudioElement` / WebAudio `AudioContext` 工厂 | 页面胶水层实现工厂；`audio.webAudio` 由胶水层显式声明，默认 `false`。 |
| `audio.maxConcurrentVoices` | `audio.capabilities.maxConcurrentVoices` | 页面胶水层可声明 | 仅缓冲播放可用时生效；缺省使用 `DEFAULT_ANDROID_WEBVIEW_MAX_CONCURRENT_VOICES = 16`（引擎保守预算，非平台硬上限）。 |
| `createWorker?` | `capabilities.worker` | 仅探测是否存在工厂方法 | 本包不包装 Worker API。 |

> 原始 `@JavascriptInterface` 对象（`window.__ventoAndroid`）是同步、只能返回字符串 / 基本类型的桥。页面胶水层负责把它包装成 `AndroidWebViewRuntime.bridge`（JSON 解析、Promise 包装、事件订阅）并把页面的 Canvas / rAF / 输入事件 / `fetch` / WebAudio 工厂包装成 `page`。真实容器与胶水层当前只有可审查骨架，**未运行验证**。

## 能力表

`Platform.capabilities`（构造后冻结）：

| 能力 | 推导规则 | 当前默认容器骨架 |
|---|---|---|
| `packageFiles` | `bridge.readFile` 为函数 | `true`（读取 APK assets 的 `vento/...` 资源） |
| `userFileSystem` | `bridge.getUserDataPath()` 成功返回非空字符串，且 `bridge.readFile` 与 `bridge.writeFile` 均为函数；`deleteFile` / `fileExists` / `stat` / `getQuota` 缺失只影响对应操作 | `true`（应用私有目录；删除 / exists / stat / 配额方法均提供） |
| `persistentStorage` | `bridge.storageGet` / `storageSet` / `storageRemove` 三者均为函数（`storageKeys` 缺失只让 `keys()` 不可用） | `true`（SharedPreferences `vento_core`） |
| `network` | `page.httpRequest` 或 `bridge.request` 至少一个为函数 | 页面胶水层提供 `fetch` 时 `true`；当前骨架未给胶水层，需页面侧补齐 |
| `subpackages` | 恒 `false`（本适配器不实现分包下载 / 预下载） | `false` |
| `worker` | `page.createWorker` 为函数（仅探测，不包装） | 由页面胶水层决定，默认 `false` |
| `accurateProcessMemory` | 恒 `false`（WebView 页面无可靠进程内存读取） | `false` |
| `accurateGpuMemory` | 恒 `false`（无可靠 GPU 内存读取） | `false` |

子能力快照（不可变）：

- `audio.capabilities`：`streamPlayback = typeof audio.createStreamPlayer === 'function'`；`bufferPlayback = typeof audio.createBufferPlayer === 'function'`；`decode = typeof audio.decodeAudioData === 'function'`；`webAudio = audio.webAudio === true`；`maxConcurrentVoices = bufferPlayback ? (options.maxConcurrentVoices ?? audio.maxConcurrentVoices ?? 16) : 0`。
- `input.capabilities`：有事件源时 `pointer` / `keyboard` / `wheel` 为 `true`；`touch = 事件源存在 && (page.supportsTouch === true || maxTouchPoints > 0)`；`multiTouch = touch`。若 `page.inputTarget === null` 或页面既无 `inputTarget` 也无 `addEventListener/removeEventListener`，全部为 `false`。

## 图形（`graphics`）

- **唯一上屏 Canvas**：`getScreenCanvas()` 首次调用 `page.getScreenCanvas()` 并缓存；后续返回同一对象。不强迫在构造时创建；输入坐标换算只读取已缓存的 Canvas（`peekScreenCanvas` 语义），不会隐式创建。
- **离屏 Canvas / 图像**：`createCanvas(width, height)` 校验正有限数后调用 `page.createCanvas`，并设置 `width` / `height`；`createImage()` 校验返回对象有字符串 `src`。
- **`probeGPU()`**：调用 `page.getGPU()`；非空对象 / 函数返回 `{ raw }`，否则 `null`；抛错包装 `INTERNAL` 并保留 `cause`。它**只表示页面 GPU 入口存在**，不代表 WebGPU 设备可创建设备或适配器可用。
- **`createGraphicsContext(canvas, preferred, options?)`**：
  - 只返回 `{ kind, raw }`，不构造 `WebGL2Context` / WebGPU `GPUDevice`，**不调用 `configure`**，不创建资源。
  - `preferred === 'webgl2'`：调用 `canvas.getContext('webgl2', options)`；`null` 表示失败，**不缓存失败**，调用方可重试。
  - `preferred === 'webgpu'`：先要求 `probeGPU() !== null`（否则直接返回 `null` 且**不触碰 Canvas**），再调用 `canvas.getContext('webgpu')`（当前不传递任何 experimental flag；是否启用由容器 / 浏览器策略决定）。
  - **同 Canvas 互斥**：同一 Canvas 第一次成功创建的 kind 被缓存；再次请求同 kind 复用；请求不同 kind 返回 `null` 且**不调用** `getContext`。**降级必须由上层按 ADR-0011 顺序（WebGPU 优先 → WebGL2 降级）重建 Canvas 与 GPU 资源后再探测**，本适配器不会自动降级，也不会私自切换 kind。
  - 传入非法 canvas / options 或未知 kind 为 `INVALID_ARGUMENT`；`getContext` 抛错包装 `INTERNAL`。
- **屏幕信息**：优先 `bridge.getScreenInfo`，回退 `page.getScreenInfo`；候选都有正尺寸时直接采用，否则继续尝试下一个提供者并以对象形式如实映射（缺失正尺寸映射为 `0`、dpr `1`，不编造）；提供者抛错且无可用回退时为 `INTERNAL` 并保留 cause；无任何提供者为 `CAPABILITY_UNAVAILABLE`（`details.capability = 'graphics.screenInfo'`）。
  - `safeArea` 与 `insets` 均为**逻辑像素内边距**（上 / 右 / 下 / 左），`safeArea` 优先，缺失回退 `insets`；每边 clamp 到对应维度（top/bottom ≤ height，left/right ≤ width），非法值归 `0`。
  - `orientation`：`landscape*` → `landscape`，`portrait*` → `portrait`，否则按 `width > height` 推导。
  - `dpr` 非正 / 非有限时回退 `1`。

## 帧与时钟（`frame` / `clock`）

- `requestFrame(callback)`：校验回调函数；无 `page.requestAnimationFrame` 为 `CAPABILITY_UNAVAILABLE`；捕获注入函数避免 `this` 丢失；包装回调以防取消后仍被宿主投递；回调时间戳优先使用 rAF 传入的有限数值，否则使用 `clock.now()`；非数值句柄包装 `INTERNAL`。
- `cancelFrame(handle)`：先在本地阻止投递，再调用注入的 `cancelAnimationFrame`；若注入缺少取消函数则只做本地阻止（不报错）；回调异常**直接向宿主传播**（不吞掉）。
- `dispose()`：幂等取消所有待处理帧；`dispose` 后 `requestFrame` → `INVALID_STATE`，`cancelFrame` 变为无操作；取消函数抛错会在清理后以 `INTERNAL` 抛出首个错误。
- `clock`：优先注入 `page.now()`；返回非有限数 → `INTERNAL`；未提供 `page.now` 时回退 `@ventogame/core` 的 `SystemClock`（包源码不出现 `Date` / `performance`）。

## 生命周期（`lifecycle`）

- `onShow` ↔ `bridge.onResume/offResume`；`onHide` ↔ `bridge.onPause/offPause`；`onResize` ↔ `bridge.onResize/offResize`（回调前重新读取屏幕信息）；`onMemoryWarning` ↔ `bridge.onMemoryWarning/offMemoryWarning`。
- 惰性注册：第一个订阅者才向 bridge 注册包装监听；多个订阅共享一个包装；最后一个取消时尝试注销。若 bridge 缺 `off*`，保留包装但停止投递（渠道 / 容器能力限制），再次订阅不会重复注册；`off*` 抛错包装 `INTERNAL`。
- 扩展 `onBack(callback: () => boolean | void)`：向 bridge 注册 `onBack` 包装，聚合所有处理器，任一返回 `true` 即向容器返回 `true`（消费返回键）；容器侧据此决定是否结束 Activity。`exitApp()` 映射 `bridge.exitApp()`。
- `visible` 初始为 `true`，收到 pause / resume 更新；监听器异常直接传播；`dispose()` 幂等注销全部 bridge 监听并清空处理器；dispose 后订阅 / `exitApp` → `INVALID_STATE`；已留在 bridge 的残留包装调用不会产生副作用（`disposed` 守卫）。

## 存储（`storage`）

- 所有值经 `JSON.stringify` / `JSON.parse` 以字符串跨 bridge（真实容器为 SharedPreferences），**不依赖页面 `localStorage`**。
- `get(key)`：key 必须非空字符串；桥返回 `null` / `undefined` → `undefined`；非字符串 → `INTERNAL`；JSON 解析失败 → `INTERNAL`（带 `cause` 与 `details.key`）。
- `set(key, value)`：`undefined` 等价删除（调用 `storageRemove`）；不可序列化值（循环引用等）→ `INVALID_ARGUMENT`。
- `keys()`：需要 `bridge.storageKeys`，缺失 → `CAPABILITY_UNAVAILABLE`；桥返回非数组 → `INTERNAL`，结果过滤为字符串数组。
- `persistentStorage = storageGet && storageSet && storageRemove`；缺失时所有操作（含 `keys`）先报 `CAPABILITY_UNAVAILABLE`。支持 bridge 方法返回 Promise（异步桥）。

## 文件系统（`fs`）

- 构造时同步调用一次 `bridge.getUserDataPath()`：
  - 抛错 / 返回非字符串 / 返回空串：**不阻断平台构造**，用户文件能力记为不可用（`userFileSystem = false`），`fs.userDataPath = ''`，之后用户文件操作抛出 `INTERNAL`（保留初始化的 `cause`）；资源包读取（`readFile`）仍可独立工作。
  - 缺失该方法：`userFileSystem = false`，不影响 `packageFiles`。
- 路径规则（适配器先校验，真实容器再以 canonical 路径做第二道边界检查）：
  - `package` 资源路径：跳过空段（允许前导 `/` 与重复 `/`）；拒绝空路径、`.` / `..` 段、包含 `://`、包含反斜杠。传给 bridge 的 `scope = 'package'`。
  - `user` 用户路径：必须是相对路径；拒绝空、绝对路径、`..` / `.` / 空段、盘符（`C:`）、`://`、反斜杠；拼接 `${userDataPath}/${relative}` 后以 `scope = 'user'` 传给 bridge。
  - 非法路径 → `INVALID_ARGUMENT`，不触发桥调用。
- `readPackageFile` / `readUserFile`：桥返回 Base64 字符串（解码失败 → `INTERNAL`）、`ArrayBuffer` 或 `ArrayBufferView`（拷贝为精确 `ArrayBuffer`）；其他类型 → `INTERNAL`。
- `writeUserFile(path, data)`：只接受 `ArrayBuffer`（传入 View 视为 `INVALID_ARGUMENT`）；Base64 编码后调用 `bridge.writeFile(fullPath, base64)`。
- `removeUserFile` 需要 `bridge.deleteFile`；`exists(path, scope?)` 优先 `bridge.fileExists`（必须返回 boolean），回退 `bridge.stat`（`null`/`undefined` → `false`，`exists: false` → `false`，其他对象 → `true`；not found 错误 → `false`）；两者皆缺 → `CAPABILITY_UNAVAILABLE`；`getQuota()` 需要 `userFileSystem` 与 `bridge.getQuota`，校验 `{ total, used }` 均为非负有限数。
- 错误映射：错误码 / `name` / message 含 `NOT_FOUND` / `ENOENT` / `1300002` / `NotFoundError` / `not found` / `no such file` → `NOT_FOUND`；含 `OUT_OF_MEMORY` / `ENOSPC` / `ENOMEM` / `no space left` / `quota exceeded` → `OUT_OF_MEMORY`；`EngineError` 原样透传；其余 → `INTERNAL` 并保留 `cause`、`details.operation` / `details.scope` / `errMsg` / `code`。

## 网络（`net`）

- 注入源：优先 `page.httpRequest`，缺失时回退 `bridge.request`；`network` 能力按二者是否存在推导；两者皆缺时 `request()` 先报 `CAPABILITY_UNAVAILABLE`。
- 参数校验：`url` 非空字符串；`method` ∈ `GET` / `POST` / `PUT` / `DELETE`；`headers` 为对象且值为字符串；`body` 为 `string` 或 `ArrayBuffer`；`timeoutMs` 为正有限数。默认 `method: 'GET'`、`headers: {}`。
- 透传给注入源的 `init`：`{ method, headers, body?, timeoutMs? }`；适配器**不使用宿主计时器**，`timeoutMs` 由注入实现负责中止（真实容器页面 `fetch` 胶水层需实现超时控制）。
- 响应：`status` 有限数（否则 `0`）；`ok` 为 boolean 时沿用，否则按 `2xx` 推导；`headers` 归一化为全小写键（兼容 `forEach` / `entries` / 普通对象）；必须至少提供 `text` 或 `arrayBuffer` 之一，另一侧由适配器用包内纯 JS UTF-8 编解码回退；`json()` 优先 `raw.json()`，否则 `JSON.parse(await text())`。
- HTTP 非 2xx **仍 resolve**（`ok: false`），不抛异常；正文读取 / 解析失败 → `INTERNAL`（保留 cause 与 `details.operation`）。
- 传输失败 / 超时 / 中止 → `INTERNAL`，`details.reason` 为 `timeout` / `aborted` / `request_failed`，`details.source` 为 `'page.httpRequest'` 或 `'bridge.request'`，保留 `cause`；`EngineError` 原样透传。
- 不定义 `net.loadPackage` / `net.preDownloadPackage`，`subpackages` 恒为 `false`。

## 输入（`input`）

- 事件源解析：`page.inputTarget`（对象）优先；`page.inputTarget === null` 显式禁用；否则若 `page` 自身有 `addEventListener` / `removeEventListener` 则使用 `page`；都没有则能力全 `false`。
- 能力在构造时快照：`pointer` / `keyboard` / `wheel` 取决于事件源是否存在；`touch` 还需 `page.supportsTouch === true` 或 `maxTouchPoints > 0`；`multiTouch = touch`。能力为 `false` 时 `onInput` 报 `CAPABILITY_UNAVAILABLE`。
- 惰性订阅：第一个订阅者注册页面事件（`pointerdown/pointermove/pointerup/pointercancel/keydown/keyup/wheel`），多个订阅共享一份监听；注册中途失败会回滚已注册监听并清理订阅，抛出 `INTERNAL`。
- 归一化：
  - 指针：`phase` down/move/up/cancel；`pointerId` 非负整数否则 `0`；`pointerType` 仅接受 `mouse` / `touch` / `pen`，否则 `unknown`；触摸 down 且 `buttons` 缺省时补 `1`；move/up/cancel 缺省 `button = -1`（down 默认 `0`）；`buttons` 非负整数否则 `0`；`pressure` clamp `0..1`；时间戳取 `timeStamp` → `timeStampMs` → `0`。
  - 键盘：`code` 优先，空 / 缺失用 `key` 回退；两者皆空则丢弃事件；`repeat` 默认 `false`。
  - 滚轮：`deltaX` / `deltaY` 有限数（否则 `0`），坐标按指针相同规则换算。
- 坐标换算：若已缓存上屏 Canvas 且其 `getBoundingClientRect` 返回正宽高，按 `(client - left) * backingWidth / rect.width` 换算到后备像素；否则若缓存了上屏 Canvas 且有屏幕信息，按 `client * backing / screen` 换算；否则保留 client 坐标。**不会为了换算隐式创建上屏 Canvas**（只读取已缓存者）。坐标来源 `clientX/Y`，缺失回退 `pageX/Y`。
- 订阅者异常直接传播；`dispose()` 幂等注销全部页面监听；dispose 后 `onInput` → `INVALID_STATE`。

## 音频（`audio`）

- 能力按 `page.audio` 方法存在性推导（见能力表）；`audio` 缺失或方法缺失 → `CAPABILITY_UNAVAILABLE`；`webAudio` 必须由页面胶水层显式声明 `true`，默认 `false`。
- 流式播放器包装：`play(src)` 校验非空字符串，状态 `playing`；同步抛错或异步 rejection 记录 `lastError`（`INTERNAL`，带 `cause` 与 `details.src`）并在异步失败时回退 `idle`；使用令牌防止旧 `play` 的迟到 rejection 覆盖新状态。`pause` / `stop` / `setVolume(0..1)` / `setLoop(boolean)`；`onError` / `offError` 订阅原生句柄错误并记录 `lastError`、置 `idle`。若原生句柄缺 `setVolume` / `setLoop` / `offError` / `dispose`，按方法存在性报 `CAPABILITY_UNAVAILABLE` 或回退（无 `dispose` 时回退 `stop`）。
- 缓冲播放器包装：`play(buffer)` 校验 `AudioBufferLike`（`sampleRate > 0`、`numberOfChannels > 0`、`duration >= 0` 有限数、`length` 正安全整数）；`stop` / `setVolume` / `setLoop` / `dispose`。
- `decodeAudioData(data)`：输入必须是非空 `ArrayBuffer`；支持同步或 Promise 返回；失败 / 返回非法 `AudioBufferLike` → `INTERNAL`；`EngineError` 原样透传。
- 所有播放器在 dispose 后：`state = 'disposed'` / `disposed = true` / `lastError` 可读；其余操作 → `INVALID_STATE`；`dispose` 幂等。
- `audio.dispose()`：释放全部已创建播放器，并调用 `page.audio.close()`（若有；同步抛错收集后在清理结束时抛出，Promise rejection 被吞掉以避免未处理拒绝）；之后工厂与解码 → `INVALID_STATE`。`maxConcurrentVoices` 缺省为 16（引擎保守预算，不是 Android 平台硬上限）。

## 错误映射速查

| 场景 | 错误码 | 说明 |
|---|---|---|
| 运行时能力方法缺失 / 能力为 `false` | `CAPABILITY_UNAVAILABLE` | `details.capability` 标明能力 / 操作，`hint` 提示注入什么；先于参数校验。 |
| 运行时 / 选项 / 路径 / 参数非法 | `INVALID_ARGUMENT` | `details.path` / 字段与 `hint`；非法路径不触达 bridge。 |
| 平台 / 子平台 / 播放器已 dispose | `INVALID_STATE` | 读态属性（`disposed` / `state` / `lastError`）仍可访问。 |
| 注入 runtime 抛错 / 返回非法类型 | `INTERNAL` | 保留 `cause`，带 `details.operation` / `details.source` 与 `hint`；`EngineError` 原样透传。 |
| 文件不存在 | `NOT_FOUND` | 从错误码 / `name` / message 识别；`exists` 将 not found 映射为 `false`。 |
| 存储 / 文件配额耗尽 | `OUT_OF_MEMORY` | 识别 `OUT_OF_MEMORY` / `ENOSPC` / `ENOMEM` / `quota exceeded` 等。 |
| 存储 JSON 损坏 / 非字符串 / keys 非数组 | `INTERNAL` | 保留 cause / key。 |
| 网络传输失败 / 超时 / 中止 | `INTERNAL` | `details.reason` 为 `timeout` / `aborted` / `request_failed`；HTTP 非 2xx 不抛错。 |

## dispose 语义

- `platform.dispose()` 幂等；依次释放 `frame`（取消待处理帧）、`lifecycle`（注销 bridge 监听）、`input`（注销页面事件）、`audio`（释放播放器并关闭共享上下文）；收集首个错误继续清理后在末尾抛出。
- **不销毁图形上下文**（由上层渲染器按 ADR-0008 / 渲染资源生命周期管理）；dispose 后 `graphics.getScreenCanvas` / `createGraphicsContext` 仍可复用已缓存结果，避免破坏上层清理顺序。
- dispose 后各子平台的新操作返回 `INVALID_STATE`（`graphics` 读操作除外，按上条）。

## 测试与验证

- 行为测试：`tests/platform-android-webview.test.ts`（fake runtime，覆盖构造校验、能力推导、图形 / 帧 / 时钟 / 生命周期 / 存储 / 文件 / 网络 / 输入 / 音频 / dispose 各分支与错误码）。
- 静态边界测试：`tests/platform-android-webview-boundary.test.ts`（依赖、tsconfig、源码文件集合、导入、禁词扫描、无 `any`、无裸 rAF 调用、README 关键声明）。
- 容器骨架静态测试：`tests/platform-android-webview-container.test.ts`（Kotlin 容器文件、`@JavascriptInterface` 方法与 bridge 对齐、Manifest 与 WebView 安全设置、README 未构建 / 未真机声明）。
- 最近一次实际运行（2026-12-16）：包级 `bunx tsc -p packages/platform-android-webview/tsconfig.json --noEmit` 通过；定向 `bun test tests/platform-android-webview*.test.ts` 为 86 pass / 0 fail（行为 63 / 静态边界 11 / 容器骨架静态 12）；根 `bunx tsc -p tsconfig.json --noEmit` 与全量 `bun test`（3133 pass / 0 fail，含并行 W1 文件）也通过。**尚未运行 Gradle / Android SDK 构建 / 模拟器 / 真机**；容器静态测试不能替代编译与真机验证。

## 已知限制

1. **无真实 Android 构建与真机证据**：Kotlin 容器骨架（`platforms/android-webview/**`）仅静态可审查，未编译、未安装、未运行；WebView 的 WebGPU 实际可用率、GPU 表现、音频策略（自动播放限制）、safeArea 数值、SharedPreferences 性能等均待真机核验。
2. **页面胶水层尚未随包实现**：`AndroidWebViewRuntime` 的 `bridge`（Promise 化 / 事件订阅）与 `page`（Canvas / rAF / 输入 / `fetch` / WebAudio 工厂）需要由容器 assets 内的 JS 胶水层或打包器注入；本切片只固定其注入契约并在 assets 占位页提供最小事件 hub 骨架。
3. **网络实现依赖注入**：容器 `VentoBridge` 当前不提供原生 `request`；页面侧 `page.httpRequest` 需胶水层基于 `fetch` 封装并落实 `timeoutMs` / CORS / 证书策略。
4. **WebGPU 入口 ≠ 可用**：`probeGPU()` 只检查 `page.getGPU()`；WebGPU 上下文创建是否成功取决于真实 System WebView 版本与 flags；同一 Canvas 互斥，降级须上层按 ADR-0011 顺序重建 Canvas 与资源。
5. **`getQuota` 非系统配额**：Kotlin 骨架用 `filesDir.totalSpace`（或应用存储统计）与用户目录文件字节和估算，不是 Android per-app 精确配额；UI 与逻辑需按估算值处理。
6. **无分包 / 无 worker 包装 / 无精确内存能力**：`subpackages=false`、`accurateProcessMemory=false`、`accurateGpuMemory=false` 恒成立；`worker` 仅探测。
7. **根配置未登记**：根 `tsconfig.json` 未添加本包路径，根 `package.json` 无直接依赖（workspace 通配 `packages/*` 已覆盖目录，但无 lockfile 更新 / 未执行安装）；文档（`docs/platform/web-and-android.md`、`docs/roadmap.md`、AGENTS §7 如新增依赖）由主智能体统一更新。

## 真机验证清单（待执行，未验证不得宣称通过）

- [ ] Android 设备 + 系统 WebView 版本记录；验证 `window.__ventoAndroid` 注入、页面加载、返回键与生命周期分发。
- [ ] WebGPU 可用性探测（`navigator.gpu` / `page.getGPU`）与 WebGL2 回退路径（重建 Canvas）在目标机型上的实际结果。
- [ ] 屏幕信息 / safeArea（刘海屏、手势导航、横竖屏切换）与输入坐标换算在真实 DPR、visualViewport 缩放下的正确性。
- [ ] 触摸 / 多指 / 键盘 / 滚轮事件与页面滚动抑制（`touch-action`、`overscroll`）行为。
- [ ] 文件读写（assets 读取、私有目录写入 / 删除 / 边界穿越拒绝）、SharedPreferences 存储容量与性能、配额返回值。
- [ ] 网络请求（CORS、TLS、超时中止、非 2xx）、音频播放策略（用户手势、后台暂停、多路并发）、内存警告事件。
- [ ] 性能基线：启动时间、P95 / P99 帧时间、内存占用（需实测数据，不得用未经验证数字）。
- [ ] 进程被杀 / 切后台 / 旋转 / 分屏 / 返回键 / `exitApp` 的完整生命周期与资源释放。
