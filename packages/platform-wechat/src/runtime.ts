/**
 * 注入式微信小游戏运行时边界（DOM-free / Node-free / 无全局平台访问）。
 *
 * 所有类型只描述本适配器实际调用、且已在本地官方文档镜像
 * `docs/vendor/wechat-minigame/`（抓取时间 2026-12-15，读取 2026-12-16）核实过的
 * 微信小游戏 API 子集。适配器绝不读取任何宿主全局对象；调用方负责把真实小游戏
 * 宿主全局（如 `requestAnimationFrame`、各微信 API）适配成本接口，测试使用 fake runtime。
 *
 * 字段命名不使用 DOM 类型；事件参数均以结构类型声明（`unknown` 透传未使用字段）。
 */

/** 微信 `getWindowInfo()` / `getSystemInfoSync()` 中的安全区（屏幕坐标，逻辑像素）。 */
export interface WeChatSafeAreaLike {
  readonly left?: number;
  readonly top?: number;
  readonly right?: number;
  readonly bottom?: number;
  readonly width?: number;
  readonly height?: number;
}

/** `getWindowInfo()` 返回的窗口信息子集（基础库 ≥ 2.20.1；镜像核实）。 */
export interface WeChatWindowInfoLike {
  readonly pixelRatio?: number;
  readonly screenWidth?: number;
  readonly screenHeight?: number;
  readonly windowWidth?: number;
  readonly windowHeight?: number;
  readonly statusBarHeight?: number;
  readonly safeArea?: WeChatSafeAreaLike;
  readonly screenTop?: number;
  /** 仅 `getSystemInfoSync` 文档列出；兼容 fake 同时提供。 */
  readonly deviceOrientation?: string;
}

/** `getSystemInfoSync()` 返回信息子集（基础库 ≥ 2.20.1 起停止维护，作为回退）。 */
export interface WeChatSystemInfoLike extends WeChatWindowInfoLike {
  readonly platform?: string;
  readonly SDKVersion?: string;
  readonly system?: string;
  readonly model?: string;
  readonly brand?: string;
  readonly version?: string;
  readonly language?: string;
}

/** 微信小游戏 Canvas 的最小结构子集（`createCanvas()` / `Canvas`）。 */
export interface WeChatCanvasLike {
  width: number;
  height: number;
  getContext(contextType: string, options?: unknown): unknown | null;
  /** `Canvas.createImage()`；镜像文档列为 Canvas 实例方法。 */
  createImage?(): unknown;
  /** `Canvas.requestAnimationFrame(callback)` 实例方法。 */
  requestAnimationFrame?(callback: (timeMs?: number) => void): number;
  /** `Canvas.cancelAnimationFrame(requestID)` 实例方法。 */
  cancelAnimationFrame?(id: number): void;
}

/** 微信 `createImage()` / `Image` 对象最小结构。 */
export interface WeChatImageLike {
  src: string;
  width?: number;
  height?: number;
  onload?: ((...args: unknown[]) => void) | null;
  onerror?: ((...args: unknown[]) => void) | null;
}

/** `getStorageInfoSync()` 返回值（keys / 已用 KB / 上限 KB）。 */
export interface WeChatStorageInfoLike {
  readonly keys?: readonly string[];
  readonly currentSize?: number;
  readonly limitSize?: number;
}

/** 微信文件状态对象子集（`Stats`）。 */
export interface WeChatFileStatsLike {
  readonly size?: number;
  readonly mode?: number;
  isDirectory?(): boolean;
  isFile?(): boolean;
}

/** `getFileSystemManager().statSync(path, true)` 的数组元素（FileStats）。 */
export interface WeChatFileStatsEntryLike {
  readonly path?: string;
  readonly stats?: WeChatFileStatsLike;
}

/**
 * 微信 `FileSystemManager` 最小结构（只声明本适配器使用且镜像核实的同步方法）。
 *
 * - `readFileSync(filePath)` 不传 encoding 时返回 `ArrayBuffer`；
 * - `writeFileSync(filePath, data)` 接受 `ArrayBuffer`；
 * - `accessSync` / `unlinkSync` / `statSync` / `readdirSync`。
 */
export interface WeChatFileSystemManagerLike {
  readFileSync?(filePath: string, encoding?: string): unknown;
  writeFileSync?(filePath: string, data: string | ArrayBuffer, encoding?: string): void;
  unlinkSync?(filePath: string): void;
  accessSync?(path: string): void;
  statSync?(path: string, recursive?: boolean): unknown;
  readdirSync?(dirPath: string): readonly string[];
}

/** `env` 最小结构。 */
export interface WeChatEnvLike {
  readonly USER_DATA_PATH?: string;
}

/** `createWorker()` 用于能力探测（本切片不实现 Worker API）。 */
export type WeChatCreateWorkerLike = (scriptPath: string, options?: Record<string, unknown>) => unknown;

/** `onShow` 监听函数（res 透传但不暴露给业务）。 */
export type WeChatShowListener = (res?: unknown) => void;
/** `onHide` 监听函数。 */
export type WeChatHideListener = () => void;
/** `onWindowResize` 监听函数。 */
export type WeChatWindowResizeListener = (res?: unknown) => void;
/** `onMemoryWarning` 监听函数。 */
export type WeChatMemoryWarningListener = (res?: unknown) => void;
/** `onAudioInterruptionEnd` 监听函数。 */
export type WeChatAudioInterruptionEndListener = () => void;

/** `onTouchStart / Move / End / Cancel` 监听函数。 */
export type WeChatTouchListener = (event: WeChatTouchEventLike) => void;

/** 微信触摸点（`Touch` 对象，镜像核实字段）。 */
export interface WeChatTouchLike {
  readonly identifier?: number;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly pageX?: number;
  readonly pageY?: number;
  readonly force?: number;
}

/** 微信触摸事件对象（`touches` / `changedTouches` / `timeStamp`）。 */
export interface WeChatTouchEventLike {
  readonly touches?: readonly WeChatTouchLike[];
  readonly changedTouches?: readonly WeChatTouchLike[];
  readonly timeStamp?: number;
}

/** `request` 成功回调结果（镜像核实 `data` / `statusCode` / `header`）。 */
export interface WeChatRequestSuccessLike {
  readonly data?: unknown;
  readonly statusCode?: number;
  readonly header?: unknown;
  readonly cookies?: readonly string[];
}

/** `request` 失败回调结果（`errMsg` / `errno`）。 */
export interface WeChatRequestFailLike {
  readonly errMsg?: string;
  readonly errno?: number | string;
  readonly [key: string]: unknown;
}

/** `request` 参数（本适配器构造的最小选项集）。 */
export interface WeChatRequestOptionsLike {
  readonly url: string;
  readonly data?: string | ArrayBuffer;
  readonly header?: Readonly<Record<string, string>>;
  readonly method?: string;
  readonly timeout?: number;
  readonly responseType?: 'text' | 'arraybuffer';
  success?(res: WeChatRequestSuccessLike): void;
  fail?(err: WeChatRequestFailLike): void;
}

/** `request` 返回的 `RequestTask`（镜像：可 abort）。 */
export interface WeChatRequestTaskLike {
  abort?(): void;
}

/** `loadSubpackage` 进度回调结果。 */
export interface WeChatSubpackageProgressLike {
  readonly progress?: number;
  readonly totalBytesWritten?: number;
  readonly totalBytesExpectedToWrite?: number;
}

/** `loadSubpackage` 返回的 `LoadSubpackageTask`。 */
export interface WeChatLoadSubpackageTaskLike {
  onProgressUpdate?(listener: (res: WeChatSubpackageProgressLike) => void): void;
}

/** `loadSubpackage` 参数（本适配器构造的最小选项集）。 */
export interface WeChatLoadSubpackageOptionsLike {
  readonly name: string;
  success?(res?: unknown): void;
  fail?(err?: unknown): void;
  complete?(res?: unknown): void;
}

/** `InnerAudioContext.onError` 回调参数（`errMsg` / `errCode`）。 */
export interface WeChatInnerAudioErrorLike {
  readonly errMsg?: string;
  readonly errCode?: number;
}

/** `createInnerAudioContext()` 返回对象的最小结构（流式播放）。 */
export interface WeChatInnerAudioContextLike {
  src: string;
  volume?: number;
  loop?: boolean;
  paused?: boolean;
  play(): void;
  pause(): void;
  stop(): void;
  seek?(position: number): void;
  destroy?(): void;
  onError?(listener: (res: WeChatInnerAudioErrorLike) => void): void;
  offError?(listener: (res: WeChatInnerAudioErrorLike) => void): void;
}

/** WebAudio `BufferSourceNode` 最小结构（镜像示例：buffer / connect / start）。 */
export interface WeChatAudioBufferSourceLike {
  buffer: unknown;
  loop: boolean;
  connect(destination: unknown): unknown;
  disconnect?(): void;
  start(when?: number): void;
  stop(when?: number): void;
}

/** WebAudio `GainNode` 最小结构（镜像：gain / connect）。 */
export interface WeChatGainNodeLike {
  readonly gain: { value: number };
  connect(destination: unknown): unknown;
  disconnect?(): void;
}

/** `createWebAudioContext()` 返回对象的最小结构（缓冲播放 + 解码）。 */
export interface WeChatWebAudioContextLike {
  readonly destination?: unknown;
  readonly state?: string;
  createBufferSource?(): WeChatAudioBufferSourceLike;
  createGain?(): WeChatGainNodeLike;
  decodeAudioData?(
    data: ArrayBuffer,
    success?: (buffer: unknown) => void,
    error?: (error: unknown) => void,
  ): unknown;
  resume?(): unknown;
  suspend?(): unknown;
  close?(): unknown;
}

/**
 * 注入式微信小游戏运行时。
 *
 * - 只声明实际需要、按本地镜像核实的方法；全部可选：缺失即对应能力不可用
 *   （能力如实为 false / 调用抛 `CAPABILITY_UNAVAILABLE`），不是静默降级。
 * - 真实接入时由宿主胶水层把 `*` / 全局 `requestAnimationFrame` 映射到本对象；
 *   适配器本身不读取任何全局对象。
 */
export interface WeChatRuntime {
  // ── 图形 / Canvas / 屏幕信息 ─────────────────────────────────────
  /** `createCanvas()`：首次返回唯一上屏画布，之后返回离屏画布（镜像核实）。 */
  createCanvas?(): WeChatCanvasLike;
  /** `createImage()`（或宿主提供等价工厂）。 */
  createImage?(): WeChatImageLike;
  /** `getGPU()`：仅 Android 支持；非 Android / 不支持返回 undefined（镜像核实）。 */
  getGPU?(): unknown;
  /** `getWindowInfo()`（基础库 ≥ 2.20.1；优先使用）。 */
  getWindowInfo?(): WeChatWindowInfoLike;
  /** `getSystemInfoSync()`（基础库 ≥ 2.20.1 起停止维护；作为回退）。 */
  getSystemInfoSync?(): WeChatSystemInfoLike;

  // ── 帧调度 / 时钟 ────────────────────────────────────────────────
  /** 全局 `requestAnimationFrame(callback)`（镜像核实）。 */
  requestAnimationFrame?(callback: (timeMs?: number) => void): number;
  /** 全局 `cancelAnimationFrame(requestID)`（镜像核实）。 */
  cancelAnimationFrame?(id: number): void;
  /** `setPreferredFramesPerSecond(fps)`（有效范围 1–60）。 */
  setPreferredFramesPerSecond?(fps: number): void;
  /** 注入时钟（优先于核心 SystemClock fallback）。 */
  now?(): number;

  // ── 生命周期 ────────────────────────────────────────────────────
  onShow?(listener: WeChatShowListener): void;
  offShow?(listener: WeChatShowListener): void;
  onHide?(listener: WeChatHideListener): void;
  offHide?(listener: WeChatHideListener): void;
  onWindowResize?(listener: WeChatWindowResizeListener): void;
  offWindowResize?(listener: WeChatWindowResizeListener): void;
  onMemoryWarning?(listener: WeChatMemoryWarningListener): void;
  offMemoryWarning?(listener: WeChatMemoryWarningListener): void;
  onAudioInterruptionEnd?(listener: WeChatAudioInterruptionEndListener): void;
  offAudioInterruptionEnd?(listener: WeChatAudioInterruptionEndListener): void;

  // ── 存储 ────────────────────────────────────────────────────────
  getStorageSync?(key: string): unknown;
  setStorageSync?(key: string, data: unknown): void;
  removeStorageSync?(key: string): void;
  clearStorageSync?(): void;
  getStorageInfoSync?(): WeChatStorageInfoLike;

  // ── 文件系统 ────────────────────────────────────────────────────
  getFileSystemManager?(): WeChatFileSystemManagerLike;
  env?: WeChatEnvLike;

  // ── 网络 / 分包 ─────────────────────────────────────────────────
  request?(options: WeChatRequestOptionsLike): WeChatRequestTaskLike | PromiseLike<unknown> | void;
  /** `loadSubpackage()`：下载并执行分包（镜像核实基础库 ≥ 2.1.0）。 */
  loadSubpackage?(options: WeChatLoadSubpackageOptionsLike): WeChatLoadSubpackageTaskLike | void;

  // ── 输入（触摸） ────────────────────────────────────────────────
  onTouchStart?(listener: WeChatTouchListener): void;
  offTouchStart?(listener: WeChatTouchListener): void;
  onTouchMove?(listener: WeChatTouchListener): void;
  offTouchMove?(listener: WeChatTouchListener): void;
  onTouchEnd?(listener: WeChatTouchListener): void;
  offTouchEnd?(listener: WeChatTouchListener): void;
  onTouchCancel?(listener: WeChatTouchListener): void;
  offTouchCancel?(listener: WeChatTouchListener): void;

  // ── 音频 ────────────────────────────────────────────────────────
  /** `createInnerAudioContext()`（流式播放）。 */
  createInnerAudioContext?(): WeChatInnerAudioContextLike;
  /** `createWebAudioContext()`（缓冲播放 + 解码，基础库 ≥ 2.19.0）。 */
  createWebAudioContext?(): WeChatWebAudioContextLike;

  // ── 能力探测（不在此切片实现对应 API） ──────────────────────────
  /** `createWorker()`：仅用于 `PlatformCapabilities.worker` 如实探测。 */
  createWorker?: WeChatCreateWorkerLike;
}

/** `@ventogame/platform-wechat` 构造选项。 */
export interface WeChatPlatformOptions {
  /**
   * 显式启用 WebGPU 实验路径；默认 `false`（第一阶段默认 WebGL2）。
   *
   * 仅当为 `true` 时 `graphics.probeGPU()` 才会调用 `runtime.getGPU()` 并如实返回入口，
   * `graphics.createGraphicsContext(canvas, 'webgpu')` 才会尝试 `canvas.getContext('webgpu')`。
   */
  readonly enableExperimentalWebGPU?: boolean;
  /**
   * 缓冲播放 voice 预算（正整数）；省略且缓冲播放可用时默认 10
   * （官方文档：Android 最多同时播放 10 个音频；不是所有平台都实测过的硬上限）。
   * 缓冲播放不可用时实际值为 0。
   */
  readonly maxConcurrentVoices?: number;
  /**
   * 用户文件存储总配额（字节，正整数）；省略时使用镜像文档默认值 200MB。
   * 平台申请空间提升（1G）后由宿主显式传入实际值。
   */
  readonly userFileQuotaBytes?: number;
}
