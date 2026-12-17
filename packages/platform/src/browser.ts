/**
 * Browser 平台适配器（最小实现，G3）。
 *
 * 原则（`docs/architecture/02-platform-adapter.md`）：
 * - 本模块 **不直接引用** `document` / `window` 等 DOM 标识符：所有浏览器对象经
 *   注入的 `BrowserPlatformOptions` 或 `globalThis` 结构读取，保证无 DOM 的
 *   Bun / 小游戏运行时下可编译、可导入，且缺失能力时抛 `CAPABILITY_UNAVAILABLE`
 *   而不是 `ReferenceError`。
 * - 不把 DOM 当作通用能力：浏览器没有的能力（packageFiles / userFileSystem /
 *   subpackages）如实为 false，对应方法返回 `CAPABILITY_UNAVAILABLE`。
 * - 不伪造能力：`probeGPU()` 如实报告 `navigator.gpu` 是否存在；
 *   `createGraphicsContext(canvas, 'webgpu')` 在 GPU 入口存在时创建真实
 *   `GPUCanvasContext`（`canvas.getContext('webgpu')`），否则返回 null（ADR-0038）。
 *   本模块只提供 raw 上下文，不创建/configure 设备——由上层 `WebGPUDevice` 按
 *   WebGPU NDC / 设备语义处理，平台不反向依赖 graphics。
 * - 模块不依赖 `@ventogame/graphics`：`createGraphicsContext` 返回 `{ kind, raw }`，
 *   `raw` 为平台原生对象（`unknown`），由上层适配。
 */

import { EngineError, SystemClock, type Clock, type Unsubscribe } from '@ventogame/core';

import type {
  AudioBufferLike,
  AudioBufferPlayer,
  AudioCapabilities,
  AudioPlatform,
  AudioPlaybackState,
  AudioStreamPlayer,
  CanvasLike,
  FilePlatform,
  FileScope,
  FramePlatform,
  GraphicsContextKind,
  GraphicsContextLike,
  GraphicsContextOptions,
  GraphicsPlatform,
  GPUEntryLike,
  ImageLike,
  InputCapabilities,
  InputEvent,
  InputPlatform,
  KeyInputEvent,
  KeyPhase,
  LifecyclePlatform,
  NetworkPlatform,
  Platform,
  PlatformCapabilities,
  PlatformInfo,
  PointerInputEvent,
  PointerPhase,
  PointerType,
  RequestOptions,
  ResponseLike,
  ScreenInfo,
  StoragePlatform,
  WheelInputEvent,
} from './types';

// ── 可注入的浏览器环境结构类型（不依赖 DOM lib） ────────────────────

export type BrowserEventListener = (event: unknown) => void;

export interface BrowserWindowLike {
  readonly innerWidth?: number;
  readonly innerHeight?: number;
  readonly devicePixelRatio?: number;
  requestAnimationFrame?(callback: (timeMs: number) => void): number;
  cancelAnimationFrame?(id: number): void;
  addEventListener?(type: string, listener: BrowserEventListener): void;
  removeEventListener?(type: string, listener: BrowserEventListener): void;
  /** 浏览器音频构造器（仅结构读取，不依赖 DOM lib）；也可通过 `audio` 选项注入。 */
  readonly AudioContext?: unknown;
  readonly webkitAudioContext?: unknown;
  readonly Audio?: unknown;
}

export interface BrowserBodyLike {
  appendChild?(node: unknown): unknown;
}

export interface BrowserDocumentLike {
  readonly visibilityState?: string;
  getElementById?(id: string): unknown;
  createElement?(tagName: string): unknown;
  readonly body?: BrowserBodyLike | null;
  addEventListener?(type: string, listener: BrowserEventListener): void;
  removeEventListener?(type: string, listener: BrowserEventListener): void;
}

export interface BrowserNavigatorLike {
  /** 浏览器 WebGPU 入口（`navigator.gpu`）；用于探测与创建 webgpu 上下文。 */
  readonly gpu?: unknown;
  readonly userAgent?: string;
  /** 触摸点数量；> 0 时作为 touch / multiTouch 能力依据之一。 */
  readonly maxTouchPoints?: number;
}

export interface BrowserLocationLike {
  readonly href?: string;
  readonly origin?: string;
  readonly protocol?: string;
  readonly host?: string;
  readonly hostname?: string;
  readonly pathname?: string;
  readonly search?: string;
  readonly hash?: string;
}

/** 同步 Web Storage 的最小结构（`localStorage` / fake）。 */
export interface BrowserStorageLike {
  readonly length: number;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
}

export interface BrowserFetchHeadersLike {
  forEach?(callback: (value: string, key: string) => void): void;
  get?(name: string): string | null;
  entries?(): Iterable<[string, string]>;
}

export interface BrowserFetchResponseLike {
  readonly status: number;
  readonly ok?: boolean;
  readonly headers?: BrowserFetchHeadersLike | Readonly<Record<string, string>> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export interface BrowserFetchInitLike {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: ArrayBuffer | string;
  readonly signal?: unknown;
}

export type BrowserFetchLike = (url: string, init: BrowserFetchInitLike) => Promise<BrowserFetchResponseLike>;

// ── 可注入的浏览器音频环境结构类型（不依赖 DOM lib） ────────────────

/** 音频缓冲源节点最小结构（`AudioBufferSourceNode` 子集）。 */
export interface BrowserAudioBufferSourceLike {
  buffer: unknown;
  loop: boolean;
  connect(destination: unknown): unknown;
  disconnect?(): void;
  start(when?: number): void;
  stop(when?: number): void;
}

/** 增益节点最小结构（`GainNode` 子集）。 */
export interface BrowserGainNodeLike {
  readonly gain: { value: number };
  connect(destination: unknown): unknown;
  disconnect?(): void;
}

/** 音频上下文最小结构（`AudioContext` / `webkitAudioContext` 子集）。 */
export interface BrowserAudioContextLike {
  readonly destination: unknown;
  readonly state?: string;
  createBufferSource?(): BrowserAudioBufferSourceLike;
  createGain?(): BrowserGainNodeLike;
  /** 现代浏览器返回 Promise；旧式回调实现通过 `success` / `error` 回调返回。 */
  decodeAudioData?(
    data: ArrayBuffer,
    success?: (buffer: unknown) => void,
    error?: (error: unknown) => void,
  ): unknown;
  resume?(): unknown;
  close?(): unknown;
}

/** HTML 音频元素最小结构（`HTMLAudioElement` 子集）。 */
export interface BrowserAudioElementLike {
  src: string;
  currentTime?: number;
  volume?: number;
  loop?: boolean;
  play(): unknown;
  pause(): void;
  removeAttribute?(name: string): void;
}

/**
 * 浏览器音频注入项。
 *
 * 字段为 `undefined` 时回退到注入的 window（不再读 globalThis，保证 Bun 测试隔离）
 * 或（未提供 window 时）globalThis；显式 `null` 表示禁用对应能力。
 * 整个 `BrowserPlatformOptions.audio` 为 `null` 时禁用全部音频能力。
 */
export interface BrowserAudioOptions {
  /** `AudioContext` 构造器（或等价类）。 */
  readonly audioContextCtor?: unknown | null;
  /** 旧 Safari 的 `webkitAudioContext` 构造器。 */
  readonly webkitAudioContextCtor?: unknown | null;
  /** HTML 音频元素构造器（`Audio`）。 */
  readonly audioElementCtor?: unknown | null;
  /** 音频元素工厂（优先于构造器）。 */
  readonly createAudioElement?: (() => BrowserAudioElementLike) | null;
  /**
   * 引擎 voice 池预算（正整数）；省略时在缓冲播放可用时取保守默认值 16
   * （**不是**浏览器平台硬上限）。`bufferPlayback` 不可用时实际值恒为 0。
   */
  readonly maxConcurrentVoices?: number;
}

/**
 * BrowserPlatform 构造选项 / 可注入环境。
 *
 * 字段为 `undefined` 时尝试从 `globalThis` 安全读取；显式传 `null` 表示禁用该能力
 * （便于在 Bun 无 DOM 测试中隔离宿主全局，例如 Bun 自带 `fetch` / `Worker`）。
 */
export interface BrowserPlatformOptions {
  readonly window?: BrowserWindowLike | null;
  readonly document?: BrowserDocumentLike | null;
  readonly navigator?: BrowserNavigatorLike | null;
  readonly location?: BrowserLocationLike | null;
  readonly localStorage?: BrowserStorageLike | null;
  readonly fetch?: BrowserFetchLike | null;
  /** 是否存在可用的 `Worker` 构造器（默认从 globalThis 探测）。 */
  readonly Worker?: unknown | null;
  /** 覆盖 `window.devicePixelRatio`。 */
  readonly devicePixelRatio?: number;
  /** 安全区内边距（逻辑像素）；缺省各边为 0。 */
  readonly safeArea?: ScreenInfo['safeArea'];
  /** 注入上屏 Canvas（优先于 document 查找 / 创建）。 */
  readonly screenCanvas?: CanvasLike | null;
  /** 注入图片工厂（优先于 `document.createElement('img')`）。 */
  readonly createImage?: (() => ImageLike) | null;
  /** 音频构造器 / 工厂 / voice 预算注入；`null` 表示禁用全部音频能力。 */
  readonly audio?: BrowserAudioOptions | null;
}

// ── 环境解析辅助 ──────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readGlobal(name: string): unknown {
  if (typeof globalThis !== 'object' || globalThis === null) return undefined;
  try {
    return (globalThis as unknown as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}

function isStorageLike(value: unknown): value is BrowserStorageLike {
  if (!isRecord(value)) return false;
  return (
    typeof value.getItem === 'function' &&
    typeof value.setItem === 'function' &&
    typeof value.removeItem === 'function' &&
    typeof value.key === 'function' &&
    typeof value.length === 'number'
  );
}

function isCanvasLike(value: unknown): value is CanvasLike {
  return (
    isRecord(value) &&
    typeof value.width === 'number' &&
    typeof value.height === 'number' &&
    typeof value.getContext === 'function'
  );
}

function isImageLike(value: unknown): value is ImageLike {
  return isRecord(value) && typeof value.src === 'string';
}

function capabilityUnavailable(
  capability: string,
  message: string,
  hint: string,
  details?: Readonly<Record<string, unknown>>,
): EngineError {
  return new EngineError('CAPABILITY_UNAVAILABLE', message, {
    details: { capability, ...(details ?? {}) },
    hint,
  });
}

function resolveWindowOption(options: BrowserPlatformOptions): BrowserWindowLike | null {
  if (options.window === null) return null;
  if (options.window !== undefined) return isRecord(options.window) ? options.window : null;
  const value = readGlobal('window');
  return isRecord(value) ? (value as BrowserWindowLike) : null;
}

function resolveDocumentOption(options: BrowserPlatformOptions): BrowserDocumentLike | null {
  if (options.document === null) return null;
  if (options.document !== undefined) return isRecord(options.document) ? options.document : null;
  const value = readGlobal('document');
  return isRecord(value) ? (value as BrowserDocumentLike) : null;
}

function resolveNavigatorOption(options: BrowserPlatformOptions): BrowserNavigatorLike | null {
  if (options.navigator === null) return null;
  if (options.navigator !== undefined) {
    return isRecord(options.navigator) ? options.navigator : null;
  }
  const value = readGlobal('navigator');
  return isRecord(value) ? (value as BrowserNavigatorLike) : null;
}

function resolveLocationOption(options: BrowserPlatformOptions): BrowserLocationLike | null {
  if (options.location === null) return null;
  if (options.location !== undefined) return isRecord(options.location) ? options.location : null;
  const value = readGlobal('location');
  return isRecord(value) ? (value as BrowserLocationLike) : null;
}

function resolveStorageOption(options: BrowserPlatformOptions): BrowserStorageLike | null {
  if (options.localStorage === null) return null;
  if (options.localStorage !== undefined) {
    return isStorageLike(options.localStorage) ? options.localStorage : null;
  }
  const value = readGlobal('localStorage');
  return isStorageLike(value) ? value : null;
}

function resolveFetchOption(options: BrowserPlatformOptions): BrowserFetchLike | null {
  if (options.fetch === null) return null;
  if (options.fetch !== undefined) {
    return typeof options.fetch === 'function' ? options.fetch : null;
  }
  const value = readGlobal('fetch');
  if (typeof value !== 'function') return null;
  return (url, init) => (value as BrowserFetchLike)(url, init);
}

function resolveWorkerCapability(options: BrowserPlatformOptions): boolean {
  if (options.Worker === null) return false;
  if (options.Worker !== undefined) return typeof options.Worker === 'function';
  return typeof readGlobal('Worker') === 'function';
}

function readDimension(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function readPositive(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeSafeArea(input: ScreenInfo['safeArea'] | undefined): ScreenInfo['safeArea'] {
  const side = (value: number | undefined): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  return {
    top: side(input?.top),
    right: side(input?.right),
    bottom: side(input?.bottom),
    left: side(input?.left),
  };
}

// ── FramePlatform ─────────────────────────────────────────────────

class BrowserFramePlatform implements FramePlatform {
  constructor(
    private readonly requestFrameFn: ((callback: (timeMs: number) => void) => number) | null,
    private readonly cancelFrameFn: ((id: number) => void) | null,
  ) {}

  requestFrame(callback: (timeMs: number) => void): number {
    if (this.requestFrameFn === null) {
      throw capabilityUnavailable(
        'frame',
        'browser environment does not provide requestAnimationFrame',
        '在真实浏览器中运行，或注入带 requestAnimationFrame 的 fake window',
      );
    }
    return this.requestFrameFn(callback);
  }

  cancelFrame(id: number): void {
    if (this.cancelFrameFn === null) {
      throw capabilityUnavailable(
        'frame',
        'browser environment does not provide cancelAnimationFrame',
        '在真实浏览器中运行，或注入带 cancelAnimationFrame 的 fake window',
      );
    }
    this.cancelFrameFn(id);
  }
}

// ── LifecyclePlatform ─────────────────────────────────────────────

class BrowserLifecyclePlatform implements LifecyclePlatform {
  private readonly showHandlers = new Set<() => void>();
  private readonly hideHandlers = new Set<() => void>();
  private readonly resizeHandlers = new Set<(info: ScreenInfo) => void>();

  private visibilityAttached = false;
  private resizeAttached = false;

  private readonly onVisibilityChange: BrowserEventListener = () => {
    const state = this.doc?.visibilityState;
    if (state === 'hidden') this.emitVisibility(this.hideHandlers);
    else if (state === 'visible') this.emitVisibility(this.showHandlers);
  };

  private readonly onPageHide: BrowserEventListener = () => {
    this.emitVisibility(this.hideHandlers);
  };

  private readonly onPageShow: BrowserEventListener = () => {
    this.emitVisibility(this.showHandlers);
  };

  private readonly onWindowResize: BrowserEventListener = () => {
    const info = this.getScreenInfo();
    for (const handler of [...this.resizeHandlers]) handler(info);
  };

  constructor(
    private readonly getScreenInfo: () => ScreenInfo,
    private readonly doc: BrowserDocumentLike | null,
    private readonly win: BrowserWindowLike | null,
  ) {}

  onShow(callback: () => void): Unsubscribe {
    this.requireVisibilitySource();
    this.showHandlers.add(callback);
    this.attachVisibilityListeners();
    return () => {
      this.showHandlers.delete(callback);
      this.detachVisibilityListenersIfUnused();
    };
  }

  onHide(callback: () => void): Unsubscribe {
    this.requireVisibilitySource();
    this.hideHandlers.add(callback);
    this.attachVisibilityListeners();
    return () => {
      this.hideHandlers.delete(callback);
      this.detachVisibilityListenersIfUnused();
    };
  }

  onResize(callback: (info: ScreenInfo) => void): Unsubscribe {
    if (this.win === null || typeof this.win.addEventListener !== 'function') {
      throw capabilityUnavailable(
        'lifecycle',
        'browser window does not provide resize events',
        '在真实浏览器中运行，或注入带 addEventListener 的 fake window',
      );
    }
    this.resizeHandlers.add(callback);
    if (!this.resizeAttached) {
      this.win.addEventListener('resize', this.onWindowResize);
      this.resizeAttached = true;
    }
    return () => {
      this.resizeHandlers.delete(callback);
      if (this.resizeAttached && this.resizeHandlers.size === 0) {
        this.win?.removeEventListener?.('resize', this.onWindowResize);
        this.resizeAttached = false;
      }
    };
  }

  private emitVisibility(handlers: ReadonlySet<() => void>): void {
    for (const handler of [...handlers]) handler();
  }

  private requireVisibilitySource(): void {
    if (!this.hasVisibilitySource()) {
      throw capabilityUnavailable(
        'lifecycle',
        'browser environment does not provide visibility lifecycle events',
        '在真实浏览器中运行，或注入带 addEventListener 的 fake document / window',
      );
    }
  }

  private hasVisibilitySource(): boolean {
    return (
      typeof this.doc?.addEventListener === 'function' ||
      typeof this.win?.addEventListener === 'function'
    );
  }

  private attachVisibilityListeners(): void {
    if (this.visibilityAttached) return;
    this.visibilityAttached = true;
    this.doc?.addEventListener?.('visibilitychange', this.onVisibilityChange);
    this.win?.addEventListener?.('pagehide', this.onPageHide);
    this.win?.addEventListener?.('pageshow', this.onPageShow);
  }

  private detachVisibilityListenersIfUnused(): void {
    if (!this.visibilityAttached) return;
    if (this.showHandlers.size > 0 || this.hideHandlers.size > 0) return;
    this.doc?.removeEventListener?.('visibilitychange', this.onVisibilityChange);
    this.win?.removeEventListener?.('pagehide', this.onPageHide);
    this.win?.removeEventListener?.('pageshow', this.onPageShow);
    this.visibilityAttached = false;
  }
}

// ── InputPlatform（ADR-0023） ─────────────────────────────────────

interface BrowserEventTargetLike {
  addEventListener(type: string, listener: BrowserEventListener): void;
  removeEventListener(type: string, listener: BrowserEventListener): void;
}

interface BrowserInputEnvironment {
  readonly win: BrowserWindowLike | null;
  readonly doc: BrowserDocumentLike | null;
  readonly nav: BrowserNavigatorLike | null;
  readonly getCanvas: () => CanvasLike | null;
}

interface ResolvedInputTargets {
  readonly pointer: BrowserEventTargetLike | null;
  readonly wheel: BrowserEventTargetLike | null;
  readonly keyboard: BrowserEventTargetLike | null;
}

interface CanvasRectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

function isEventTargetLike(value: unknown): value is BrowserEventTargetLike {
  return (
    isRecord(value) &&
    typeof value.addEventListener === 'function' &&
    typeof value.removeEventListener === 'function'
  );
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readCanvasRect(canvas: unknown): CanvasRectLike | null {
  if (!isRecord(canvas)) return null;
  const getRect = canvas.getBoundingClientRect;
  if (typeof getRect !== 'function') return null;
  let rect: unknown;
  try {
    rect = (getRect as () => unknown).call(canvas);
  } catch {
    return null;
  }
  if (!isRecord(rect)) return null;
  const left = readFiniteNumber(rect.left);
  const top = readFiniteNumber(rect.top);
  const width = readFiniteNumber(rect.width);
  const height = readFiniteNumber(rect.height);
  if (left === null || top === null || width === null || height === null) return null;
  if (width <= 0 || height <= 0) return null;
  return { left, top, width, height };
}

/**
 * 将 client 坐标换算为逻辑像素：有 canvas 且 `getBoundingClientRect()` 返回正宽高时
 * 使用 `(client - rect.origin) * backing / rect.size`，否则使用 client 坐标；非有限值归一化为 0。
 */
function toCanvasPoint(record: Record<string, unknown>, canvas: unknown): { x: number; y: number } {
  const rawX = readFiniteNumber(record.clientX);
  const rawY = readFiniteNumber(record.clientY);
  let x = rawX ?? 0;
  let y = rawY ?? 0;

  if (rawX !== null && rawY !== null && isRecord(canvas)) {
    const rect = readCanvasRect(canvas);
    const backingWidth = readFiniteNumber(canvas.width);
    const backingHeight = readFiniteNumber(canvas.height);
    if (
      rect !== null &&
      backingWidth !== null &&
      backingHeight !== null &&
      backingWidth > 0 &&
      backingHeight > 0
    ) {
      const tx = ((rawX - rect.left) * backingWidth) / rect.width;
      const ty = ((rawY - rect.top) * backingHeight) / rect.height;
      if (Number.isFinite(tx)) x = tx;
      if (Number.isFinite(ty)) y = ty;
    }
  }

  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
  };
}

function normalizePointerType(value: unknown): PointerType {
  return value === 'mouse' || value === 'touch' || value === 'pen' ? value : 'unknown';
}

/** 事件时间戳：优先 `timeStamp`，其次 `timeStampMs`，均非有限时归一化为 0。 */
function readEventTimestamp(record: Record<string, unknown>): number {
  const primary = readFiniteNumber(record.timeStamp);
  if (primary !== null) return primary;
  const secondary = readFiniteNumber(record.timeStampMs);
  if (secondary !== null) return secondary;
  return 0;
}

function normalizePointerInput(
  phase: PointerPhase,
  rawEvent: unknown,
  canvas: unknown,
): PointerInputEvent {
  const record = isRecord(rawEvent) ? rawEvent : {};
  const rawPointerId = readFiniteNumber(record.pointerId);
  const pointerId =
    rawPointerId !== null && Number.isSafeInteger(rawPointerId) && rawPointerId >= 0 ? rawPointerId : 0;
  const pointerType = normalizePointerType(record.pointerType);
  const { x, y } = toCanvasPoint(record, canvas);

  let button = -1;
  if (phase === 'down' || phase === 'up') {
    const rawButton = readFiniteNumber(record.button);
    button =
      rawButton !== null && Number.isSafeInteger(rawButton) && rawButton >= 0 && rawButton <= 30
        ? rawButton
        : 0;
  }

  let buttons = 0;
  const rawButtons = readFiniteNumber(record.buttons);
  if (
    rawButtons !== null &&
    Number.isSafeInteger(rawButtons) &&
    rawButtons >= 0 &&
    rawButtons <= 0x7fffffff
  ) {
    buttons = rawButtons;
  }
  // 触摸 down 的 button 为 0：保证 buttons 至少含主触点位，避免上层看不到按下状态。
  if (phase === 'down' && pointerType === 'touch' && (buttons & 1) === 0) {
    buttons |= 1;
  }

  let pressure = 0;
  const rawPressure = readFiniteNumber(record.pressure);
  if (rawPressure !== null) pressure = Math.min(1, Math.max(0, rawPressure));

  return {
    kind: 'pointer',
    pointerId,
    pointerType,
    phase,
    x,
    y,
    button,
    buttons,
    pressure,
    timestampMs: readEventTimestamp(record),
  };
}

function normalizeKeyInput(phase: KeyPhase, rawEvent: unknown): KeyInputEvent | null {
  const record = isRecord(rawEvent) ? rawEvent : {};
  const code = nonEmptyString(record.code) ?? nonEmptyString(record.key);
  if (code === null) return null;
  return {
    kind: 'key',
    phase,
    code,
    key: typeof record.key === 'string' ? record.key : '',
    repeat: typeof record.repeat === 'boolean' ? record.repeat : false,
    timestampMs: readEventTimestamp(record),
  };
}

function normalizeWheelInput(rawEvent: unknown, canvas: unknown): WheelInputEvent {
  const record = isRecord(rawEvent) ? rawEvent : {};
  const { x, y } = toCanvasPoint(record, canvas);
  return {
    kind: 'wheel',
    deltaX: readFiniteNumber(record.deltaX) ?? 0,
    deltaY: readFiniteNumber(record.deltaY) ?? 0,
    x,
    y,
    timestampMs: readEventTimestamp(record),
  };
}

/**
 * Browser 输入归一化（ADR-0023）。
 *
 * 事件源优先 canvas（若可 addEventListener），否则 window，再退 document；
 * 键盘优先 window，其次 document，再退 canvas。无任何事件源时 capabilities 全 false，
 * `onInput` 抛 `CAPABILITY_UNAVAILABLE`。
 *
 * - 惰性 attach：首个 `onInput` 订阅时注册事件监听；最后一个取消时全部移除。
 * - `wheel` 不调用 `preventDefault()`（策略留给游戏 / UI 层）。
 * - 监听器异常直接传播（与 `EventBus.emit` 一致，不吞错）。
 * - capabilities 动态反映当前事件源；不强制创建 canvas（只读已注入 / 已存在的 canvas）。
 */
class BrowserInputPlatform implements InputPlatform {
  private readonly subscriptions = new Set<{ readonly listener: (event: InputEvent) => void }>();
  private attached: Array<{
    readonly target: BrowserEventTargetLike;
    readonly type: string;
    readonly listener: BrowserEventListener;
  }> = [];

  constructor(private readonly env: BrowserInputEnvironment) {}

  get capabilities(): InputCapabilities {
    const targets = this.resolveTargets();
    const hasAny = targets.pointer !== null || targets.keyboard !== null || targets.wheel !== null;
    if (!hasAny) {
      return { pointer: false, touch: false, keyboard: false, wheel: false, multiTouch: false };
    }
    const touch = targets.pointer !== null && this.hasTouchSupport();
    return {
      pointer: targets.pointer !== null,
      touch,
      keyboard: targets.keyboard !== null,
      wheel: targets.wheel !== null,
      // 多点触控由 pointer 事件流承载；没有触摸硬件或没有 pointer 事件源时如实为 false。
      multiTouch: touch,
    };
  }

  onInput(listener: (event: InputEvent) => void): Unsubscribe {
    const targets = this.resolveTargets();
    if (targets.pointer === null && targets.keyboard === null && targets.wheel === null) {
      throw capabilityUnavailable(
        'input',
        'browser environment does not provide an input event source',
        '在真实浏览器中运行，或注入带 addEventListener 的 fake window / document / canvas；确定性测试可使用 HeadlessInputPlatform',
      );
    }
    const entry = { listener };
    this.subscriptions.add(entry);
    if (this.subscriptions.size === 1) this.attach(targets);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.subscriptions.delete(entry);
      if (this.subscriptions.size === 0) this.detach();
    };
  }

  private resolveTargets(): ResolvedInputTargets {
    const canvas = this.env.getCanvas();
    const canvasTarget = isEventTargetLike(canvas) ? canvas : null;
    const winTarget = isEventTargetLike(this.env.win) ? this.env.win : null;
    const docTarget = isEventTargetLike(this.env.doc) ? this.env.doc : null;
    const pointer = canvasTarget ?? winTarget ?? docTarget;
    return {
      pointer,
      wheel: pointer,
      keyboard: winTarget ?? docTarget ?? canvasTarget,
    };
  }

  private hasTouchSupport(): boolean {
    const candidates: unknown[] = [this.env.win, this.env.doc, this.env.getCanvas()];
    for (const candidate of candidates) {
      if (isRecord(candidate) && 'ontouchstart' in candidate) return true;
    }
    const maxTouchPoints = this.env.nav?.maxTouchPoints;
    return typeof maxTouchPoints === 'number' && Number.isFinite(maxTouchPoints) && maxTouchPoints > 0;
  }

  private attach(targets: ResolvedInputTargets): void {
    const listen = (
      target: BrowserEventTargetLike | null,
      type: string,
      listener: BrowserEventListener,
    ): void => {
      if (target === null) return;
      target.addEventListener(type, listener);
      this.attached.push({ target, type, listener });
    };

    if (targets.pointer !== null) {
      listen(targets.pointer, 'pointerdown', (event) => this.dispatchPointer('down', event));
      listen(targets.pointer, 'pointermove', (event) => this.dispatchPointer('move', event));
      listen(targets.pointer, 'pointerup', (event) => this.dispatchPointer('up', event));
      listen(targets.pointer, 'pointercancel', (event) => this.dispatchPointer('cancel', event));
    }
    if (targets.wheel !== null) {
      listen(targets.wheel, 'wheel', (event) => this.dispatchWheel(event));
    }
    if (targets.keyboard !== null) {
      listen(targets.keyboard, 'keydown', (event) => this.dispatchKey('down', event));
      listen(targets.keyboard, 'keyup', (event) => this.dispatchKey('up', event));
    }
  }

  private detach(): void {
    for (const entry of this.attached) {
      entry.target.removeEventListener(entry.type, entry.listener);
    }
    this.attached = [];
  }

  private dispatch(event: InputEvent): void {
    for (const entry of [...this.subscriptions]) entry.listener(event);
  }

  private dispatchPointer(phase: PointerPhase, rawEvent: unknown): void {
    this.dispatch(normalizePointerInput(phase, rawEvent, this.env.getCanvas()));
  }

  private dispatchKey(phase: KeyPhase, rawEvent: unknown): void {
    const event = normalizeKeyInput(phase, rawEvent);
    if (event !== null) this.dispatch(event);
  }

  private dispatchWheel(rawEvent: unknown): void {
    this.dispatch(normalizeWheelInput(rawEvent, this.env.getCanvas()));
  }
}

// ── StoragePlatform ───────────────────────────────────────────────

/** localStorage 异步包装；JSON 语义与 Headless `MemoryStorage` 一致。 */
class BrowserStoragePlatform implements StoragePlatform {
  constructor(private readonly storage: BrowserStorageLike | null) {}

  async get(key: string): Promise<unknown> {
    const storage = this.requireStorage();
    const raw = storage.getItem(key);
    return raw === null ? undefined : (JSON.parse(raw) as unknown);
  }

  async set(key: string, value: unknown): Promise<void> {
    const storage = this.requireStorage();
    const raw = JSON.stringify(value);
    if (raw === undefined) {
      storage.removeItem(key);
      return;
    }
    storage.setItem(key, raw);
  }

  async remove(key: string): Promise<void> {
    this.requireStorage().removeItem(key);
  }

  async keys(): Promise<string[]> {
    const storage = this.requireStorage();
    const result: string[] = [];
    const length = Math.max(0, Math.floor(storage.length));
    for (let i = 0; i < length; i += 1) {
      const key = storage.key(i);
      if (key !== null) result.push(key);
    }
    return result;
  }

  private requireStorage(): BrowserStorageLike {
    if (this.storage === null) {
      throw capabilityUnavailable(
        'storage',
        'browser environment does not provide localStorage',
        '浏览器未提供 localStorage 或被渠道接管存储时，使用内存存储或渠道提供的存储适配',
      );
    }
    return this.storage;
  }
}

// ── FilePlatform ──────────────────────────────────────────────────

/**
 * 浏览器文件平台：如实声明无本地文件系统能力。
 *
 * 浏览器没有代码包只读文件系统 / 本地用户文件系统通用能力（资源走 HTTP，
 * 持久数据走 Storage）；IndexedDB 等不在本切片范围，不提供假文件系统。
 */
class BrowserFilePlatform implements FilePlatform {
  readonly userDataPath = '';

  async readPackageFile(path: string): Promise<ArrayBuffer> {
    throw this.unavailable('readPackageFile', { path, scope: 'package' });
  }

  async readUserFile(path: string): Promise<ArrayBuffer> {
    throw this.unavailable('readUserFile', { path, scope: 'user' });
  }

  async writeUserFile(path: string, data: ArrayBuffer): Promise<void> {
    throw this.unavailable('writeUserFile', { path, scope: 'user', bytes: data.byteLength });
  }

  async removeUserFile(path: string): Promise<void> {
    throw this.unavailable('removeUserFile', { path, scope: 'user' });
  }

  async exists(path: string, scope: FileScope = 'user'): Promise<boolean> {
    throw this.unavailable('exists', { path, scope });
  }

  async getQuota(): Promise<{ total: number; used: number }> {
    throw this.unavailable('getQuota');
  }

  private unavailable(operation: string, details?: Readonly<Record<string, unknown>>): EngineError {
    return capabilityUnavailable(
      'filesystem',
      `browser platform has no ${operation} capability`,
      '浏览器资源通过 network 获取；持久数据请使用 storage（localStorage / IndexedDB 适配由后续切片提供）',
      details,
    );
  }
}

// ── NetworkPlatform ───────────────────────────────────────────────

interface AbortControllerLike {
  readonly signal: unknown;
  abort(): void;
}

type TimeoutHandle = unknown;

function createAbortController(): AbortControllerLike | null {
  const ctor = readGlobal('AbortController');
  if (typeof ctor !== 'function') return null;
  try {
    return new (ctor as new () => AbortControllerLike)();
  } catch {
    return null;
  }
}

function setTimer(callback: () => void, timeoutMs: number): TimeoutHandle | null {
  const fn = readGlobal('setTimeout');
  if (typeof fn !== 'function') return null;
  return (fn as (this: unknown, cb: () => void, ms: number) => unknown).call(globalThis, callback, timeoutMs);
}

function clearTimer(handle: TimeoutHandle): void {
  const fn = readGlobal('clearTimeout');
  if (typeof fn !== 'function') return;
  (fn as (this: unknown, id: unknown) => void).call(globalThis, handle);
}

function normalizeResponseHeaders(
  headers: BrowserFetchResponseLike['headers'],
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  if (headers === undefined || headers === null) return out;

  if (typeof headers === 'object') {
    const candidate = headers as BrowserFetchHeadersLike & Record<string, unknown>;
    if (typeof candidate.forEach === 'function') {
      candidate.forEach((value, key) => {
        out[String(key).toLowerCase()] = String(value);
      });
      return out;
    }
    if (typeof candidate.entries === 'function') {
      for (const [key, value] of candidate.entries()) {
        out[String(key).toLowerCase()] = String(value);
      }
      return out;
    }
    for (const [key, value] of Object.entries(candidate)) {
      if (typeof value === 'string') out[key.toLowerCase()] = value;
    }
  }
  return out;
}

function toResponseLike(response: BrowserFetchResponseLike): ResponseLike {
  const status = typeof response.status === 'number' ? response.status : 0;
  const ok = typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
  return {
    status,
    ok,
    headers: normalizeResponseHeaders(response.headers),
    arrayBuffer: () => response.arrayBuffer(),
    text: () => response.text(),
    json: () => response.json(),
  };
}

/**
 * 浏览器 NetworkPlatform：基于注入 / 全局 `fetch`。
 *
 * 只实现 `request`；`loadPackage` / `preDownloadPackage` 是可选方法，浏览器不提供
 * （调用方通过 optional 检查，而不是得到假实现）。
 *
 * 传输失败 / 超时目前用 `EngineError('INTERNAL', ...)` 包装并保留 `cause` 与
 * `details.reason`——core 的 `EngineErrorCode` 尚无网络/超时专用错误码（见遗留问题）。
 */
class BrowserNetworkPlatform implements NetworkPlatform {
  constructor(private readonly fetchImpl: BrowserFetchLike | null) {}

  async request(options: RequestOptions): Promise<ResponseLike> {
    const fetchImpl = this.fetchImpl;
    if (fetchImpl === null) {
      throw capabilityUnavailable(
        'network',
        'browser environment does not provide fetch',
        '在支持 fetch 的浏览器中运行，或注入 fake fetch',
        { url: options.url },
      );
    }
    if (options.url.length === 0) {
      throw new EngineError('INVALID_ARGUMENT', 'request url must not be empty', {
        hint: '传入绝对或相对 URL',
      });
    }
    const timeoutMs = options.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
    ) {
      throw new EngineError('INVALID_ARGUMENT', 'timeoutMs must be a positive finite number', {
        details: { timeoutMs },
      });
    }

    const controller = createAbortController();
    const headers: Record<string, string> = {};
    if (options.headers !== undefined) {
      for (const [key, value] of Object.entries(options.headers)) headers[key] = value;
    }
    const init: BrowserFetchInitLike = {
      method: options.method ?? 'GET',
      headers,
      ...(options.body === undefined ? {} : { body: options.body }),
      ...(controller === null ? {} : { signal: controller.signal }),
    };

    let timeoutHandle: TimeoutHandle | null = null;
    try {
      const fetchPromise = Promise.resolve().then(() => fetchImpl(options.url, init));
      if (timeoutMs === undefined) {
        return toResponseLike(await fetchPromise);
      }

      const timeoutPromise = new Promise<never>((_, reject) => {
        const handle = setTimer(() => {
          controller?.abort();
          reject(
            new EngineError('INTERNAL', `network request timed out after ${timeoutMs}ms`, {
              details: { url: options.url, timeoutMs, reason: 'timeout' },
              hint: '检查网络连接或增大 timeoutMs；超时请求已尝试中止',
            }),
          );
        }, timeoutMs);
        if (handle === null) {
          reject(
            capabilityUnavailable(
              'network',
              'browser environment does not provide setTimeout for request timeouts',
              '不传 timeoutMs，或在提供 setTimeout 的运行时中运行',
              { url: options.url, timeoutMs },
            ),
          );
          return;
        }
        timeoutHandle = handle;
      });

      return toResponseLike(await Promise.race([fetchPromise, timeoutPromise]));
    } catch (err) {
      if (err instanceof EngineError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new EngineError('INTERNAL', `network request failed: ${message}`, {
        cause: err,
        details: { url: options.url },
        hint: '检查网络连接、URL 与 CORS 配置',
      });
    } finally {
      if (timeoutHandle !== null) clearTimer(timeoutHandle);
    }
  }
}

// ── GraphicsPlatform ──────────────────────────────────────────────

interface BrowserGraphicsPlatformDeps {
  readonly doc: BrowserDocumentLike | null;
  readonly nav: BrowserNavigatorLike | null;
  readonly screenCanvas: CanvasLike | undefined;
  readonly createImage: (() => ImageLike) | undefined;
  readonly getScreenInfo: () => ScreenInfo;
}

class BrowserGraphicsPlatform implements GraphicsPlatform {
  private cachedScreenCanvas: CanvasLike | null = null;

  constructor(private readonly deps: BrowserGraphicsPlatformDeps) {}

  /**
   * 只读查看已缓存 / 已存在的上屏 canvas，不创建新 canvas。
   * 供输入平台做坐标换算与事件目标探测（避免输入初始化强制创建 canvas）。
   */
  peekScreenCanvas(): CanvasLike | null {
    if (this.cachedScreenCanvas !== null) return this.cachedScreenCanvas;
    if (this.deps.screenCanvas !== undefined) return this.deps.screenCanvas;
    const existing = this.deps.doc?.getElementById?.('game-canvas');
    return isCanvasLike(existing) ? existing : null;
  }

  getScreenCanvas(): CanvasLike {
    if (this.cachedScreenCanvas !== null) return this.cachedScreenCanvas;

    if (this.deps.screenCanvas !== undefined) {
      this.cachedScreenCanvas = this.deps.screenCanvas;
      return this.cachedScreenCanvas;
    }

    const doc = this.deps.doc;
    if (doc === null) {
      throw capabilityUnavailable(
        'graphics',
        'browser environment does not provide document to obtain a screen canvas',
        '注入 screenCanvas，或在提供 document 的浏览器中运行',
      );
    }

    const existing = doc.getElementById?.('game-canvas');
    if (isCanvasLike(existing)) {
      this.cachedScreenCanvas = existing;
      return existing;
    }

    if (typeof doc.createElement !== 'function') {
      throw capabilityUnavailable(
        'graphics',
        'browser document cannot create a canvas element',
        '注入 screenCanvas，或提供 document.createElement',
      );
    }

    const created = doc.createElement('canvas');
    if (!isCanvasLike(created)) {
      throw new EngineError('INTERNAL', 'document.createElement("canvas") did not return a canvas-like object');
    }
    const body = doc.body;
    if (body !== null && body !== undefined && typeof body.appendChild === 'function') {
      body.appendChild(created);
    }
    this.cachedScreenCanvas = created;
    return created;
  }

  createCanvas(width: number, height: number): CanvasLike {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      throw new EngineError('INVALID_ARGUMENT', 'canvas width and height must be positive finite numbers', {
        details: { width, height },
      });
    }
    const doc = this.deps.doc;
    if (doc === null || typeof doc.createElement !== 'function') {
      throw capabilityUnavailable(
        'graphics',
        'browser environment does not provide document to create a canvas',
        '注入 document 或 screenCanvas，或在真实浏览器中运行',
        { width, height },
      );
    }
    const element = doc.createElement('canvas');
    if (!isCanvasLike(element)) {
      throw new EngineError('INTERNAL', 'document.createElement("canvas") did not return a canvas-like object');
    }
    element.width = width;
    element.height = height;
    return element;
  }

  createImage(): ImageLike {
    if (this.deps.createImage !== undefined) {
      const image = this.deps.createImage();
      if (!isImageLike(image)) {
        throw new EngineError('INTERNAL', 'injected createImage did not return an image-like object');
      }
      return image;
    }
    const doc = this.deps.doc;
    if (doc === null || typeof doc.createElement !== 'function') {
      throw capabilityUnavailable(
        'graphics',
        'browser environment does not provide document to create an image',
        '注入 createImage，或在提供 document 的浏览器中运行',
      );
    }
    const image = doc.createElement('img');
    if (!isImageLike(image)) {
      throw new EngineError('INTERNAL', 'document.createElement("img") did not return an image-like object');
    }
    return image;
  }

  probeGPU(): GPUEntryLike | null {
    const gpu = this.deps.nav?.gpu;
    if (gpu === undefined || gpu === null) return null;
    return { raw: gpu };
  }

  createGraphicsContext(
    canvas: CanvasLike,
    preferred: GraphicsContextKind,
    options?: GraphicsContextOptions,
  ): GraphicsContextLike | null {
    if (preferred === 'webgpu') {
      // ADR-0038：接通 WebGPU raw 入口（与 WebGL2 对称）。先确认 navigator.gpu 存在，
      // 避免在不支持的平台触碰 Canvas；返回原生 GPUCanvasContext，由上层适配 / configure。
      if (this.probeGPU() === null) return null;
      const raw = canvas.getContext('webgpu');
      if (raw === null || raw === undefined) return null;
      return { kind: 'webgpu', raw };
    }
    if (preferred === 'webgl2') {
      const raw = canvas.getContext('webgl2', options);
      if (raw === null || raw === undefined) return null;
      return { kind: 'webgl2', raw };
    }
    return null;
  }

  getScreenInfo(): ScreenInfo {
    return this.deps.getScreenInfo();
  }
}

// ── AudioPlatform（02 §2.2 最小如实实现） ─────────────────────────

/**
 * 浏览器引擎保守 voice 预算：浏览器没有统一的并发播放上限，因此默认值由引擎
 * 保守给出（不是平台硬上限），可通过 `audio.maxConcurrentVoices` 覆盖。
 */
const DEFAULT_BROWSER_MAX_CONCURRENT_VOICES = 16;

type AudioConstructor = new () => unknown;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeAudioValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function asConstructor(value: unknown): AudioConstructor | null {
  return typeof value === 'function' ? (value as AudioConstructor) : null;
}

function hasPrototypeMethod(ctor: AudioConstructor, name: string): boolean {
  const proto: unknown = (ctor as { prototype?: unknown }).prototype;
  return isRecord(proto) && typeof proto[name] === 'function';
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  if (!isRecord(value) && typeof value !== 'function') return false;
  return typeof (value as { then?: unknown }).then === 'function';
}

function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return true;
  return Object.prototype.toString.call(value) === '[object ArrayBuffer]';
}

function isAudioBufferLike(value: unknown): value is AudioBufferLike {
  if (!isRecord(value)) return false;
  const { sampleRate, numberOfChannels, duration, length } = value;
  return (
    typeof sampleRate === 'number' &&
    Number.isFinite(sampleRate) &&
    sampleRate > 0 &&
    typeof numberOfChannels === 'number' &&
    Number.isSafeInteger(numberOfChannels) &&
    numberOfChannels >= 1 &&
    typeof duration === 'number' &&
    Number.isFinite(duration) &&
    duration >= 0 &&
    typeof length === 'number' &&
    Number.isSafeInteger(length) &&
    length >= 1
  );
}

function isAudioBufferSourceLike(value: unknown): value is BrowserAudioBufferSourceLike {
  return (
    isRecord(value) &&
    typeof value.connect === 'function' &&
    typeof value.start === 'function' &&
    typeof value.stop === 'function'
  );
}

function isGainNodeLike(value: unknown): value is BrowserGainNodeLike {
  return (
    isRecord(value) &&
    isRecord(value.gain) &&
    typeof value.gain.value === 'number' &&
    typeof value.connect === 'function'
  );
}

function isAudioElementLike(value: unknown): value is BrowserAudioElementLike {
  return (
    isRecord(value) &&
    'src' in value &&
    typeof value.play === 'function' &&
    typeof value.pause === 'function'
  );
}

function validateVolume(volume: number): void {
  if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 1) {
    throw new EngineError('INVALID_ARGUMENT', 'audio volume must be a finite number in 0..1', {
      details: { volume },
      hint: '传入 0..1 的有限数（不自动 clamp）；静音用 0，最大音量用 1',
    });
  }
}

function validateLoop(loop: boolean): void {
  if (typeof loop !== 'boolean') {
    throw new EngineError('INVALID_ARGUMENT', 'audio loop must be a boolean', {
      details: { loop: describeAudioValue(loop) },
    });
  }
}

function validateSource(src: string): void {
  if (typeof src !== 'string' || src.trim().length === 0) {
    throw new EngineError('INVALID_ARGUMENT', 'audio source must be a non-empty string', {
      details: { src: describeAudioValue(src) },
      hint: '传入资源 URL 或平台路径；空字符串无法播放',
    });
  }
}

function assertAudioBufferLike(value: unknown): asserts value is AudioBufferLike {
  if (isAudioBufferLike(value)) return;
  const record = isRecord(value) ? value : null;
  throw new EngineError(
    'INVALID_ARGUMENT',
    'audio buffer must provide valid sampleRate, numberOfChannels, duration and length',
    {
      details: {
        received: describeAudioValue(value),
        ...(record === null
          ? {}
          : {
              sampleRate: record.sampleRate,
              numberOfChannels: record.numberOfChannels,
              duration: record.duration,
              length: record.length,
            }),
      },
      hint: '使用 platform.audio.decodeAudioData() 返回的缓冲，或提供字段齐全且为有限数的 AudioBufferLike（length 为采样帧数 >= 1、duration 为秒）',
    },
  );
}

function wrapAudioError(operation: string, err: unknown): EngineError {
  if (err instanceof EngineError) return err;
  return new EngineError('INTERNAL', `audio ${operation} failed: ${errorMessage(err)}`, {
    cause: err,
    hint: '平台原生音频调用失败；检查音频设备状态、AudioContext 状态与输入数据',
  });
}

function readWindowAudioField(win: BrowserWindowLike | null, name: string): unknown {
  if (win === null) return undefined;
  return (win as unknown as Record<string, unknown>)[name];
}

interface ResolvedAudioEnvironment {
  readonly audioContextCtor: AudioConstructor | null;
  readonly createAudioElement: (() => BrowserAudioElementLike) | null;
  readonly maxConcurrentVoicesOption: number | undefined;
}

function resolveAudioEnvironment(
  options: BrowserPlatformOptions,
  win: BrowserWindowLike | null,
): ResolvedAudioEnvironment {
  if (options.audio === null) {
    return { audioContextCtor: null, createAudioElement: null, maxConcurrentVoicesOption: undefined };
  }
  const audio = options.audio;
  const allowGlobal = options.window === undefined;

  let rawContext: unknown;
  if (audio?.audioContextCtor !== undefined) {
    rawContext = audio.audioContextCtor;
  } else if (audio?.webkitAudioContextCtor !== undefined) {
    rawContext = audio.webkitAudioContextCtor;
  } else if (win !== null) {
    rawContext = readWindowAudioField(win, 'AudioContext') ?? readWindowAudioField(win, 'webkitAudioContext');
  } else if (allowGlobal) {
    rawContext = readGlobal('AudioContext') ?? readGlobal('webkitAudioContext');
  }
  const audioContextCtor = asConstructor(rawContext);

  let createAudioElement: (() => BrowserAudioElementLike) | null = null;
  if (audio?.createAudioElement !== undefined) {
    const factory = audio.createAudioElement;
    createAudioElement = typeof factory === 'function' ? () => factory() : null;
  } else if (audio?.audioElementCtor !== undefined) {
    const ctor = asConstructor(audio.audioElementCtor);
    createAudioElement = ctor === null ? null : () => new ctor() as unknown as BrowserAudioElementLike;
  } else {
    let rawElement: unknown;
    if (win !== null) rawElement = readWindowAudioField(win, 'Audio');
    else if (allowGlobal) rawElement = readGlobal('Audio');
    if (typeof rawElement === 'function') {
      const ctor = rawElement as AudioConstructor;
      createAudioElement = () => new ctor() as unknown as BrowserAudioElementLike;
    }
  }

  return {
    audioContextCtor,
    createAudioElement,
    maxConcurrentVoicesOption: audio?.maxConcurrentVoices,
  };
}

function normalizeMaxConcurrentVoices(value: number | undefined, bufferPlayback: boolean): number {
  if (value !== undefined) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
      throw new EngineError('INVALID_ARGUMENT', 'audio.maxConcurrentVoices must be a positive integer', {
        details: { maxConcurrentVoices: value },
        hint: '省略以在缓冲播放可用时使用保守默认值 16；传入 >= 1 的安全整数',
      });
    }
  }
  if (!bufferPlayback) return 0;
  return value ?? DEFAULT_BROWSER_MAX_CONCURRENT_VOICES;
}

interface ComputedAudioCapabilities {
  readonly capabilities: AudioCapabilities;
  readonly contextCtor: AudioConstructor | null;
}

/**
 * 能力探测不构造 `AudioContext`（避免构造时的副作用 / autoplay 状态），
 * 只检查构造器及其 prototype 上是否存在对应方法；无音频构造器的 Bun 环境
 * 全部为 false。
 */
function computeAudioCapabilities(
  env: ResolvedAudioEnvironment,
): ComputedAudioCapabilities {
  const ctor = env.audioContextCtor;
  const webAudio = ctor !== null;
  const decode = ctor !== null && hasPrototypeMethod(ctor, 'decodeAudioData');
  const bufferPlayback =
    ctor !== null &&
    hasPrototypeMethod(ctor, 'createBufferSource') &&
    hasPrototypeMethod(ctor, 'createGain');
  const streamPlayback = env.createAudioElement !== null;
  const maxConcurrentVoices = normalizeMaxConcurrentVoices(env.maxConcurrentVoicesOption, bufferPlayback);
  return {
    contextCtor: ctor,
    capabilities: Object.freeze({
      streamPlayback,
      bufferPlayback,
      decode,
      webAudio,
      maxConcurrentVoices,
    }),
  };
}

class BrowserAudioBufferPlayer implements AudioBufferPlayer {
  private playbackState: AudioPlaybackState = 'idle';
  private disposedFlag = false;
  private volume = 1;
  private loop = false;
  private source: BrowserAudioBufferSourceLike | null = null;
  private gain: BrowserGainNodeLike | null = null;

  constructor(private readonly getContext: () => BrowserAudioContextLike) {}

  get state(): AudioPlaybackState {
    return this.playbackState;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  play(buffer: AudioBufferLike): void {
    this.assertNotDisposed();
    assertAudioBufferLike(buffer);
    const ctx = this.getContext();
    const createBufferSource = ctx.createBufferSource;
    const createGain = ctx.createGain;
    if (typeof createBufferSource !== 'function' || typeof createGain !== 'function') {
      throw capabilityUnavailable(
        'audio.bufferPlayback',
        'AudioContext does not provide createBufferSource / createGain',
        '在提供完整 WebAudio 的浏览器环境运行，或注入同时提供 createBufferSource 与 createGain 的 fake AudioContext',
      );
    }
    try {
      const gain = this.ensureGain(ctx, createGain);
      this.releaseSource();
      const source = createBufferSource.call(ctx);
      if (!isAudioBufferSourceLike(source)) {
        throw capabilityUnavailable(
          'audio.bufferPlayback',
          'AudioContext.createBufferSource() did not return a usable buffer source',
          '检查宿主 AudioContext 实现，或注入符合结构接口的 fake AudioContext',
        );
      }
      source.buffer = buffer;
      source.loop = this.loop;
      source.connect(gain);
      source.start();
      this.source = source;
      this.playbackState = 'playing';
    } catch (err) {
      throw wrapAudioError('buffer playback', err);
    }
  }

  stop(): void {
    this.assertNotDisposed();
    try {
      this.releaseSource();
    } catch (err) {
      throw wrapAudioError('buffer stop', err);
    }
    this.playbackState = 'stopped';
  }

  setVolume(volume: number): void {
    this.assertNotDisposed();
    validateVolume(volume);
    this.volume = volume;
    if (this.gain !== null) this.gain.gain.value = volume;
  }

  setLoop(loop: boolean): void {
    this.assertNotDisposed();
    validateLoop(loop);
    this.loop = loop;
    if (this.source !== null) this.source.loop = loop;
  }

  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    this.playbackState = 'disposed';
    const source = this.source;
    this.source = null;
    const gain = this.gain;
    this.gain = null;
    try {
      source?.stop();
    } finally {
      source?.disconnect?.();
      gain?.disconnect?.();
    }
  }

  private ensureGain(
    ctx: BrowserAudioContextLike,
    createGain: () => BrowserGainNodeLike,
  ): BrowserGainNodeLike {
    if (this.gain !== null) return this.gain;
    if (ctx.destination === undefined || ctx.destination === null) {
      throw capabilityUnavailable(
        'audio.bufferPlayback',
        'AudioContext has no destination node',
        '在提供完整 WebAudio 的浏览器环境运行，或注入带 destination 的 fake AudioContext',
      );
    }
    const gain = createGain.call(ctx);
    if (!isGainNodeLike(gain)) {
      throw capabilityUnavailable(
        'audio.bufferPlayback',
        'AudioContext.createGain() did not return a usable gain node',
        '检查宿主 AudioContext 实现，或注入符合结构接口的 fake AudioContext',
      );
    }
    gain.connect(ctx.destination);
    gain.gain.value = this.volume;
    this.gain = gain;
    return gain;
  }

  private releaseSource(): void {
    const source = this.source;
    if (source === null) return;
    this.source = null;
    try {
      source.stop();
    } finally {
      source.disconnect?.();
    }
  }

  private assertNotDisposed(): void {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', 'audio buffer player is disposed', {
        hint: 'dispose 后播放器不可复用；需要播放新声音时调用 platform.audio.createBufferPlayer()',
      });
    }
  }
}

class BrowserAudioStreamPlayer implements AudioStreamPlayer {
  private playbackState: AudioPlaybackState = 'idle';
  private disposedFlag = false;
  private volume = 1;
  private loop = false;
  private lastErrorValue: EngineError | null = null;
  private playToken = 0;

  constructor(private readonly element: BrowserAudioElementLike) {}

  get state(): AudioPlaybackState {
    return this.playbackState;
  }

  get disposed(): boolean {
    return this.disposedFlag;
  }

  get lastError(): EngineError | null {
    return this.lastErrorValue;
  }

  play(src: string): void {
    this.assertNotDisposed();
    validateSource(src);
    const token = this.playToken + 1;
    this.playToken = token;
    this.lastErrorValue = null;
    try {
      const element = this.element;
      element.src = src;
      if (typeof element.currentTime === 'number') element.currentTime = 0;
      element.volume = this.volume;
      element.loop = this.loop;
      const result = element.play();
      this.playbackState = 'playing';
      if (isPromiseLike(result)) {
        // `play()` 的异步拒绝（如 autoplay 策略）无法同步返回：记录到 lastError，
        // 并把未真正开始的播放状态回退；避免未处理的 Promise rejection。
        void Promise.resolve(result).catch((err: unknown) => {
          if (this.disposedFlag || this.playToken !== token) return;
          this.lastErrorValue = new EngineError('INTERNAL', `audio stream playback failed: ${errorMessage(err)}`, {
            cause: err,
            details: { src },
            hint: '浏览器自动播放策略可能要求用户手势；在用户交互后重试 play(src)',
          });
          if (this.playbackState === 'playing') this.playbackState = 'idle';
        });
      }
    } catch (err) {
      throw wrapAudioError('stream playback', err);
    }
  }

  pause(): void {
    this.assertNotDisposed();
    try {
      this.element.pause();
    } catch (err) {
      throw wrapAudioError('pause', err);
    }
    if (this.playbackState === 'playing') this.playbackState = 'paused';
  }

  stop(): void {
    this.assertNotDisposed();
    try {
      this.element.pause();
      if (typeof this.element.currentTime === 'number') this.element.currentTime = 0;
    } catch (err) {
      throw wrapAudioError('stop', err);
    }
    this.playbackState = 'stopped';
  }

  setVolume(volume: number): void {
    this.assertNotDisposed();
    validateVolume(volume);
    this.volume = volume;
    try {
      this.element.volume = volume;
    } catch (err) {
      throw wrapAudioError('setVolume', err);
    }
  }

  setLoop(loop: boolean): void {
    this.assertNotDisposed();
    validateLoop(loop);
    this.loop = loop;
    try {
      this.element.loop = loop;
    } catch (err) {
      throw wrapAudioError('setLoop', err);
    }
  }

  dispose(): void {
    if (this.disposedFlag) return;
    this.disposedFlag = true;
    this.playbackState = 'disposed';
    this.playToken += 1;
    try {
      this.element.pause();
    } finally {
      this.element.src = '';
      this.element.removeAttribute?.('src');
    }
  }

  private assertNotDisposed(): void {
    if (this.disposedFlag) {
      throw new EngineError('INVALID_STATE', 'audio stream player is disposed', {
        hint: 'dispose 后播放器不可复用；需要播放新音频时调用 platform.audio.createStreamPlayer()',
      });
    }
  }
}

/**
 * 浏览器音频平台最小实现（WebAudio 缓冲 + HTMLAudioElement 流式）。
 *
 * - 能力在构造时确定性探测（不实例化 `AudioContext`，无副作用）；无音频构造器
 *   的环境（Bun / 无 DOM 测试）全部为 false、`maxConcurrentVoices: 0`。
 * - 共享 `AudioContext` 在首次 decode / 首次缓冲播放时懒创建并复用；本切片不
 *   提供 `AudioContext.close()` 生命周期（由后续 Runtime / 平台生命周期切片管理），
 *   播放器 `dispose()` 只释放各自的 source / gain。
 * - 浏览器 autoplay 策略：`resume()` 与用户手势后的恢复由上层 / 后续切片处理；
 *   流式播放器的异步 `play()` 拒绝通过 `lastError` 暴露。
 */
class BrowserAudioPlatform implements AudioPlatform {
  readonly capabilities: AudioCapabilities;
  readonly maxConcurrentVoices: number;
  private readonly audioContextCtor: AudioConstructor | null;
  private readonly createAudioElement: (() => BrowserAudioElementLike) | null;
  private readonly state: { context: BrowserAudioContextLike | null } = { context: null };

  constructor(options: BrowserPlatformOptions, win: BrowserWindowLike | null) {
    const env = resolveAudioEnvironment(options, win);
    const computed = computeAudioCapabilities(env);
    this.capabilities = computed.capabilities;
    this.maxConcurrentVoices = computed.capabilities.maxConcurrentVoices;
    this.audioContextCtor = computed.contextCtor;
    this.createAudioElement = env.createAudioElement;
    Object.freeze(this);
  }

  createStreamPlayer(): AudioStreamPlayer {
    const factory = this.createAudioElement;
    if (!this.capabilities.streamPlayback || factory === null) {
      throw capabilityUnavailable(
        'audio.streamPlayback',
        'browser environment does not provide HTML audio element playback',
        '在提供 Audio 构造器 / createAudioElement 的浏览器环境运行，或注入 fake Audio 构造器 / createAudioElement',
      );
    }
    let raw: unknown;
    try {
      raw = factory();
    } catch (err) {
      throw new EngineError('INTERNAL', `failed to create audio element: ${errorMessage(err)}`, {
        cause: err,
        hint: 'Audio 构造器在当前环境抛错；检查宿主音频实现，或注入 createAudioElement',
      });
    }
    if (!isAudioElementLike(raw)) {
      throw capabilityUnavailable(
        'audio.streamPlayback',
        'audio element does not provide play / pause / src',
        '注入返回可播放元素的 createAudioElement，或使用真实浏览器 Audio',
      );
    }
    return new BrowserAudioStreamPlayer(raw);
  }

  createBufferPlayer(): AudioBufferPlayer {
    if (!this.capabilities.bufferPlayback) {
      throw capabilityUnavailable(
        'audio.bufferPlayback',
        'browser environment does not provide WebAudio buffer playback',
        '在提供 AudioContext.createBufferSource / createGain 的浏览器运行，或注入 fake AudioContext',
      );
    }
    return new BrowserAudioBufferPlayer(() => this.requireAudioContext());
  }

  async decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike> {
    if (!this.capabilities.decode) {
      throw capabilityUnavailable(
        'audio.decode',
        'browser environment does not provide AudioContext.decodeAudioData',
        '在提供 AudioContext.decodeAudioData 的浏览器运行，或注入 fake AudioContext',
      );
    }
    if (!isArrayBufferLike(data)) {
      throw new EngineError('INVALID_ARGUMENT', 'audio data must be an ArrayBuffer', {
        details: { received: describeAudioValue(data) },
        hint: '传入通过 fetch / fs 读取的完整 ArrayBuffer',
      });
    }
    if (data.byteLength === 0) {
      throw new EngineError('INVALID_ARGUMENT', 'audio data must not be an empty ArrayBuffer', {
        details: { byteLength: 0 },
        hint: '读取音频文件完整内容后再解码',
      });
    }
    const ctx = this.requireAudioContext();
    const decoder = ctx.decodeAudioData;
    if (typeof decoder !== 'function') {
      throw capabilityUnavailable(
        'audio.decode',
        'AudioContext does not provide decodeAudioData',
        '在提供完整 WebAudio 的浏览器环境运行，或注入带 decodeAudioData 的 fake AudioContext',
      );
    }
    let buffer: unknown;
    try {
      buffer = await new Promise<unknown>((resolve, reject) => {
        let settled = false;
        const onSuccess = (value: unknown): void => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        const onError = (error: unknown): void => {
          if (settled) return;
          settled = true;
          reject(error);
        };
        let returned: unknown;
        try {
          returned = decoder.call(ctx, data, onSuccess, onError);
        } catch (err) {
          onError(err);
          return;
        }
        if (isPromiseLike(returned)) {
          Promise.resolve(returned).then(onSuccess, onError);
        } else if (returned !== undefined && returned !== null) {
          onSuccess(returned);
        }
      });
    } catch (err) {
      if (err instanceof EngineError) throw err;
      throw new EngineError('INTERNAL', `audio decode failed: ${errorMessage(err)}`, {
        cause: err,
        details: { byteLength: data.byteLength },
        hint: '检查音频格式是否受当前平台支持，或数据是否完整；core 暂无音频解码专用错误码，映射为 INTERNAL',
      });
    }
    if (!isAudioBufferLike(buffer)) {
      throw new EngineError('INTERNAL', 'decodeAudioData returned an invalid audio buffer', {
        details: { result: describeAudioValue(buffer) },
        hint: 'decodeAudioData 必须返回带 sampleRate / numberOfChannels / duration / length 的 AudioBuffer',
      });
    }
    return buffer;
  }

  private requireAudioContext(): BrowserAudioContextLike {
    const existing = this.state.context;
    if (existing !== null) return existing;
    const ctor = this.audioContextCtor;
    if (ctor === null) {
      throw capabilityUnavailable(
        'audio.webAudio',
        'browser environment does not provide AudioContext',
        '在支持 WebAudio 的浏览器环境运行，或注入 fake AudioContext 构造器',
      );
    }
    let raw: unknown;
    try {
      raw = new ctor();
    } catch (err) {
      throw new EngineError('INTERNAL', `failed to create AudioContext: ${errorMessage(err)}`, {
        cause: err,
        hint: '浏览器可能限制了 AudioContext 数量或当前环境不支持音频输出；在用户手势后初始化或复用平台实例',
      });
    }
    if (!isRecord(raw)) {
      throw new EngineError('INTERNAL', 'AudioContext constructor did not return an object');
    }
    const ctx = raw as unknown as BrowserAudioContextLike;
    this.state.context = ctx;
    return ctx;
  }
}

// ── BrowserPlatform ───────────────────────────────────────────────

export class BrowserPlatform implements Platform {
  readonly type = 'browser' as const;
  readonly info: PlatformInfo = { name: 'browser', headless: false };
  readonly capabilities: PlatformCapabilities;
  readonly location: BrowserLocationLike | null;

  readonly graphics: GraphicsPlatform;
  readonly frame: FramePlatform;
  readonly clock: Clock;
  readonly lifecycle: LifecyclePlatform;
  readonly storage: StoragePlatform;
  readonly fs: FilePlatform;
  readonly net: NetworkPlatform;
  readonly audio: AudioPlatform;
  readonly input: InputPlatform;

  private readonly win: BrowserWindowLike | null;
  private readonly devicePixelRatioOption: number | undefined;
  private readonly safeArea: ScreenInfo['safeArea'];

  constructor(options: BrowserPlatformOptions = {}) {
    const win = resolveWindowOption(options);
    const doc = resolveDocumentOption(options);
    const nav = resolveNavigatorOption(options);
    const storage = resolveStorageOption(options);
    const fetchImpl = resolveFetchOption(options);

    this.win = win;
    this.location = resolveLocationOption(options);
    this.devicePixelRatioOption = options.devicePixelRatio;
    this.safeArea = normalizeSafeArea(options.safeArea);

    this.capabilities = {
      packageFiles: false,
      userFileSystem: false,
      persistentStorage: storage !== null,
      network: fetchImpl !== null,
      subpackages: false,
      worker: resolveWorkerCapability(options),
      accurateProcessMemory: false,
      accurateGpuMemory: false,
    };

    this.clock = new SystemClock();

    let requestFrameFn: ((callback: (timeMs: number) => void) => number) | null = null;
    let cancelFrameFn: ((id: number) => void) | null = null;
    if (win !== null && typeof win.requestAnimationFrame === 'function') {
      const method = win.requestAnimationFrame;
      requestFrameFn = (callback) => method.call(win, callback);
      if (typeof win.cancelAnimationFrame === 'function') {
        const cancel = win.cancelAnimationFrame;
        cancelFrameFn = (id) => cancel.call(win, id);
      }
    } else if (options.window === undefined) {
      const globalRequest = readGlobal('requestAnimationFrame');
      if (typeof globalRequest === 'function') {
        requestFrameFn = (callback) =>
          (globalRequest as (cb: (timeMs: number) => void) => number).call(globalThis, callback);
        const globalCancel = readGlobal('cancelAnimationFrame');
        if (typeof globalCancel === 'function') {
          cancelFrameFn = (id) => (globalCancel as (handle: number) => void).call(globalThis, id);
        }
      }
    }
    this.frame = new BrowserFramePlatform(requestFrameFn, cancelFrameFn);
    this.storage = new BrowserStoragePlatform(storage);
    this.fs = new BrowserFilePlatform();
    this.net = new BrowserNetworkPlatform(fetchImpl);
    this.audio = new BrowserAudioPlatform(options, win);

    const getScreenInfo = (): ScreenInfo => this.readScreenInfo();
    const graphics = new BrowserGraphicsPlatform({
      doc,
      nav,
      screenCanvas: options.screenCanvas ?? undefined,
      createImage: options.createImage ?? undefined,
      getScreenInfo,
    });
    this.graphics = graphics;
    this.lifecycle = new BrowserLifecyclePlatform(getScreenInfo, doc, win);

    const resolveInputCanvas = (): CanvasLike | null => {
      if (options.screenCanvas === null) return null;
      if (options.screenCanvas !== undefined) {
        return isRecord(options.screenCanvas) ? options.screenCanvas : null;
      }
      return graphics.peekScreenCanvas();
    };
    this.input = new BrowserInputPlatform({
      win,
      doc,
      nav,
      getCanvas: resolveInputCanvas,
    });
  }

  private readScreenInfo(): ScreenInfo {
    if (this.win === null) {
      throw capabilityUnavailable(
        'graphics',
        'browser environment does not provide window for screen info',
        '在真实浏览器中运行，或注入带 innerWidth / innerHeight 的 fake window',
      );
    }
    const width = readDimension(this.win.innerWidth);
    const height = readDimension(this.win.innerHeight);
    const dpr =
      this.devicePixelRatioOption !== undefined &&
      Number.isFinite(this.devicePixelRatioOption) &&
      this.devicePixelRatioOption > 0
        ? this.devicePixelRatioOption
        : readPositive(this.win.devicePixelRatio, 1);
    return {
      width,
      height,
      dpr,
      orientation: width >= height ? 'landscape' : 'portrait',
      safeArea: { ...this.safeArea },
    };
  }
}
