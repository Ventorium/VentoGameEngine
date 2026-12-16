/**
 * 平台适配层接口。
 *
 * 原则（`docs/architecture/02-platform-adapter.md` §1）：
 * - 不把 DOM 当作平台通用能力（小游戏没有 DOM/BOM）。
 * - 不为了接口统一而伪造平台不具备的能力，缺失用 Capability 表达。
 * - 输入、音频、文件、网络、图形上下文分别抽象。
 * - 本层只管运行时基础设施；商业化能力属于 Platform Services。
 *
 * **当前切片范围**：帧调度 / 时钟 / 生命周期 / 存储 / 文件 / 网络 / 图形入口 / 输入事件流。
 * 图形接口只提供平台级 Canvas / GPU 入口与 raw 上下文（`unknown`），不声明
 * DOM 类型，也不声称 raw 就是 `packages/graphics` 的 `WebGL2Context`；由上层
 * 适配器 / 渲染后端负责转换。输入事件归一化为 DOM-free 的规范事件（ADR-0023）；
 * 音频按双轨（流式 / 缓冲）抽象（`docs/architecture/02-platform-adapter.md` §2.2）：
 * 本切片提供 `AudioPlatform` 接口、Headless 如实缺失实现与 Browser 最小实现。
 */

import type { Clock, EngineError, Unsubscribe } from '@ventogame/core';

export type PlatformType = 'browser' | 'android-webview' | 'wechat' | 'douyin' | 'headless';

export interface ScreenInfo {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly orientation: 'portrait' | 'landscape';
  /** 安全区内边距（刘海 / 圆角 / 手势条），单位为逻辑像素。 */
  readonly safeArea: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
}

export interface PlatformInfo {
  readonly name: string;
  /** 是否为无显示、无 GPU 的模拟环境。 */
  readonly headless: boolean;
}

/**
 * 平台画布的最小结构化接口（不依赖 DOM lib 类型）。
 *
 * `getContext` 返回平台原生上下文（`unknown`），由上层适配为
 * `packages/graphics` 的 `WebGL2Context` 或 WebGPU 设备；本层不假设其运行时形状。
 */
export interface CanvasLike {
  width: number;
  height: number;
  getContext(contextId: string, options?: unknown): unknown | null;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  style?: { width?: string; height?: string; display?: string };
}

/** 平台图片对象的最小结构化接口（不依赖 DOM lib 类型）。 */
export interface ImageLike {
  src: string;
  readonly width?: number;
  readonly height?: number;
  readonly naturalWidth?: number;
  readonly naturalHeight?: number;
  readonly complete?: boolean;
  crossOrigin?: string | null;
  decode?(): Promise<void>;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
}

export type GraphicsContextKind = 'webgpu' | 'webgl2';

/**
 * 创建图形上下文时的平台无关选项。
 *
 * 字段映射到 WebGL2 context attributes（未知字段由平台忽略）；WebGPU 配置
 * 不在本切片范围。不引入 DOM 的 `WebGLContextAttributes` 类型。
 */
export interface GraphicsContextOptions {
  readonly alpha?: boolean;
  readonly depth?: boolean;
  readonly stencil?: boolean;
  readonly antialias?: boolean;
  readonly premultipliedAlpha?: boolean;
  readonly preserveDrawingBuffer?: boolean;
  readonly powerPreference?: 'default' | 'high-performance' | 'low-power';
  readonly failIfMajorPerformanceCaveat?: boolean;
  readonly desynchronized?: boolean;
  readonly xrCompatible?: boolean;
}

/**
 * 平台返回的图形上下文句柄。
 *
 * `raw` 是平台原生对象（浏览器 `WebGL2RenderingContext` / GPU 设备等），类型为
 * `unknown`；上层适配器负责把它适配成 `WebGL2Context`。**不得**声称 `raw`
 * 就是 `WebGL2Context`。
 */
export interface GraphicsContextLike {
  readonly kind: GraphicsContextKind;
  readonly raw: unknown;
}

/** GPU 入口探测结果（例如 `navigator.gpu`）。`raw` 由 GPU 后端适配。 */
export interface GPUEntryLike {
  readonly raw: unknown;
}

/** 图形平台入口：Canvas / GPU 探测 / 上下文创建 / 屏幕信息。 */
export interface GraphicsPlatform {
  /** 获取上屏 Canvas。**全局唯一**，实现必须缓存。 */
  getScreenCanvas(): CanvasLike;
  /** 创建离屏 Canvas（仅用作 Canvas 2D 纹理上传源）。 */
  createCanvas(width: number, height: number): CanvasLike;
  /** 创建图片对象。 */
  createImage(): ImageLike;

  /** 探测 GPU 入口（`navigator.gpu` / `wx.getGPU()`）。不支持返回 null。 */
  probeGPU(): GPUEntryLike | null;
  /**
   * 创建图形上下文。`preferred` 为 `'webgpu' | 'webgl2'`，失败返回 null 由上层降级。
   * 后端未实现时返回 null，**不得伪造能力**。
   */
  createGraphicsContext(
    canvas: CanvasLike,
    preferred: GraphicsContextKind,
    options?: GraphicsContextOptions,
  ): GraphicsContextLike | null;

  /** 屏幕信息：尺寸、DPR、安全区、朝向。 */
  getScreenInfo(): ScreenInfo;
}

/**
 * 运行时基础设施能力。
 *
 * 规则：Capability 为 `false` 时调用对应能力必须返回 `CAPABILITY_UNAVAILABLE`，
 * **不得静默降级，也不得提供假实现**。
 */
export interface PlatformCapabilities {
  /** 能否读取代码包内文件。 */
  readonly packageFiles: boolean;
  /** 能否读写本地用户文件。 */
  readonly userFileSystem: boolean;
  /** 存储是否跨会话持久。Headless 为 false。 */
  readonly persistentStorage: boolean;
  readonly network: boolean;
  readonly subpackages: boolean;
  readonly worker: boolean;
  /** 是否能提供准确的进程内存数据（几乎所有平台都为 false）。 */
  readonly accurateProcessMemory: boolean;
  readonly accurateGpuMemory: boolean;
}

export interface FramePlatform {
  /** 请求下一帧。回调参数为平台时间戳（毫秒）。 */
  requestFrame(callback: (timeMs: number) => void): number;
  cancelFrame(id: number): void;
  /** 可选：锁帧（微信 `wx.setPreferredFramesPerSecond`）。 */
  setPreferredFPS?(fps: number): void;
}

export type MemoryWarningLevel = 'moderate' | 'critical';

export interface LifecyclePlatform {
  onShow(callback: () => void): Unsubscribe;
  onHide(callback: () => void): Unsubscribe;
  onResize(callback: (info: ScreenInfo) => void): Unsubscribe;
  onMemoryWarning?(callback: (level: MemoryWarningLevel) => void): Unsubscribe;
}

export interface StoragePlatform {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export type FileScope = 'package' | 'user';

export interface FilePlatform {
  /** 代码包内文件：只读。 */
  readPackageFile(path: string): Promise<ArrayBuffer>;
  /** 本地用户文件：可读写。 */
  readUserFile(path: string): Promise<ArrayBuffer>;
  writeUserFile(path: string, data: ArrayBuffer): Promise<void>;
  removeUserFile(path: string): Promise<void>;
  /** 判断文件是否存在。默认查用户文件空间。 */
  exists(path: string, scope?: FileScope): Promise<boolean>;
  /** 用户文件根目录。禁止硬编码平台路径协议，一律用它拼接。 */
  readonly userDataPath: string;
  /** 存储配额（字节）与已用估算。 */
  getQuota(): Promise<{ total: number; used: number }>;
}

export interface RequestOptions {
  readonly url: string;
  readonly method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: ArrayBuffer | string;
  readonly timeoutMs?: number;
}

export interface ResponseLike {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Readonly<Record<string, string>>;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export interface Progress {
  readonly loaded: number;
  readonly total: number;
}

export interface NetworkPlatform {
  request(options: RequestOptions): Promise<ResponseLike>;
  /** 分包下载（小游戏）。Web / Headless 返回 `CAPABILITY_UNAVAILABLE`。 */
  loadPackage?(name: string, onProgress?: (p: Progress) => void): Promise<void>;
  /** 分包预下载（仅下载不执行）。 */
  preDownloadPackage?(name: string, onProgress?: (p: Progress) => void): Promise<void>;
}

// ── 输入（ADR-0023） ────────────────────────────────────────────────

export type PointerPhase = 'down' | 'move' | 'up' | 'cancel';
export type PointerType = 'mouse' | 'touch' | 'pen' | 'unknown';

/** 归一化指针 / 触摸事件（DOM-free；不暴露平台原生事件对象）。 */
export interface PointerInputEvent {
  readonly kind: 'pointer';
  readonly pointerId: number;
  readonly pointerType: PointerType;
  readonly phase: PointerPhase;
  /** 相对上屏画布左上角的逻辑像素（已按 backing size / CSS 尺寸换算）；无 canvas 时为 client 坐标。 */
  readonly x: number;
  readonly y: number;
  /** 0 左键/主触点，1 中，2 右；非 down/up 为 -1。 */
  readonly button: number;
  /** 当前按下的按钮位掩码。 */
  readonly buttons: number;
  /** 0..1（平台无压力数据时归一化为 0）。 */
  readonly pressure: number;
  readonly timestampMs: number;
}

export type KeyPhase = 'down' | 'up';

/** 归一化键盘事件。 */
export interface KeyInputEvent {
  readonly kind: 'key';
  readonly phase: KeyPhase;
  /** 物理键位（键盘事件 code 等）；非空。 */
  readonly code: string;
  /** 字符值（可空）。 */
  readonly key: string;
  readonly repeat: boolean;
  readonly timestampMs: number;
}

/** 归一化滚轮事件。 */
export interface WheelInputEvent {
  readonly kind: 'wheel';
  readonly deltaX: number;
  readonly deltaY: number;
  readonly x: number;
  readonly y: number;
  readonly timestampMs: number;
}

export type InputEvent = PointerInputEvent | KeyInputEvent | WheelInputEvent;

/**
 * 输入能力：逐项反映当前 Platform 实际可用的事件源。
 * 能力缺失必须如实为 `false`，不得伪造。
 */
export interface InputCapabilities {
  readonly pointer: boolean;
  readonly touch: boolean;
  readonly keyboard: boolean;
  readonly wheel: boolean;
  readonly multiTouch: boolean;
}

/**
 * 输入平台：单通道事件流，按事件发生顺序投递规范 `InputEvent`。
 *
 * 能力为 `false` 时不伪造事件；无事件源时 `onInput` 抛 `CAPABILITY_UNAVAILABLE`。
 * 监听器异常不吞掉（与 `EventBus.emit` 一致，直接传播）。
 */
export interface InputPlatform {
  readonly capabilities: InputCapabilities;
  onInput(listener: (event: InputEvent) => void): Unsubscribe;
}

// ── 音频（02 §2.2） ────────────────────────────────────────────────

/** 音频播放器状态。 */
export type AudioPlaybackState = 'idle' | 'playing' | 'paused' | 'stopped' | 'disposed';

/**
 * 平台音频能力：逐项如实反映当前平台实例可用的能力，不伪造。
 *
 * 与 `PlatformCapabilities` 分离，避免重复字段。`capabilities.maxConcurrentVoices`
 * 是权威值，`AudioPlatform.maxConcurrentVoices` 必须与之同值；`0` 表示无音频能力。
 * 平台是否提供 WebAudio 风格能力（`webAudio`）只是事实描述，不代表全部 WebAudio
 * 功能已适配。
 */
export interface AudioCapabilities {
  /** 流式长音频（BGM）播放是否可用（如 HTMLAudioElement / 小游戏 InnerAudioContext）。 */
  readonly streamPlayback: boolean;
  /** 解码后短音效缓冲播放是否可用（如 AudioBufferSourceNode）。 */
  readonly bufferPlayback: boolean;
  /** 是否能将音频数据解码为缓冲（decodeAudioData 可用）。 */
  readonly decode: boolean;
  /** 平台是否提供 WebAudio 风格音频图 / 低延迟能力（仅事实，不等于已实现）。 */
  readonly webAudio: boolean;
  /**
   * 引擎 voice 池预算（`0` = 没有可用的缓冲 voice 预算：例如无音频能力或仅支持
   * 流式播放）。
   *
   * 小游戏等平台若有硬上限，填平台上限；无统一上限的平台（如浏览器）填引擎保守
   * 默认值或配置值，并在实现 JSDoc 标明其性质。本层不做限流，由 Runtime voice 池
   * 使用该预算。
   */
  readonly maxConcurrentVoices: number;
}

/**
 * 解码后音频缓冲的最小结构（DOM-free）。
 *
 * 字段名与 WebAudio `AudioBuffer` 一致（单位：`duration` 秒、`length` 采样帧数），
 * 因此真实浏览器 `AudioBuffer` 可直接满足本接口而无需包装；平台原生缓冲对象在
 * 真实实现中被原样透传。合成对象仅适用于测试或支持该结构的平台。
 */
export interface AudioBufferLike {
  /** 采样率（Hz）。 */
  readonly sampleRate: number;
  /** 声道数。 */
  readonly numberOfChannels: number;
  /** 时长（秒）。 */
  readonly duration: number;
  /** 采样帧数。 */
  readonly length: number;
}

/**
 * 流式播放器：适合 BGM / 长音频（性能较低但不占内存）。
 *
 * 语义：
 * - `play(src)` 的 `src` 必须是非空字符串，重复调用会重新开始播放；
 * - `pause()` / `stop()` 幂等（未在播放时调用不抛错）；
 * - `setVolume(volume)` 接受有限的 `0..1`，越界或非有限抛 `INVALID_ARGUMENT`（不 clamp）；
 * - `setVolume` / `setLoop` 在 `play` 前调用会记录并应用到后续播放；
 * - `dispose()` 幂等；dispose 后除读取 `state` / `disposed` / `lastError` 与再次
 *   `dispose()` 外，所有操作抛 `INVALID_STATE`；
 * - 某些平台 `play()` 是异步的（如浏览器 autoplay 策略拒绝）：同步 `void` 无法返回
 *   该错误，实现应捕获并记录到 `lastError`，并把未真正开始的播放状态回退；调用方
 *   可在下一次 `play()` 前检查 `lastError`。
 */
export interface AudioStreamPlayer {
  readonly state: AudioPlaybackState;
  readonly disposed: boolean;
  /** 最近一次异步播放失败（如 autoplay 被拒绝）；无错误时为 null。 */
  readonly lastError: EngineError | null;
  play(src: string): void;
  pause(): void;
  stop(): void;
  setVolume(volume: number): void;
  setLoop(loop: boolean): void;
  dispose(): void;
}

/**
 * 缓冲播放器：适合短音效（性能好但占内存）；一个实例表示一个声部 / 播放器。
 *
 * 语义：
 * - `play(buffer)` 校验缓冲元数据（`sampleRate > 0`、`numberOfChannels >= 1`、
 *   `duration >= 0`、`length >= 1` 且均为有限数），非法抛 `INVALID_ARGUMENT`；
 *   重复调用先停止当前 source 再重新开始；
 * - `stop()` 幂等；`setVolume` / `setLoop` 规则与 `AudioStreamPlayer` 相同，并在
 *   play 前记录、应用到后续播放；
 * - `dispose()` 幂等；dispose 后除读取 `state` / `disposed` 与再次 `dispose()` 外，
 *   所有操作抛 `INVALID_STATE`；
 * - `state` 反映玩家 API 调用（idle / playing / stopped / disposed），不跟踪缓冲
 *   自然播放结束（由 Runtime voice 池按 `duration` 与 `disposed` 管理等）。
 */
export interface AudioBufferPlayer {
  readonly state: AudioPlaybackState;
  readonly disposed: boolean;
  play(buffer: AudioBufferLike): void;
  stop(): void;
  setVolume(volume: number): void;
  setLoop(loop: boolean): void;
  dispose(): void;
}

/**
 * 音频平台（双轨：流式 / 缓冲 + 解码 + voice 预算）。
 *
 * - 能力缺失（`capabilities.*` 为 false / `maxConcurrentVoices === 0`）时，
 *   对应方法 / 工厂必须抛 `CAPABILITY_UNAVAILABLE`（带 hint），不得静默 no-op 或
 *   返回假播放器；
 * - `maxConcurrentVoices` 与 `capabilities.maxConcurrentVoices` 同值（后者权威）；
 *   平台层不强制限流，voice 池与优先级抢占由 Runtime 层按该预算实现；
 * - `decodeAudioData` 输入必须是非空 `ArrayBuffer`，否则 `INVALID_ARGUMENT`；平台
 *   原生解码失败映射为 `INTERNAL`（保留 `cause` 与 hint；core 暂无音频专用错误码）；
 * - 缓冲对象（`AudioBufferLike`）不强制暴露 PCM 数据，原生对象由平台透传。
 */
export interface AudioPlatform {
  readonly capabilities: AudioCapabilities;
  /** 创建流式播放器；能力缺失抛 `CAPABILITY_UNAVAILABLE`。 */
  createStreamPlayer(): AudioStreamPlayer;
  /** 创建缓冲播放器；能力缺失抛 `CAPABILITY_UNAVAILABLE`。 */
  createBufferPlayer(): AudioBufferPlayer;
  /** 解码音频数据为缓冲；输入非法 `INVALID_ARGUMENT`，能力缺失 `CAPABILITY_UNAVAILABLE`。 */
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>;
  /** 与 `capabilities.maxConcurrentVoices` 同值的 voice 预算。 */
  readonly maxConcurrentVoices: number;
}

export interface Platform {
  readonly type: PlatformType;
  readonly info: PlatformInfo;
  readonly capabilities: PlatformCapabilities;

  readonly graphics: GraphicsPlatform;
  readonly frame: FramePlatform;
  readonly clock: Clock;
  readonly lifecycle: LifecyclePlatform;
  readonly storage: StoragePlatform;
  readonly fs: FilePlatform;
  readonly net: NetworkPlatform;
  readonly audio: AudioPlatform;
  readonly input: InputPlatform;
}
