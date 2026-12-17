# @ventogame/platform-wechat

微信小游戏运行时平台适配器（P5 垂直切片）：把微信小游戏宿主 API 以**注入式 `WeChatRuntime` 边界**接入 VentoGame 的 `Platform` 接口，供上层 `WebGL2GraphicsDevice` / `WebGPUDevice` / Engine 消费。

> **证据等级：等级 1（fake runtime 单元测试）**。
> 本切片**未在微信开发者工具 / 真机验证**；所有真实 `requestAnimationFrame`、触摸、存储、文件系统、网络、WebGL2 与 WebGPU 行为仍待真机验证。
> 模拟器 / fake 通过 ≠ 真机通过。

## 平台事实来源与核验日期

本包只依据仓库内已核验的本地官方文档镜像与平台专题文档编写，不凭记忆：

| 来源 | 说明 / 日期 |
|---|---|
| `docs/vendor/wechat-minigame/` | 本地官方文档镜像（`_manifest.json`：`fetchedAt: 2026-12-15T03:15:18.570Z`，共 1849 页）；本包编写时读取日期 **2026-12-16** |
| `docs/platform/wechat-minigame.md` | 平台约束专题；**核验日期 2026-12-15**（WebGPU / 广告 / 更新 / 合规为 2026-12-15 新增核验） |

引用的基础库版本、包体上限等数字均来自上述镜像/专题；镜像会过期，**发布前需回微信官方站点复核**。本包 README 中出现的 `wx.*` 仅为说明宿主 API 对应关系，源码（`src/**`）不出现任何 `wx` / `tt` 全局访问。

## 职责与依赖边界

- **职责**：实现 `@ventogame/platform` 的 `Platform`（`type: 'wechat'`）及其子平台：`graphics`、`frame`、`clock`、`lifecycle`、`storage`、`fs`、`net`、`audio`、`input`；如实报告 `PlatformCapabilities`、`AudioCapabilities`、`InputCapabilities`。
- **依赖方向**：仅依赖 `@ventogame/core` 与 `@ventogame/platform`（`package.json` 的 `dependencies` 仅这两项；无 dev / peer / 第三方依赖）。**不导入** `@ventogame/graphics`、engine、rpg、channel、platform-services、tests。
- **不访问宿主全局**：源码不读取 `wx` / `tt` / `window` / `document` / `navigator` / `globalThis` / `GameGlobal`，不使用 Node 内置模块、`process`、`require`、`Buffer`、宿主计时器、`fetch` / `XMLHttpRequest` / `WebSocket` / `localStorage`、`Date`、`Math.random`；UTF-8 编解码为纯 JS 实现，不依赖 `TextEncoder` / `TextDecoder`。
- **不消费图形/引擎**：`createGraphicsContext()` 只返回 `{ kind, raw }`（原生上下文），不构造 `WebGL2Context` / WebGPU 设备；上层负责适配为 `WebGL2GraphicsDevice` / `WebGPUDevice`。
- **证据边界**：只做平台基础设施；广告 / 账号 / 支付 / 存储接管等商业化能力属于 Channel 适配器，不在本包。

## 注入边界：`WeChatRuntime`

真实接入时由宿主胶水层把微信小游戏全局 API 映射为 `WeChatRuntime`（定义见 `src/runtime.ts`）。适配器只调用注入对象，不触碰全局。所有字段可选：**方法缺失 → 对应能力如实为 `false`，调用抛 `CAPABILITY_UNAVAILABLE`**，不伪造能力、不静默降级。

| 领域 | `WeChatRuntime` 字段（映射的真实 API） |
|---|---|
| Canvas / 图形 | `createCanvas`（`wx.createCanvas`）、`createImage`（`wx.createImage`）、`getGPU`（`wx.getGPU`）、`getWindowInfo`（`wx.getWindowInfo`，优先）、`getSystemInfoSync`（`wx.getSystemInfoSync`，回退） |
| 帧 / 时钟 | `requestAnimationFrame` / `cancelAnimationFrame`（全局）、`setPreferredFramesPerSecond`（`wx.setPreferredFramesPerSecond`，1–60）、`now`（可选时钟注入；缺失回退核心 `SystemClock`） |
| 生命周期 | `onShow` / `offShow`、`onHide` / `offHide`、`onWindowResize` / `offWindowResize`、`onMemoryWarning` / `offMemoryWarning`、`onAudioInterruptionEnd` / `offAudioInterruptionEnd` |
| 存储 | `getStorageSync` / `setStorageSync` / `removeStorageSync`、`clearStorageSync`、`getStorageInfoSync` |
| 文件系统 | `getFileSystemManager`（`wx.getFileSystemManager`，返回含同步方法的 manager）、`env.USER_DATA_PATH`（`wx.env.USER_DATA_PATH`） |
| 网络 / 分包 | `request`（`wx.request`，回调风格 / `RequestTask` / 兼容 Promise）、`loadSubpackage`（`wx.loadSubpackage`） |
| 输入 | `onTouchStart` / `offTouchStart`、`onTouchMove` / `offTouchMove`、`onTouchEnd` / `offTouchEnd`、`onTouchCancel` / `offTouchCancel` |
| 音频 | `createInnerAudioContext`（`wx.createInnerAudioContext`）、`createWebAudioContext`（`wx.createWebAudioContext`，基础库 ≥ 2.19.0） |
| 能力探测 | `createWorker`（仅用于 `PlatformCapabilities.worker`，不实现 Worker API） |

**构造校验**：`createWeChatPlatform(runtime, options?)` 会校验 `runtime` 为非空对象、已提供的方法字段均为函数、`env` / `USER_DATA_PATH` 类型合法；非法时抛 `INVALID_ARGUMENT`（带 `details.path` 与 `hint`）。底层方法抛错统一包装为 `INTERNAL` 并保留 `cause`（已是 `EngineError` 则原样返回）。

**真实接入注意**：宿主胶水层不要把 `wx` 直接暴露给上层，只构造 `WeChatRuntime` 传给 `createWeChatPlatform`；注意微信部分 API 是回调风格（`wx.request`、`loadSubpackage`、`decodeAudioData`），适配器已处理。

### 构造选项 `WeChatPlatformOptions`

| 选项 | 默认 | 说明 |
|---|---|---|
| `enableExperimentalWebGPU?: boolean` | `false` | 仅显式传 `true` 才允许 WebGPU 实验路径；非法类型抛 `INVALID_ARGUMENT` |
| `maxConcurrentVoices?: number` | 缓冲播放可用时 `10`，否则 `0` | 正整数；只有流式能力时为 0（选项仍会校验）；默认 10 来自镜像“Android 最多同时播放 10 个音频” |
| `userFileQuotaBytes?: number` | `200 * 1024 * 1024`（200MiB） | 用户文件总配额；正整数。镜像文档写本地缓存 + 用户文件合计 ≤ 200MB，可申请提升至 1G；提升后由宿主传入实际值 |

## 平台能力（如实）

`platform.capabilities`（`PlatformCapabilities`，冻结）：

| 字段 | 判定 |
|---|---|
| `packageFiles` | `getFileSystemManager()` 返回 manager 且含 `readFileSync` |
| `userFileSystem` | 同上且含 `writeFileSync` 且 `env.USER_DATA_PATH` 为非空字符串 |
| `persistentStorage` | `getStorageSync` + `setStorageSync` + `removeStorageSync` 均为函数 |
| `network` | `request` 为函数 |
| `subpackages` | `loadSubpackage` 为函数 |
| `worker` | `createWorker` 为函数 |
| `accurateProcessMemory` / `accurateGpuMemory` | 恒为 `false`（微信不提供精确进程/GPU 内存读数） |

> `PlatformCapabilities` 没有图形 / 音频 / 输入字段：图形能力通过 `probeGPU()` / `createGraphicsContext()` 如实表达，音频与输入各有独立 `capabilities`。
> `keys()` 额外需要 `getStorageInfoSync`、`exists` 需要 `accessSync`、`removeUserFile` 需要 `unlinkSync`、`getQuota` 需要 `statSync`；缺失时对应调用单独抛 `CAPABILITY_UNAVAILABLE`（不会伪造结果）。

- `audio.capabilities`：`streamPlayback = typeof createInnerAudioContext === 'function'`；`webAudio = bufferPlayback = decode = typeof createWebAudioContext === 'function'`；`maxConcurrentVoices` 与 `platform.audio.maxConcurrentVoices` 相同。
- `input.capabilities`：四个 `onTouch*` 齐全时 `{pointer:true, touch:true, multiTouch:true, keyboard:false, wheel:false}`；否则全部 `false`（微信触摸 API 不提供键盘 / 滚轮）。

## 图形：WebGL2 默认，WebGPU 显式实验开关

### Canvas / Image / ScreenInfo

- `graphics.getScreenCanvas()`：首次调用 `runtime.createCanvas()` 并**缓存唯一上屏 Canvas**（镜像核实：`wx.createCanvas()` 首次返回上屏画布，后续均为离屏画布）；返回 `CanvasLike` 薄包装，`width` / `height` 读写透传原生对象，`getContext` 透传原生对象。可用 `unwrapWeChatCanvas(canvas)` 取回原生 Canvas。
- `graphics.createCanvas(width, height)`：校验正有限数，调用 `runtime.createCanvas()` 并设置尺寸，返回离屏 Canvas 包装（不缓存）。
- `graphics.createImage()`：优先 `runtime.createImage()`；缺失时回退到**已缓存上屏 Canvas** 的原生 `createImage()`（不强制创建上屏 Canvas）；都不可用抛 `CAPABILITY_UNAVAILABLE`。
- `graphics.getScreenInfo()`：优先 `runtime.getWindowInfo()`（基础库 ≥ 2.20.1），抛错 / 缺省时回退 `getSystemInfoSync()`；两者都缺失抛 `CAPABILITY_UNAVAILABLE`。映射公式（纯函数 `mapWeChatScreenInfo` 可单测）：
  - `width = screenWidth > 0 ? screenWidth : windowWidth > 0 ? windowWidth : 0`；`height` 同理；
  - `dpr = pixelRatio > 0 ? pixelRatio : 1`；
  - `orientation`：优先 `deviceOrientation`（`landscape*` / `portrait*` 前缀），缺失或非法时按 `width > height ? 'landscape' : 'portrait'`；
  - `safeArea` 为平台要求的**内边距**（逻辑像素，不乘 DPR）：`top = clamp(safe.top, 0, height)`、`left = clamp(safe.left, 0, width)`、`right = clamp(width - safe.right, 0, width)`、`bottom = clamp(height - safe.bottom, 0, height)`；缺失 / 非法字段按 0 回退。
  - **横屏注意**：镜像说明微信 `safeArea` 是“竖屏正方向下的安全区域”，横屏时微信返回的坐标语义可能需真机复核；适配器只按上述公式线性映射，真机横屏安全区待验证。

### 上下文创建与切换语义

- `createGraphicsContext(canvas, preferred, options?)` 只返回 `{ kind, raw }` 或 `null`；**不自动降级 / 不自动切换后端**。
- **WebGL2 是第一阶段默认路径**：`preferred === 'webgl2'` 时调用原生 `canvas.getContext('webgl2', options)`，返回 `{kind:'webgl2', raw}`；返回 `null` / `undefined` 时适配器返回 `null`（不锁定该 Canvas，之后可重试或改选）。
- **WebGPU 是实验路径，默认关闭**：`enableExperimentalWebGPU` 省略或 `false` 时：
  - `probeGPU()` 直接返回 `null`，**不调用** `runtime.getGPU()`；
  - `createGraphicsContext(canvas, 'webgpu')` 直接返回 `null`，**不调用** `runtime.getGPU()` / `canvas.getContext('webgpu')`。
- **开关显式开启（`true`）时**：
  - `probeGPU()` 调用 `runtime.getGPU()`，返回非空对象/函数时给出 `{ raw: gpu }`，否则 `null`（镜像：仅 Android 支持，非 Android 返回 `undefined`；需微信 ≥ 8.0.79 / 基础库 ≥ 3.17.3 / Android ≥ 10）；
  - `createGraphicsContext(canvas, 'webgpu')` 先确认 `runtime.getGPU()` 可用，再调用 `canvas.getContext('webgpu')`，成功返回 `{ kind: 'webgpu', raw }`，否则 `null`；
  - **适配器不创建 / 不配置设备**：不要在此处调用 `context.configure(...)`；上层创建 device 后必须按镜像要求先 `context.configure({ device, format: gpu.getPreferredCanvasFormat() })` 才能创建资源（单 device；WGSL only；不支持 MRT、异步管线编译、`importExternalTexture`、`timestampWrites`、`popErrorScope`；`requiredFeatures` / `requiredLimits` 当前无效；发布时关闭 `uncapturederror`）。
  - **同一 Canvas 互斥**：镜像核实同一 Canvas 上 `webgpu` 与 `webgl` 上下文不能共存。适配器以原生 Canvas 为键缓存上下文类型：同一 kind 再次请求返回缓存对象（不重复调用 `getContext`）；不同 kind 返回 `null`（不调用 `getContext`）。降级必须由上层**重建 Canvas 并重建全部 GPU 资源**。
  - **WebGPU 不保证更快**：官方说明 WebGPU 主要降低 CPU 提交开销，GPU Bound / 中低端设备收益有限；不要把它当作立项理由。第一阶段交付以 WebGL2 为准。

## 帧 / 时钟 / 生命周期

- **帧调度**：优先 `runtime.requestAnimationFrame`；缺失时惰性回退到已取得上屏 Canvas 的原生 `Canvas.requestAnimationFrame` 实例方法（镜像核实为 Canvas 实例方法）。两者都缺 → `CAPABILITY_UNAVAILABLE`。`cancelFrame` 除调用宿主取消外，适配器自身也会阻止已取消帧的回调再投递（防取消竞态）；回调时间戳优先 rAF 传入的有限数值，否则取 `clock.now()`；回调异常直接传播（不吞）。`dispose()` 取消全部待处理帧并幂等；之后 `requestFrame` / `setPreferredFPS` 抛 `INVALID_STATE`，`cancelFrame` 无操作。
- **`setPreferredFPS(fps)`**：1–60 整数（镜像有效范围），映射 `setPreferredFramesPerSecond`；非法值 `INVALID_ARGUMENT`，方法缺失 `CAPABILITY_UNAVAILABLE`。
- **时钟**：`WeChatClock` 优先 `runtime.now()`，缺失时回退核心 `SystemClock`（真实墙钟；源码不出现 `Date`）。
- **生命周期**：`onShow` / `onHide` 维护 `lifecycle.visible`（初始 `true`），并支持 `onResize`（每次事件重新调用 `getScreenInfo()` 发出完整 `ScreenInfo`）、`onMemoryWarning`（`level >= 15` → `critical`，5 / 10 / 缺失 / 非法 → `moderate`，镜像：Android 5/10/15，iOS 可能无 level）、额外扩展 `onAudioInterruptionEnd(callback)`（不在 `LifecyclePlatform` 接口内，真实恢复策略留待后续切片 / Runtime 层）。监听惰性注册单一包装监听；最后一个订阅取消时若对应 `off*` 存在则注销，否则保留包装监听但**停止投递**；监听器异常直接传播；`dispose()` 幂等并注销全部已注册监听；之后订阅抛 `INVALID_STATE`。

## 存储

- 映射同步 API：`getStorageSync` / `setStorageSync` / `removeStorageSync` / `getStorageInfoSync`；额外提供 `storage.clear()`（`clearStorageSync`，缺方法抛 `CAPABILITY_UNAVAILABLE`）。
- **JSON 语义**（与 Headless `MemoryStorage` 对齐）：`set` 执行 `JSON.stringify` 后以字符串写入；`get` 读取后 `JSON.parse`；`set(key, undefined)` 等同删除；不可序列化值抛 `INVALID_ARGUMENT`。
- 微信对缺失 key 常返回 `''`：适配器映射为 `undefined`（合法空字符串保存为 JSON `'""'`，不会混淆）。若读到非本适配器写入的非 JSON 字符串，抛 `INTERNAL` 并保留 `cause` / `key`。
- `keys()` 依赖 `getStorageInfoSync().keys`（必须数组，否则 `INTERNAL`），过滤非字符串项。
- key 必须为非空字符串（`INVALID_ARGUMENT`）；底层抛错映射 `INTERNAL`（带 `operation`、`key`）。
- 镜像限制：单 key ≤ 1MB、总上限 10MB（由宿主异步限制，适配器不做客户端配额模拟）；`clear()` 会清空整个存储命名空间，调用方需谨慎。

## 文件系统

- 构造时解析 `getFileSystemManager()`：抛错 / 返回非对象 / manager 方法字段非函数时不阻断平台构造（`packageFiles` / `userFileSystem` 能力为 `false`），错误保留并在具体文件操作时抛出（分别为 `INTERNAL` / `INTERNAL` / `INVALID_ARGUMENT`，保留 `cause` 与 `hint`）。`userDataPath` 直接取 `runtime.env.USER_DATA_PATH`（缺失时 `''`，`userFileSystem` 为 `false`）。
- **代码包文件**（只读）：`readPackageFile(path)`；路径规范化为无前导 `/` 的根相对路径（镜像：`/a/b/c`、`a/b/c` 合法；`./a/b/c`、`../` 非法，含 `.` / `..` 段或协议直接 `INVALID_ARGUMENT`）。
- **用户文件**：`readUserFile` / `writeUserFile` / `removeUserFile` / `exists(path, 'user')`；路径必须是相对路径，拒绝前导 `/`、`\`、盘符、`..` / `.` / 空段与 `://` 协议；一律拼接 `${userDataPath}/${relative}`（去掉尾部多余 `/`），**不硬编码 `wxfile://` 或 `http://`**（镜像：iOS/Android 为 `wxfile://`、开发者工具为 `http://`）。
- `readFileSync` 不传 encoding，期望返回 `ArrayBuffer`（兼容 `ArrayBufferView` 拷贝为精确 `ArrayBuffer`；其他返回类型 → `INTERNAL`）。
- `exists` 使用 `accessSync`；不存在（`errno 1300002` 或 errMsg 含 no such file / not found / not exist）返回 `false`，其他错误照常映射。`exists(path, 'package')` 需 `packageFiles` 能力 + `accessSync`。
- **错误映射**：`1300002` → `NOT_FOUND`；`1300202` → `OUT_OF_MEMORY`；其余 → `INTERNAL`（保留 `cause`、`operation`、`path` / `scope`、`errno`、`errMsg` 与 `hint`）。未知错误不吞。
- **配额查询** `getQuota()`：调用 `statSync(userDataPath, true)` 递归统计；数组元素 `{ stats }` 中 `isDirectory() === true` 的项跳过，其余累加有限非负 `size`；返回 `{ total, used }`，`total` 默认 200MiB（`options.userFileQuotaBytes` 可覆盖）。镜像：本地缓存 + 用户文件合计 ≤ 200MB，可申请提升至 1G；临时文件重启后不保证可用，适配器不暴露临时文件 API。

## 网络与分包

- `net.request(options)` 映射 `wx.request`：适配器统一传 `responseType: 'arraybuffer'`，同时兼容回调风格（`success` / `fail`）与返回 Promise；回调 / Promise 任一先结算，重复结算忽略。`timeoutMs` 透传 `timeout`（基础库 ≥ 2.10.0，默认 60000ms；不创建客户端计时器）。
- 成功结果映射为 `ResponseLike`：`status` 取 `statusCode`（兼容 `status`），`ok = 2xx`（**HTTP 非 2xx 仍 resolve**，`ok:false`）；`headers` 取 `header` / `headers` 并转小写；`data` 支持 `ArrayBuffer`、`ArrayBufferView`、字符串与可 JSON 化对象，`arrayBuffer()` / `text()` / `json()` 由适配器基于纯 JS UTF-8 编解码提供（`json()` 非法 JSON 返回 rejected Promise）。不支持客户端构造 `Response` 流式分块读取（截图切片范围）。
- 传输失败 / 超时 / 中止 / 同步抛错统一 reject `INTERNAL`，`details` 含 `{ url, reason: 'timeout' | 'aborted' | 'request_failed', errMsg, errno? }`，保留 `cause` 与 `hint`。core 暂无专用网络错误码，故映射 `INTERNAL`；请求取消（`RequestTask.abort()`）本切片未暴露到接口（仅识别失败原因）。
- 参数校验：`options` 对象、`url` 非空字符串、`method` ∈ `GET/POST/PUT/DELETE`（默认 `GET`）、`timeoutMs` 正有限数、`headers` 值为字符串、`body` 为字符串或 `ArrayBuffer`；非法抛 `INVALID_ARGUMENT`。能力缺失（无 `request`）抛 `CAPABILITY_UNAVAILABLE`。
- `loadPackage(name, onProgress?)` 映射 `loadSubpackage`（下载并执行，基础库 ≥ 2.1.0）：进度从 `LoadSubpackageTask.onProgressUpdate` 取 `totalBytesWritten` / `totalBytesExpectedToWrite` 映射为 `{ loaded, total }`（字节；缺失 / 非法按 0，结算后忽略进度）；成功 resolve，失败 reject `INTERNAL`（`details: { name, errMsg }`）。
- **未实现 `preDownloadPackage`**：镜像 API 页注明 `wx.preDownloadSubpackage` 当前仅支持 `packageType: 'workers'`，不能预下载普通分包，因此不伪造该能力（可选方法保持未定义）。
- 镜像包体约束（由构建/宿主侧保证，适配器不管控）：主包 ≤ 4MB、整包 ≤ 30MB、独立分包 ≤ 4MB、通用适配线 `game.js` ≤ 2MB；代码变更走版本审核，无代码热更。

## 输入（触摸 → 规范 `PointerInputEvent`）

- 映射 `onTouchStart / onTouchMove / onTouchEnd / onTouchCancel` 为 ADR-0023 规范事件，`pointerType` 固定 `'touch'`；`changedTouches` 每个触点按顺序产生一个事件（多指支持）；`changedTouches` 缺失时才回退 `touches`。
- 字段：`pointerId` 取 `identifier`（非负安全整数，否则 0）；`phase`：start→`down`、move→`move`、end→`up`、cancel→`cancel`；`button`：down/up 为 0，move/cancel 为 -1；`buttons`：down/move 为 1，up/cancel 为 0；`pressure` 取 `force` 并 clamp 到 0..1（缺失 / 非法为 0）；`timestampMs` 取事件 `timeStamp`（缺失 / 非有限为 0）。
- 坐标换算：存在已缓存上屏 Canvas 且可取得正屏幕逻辑尺寸时：`x = clientX * canvas.width / screen.width`、`y = clientY * canvas.height / screen.height`（`clientX/Y` 优先，缺失回退 `pageX/Y`，与微信官方适配指南的 Canvas 后备坐标换算一致；`canvas.width` 与屏幕尺寸之比已包含 DPR 缩放）；无上屏 Canvas / 无屏幕信息 / 尺寸非法时回退原始 `clientX/Y`。**输入不会强制创建上屏 Canvas**（用 `graphics.peekScreenCanvas()` 只读查看）。
- 惰性注册一组包装监听；最后订阅取消时若四个 `offTouch*` 齐全则注销，否则保留包装监听但不再投递；监听器异常直接传播；`dispose()` 幂等并注销已注册监听；之后 `onInput` 抛 `INVALID_STATE`。能力缺失或任一 `onTouch*` 缺失时 `onInput` 抛 `CAPABILITY_UNAVAILABLE`。

## 音频

- **流式播放**：`createStreamPlayer()` → `runtime.createInnerAudioContext()`（不传 `useWebAudioImplement`，默认走简流式路径）。`play(src)` 校验非空字符串，设置 `src` / `volume` / `loop` 后调用 `play()`；`pause` / `stop` 幂等映射并维护 `state`；`setVolume` 校验 0..1 有限数（不自动 clamp），`setLoop` 校验布尔；play 前设置会缓存并应用到首次播放。注册 `onError` 记录 `lastError`（`EngineError` `INTERNAL`，`details` 含 `errMsg` / `errCode` / `src`，`state` 从 `playing` 回退 `idle`）；若 fake / 平台让 `play()` 返回 Promise，拒绝时同样记录 `lastError`（保留 `cause`）并回退 `idle`，且旧 play 的迟到拒绝不覆盖新 play。`dispose()` 幂等：`offError`（若有）+ `stop` + `destroy`（若有）；之后仅 `state` / `disposed` / `lastError` 可读，其余操作抛 `INVALID_STATE`。
- **能力探测与缓冲播放**：构造时调用一次 `createWebAudioContext()` 探测并复用该上下文；工厂缺失 / 抛错 / 返回非法对象时降级为不可用（不阻断平台构造，兼容 iOS 高性能模式不支持 WebAudio），仅当上下文具备 `destination` + `createBufferSource` + `createGain` 时才声明 `bufferPlayback`、具备 `decodeAudioData` 时才声明 `decode`；探测成功后尽力调用一次 `resume()`（镜像建议基础库 ≥ 2.25.3 主动 resume 一次；同步异常与 Promise 拒绝都不阻断、不产生未处理 rejection）。`createBufferPlayer()` 返回播放器并复用该上下文；`play(buffer)` 校验 `AudioBufferLike`（`sampleRate > 0` 有限、`numberOfChannels` 安全整数 ≥ 1、`duration ≥ 0` 有限、`length` 安全整数 ≥ 1），建立 `source → gain → destination` 链路并 `start()`；重复 play 先 `stop` + `disconnect` 旧 source；`setVolume` 更新 `gain.value`（play 前缓存）；`setLoop` 更新当前 source 与后续 source；`stop()` 幂等；`dispose()` 停止 / 断开 source 与 gain；之后操作 `INVALID_STATE`。上下文缺少 `destination` / `createBufferSource` / `createGain` 时能力降级、`createBufferPlayer()` 直接抛 `CAPABILITY_UNAVAILABLE`；方法存在但返回非法节点（如 `createBufferSource()` 返回 null）时 `play()` 抛 `CAPABILITY_UNAVAILABLE`。
- **解码**：`decodeAudioData(ArrayBuffer)` 能力检查先于输入校验（无能力时非法输入也先报 `CAPABILITY_UNAVAILABLE`）；输入必须为非空 `ArrayBuffer`（`INVALID_ARGUMENT`）；兼容 `decodeAudioData(data, success, error)` 回调、Promise 与直接返回缓冲；结果须通过 `AudioBufferLike` 校验，非法结果 / 原生失败 / 同步抛错映射 `INTERNAL`（保留 `cause` / `byteLength` / `hint`）。
- **默认 voice 预算**：缓冲播放可用时 `maxConcurrentVoices = 10`（镜像：Android 最多同时播放 10 个音频；不是所有平台实测硬上限），可由构造选项覆盖；只有流式能力时为 0。
- **`dispose()`**：平台 dispose 会释放所有已创建播放器并尽力 `close()` 共享 `WebAudioContext`（Promise 拒绝已处理）；之后创建播放器 / 解码抛 `INVALID_STATE`。平台 dispose 幂等，并收集首个错误后继续清理。
- **已知限制（待真机验证 / 后续切片）**：
  - 不自动实现 voice 池抢占、优先级调度（Runtime / 音频服务层职责）；
  - 不自动处理 iOS 高性能模式不支持 `useWebAudioImplement` 的降级、iOS 长音频无 `playbackRate`、iOS 17.5+ 高性能模式退后台后 WebAudio 需销毁重建；
  - 音频中断结束事件仅通过 `lifecycle.onAudioInterruptionEnd` 转发，不自动恢复播放；
  - 音频格式 / 编解码支持差异、自动播放限制以真机为准。

## 错误映射

| 场景 | 错误码 |
|---|---|
| runtime 未提供方法 / manager 缺子方法 / 上下文缺方法 / 无能力工厂 | `CAPABILITY_UNAVAILABLE`（`details.capability` + `hint`） |
| 参数 / 路径 / 选项 / 音频数据 / buffer / body 非法 | `INVALID_ARGUMENT`（`details` + 可选 `hint`） |
| dispose 后调用播放器 / 平台工厂 / 订阅 / frame | `INVALID_STATE` |
| 文件系统 `errno 1300002` 或 fail “no such file / not found / not exist” | `NOT_FOUND` |
| 文件系统 `errno 1300202`（存储上限） | `OUT_OF_MEMORY` |
| 其他 runtime 抛错 / 原生解码失败 / 网络传输失败 / 文件系统其他错误 / 非法返回值 / 损坏存储 | `INTERNAL`（保留 `cause`，带 `details` 与 `hint`） |

core 暂无网络 / 音频专用错误码，相关失败按 `INTERNAL` 映射并保留结构化 `details`（`reason` / `byteLength` 等）；已存在的 `EngineError` 原样透传。

## 释放（dispose）语义

- `platform.dispose()` **幂等**：取消待处理帧 → 注销生命周期监听 → 注销输入监听 → 释放音频播放器并关闭共享 WebAudioContext；各子清理出错会继续执行其余清理，并在最后抛出首个错误。
- 不销毁上层拥有的 WebGL2 / WebGPU 资源或原生图形上下文（由渲染层显式释放）；不改变 `graphics` / `storage` / `fs` / `net` 的可用性（它们无长期宿主资源）。
- 平台 dispose 后：`frame.requestFrame` / `setPreferredFPS`、`lifecycle` / `input` 订阅、`audio` 工厂与解码抛 `INVALID_STATE`；`cancelFrame` / 取消订阅 / 二次 dispose 为无操作。

## 目录结构

```
packages/platform-wechat/
  package.json
  tsconfig.json
  README.md
  src/
    index.ts       导出入口（平台 + 子平台 + runtime 类型）
    runtime.ts     注入式 WeChatRuntime 与事件/对象结构类型
    internal.ts    参数校验、错误包装、类型守卫、纯 JS UTF-8 编解码
    platform.ts    WeChatPlatform / createWeChatPlatform
    graphics.ts    WeChatGraphicsPlatform（Canvas / Image / ScreenInfo / 上下文 / GPU 开关）
    frame.ts       WeChatFramePlatform / WeChatClock
    lifecycle.ts   WeChatLifecyclePlatform（含 onAudioInterruptionEnd 扩展）
    storage.ts     WeChatStoragePlatform（JSON 语义）
    fs.ts          WeChatFilePlatform（同步文件 API / 配额）
    network.ts     WeChatNetworkPlatform（request / loadPackage）
    input.ts       WeChatInputPlatform（触摸 → PointerInputEvent）
    audio.ts       WeChatAudioPlatform（流式 / 缓冲 / 解码）
```

## 测试与验证记录

> 以下为本地实际运行输出摘要（运行日期 2026-12-16，环境 Bun 1.4.5 / darwin arm64）。
> 测试均为 **fake runtime（等级 1）**，不涉及微信开发者工具或真机。

| 命令 | 结果（2026-12-16 实际运行） |
|---|---|
| `bunx tsc -p packages/platform-wechat/tsconfig.json --noEmit` | 通过（无输出，exit 0） |
| `bun test tests/platform-wechat*.test.ts` | **65 pass / 0 fail**，2 个文件，1295 个 expect，约 30–80 ms（随负载波动） |
| `bunx tsc -p tsconfig.json --noEmit` | 通过（无输出，exit 0；当时并行 W2/W3 未引入失败） |
| `bun test`（全量） | **2977 pass / 0 fail**，153 个文件，69717 个 expect，约 10–13 s；当时未观察到并行 W2/W3 相关失败（并行改动后数量可能变化） |

测试文件：

- `tests/platform-wechat.test.ts`：构造 / 能力 / 选项 / 图形 / 帧 / 生命周期 / 存储 / 文件 / 网络 / 输入 / 音频 / dispose 行为。
- `tests/platform-wechat-boundary.test.ts`：包边界（依赖仅 core + platform、无 DOM lib / Node 内置 / 第三方依赖、源码无 `wx` / `tt` / 宿主全局 / `Date` / 计时器 / 全局编解码等）、README 事实与来源检查。

## 待办与后续建议（交给协调者）

1. **根配置 / 工作区**：根 `tsconfig.json` 尚未添加 `@ventogame/platform-wechat` 路径；`package.json` / workspace 脚本 / lockfile 是否需要登记本包，由协调者统一处理（本切片按约束未修改根配置及无关文件）。
2. **真实微信宿主胶水层**：本包只定义 `WeChatRuntime`；需要后续在微信小游戏入口实现真实 `wx` → `WeChatRuntime` 映射（`createCanvas` 上屏唯一性、`getWindowInfo`、`getGPU`、触摸 / 生命周期 / 存储 / FS / 网络 / 音频回调适配）。
3. **真机验证清单**：上屏 Canvas 首调唯一性、`getWindowInfo` 安全区横竖屏语义、屏幕缩放触摸坐标、WebGL2 创建与 DPR、`requestAnimationFrame` 回调时间戳、`setPreferredFramesPerSecond`、`loadSubpackage` 进度、`InnerAudioContext` 错误码 / 销毁、`WebAudioContext` resume / iOS 高性能模式、WebGPU（仅 Android 实验）初始化顺序（先 `configure` 再建资源）与限制。
4. **文档**：`docs/platform/wechat-minigame.md` 可补充本适配器能力映射与实现状态（`WebGL2` 默认 / WebGPU 实验开关、`preDownloadPackage` 暂不实现、默认 200MiB 配额等），本切片未修改 docs。
5. **上层接入**：`packages/graphics` 的 `WebGL2GraphicsDevice` / `WebGPUDevice` 通过 `platform.graphics.createGraphicsContext()` 得到 raw 上下文后，自行负责 `configure`、设备与资源生命周期；Engine 仅以 raw 入口消费，不把适配器类型泄漏到业务代码。
6. **已知未做**：Worker API、广告 / 账号 / 支付 / 渠道能力、真机性能数据（无实测性能数字，禁止作为验收依据）、`RequestTask.abort()` 暴露、临时文件 / `saveFile` / `copyFile`、压缩包分包 / 独立分包管理、音频 voice 池抢占与中断恢复。
