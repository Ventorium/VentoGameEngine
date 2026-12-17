import { describe, expect, test } from 'bun:test';

import { EngineError } from '@ventogame/core';

import {
  createWeChatPlatform,
  DEFAULT_WECHAT_USER_FILE_QUOTA_BYTES,
  mapWeChatMemoryWarningLevel,
  mapWeChatScreenInfo,
  unwrapWeChatCanvas,
  type WeChatAudioBufferSourceLike,
  type WeChatCanvasLike,
  type WeChatFileSystemManagerLike,
  type WeChatGainNodeLike,
  type WeChatInnerAudioContextLike,
  type WeChatInnerAudioErrorLike,
  type WeChatLoadSubpackageOptionsLike,
  type WeChatLoadSubpackageTaskLike,
  type WeChatPlatformOptions,
  type WeChatRuntime,
  type WeChatSubpackageProgressLike,
  type WeChatTouchEventLike,
  type WeChatTouchListener,
  type WeChatWebAudioContextLike,
  type WeChatWindowInfoLike,
} from '../packages/platform-wechat/src/index';

import type { AudioBufferLike, InputEvent, Progress, ScreenInfo } from '@ventogame/platform';

// ── 通用辅助 ──────────────────────────────────────────────────────

function captureError(fn: () => void): EngineError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(EngineError);
    return err as EngineError;
  }
  throw new Error('expected function to throw EngineError');
}

async function captureRejection(promise: Promise<unknown>): Promise<EngineError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(EngineError);
    return err as EngineError;
  }
  throw new Error('expected promise to reject with EngineError');
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function encodeUtf8(text: string): ArrayBuffer {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes).buffer;
}

function decodeUtf8(buffer: ArrayBuffer): string {
  return new TextDecoder().decode(new Uint8Array(buffer));
}

// ── Fake Canvas / Graphics ────────────────────────────────────────

class FakeCanvas implements WeChatCanvasLike {
  width = 300;
  height = 150;
  readonly getContextCalls: Array<{ type: string; options: unknown }> = [];
  behavior: Record<string, unknown> = {
    webgl2: { tag: 'webgl2-raw' },
    webgpu: { tag: 'webgpu-raw' },
    '2d': { tag: '2d-raw' },
  };
  imageCount = 0;
  rafQueue = new Map<number, (timeMs?: number) => void>();
  rafCanceled: number[] = [];
  private nextRafId = 1;

  getContext(type: string, options?: unknown): unknown | null {
    this.getContextCalls.push({ type, options });
    const value = this.behavior[type];
    return value === undefined ? null : value;
  }

  createImage(): { src: string } {
    this.imageCount += 1;
    return { src: '' };
  }

  requestAnimationFrame(callback: (timeMs?: number) => void): number {
    const id = this.nextRafId;
    this.nextRafId += 1;
    this.rafQueue.set(id, callback);
    return id;
  }

  cancelAnimationFrame(id: number): void {
    this.rafCanceled.push(id);
    this.rafQueue.delete(id);
  }
}

// ── Fake 生命周期 / 触摸 / 存储 / FS / 网络 / 音频 ──────────────────

type TouchKind = 'start' | 'move' | 'end' | 'cancel';

interface FakeFsCall {
  readonly name: string;
  readonly args: readonly unknown[];
}

class FakeInnerAudio implements WeChatInnerAudioContextLike {
  src = '';
  volume = 1;
  loop = false;
  paused = false;
  playCalls = 0;
  pauseCalls = 0;
  stopCalls = 0;
  destroyCalls = 0;
  playError: Error | null = null;
  playResult: unknown = undefined;
  readonly errorListeners = new Set<(res: WeChatInnerAudioErrorLike) => void>();
  offErrorCalls = 0;

  play(): unknown {
    this.playCalls += 1;
    if (this.playError !== null) throw this.playError;
    return this.playResult;
  }

  pause(): void {
    this.pauseCalls += 1;
    this.paused = true;
  }

  stop(): void {
    this.stopCalls += 1;
    this.paused = false;
  }

  destroy(): void {
    this.destroyCalls += 1;
  }

  onError(listener: (res: WeChatInnerAudioErrorLike) => void): void {
    this.errorListeners.add(listener);
  }

  offError(listener: (res: WeChatInnerAudioErrorLike) => void): void {
    this.offErrorCalls += 1;
    this.errorListeners.delete(listener);
  }

  emitError(res: WeChatInnerAudioErrorLike): void {
    for (const listener of [...this.errorListeners]) listener(res);
  }
}

class FakeBufferSource implements WeChatAudioBufferSourceLike {
  buffer: unknown = null;
  loop = false;
  readonly connectCalls: unknown[] = [];
  startCalls = 0;
  stopCalls = 0;
  disconnectCalls = 0;
  startError: Error | null = null;

  connect(destination: unknown): unknown {
    this.connectCalls.push(destination);
    return destination;
  }

  disconnect(): void {
    this.disconnectCalls += 1;
  }

  start(): void {
    this.startCalls += 1;
    if (this.startError !== null) throw this.startError;
  }

  stop(): void {
    this.stopCalls += 1;
  }
}

class FakeGain implements WeChatGainNodeLike {
  readonly gain = { value: 1 };
  readonly connectCalls: unknown[] = [];
  disconnectCalls = 0;

  connect(destination: unknown): unknown {
    this.connectCalls.push(destination);
    return destination;
  }

  disconnect(): void {
    this.disconnectCalls += 1;
  }
}

class FakeWebAudioContext implements WeChatWebAudioContextLike {
  destination: unknown = { tag: 'destination' };
  state = 'running';
  readonly sources: FakeBufferSource[] = [];
  readonly gains: FakeGain[] = [];
  resumeCalls = 0;
  suspendCalls = 0;
  closeCalls = 0;
  resumeResult: unknown = undefined;
  closeResult: unknown = undefined;
  decodeInputs: ArrayBuffer[] = [];
  decodeResult: unknown;
  decodeError: unknown = null;
  decodeMode: 'callback' | 'promise' | 'direct' | 'throw' = 'promise';

  constructor(defaultBuffer: unknown) {
    this.decodeResult = defaultBuffer;
  }

  createBufferSource(): WeChatAudioBufferSourceLike {
    const source = new FakeBufferSource();
    this.sources.push(source);
    return source;
  }

  createGain(): WeChatGainNodeLike {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }

  resume(): unknown {
    this.resumeCalls += 1;
    return this.resumeResult;
  }

  suspend(): unknown {
    this.suspendCalls += 1;
    return undefined;
  }

  close(): unknown {
    this.closeCalls += 1;
    return this.closeResult;
  }

  decodeAudioData(
    data: ArrayBuffer,
    success?: (buffer: unknown) => void,
    error?: (error: unknown) => void,
  ): unknown {
    this.decodeInputs.push(data);
    if (this.decodeMode === 'throw') throw this.decodeError;
    if (this.decodeMode === 'direct') return this.decodeResult;
    if (this.decodeMode === 'callback') {
      queueMicrotask(() => {
        if (this.decodeError !== null) error?.(this.decodeError);
        else success?.(this.decodeResult);
      });
      return undefined;
    }
    return this.decodeError !== null
      ? Promise.reject(this.decodeError)
      : Promise.resolve(this.decodeResult);
  }
}

interface FakeState {
  canvases: FakeCanvas[];
  windowInfo: WeChatWindowInfoLike;
  storage: Map<string, unknown>;
  packageFiles: Map<string, ArrayBuffer>;
  userFiles: Map<string, ArrayBuffer>;
  fsCalls: FakeFsCall[];
  fsManager: WeChatFileSystemManagerLike;
  rafQueue: Map<number, (timeMs?: number) => void>;
  rafCanceled: number[];
  preferredFpsCalls: number[];
  nowValue: number;
  showListeners: Set<(res?: unknown) => void>;
  hideListeners: Set<() => void>;
  resizeListeners: Set<(res?: unknown) => void>;
  memoryListeners: Set<(res?: unknown) => void>;
  audioInterruptionListeners: Set<() => void>;
  touchListeners: Record<TouchKind, Set<WeChatTouchListener>>;
  touchRegistrationCalls: Array<{ name: string; kind: TouchKind }>;
  touchOffCalls: Array<{ name: string; kind: TouchKind }>;
  requestOptions: Array<Record<string, unknown>>;
  requestHandler: (options: Record<string, unknown>) => unknown;
  loadSubpackageCalls: WeChatLoadSubpackageOptionsLike[];
  progressCallbacks: Array<(res: WeChatSubpackageProgressLike) => void>;
  gpuValue: unknown;
  getGpuCalls: number;
  innerAudioContexts: FakeInnerAudio[];
  webAudioContexts: FakeWebAudioContext[];
  decodedBuffer: AudioBufferLike;
  workerCalls: number;
  fsFailures: Map<string, unknown>;
  storageFailures: Map<string, unknown>;
}

interface FakeRuntimeBundle {
  readonly runtime: WeChatRuntime;
  readonly state: FakeState;
}

function createFsManager(state: FakeState): WeChatFileSystemManagerLike {
  const record = (name: string, args: unknown[]): void => {
    state.fsCalls.push({ name, args });
    const failure = state.fsFailures.get(name);
    if (failure !== undefined) throw failure;
  };
  return {
    readFileSync(path: string): unknown {
      record('readFileSync', [path]);
      const packageData = state.packageFiles.get(path);
      if (packageData !== undefined) return packageData;
      const userData = state.userFiles.get(path);
      if (userData !== undefined) return userData;
      throw { errno: 1300002, errMsg: 'readFileSync:fail no such file or directory' };
    },
    writeFileSync(path: string, data: string | ArrayBuffer): void {
      record('writeFileSync', [path, data]);
      if (typeof data === 'string') {
        state.userFiles.set(path, encodeUtf8(data));
        return;
      }
      state.userFiles.set(path, data);
    },
    unlinkSync(path: string): void {
      record('unlinkSync', [path]);
      if (!state.userFiles.delete(path)) {
        throw { errno: 1300002, errMsg: 'unlinkSync:fail no such file or directory' };
      }
    },
    accessSync(path: string): void {
      record('accessSync', [path]);
      if (state.packageFiles.has(path) || state.userFiles.has(path)) return;
      throw { errno: 1300002, errMsg: 'accessSync:fail no such file or directory' };
    },
    statSync(path: string, recursive?: boolean): unknown {
      record('statSync', [path, recursive]);
      const entries: Array<{ path: string; stats: { size: number; isDirectory(): boolean; isFile(): boolean } }> =
        [];
      const prefix = path.endsWith('/') ? path : `${path}/`;
      if (recursive === true) {
        // 包含一个目录项，验证 getQuota 会跳过目录。
        entries.push({
          path,
          stats: { size: 0, isDirectory: () => true, isFile: () => false },
        });
      }
      for (const [filePath, data] of state.userFiles) {
        if (filePath.startsWith(prefix)) {
          entries.push({
            path: filePath,
            stats: { size: data.byteLength, isDirectory: () => false, isFile: () => true },
          });
        }
      }
      return entries;
    },
  };
}

function createFakeRuntime(overrides: Partial<WeChatRuntime> = {}): FakeRuntimeBundle {
  const state: FakeState = {
    canvases: [],
    windowInfo: {
      pixelRatio: 2,
      screenWidth: 390,
      screenHeight: 844,
      windowWidth: 390,
      windowHeight: 844,
      statusBarHeight: 44,
      deviceOrientation: 'portrait',
      safeArea: { left: 0, right: 390, top: 44, bottom: 810, width: 390, height: 766 },
    },
    storage: new Map<string, unknown>(),
    packageFiles: new Map<string, ArrayBuffer>(),
    userFiles: new Map<string, ArrayBuffer>(),
    fsCalls: [],
    fsManager: {} as WeChatFileSystemManagerLike,
    rafQueue: new Map<number, (timeMs?: number) => void>(),
    rafCanceled: [],
    preferredFpsCalls: [],
    nowValue: 1000,
    showListeners: new Set(),
    hideListeners: new Set(),
    resizeListeners: new Set(),
    memoryListeners: new Set(),
    audioInterruptionListeners: new Set(),
    touchListeners: {
      start: new Set(),
      move: new Set(),
      end: new Set(),
      cancel: new Set(),
    },
    touchRegistrationCalls: [],
    touchOffCalls: [],
    requestOptions: [],
    requestHandler: () => undefined,
    loadSubpackageCalls: [],
    progressCallbacks: [],
    gpuValue: undefined,
    getGpuCalls: 0,
    innerAudioContexts: [],
    webAudioContexts: [],
    decodedBuffer: { sampleRate: 48000, numberOfChannels: 2, duration: 1, length: 48000 },
    workerCalls: 0,
    fsFailures: new Map<string, unknown>(),
    storageFailures: new Map<string, unknown>(),
  };
  state.fsManager = createFsManager(state);

  let nextRafId = 1;

  const runtime: WeChatRuntime = {
    createCanvas: () => {
      const canvas = new FakeCanvas();
      state.canvases.push(canvas);
      return canvas;
    },
    createImage: () => ({ src: '' }),
    getGPU: () => {
      state.getGpuCalls += 1;
      return state.gpuValue;
    },
    getWindowInfo: () => state.windowInfo,
    getSystemInfoSync: () => ({ ...state.windowInfo }),
    requestAnimationFrame: (callback) => {
      const id = nextRafId;
      nextRafId += 1;
      state.rafQueue.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id) => {
      state.rafCanceled.push(id);
      state.rafQueue.delete(id);
    },
    setPreferredFramesPerSecond: (fps) => {
      state.preferredFpsCalls.push(fps);
    },
    now: () => state.nowValue,
    onShow: (listener) => {
      state.showListeners.add(listener);
    },
    offShow: (listener) => {
      state.showListeners.delete(listener);
    },
    onHide: (listener) => {
      state.hideListeners.add(listener);
    },
    offHide: (listener) => {
      state.hideListeners.delete(listener);
    },
    onWindowResize: (listener) => {
      state.resizeListeners.add(listener);
    },
    offWindowResize: (listener) => {
      state.resizeListeners.delete(listener);
    },
    onMemoryWarning: (listener) => {
      state.memoryListeners.add(listener);
    },
    offMemoryWarning: (listener) => {
      state.memoryListeners.delete(listener);
    },
    onAudioInterruptionEnd: (listener) => {
      state.audioInterruptionListeners.add(listener);
    },
    offAudioInterruptionEnd: (listener) => {
      state.audioInterruptionListeners.delete(listener);
    },
    getStorageSync: (key) => {
      const failure = state.storageFailures.get('getStorageSync');
      if (failure !== undefined) throw failure;
      return state.storage.has(key) ? state.storage.get(key) : '';
    },
    setStorageSync: (key, data) => {
      const failure = state.storageFailures.get('setStorageSync');
      if (failure !== undefined) throw failure;
      state.storage.set(key, data);
    },
    removeStorageSync: (key) => {
      const failure = state.storageFailures.get('removeStorageSync');
      if (failure !== undefined) throw failure;
      state.storage.delete(key);
    },
    clearStorageSync: () => {
      state.storage.clear();
    },
    getStorageInfoSync: () => ({
      keys: [...state.storage.keys()],
      currentSize: 1,
      limitSize: 10240,
    }),
    getFileSystemManager: () => state.fsManager,
    env: { USER_DATA_PATH: 'wxfile://usr' },
    request: (options) => {
      const record = options as unknown as Record<string, unknown>;
      state.requestOptions.push(record);
      return state.requestHandler(record) as never;
    },
    loadSubpackage: (options) => {
      state.loadSubpackageCalls.push(options);
      const task: WeChatLoadSubpackageTaskLike = {
        onProgressUpdate: (listener) => {
          state.progressCallbacks.push(listener);
        },
      };
      return task;
    },
    onTouchStart: (listener) => {
      state.touchRegistrationCalls.push({ name: 'onTouchStart', kind: 'start' });
      state.touchListeners.start.add(listener);
    },
    offTouchStart: (listener) => {
      state.touchOffCalls.push({ name: 'offTouchStart', kind: 'start' });
      state.touchListeners.start.delete(listener);
    },
    onTouchMove: (listener) => {
      state.touchRegistrationCalls.push({ name: 'onTouchMove', kind: 'move' });
      state.touchListeners.move.add(listener);
    },
    offTouchMove: (listener) => {
      state.touchOffCalls.push({ name: 'offTouchMove', kind: 'move' });
      state.touchListeners.move.delete(listener);
    },
    onTouchEnd: (listener) => {
      state.touchRegistrationCalls.push({ name: 'onTouchEnd', kind: 'end' });
      state.touchListeners.end.add(listener);
    },
    offTouchEnd: (listener) => {
      state.touchOffCalls.push({ name: 'offTouchEnd', kind: 'end' });
      state.touchListeners.end.delete(listener);
    },
    onTouchCancel: (listener) => {
      state.touchRegistrationCalls.push({ name: 'onTouchCancel', kind: 'cancel' });
      state.touchListeners.cancel.add(listener);
    },
    offTouchCancel: (listener) => {
      state.touchOffCalls.push({ name: 'offTouchCancel', kind: 'cancel' });
      state.touchListeners.cancel.delete(listener);
    },
    createInnerAudioContext: () => {
      const ctx = new FakeInnerAudio();
      state.innerAudioContexts.push(ctx);
      return ctx;
    },
    createWebAudioContext: () => {
      const ctx = new FakeWebAudioContext(state.decodedBuffer);
      state.webAudioContexts.push(ctx);
      return ctx;
    },
    createWorker: () => {
      state.workerCalls += 1;
      return {};
    },
    ...overrides,
  };
  return { runtime, state };
}

function makePlatform(
  options?: WeChatPlatformOptions,
  overrides?: Partial<WeChatRuntime>,
): { platform: ReturnType<typeof createWeChatPlatform>; state: FakeState; runtime: WeChatRuntime } {
  const { runtime, state } = createFakeRuntime(overrides);
  const platform = createWeChatPlatform(runtime, options);
  return { platform, state, runtime };
}

function emitTouch(state: FakeState, kind: TouchKind, event?: WeChatTouchEventLike): void {
  for (const listener of [...state.touchListeners[kind]]) listener(event as WeChatTouchEventLike);
}

// ── 构造 / 能力 / 选项 ────────────────────────────────────────────

describe('WeChatPlatform 构造、能力与选项', () => {
  test('组合平台接口、能力如实且对象冻结', () => {
    const { platform, state } = makePlatform();
    expect(platform.type).toBe('wechat');
    expect(platform.info).toEqual({ name: 'wechat', headless: false });
    expect(platform.capabilities).toEqual({
      packageFiles: true,
      userFileSystem: true,
      persistentStorage: true,
      network: true,
      subpackages: true,
      worker: true,
      accurateProcessMemory: false,
      accurateGpuMemory: false,
    });
    expect(Object.isFrozen(platform.capabilities)).toBe(true);
    expect(Object.isFrozen(platform.input.capabilities)).toBe(true);
    expect(Object.isFrozen(platform.audio.capabilities)).toBe(true);
    expect(platform.clock.now()).toBe(1000);
    state.nowValue = 2500;
    expect(platform.clock.now()).toBe(2500);
    expect(state.workerCalls).toBe(0);
  });

  test('空 runtime：全部平台能力 false，且构造不产生副作用', async () => {
    const platform = createWeChatPlatform({});
    expect(platform.capabilities).toEqual({
      packageFiles: false,
      userFileSystem: false,
      persistentStorage: false,
      network: false,
      subpackages: false,
      worker: false,
      accurateProcessMemory: false,
      accurateGpuMemory: false,
    });
    expect(platform.audio.capabilities).toEqual({
      streamPlayback: false,
      bufferPlayback: false,
      decode: false,
      webAudio: false,
      maxConcurrentVoices: 0,
    });
    expect(platform.input.capabilities).toEqual({
      pointer: false,
      touch: false,
      keyboard: false,
      wheel: false,
      multiTouch: false,
    });
    expect(captureError(() => platform.graphics.getScreenCanvas()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.frame.requestFrame(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
    expect((await captureRejection(platform.storage.keys())).code).toBe('CAPABILITY_UNAVAILABLE');
    expect((await captureRejection(platform.fs.readPackageFile('a'))).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.input.onInput(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.audio.createStreamPlayer()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.audio.createBufferPlayer()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.graphics.getScreenInfo()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(platform.graphics.probeGPU()).toBeNull();
  });

  test('非对象 runtime / 方法类型非法 / options 非法均抛 INVALID_ARGUMENT', () => {
    expect(captureError(() => createWeChatPlatform(null as unknown as WeChatRuntime)).code).toBe(
      'INVALID_ARGUMENT',
    );
    expect(
      captureError(() =>
        createWeChatPlatform({ createCanvas: 'nope' } as unknown as WeChatRuntime),
      ).code,
    ).toBe('INVALID_ARGUMENT');
    expect(
      captureError(() => createWeChatPlatform({ env: { USER_DATA_PATH: 5 } } as unknown as WeChatRuntime))
        .code,
    ).toBe('INVALID_ARGUMENT');
    const { runtime } = createFakeRuntime();
    expect(captureError(() => createWeChatPlatform(runtime, null as unknown as WeChatPlatformOptions)).code).toBe(
      'INVALID_ARGUMENT',
    );
    expect(
      captureError(() =>
        createWeChatPlatform(runtime, { enableExperimentalWebGPU: 'yes' as unknown as boolean }),
      ).code,
    ).toBe('INVALID_ARGUMENT');
    const voiceErr = captureError(() =>
      createWeChatPlatform(runtime, { maxConcurrentVoices: 0 }),
    );
    expect(voiceErr.code).toBe('INVALID_ARGUMENT');
    expect(voiceErr.details).toMatchObject({ maxConcurrentVoices: 0 });
    const quotaErr = captureError(() =>
      createWeChatPlatform(runtime, { userFileQuotaBytes: -1 }),
    );
    expect(quotaErr.code).toBe('INVALID_ARGUMENT');
    expect(quotaErr.details).toMatchObject({ userFileQuotaBytes: -1 });
  });

  test('runtime 方法抛错不吞：构造与调用映射为 INTERNAL 带 cause', async () => {
    const brokenFs = createWeChatPlatform({
      getFileSystemManager: () => {
        throw new Error('fs init failed');
      },
    });
    expect(brokenFs.capabilities.packageFiles).toBe(false);
    expect(brokenFs.capabilities.userFileSystem).toBe(false);
    const err = await captureRejection(brokenFs.fs.readPackageFile('a.bin'));
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBeInstanceOf(Error);
    expect(err.message).toContain('fs init failed');

    const { runtime } = createFakeRuntime();
    const broken = createWeChatPlatform(runtime);
    runtime.getWindowInfo = () => {
      throw new Error('window info failed');
    };
    runtime.getSystemInfoSync = undefined;
    const screenErr = captureError(() => broken.graphics.getScreenInfo());
    expect(screenErr.code).toBe('INTERNAL');
    expect(screenErr.cause).toBeInstanceOf(Error);
  });
});

// ── 图形 ──────────────────────────────────────────────────────────

describe('WeChatGraphicsPlatform', () => {
  test('getScreenCanvas 首次调用 createCanvas 并缓存；离屏 createCanvas 设置尺寸', () => {
    const { platform, state } = makePlatform();
    const canvas = platform.graphics.getScreenCanvas();
    expect(state.canvases).toHaveLength(1);
    expect(platform.graphics.getScreenCanvas()).toBe(canvas);
    expect(state.canvases).toHaveLength(1);
    expect(canvas.width).toBe(300);
    expect(canvas.height).toBe(150);
    expect(canvas instanceof FakeCanvas || typeof canvas.getContext === 'function').toBe(true);

    const raw = state.canvases[0];
    expect(raw).toBeDefined();
    expect(unwrapWeChatCanvas(canvas)).toBe(raw);

    canvas.width = 750;
    canvas.height = 1334;
    expect(raw?.width).toBe(750);
    expect(raw?.height).toBe(1334);

    const offscreen = platform.graphics.createCanvas(320, 240);
    expect(state.canvases).toHaveLength(2);
    expect(offscreen.width).toBe(320);
    expect(offscreen.height).toBe(240);
    expect(state.canvases[1]?.width).toBe(320);
    expect(state.canvases[1]?.height).toBe(240);
    for (const [w, h] of [
      [0, 10],
      [-1, 10],
      [Number.NaN, 10],
      [10, Number.POSITIVE_INFINITY],
    ] as const) {
      expect(captureError(() => platform.graphics.createCanvas(w, h)).code).toBe('INVALID_ARGUMENT');
    }
  });

  test('createCanvas 先于 getScreenCanvas 调用时不抢占唯一上屏 Canvas', () => {
    const { platform, state } = makePlatform();
    const offscreen = platform.graphics.createCanvas(320, 240);

    // 第一次 runtime.createCanvas() 已被 getScreenCanvas() 锁定为上屏；这里只创建两张画布。
    expect(state.canvases).toHaveLength(2);
    const screen = platform.graphics.getScreenCanvas();
    expect(state.canvases).toHaveLength(2);
    expect(unwrapWeChatCanvas(screen)).toBe(state.canvases[0]);
    expect(unwrapWeChatCanvas(offscreen)).toBe(state.canvases[1]);
    expect(screen.width).toBe(300);
    expect(screen.height).toBe(150);
    expect(offscreen.width).toBe(320);
    expect(offscreen.height).toBe(240);
  });

  test('createCanvas 抛错 / 返回非法对象映射为 INTERNAL；缺方法为 CAPABILITY_UNAVAILABLE', () => {
    const throwing = makePlatform(undefined, {
      createCanvas: () => {
        throw new Error('canvas limit');
      },
    });
    const err = captureError(() => throwing.platform.graphics.getScreenCanvas());
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBeInstanceOf(Error);
    expect(throwing.state.canvases).toHaveLength(0);

    const malformed = createWeChatPlatform({ createCanvas: () => ({ width: 10 }) as never });
    expect(captureError(() => malformed.graphics.getScreenCanvas()).code).toBe('INTERNAL');

    const none = createWeChatPlatform({});
    expect(captureError(() => none.graphics.createCanvas(10, 10)).code).toBe('CAPABILITY_UNAVAILABLE');
  });

  test('createImage 优先 runtime.createImage；缺失时回退已缓存上屏 Canvas；否则如实不可用', () => {
    const { platform, state } = makePlatform();
    expect(platform.graphics.createImage()).toEqual({ src: '' });

    const fallback = createWeChatPlatform(createFakeRuntime({ createImage: undefined }).runtime);
    expect(captureError(() => fallback.graphics.createImage()).code).toBe('CAPABILITY_UNAVAILABLE');
    fallback.graphics.getScreenCanvas();
    const img = fallback.graphics.createImage();
    expect(img.src).toBe('');

    const bad = createWeChatPlatform({ createImage: () => ({}) as never });
    expect(captureError(() => bad.graphics.createImage()).code).toBe('INTERNAL');
    void state;
  });

  test('ScreenInfo 映射：getWindowInfo 优先、安全区内边距、非 DPR 缩放、orientation', () => {
    const info = mapWeChatScreenInfo({
      pixelRatio: 3,
      screenWidth: 390,
      screenHeight: 844,
      windowWidth: 390,
      windowHeight: 760,
      deviceOrientation: 'portrait',
      safeArea: { left: 0, right: 390, top: 44, bottom: 810 },
    });
    expect(info).toEqual({
      width: 390,
      height: 844,
      dpr: 3,
      orientation: 'portrait',
      safeArea: { top: 44, right: 0, bottom: 34, left: 0 },
    });

    const landscape = mapWeChatScreenInfo({
      screenWidth: 844,
      screenHeight: 390,
      deviceOrientation: 'landscapeLeft',
      safeArea: { left: 44, top: 0, right: 800, bottom: 390 },
    });
    expect(landscape.orientation).toBe('landscape');
    expect(landscape.dpr).toBe(1);
    expect(landscape.safeArea).toEqual({ top: 0, right: 44, bottom: 0, left: 44 });

    const fallbackOrientation = mapWeChatScreenInfo({ screenWidth: 844, screenHeight: 390 });
    expect(fallbackOrientation.orientation).toBe('landscape');
    expect(fallbackOrientation.safeArea).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });

    const clamped = mapWeChatScreenInfo({
      windowWidth: 200,
      windowHeight: 100,
      safeArea: { left: -10, top: 999, right: 999, bottom: -20 },
    });
    expect(clamped.width).toBe(200);
    expect(clamped.height).toBe(100);
    expect(clamped.safeArea).toEqual({ top: 100, right: 0, bottom: 100, left: 0 });
  });

  test('getScreenInfo 回退 getSystemInfoSync；两者都抛/缺时明确错误', () => {
    const { platform, state } = makePlatform(undefined, {
      getWindowInfo: () => {
        throw new Error('window info unavailable');
      },
      getSystemInfoSync: () => ({
        screenWidth: 360,
        screenHeight: 640,
        pixelRatio: 2,
        deviceOrientation: 'portrait',
      }),
    });
    const info = platform.graphics.getScreenInfo();
    expect(info.width).toBe(360);
    expect(info.height).toBe(640);
    expect(info.orientation).toBe('portrait');
    void state;

    const broken = makePlatform(undefined, {
      getWindowInfo: () => {
        throw new Error('window info failed');
      },
      getSystemInfoSync: () => {
        throw new Error('system info failed');
      },
    });
    const err = captureError(() => broken.platform.graphics.getScreenInfo());
    expect(err.code).toBe('INTERNAL');
    expect(err.message).toContain('system info failed');

    const none = createWeChatPlatform({});
    expect(captureError(() => none.graphics.getScreenInfo()).code).toBe('CAPABILITY_UNAVAILABLE');
  });

  test('WebGL2 默认可用；同一 Canvas 上下文互斥且成功结果缓存；失败不锁定', () => {
    const { platform, state } = makePlatform();
    const canvas = platform.graphics.getScreenCanvas();
    const raw = state.canvases[0]!;
    const attrs = { alpha: false };

    const gl = platform.graphics.createGraphicsContext(canvas, 'webgl2', attrs);
    expect(gl).not.toBeNull();
    expect(gl?.kind).toBe('webgl2');
    expect(gl?.raw).toEqual({ tag: 'webgl2-raw' });
    expect(raw.getContextCalls).toEqual([{ type: 'webgl2', options: attrs }]);

    const again = platform.graphics.createGraphicsContext(canvas, 'webgl2');
    expect(again).toBe(gl);
    expect(raw.getContextCalls).toHaveLength(1);

    expect(platform.graphics.createGraphicsContext(canvas, 'webgpu')).toBeNull();
    expect(raw.getContextCalls).toHaveLength(1);
    expect(platform.graphics.createGraphicsContext(canvas, 'bogus' as never)).toBeNull();

    const failCanvas = platform.graphics.createCanvas(100, 100);
    const failRaw = state.canvases[1]!;
    failRaw.behavior.webgl2 = null;
    expect(platform.graphics.createGraphicsContext(failCanvas, 'webgl2')).toBeNull();
    failRaw.behavior.webgl2 = { tag: 'gl-after-retry' };
    const retry = platform.graphics.createGraphicsContext(failCanvas, 'webgl2');
    expect(retry?.raw).toEqual({ tag: 'gl-after-retry' });

    expect(captureError(() => platform.graphics.createGraphicsContext({} as never, 'webgl2')).code).toBe(
      'INVALID_ARGUMENT',
    );
    expect(
      captureError(() => platform.graphics.createGraphicsContext(canvas, 'webgl2', 5 as never)).code,
    ).toBe('INVALID_ARGUMENT');
  });

  test('WebGPU 开关默认关闭：完全不触碰 getGPU / canvas.getContext(webgpu)', () => {
    const { platform, state } = makePlatform();
    state.gpuValue = { name: 'fake-gpu' };
    const canvas = platform.graphics.getScreenCanvas();
    const raw = state.canvases[0]!;
    expect(platform.graphics.experimentalWebGPUEnabled).toBe(false);
    expect(platform.graphics.probeGPU()).toBeNull();
    expect(platform.graphics.createGraphicsContext(canvas, 'webgpu')).toBeNull();
    expect(state.getGpuCalls).toBe(0);
    expect(raw.getContextCalls).toHaveLength(0);
  });

  test('WebGPU 实验开关开启：需要 getGPU 与 canvas.getContext(webgpu)；不 configure、不自动降级', () => {
    const { platform, state } = makePlatform({ enableExperimentalWebGPU: true });
    expect(platform.graphics.experimentalWebGPUEnabled).toBe(true);
    const canvas = platform.graphics.getScreenCanvas();
    const raw = state.canvases[0]!;

    expect(platform.graphics.probeGPU()).toBeNull();
    expect(platform.graphics.createGraphicsContext(canvas, 'webgpu')).toBeNull();
    expect(raw.getContextCalls).toHaveLength(0);

    const gpu = { getPreferredCanvasFormat: () => 'bgra8unorm' };
    state.gpuValue = gpu;
    expect(platform.graphics.probeGPU()).toEqual({ raw: gpu });
    expect(state.getGpuCalls).toBe(3);

    const gpuRaw = { tag: 'webgpu-raw' };
    raw.behavior.webgpu = gpuRaw;
    const ctx = platform.graphics.createGraphicsContext(canvas, 'webgpu');
    expect(ctx).toEqual({ kind: 'webgpu', raw: gpuRaw });
    expect(raw.getContextCalls).toEqual([{ type: 'webgpu', options: undefined }]);
    // 上层负责 context.configure；适配器不创建 / 配置设备。
    expect(gpu).not.toHaveProperty('device');

    // 同 Canvas 已锁定 webgpu：再请求 webgl2 返回 null 且不再调用 getContext。
    expect(platform.graphics.createGraphicsContext(canvas, 'webgl2')).toBeNull();
    expect(raw.getContextCalls).toHaveLength(1);
    // 同 kind 返回缓存。
    expect(platform.graphics.createGraphicsContext(canvas, 'webgpu')).toBe(ctx);
    expect(raw.getContextCalls).toHaveLength(1);

    // webgpu 上下文返回 null 时不锁定，之后 webgl2 仍可用。
    const offscreen = platform.graphics.createCanvas(64, 64);
    const offscreenRaw = state.canvases[1]!;
    offscreenRaw.behavior.webgpu = null;
    expect(platform.graphics.createGraphicsContext(offscreen, 'webgpu')).toBeNull();
    expect(platform.graphics.createGraphicsContext(offscreen, 'webgl2')?.kind).toBe('webgl2');
  });

  test('WebGPU 实验开关开启但 getGPU 抛错：probeGPU / create 映射 INTERNAL', () => {
    const { platform } = makePlatform(
      { enableExperimentalWebGPU: true },
      {
        getGPU: () => {
          throw new Error('gpu probe failed');
        },
      },
    );
    const canvas = platform.graphics.getScreenCanvas();
    const probeErr = captureError(() => platform.graphics.probeGPU());
    expect(probeErr.code).toBe('INTERNAL');
    expect(probeErr.cause).toBeInstanceOf(Error);
    const createErr = captureError(() => platform.graphics.createGraphicsContext(canvas, 'webgpu'));
    expect(createErr.code).toBe('INTERNAL');
  });
});

// ── 帧调度 / 时钟 ─────────────────────────────────────────────────

describe('WeChatFramePlatform', () => {
  test('映射注入的 requestAnimationFrame，时间戳来自回调或时钟，取消后不再触发', () => {
    const { platform, state } = makePlatform();
    const frames: number[] = [];
    const first = platform.frame.requestFrame((t) => frames.push(t));
    expect(state.rafQueue.size).toBe(1);
    expect(platform.frame.pendingCount).toBe(1);

    const entry = state.rafQueue.get(first);
    state.rafQueue.delete(first);
    entry?.(1234);
    expect(frames).toEqual([1234]);
    expect(platform.frame.pendingCount).toBe(0);

    const second = platform.frame.requestFrame((t) => frames.push(t));
    state.nowValue = 4321;
    const secondEntry = state.rafQueue.get(second);
    state.rafQueue.delete(second);
    secondEntry?.(undefined);
    expect(frames).toEqual([1234, 4321]);

    const third = platform.frame.requestFrame(() => frames.push(-1));
    platform.frame.cancelFrame(third);
    expect(state.rafCanceled).toEqual([third]);
    expect(platform.frame.pendingCount).toBe(0);
    // 即使宿主仍调用回调（取消竞态），适配器也不再投递。
    state.rafQueue.get(third)?.(9999);
    expect(frames).toEqual([1234, 4321]);
  });

  test('回调非函数 INVALID_ARGUMENT；回调异常传播；宿主异常包装 INTERNAL', () => {
    const { platform } = makePlatform();
    expect(captureError(() => platform.frame.requestFrame('x' as never)).code).toBe('INVALID_ARGUMENT');

    expect(() => {
      const { runtime } = createFakeRuntime({
        requestAnimationFrame: (cb) => {
          cb(1);
          return 1;
        },
      });
      const p = createWeChatPlatform(runtime);
      p.frame.requestFrame(() => {
        throw new Error('sync callback boom');
      });
    }).toThrow('sync callback boom');

    const { platform: p2, state } = makePlatform();
    let called = 0;
    const registered = p2.frame.requestFrame(() => {
      called += 1;
    });
    expect(registered).toBeGreaterThan(0);
    const cb = state.rafQueue.get(registered);
    state.rafQueue.delete(registered);
    expect(() => cb?.(1)).not.toThrow();
    expect(called).toBe(1);
  });

  test('宿主 rAF 抛错映射 INTERNAL；无 rAF 时回退 Canvas 实例方法；都缺失 CAPABILITY_UNAVAILABLE', () => {
    const throwing = makePlatform(undefined, {
      requestAnimationFrame: () => {
        throw new Error('raf failed');
      },
    });
    const err = captureError(() => throwing.platform.frame.requestFrame(() => {}));
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBeInstanceOf(Error);

    const canvasFallback = makePlatform(undefined, {
      requestAnimationFrame: undefined,
      cancelAnimationFrame: undefined,
    });
    let received = 0;
    const id = canvasFallback.platform.frame.requestFrame((t) => {
      received = t;
    });
    expect(canvasFallback.state.canvases).toHaveLength(1);
    const rawCanvas = canvasFallback.state.canvases[0]!;
    expect(rawCanvas.rafQueue.has(id)).toBe(true);
    rawCanvas.rafQueue.get(id)?.(555);
    rawCanvas.rafQueue.delete(id);
    expect(received).toBe(555);
    const id2 = canvasFallback.platform.frame.requestFrame(() => {});
    canvasFallback.platform.frame.cancelFrame(id2);
    expect(rawCanvas.rafCanceled).toEqual([id2]);

    const none = makePlatform(undefined, {
      requestAnimationFrame: undefined,
      cancelAnimationFrame: undefined,
      createCanvas: undefined,
    });
    expect(captureError(() => none.platform.frame.requestFrame(() => {})).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
  });

  test('setPreferredFPS 校验 1–60；缺失能力 / 抛错明确映射', () => {
    const { platform, state } = makePlatform();
    platform.frame.setPreferredFPS(30);
    expect(state.preferredFpsCalls).toEqual([30]);
    for (const bad of [0, 61, 30.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(captureError(() => platform.frame.setPreferredFPS(bad)).code).toBe('INVALID_ARGUMENT');
    }
    const missing = makePlatform(undefined, { setPreferredFramesPerSecond: undefined });
    expect(captureError(() => missing.platform.frame.setPreferredFPS(60)).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
    const throwing = makePlatform(undefined, {
      setPreferredFramesPerSecond: () => {
        throw new Error('fps error');
      },
    });
    const err = captureError(() => throwing.platform.frame.setPreferredFPS(30));
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBeInstanceOf(Error);
  });

  test('dispose 取消待处理帧；之后 requestFrame / setPreferredFPS INVALID_STATE，cancelFrame 无操作', () => {
    const { platform, state } = makePlatform();
    const id = platform.frame.requestFrame(() => {});
    platform.frame.dispose();
    platform.frame.dispose();
    expect(state.rafCanceled).toContain(id);
    expect(platform.frame.pendingCount).toBe(0);
    expect(captureError(() => platform.frame.requestFrame(() => {})).code).toBe('INVALID_STATE');
    expect(captureError(() => platform.frame.setPreferredFPS(30)).code).toBe('INVALID_STATE');
    platform.frame.cancelFrame(id);
  });

  test('无注入时钟时回退核心 SystemClock（有限数值）', () => {
    const { platform } = makePlatform(undefined, { now: undefined });
    const now = platform.clock.now();
    expect(typeof now).toBe('number');
    expect(Number.isFinite(now)).toBe(true);
  });
});

// ── 生命周期 ──────────────────────────────────────────────────────

describe('WeChatLifecyclePlatform', () => {
  test('onShow / onHide 更新 visible、惰性注册、解除订阅注销', () => {
    const { platform, state } = makePlatform();
    expect(platform.lifecycle.visible).toBe(true);
    const events: string[] = [];
    const unsubShow = platform.lifecycle.onShow(() => events.push('show'));
    const unsubShow2 = platform.lifecycle.onShow(() => events.push('show2'));
    const unsubHide = platform.lifecycle.onHide(() => events.push('hide'));
    expect(state.showListeners.size).toBe(1);
    expect(state.hideListeners.size).toBe(1);

    for (const listener of [...state.showListeners]) listener({ scene: 1001 });
    expect(platform.lifecycle.visible).toBe(true);
    for (const listener of [...state.hideListeners]) listener();
    expect(platform.lifecycle.visible).toBe(false);
    expect(events).toEqual(['show', 'show2', 'hide']);

    unsubShow();
    unsubShow();
    expect(state.showListeners.size).toBe(1);
    unsubShow2();
    expect(state.showListeners.size).toBe(0);
    unsubHide();
    expect(state.hideListeners.size).toBe(0);
  });

  test('缺少事件 API 时报 CAPABILITY_UNAVAILABLE；handler 异常传播', () => {
    const minimal = createWeChatPlatform({});
    expect(captureError(() => minimal.lifecycle.onShow(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => minimal.lifecycle.onHide(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => minimal.lifecycle.onResize(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => minimal.lifecycle.onMemoryWarning(() => {})).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
    expect(captureError(() => minimal.lifecycle.onAudioInterruptionEnd(() => {})).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );

    const { platform, state } = makePlatform();
    platform.lifecycle.onShow(() => {
      throw new Error('lifecycle boom');
    });
    expect(() => {
      for (const listener of [...state.showListeners]) listener();
    }).toThrow('lifecycle boom');
  });

  test('onWindowResize 重新计算完整 ScreenInfo；缺少 off* 时保留包装监听但停止投递', () => {
    const { platform, state } = makePlatform();
    const infos: ScreenInfo[] = [];
    const unsub = platform.lifecycle.onResize((info) => infos.push(info));
    state.windowInfo = {
      ...state.windowInfo,
      screenWidth: 844,
      screenHeight: 390,
      deviceOrientation: 'landscape',
      safeArea: { left: 44, right: 800, top: 0, bottom: 390 },
    };
    for (const listener of [...state.resizeListeners]) listener({ size: { windowWidth: 844, windowHeight: 390 } });
    expect(infos).toHaveLength(1);
    expect(infos[0]).toMatchObject({
      width: 844,
      height: 390,
      orientation: 'landscape',
      safeArea: { top: 0, right: 44, bottom: 0, left: 44 },
    });
    unsub();
    expect(state.resizeListeners.size).toBe(0);

    const { runtime, state: noOffState } = createFakeRuntime();
    const noOff = createWeChatPlatform({
      ...runtime,
      offShow: undefined,
    });
    const calls: number[] = [];
    const un = noOff.lifecycle.onShow(() => calls.push(1));
    expect(noOffState.showListeners.size).toBe(1);
    un();
    expect(noOffState.showListeners.size).toBe(1);
    for (const listener of [...noOffState.showListeners]) listener();
    expect(calls).toEqual([]);
    void state;
  });

  test('onMemoryWarning level 映射与 onAudioInterruptionEnd 扩展事件', () => {
    expect(mapWeChatMemoryWarningLevel({ level: 5 })).toBe('moderate');
    expect(mapWeChatMemoryWarningLevel({ level: 10 })).toBe('moderate');
    expect(mapWeChatMemoryWarningLevel({ level: 15 })).toBe('critical');
    expect(mapWeChatMemoryWarningLevel({})).toBe('moderate');
    expect(mapWeChatMemoryWarningLevel(null)).toBe('moderate');

    const { platform, state } = makePlatform();
    const levels: string[] = [];
    let interrupted = 0;
    platform.lifecycle.onMemoryWarning((level) => levels.push(level));
    platform.lifecycle.onAudioInterruptionEnd(() => {
      interrupted += 1;
    });
    for (const listener of [...state.memoryListeners]) listener({ level: 15 });
    for (const listener of [...state.memoryListeners]) listener({ level: 5 });
    for (const listener of [...state.audioInterruptionListeners]) listener();
    expect(levels).toEqual(['critical', 'moderate']);
    expect(interrupted).toBe(1);
  });

  test('lifecycle dispose 幂等、注销监听、之后订阅 INVALID_STATE', () => {
    const { platform, state } = makePlatform();
    platform.lifecycle.onShow(() => {});
    platform.lifecycle.onHide(() => {});
    platform.lifecycle.onMemoryWarning(() => {});
    platform.lifecycle.dispose();
    platform.lifecycle.dispose();
    expect(state.showListeners.size).toBe(0);
    expect(state.hideListeners.size).toBe(0);
    expect(state.memoryListeners.size).toBe(0);
    expect(captureError(() => platform.lifecycle.onShow(() => {})).code).toBe('INVALID_STATE');
  });
});

// ── 存储 ──────────────────────────────────────────────────────────

describe('WeChatStoragePlatform', () => {
  test('JSON 值往返、缺失 key 映射 undefined、undefined 删除、keys/clear', async () => {
    const { platform, state } = makePlatform();
    await platform.storage.set('profile', { name: '侠客', level: 3, list: [1, 2] });
    expect(typeof state.storage.get('profile')).toBe('string');
    expect(await platform.storage.get('profile')).toEqual({ name: '侠客', level: 3, list: [1, 2] });

    await platform.storage.set('empty-string', '');
    expect(await platform.storage.get('empty-string')).toBe('');
    expect(await platform.storage.get('missing')).toBeUndefined();
    expect(state.storage.has('missing')).toBe(false);

    await platform.storage.set('to-delete', { a: 1 });
    expect(await platform.storage.keys()).toContain('to-delete');
    await platform.storage.set('to-delete', undefined);
    expect(state.storage.has('to-delete')).toBe(false);
    expect(await platform.storage.get('to-delete')).toBeUndefined();

    await platform.storage.set('a', 1);
    await platform.storage.remove('a');
    expect(state.storage.has('a')).toBe(false);
    await platform.storage.clear();
    expect(await platform.storage.keys()).toEqual([]);
  });

  test('非法 key / 不可序列化值 / 非 JSON 存储内容 / 底层异常映射', async () => {
    const { platform, state } = makePlatform();
    for (const bad of ['', null, 42]) {
      expect((await captureRejection(platform.storage.get(bad as string))).code).toBe('INVALID_ARGUMENT');
      expect((await captureRejection(platform.storage.set(bad as string, 1))).code).toBe('INVALID_ARGUMENT');
      expect((await captureRejection(platform.storage.remove(bad as string))).code).toBe('INVALID_ARGUMENT');
    }

    const circular: { self?: unknown } = {};
    circular.self = circular;
    const serializeErr = await captureRejection(platform.storage.set('bad', circular));
    expect(serializeErr.code).toBe('INVALID_ARGUMENT');
    expect(serializeErr.cause).toBeInstanceOf(Error);

    state.storage.set('corrupt', '{not json');
    const parseErr = await captureRejection(platform.storage.get('corrupt'));
    expect(parseErr.code).toBe('INTERNAL');
    expect(parseErr.hint).toBeDefined();

    state.storageFailures.set('setStorageSync', new Error('storage full'));
    const runtimeErr = await captureRejection(platform.storage.set('k', 1));
    expect(runtimeErr.code).toBe('INTERNAL');
    expect(runtimeErr.cause).toBeInstanceOf(Error);
    expect(runtimeErr.details).toMatchObject({ key: 'k' });
  });

  test('能力缺失：全部操作 CAPABILITY_UNAVAILABLE；缺 getStorageInfoSync 时 keys 单独不可用', async () => {
    const noStorage = createWeChatPlatform({});
    expect((await captureRejection(noStorage.storage.get('k'))).code).toBe('CAPABILITY_UNAVAILABLE');
    expect((await captureRejection(noStorage.storage.set('k', 1))).code).toBe('CAPABILITY_UNAVAILABLE');
    expect((await captureRejection(noStorage.storage.remove('k'))).code).toBe('CAPABILITY_UNAVAILABLE');
    expect((await captureRejection(noStorage.storage.keys())).code).toBe('CAPABILITY_UNAVAILABLE');

    const { runtime } = createFakeRuntime();
    const partial = createWeChatPlatform({ ...runtime, getStorageInfoSync: undefined });
    expect(partial.capabilities.persistentStorage).toBe(true);
    expect((await captureRejection(partial.storage.keys())).code).toBe('CAPABILITY_UNAVAILABLE');
    await partial.storage.set('ok', 1);
    expect(await partial.storage.get('ok')).toBe(1);
  });
});

// ── 文件系统 ──────────────────────────────────────────────────────

describe('WeChatFilePlatform', () => {
  test('代码包只读路径规范化；用户文件通过 USER_DATA_PATH 拼接（不硬编码协议）', async () => {
    const { platform, state } = makePlatform();
    const bytes = encodeUtf8('hello');
    state.packageFiles.set('assets/a.bin', bytes);
    state.userFiles.set('wxfile://usr/save/slot.json', encodeUtf8('{"x":1}'));

    const pkg = await platform.fs.readPackageFile('/assets/a.bin');
    expect(decodeUtf8(pkg)).toBe('hello');
    expect(state.fsCalls.find((c) => c.name === 'readFileSync')?.args[0]).toBe('assets/a.bin');
    expect(await platform.fs.readPackageFile('assets/a.bin')).toBe(bytes);

    expect(platform.fs.userDataPath).toBe('wxfile://usr');
    expect(decodeUtf8(await platform.fs.readUserFile('save/slot.json'))).toBe('{"x":1}');

    const payload = encodeUtf8('{"x":2}');
    await platform.fs.writeUserFile('save/slot2.json', payload);
    expect(state.userFiles.get('wxfile://usr/save/slot2.json')).toBe(payload);
    expect(decodeUtf8(await platform.fs.readUserFile('save/slot2.json'))).toBe('{"x":2}');

    expect(await platform.fs.exists('save/slot2.json')).toBe(true);
    expect(await platform.fs.exists('assets/a.bin', 'package')).toBe(true);
    expect(await platform.fs.exists('save/none.json')).toBe(false);
    expect(await platform.fs.exists('assets/none.bin', 'package')).toBe(false);

    await platform.fs.removeUserFile('save/slot2.json');
    expect(state.userFiles.has('wxfile://usr/save/slot2.json')).toBe(false);
    const notFound = await captureRejection(platform.fs.removeUserFile('save/slot2.json'));
    expect(notFound.code).toBe('NOT_FOUND');
  });

  test('路径校验：拒绝相对段、绝对路径、协议与穿越；非法 scope / data', async () => {
    const { platform } = makePlatform();
    for (const bad of ['./a.bin', '../a.bin', 'a/../b', '', '   ', 'http://x/a']) {
      expect((await captureRejection(platform.fs.readPackageFile(bad))).code).toBe('INVALID_ARGUMENT');
    }
    for (const bad of ['/abs/path', 'wxfile://usr/a', 'a/../b', './a', 'a//b', 'a/', 'C:/a', '']) {
      expect((await captureRejection(platform.fs.readUserFile(bad))).code).toBe('INVALID_ARGUMENT');
    }
    expect((await captureRejection(platform.fs.writeUserFile('a', 'not-buffer' as never))).code).toBe(
      'INVALID_ARGUMENT',
    );
    expect((await captureRejection(platform.fs.exists('a', 'other' as never))).code).toBe(
      'INVALID_ARGUMENT',
    );
  });

  test('微信错误码映射 NOT_FOUND / OUT_OF_MEMORY / INTERNAL，保留 cause 与 errno', async () => {
    const { platform, state } = makePlatform();
    const missing = await captureRejection(platform.fs.readPackageFile('missing.bin'));
    expect(missing.code).toBe('NOT_FOUND');
    expect(missing.details).toMatchObject({ errno: 1300002, scope: 'package' });
    expect(missing.cause).toBeDefined();

    state.fsFailures.set('writeFileSync', { errno: 1300202, errMsg: 'exceed max file size' });
    const quota = await captureRejection(platform.fs.writeUserFile('big.bin', new ArrayBuffer(4)));
    expect(quota.code).toBe('OUT_OF_MEMORY');
    expect(quota.details).toMatchObject({ errno: 1300202 });

    state.fsFailures.set('readFileSync', { errno: 9999999, errMsg: 'unknown io failure' });
    const other = await captureRejection(platform.fs.readUserFile('a.bin'));
    expect(other.code).toBe('INTERNAL');
    expect(other.cause).toBeDefined();
    expect(other.hint).toBeDefined();

    state.fsFailures.clear();
    state.packageFiles.set('text.bin', encodeUtf8('abc'));
    // 兼容 ArrayBufferView 返回值。
    state.fsManager.readFileSync = () => new Uint8Array([1, 2, 3]);
    expect(new Uint8Array(await platform.fs.readPackageFile('text.bin'))).toEqual(new Uint8Array([1, 2, 3]));
    state.fsManager.readFileSync = () => 'unexpected string';
    expect((await captureRejection(platform.fs.readPackageFile('text.bin'))).code).toBe('INTERNAL');
  });

  test('能力组合：packageFiles 只需 readFileSync；userFileSystem 需读写 + USER_DATA_PATH；子操作按方法缺失报错', async () => {
    const { runtime, state } = createFakeRuntime();
    const noWrite = createWeChatPlatform({
      ...runtime,
      getFileSystemManager: () => ({
        ...state.fsManager,
        writeFileSync: undefined,
      }),
    });
    expect(noWrite.capabilities.packageFiles).toBe(true);
    expect(noWrite.capabilities.userFileSystem).toBe(false);
    expect((await captureRejection(noWrite.fs.writeUserFile('a', new ArrayBuffer(1)))).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
    expect((await captureRejection(noWrite.fs.readUserFile('a'))).code).toBe('CAPABILITY_UNAVAILABLE');
    expect((await captureRejection(noWrite.fs.getQuota())).code).toBe('CAPABILITY_UNAVAILABLE');

    const withoutAccess = createWeChatPlatform({
      ...runtime,
      getFileSystemManager: () => ({
        ...state.fsManager,
        accessSync: undefined,
      }),
    });
    expect(withoutAccess.capabilities.packageFiles).toBe(true);
    expect((await captureRejection(withoutAccess.fs.exists('assets/a.bin', 'package'))).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );

    const noEnv = createWeChatPlatform({
      ...runtime,
      env: undefined,
    });
    expect(noEnv.capabilities.packageFiles).toBe(true);
    expect(noEnv.capabilities.userFileSystem).toBe(false);
    expect(noEnv.fs.userDataPath).toBe('');
  });

  test('getQuota 递归 stat 求和跳过目录，默认 200MB，可配置', async () => {
    const { platform, state } = makePlatform();
    state.userFiles.set('wxfile://usr/a.bin', new ArrayBuffer(100));
    state.userFiles.set('wxfile://usr/dir/b.bin', new ArrayBuffer(250));
    const quota = await platform.fs.getQuota();
    expect(quota).toEqual({ total: DEFAULT_WECHAT_USER_FILE_QUOTA_BYTES, used: 350 });
    expect(DEFAULT_WECHAT_USER_FILE_QUOTA_BYTES).toBe(200 * 1024 * 1024);
    const statCall = state.fsCalls.find((c) => c.name === 'statSync');
    expect(statCall?.args).toEqual(['wxfile://usr', true]);

    const custom = makePlatform({ userFileQuotaBytes: 1024 });
    custom.state.userFiles.set('wxfile://usr/a.bin', new ArrayBuffer(10));
    expect(await custom.platform.fs.getQuota()).toEqual({ total: 1024, used: 10 });
  });

  test('getFileSystemManager 抛错 / 返回非法对象 / 方法类型非法：构造不崩溃，FS 调用如实报错', async () => {
    const throwing = createWeChatPlatform({
      getFileSystemManager: () => {
        throw new Error('manager init failed');
      },
    });
    expect(throwing.capabilities.packageFiles).toBe(false);
    const throwingErr = await captureRejection(throwing.fs.readPackageFile('a.bin'));
    expect(throwingErr.code).toBe('INTERNAL');
    expect(throwingErr.cause).toBeInstanceOf(Error);

    const malformed = createWeChatPlatform({ getFileSystemManager: () => null as never });
    expect(malformed.capabilities.packageFiles).toBe(false);
    expect((await captureRejection(malformed.fs.readPackageFile('a.bin'))).code).toBe('INTERNAL');

    const badMethod = createWeChatPlatform({
      getFileSystemManager: () => ({ readFileSync: 5 as never }),
    });
    expect(badMethod.capabilities.packageFiles).toBe(false);
    expect((await captureRejection(badMethod.fs.readPackageFile('a.bin'))).code).toBe('INVALID_ARGUMENT');
  });
});

// ── 网络 / 分包 ───────────────────────────────────────────────────

describe('WeChatNetworkPlatform', () => {
  test('request 使用 responseType=arraybuffer，成功映射 text / json / arrayBuffer 与 headers', async () => {
    const { platform, state } = makePlatform();
    const payload = encodeUtf8('{"ok":true,"名字":"侠"}');
    state.requestHandler = (options) => {
      const success = options.success as (res: unknown) => void;
      const task = { abort: () => {} };
      success({
        statusCode: 200,
        header: { 'Content-Type': 'application/json', 'X-Test': 'A' },
        data: payload,
      });
      return task;
    };

    const res = await platform.net.request({
      url: 'https://example.com/api',
      method: 'POST',
      headers: { 'X-Client': 'ventogame' },
      body: '{"q":1}',
      timeoutMs: 5000,
    });
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(res.headers).toEqual({ 'content-type': 'application/json', 'x-test': 'A' });
    expect(await res.arrayBuffer()).toBe(payload);
    expect(await res.text()).toBe('{"ok":true,"名字":"侠"}');
    expect(await res.json()).toEqual({ ok: true, 名字: '侠' });

    const sent = state.requestOptions[0]!;
    expect(sent).toMatchObject({
      url: 'https://example.com/api',
      method: 'POST',
      header: { 'X-Client': 'ventogame' },
      data: '{"q":1}',
      timeout: 5000,
      responseType: 'arraybuffer',
    });
  });

  test('HTTP 非 2xx 仍 resolve ok:false；ArrayBuffer 二进制与 view 输入兼容', async () => {
    const { platform, state } = makePlatform();
    state.requestHandler = (options) => {
      (options.success as (res: unknown) => void)({
        statusCode: 404,
        data: 'not found',
        header: {},
      });
    };
    const res = await platform.net.request({ url: 'https://example.com/404' });
    expect(res.status).toBe(404);
    expect(res.ok).toBe(false);
    expect(await res.text()).toBe('not found');
    const sent = state.requestOptions[0]!;
    expect(sent.method).toBe('GET');
    expect(sent.data).toBeUndefined();
    expect(sent.timeout).toBeUndefined();

    const binary = new Uint8Array([0, 1, 255]);
    state.requestHandler = (options) => {
      (options.success as (res: unknown) => void)({
        statusCode: 200,
        data: binary,
        header: { 'content-type': 'application/octet-stream' },
      });
    };
    const res2 = await platform.net.request({ url: 'https://example.com/bin', body: encodeUtf8('x') });
    expect(new Uint8Array(await res2.arrayBuffer())).toEqual(binary);
    expect(state.requestOptions[1]?.data).toBeInstanceOf(ArrayBuffer);
  });

  test('传输失败 / 超时 / 中止映射 INTERNAL 且 reason 可区分；同步抛错同样拒绝', async () => {
    const { platform, state } = makePlatform();
    const failures: Array<{ err: unknown; reason: string }> = [
      { err: { errMsg: 'request:fail timeout', errno: 5 }, reason: 'timeout' },
      { err: { errMsg: 'request:fail abort', errno: 6 }, reason: 'aborted' },
      { err: { errMsg: 'request:fail net error', errno: 7 }, reason: 'request_failed' },
    ];
    for (const failure of failures) {
      state.requestHandler = (options) => {
        (options.fail as (err: unknown) => void)(failure.err);
      };
      const err = await captureRejection(platform.net.request({ url: 'https://example.com/x' }));
      expect(err.code).toBe('INTERNAL');
      expect(err.details).toMatchObject({ url: 'https://example.com/x', reason: failure.reason });
      expect(err.hint).toBeDefined();
      expect(err.cause).toBe(failure.err);
    }

    state.requestHandler = () => {
      throw new Error('sync request failure');
    };
    const syncErr = await captureRejection(platform.net.request({ url: 'https://example.com/x' }));
    expect(syncErr.code).toBe('INTERNAL');
    expect(syncErr.details).toMatchObject({ reason: 'request_failed' });
  });

  test('兼容 runtime.request 返回 Promise；成功 / 失败只结算一次', async () => {
    const { platform, state } = makePlatform();
    state.requestHandler = (options) =>
      Promise.resolve({
        statusCode: 201,
        data: 'created',
        header: {},
      }).then((res) => {
        (options.success as (r: unknown) => void)(res);
        return res;
      });
    const res = await platform.net.request({ url: 'https://example.com/p' });
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('created');

    state.requestHandler = () => Promise.reject(new Error('promise failure'));
    const err = await captureRejection(platform.net.request({ url: 'https://example.com/p' }));
    expect(err.code).toBe('INTERNAL');
    expect(err.details).toMatchObject({ reason: 'request_failed' });
  });

  test('请求参数校验与能力缺失', async () => {
    const { platform } = makePlatform();
    for (const bad of [
      null,
      { url: '' },
      { url: 'https://a', method: 'PATCH' },
      { url: 'https://a', timeoutMs: 0 },
      { url: 'https://a', headers: { x: 1 } },
      { url: 'https://a', body: 42 },
    ]) {
      const err = await captureRejection(platform.net.request(bad as never));
      expect(err.code).toBe('INVALID_ARGUMENT');
    }
    const none = createWeChatPlatform({});
    expect((await captureRejection(none.net.request({ url: 'https://a' }))).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
  });

  test('loadPackage 映射 loadSubpackage 与进度；失败映射 INTERNAL；不实现 preDownloadPackage', async () => {
    const { platform, state } = makePlatform();
    const progress: Progress[] = [];
    const pending = platform.net.loadPackage('stage2', (p) => progress.push(p));
    expect(state.loadSubpackageCalls).toHaveLength(1);
    expect(state.loadSubpackageCalls[0]?.name).toBe('stage2');
    state.progressCallbacks[0]?.({ totalBytesWritten: 100, totalBytesExpectedToWrite: 400, progress: 25 });
    state.progressCallbacks[0]?.({ totalBytesWritten: 400, totalBytesExpectedToWrite: 400, progress: 100 });
    state.loadSubpackageCalls[0]?.success?.();
    await pending;
    expect(progress).toEqual([
      { loaded: 100, total: 400 },
      { loaded: 400, total: 400 },
    ]);
    // 结算后进度忽略。
    state.progressCallbacks[0]?.({ totalBytesWritten: 50, totalBytesExpectedToWrite: 400 });
    expect(progress).toHaveLength(2);

    const failing = platform.net.loadPackage('bad');
    state.loadSubpackageCalls[1]?.fail?.({ errMsg: 'loadSubpackage:fail not found', errno: 100 });
    const err = await captureRejection(failing);
    expect(err.code).toBe('INTERNAL');
    expect(err.details).toMatchObject({ name: 'bad' });
    expect(err.hint).toBeDefined();

    expect('preDownloadPackage' in platform.net).toBe(false);
    expect((platform.net as unknown as Record<string, unknown>)['preDownloadPackage']).toBeUndefined();

    expect((await captureRejection(platform.net.loadPackage(''))).code).toBe('INVALID_ARGUMENT');
    const none = createWeChatPlatform({});
    expect((await captureRejection(none.net.loadPackage('a'))).code).toBe('CAPABILITY_UNAVAILABLE');
  });
});

// ── 输入 ──────────────────────────────────────────────────────────

describe('WeChatInputPlatform', () => {
  test('触摸能力如实；惰性注册四个 onTouch*，取消订阅最后监听时注销', () => {
    const { platform, state } = makePlatform();
    expect(platform.input.capabilities).toEqual({
      pointer: true,
      touch: true,
      keyboard: false,
      wheel: false,
      multiTouch: true,
    });
    const unsub1 = platform.input.onInput(() => {});
    const unsub2 = platform.input.onInput(() => {});
    expect(state.touchRegistrationCalls.map((c) => c.name)).toEqual([
      'onTouchStart',
      'onTouchMove',
      'onTouchEnd',
      'onTouchCancel',
    ]);
    unsub1();
    expect(state.touchOffCalls).toHaveLength(0);
    unsub2();
    expect(state.touchOffCalls.map((c) => c.name)).toEqual([
      'offTouchStart',
      'offTouchMove',
      'offTouchEnd',
      'offTouchCancel',
    ]);
    expect(state.touchListeners.start.size).toBe(0);
  });

  test('触摸事件映射为规范 PointerInputEvent：阶段 / 按钮 / 压力 / 时间戳 / 多点', () => {
    const { platform, state } = makePlatform();
    const events: InputEvent[] = [];
    platform.input.onInput((event) => events.push(event));
    emitTouch(state, 'start', {
      timeStamp: 123,
      changedTouches: [
        { identifier: 1, clientX: 10, clientY: 20, force: 0.5 },
        { identifier: 2, clientX: 30, clientY: 40, force: 2 },
      ],
    });
    emitTouch(state, 'move', {
      timeStamp: 130,
      changedTouches: [{ identifier: 1, clientX: 15, clientY: 25 }],
    });
    emitTouch(state, 'end', {
      timeStamp: 140,
      changedTouches: [{ identifier: 1, clientX: 16, clientY: 26, force: 0 }],
    });
    emitTouch(state, 'cancel', {
      timeStamp: Number.NaN,
      changedTouches: [{ identifier: 2, pageX: 7, pageY: 8 }],
    });

    expect(events[0]).toMatchObject({
      kind: 'pointer',
      pointerId: 1,
      pointerType: 'touch',
      phase: 'down',
      x: 10,
      y: 20,
      button: 0,
      buttons: 1,
      pressure: 0.5,
      timestampMs: 123,
    });
    expect(events[1]).toMatchObject({ pointerId: 2, phase: 'down', button: 0, buttons: 1, pressure: 1 });
    expect(events[2]).toMatchObject({ phase: 'move', button: -1, buttons: 1, pressure: 0, x: 15 });
    expect(events[3]).toMatchObject({ phase: 'up', button: 0, buttons: 0, pressure: 0, x: 16 });
    expect(events[4]).toMatchObject({
      pointerId: 2,
      phase: 'cancel',
      button: -1,
      buttons: 0,
      x: 7,
      y: 8,
      timestampMs: 0,
    });
  });

  test('有上屏 Canvas 与屏幕尺寸时按 canvas 后备尺寸换算坐标；缺屏幕信息回退 client 坐标', () => {
    const { platform, state } = makePlatform();
    const events: InputEvent[] = [];
    platform.input.onInput((event) => events.push(event));
    expect(state.canvases).toHaveLength(0);

    // 尚未取得上屏 Canvas：使用 client 坐标，且输入不强制创建 Canvas。
    emitTouch(state, 'start', { changedTouches: [{ identifier: 0, clientX: 100, clientY: 200 }] });
    expect(state.canvases).toHaveLength(0);
    expect(events[0]).toMatchObject({ x: 100, y: 200 });

    const canvas = platform.graphics.getScreenCanvas();
    canvas.width = 780;
    canvas.height = 1688;
    emitTouch(state, 'move', { changedTouches: [{ identifier: 0, clientX: 195, clientY: 422 }] });
    expect(events[1]).toMatchObject({ x: 390, y: 844 });

    state.windowInfo = { ...state.windowInfo, screenWidth: 0, screenHeight: 0, windowWidth: 0, windowHeight: 0 };
    emitTouch(state, 'end', { changedTouches: [{ identifier: 0, clientX: 50, clientY: 60 }] });
    expect(events[2]).toMatchObject({ x: 50, y: 60 });
  });

  test('监听器异常传播；off 缺失时保留包装监听但停止投递；dispose 幂等', () => {
    const { platform, state } = makePlatform();
    let calls = 0;
    const unsub = platform.input.onInput(() => {
      calls += 1;
      throw new Error('input boom');
    });
    expect(() => emitTouch(state, 'start', { changedTouches: [{ identifier: 1 }] })).toThrow(
      'input boom',
    );
    expect(calls).toBe(1);
    unsub();

    const { runtime, state: partialState } = createFakeRuntime();
    runtime.offTouchStart = undefined;
    const partial = createWeChatPlatform(runtime);
    const seen: InputEvent[] = [];
    const un = partial.input.onInput((e) => seen.push(e));
    un();
    emitTouch(partialState, 'start', { changedTouches: [{ identifier: 1 }] });
    expect(seen).toHaveLength(0);
    expect(partialState.touchListeners.start.size).toBe(1);
    un();

    partial.input.dispose();
    partial.input.dispose();
    expect(captureError(() => partial.input.onInput(() => {})).code).toBe('INVALID_STATE');
  });
});

// ── 音频 ──────────────────────────────────────────────────────────

describe('WeChatAudioPlatform 能力与流式播放', () => {
  test('能力由 runtime 工厂如实推导；仅流式时 maxConcurrentVoices 为 0', async () => {
    const { platform, state } = makePlatform();
    expect(platform.audio.capabilities).toEqual({
      streamPlayback: true,
      bufferPlayback: true,
      decode: true,
      webAudio: true,
      maxConcurrentVoices: 10,
    });
    expect(platform.audio.maxConcurrentVoices).toBe(10);
    // 流式仍惰性创建；WebAudio 在构造时探测一次并复用该上下文。
    expect(state.innerAudioContexts).toHaveLength(0);
    expect(state.webAudioContexts).toHaveLength(1);

    const streamOnly = makePlatform(undefined, { createWebAudioContext: undefined });
    expect(streamOnly.platform.audio.capabilities).toEqual({
      streamPlayback: true,
      bufferPlayback: false,
      decode: false,
      webAudio: false,
      maxConcurrentVoices: 0,
    });
    expect(captureError(() => streamOnly.platform.audio.createBufferPlayer()).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );

    const custom = makePlatform({ maxConcurrentVoices: 4 });
    expect(custom.platform.audio.capabilities.maxConcurrentVoices).toBe(4);
    expect(custom.platform.audio.maxConcurrentVoices).toBe(4);

    const none = createWeChatPlatform({});
    expect(captureError(() => none.audio.createStreamPlayer()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect((await captureRejection(none.audio.decodeAudioData(new ArrayBuffer(4)))).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
  });

  test('流式播放器 play / pause / stop / setVolume / setLoop 映射与状态', () => {
    const { platform, state } = makePlatform();
    const player = platform.audio.createStreamPlayer();
    expect(state.innerAudioContexts).toHaveLength(1);
    const raw = state.innerAudioContexts[0]!;
    expect(player.state).toBe('idle');
    expect(player.disposed).toBe(false);
    expect(player.lastError).toBeNull();

    player.setVolume(0.25);
    player.setLoop(true);
    player.play('bgm.mp3');
    expect(raw.src).toBe('bgm.mp3');
    expect(raw.volume).toBe(0.25);
    expect(raw.loop).toBe(true);
    expect(raw.playCalls).toBe(1);
    expect(player.state).toBe('playing');

    player.play('bgm-2.mp3');
    expect(raw.src).toBe('bgm-2.mp3');
    expect(raw.playCalls).toBe(2);
    expect(player.state).toBe('playing');

    player.pause();
    player.pause();
    expect(raw.pauseCalls).toBe(2);
    expect(player.state).toBe('paused');

    player.stop();
    player.stop();
    expect(raw.stopCalls).toBe(2);
    expect(player.state).toBe('stopped');

    for (const bad of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, '0.5']) {
      expect(captureError(() => player.setVolume(bad as never)).code).toBe('INVALID_ARGUMENT');
    }
    expect(captureError(() => player.setLoop('yes' as never)).code).toBe('INVALID_ARGUMENT');
    for (const bad of ['', '   ', null, 42]) {
      expect(captureError(() => player.play(bad as never)).code).toBe('INVALID_ARGUMENT');
    }
    expect(raw.playCalls).toBe(2);
  });

  test('流式 onError 与 Promise 拒绝记录 lastError 并回退 idle；旧 play 拒绝不覆盖新 play', async () => {
    const { platform, state } = makePlatform();
    const player = platform.audio.createStreamPlayer();
    const raw = state.innerAudioContexts[0]!;

    player.play('a.mp3');
    raw.emitError({ errMsg: 'network error', errCode: 10002 });
    expect(player.state).toBe('idle');
    const lastError = player.lastError;
    expect(lastError).toBeInstanceOf(EngineError);
    expect(lastError?.code).toBe('INTERNAL');
    expect(lastError?.message).toContain('network error');
    expect(lastError?.details).toMatchObject({ errCode: 10002, errMsg: 'network error', src: 'a.mp3' });
    expect(lastError?.hint).toBeDefined();

    const rejectFirst: { fn: ((err: unknown) => void) | null } = { fn: null };
    raw.playResult = new Promise<void>((_resolve, reject) => {
      rejectFirst.fn = reject;
    });
    player.play('first.mp3');
    expect(player.lastError).toBeNull();
    expect(player.state).toBe('playing');
    raw.playResult = Promise.resolve();
    player.play('second.mp3');
    rejectFirst.fn?.(new Error('late failure'));
    await flushAsync();
    expect(player.state).toBe('playing');
    expect(player.lastError).toBeNull();

    raw.playResult = Promise.reject(new Error('autoplay blocked'));
    player.play('third.mp3');
    expect(player.state).toBe('playing');
    await flushAsync();
    expect(player.state).toBe('idle');
    expect(player.lastError?.message).toContain('autoplay blocked');
    expect(player.lastError?.cause).toBeInstanceOf(Error);
  });

  test('流式 play 同步抛错 INTERNAL；工厂抛错 INTERNAL；非法工厂返回 CAPABILITY_UNAVAILABLE', () => {
    const { platform, state } = makePlatform();
    const player = platform.audio.createStreamPlayer();
    const raw = state.innerAudioContexts[0]!;
    raw.playError = new Error('device lost');
    const err = captureError(() => player.play('a.mp3'));
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBeInstanceOf(Error);
    expect(player.state).toBe('idle');

    const throwingFactory = makePlatform(undefined, {
      createInnerAudioContext: () => {
        throw new Error('audio init failed');
      },
    });
    const factoryErr = captureError(() => throwingFactory.platform.audio.createStreamPlayer());
    expect(factoryErr.code).toBe('INTERNAL');
    expect(factoryErr.cause).toBeInstanceOf(Error);

    const malformed = makePlatform(undefined, {
      createInnerAudioContext: () => ({ src: '' }) as never,
    });
    expect(captureError(() => malformed.platform.audio.createStreamPlayer()).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
  });

  test('流式 dispose 幂等：offError / stop / destroy；之后操作 INVALID_STATE', () => {
    const { platform, state } = makePlatform();
    const player = platform.audio.createStreamPlayer();
    const raw = state.innerAudioContexts[0]!;
    player.play('a.mp3');
    player.dispose();
    expect(raw.offErrorCalls).toBe(1);
    expect(raw.errorListeners.size).toBe(0);
    expect(raw.stopCalls).toBe(1);
    expect(raw.destroyCalls).toBe(1);
    expect(player.disposed).toBe(true);
    expect(player.state).toBe('disposed');
    player.dispose();
    expect(raw.destroyCalls).toBe(1);
    for (const op of [
      () => player.play('b.mp3'),
      () => player.pause(),
      () => player.stop(),
      () => player.setVolume(0.5),
      () => player.setLoop(false),
    ]) {
      expect(captureError(op).code).toBe('INVALID_STATE');
    }
    expect(player.lastError).toBeNull();
  });
});

describe('WeChatAudioPlatform 缓冲播放与解码', () => {
  const fakeBuffer: AudioBufferLike = {
    sampleRate: 48000,
    numberOfChannels: 2,
    duration: 1,
    length: 48000,
  };

  test('缓冲播放复用构造期探测的 WebAudioContext（构造时尽力 resume 一次）；链路 source → gain → destination', () => {
    const { platform, state } = makePlatform();
    const player = platform.audio.createBufferPlayer();
    expect(state.webAudioContexts).toHaveLength(1);
    expect(player.state).toBe('idle');

    player.play(fakeBuffer);
    expect(state.webAudioContexts).toHaveLength(1);
    const ctx = state.webAudioContexts[0]!;
    expect(ctx.resumeCalls).toBe(1);
    expect(ctx.gains).toHaveLength(1);
    expect(ctx.sources).toHaveLength(1);
    const gain = ctx.gains[0]!;
    const source = ctx.sources[0]!;
    expect(gain.connectCalls).toEqual([ctx.destination]);
    expect(source.buffer).toBe(fakeBuffer);
    expect(source.loop).toBe(false);
    expect(source.connectCalls).toEqual([gain]);
    expect(source.startCalls).toBe(1);
    expect(player.state).toBe('playing');

    // 第二次 play 复用 gain，停止并断开旧 source。
    player.setVolume(0.4);
    expect(gain.gain.value).toBe(0.4);
    player.setLoop(true);
    expect(source.loop).toBe(true);
    player.play(fakeBuffer);
    expect(source.stopCalls).toBe(1);
    expect(source.disconnectCalls).toBe(1);
    expect(ctx.gains).toHaveLength(1);
    expect(ctx.sources).toHaveLength(2);
    const source2 = ctx.sources[1]!;
    expect(source2.loop).toBe(true);
    expect(source2.connectCalls).toEqual([gain]);

    player.stop();
    expect(source2.stopCalls).toBe(1);
    expect(source2.disconnectCalls).toBe(1);
    expect(player.state).toBe('stopped');
    player.stop();
    expect(player.state).toBe('stopped');
  });

  test('缓冲播放 setVolume / setLoop 校验、play 前缓存应用；非法 buffer INVALID_ARGUMENT 不创建 source/gain', () => {
    const { platform, state } = makePlatform();
    const player = platform.audio.createBufferPlayer();
    for (const bad of [
      null,
      'bad',
      { sampleRate: 0, numberOfChannels: 1, duration: 1, length: 1 },
      { sampleRate: 44100, numberOfChannels: 0, duration: 1, length: 1 },
      { sampleRate: 44100, numberOfChannels: 1, duration: -1, length: 1 },
      { sampleRate: 44100, numberOfChannels: 1, duration: 1, length: 0 },
    ]) {
      expect(captureError(() => player.play(bad as never)).code).toBe('INVALID_ARGUMENT');
    }
    expect(state.webAudioContexts).toHaveLength(1);
    expect(state.webAudioContexts[0]?.sources).toHaveLength(0);
    expect(state.webAudioContexts[0]?.gains).toHaveLength(0);
    for (const bad of [-0.1, 1.1, Number.NaN]) {
      expect(captureError(() => player.setVolume(bad)).code).toBe('INVALID_ARGUMENT');
    }
    expect(captureError(() => player.setLoop(1 as never)).code).toBe('INVALID_ARGUMENT');

    player.setVolume(0.7);
    player.setLoop(true);
    player.play(fakeBuffer);
    const ctx = state.webAudioContexts[0]!;
    expect(ctx.gains[0]?.gain.value).toBe(0.7);
    expect(ctx.sources[0]?.loop).toBe(true);
  });

  test('缓冲能力缺失 / 缺失方法 / 缺 destination / start 抛错 / 非法返回', () => {
    const { state } = makePlatform();
    const failingCtx: { ctx: FakeWebAudioContext | null } = { ctx: null };
    const startFailing = makePlatform(undefined, {
      createWebAudioContext: () => {
        const ctx = new FakeWebAudioContext(state.decodedBuffer);
        const createSource = ctx.createBufferSource.bind(ctx);
        ctx.createBufferSource = () => {
          const source = createSource() as FakeBufferSource;
          source.startError = new Error('start failed');
          return source;
        };
        failingCtx.ctx = ctx;
        return ctx;
      },
    });
    const player = startFailing.platform.audio.createBufferPlayer();
    const startErr = captureError(() => player.play(fakeBuffer));
    expect(startErr.code).toBe('INTERNAL');
    expect(startErr.cause).toBeInstanceOf(Error);
    expect(player.state).toBe('idle');
    expect(failingCtx.ctx?.sources[0]?.startCalls).toBe(1);

    const noContext = makePlatform(undefined, { createWebAudioContext: undefined });
    expect(captureError(() => noContext.platform.audio.createBufferPlayer()).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );

    const partial = makePlatform(undefined, {
      createWebAudioContext: () => ({ destination: {} }) as never,
    });
    // 探测不到 destination / createBufferSource / createGain / decodeAudioData → 能力全部降级。
    expect(partial.platform.audio.capabilities).toEqual({
      streamPlayback: true,
      bufferPlayback: false,
      decode: false,
      webAudio: false,
      maxConcurrentVoices: 0,
    });
    expect(captureError(() => partial.platform.audio.createBufferPlayer()).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );

    const noDest = makePlatform(undefined, {
      createWebAudioContext: () =>
        ({
          createBufferSource: () => new FakeBufferSource(),
          createGain: () => new FakeGain(),
        }) as never,
    });
    expect(noDest.platform.audio.capabilities.bufferPlayback).toBe(false);
    expect(captureError(() => noDest.platform.audio.createBufferPlayer()).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );

    const badSource = makePlatform(undefined, {
      createWebAudioContext: () =>
        ({
          destination: {},
          createBufferSource: () => null,
          createGain: () => new FakeGain(),
        }) as never,
    });
    const badSourcePlayer = badSource.platform.audio.createBufferPlayer();
    expect(captureError(() => badSourcePlayer.play(fakeBuffer)).code).toBe('CAPABILITY_UNAVAILABLE');

    const badGain = makePlatform(undefined, {
      createWebAudioContext: () =>
        ({
          destination: {},
          createBufferSource: () => new FakeBufferSource(),
          createGain: () => ({ gain: {}, connect: () => {} }),
        }) as never,
    });
    const badGainPlayer = badGain.platform.audio.createBufferPlayer();
    expect(captureError(() => badGainPlayer.play(fakeBuffer)).code).toBe('CAPABILITY_UNAVAILABLE');
  });

  test('缓冲 dispose 幂等释放 source / gain；之后操作 INVALID_STATE', () => {
    const { platform, state } = makePlatform();
    const player = platform.audio.createBufferPlayer();
    player.play(fakeBuffer);
    const ctx = state.webAudioContexts[0]!;
    const source = ctx.sources[0]!;
    const gain = ctx.gains[0]!;
    player.dispose();
    player.dispose();
    expect(source.stopCalls).toBe(1);
    expect(source.disconnectCalls).toBe(1);
    expect(gain.disconnectCalls).toBe(1);
    expect(player.disposed).toBe(true);
    expect(player.state).toBe('disposed');
    for (const op of [
      () => player.play(fakeBuffer),
      () => player.stop(),
      () => player.setVolume(0.5),
      () => player.setLoop(false),
    ]) {
      expect(captureError(op).code).toBe('INVALID_STATE');
    }
  });

  test('decodeAudioData：Promise / 回调 / 直接返回；复用上下文；失败与非法结果映射', async () => {
    const { platform, state } = makePlatform();
    const decoded = await platform.audio.decodeAudioData(encodeUtf8('audio-bytes'));
    expect(decoded).toBe(state.decodedBuffer);
    expect(state.webAudioContexts).toHaveLength(1);
    const ctx = state.webAudioContexts[0]!;
    expect(ctx.decodeInputs).toHaveLength(1);
    await platform.audio.decodeAudioData(encodeUtf8('more'));
    expect(state.webAudioContexts).toHaveLength(1);
    expect(ctx.decodeInputs).toHaveLength(2);
    expect(ctx.resumeCalls).toBe(1);

    ctx.decodeMode = 'callback';
    expect(await platform.audio.decodeAudioData(encodeUtf8('cb'))).toBe(decoded);
    ctx.decodeMode = 'direct';
    expect(await platform.audio.decodeAudioData(encodeUtf8('direct'))).toBe(decoded);

    ctx.decodeMode = 'promise';
    ctx.decodeError = new Error('unsupported codec');
    const decodeErr = await captureRejection(platform.audio.decodeAudioData(encodeUtf8('bad')));
    expect(decodeErr.code).toBe('INTERNAL');
    expect(decodeErr.cause).toBeInstanceOf(Error);
    expect(decodeErr.details).toMatchObject({ byteLength: 3 });
    expect(decodeErr.hint).toBeDefined();

    ctx.decodeError = null;
    ctx.decodeMode = 'throw';
    ctx.decodeError = { message: 'sync decode boom' };
    const syncErr = await captureRejection(platform.audio.decodeAudioData(encodeUtf8('bad')));
    expect(syncErr.code).toBe('INTERNAL');
    expect(syncErr.cause).toBe(ctx.decodeError);

    ctx.decodeMode = 'promise';
    ctx.decodeError = null;
    ctx.decodeResult = { sampleRate: 0, numberOfChannels: 1, duration: 1, length: 0 };
    const shapeErr = await captureRejection(platform.audio.decodeAudioData(encodeUtf8('shape')));
    expect(shapeErr.code).toBe('INTERNAL');
    expect(shapeErr.hint).toBeDefined();
  });

  test('decode 输入校验先于使用上下文；能力缺失 / 缺少方法 / 工厂抛错降级明确', async () => {
    const { platform, state } = makePlatform();
    for (const bad of ['text', new Uint8Array(2), null]) {
      const err = await captureRejection(platform.audio.decodeAudioData(bad as never));
      expect(err.code).toBe('INVALID_ARGUMENT');
    }
    const emptyErr = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(0)));
    expect(emptyErr.code).toBe('INVALID_ARGUMENT');
    expect(emptyErr.hint).toBeDefined();
    expect(state.webAudioContexts).toHaveLength(1);

    const none = createWeChatPlatform({});
    const capErr = await captureRejection(none.audio.decodeAudioData('bad' as never));
    expect(capErr.code).toBe('CAPABILITY_UNAVAILABLE');

    const missingDecode = makePlatform(undefined, {
      createWebAudioContext: () =>
        ({
          destination: {},
          createBufferSource: () => new FakeBufferSource(),
          createGain: () => new FakeGain(),
        }) as never,
    });
    const missingErr = await captureRejection(
      missingDecode.platform.audio.decodeAudioData(new ArrayBuffer(4)),
    );
    expect(missingErr.code).toBe('CAPABILITY_UNAVAILABLE');

    const throwingCtx = makePlatform(undefined, {
      createWebAudioContext: () => {
        throw new Error('web audio unavailable');
      },
    });
    // 构造期探测失败降级为不可用（不阻断平台创建），而非把错误拖到首次播放/解码。
    expect(throwingCtx.platform.audio.capabilities).toEqual({
      streamPlayback: true,
      bufferPlayback: false,
      decode: false,
      webAudio: false,
      maxConcurrentVoices: 0,
    });
    const ctxErr = await captureRejection(throwingCtx.platform.audio.decodeAudioData(new ArrayBuffer(4)));
    expect(ctxErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(ctxErr.hint).toBeDefined();
  });

  test('resume / close 的拒绝不产生未处理 rejection；platform.dispose 释放播放器并 close 上下文', async () => {
    const { platform, state } = makePlatform();
    const rejecting = makePlatform(undefined, {
      createWebAudioContext: () => {
        const ctx = new FakeWebAudioContext(state.decodedBuffer);
        ctx.resume = () => {
          ctx.resumeCalls += 1;
          return Promise.reject(new Error('resume rejected'));
        };
        ctx.close = () => {
          ctx.closeCalls += 1;
          return Promise.reject(new Error('close rejected'));
        };
        state.webAudioContexts.push(ctx);
        return ctx;
      },
    });
    const stream = rejecting.platform.audio.createStreamPlayer();
    const buffer = rejecting.platform.audio.createBufferPlayer();
    buffer.play(fakeBuffer);
    // 外层的 platform 与 rejecting 各探测一个上下文；rejecting 的上下文在构造时已 resume 一次。
    expect(state.webAudioContexts).toHaveLength(2);
    const ctx = state.webAudioContexts.at(-1)!;
    expect(ctx.resumeCalls).toBe(1);
    await flushAsync();
    // 拒绝的 resume 不阻断上下文创建。
    expect(buffer.state).toBe('playing');

    rejecting.platform.dispose();
    expect(stream.disposed).toBe(true);
    expect(buffer.disposed).toBe(true);
    expect(ctx.closeCalls).toBe(1);
    expect(ctx.sources[0]?.stopCalls).toBe(1);
    expect(ctx.gains[0]?.disconnectCalls).toBe(1);
    await flushAsync();
    expect(rejecting.platform.disposed).toBe(true);
    expect(captureError(() => rejecting.platform.audio.createBufferPlayer()).code).toBe('INVALID_STATE');
    // decode 在平台 dispose 后返回 INVALID_STATE。
    const afterDispose = await captureRejection(
      rejecting.platform.audio.decodeAudioData(new ArrayBuffer(4)),
    );
    expect(afterDispose.code).toBe('INVALID_STATE');
    void platform;
  });
});

describe('WeChatPlatform dispose 与静态语义', () => {
  test('platform.dispose 幂等清理帧 / 生命周期 / 输入 / 音频，但不销毁图形上下文', () => {
    const { platform, state } = makePlatform();
    const canvas = platform.graphics.getScreenCanvas();
    const gl = platform.graphics.createGraphicsContext(canvas, 'webgl2');
    expect(gl).not.toBeNull();
    const frameId = platform.frame.requestFrame(() => {});
    platform.lifecycle.onShow(() => {});
    platform.input.onInput(() => {});
    const stream = platform.audio.createStreamPlayer();
    const buffer = platform.audio.createBufferPlayer();
    buffer.play({ sampleRate: 44100, numberOfChannels: 1, duration: 0.5, length: 22050 });

    platform.dispose();
    platform.dispose();
    expect(platform.disposed).toBe(true);
    expect(state.rafCanceled).toContain(frameId);
    expect(state.showListeners.size).toBe(0);
    expect(state.touchListeners.start.size).toBe(0);
    expect(stream.disposed).toBe(true);
    expect(buffer.disposed).toBe(true);
    expect(state.webAudioContexts[0]?.closeCalls).toBe(1);
    // 图形上下文归上层所有，平台 dispose 不销毁底层 WebGL2 上下文。
    expect(state.canvases[0]?.getContextCalls).toHaveLength(1);
    expect(captureError(() => platform.frame.requestFrame(() => {})).code).toBe('INVALID_STATE');
    void state;
  });
});
