/**
 * 注入式 Android WebView 运行时边界（DOM-free / Node-free / 无宿主全局访问）。
 *
 * 适配器只调用注入的 `AndroidWebViewRuntime`：
 * - `bridge`：Android 原生容器桥。真实容器由 Kotlin `@JavascriptInterface` 对象
 *   经 JS 胶水层包装成本接口（名称映射见包 README 与 `platforms/android-webview`）；
 * - `page`：WebView 页面运行时。真实容器在页面胶水里把 Canvas / 图像 / 页面事件源 /
 *   帧调度 / 音频工厂 / HTTP 请求映射成本接口。
 *
 * 所有字段可选：方法缺失即对应能力如实不可用（能力字段为 false，调用抛
 * `CAPABILITY_UNAVAILABLE`），不伪造、不读取任何宿主全局对象。
 */

import type { AudioBufferLike, CanvasLike, ImageLike } from '@ventogame/platform';

/** 安全区内边距（逻辑像素；top/right/bottom/left 为向内缩进量）。 */
export interface AndroidWebViewSafeAreaInsetsLike {
  readonly top?: number;
  readonly right?: number;
  readonly bottom?: number;
  readonly left?: number;
}

/**
 * 原生桥 / 页面提供的屏幕信息子集（逻辑像素）。
 *
 * - `width` / `height`：页面视口或屏幕的逻辑像素尺寸（CSS 像素语义）；
 * - `dpr`：设备像素比；
 * - `safeArea` / `insets`：安全区内边距（逻辑像素），两者语义相同，`safeArea` 优先；
 * - `orientation`：可选；缺失或非法时按 `width > height ? 'landscape' : 'portrait'` 推导。
 */
export interface AndroidWebViewScreenInfoLike {
  readonly width?: number;
  readonly height?: number;
  readonly dpr?: number;
  readonly orientation?: string;
  readonly safeArea?: AndroidWebViewSafeAreaInsetsLike;
  readonly insets?: AndroidWebViewSafeAreaInsetsLike;
}

export type AndroidWebViewFileScope = 'package' | 'user';

/**
 * 桥返回的文件内容：
 * - `string`：**base64 文本**（Android `@JavascriptInterface` 只稳定传字符串）；
 * - `ArrayBuffer` / `ArrayBufferView`：JS 原生桥或测试夹具可直接返回字节。
 */
export type AndroidWebViewFileDataLike = ArrayBuffer | ArrayBufferView | string;

/** 文件状态（可选 bridge.stat 返回值）。 */
export interface AndroidWebViewStatLike {
  readonly size?: number;
  readonly exists?: boolean;
  readonly isDirectory?: boolean;
}

/** 用户文件配额与已用估算（字节）。 */
export interface AndroidWebViewQuotaLike {
  readonly total?: number;
  readonly used?: number;
}

/** HTTP 响应头：普通对象或带 `forEach` / `entries` 的映射对象。 */
export interface AndroidWebViewHttpHeadersLike {
  forEach?(callback: (value: string, key: string) => void): void;
  entries?(): Iterable<[string, string]>;
  get?(name: string): string | null;
}

/** 类 HTTP 响应结构（DOM-free；不引用平台原生 Response 类型）。 */
export interface AndroidWebViewHttpResponseLike {
  readonly status?: number;
  readonly ok?: boolean;
  readonly headers?: AndroidWebViewHttpHeadersLike | Readonly<Record<string, string>> | null;
  arrayBuffer?(): Promise<ArrayBuffer> | ArrayBuffer;
  text?(): Promise<string> | string;
  json?(): Promise<unknown> | unknown;
}

/** 传给注入 HTTP 方法的请求参数（与平台 NetworkPlatform 约定一致）。 */
export interface AndroidWebViewHttpInitLike {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: ArrayBuffer | string;
  /** 由适配器原样透传；注入实现负责在超时后中止并拒绝（适配器不使用宿主计时器）。 */
  readonly timeoutMs?: number;
}

/**
 * 类 HTTP 请求函数。
 *
 * 真实容器中由页面胶水层包装 WebView 页面的 HTTP 能力（或原生桥异步 HTTP）；
 * 适配器不直接调用任何全局 HTTP 方法。
 */
export type AndroidWebViewHttpRequestLike = (
  url: string,
  init: AndroidWebViewHttpInitLike,
) => PromiseLike<AndroidWebViewHttpResponseLike> | AndroidWebViewHttpResponseLike;

/** 页面事件源结构（对应页面的事件订阅能力；不绑定 DOM 类型）。 */
export interface AndroidWebViewEventTargetLike {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

/** 画布逻辑矩形（对应页面布局矩形；用于指针坐标换算）。 */
export interface AndroidWebViewCanvasRectLike {
  readonly left?: number;
  readonly top?: number;
  readonly width?: number;
  readonly height?: number;
}

/** 注入页面提供的 Canvas 结构（在通用 CanvasLike 上补充可选布局/帧信息）。 */
export interface AndroidWebViewCanvasLike extends CanvasLike {
  getBoundingClientRect?(): AndroidWebViewCanvasRectLike;
  requestAnimationFrame?(callback: (timeMs?: number) => void): number;
  cancelAnimationFrame?(id: number): void;
}

/** 注入音频：流式播放器原始句柄（真实容器通常包装页面音频元素）。 */
export interface AndroidWebViewAudioStreamLike {
  play(src: string): unknown;
  pause(): void;
  stop(): void;
  setVolume?(volume: number): void;
  setLoop?(loop: boolean): void;
  dispose?(): void;
  onError?(listener: (error: unknown) => void): void;
  offError?(listener: (error: unknown) => void): void;
}

/** 注入音频：缓冲播放器原始句柄（真实容器通常包装页面的 WebAudio 节点图）。 */
export interface AndroidWebViewAudioBufferLike {
  play(buffer: AudioBufferLike): void;
  stop(): void;
  setVolume?(volume: number): void;
  setLoop?(loop: boolean): void;
  dispose?(): void;
  onEnded?(listener: () => void): void;
  offEnded?(listener: () => void): void;
}

/**
 * 注入页面音频工厂。
 *
 * 方法缺失即对应能力如实为 false；`webAudio` 由胶水层如实声明（例如页面
 * WebAudio 可用时为 true），适配器不猜测；`maxConcurrentVoices` 省略时在
 * 缓冲播放可用时使用引擎保守默认值 16（不是 WebView 硬上限）。
 */
export interface AndroidWebViewPageAudioLike {
  createStreamPlayer?(): AndroidWebViewAudioStreamLike;
  createBufferPlayer?(): AndroidWebViewAudioBufferLike;
  decodeAudioData?(data: ArrayBuffer): AudioBufferLike | PromiseLike<AudioBufferLike>;
  readonly webAudio?: boolean;
  readonly maxConcurrentVoices?: number;
  /** 平台 dispose 时释放共享音频上下文（若有）。 */
  close?(): unknown;
}

/** 返回键监听器：返回 true 表示已消费返回键，否则由容器/胶水决定是否退出。 */
export type AndroidWebViewBackListener = () => boolean | void;

/**
 * Android 原生桥（由容器 `@JavascriptInterface` 对象 + JS 胶水层实现）。
 *
 * 事件注册方法接收一个监听器；对应 `off*` 缺失时适配器保留包装监听但停止投递。
 */
export interface AndroidWebViewBridgeLike {
  // ── 屏幕信息 ────────────────────────────────────────────────────
  getScreenInfo?(): AndroidWebViewScreenInfoLike;

  // ── 生命周期 / 返回键 / 退出 ────────────────────────────────────
  onResume?(listener: () => void): void;
  offResume?(listener: () => void): void;
  onPause?(listener: () => void): void;
  offPause?(listener: () => void): void;
  onBack?(listener: AndroidWebViewBackListener): void;
  offBack?(listener: AndroidWebViewBackListener): void;
  onResize?(listener: () => void): void;
  offResize?(listener: () => void): void;
  onMemoryWarning?(listener: (level?: unknown) => void): void;
  offMemoryWarning?(listener: (level?: unknown) => void): void;
  exitApp?(): void;

  // ── 键值存储（容器可用 SharedPreferences 或等价持久化实现） ─────
  storageGet?(key: string): string | null | undefined | PromiseLike<string | null | undefined>;
  storageSet?(key: string, value: string): void | PromiseLike<void>;
  storageRemove?(key: string): void | PromiseLike<void>;
  storageKeys?(): readonly string[] | PromiseLike<readonly string[]>;

  // ── 文件系统（app 私有目录 + 只读资源包） ───────────────────────
  getUserDataPath?(): string;
  readFile?(
    path: string,
    scope: AndroidWebViewFileScope,
  ): AndroidWebViewFileDataLike | PromiseLike<AndroidWebViewFileDataLike>;
  /** 写入用户文件：`data` 为 base64 文本，`path` 为已解析的完整用户路径。 */
  writeFile?(path: string, data: string): void | PromiseLike<void>;
  deleteFile?(path: string): void | PromiseLike<void>;
  fileExists?(path: string, scope?: AndroidWebViewFileScope): boolean | PromiseLike<boolean>;
  stat?(
    path: string,
    scope?: AndroidWebViewFileScope,
  ): AndroidWebViewStatLike | null | PromiseLike<AndroidWebViewStatLike | null>;
  getQuota?(): AndroidWebViewQuotaLike | PromiseLike<AndroidWebViewQuotaLike>;

  // ── 可选原生 HTTP 桥（类 HTTP 请求；与页面 HTTP 注入二选一） ───────
  request?(url: string, init: AndroidWebViewHttpInitLike): PromiseLike<AndroidWebViewHttpResponseLike> | AndroidWebViewHttpResponseLike;
}

/**
 * WebView 页面运行时（由页面胶水层提供；DOM-free 结构类型）。
 *
 * 普通类型的页面对象不会直接传给适配器，需经胶水层收敛为本结构。
 */
export interface AndroidWebViewPageLike {
  // ── Canvas / 图像 / GPU 入口 / 屏幕信息 ─────────────────────────
  /** 返回页面中唯一的游戏上屏画布（不要在此创建新画布）。 */
  getScreenCanvas?(): AndroidWebViewCanvasLike | null;
  /** 创建离屏画布（仅作为 2D 纹理上传源）。 */
  createCanvas?(width: number, height: number): AndroidWebViewCanvasLike | null;
  createImage?(): ImageLike | null;
  /** 页面的 GPU 入口对象（例如页面的 WebGPU 入口）；不支持时返回 null/undefined。 */
  getGPU?(): unknown;
  getScreenInfo?(): AndroidWebViewScreenInfoLike;

  // ── 帧调度 / 时钟 ───────────────────────────────────────────────
  requestAnimationFrame?(callback: (timeMs?: number) => void): number;
  cancelAnimationFrame?(id: number): void;
  now?(): number;

  // ── 输入事件源（页面级事件目标或显式 inputTarget） ──────────────
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  /** 显式事件目标；`null` 表示禁用输入事件源（不再回退到 page 自身）。 */
  inputTarget?: AndroidWebViewEventTargetLike | null;
  /** 触摸点数量（> 0 时 touch / multiTouch 能力为 true）。 */
  maxTouchPoints?: number;
  /** 显式声明触摸支持（缺少 maxTouchPoints 时使用）。 */
  supportsTouch?: boolean;

  // ── 网络（类 HTTP 请求；由页面胶水层包装页面 HTTP 能力） ──────────
  httpRequest?: AndroidWebViewHttpRequestLike;

  // ── 音频工厂 ────────────────────────────────────────────────────
  audio?: AndroidWebViewPageAudioLike | null;

  // ── Worker 能力探测（不实现 Worker API） ────────────────────────
  createWorker?(scriptUrl: string): unknown;
}

/**
 * 注入式 Android WebView 运行时。
 *
 * - `bridge`：原生容器桥（Activity / JS Bridge / SharedPreferences / 私有目录文件）；
 * - `page`：WebView 页面运行时（Canvas / 帧 / 事件 / 网络 / 音频）。
 *
 * 两者均可省略；省略即对应能力如实不可用。
 */
export interface AndroidWebViewRuntime {
  readonly bridge?: AndroidWebViewBridgeLike;
  readonly page?: AndroidWebViewPageLike;
}

/** `@ventogame/platform-android-webview` 构造选项。 */
export interface AndroidWebViewPlatformOptions {
  /**
   * 缓冲播放 voice 预算（正整数）；省略时若缓冲播放可用，取页面音频的
   * `maxConcurrentVoices`，否则取引擎保守默认值 16（不是平台硬上限）。
   * 缓冲播放不可用时实际值恒为 0。
   */
  readonly maxConcurrentVoices?: number;
}
