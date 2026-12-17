# 02 — 平台适配层

> 状态：已生效 ｜ 更新日期：2026-12-16
> 关联：[platform/](../platform/)、[ADR-0007](../adr/0007-unified-renderer-multi-backend.md)、[ADR-0009](../adr/0009-platform-services-layer.md)、[07-graphics-abstraction.md](07-graphics-abstraction.md)、[08-platform-services.md](08-platform-services.md)

## 1. 原则

1. **不把 DOM 当作平台通用能力。** 小游戏没有 DOM/BOM（iOS = JavaScriptCore，Android = V8）。
2. **不要求小游戏提供完整浏览器 API。**
3. **不为了接口统一而伪造平台不具备的能力。** 用 Capability 表达缺失。
4. 输入、音频、文件、网络、图形上下文**分别抽象**，不合并成一个大而全的平台对象。
5. 业务代码不得直接引用 `wx.*` / `tt.*` / `document.*`。
6. **本层只管运行时基础设施。** 平台级业务能力（广告/账号/支付/更新/合规/远程资源/社交/埋点）属于 **Platform Services**（见 [08](08-platform-services.md)）。

## 2. 接口划分

```ts
export interface Platform {
  readonly type: PlatformType;              // 'browser' | 'android-webview' | 'wechat' | 'douyin' | 'headless'
  readonly capabilities: PlatformCapabilities;
  readonly info: PlatformInfo;

  readonly graphics: GraphicsPlatform;      // Canvas / GPU 上下文
  readonly net: NetworkPlatform;
  readonly fs: FilePlatform;
  readonly storage: StoragePlatform;
  readonly audio: AudioPlatform;
  readonly input: InputPlatform;
  readonly lifecycle: LifecyclePlatform;
  readonly frame: FramePlatform;            // 帧调度（rAF 抽象）
  readonly clock: ClockPlatform;

  /** 平台服务：账号/广告/支付/更新/远程资源/合规/社交/埋点（见 08） */
  readonly services: PlatformServices;
  /** 平台专属扩展。类型上限定平台，业务必须显式 opt-in 并先做能力检查。 */
  readonly extensions: PlatformExtensions;
}
```

### 2.1 GraphicsPlatform

```ts
export interface GraphicsPlatform {
  /** 获取上屏 Canvas。**全局唯一**，实现必须缓存。 */
  getScreenCanvas(): CanvasLike;
  /** 创建离屏 Canvas（仅用作 Canvas 2D 纹理上传源）。 */
  createCanvas(width: number, height: number): CanvasLike;
  /** 创建图片对象。 */
  createImage(): ImageLike;

  /** 探测 GPU 入口（navigator.gpu / wx.getGPU()）。不支持返回 null。 */
  probeGPU(): GPUEntryLike | null;
  /** 创建图形上下文。preferred 为 'webgpu' | 'webgl2'，失败返回 null 由上层降级。 */
  createGraphicsContext(
    canvas: CanvasLike,
    preferred: 'webgpu' | 'webgl2',
    options?: GraphicsContextOptions,
  ): GraphicsContextLike | null;

  /** 屏幕信息：尺寸、DPR、安全区、朝向。 */
  getScreenInfo(): ScreenInfo;
}
```

> **关键约束（微信小游戏）**：`wx.createCanvas()` 首次调用返回唯一上屏画布，之后调用均为离屏画布。因此 `getScreenCanvas()` 必须在初始化时调用一次并缓存；`createCanvas()` 用于离屏 Canvas 2D 光栅化。渲染离屏一律走 `TextureRenderTarget`（FBO / GPUTexture），不依赖离屏 Canvas（见 [01](01-render-target.md)）。
>
> **后端降级约束**：同一个 Canvas 上 `getContext('webgpu')` 与 `getContext('webgl')` 不能共存（微信小游戏已核验）。因此后端降级必须**重建上下文并重新创建所有 GPU 资源**，不能运行时热切换。后端选择流程见 [07](07-graphics-abstraction.md) §4。
>
> **WebGPU 能力不假定**：MRT、异步管线编译、`importExternalTexture`、`timestampWrites`、`popErrorScope` 在微信小游戏上均不可用，必须通过 Capability 探测（见 [ADR-0007](../adr/0007-unified-renderer-multi-backend.md) §5）。
>
> **WebGL2 上下文注入边界（G0 接口已落地；G3 Browser 最小实现已落地）**：`packages/graphics/src/webgl2/` 提供 DOM-free 的 `WebGL2Context`（opaque GL 句柄）与 `probeWebGL2Capabilities/Limits`；WebGL2 后端只接受 Platform Adapter 注入的结构化 context/factory，`packages/graphics` 不得直接依赖 `document` / `window` / 平台 API。`packages/platform` 的 `BrowserPlatform` 提供最小实现：`CanvasLike`、`ImageLike`、`GPUEntryLike`、`GraphicsContextLike { kind: 'webgpu' | 'webgl2'; raw: unknown }`；`getScreenCanvas()` 缓存唯一上屏 canvas；`createGraphicsContext(canvas, 'webgl2', options?)` 返回 `{ kind:'webgl2', raw }`（`raw` 为平台原生上下文对象，由上层适配为 `WebGL2Context`，platform 不反向依赖 graphics）；`probeGPU()` 只如实报告 `navigator.gpu`，`createGraphicsContext(..., 'webgpu')` 在 GPU 入口可用时返回 `{ kind:'webgpu', raw: canvas.getContext('webgpu') }`；平台不创建/不 configure 设备，也不反向依赖 graphics。Browser `FilePlatform` 如实无本地文件系统能力（方法 `CAPABILITY_UNAVAILABLE`），`PlatformCapabilities` 暂不含 graphics 字段（避免 platform → graphics 依赖；图形能力由 `probeGPU` / 上层 `GraphicsDevice.caps` 表达）。真实浏览器像素验证（`tools/spikes/webgl2-pixels`）与真机验证的证据等级见 [platform/web-and-android.md](../platform/web-and-android.md) 与 [07 §13](07-graphics-abstraction.md#13-webgl2-上下文注入与验证证据等级)。

### 2.2 AudioPlatform（双轨）

微信小游戏提供两种音频能力，能力与代价不同，必须分轨抽象：

```ts
export interface AudioPlatform {
  readonly capabilities: AudioCapabilities; // streamPlayback / bufferPlayback / decode / webAudio / maxConcurrentVoices
  /** 流式播放：适合 BGM / 长音频。性能较低但不占内存。 */
  createStreamPlayer(): AudioStreamPlayer;
  /** 缓冲播放：适合短音效。性能好但占内存。 */
  createBufferPlayer(): AudioBufferPlayer;
  /** 解码音频数据为 AudioBuffer。 */
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>;
  readonly maxConcurrentVoices: number;
}
```

> **实现状态（2026-12-16）**：`Platform.audio` 已落地（`packages/platform/src/types.ts`、`headless.ts`、`browser.ts`；`tests/platform-audio.test.ts` 51 项）。`AudioCapabilities` 是能力权威（`AudioPlatform.capabilities` 与 `maxConcurrentVoices` 同值）；`AudioStreamPlayer` 额外提供 `state` / `disposed` / `lastError`（浏览器 `play()` 异步拒绝如 autoplay 无法同步抛出，记录到 `lastError` 并把状态回退）。`HeadlessAudioPlatform` 能力全 false、`maxConcurrentVoices: 0`，所有入口抛 `CAPABILITY_UNAVAILABLE` 不造假播放器；`BrowserPlatform` 通过注入 `window` / `options.audio` 或 `globalThis` 的构造器做**无副作用构造器探测**（不实例化 AudioContext/Audio），WebAudio 缓冲播放 + HTMLAudioElement 流式播放最小实现，懒创建共享 AudioContext、兼容 Promise/回调两种 `decodeAudioData`；浏览器 `maxConcurrentVoices` 默认 16 是引擎保守值而非平台硬上限，可配置。取消/恢复（`AudioContext.resume` / `close`）、voice 池抢占、自然结束事件、小游戏与 Android 音频适配留待后续 Runtime/平台切片。**注意**：`PlatformCapabilities` 不含图形/音频字段（避免 platform → graphics 依赖）；音频能力读 `Platform.audio.capabilities`，图形能力由 `probeGPU` + `GraphicsDevice.caps` 表达。

平台约束（微信小游戏，已核验）：

- Android 同时最多播放 **10 个**音频，超出部分有损处理 → 引擎侧实现 voice 池与优先级抢占。
- iOS 高性能模式**不支持** `useWebAudioImplement` → 探测后降级到 InnerAudio。
- iOS 17.5+ 高性能模式退后台回来**必须销毁重建** WebAudioContext → 由 AudioPlatform 内部处理，业务无感。
- 基础库 ≥ 2.25.3 创建 WebAudioContext 后需主动 `resume()` 一次 → 内部处理。
- 音频格式在 iOS / Android 支持不同 → Asset 导入时按平台校验。

### 2.3 FilePlatform

```ts
export interface FilePlatform {
  /** 代码包内文件：只读，路径不支持相对写法。 */
  readPackageFile(path: string): Promise<ArrayBuffer>;
  /** 本地用户文件：可读写。 */
  readUserFile(path: string): Promise<ArrayBuffer>;
  writeUserFile(path: string, data: ArrayBuffer): Promise<void>;
  removeUserFile(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** 用户文件根目录（微信为 wx.env.USER_DATA_PATH）。 */
  readonly userDataPath: string;
  /** 存储配额（字节）与已用估算。 */
  getQuota(): Promise<{ total: number; used: number }>;
}
```

平台约束（微信小游戏，已核验）：

- 代码包文件**只读**，运行时无法修改或删除。
- 本地用户文件路径协议在 iOS/Android 为 `wxfile://`，开发者工具为 `http://` → **禁止硬编码完整路径**，一律用 `userDataPath` 拼接。
- 本地临时文件不可持久（重启后不保证可用）→ 缓存必须显式转存为用户文件。
- 本地缓存 + 用户文件合计 **200MB**（可申请提升至 1G）→ 纳入 Memory/Storage Budget。

### 2.4 NetworkPlatform

```ts
export interface NetworkPlatform {
  request(options: RequestOptions): Promise<ResponseLike>;
  /** 分包下载（小游戏）。Web 返回 CAPABILITY_UNAVAILABLE。 */
  loadPackage?(name: string, onProgress?: (p: Progress) => void): Promise<void>;
  /** 分包预下载（仅下载不执行）。 */
  preDownloadPackage?(name: string, onProgress?: (p: Progress) => void): Promise<void>;
}
```

### 2.5 FramePlatform

```ts
export interface FramePlatform {
  requestFrame(cb: (timeMs: number) => void): number;
  cancelFrame(id: number): void;
  /** 可选：锁帧（微信 wx.setPreferredFramesPerSecond）。 */
  setPreferredFPS?(fps: number): void;
}
```

**游戏逻辑不得直接依赖 `requestAnimationFrame`**，必须通过 `FramePlatform`。

### 2.6 LifecyclePlatform

```ts
export interface LifecyclePlatform {
  onShow(cb: () => void): Unsubscribe;
  onHide(cb: () => void): Unsubscribe;
  onAudioInterruptionEnd(cb: () => void): Unsubscribe;
  onMemoryWarning?(cb: (level: MemoryWarningLevel) => void): Unsubscribe;
  onResize(cb: (info: ScreenInfo) => void): Unsubscribe;
}
```


### 2.7 InputPlatform（ADR-0023，已落地最小实现）

```ts
export interface InputPlatform {
  readonly capabilities: InputCapabilities; // pointer / touch / keyboard / wheel / multiTouch
  onInput(listener: (event: InputEvent) => void): Unsubscribe;
}
```

- 规范事件 `InputEvent = PointerInputEvent | KeyInputEvent | WheelInputEvent`：DOM-free，字段不含任何平台对象；指针坐标相对上屏画布左上角（已按 backing / CSS 尺寸换算，无 canvas 时用 client 坐标）；键盘用物理 `code` + 字符 `key`；滚轮累计由 Runtime 层处理。
- **Browser**：`BrowserPlatform.input` 惰性绑定 canvas / window / document 事件（pointerdown/move/up/cancel、keydown/keyup、wheel），按注入环境（测试无真实 DOM）或 `globalThis` 读取；`capabilities` 按实际事件源与触摸属性如实计算，无事件源时 `onInput` 抛 `CAPABILITY_UNAVAILABLE`；不自动 `preventDefault`。
- **Headless**：`HeadlessInputPlatform` 的 capabilities 全部为 `false`（不伪造硬件），提供 `emit / emitPointer / emitKey / emitWheel` 仅用于确定性测试注入。
- **Runtime 输入状态**：`@ventogame/input` 的 `InputState` 消费规范事件，提供 key/pointer 持续状态、单帧 pressed/released 边沿、指针快照、wheel 帧累计与事件缓冲；`endFrame()` 清边沿/增量/缓冲，保留持续状态；`bindPlatformInput(platform.input, state)` 负责订阅。`InputState` 不自动挂入 `Engine`（装配层/Demo 每帧调用 `endFrame()`）。
- 小游戏 / Android WebView 输入适配与 pointer capture、触摸手势、IME/文本输入不在当前切片；后续补齐不改变事件接口。


### 2.8 音频平台实现要点（2026-12-16）

- **Headless**：`HeadlessAudioPlatform` capabilities 全 `false`、`maxConcurrentVoices: 0`；`createStreamPlayer` / `createBufferPlayer` / `decodeAudioData` 均报 `CAPABILITY_UNAVAILABLE`（带 hint），不返回空对象或假播放器。
- **Browser**：能力探测只读构造器/prototype（`AudioContext`/`webkitAudioContext` 的 `decodeAudioData` / `createBufferSource` / `createGain`、`Audio` 或注入 `createAudioElement`），不在 `BrowserPlatform` 构造时创建 AudioContext 或音频元素；无音频环境能力全 false。`decodeAudioData` 懒创建共享 AudioContext、兼容 Promise 与旧式回调、结果校验 `AudioBufferLike`（`sampleRate` / `numberOfChannels` / `duration` / `length`），失败包成 `INTERNAL`（保留 cause）；`AudioBufferPlayer` 每次 play 新建 source、复用 gain、apply volume/loop，重复 play 先停旧 source；`AudioStreamPlayer` 映射 src/play/pause/currentTime/volume/loop，`play()` 异步拒绝记入 `lastError` 并回退状态；`dispose()` 幂等，dispose 后操作 `INVALID_STATE`。
- **真实限制**：浏览器无统一并发上限，`maxConcurrentVoices` 默认 16 只是引擎预算（不是平台承诺）；平台层不做 voice 限流/抢占（Runtime 音频池负责）；autoplay 与 `AudioContext.resume()` 需上层在用户手势后处理（当前未自动 resume/close）；`AudioBufferPlayer` 不监听 `onended`；微信 / 抖音 / Android 原生音频适配未实现。
- **测试证据**：`tests/platform-audio.test.ts` 51 项（注入 fake 构造器/节点/元素，Bun 环境无真实音频硬件）；**不等于真机 / 浏览器实际发声验证**。

## 3. Capability 探测

```ts
export interface PlatformCapabilities {
  // ── 图形（详细定义见 07-graphics-abstraction.md §3.2） ──
  webgpu: boolean;
  webgl2: boolean;
  graphics: GraphicsCapabilities;      // floatRenderTarget / mrt / compute / msaa / ...
  featureLevel: FeatureLevel;          // 由 GraphicsCapabilities 推导，不由后端名推导

  // ── 运行时 ──
  offscreenCanvas: boolean;
  wasm: boolean;
  wasmFromBytes: boolean;              // 小游戏为 false：只支持 instantiate(path)
  wasmBrotli: boolean;
  wasmSimd: boolean;
  worker: boolean;
  subpackages: boolean;
  webAudio: boolean;
  streamAudio: boolean;
  userFileSystem: boolean;
  maxConcurrentVoices: number;
  accurateGpuMemory: boolean;          // 几乎所有平台都为 false
  accurateProcessMemory: boolean;
}
```

> **服务能力不在 `PlatformCapabilities` 里。** 账号 / 广告 / 支付 / 更新 / 合规等商业化能力按**发行渠道**适配（ADR-0012），
> 由 `packages/platform-services` 的 `ServiceCapabilities` 表达，描述的是「当前 Platform + Channel 组合」。
> Platform Adapter 只负责运行时基础设施，**不得依赖 Platform Services**（AGENTS.md 红线 2，依赖方向单向向下）。
> 本节早期版本把 `services: ServiceCapabilities` 写进 `PlatformCapabilities`，与该约束冲突，已于 2026-12-15 移除。

规则：

- Capability 为 `false` 时，调用对应能力必须返回 `CAPABILITY_UNAVAILABLE` 错误码，**不得静默降级**。
- 适配层内部的降级（如 `AUDIO_BACKEND_DEGRADED`）在适配层消化并上报；图形能力级降级发生在 **RenderGraph 层**，上报 `GRAPHICS_FEATURE_DEGRADED`（见 07 §3.3）。
- **不得伪造平台不具备的能力。** Web 没有平台激励视频广告，就让 Capability 为 `false`，不提供假实现。

## 4. 各平台适配要点

| 平台 | 关键点 |
|---|---|
| **Browser** | Canvas 由 DOM 创建；ESM；WebGPU 优先（`navigator.gpu`）降级 WebGL2；`WebAssembly.instantiateStreaming`；fetch；Web Audio；localStorage/IndexedDB。平台服务（账号/支付/广告）**需自建**，引擎只留接口 |
| **Android WebView** | 第一阶段用 WebView 容器，与 Web 同构：WebGPU（WebView 121+，需真机实测）优先，WebGL2 降级。Kotlin 负责生命周期、全屏、屏幕方向、原生文件访问、本地缓存、JS Bridge。更新走 Play In-App Updates。**原生渲染后端（wgpu）仅在实测证明必要时启用**，见 [ADR-0011](../adr/0011-android-native-render-escalation.md) |
| **微信小游戏** | 无 DOM；上屏 Canvas 唯一；WASM 只能 `instantiate(path)`；分包；音频双轨；iOS 高性能+ 模式 RGBA 约束；**WebGPU 仅 Android 且限制多（无 MRT 等）**；广告/登录/更新/开放数据域见 [08](08-platform-services.md)。详见 [platform/wechat-minigame.md](../platform/wechat-minigame.md) |
| **抖音小游戏** | `tt.*` 前缀；无 DOM；分包键名与包体限制不同；包内文件需 `tt.mount_ttpkg_file` 挂载到虚拟文件系统；部分 Canvas API 可能缺失；**WebGPU 待核验**。详见 [platform/douyin-minigame.md](../platform/douyin-minigame.md) |
| **Headless** | 无 GPU、无显示。Null 渲染后端 + 虚拟时钟 + 内存文件系统。详见 [ADR-0006](../adr/0006-headless-logic-simulation.md) |

## 5. 禁止事项

- 禁止在 Runtime Core / Rendering / 业务代码中出现 `wx.`、`tt.`、`document.`、`window.`。
- 禁止假设 `window` 存在。
- 禁止硬编码 `wxfile://` 等平台路径协议。
- 禁止把 weapp-adapter 当作基础库能力依赖（它是第三方库，模拟不完整）。
- 禁止在适配层里写游戏语义。
- 禁止伪造平台不具备的能力（Capability 必须如实）。
- 禁止在适配层里实现平台服务（广告/登录/更新等归 Platform Services）。
- 禁止假定 WebGPU 具备 MRT / 异步管线编译 / Timestamp Query / `popErrorScope`。


### 平台适配器实现状态（2026-12-16，ADR-0035）

- `@ventogame/platform-wechat`（P5，注入式 `WeChatRuntime` 边界，不访问全局 `wx`/DOM/Node）：第一阶段默认 WebGL2（`canvas.getContext('webgl2')` raw），WebGPU 为显式实验开关（默认 false；开启时 `probeGPU`/`getContext('webgpu')` raw，不创建/不 configure 设备，不自动降级，同一 Canvas 不同 kind 互斥）；上屏 Canvas 首次调用 `createCanvas` 并缓存唯一实例，`createCanvas(w,h)` 申请离屏前先确保上屏已锁定（防止调用顺序反转抢占上屏）；`getWindowInfo` 优先、safeArea 映射逻辑像素内边距；帧（rAF 注入或上屏 Canvas 回退）、生命周期、存储、文件、网络（`wx.request` 回调/Promise）、触摸归一化、流式 InnerAudio/WebAudio（若可用）与分包加载均经注入 runtime；能力按 runtime 方法存在性如实声明；65 项 fake runtime 等级 1，**真实微信胶水层/真机未验证**（详见 ADR-0035 与 `docs/platform/wechat-minigame.md`）。
- 抖音小游戏 Platform Adapter 未实现（官方文档待核验）；Android WebView Platform Adapter 与 Kotlin 容器骨架已落地但未编译未真机；浏览器/微信/Android 真机性能验证未完成。

- `@ventogame/platform-android-webview`（P5，ADR-0036，注入式 `AndroidWebViewRuntime = {bridge?, page?}` 边界）：完整 Platform 子接口；上屏 Canvas 唯一缓存；`createGraphicsContext` 按 `preferred` 返回 raw，不 configure/不自动降级（上层按 ADR-0011 WebGPU 优先/WebGL2 降级顺序探测并重建 Canvas）；同 Canvas kind 互斥；屏幕 safeArea/insets、rAF/时钟、生命周期（含 onBack/exitApp）、JSON 存储/私有目录文件（路径 canonical 边界）、HTTP、pointer/keyboard/wheel 归一化、流式/缓冲音频；能力按注入方法存在性如实声明；幂等 dispose；测试 86 项（fake runtime 等级 1）；**Kotlin 容器骨架 `platforms/android-webview/` 等级 0（未编译/未运行/未真机，无 gradle/ANDROID_HOME；页面胶水层未实现）**。
