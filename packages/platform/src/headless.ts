/**
 * Headless 平台实现。
 *
 * 用途（ADR-0006）：在无 GPU、无显示的环境（CI、AI Agent 容器）里跑游戏逻辑。
 *
 * 特征：
 * - 虚拟时钟：时间只在显式推进时前进，逻辑可确定性重放。
 * - 帧调度手动推进：`pump(n)` 推进 n 帧。
 * - 内存文件系统与内存存储。
 * - 无显示、无 GPU：图形平台 stub 如实表达无 Canvas / 无 GPU 上下文，
 *   `probeGPU()` 与 `createGraphicsContext()` 返回 null，创建 Canvas / Image
 *   抛 `CAPABILITY_UNAVAILABLE`。
 * - 网络能力**如实缺失**：调用返回 `CAPABILITY_UNAVAILABLE`，不提供假实现。
 * - 输入能力**如实缺失**：`HeadlessInputPlatform.capabilities` 全为 `false`；
 *   `emit` / `emitPointer` / `emitKey` / `emitWheel` 仅用于确定性测试脚本注入。
 * - 音频能力**如实缺失**：`HeadlessAudioPlatform.capabilities` 全为 `false`、
 *   `maxConcurrentVoices: 0`；创建播放器与解码均抛 `CAPABILITY_UNAVAILABLE`，
 *   不提供假播放器（测试需要音频时注入独立的 fake `AudioPlatform`）。
 */

import { EngineError, VirtualClock, type Unsubscribe } from '@ventogame/core';

import type {
  AudioBufferLike,
  AudioBufferPlayer,
  AudioCapabilities,
  AudioPlatform,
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
  LifecyclePlatform,
  MemoryWarningLevel,
  NetworkPlatform,
  Platform,
  PlatformCapabilities,
  PlatformInfo,
  PointerInputEvent,
  RequestOptions,
  ResponseLike,
  ScreenInfo,
  StoragePlatform,
  WheelInputEvent,
} from './types';

/** 帧调度：回调排队，由 `pump` 手动推进。 */
export class HeadlessFramePlatform implements FramePlatform {
  private nextId = 1;
  private readonly pending = new Map<number, (timeMs: number) => void>();

  constructor(
    private readonly clock: VirtualClock,
    private readonly frameDeltaMs: number,
  ) {}

  get pendingCount(): number {
    return this.pending.size;
  }

  requestFrame(callback: (timeMs: number) => void): number {
    const id = this.nextId;
    this.nextId += 1;
    this.pending.set(id, callback);
    return id;
  }

  cancelFrame(id: number): void {
    this.pending.delete(id);
  }

  /**
   * 推进 `frames` 帧：每帧时钟前进 `frameDeltaMs`，然后执行本帧排队的全部回调。
   *
   * 回调中新增的请求排到下一帧（与真实 rAF 语义一致）。
   */
  pump(frames = 1): number {
    let executed = 0;
    for (let i = 0; i < frames; i += 1) {
      this.clock.advance(this.frameDeltaMs);
      if (this.pending.size === 0) continue;

      const callbacks = [...this.pending.values()];
      this.pending.clear();
      const now = this.clock.now();
      for (const callback of callbacks) {
        callback(now);
        executed += 1;
      }
    }
    return executed;
  }
}

/** 生命周期：全部由外部显式触发，便于测试与 AI 脚本驱动。 */
export class HeadlessLifecyclePlatform implements LifecyclePlatform {
  private readonly showHandlers = new Set<() => void>();
  private readonly hideHandlers = new Set<() => void>();
  private readonly resizeHandlers = new Set<(info: ScreenInfo) => void>();
  private readonly memoryHandlers = new Set<(level: MemoryWarningLevel) => void>();

  onShow(callback: () => void): Unsubscribe {
    this.showHandlers.add(callback);
    return () => this.showHandlers.delete(callback);
  }

  onHide(callback: () => void): Unsubscribe {
    this.hideHandlers.add(callback);
    return () => this.hideHandlers.delete(callback);
  }

  onResize(callback: (info: ScreenInfo) => void): Unsubscribe {
    this.resizeHandlers.add(callback);
    return () => this.resizeHandlers.delete(callback);
  }

  onMemoryWarning(callback: (level: MemoryWarningLevel) => void): Unsubscribe {
    this.memoryHandlers.add(callback);
    return () => this.memoryHandlers.delete(callback);
  }

  emitShow(): void {
    for (const handler of [...this.showHandlers]) handler();
  }

  emitHide(): void {
    for (const handler of [...this.hideHandlers]) handler();
  }

  emitResize(info: ScreenInfo): void {
    for (const handler of [...this.resizeHandlers]) handler(info);
  }

  emitMemoryWarning(level: MemoryWarningLevel): void {
    for (const handler of [...this.memoryHandlers]) handler(level);
  }
}

/** 内存存储：进程内 Map，不持久。 */
export class MemoryStorage implements StoragePlatform {
  private readonly data = new Map<string, string>();

  async get(key: string): Promise<unknown> {
    const raw = this.data.get(key);
    return raw === undefined ? undefined : (JSON.parse(raw) as unknown);
  }

  async set(key: string, value: unknown): Promise<void> {
    const raw = JSON.stringify(value);
    if (raw === undefined) {
      this.data.delete(key);
      return;
    }
    this.data.set(key, raw);
  }

  async remove(key: string): Promise<void> {
    this.data.delete(key);
  }

  async keys(): Promise<string[]> {
    return [...this.data.keys()];
  }
}

export interface MemoryFileSystemOptions {
  /** 预置的代码包文件。 */
  readonly packageFiles?: Readonly<Record<string, ArrayBuffer>>;
  readonly quotaBytes?: number;
}

function normalizePath(path: string): string {
  const normalized = path.replace(/^\.\//, '').replace(/^\/+/, '');
  if (normalized.length === 0) {
    throw new EngineError('INVALID_ARGUMENT', 'file path must not be empty', {
      hint: '代码包路径从项目根目录写起，不支持相对写法（例如 a/b/c）',
    });
  }
  return normalized;
}

/** 内存文件系统：代码包只读，用户文件可读写。 */
export class MemoryFileSystem implements FilePlatform {
  readonly userDataPath = 'memory://user';

  private readonly packageFiles = new Map<string, ArrayBuffer>();
  private readonly userFiles = new Map<string, ArrayBuffer>();
  private readonly quotaBytes: number;

  constructor(options: MemoryFileSystemOptions = {}) {
    this.quotaBytes = options.quotaBytes ?? 64 * 1024 * 1024;
    for (const [path, data] of Object.entries(options.packageFiles ?? {})) {
      this.packageFiles.set(normalizePath(path), data);
    }
  }

  async readPackageFile(path: string): Promise<ArrayBuffer> {
    const key = normalizePath(path);
    const data = this.packageFiles.get(key);
    if (!data) {
      throw new EngineError('NOT_FOUND', `package file not found: ${key}`, {
        details: { path: key, scope: 'package' },
      });
    }
    return data;
  }

  async readUserFile(path: string): Promise<ArrayBuffer> {
    const key = normalizePath(path);
    const data = this.userFiles.get(key);
    if (!data) {
      throw new EngineError('NOT_FOUND', `user file not found: ${key}`, {
        details: { path: key, scope: 'user' },
      });
    }
    return data;
  }

  async writeUserFile(path: string, data: ArrayBuffer): Promise<void> {
    const key = normalizePath(path);
    const used = this.usedBytes() + data.byteLength - (this.userFiles.get(key)?.byteLength ?? 0);
    if (used > this.quotaBytes) {
      throw new EngineError('OUT_OF_MEMORY', `user file quota exceeded: ${key}`, {
        details: { path: key, used, quota: this.quotaBytes },
        hint: '释放不再使用的资源包，或在平台侧申请更高配额',
      });
    }
    this.userFiles.set(key, data);
  }

  async removeUserFile(path: string): Promise<void> {
    this.userFiles.delete(normalizePath(path));
  }

  async exists(path: string, scope: FileScope = 'user'): Promise<boolean> {
    const key = normalizePath(path);
    return scope === 'package' ? this.packageFiles.has(key) : this.userFiles.has(key);
  }

  async getQuota(): Promise<{ total: number; used: number }> {
    return { total: this.quotaBytes, used: this.usedBytes() };
  }

  private usedBytes(): number {
    let used = 0;
    for (const data of this.userFiles.values()) {
      used += data.byteLength;
    }
    return used;
  }
}

const HEADLESS_AUDIO_CAPABILITIES: AudioCapabilities = Object.freeze({
  streamPlayback: false,
  bufferPlayback: false,
  decode: false,
  webAudio: false,
  maxConcurrentVoices: 0,
});

/**
 * Headless 音频平台：模拟环境没有音频硬件 / 解码能力，能力如实全为 `false`、
 * voice 预算为 `0`。
 *
 * 所有工厂与解码都抛 `CAPABILITY_UNAVAILABLE`（带 hint），不返回空对象或假播放器；
 * 测试需要可控音频时注入独立的 fake `AudioPlatform`，不要把脚本注入当作真实能力。
 */
export class HeadlessAudioPlatform implements AudioPlatform {
  readonly capabilities: AudioCapabilities = HEADLESS_AUDIO_CAPABILITIES;
  readonly maxConcurrentVoices = 0;

  constructor() {
    Object.freeze(this);
  }

  createStreamPlayer(): AudioStreamPlayer {
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'headless platform has no audio stream playback capability', {
      details: { capability: 'audio.streamPlayback' },
      hint: 'Headless 无音频硬件；请在 Browser 或真实平台运行，或注入 FakeAudioPlatform 做确定性测试',
    });
  }

  createBufferPlayer(): AudioBufferPlayer {
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'headless platform has no audio buffer playback capability', {
      details: { capability: 'audio.bufferPlayback' },
      hint: 'Headless 无音频硬件；请在 Browser 或真实平台运行，或注入 FakeAudioPlatform 做确定性测试',
    });
  }

  async decodeAudioData(_data: ArrayBuffer): Promise<AudioBufferLike> {
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'headless platform has no audio decode capability', {
      details: { capability: 'audio.decode' },
      hint: 'Headless 无音频解码实现；请在 Browser 或真实平台运行，或注入 FakeAudioPlatform 做确定性测试',
    });
  }
}

/**
 * 无图形能力的平台 stub：如实表达 headless 无显示、无 GPU。
 *
 * - `probeGPU()` / `createGraphicsContext()` 返回 null（不存在 GPU / 上下文）；
 * - `getScreenCanvas()` / `createCanvas()` / `createImage()` 抛
 *   `CAPABILITY_UNAVAILABLE`（headless 没有真实 Canvas，不伪造）；
 * - `getScreenInfo()` 返回当前模拟屏幕信息（随 `HeadlessPlatform.resize` 更新）。
 */
export class HeadlessGraphicsPlatform implements GraphicsPlatform {
  constructor(private readonly getScreen: () => ScreenInfo) {}

  getScreenCanvas(): CanvasLike {
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'headless platform has no screen canvas', {
      hint: 'Headless 无显示与 Canvas；逻辑测试请直接使用 Null GraphicsDevice 或模拟屏幕信息',
    });
  }

  createCanvas(width: number, height: number): CanvasLike {
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'headless platform cannot create canvases', {
      details: { width, height },
      hint: 'Headless 无 Canvas；请使用 Null GraphicsDevice 或内存数据',
    });
  }

  createImage(): ImageLike {
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'headless platform cannot create images', {
      hint: 'Headless 无图像解码能力；请使用内存中的像素数据',
    });
  }

  probeGPU(): GPUEntryLike | null {
    return null;
  }

  createGraphicsContext(
    _canvas: CanvasLike,
    _preferred: GraphicsContextKind,
    _options?: GraphicsContextOptions,
  ): GraphicsContextLike | null {
    return null;
  }

  getScreenInfo(): ScreenInfo {
    return this.getScreen();
  }
}

/** 无网络能力：如实返回 `CAPABILITY_UNAVAILABLE`，不提供假实现。 */
export class NullNetwork implements NetworkPlatform {
  request(options: RequestOptions): Promise<ResponseLike> {
    return Promise.reject(
      new EngineError('CAPABILITY_UNAVAILABLE', 'headless platform has no network capability', {
        details: { url: options.url },
        hint: '在测试中用 MemoryFileSystem 预置数据，或在真实平台上运行',
      }),
    );
  }
}

const HEADLESS_INPUT_CAPABILITIES: InputCapabilities = {
  pointer: false,
  touch: false,
  keyboard: false,
  wheel: false,
  multiTouch: false,
};

/**
 * Headless 输入平台：模拟环境没有真实输入硬件，能力如实全为 `false`。
 *
 * `onInput` 正常登记监听器（顺序与 EventBus 一致：复制集合后按登记顺序同步投递，
 * 监听器异常直接传播不吞掉）。`emit*` 仅供确定性测试注入事件，不改变 capabilities。
 */
export class HeadlessInputPlatform implements InputPlatform {
  readonly capabilities: InputCapabilities = HEADLESS_INPUT_CAPABILITIES;

  private readonly subscriptions = new Set<{ readonly listener: (event: InputEvent) => void }>();

  onInput(listener: (event: InputEvent) => void): Unsubscribe {
    const entry = { listener };
    this.subscriptions.add(entry);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.subscriptions.delete(entry);
    };
  }

  /** 脚本注入任意规范事件；不修改 capabilities。 */
  emit(event: InputEvent): void {
    for (const entry of [...this.subscriptions]) entry.listener(event);
  }

  emitPointer(event: Omit<PointerInputEvent, 'kind'>): void {
    this.emit({ ...event, kind: 'pointer' });
  }

  emitKey(event: Omit<KeyInputEvent, 'kind'>): void {
    this.emit({ ...event, kind: 'key' });
  }

  emitWheel(event: Omit<WheelInputEvent, 'kind'>): void {
    this.emit({ ...event, kind: 'wheel' });
  }
}

export interface HeadlessPlatformOptions extends MemoryFileSystemOptions {
  /** `pump` 每帧推进的时间（毫秒）。默认 1000/60。 */
  readonly frameDeltaMs?: number;
  readonly screen?: Partial<ScreenInfo>;
  readonly clockStartMs?: number;
}

const DEFAULT_SCREEN: ScreenInfo = {
  width: 1280,
  height: 720,
  dpr: 1,
  orientation: 'landscape',
  safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
};

export class HeadlessPlatform implements Platform {
  readonly type = 'headless' as const;
  readonly info: PlatformInfo = { name: 'headless', headless: true };
  readonly capabilities: PlatformCapabilities = {
    packageFiles: true,
    userFileSystem: true,
    persistentStorage: false,
    network: false,
    subpackages: false,
    worker: false,
    accurateProcessMemory: false,
    accurateGpuMemory: false,
  };

  readonly clock: VirtualClock;
  readonly frame: HeadlessFramePlatform;
  readonly lifecycle = new HeadlessLifecyclePlatform();
  readonly storage = new MemoryStorage();
  readonly fs: MemoryFileSystem;
  readonly net = new NullNetwork();
  readonly graphics: HeadlessGraphicsPlatform;
  readonly audio: HeadlessAudioPlatform;
  readonly input: HeadlessInputPlatform;

  private currentScreen: ScreenInfo;

  constructor(options: HeadlessPlatformOptions = {}) {
    const frameDeltaMs = options.frameDeltaMs ?? 1000 / 60;
    this.clock = new VirtualClock(options.clockStartMs ?? 0);
    this.frame = new HeadlessFramePlatform(this.clock, frameDeltaMs);
    this.fs = new MemoryFileSystem(options);
    this.currentScreen = { ...DEFAULT_SCREEN, ...options.screen };
    this.graphics = new HeadlessGraphicsPlatform(() => this.currentScreen);
    this.audio = new HeadlessAudioPlatform();
    this.input = new HeadlessInputPlatform();
  }

  get screen(): ScreenInfo {
    return this.currentScreen;
  }

  /** 手动推进 `frames` 帧，返回执行的帧回调数量。 */
  pump(frames = 1): number {
    return this.frame.pump(frames);
  }

  /** 模拟屏幕尺寸变化（会触发 `onResize`）。 */
  resize(info: Partial<ScreenInfo>): void {
    this.currentScreen = { ...this.currentScreen, ...info };
    this.lifecycle.emitResize(this.currentScreen);
  }
}
