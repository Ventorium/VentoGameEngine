import { describe, expect, test } from 'bun:test';

import { EngineError } from '@ventogame/core';

import {
  AndroidWebViewAudioPlatform,
  AndroidWebViewFilePlatform,
  AndroidWebViewFramePlatform,
  AndroidWebViewGraphicsPlatform,
  AndroidWebViewInputPlatform,
  AndroidWebViewLifecyclePlatform,
  AndroidWebViewNetworkPlatform,
  AndroidWebViewPlatform,
  AndroidWebViewStoragePlatform,
  createAndroidWebViewPlatform,
  DEFAULT_ANDROID_WEBVIEW_MAX_CONCURRENT_VOICES,
  mapAndroidWebViewMemoryWarningLevel,
  mapAndroidWebViewScreenInfo,
  resolveAndroidWebViewScreenInfo,
  type AndroidWebViewAudioBufferLike,
  type AndroidWebViewAudioStreamLike,
  type AndroidWebViewBackListener,
  type AndroidWebViewBridgeLike,
  type AndroidWebViewCanvasLike,
  type AndroidWebViewCanvasRectLike,
  type AndroidWebViewEventTargetLike,
  type AndroidWebViewFileDataLike,
  type AndroidWebViewHttpInitLike,
  type AndroidWebViewHttpResponseLike,
  type AndroidWebViewPageAudioLike,
  type AndroidWebViewPageLike,
  type AndroidWebViewPlatformOptions,
  type AndroidWebViewQuotaLike,
  type AndroidWebViewRuntime,
  type AndroidWebViewScreenInfoLike,
  type AndroidWebViewStatLike,
} from '../packages/platform-android-webview/src/index';

import type {
  AudioBufferLike,
  FileScope,
  InputEvent,
  PointerInputEvent,
  RequestOptions,
  ScreenInfo,
} from '@ventogame/platform';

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

function bytes(text: string): ArrayBuffer {
  const encoded = new TextEncoder().encode(text);
  const copy = new Uint8Array(encoded.byteLength);
  copy.set(encoded);
  return copy.buffer;
}

function decodeBytes(buffer: ArrayBuffer): string {
  return new TextDecoder().decode(new Uint8Array(buffer));
}

function toBase64(buffer: ArrayBuffer): string {
  const nodeBuffer = Buffer.from(new Uint8Array(buffer));
  return nodeBuffer.toString('base64');
}

function fromBase64(text: string): ArrayBuffer {
  const nodeBuffer = Buffer.from(text, 'base64');
  const copy = new Uint8Array(nodeBuffer.byteLength);
  copy.set(nodeBuffer);
  return copy.buffer;
}

function removeMethod(target: object, name: string): void {
  (target as unknown as Record<string, unknown>)[name] = undefined;
}

// ── Fake Canvas / Image / EventTarget ─────────────────────────────

class FakeCanvas implements AndroidWebViewCanvasLike {
  width = 300;
  height = 150;
  readonly contextCalls: Array<{ contextId: string; options: unknown }> = [];
  contexts: Record<string, unknown | null> = {
    webgl2: { tag: 'webgl2-raw' },
    webgpu: { tag: 'webgpu-raw' },
    '2d': { tag: '2d-raw' },
  };
  rect: AndroidWebViewCanvasRectLike | null = null;
  getContextError: Error | null = null;

  getContext(contextId: string, options?: unknown): unknown | null {
    this.contextCalls.push({ contextId, options });
    if (this.getContextError !== null) throw this.getContextError;
    const value = this.contexts[contextId];
    return value === undefined ? null : value;
  }

  getBoundingClientRect(): AndroidWebViewCanvasRectLike {
    return this.rect ?? { left: 0, top: 0, width: this.width, height: this.height };
  }
}

class FakeImage {
  src = '';
  width = 1;
  height = 1;
}

class FakeEventTarget implements AndroidWebViewEventTargetLike {
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  totalListeners(): number {
    let count = 0;
    for (const set of this.listeners.values()) count += set.size;
    return count;
  }

  dispatch(type: string, event: unknown = {}): void {
    const set = this.listeners.get(type);
    if (set === undefined) return;
    for (const listener of [...set]) listener(event);
  }
}

// ── Fake 生命周期 / 存储 / 文件 / HTTP 桥 ──────────────────────────

class FakeBridge implements AndroidWebViewBridgeLike {
  screenInfoCalls = 0;
  screenInfoError: Error | null = null;
  screenInfo: AndroidWebViewScreenInfoLike | null = {
    width: 390,
    height: 844,
    dpr: 3,
    orientation: 'portrait',
    safeArea: { top: 44, right: 0, bottom: 34, left: 0 },
  };

  readonly resumeListeners = new Set<() => void>();
  readonly pauseListeners = new Set<() => void>();
  readonly resizeListeners = new Set<() => void>();
  readonly memoryListeners = new Set<(level?: unknown) => void>();
  readonly backListeners = new Set<AndroidWebViewBackListener>();
  readonly offCalls: string[] = [];
  offError: { readonly name: string; readonly error: Error } | null = null;
  exitAppCalls = 0;
  exitAppError: Error | null = null;

  readonly storage = new Map<string, string>();
  storageGetError: Error | null = null;
  storageSetError: Error | null = null;
  storageRemoveError: Error | null = null;
  storageKeysError: Error | null = null;
  storageGetRawOverride: unknown = undefined;
  storageKeysResult: unknown = undefined;

  userDataPathCalls = 0;
  userDataPathError: Error | null = null;
  userDataPath = '/data/user/0/com.ventogame.androidwebview/files/vento-user';
  readonly packageFiles = new Map<string, ArrayBuffer>();
  readonly userFiles = new Map<string, ArrayBuffer>();
  readonly readFileCalls: Array<{ path: string; scope: string }> = [];
  readonly writeFileCalls: Array<{ path: string; base64: string }> = [];
  readonly deleteFileCalls: string[] = [];
  fileExistsCalls: Array<{ path: string; scope: string | undefined }> = [];
  readFileReturnRaw = false;
  readFileOverride: unknown = undefined;
  readFileError: unknown = null;
  writeFileError: unknown = null;
  deleteFileError: unknown = null;
  fileExistsError: unknown = null;
  fileExistsOverride: unknown = undefined;
  statCalls: Array<{ path: string; scope: string | undefined }> = [];
  statError: unknown = null;
  statOverride: unknown = undefined;
  quotaCalls = 0;
  quotaError: unknown = null;
  quota: unknown = { total: 1000, used: 100 };

  readonly requestCalls: Array<{ url: string; init: AndroidWebViewHttpInitLike }> = [];
  requestHandler: (url: string, init: AndroidWebViewHttpInitLike) => unknown = () => ({
    status: 200,
    text: () => 'bridge-ok',
  });

  getScreenInfo(): AndroidWebViewScreenInfoLike {
    this.screenInfoCalls += 1;
    if (this.screenInfoError !== null) throw this.screenInfoError;
    return this.screenInfo ?? {};
  }

  onResume(listener: () => void): void {
    this.resumeListeners.add(listener);
  }

  offResume(listener: () => void): void {
    this.offCalls.push('offResume');
    if (this.offError?.name === 'offResume') throw this.offError.error;
    this.resumeListeners.delete(listener);
  }

  onPause(listener: () => void): void {
    this.pauseListeners.add(listener);
  }

  offPause(listener: () => void): void {
    this.offCalls.push('offPause');
    if (this.offError?.name === 'offPause') throw this.offError.error;
    this.pauseListeners.delete(listener);
  }

  onResize(listener: () => void): void {
    this.resizeListeners.add(listener);
  }

  offResize(listener: () => void): void {
    this.offCalls.push('offResize');
    if (this.offError?.name === 'offResize') throw this.offError.error;
    this.resizeListeners.delete(listener);
  }

  onMemoryWarning(listener: (level?: unknown) => void): void {
    this.memoryListeners.add(listener);
  }

  offMemoryWarning(listener: (level?: unknown) => void): void {
    this.offCalls.push('offMemoryWarning');
    if (this.offError?.name === 'offMemoryWarning') throw this.offError.error;
    this.memoryListeners.delete(listener);
  }

  onBack(listener: AndroidWebViewBackListener): void {
    this.backListeners.add(listener);
  }

  offBack(listener: AndroidWebViewBackListener): void {
    this.offCalls.push('offBack');
    if (this.offError?.name === 'offBack') throw this.offError.error;
    this.backListeners.delete(listener);
  }

  exitApp(): void {
    this.exitAppCalls += 1;
    if (this.exitAppError !== null) throw this.exitAppError;
  }

  storageGet(key: string): string | null {
    if (this.storageGetError !== null) throw this.storageGetError;
    if (this.storageGetRawOverride !== undefined) return this.storageGetRawOverride as string | null;
    return this.storage.has(key) ? (this.storage.get(key) ?? null) : null;
  }

  storageSet(key: string, value: string): void {
    if (this.storageSetError !== null) throw this.storageSetError;
    this.storage.set(key, value);
  }

  storageRemove(key: string): void {
    if (this.storageRemoveError !== null) throw this.storageRemoveError;
    this.storage.delete(key);
  }

  storageKeys(): readonly string[] {
    if (this.storageKeysError !== null) throw this.storageKeysError;
    if (this.storageKeysResult !== undefined) return this.storageKeysResult as readonly string[];
    return [...this.storage.keys()];
  }

  getUserDataPath(): string {
    this.userDataPathCalls += 1;
    if (this.userDataPathError !== null) throw this.userDataPathError;
    return this.userDataPath;
  }

  readFile(path: string, scope: 'package' | 'user'): AndroidWebViewFileDataLike {
    this.readFileCalls.push({ path, scope });
    if (this.readFileError !== null) throw this.readFileError;
    if (this.readFileOverride !== undefined) return this.readFileOverride as AndroidWebViewFileDataLike;
    const map = scope === 'package' ? this.packageFiles : this.userFiles;
    const data = map.get(path);
    if (data === undefined) {
      throw Object.assign(new Error('not found: ' + path), { code: 'NOT_FOUND' });
    }
    return this.readFileReturnRaw ? data : toBase64(data);
  }

  writeFile(path: string, data: string): void {
    this.writeFileCalls.push({ path, base64: data });
    if (this.writeFileError !== null) throw this.writeFileError;
    this.userFiles.set(path, fromBase64(data));
  }

  deleteFile(path: string): void {
    this.deleteFileCalls.push(path);
    if (this.deleteFileError !== null) throw this.deleteFileError;
    if (!this.userFiles.has(path)) {
      throw Object.assign(new Error('not found: ' + path), { code: 'NOT_FOUND' });
    }
    this.userFiles.delete(path);
  }

  fileExists(path: string, scope?: 'package' | 'user'): boolean {
    this.fileExistsCalls.push({ path, scope });
    if (this.fileExistsError !== null) throw this.fileExistsError;
    if (this.fileExistsOverride !== undefined) return this.fileExistsOverride as boolean;
    const map = scope === 'package' ? this.packageFiles : this.userFiles;
    return map.has(path);
  }

  stat(path: string, scope?: 'package' | 'user'): AndroidWebViewStatLike | null {
    this.statCalls.push({ path, scope });
    if (this.statError !== null) throw this.statError;
    if (this.statOverride !== undefined) return this.statOverride as AndroidWebViewStatLike | null;
    const map = scope === 'package' ? this.packageFiles : this.userFiles;
    const data = map.get(path);
    return data === undefined ? null : { size: data.byteLength, exists: true, isDirectory: false };
  }

  getQuota(): AndroidWebViewQuotaLike {
    this.quotaCalls += 1;
    if (this.quotaError !== null) throw this.quotaError;
    return this.quota as AndroidWebViewQuotaLike;
  }

  request(
    url: string,
    init: AndroidWebViewHttpInitLike,
  ): AndroidWebViewHttpResponseLike | PromiseLike<AndroidWebViewHttpResponseLike> {
    this.requestCalls.push({ url, init });
    return this.requestHandler(url, init) as
      | AndroidWebViewHttpResponseLike
      | PromiseLike<AndroidWebViewHttpResponseLike>;
  }

  emitResume(): void {
    for (const listener of [...this.resumeListeners]) listener();
  }

  emitPause(): void {
    for (const listener of [...this.pauseListeners]) listener();
  }

  emitResize(): void {
    for (const listener of [...this.resizeListeners]) listener();
  }

  emitMemoryWarning(level?: unknown): void {
    for (const listener of [...this.memoryListeners]) listener(level);
  }

  emitBack(): boolean {
    let handled = false;
    for (const listener of [...this.backListeners]) {
      if (listener() === true) handled = true;
    }
    return handled;
  }
}

// ── Fake 音频 ─────────────────────────────────────────────────────

class FakeStream implements AndroidWebViewAudioStreamLike {
  playCalls: string[] = [];
  pauseCalls = 0;
  stopCalls = 0;
  disposeCalls = 0;
  volumeCalls: number[] = [];
  loopCalls: boolean[] = [];
  playResult: unknown = undefined;
  playError: Error | null = null;
  pauseError: Error | null = null;
  stopError: Error | null = null;
  disposeError: Error | null = null;
  onErrorCalls = 0;
  offErrorCalls = 0;
  readonly errorListeners = new Set<(error: unknown) => void>();

  play(src: string): unknown {
    this.playCalls.push(src);
    if (this.playError !== null) throw this.playError;
    return this.playResult;
  }

  pause(): void {
    this.pauseCalls += 1;
    if (this.pauseError !== null) throw this.pauseError;
  }

  stop(): void {
    this.stopCalls += 1;
    if (this.stopError !== null) throw this.stopError;
  }

  setVolume(volume: number): void {
    this.volumeCalls.push(volume);
  }

  setLoop(loop: boolean): void {
    this.loopCalls.push(loop);
  }

  dispose(): void {
    this.disposeCalls += 1;
    if (this.disposeError !== null) throw this.disposeError;
  }

  onError(listener: (error: unknown) => void): void {
    this.onErrorCalls += 1;
    this.errorListeners.add(listener);
  }

  offError(listener: (error: unknown) => void): void {
    this.offErrorCalls += 1;
    this.errorListeners.delete(listener);
  }

  emitError(error: unknown): void {
    for (const listener of [...this.errorListeners]) listener(error);
  }
}

class FakeBufferPlayer implements AndroidWebViewAudioBufferLike {
  played: AudioBufferLike[] = [];
  stopCalls = 0;
  disposeCalls = 0;
  volumeCalls: number[] = [];
  loopCalls: boolean[] = [];
  playError: Error | null = null;
  stopError: Error | null = null;
  disposeError: Error | null = null;

  play(buffer: AudioBufferLike): void {
    this.played.push(buffer);
    if (this.playError !== null) throw this.playError;
  }

  stop(): void {
    this.stopCalls += 1;
    if (this.stopError !== null) throw this.stopError;
  }

  setVolume(volume: number): void {
    this.volumeCalls.push(volume);
  }

  setLoop(loop: boolean): void {
    this.loopCalls.push(loop);
  }

  dispose(): void {
    this.disposeCalls += 1;
    if (this.disposeError !== null) throw this.disposeError;
  }
}

class FakePageAudio implements AndroidWebViewPageAudioLike {
  readonly createdStreams: FakeStream[] = [];
  readonly createdBuffers: FakeBufferPlayer[] = [];
  streamError: Error | null = null;
  bufferError: Error | null = null;
  streamFactoryOverride: unknown = undefined;
  bufferFactoryOverride: unknown = undefined;
  readonly decodeCalls: ArrayBuffer[] = [];
  decodeResult: unknown = {
    sampleRate: 44100,
    numberOfChannels: 2,
    duration: 0.5,
    length: 22050,
  };
  decodeError: Error | null = null;
  decodeMode: 'sync' | 'promise' | 'throw' = 'sync';
  webAudio?: boolean = true;
  maxConcurrentVoices?: number;
  closeCalls = 0;
  closeError: Error | null = null;
  closeResult: unknown = undefined;

  createStreamPlayer(): AndroidWebViewAudioStreamLike {
    if (this.streamError !== null) throw this.streamError;
    if (this.streamFactoryOverride !== undefined) {
      return this.streamFactoryOverride as AndroidWebViewAudioStreamLike;
    }
    const stream = new FakeStream();
    this.createdStreams.push(stream);
    return stream;
  }

  createBufferPlayer(): AndroidWebViewAudioBufferLike {
    if (this.bufferError !== null) throw this.bufferError;
    if (this.bufferFactoryOverride !== undefined) {
      return this.bufferFactoryOverride as AndroidWebViewAudioBufferLike;
    }
    const player = new FakeBufferPlayer();
    this.createdBuffers.push(player);
    return player;
  }

  decodeAudioData(data: ArrayBuffer): AudioBufferLike | PromiseLike<AudioBufferLike> {
    this.decodeCalls.push(data);
    if (this.decodeMode === 'throw') throw this.decodeError ?? new Error('decode failed');
    const result = this.decodeResult as AudioBufferLike;
    if (this.decodeMode === 'promise') {
      if (this.decodeError !== null) return Promise.reject(this.decodeError);
      return Promise.resolve(result);
    }
    if (this.decodeError !== null) throw this.decodeError;
    return result;
  }

  close(): unknown {
    this.closeCalls += 1;
    if (this.closeError !== null) throw this.closeError;
    return this.closeResult;
  }
}

// ── Fake 页面运行时 ───────────────────────────────────────────────

class FakePage implements AndroidWebViewPageLike {
  screenCanvas = new FakeCanvas();
  screenCanvasCalls = 0;
  screenCanvasError: Error | null = null;
  readonly offscreenCanvases: FakeCanvas[] = [];
  createCanvasCalls: Array<{ width: number; height: number }> = [];
  createCanvasError: Error | null = null;
  imageCreateCalls = 0;
  imageCreateError: Error | null = null;

  gpuCalls = 0;
  gpuError: Error | null = null;
  gpu: unknown = { tag: 'gpu-entry' };

  pageScreenInfoCalls = 0;
  pageScreenInfoError: Error | null = null;
  pageScreenInfo: AndroidWebViewScreenInfoLike | null = {
    width: 400,
    height: 800,
    dpr: 2,
    insets: { top: 20, right: 0, bottom: 10, left: 0 },
  };

  readonly rafQueue = new Map<number, (timeMs?: number) => void>();
  readonly rafCancelled: number[] = [];
  rafCalls = 0;
  rafError: Error | null = null;
  rafReturnOverride: unknown = undefined;
  private rafNextId = 1;

  nowCalls = 0;
  nowValue: unknown = 1234.5;

  readonly target = new FakeEventTarget();
  maxTouchPoints?: number = 5;
  supportsTouch?: boolean = true;
  inputTarget?: AndroidWebViewEventTargetLike | null;

  readonly httpCalls: Array<{ url: string; init: AndroidWebViewHttpInitLike }> = [];
  httpHandler: (url: string, init: AndroidWebViewHttpInitLike) => unknown = () => ({
    status: 200,
    text: () => 'page-ok',
  });

  audio: AndroidWebViewPageAudioLike | null | undefined = new FakePageAudio();
  workerCalls = 0;
  createWorker?: (scriptUrl: string) => unknown;

  getScreenCanvas(): AndroidWebViewCanvasLike | null {
    this.screenCanvasCalls += 1;
    if (this.screenCanvasError !== null) throw this.screenCanvasError;
    return this.screenCanvas;
  }

  createCanvas(width: number, height: number): AndroidWebViewCanvasLike | null {
    this.createCanvasCalls.push({ width, height });
    if (this.createCanvasError !== null) throw this.createCanvasError;
    const canvas = new FakeCanvas();
    canvas.width = width;
    canvas.height = height;
    this.offscreenCanvases.push(canvas);
    return canvas;
  }

  createImage(): FakeImage | null {
    this.imageCreateCalls += 1;
    if (this.imageCreateError !== null) throw this.imageCreateError;
    return new FakeImage();
  }

  getGPU(): unknown {
    this.gpuCalls += 1;
    if (this.gpuError !== null) throw this.gpuError;
    return this.gpu;
  }

  getScreenInfo(): AndroidWebViewScreenInfoLike {
    this.pageScreenInfoCalls += 1;
    if (this.pageScreenInfoError !== null) throw this.pageScreenInfoError;
    return this.pageScreenInfo ?? {};
  }

  requestAnimationFrame(callback: (timeMs?: number) => void): number {
    this.rafCalls += 1;
    if (this.rafError !== null) throw this.rafError;
    if (this.rafReturnOverride !== undefined) return this.rafReturnOverride as number;
    const id = this.rafNextId;
    this.rafNextId += 1;
    this.rafQueue.set(id, callback);
    return id;
  }

  cancelAnimationFrame(id: number): void {
    this.rafCancelled.push(id);
    this.rafQueue.delete(id);
  }

  now(): number {
    this.nowCalls += 1;
    return this.nowValue as number;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.target.addEventListener(type, listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.target.removeEventListener(type, listener);
  }

  httpRequest(
    url: string,
    init: AndroidWebViewHttpInitLike,
  ): AndroidWebViewHttpResponseLike | PromiseLike<AndroidWebViewHttpResponseLike> {
    this.httpCalls.push({ url, init });
    return this.httpHandler(url, init) as
      | AndroidWebViewHttpResponseLike
      | PromiseLike<AndroidWebViewHttpResponseLike>;
  }

  fireFrame(timeMs?: number): number {
    const callbacks = [...this.rafQueue.values()];
    this.rafQueue.clear();
    let executed = 0;
    for (const callback of callbacks) {
      callback(timeMs);
      executed += 1;
    }
    return executed;
  }
}

function makeHarness(options: AndroidWebViewPlatformOptions = {}): {
  readonly bridge: FakeBridge;
  readonly page: FakePage;
  readonly platform: AndroidWebViewPlatform;
} {
  const bridge = new FakeBridge();
  const page = new FakePage();
  const platform = createAndroidWebViewPlatform({ bridge, page }, options);
  return { bridge, page, platform };
}

// ──────────────────────────────────────────────────────────────────
// 构造、能力与选项
// ──────────────────────────────────────────────────────────────────

describe('AndroidWebViewPlatform 构造、能力与选项', () => {
  test('平台类型 / info / 子平台组合完整', () => {
    const { platform, bridge, page } = makeHarness();
    expect(platform).toBeInstanceOf(AndroidWebViewPlatform);
    expect(platform.type).toBe('android-webview');
    expect(platform.info).toEqual({ name: 'android-webview', headless: false });
    expect(platform.disposed).toBe(false);
    expect(platform.graphics).toBeInstanceOf(AndroidWebViewGraphicsPlatform);
    expect(platform.frame).toBeInstanceOf(AndroidWebViewFramePlatform);
    expect(platform.lifecycle).toBeInstanceOf(AndroidWebViewLifecyclePlatform);
    expect(platform.storage).toBeInstanceOf(AndroidWebViewStoragePlatform);
    expect(platform.fs).toBeInstanceOf(AndroidWebViewFilePlatform);
    expect(platform.net).toBeInstanceOf(AndroidWebViewNetworkPlatform);
    expect(platform.input).toBeInstanceOf(AndroidWebViewInputPlatform);
    expect(platform.audio).toBeInstanceOf(AndroidWebViewAudioPlatform);
    expect(platform.clock).toBeDefined();
    expect(bridge.userDataPathCalls).toBe(1);
    expect(page.screenCanvasCalls).toBe(0);
  });

  test('完整注入 runtime 时能力如实为 true；subpackages / 精确内存恒 false', () => {
    const { platform, page } = makeHarness();
    expect(platform.capabilities).toEqual({
      packageFiles: true,
      userFileSystem: true,
      persistentStorage: true,
      network: true,
      subpackages: false,
      worker: false,
      accurateProcessMemory: false,
      accurateGpuMemory: false,
    });
    expect(Object.isFrozen(platform.capabilities)).toBe(true);

    page.createWorker = () => ({});
    const withWorker = createAndroidWebViewPlatform({ bridge: new FakeBridge(), page });
    expect(withWorker.capabilities.worker).toBe(true);
  });

  test('空 runtime：全部平台能力 false，构造不产生副作用；各入口如实不可用', async () => {
    const platform = createAndroidWebViewPlatform({});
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
    expect(platform.fs.userDataPath).toBe('');
    expect(platform.audio.capabilities).toEqual({
      streamPlayback: false,
      bufferPlayback: false,
      decode: false,
      webAudio: false,
      maxConcurrentVoices: 0,
    });
    expect(platform.audio.maxConcurrentVoices).toBe(0);
    expect(platform.input.capabilities).toEqual({
      pointer: false,
      touch: false,
      keyboard: false,
      wheel: false,
      multiTouch: false,
    });

    expect(captureError(() => platform.graphics.getScreenCanvas()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.graphics.getScreenInfo()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.graphics.createCanvas(10, 10)).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.graphics.createImage()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(platform.graphics.probeGPU()).toBeNull();
    expect(captureError(() => platform.frame.requestFrame(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.lifecycle.onShow(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.lifecycle.onHide(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.lifecycle.onResize(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.lifecycle.onBack(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.lifecycle.exitApp()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.input.onInput(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.audio.createStreamPlayer()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => platform.audio.createBufferPlayer()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect((await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(4)))).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
    expect((await captureRejection(platform.storage.get('k'))).code).toBe('CAPABILITY_UNAVAILABLE');
    expect((await captureRejection(platform.fs.readPackageFile('a'))).code).toBe('CAPABILITY_UNAVAILABLE');
    expect((await captureRejection(platform.fs.readUserFile('a'))).code).toBe('CAPABILITY_UNAVAILABLE');
    expect((await captureRejection(platform.net.request({ url: 'https://example.test' }))).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
  });

  test('构造校验：runtime / bridge / page / 方法字段 / 属性非法均抛 INVALID_ARGUMENT 带 path 与 hint', () => {
    for (const bad of [null, undefined, 1, 'x', [], true]) {
      const err = captureError(() => createAndroidWebViewPlatform(bad as unknown as AndroidWebViewRuntime));
      expect(err.code).toBe('INVALID_ARGUMENT');
      expect(err.details?.path).toBe('runtime');
      expect(err.hint).toBeDefined();
    }

    const cases: Array<[Record<string, unknown>, string]> = [
      [{ bridge: [] }, 'runtime.bridge'],
      [{ bridge: 'x' }, 'runtime.bridge'],
      [{ page: 1 }, 'runtime.page'],
      [{ bridge: { getScreenInfo: 'nope' } }, 'runtime.bridge.getScreenInfo'],
      [{ bridge: { readFile: 42 } }, 'runtime.bridge.readFile'],
      [{ bridge: { onBack: true } }, 'runtime.bridge.onBack'],
      [{ page: { getScreenCanvas: 'x' } }, 'runtime.page.getScreenCanvas'],
      [{ page: { requestAnimationFrame: 3 } }, 'runtime.page.requestAnimationFrame'],
      [{ page: { httpRequest: {} } }, 'runtime.page.httpRequest'],
      [{ page: { audio: [] } }, 'runtime.page.audio'],
      [{ page: { audio: 'x' } }, 'runtime.page.audio'],
      [{ page: { audio: { createStreamPlayer: 'x' } } }, 'runtime.page.audio.createStreamPlayer'],
      [{ page: { audio: { decodeAudioData: 1 } } }, 'runtime.page.audio.decodeAudioData'],
      [{ page: { audio: { webAudio: 'yes' } } }, 'runtime.page.audio.webAudio'],
      [{ page: { audio: { maxConcurrentVoices: 0 } } }, 'runtime.page.audio.maxConcurrentVoices'],
      [{ page: { audio: { maxConcurrentVoices: 1.5 } } }, 'runtime.page.audio.maxConcurrentVoices'],
      [{ page: { inputTarget: 'x' } }, 'runtime.page.inputTarget'],
      [{ page: { inputTarget: { addEventListener: () => {} } } }, 'runtime.page.inputTarget'],
      [{ page: { maxTouchPoints: -1 } }, 'runtime.page.maxTouchPoints'],
      [{ page: { maxTouchPoints: 1.5 } }, 'runtime.page.maxTouchPoints'],
      [{ page: { supportsTouch: 'yes' } }, 'runtime.page.supportsTouch'],
    ];
    for (const [runtime, path] of cases) {
      const err = captureError(() =>
        createAndroidWebViewPlatform(runtime as unknown as AndroidWebViewRuntime),
      );
      expect(err.code).toBe('INVALID_ARGUMENT');
      expect(err.details?.path).toBe(path);
    }

    const bridge = new FakeBridge();
    const page = new FakePage();
    for (const badOptions of [null, [], 'x', 3]) {
      const err = captureError(() =>
        createAndroidWebViewPlatform(
          { bridge, page },
          badOptions as unknown as AndroidWebViewPlatformOptions,
        ),
      );
      expect(err.code).toBe('INVALID_ARGUMENT');
      expect(err.details?.path).toBe('options');
    }
    for (const badVoices of [0, -1, 1.5, Number.NaN, '8']) {
      const err = captureError(() =>
        createAndroidWebViewPlatform(
          { bridge, page },
          { maxConcurrentVoices: badVoices as number },
        ),
      );
      expect(err.code).toBe('INVALID_ARGUMENT');
      expect(err.details?.path).toBe('options.maxConcurrentVoices');
    }
  });

  test('runtime 方法抛错在调用时包装为 INTERNAL 并保留 cause', () => {
    const bridge = new FakeBridge();
    const page = new FakePage();
    const boom = new Error('bridge boom');
    bridge.screenInfoError = boom;
    page.pageScreenInfoError = new Error('page screen boom');
    const platform = createAndroidWebViewPlatform({ bridge, page });
    const err = captureError(() => platform.graphics.getScreenInfo());
    expect(err.code).toBe('INTERNAL');
    // bridge 失败后尝试 page 回退也失败：抛出回退提供者的错误（两者都保留在测试夹具状态中）。
    expect(err.cause).toBe(page.pageScreenInfoError);
    expect(boom).toBeInstanceOf(Error);
    expect(err.details?.operation).toBe('page.getScreenInfo');
  });

  test('构造选项 maxConcurrentVoices 校验与覆盖；缓冲不可用时恒为 0', () => {
    const bridge = new FakeBridge();
    const page = new FakePage();
    page.audio = new FakePageAudio();
    const defaultPlatform = createAndroidWebViewPlatform({ bridge, page });
    expect(defaultPlatform.audio.maxConcurrentVoices).toBe(
      DEFAULT_ANDROID_WEBVIEW_MAX_CONCURRENT_VOICES,
    );
    expect(defaultPlatform.audio.maxConcurrentVoices).toBe(16);

    const overridden = createAndroidWebViewPlatform({ bridge, page }, { maxConcurrentVoices: 6 });
    expect(overridden.audio.capabilities.maxConcurrentVoices).toBe(6);
    expect(overridden.audio.maxConcurrentVoices).toBe(6);

    const pageAudioOnlyStream = new FakePage();
    pageAudioOnlyStream.audio = {
      createStreamPlayer: () => new FakeStream(),
      maxConcurrentVoices: 12,
    };
    const streamOnly = createAndroidWebViewPlatform({ bridge, page: pageAudioOnlyStream });
    expect(streamOnly.audio.capabilities.streamPlayback).toBe(true);
    expect(streamOnly.audio.capabilities.bufferPlayback).toBe(false);
    expect(streamOnly.audio.capabilities.webAudio).toBe(false);
    expect(streamOnly.audio.maxConcurrentVoices).toBe(0);
  });
});

// ──────────────────────────────────────────────────────────────────
// 图形
// ──────────────────────────────────────────────────────────────────

describe('AndroidWebViewGraphicsPlatform', () => {
  test('getScreenCanvas 首次调用缓存唯一上屏 Canvas；离屏 createCanvas 不缓存', () => {
    const { platform, page } = makeHarness();
    const screen1 = platform.graphics.getScreenCanvas();
    const screen2 = platform.graphics.getScreenCanvas();
    expect(screen1).toBe(page.screenCanvas);
    expect(screen2).toBe(screen1);
    expect(page.screenCanvasCalls).toBe(1);

    const off1 = platform.graphics.createCanvas(64, 32);
    const off2 = platform.graphics.createCanvas(16, 16);
    expect(off1).not.toBe(off2);
    expect(off1).not.toBe(screen1);
    expect(off1.width).toBe(64);
    expect(off1.height).toBe(32);
    expect(off2.width).toBe(16);
    expect(page.offscreenCanvases).toHaveLength(2);
    expect(page.createCanvasCalls).toEqual([
      { width: 64, height: 32 },
      { width: 16, height: 16 },
    ]);
    expect(platform.graphics.getScreenCanvas()).toBe(screen1);
    expect(page.screenCanvasCalls).toBe(1);
  });

  test('Canvas / Image / ScreenInfo 参数校验与错误映射', () => {
    const { platform, page } = makeHarness();
    const invalidSizes: Array<[number, number]> = [
      [0, 10],
      [10, 0],
      [-1, 10],
      [Number.NaN, 10],
      [10, Number.POSITIVE_INFINITY],
    ];
    for (const [w, h] of invalidSizes) {
      const err = captureError(() => platform.graphics.createCanvas(w, h));
      expect(err.code).toBe('INVALID_ARGUMENT');
    }
    page.screenCanvasError = new Error('canvas boom');
    const canvasErr = captureError(() => platform.graphics.getScreenCanvas());
    expect(canvasErr.code).toBe('INTERNAL');
    expect(canvasErr.cause).toBe(page.screenCanvasError);

    page.createCanvasError = new Error('create boom');
    const createErr = captureError(() => platform.graphics.createCanvas(10, 10));
    expect(createErr.code).toBe('INTERNAL');
    expect(createErr.cause).toBe(page.createCanvasError);

    page.screenCanvas = null as unknown as FakeCanvas;
    const platform2 = createAndroidWebViewPlatform({ bridge: new FakeBridge(), page });
    const nullErr = captureError(() => platform2.graphics.getScreenCanvas());
    expect(nullErr.code).toBe('INTERNAL');

    const image = platform.graphics.createImage();
    expect(image.src).toBe('');
    expect(page.imageCreateCalls).toBe(1);
    page.createImage = () => ({}) as never;
    const badImage = captureError(() => platform.graphics.createImage());
    expect(badImage.code).toBe('INTERNAL');

    const minimalPage: AndroidWebViewPageLike = {
      getScreenCanvas: () => null,
      createCanvas: () => null,
      createImage: () => null,
    };
    const minimal = createAndroidWebViewPlatform({ page: minimalPage });
    expect(captureError(() => minimal.graphics.getScreenCanvas()).code).toBe('INTERNAL');
    expect(captureError(() => minimal.graphics.createCanvas(4, 4)).code).toBe('INTERNAL');
    expect(captureError(() => minimal.graphics.createImage()).code).toBe('INTERNAL');
  });

  test('getScreenInfo 优先 bridge.getScreenInfo，映射 safeArea / dpr / orientation', () => {
    const { platform, bridge, page } = makeHarness();
    const info = platform.graphics.getScreenInfo();
    expect(info).toEqual({
      width: 390,
      height: 844,
      dpr: 3,
      orientation: 'portrait',
      safeArea: { top: 44, right: 0, bottom: 34, left: 0 },
    });
    expect(bridge.screenInfoCalls).toBe(1);
    expect(page.pageScreenInfoCalls).toBe(0);
  });

  test('getScreenInfo 回退 page.getScreenInfo（insets 别名）与缺失 / 非法提供者错误', () => {
    const bridge = new FakeBridge();
    const page = new FakePage();
    const platform = createAndroidWebViewPlatform({ page });
    const info = platform.graphics.getScreenInfo();
    expect(info).toEqual({
      width: 400,
      height: 800,
      dpr: 2,
      orientation: 'portrait',
      safeArea: { top: 20, right: 0, bottom: 10, left: 0 },
    });
    expect(page.pageScreenInfoCalls).toBe(1);

    bridge.screenInfoError = new Error('bridge failed');
    const fallback = createAndroidWebViewPlatform({ bridge, page });
    expect(fallback.graphics.getScreenInfo().width).toBe(400);
    expect(page.pageScreenInfoCalls).toBe(2);

    bridge.screenInfoError = new Error('bridge failed');
    page.pageScreenInfoError = new Error('page failed');
    const bothFail = createAndroidWebViewPlatform({ bridge, page });
    const failErr = captureError(() => bothFail.graphics.getScreenInfo());
    expect(failErr.code).toBe('INTERNAL');
    expect(failErr.cause).toBe(page.pageScreenInfoError);

    const emptyBridge = new FakeBridge();
    // 仅 bridge 提供者（无 page 回退）：缺少正尺寸时如实映射为 0，不编造。
    const emptyInfo = createAndroidWebViewPlatform({ bridge: emptyBridge });
    emptyBridge.screenInfo = {};
    const mappedEmpty = emptyInfo.graphics.getScreenInfo();
    expect(mappedEmpty).toEqual({
      width: 0,
      height: 0,
      dpr: 1,
      orientation: 'portrait',
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    });

    emptyBridge.screenInfo = 'bad' as unknown as AndroidWebViewScreenInfoLike;
    const invalidErr = captureError(() => emptyInfo.graphics.getScreenInfo());
    expect(invalidErr.code).toBe('INTERNAL');
  });

  test('mapAndroidWebViewScreenInfo：safeArea 优先、insets 回退、clamp、orientation 推导', () => {
    const mapped = mapAndroidWebViewScreenInfo({
      width: 800,
      height: 400,
      dpr: 2.5,
      orientation: 'landscapeLeft',
      safeArea: { top: 999, right: -5, bottom: 12, left: 30 },
      insets: { top: 1, right: 2, bottom: 3, left: 4 },
    });
    expect(mapped.width).toBe(800);
    expect(mapped.height).toBe(400);
    expect(mapped.dpr).toBe(2.5);
    expect(mapped.orientation).toBe('landscape');
    expect(mapped.safeArea).toEqual({ top: 400, right: 0, bottom: 12, left: 30 });

    const withInsets = mapAndroidWebViewScreenInfo({
      width: 300,
      height: 600,
      dpr: Number.NaN,
      insets: { top: 10, right: 20, bottom: 30, left: 40 },
    });
    expect(withInsets.dpr).toBe(1);
    expect(withInsets.orientation).toBe('portrait');
    expect(withInsets.safeArea).toEqual({ top: 10, right: 20, bottom: 30, left: 40 });

    const derivedLandscape = mapAndroidWebViewScreenInfo({ width: 500, height: 300 });
    expect(derivedLandscape.orientation).toBe('landscape');
    expect(derivedLandscape.dpr).toBe(1);

    const explicitPortrait = mapAndroidWebViewScreenInfo({
      width: 500,
      height: 300,
      orientation: 'portrait',
    });
    expect(explicitPortrait.orientation).toBe('portrait');

    const invalid = mapAndroidWebViewScreenInfo({
      width: -10,
      height: Number.POSITIVE_INFINITY,
      dpr: 0,
      safeArea: { top: 'x', right: null } as unknown as AndroidWebViewScreenInfoLike['safeArea'],
    });
    expect(invalid.width).toBe(0);
    expect(invalid.height).toBe(0);
    expect(invalid.dpr).toBe(1);
    expect(invalid.safeArea).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
  });

  test('resolveAndroidWebViewScreenInfo 无提供者抛 CAPABILITY_UNAVAILABLE', () => {
    const err = captureError(() => resolveAndroidWebViewScreenInfo({}));
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.details?.capability).toBe('graphics.screenInfo');
  });

  test('WebGL2 上下文：raw 返回、同 kind 缓存、同 Canvas 不同 kind 互斥且不调用 getContext', () => {
    const { platform, page } = makeHarness();
    const canvas = platform.graphics.getScreenCanvas() as FakeCanvas;
    const options = { alpha: false, antialias: true };
    const first = platform.graphics.createGraphicsContext(canvas, 'webgl2', options);
    expect(first).toEqual({ kind: 'webgl2', raw: { tag: 'webgl2-raw' } });
    expect(canvas.contextCalls).toEqual([{ contextId: 'webgl2', options }]);

    const second = platform.graphics.createGraphicsContext(canvas, 'webgl2');
    expect(second).toBe(first);
    expect(canvas.contextCalls).toHaveLength(1);

    const webgpu = platform.graphics.createGraphicsContext(canvas, 'webgpu');
    expect(webgpu).toBeNull();
    expect(canvas.contextCalls).toHaveLength(1);
    expect(page.gpuCalls).toBe(0);
  });

  test('WebGPU 上下文：无 page GPU 入口返回 null 且不触碰 Canvas；可用时返回 raw 不 configure', () => {
    const { platform, page } = makeHarness();
    const canvas = platform.graphics.getScreenCanvas() as FakeCanvas;
    page.gpu = null;
    expect(platform.graphics.probeGPU()).toBeNull();
    expect(platform.graphics.createGraphicsContext(canvas, 'webgpu')).toBeNull();
    expect(canvas.contextCalls).toHaveLength(0);

    page.gpu = { tag: 'gpu-entry' };
    expect(platform.graphics.probeGPU()).toEqual({ raw: page.gpu });
    const gpuCtx = platform.graphics.createGraphicsContext(canvas, 'webgpu');
    expect(gpuCtx).toEqual({ kind: 'webgpu', raw: { tag: 'webgpu-raw' } });
    expect(canvas.contextCalls).toEqual([{ contextId: 'webgpu', options: undefined }]);
    // probeGPU + createGraphicsContext 的前置入口检查各调用一次（含此前 gpu=null 时的 2 次）。
    expect(page.gpuCalls).toBe(4);

    // 同一 Canvas 已锁定 webgpu：再请求 webgl2 返回 null 且不触碰 getContext。
    expect(platform.graphics.createGraphicsContext(canvas, 'webgl2')).toBeNull();
    expect(canvas.contextCalls).toHaveLength(1);

    // 不自动降级：webgpu getContext 返回 null 时不尝试 webgl2。
    const canvas2 = new FakeCanvas();
    canvas2.contexts['webgpu'] = null;
    const gpu2 = platform.graphics.createGraphicsContext(canvas2, 'webgpu');
    expect(gpu2).toBeNull();
    expect(canvas2.contextCalls.map((c) => c.contextId)).toEqual(['webgpu']);
  });

  test('WebGL2 创建失败不锁定 Canvas，可重试；getContext 抛错包装 INTERNAL', () => {
    const { platform } = makeHarness();
    const canvas = new FakeCanvas();
    canvas.contexts['webgl2'] = null;
    expect(platform.graphics.createGraphicsContext(canvas, 'webgl2')).toBeNull();
    expect(canvas.contextCalls).toHaveLength(1);

    canvas.contexts['webgl2'] = { tag: 'gl-retry' };
    const retried = platform.graphics.createGraphicsContext(canvas, 'webgl2');
    expect(retried).toEqual({ kind: 'webgl2', raw: { tag: 'gl-retry' } });
    expect(canvas.contextCalls).toHaveLength(2);

    const failing = new FakeCanvas();
    failing.getContextError = new Error('gl boom');
    const err = captureError(() => platform.graphics.createGraphicsContext(failing, 'webgl2'));
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBe(failing.getContextError);

    const gpuFailing = new FakeCanvas();
    gpuFailing.getContextError = new Error('gpu boom');
    const gpuErr = captureError(() => platform.graphics.createGraphicsContext(gpuFailing, 'webgpu'));
    expect(gpuErr.code).toBe('INTERNAL');
    expect(gpuErr.cause).toBe(gpuFailing.getContextError);

    const invalidCanvas = captureError(() =>
      platform.graphics.createGraphicsContext({} as AndroidWebViewCanvasLike, 'webgl2'),
    );
    expect(invalidCanvas.code).toBe('INVALID_ARGUMENT');
    const invalidOptions = captureError(() =>
      platform.graphics.createGraphicsContext(new FakeCanvas(), 'webgl2', [] as never),
    );
    expect(invalidOptions.code).toBe('INVALID_ARGUMENT');

    const gpuError = new Error('gpu probe boom');
    const page = new FakePage();
    page.gpuError = gpuError;
    const platform2 = createAndroidWebViewPlatform({ page });
    const probeErr = captureError(() => platform2.graphics.probeGPU());
    expect(probeErr.code).toBe('INTERNAL');
    expect(probeErr.cause).toBe(gpuError);
    const createGpuErr = captureError(() =>
      platform2.graphics.createGraphicsContext(new FakeCanvas(), 'webgpu'),
    );
    expect(createGpuErr.code).toBe('INTERNAL');
    expect(createGpuErr.cause).toBe(gpuError);
  });

  test('非对象 raw 上下文返回 INTERNAL', () => {
    const { platform } = makeHarness();
    const canvas = new FakeCanvas();
    canvas.contexts['webgl2'] = 123;
    const err = captureError(() => platform.graphics.createGraphicsContext(canvas, 'webgl2'));
    expect(err.code).toBe('INTERNAL');
  });
});

// ──────────────────────────────────────────────────────────────────
// 帧与时钟
// ──────────────────────────────────────────────────────────────────

describe('AndroidWebViewFramePlatform / AndroidWebViewClock', () => {
  test('requestFrame 映射页面 rAF，时间戳来自回调或时钟，取消后不再触发', () => {
    const { platform, page } = makeHarness();
    const seen: number[] = [];
    const id = platform.frame.requestFrame((timeMs) => seen.push(timeMs));
    expect(id).toBe(1);
    expect(platform.frame.pendingCount).toBe(1);
    page.fireFrame(500);
    expect(seen).toEqual([500]);
    expect(platform.frame.pendingCount).toBe(0);

    let secondId = 0;
    secondId = platform.frame.requestFrame((timeMs) => seen.push(timeMs));
    page.rafQueue.set(secondId, (t) => {
      seen.push(t ?? -1);
    });
    platform.frame.cancelFrame(secondId);
    expect(page.rafCancelled).toContain(secondId);
    expect(platform.frame.pendingCount).toBe(0);
    // 宿主即使仍回调已取消帧，适配器也不再投递。
    page.fireFrame(900);
    expect(seen).toEqual([500]);

    // rAF 不传有限时间戳时回退注入时钟。
    const id3 = platform.frame.requestFrame((timeMs) => seen.push(timeMs));
    const cb = page.rafQueue.get(id3);
    cb?.(undefined);
    expect(seen[seen.length - 1]).toBe(1234.5);

    // rAF 不传时间戳且页面未提供 cancel 时仍可本地取消。
    const cancelLessPage = new FakePage();
    removeMethod(cancelLessPage, 'cancelAnimationFrame');
    const cancelLess = createAndroidWebViewPlatform({ page: cancelLessPage });
    let called = false;
    const cid = cancelLess.frame.requestFrame(() => {
      called = true;
    });
    cancelLess.frame.cancelFrame(cid);
    cancelLessPage.fireFrame(100);
    expect(called).toBe(false);
  });

  test('帧回调校验、回调异常传播、宿主 rAF 异常与非法句柄映射', () => {
    const { platform, page } = makeHarness();
    const invalid = captureError(() => platform.frame.requestFrame('x' as never));
    expect(invalid.code).toBe('INVALID_ARGUMENT');

    const boom = new Error('callback boom');
    platform.frame.requestFrame(() => {
      throw boom;
    });
    let caught: unknown = null;
    try {
      page.fireFrame(10);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(boom);
    expect(platform.frame.pendingCount).toBe(0);

    const rafError = new Error('raf boom');
    page.rafError = rafError;
    const wrapped = captureError(() => platform.frame.requestFrame(() => {}));
    expect(wrapped.code).toBe('INTERNAL');
    expect(wrapped.cause).toBe(rafError);
    page.rafError = null;

    page.rafReturnOverride = 'bad';
    const badHandle = captureError(() => platform.frame.requestFrame(() => {}));
    expect(badHandle.code).toBe('INTERNAL');
    page.rafReturnOverride = undefined;

    const cancelPage = new FakePage();
    cancelPage.cancelAnimationFrame = () => {
      throw new Error('cancel boom');
    };
    const cancelPlatform = createAndroidWebViewPlatform({ page: cancelPage });
    cancelPlatform.frame.requestFrame(() => {});
    const cancelErr = captureError(() => cancelPlatform.frame.cancelFrame(1));
    expect(cancelErr.code).toBe('INTERNAL');
    expect(cancelErr.cause).toBeInstanceOf(Error);
  });

  test('无 rAF 能力抛 CAPABILITY_UNAVAILABLE；dispose 取消待处理帧且幂等', () => {
    const page = new FakePage();
    removeMethod(page, 'requestAnimationFrame');
    const noFrame = createAndroidWebViewPlatform({ page });
    expect(captureError(() => noFrame.frame.requestFrame(() => {})).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
    expect(captureError(() => noFrame.frame.cancelFrame(1)).code).toBe('CAPABILITY_UNAVAILABLE');

    const { platform, page: page2 } = makeHarness();
    const id1 = platform.frame.requestFrame(() => {});
    const id2 = platform.frame.requestFrame(() => {});
    expect(platform.frame.pendingCount).toBe(2);
    platform.frame.dispose();
    expect(platform.frame.disposed).toBe(true);
    expect(page2.rafCancelled).toEqual(expect.arrayContaining([id1, id2]));
    expect(platform.frame.pendingCount).toBe(0);
    expect(captureError(() => platform.frame.requestFrame(() => {})).code).toBe('INVALID_STATE');
    platform.frame.cancelFrame(id1);
    platform.frame.dispose();
    expect(platform.frame.disposed).toBe(true);
    page2.fireFrame(10);
    expect(platform.frame.pendingCount).toBe(0);
  });

  test('dispose 时取消函数抛错会收集并在清理后抛出', () => {
    const page = new FakePage();
    page.cancelAnimationFrame = (id) => {
      throw new Error(`cancel ${id} failed`);
    };
    page.requestAnimationFrame = (cb) => {
      page.rafQueue.set(1, cb);
      return 1;
    };
    const platform = createAndroidWebViewPlatform({ page });
    platform.frame.requestFrame(() => {});
    const err = captureError(() => platform.frame.dispose());
    expect(err.code).toBe('INTERNAL');
    expect(platform.frame.disposed).toBe(true);
    expect(platform.frame.pendingCount).toBe(0);
  });

  test('时钟：注入 page.now 优先；非有限值抛 INTERNAL；缺失回退核心 SystemClock', () => {
    const { platform, page } = makeHarness();
    expect(platform.clock.now()).toBe(1234.5);
    expect(page.nowCalls).toBe(1);

    page.nowValue = Number.NaN;
    const err = captureError(() => platform.clock.now());
    expect(err.code).toBe('INTERNAL');

    const fallbackPlatform = createAndroidWebViewPlatform({ page: {} });
    const t1 = fallbackPlatform.clock.now();
    const t2 = fallbackPlatform.clock.now();
    expect(Number.isFinite(t1)).toBe(true);
    expect(Number.isFinite(t2)).toBe(true);
    expect(t2).toBeGreaterThanOrEqual(t1);
  });
});

// ──────────────────────────────────────────────────────────────────
// 生命周期
// ──────────────────────────────────────────────────────────────────

describe('AndroidWebViewLifecyclePlatform', () => {
  test('onShow / onHide 通过 bridge onResume / onPause，visible 更新，惰性注册与注销', () => {
    const { platform, bridge } = makeHarness();
    expect(platform.lifecycle.visible).toBe(true);
    expect(bridge.resumeListeners.size).toBe(0);
    expect(bridge.pauseListeners.size).toBe(0);

    const shown: number[] = [];
    const hidden: number[] = [];
    const unsubShow1 = platform.lifecycle.onShow(() => shown.push(1));
    const unsubShow2 = platform.lifecycle.onShow(() => shown.push(2));
    const unsubHide = platform.lifecycle.onHide(() => hidden.push(1));
    expect(bridge.resumeListeners.size).toBe(1);
    expect(bridge.pauseListeners.size).toBe(1);

    bridge.emitPause();
    expect(platform.lifecycle.visible).toBe(false);
    expect(hidden).toEqual([1]);
    bridge.emitResume();
    expect(platform.lifecycle.visible).toBe(true);
    expect(shown).toEqual([1, 2]);

    unsubShow1();
    expect(bridge.resumeListeners.size).toBe(1);
    bridge.emitResume();
    expect(shown).toEqual([1, 2, 2]);
    unsubShow1();
    unsubShow2();
    expect(bridge.resumeListeners.size).toBe(0);
    expect(bridge.offCalls).toContain('offResume');

    bridge.emitResume();
    expect(shown).toEqual([1, 2, 2]);
    unsubHide();
    expect(bridge.pauseListeners.size).toBe(0);
    expect(bridge.offCalls).toContain('offPause');
  });

  test('缺少 off* 时保留包装监听但停止投递；重新订阅不重复注册', () => {
    const listeners = new Set<() => void>();
    const bridge: AndroidWebViewBridgeLike = {
      onResume: (listener) => listeners.add(listener),
    };
    const platform = createAndroidWebViewPlatform({ bridge });
    let calls = 0;
    const unsub = platform.lifecycle.onShow(() => {
      calls += 1;
    });
    expect(listeners.size).toBe(1);
    for (const listener of [...listeners]) listener();
    expect(calls).toBe(1);

    unsub();
    expect(listeners.size).toBe(1);
    for (const listener of [...listeners]) listener();
    expect(calls).toBe(1);

    const unsub2 = platform.lifecycle.onShow(() => {
      calls += 1;
    });
    expect(listeners.size).toBe(1);
    for (const listener of [...listeners]) listener();
    expect(calls).toBe(2);
    unsub2();
  });

  test('onResize 重新读取屏幕信息并广播；onMemoryWarning 级别映射', () => {
    const { platform, bridge } = makeHarness();
    const sizes: ScreenInfo[] = [];
    const unsub = platform.lifecycle.onResize((info) => sizes.push(info));
    bridge.screenInfo = {
      width: 844,
      height: 390,
      dpr: 3,
      safeArea: { top: 0, right: 20, bottom: 0, left: 20 },
    };
    bridge.emitResize();
    expect(sizes).toHaveLength(1);
    expect(sizes[0]?.width).toBe(844);
    expect(sizes[0]?.orientation).toBe('landscape');
    expect(sizes[0]?.safeArea).toEqual({ top: 0, right: 20, bottom: 0, left: 20 });
    unsub();

    const levels: string[] = [];
    const unsubMem = platform.lifecycle.onMemoryWarning((level) => levels.push(level));
    bridge.emitMemoryWarning(5);
    bridge.emitMemoryWarning(15);
    bridge.emitMemoryWarning('critical');
    bridge.emitMemoryWarning({ level: 80 });
    bridge.emitMemoryWarning(undefined);
    expect(levels).toEqual(['moderate', 'critical', 'critical', 'critical', 'moderate']);
    unsubMem();

    expect(mapAndroidWebViewMemoryWarningLevel(10)).toBe('moderate');
    expect(mapAndroidWebViewMemoryWarningLevel(15)).toBe('critical');
    expect(mapAndroidWebViewMemoryWarningLevel('moderate')).toBe('moderate');
    expect(mapAndroidWebViewMemoryWarningLevel({ level: 'critical' })).toBe('critical');
    expect(mapAndroidWebViewMemoryWarningLevel({ level: 99 })).toBe('critical');
    expect(mapAndroidWebViewMemoryWarningLevel(null)).toBe('moderate');
  });

  test('返回键 onBack 汇总 handled 返回值；exitApp 映射与错误', () => {
    const { platform, bridge } = makeHarness();
    const calls: string[] = [];
    const unsub1 = platform.lifecycle.onBack(() => {
      calls.push('a');
      return undefined;
    });
    const unsub2 = platform.lifecycle.onBack(() => {
      calls.push('b');
      return true;
    });
    expect(bridge.emitBack()).toBe(true);
    expect(calls).toEqual(['a', 'b']);

    unsub2();
    expect(bridge.emitBack()).toBe(false);
    unsub1();
    expect(bridge.backListeners.size).toBe(0);

    platform.lifecycle.exitApp();
    expect(bridge.exitAppCalls).toBe(1);

    bridge.exitAppError = new Error('exit boom');
    const err = captureError(() => platform.lifecycle.exitApp());
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBe(bridge.exitAppError);
  });

  test('生命周期监听器异常直接传播；缺失事件 API 报 CAPABILITY_UNAVAILABLE', () => {
    const { platform, bridge } = makeHarness();
    const boom = new Error('listener boom');
    const unsub = platform.lifecycle.onShow(() => {
      throw boom;
    });
    let caught: unknown = null;
    try {
      bridge.emitResume();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(boom);
    unsub();

    const onlyResume: AndroidWebViewRuntime = {
      bridge: { onResume: () => {} },
    };
    const partial = createAndroidWebViewPlatform(onlyResume);
    expect(captureError(() => partial.lifecycle.onHide(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => partial.lifecycle.onResize(() => {})).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
    expect(captureError(() => partial.lifecycle.onMemoryWarning(() => {})).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
    expect(captureError(() => partial.lifecycle.exitApp()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => partial.lifecycle.onShow('x' as never)).code).toBe('INVALID_ARGUMENT');
  });

  test('onResize 中屏幕信息读取失败会传播；dispose 幂等注销监听并阻止后续事件', () => {
    const { platform, bridge, page } = makeHarness();
    const unsubResize = platform.lifecycle.onResize(() => {});
    bridge.screenInfoError = new Error('screen boom');
    page.pageScreenInfoError = new Error('page screen boom');
    let caught: unknown = null;
    try {
      bridge.emitResize();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EngineError);
    expect((caught as EngineError).code).toBe('INTERNAL');
    bridge.screenInfoError = null;
    page.pageScreenInfoError = null;
    unsubResize();

    platform.lifecycle.onShow(() => {});
    platform.lifecycle.onHide(() => {});
    platform.lifecycle.onResize(() => {});
    platform.lifecycle.onMemoryWarning(() => {});
    platform.lifecycle.onBack(() => {});
    const resumeWrapper = [...bridge.resumeListeners][0];
    expect(resumeWrapper).toBeDefined();

    platform.lifecycle.dispose();
    expect(platform.lifecycle.disposed).toBe(true);
    expect(bridge.resumeListeners.size).toBe(0);
    expect(bridge.pauseListeners.size).toBe(0);
    expect(bridge.resizeListeners.size).toBe(0);
    expect(bridge.memoryListeners.size).toBe(0);
    expect(bridge.backListeners.size).toBe(0);
    expect(bridge.offCalls).toEqual(
      expect.arrayContaining(['offResume', 'offPause', 'offResize', 'offMemoryWarning', 'offBack']),
    );
    // 已注销包装监听不会影响 visible。
    resumeWrapper?.();
    expect(platform.lifecycle.visible).toBe(true);

    expect(captureError(() => platform.lifecycle.onShow(() => {})).code).toBe('INVALID_STATE');
    expect(captureError(() => platform.lifecycle.onBack(() => {})).code).toBe('INVALID_STATE');
    expect(captureError(() => platform.lifecycle.exitApp()).code).toBe('INVALID_STATE');
    platform.lifecycle.dispose();
  });

  test('取消订阅时 off* 抛错包装 INTERNAL；dispose 收集错误继续清理', () => {
    const { platform, bridge } = makeHarness();
    const unsub = platform.lifecycle.onShow(() => {});
    bridge.offError = { name: 'offResume', error: new Error('off boom') };
    const err = captureError(() => unsub());
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBe(bridge.offError.error);

    const { platform: platform2, bridge: bridge2 } = makeHarness();
    platform2.lifecycle.onShow(() => {});
    platform2.lifecycle.onHide(() => {});
    bridge2.offError = { name: 'offResume', error: new Error('dispose off boom') };
    const disposeErr = captureError(() => platform2.lifecycle.dispose());
    expect(disposeErr.code).toBe('INTERNAL');
    expect(platform2.lifecycle.disposed).toBe(true);
    // offPause 仍执行；offResume 抛错前未移除监听（适配器已置 disposed，包装监听不再产生副作用）。
    expect(bridge2.pauseListeners.size).toBe(0);
    expect(bridge2.resumeListeners.size).toBe(1);
  });
});

// ──────────────────────────────────────────────────────────────────
// 存储
// ──────────────────────────────────────────────────────────────────

describe('AndroidWebViewStoragePlatform', () => {
  test('JSON 值往返、缺失 key 映射 undefined、undefined 删除、keys 返回 key 列表', async () => {
    const { platform, bridge } = makeHarness();
    await platform.storage.set('obj', { a: 1, b: ['x', null] });
    expect(bridge.storage.get('obj')).toBe(JSON.stringify({ a: 1, b: ['x', null] }));
    expect(await platform.storage.get('obj')).toEqual({ a: 1, b: ['x', null] });

    await platform.storage.set('empty', '');
    expect(await platform.storage.get('empty')).toBe('');

    await platform.storage.set('nil', null);
    expect(await platform.storage.get('nil')).toBeNull();

    expect(await platform.storage.get('missing')).toBeUndefined();
    await platform.storage.set('temp', 1);
    await platform.storage.set('temp', undefined);
    expect(bridge.storage.has('temp')).toBe(false);
    expect(await platform.storage.get('temp')).toBeUndefined();

    expect((await platform.storage.keys()).sort()).toEqual(['empty', 'nil', 'obj']);
    await platform.storage.remove('obj');
    expect(bridge.storage.has('obj')).toBe(false);
    expect((await platform.storage.keys()).sort()).toEqual(['empty', 'nil']);
  });

  test('损坏 JSON / 非字符串返回值 / 非数组 keys 映射 INTERNAL；非法 key / 循环值 INVALID_ARGUMENT', async () => {
    const { platform, bridge } = makeHarness();
    bridge.storage.set('bad', '{oops');
    const corrupt = await captureRejection(platform.storage.get('bad'));
    expect(corrupt.code).toBe('INTERNAL');
    expect(corrupt.cause).toBeInstanceOf(Error);
    expect(corrupt.details?.key).toBe('bad');

    bridge.storageGetRawOverride = 123;
    const nonString = await captureRejection(platform.storage.get('k'));
    expect(nonString.code).toBe('INTERNAL');
    bridge.storageGetRawOverride = undefined;

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const notSerializable = await captureRejection(platform.storage.set('circ', circular));
    expect(notSerializable.code).toBe('INVALID_ARGUMENT');

    for (const key of ['', null, 1, {}]) {
      const err = await captureRejection(platform.storage.get(key as string));
      expect(err.code).toBe('INVALID_ARGUMENT');
    }

    const bridge2 = new FakeBridge();
    bridge2.storageKeysResult = 'not-array';
    const platform2 = createAndroidWebViewPlatform({ bridge: bridge2 });
    const badKeys = await captureRejection(platform2.storage.keys());
    expect(badKeys.code).toBe('INTERNAL');

    bridge.storageSetError = new Error('set boom');
    const setErr = await captureRejection(platform.storage.set('a', 1));
    expect(setErr.code).toBe('INTERNAL');
    expect(setErr.cause).toBe(bridge.storageSetError);
    bridge.storageSetError = null;

    bridge.storageRemoveError = new Error('remove boom');
    const removeErr = await captureRejection(platform.storage.remove('a'));
    expect(removeErr.code).toBe('INTERNAL');
    bridge.storageRemoveError = null;

    bridge.storageGetError = new Error('get boom');
    const getErr = await captureRejection(platform.storage.get('a'));
    expect(getErr.code).toBe('INTERNAL');
    bridge.storageGetError = null;

    bridge.storageKeysError = new Error('keys boom');
    const keysErr = await captureRejection(platform.storage.keys());
    expect(keysErr.code).toBe('INTERNAL');
  });

  test('能力由 bridge 三方法推导；缺 storageKeys 时 keys 单独不可用；异步桥方法支持', async () => {
    const bridge = new FakeBridge();
    removeMethod(bridge, 'storageKeys');
    const platform = createAndroidWebViewPlatform({ bridge });
    expect(platform.capabilities.persistentStorage).toBe(true);
    await platform.storage.set('k', 'v');
    expect(await platform.storage.get('k')).toBe('v');
    const keysErr = await captureRejection(platform.storage.keys());
    expect(keysErr.code).toBe('CAPABILITY_UNAVAILABLE');

    const partialBridge: AndroidWebViewBridgeLike = {
      storageGet: (key) => Promise.resolve(key === 'k' ? '42' : null),
      storageSet: () => Promise.resolve(),
      storageRemove: () => Promise.resolve(),
      storageKeys: () => Promise.resolve(['k']),
    };
    const asyncPlatform = createAndroidWebViewPlatform({ bridge: partialBridge });
    expect(asyncPlatform.capabilities.persistentStorage).toBe(true);
    expect(await asyncPlatform.storage.get('k')).toBe(42);
    expect(await asyncPlatform.storage.keys()).toEqual(['k']);

    const onlyGet: AndroidWebViewRuntime = {
      bridge: { storageGet: (key) => (key === 'k' ? '1' : null) },
    };
    const unavailable = createAndroidWebViewPlatform(onlyGet);
    expect(unavailable.capabilities.persistentStorage).toBe(false);
    for (const op of [
      () => unavailable.storage.get('k'),
      () => unavailable.storage.set('k', 1),
      () => unavailable.storage.remove('k'),
      () => unavailable.storage.keys(),
    ]) {
      const err = await captureRejection(op());
      expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    }
  });
});

// ──────────────────────────────────────────────────────────────────
// 文件系统
// ──────────────────────────────────────────────────────────────────

describe('AndroidWebViewFilePlatform', () => {
  function seedFiles(): { bridge: FakeBridge; platform: AndroidWebViewPlatform; root: string } {
    const bridge = new FakeBridge();
    const root = bridge.userDataPath;
    bridge.packageFiles.set('assets/hello.txt', bytes('hello package'));
    bridge.userFiles.set(`${root}/save/slot1.json`, bytes('{"lv":1}'));
    const platform = createAndroidWebViewPlatform({ bridge });
    return { bridge, platform, root };
  }

  test('资源包只读读取 base64 解码；路径规范化与 scope 透传', async () => {
    const { bridge, platform } = seedFiles();
    const data = await platform.fs.readPackageFile('assets/hello.txt');
    expect(decodeBytes(data)).toBe('hello package');
    expect(bridge.readFileCalls).toEqual([{ path: 'assets/hello.txt', scope: 'package' }]);

    const data2 = await platform.fs.readPackageFile('/assets//hello.txt');
    expect(decodeBytes(data2)).toBe('hello package');
    expect(bridge.readFileCalls[1]).toEqual({ path: 'assets/hello.txt', scope: 'package' });
    expect(platform.fs.userDataPath).toBe(bridge.userDataPath);

    bridge.readFileReturnRaw = true;
    const raw = await platform.fs.readPackageFile('assets/hello.txt');
    expect(decodeBytes(raw)).toBe('hello package');

    bridge.readFileReturnRaw = false;
    bridge.readFileOverride = new Uint8Array([65, 66, 67]);
    const view = await platform.fs.readPackageFile('assets/hello.txt');
    expect(decodeBytes(view)).toBe('ABC');
    expect(view.byteLength).toBe(3);
  });

  test('用户文件：userDataPath 拼接、base64 写入、删除、exists 与配额', async () => {
    const { bridge, platform, root } = seedFiles();
    const read = await platform.fs.readUserFile('save/slot1.json');
    expect(decodeBytes(read)).toBe('{"lv":1}');
    expect(bridge.readFileCalls[0]).toEqual({
      path: `${root}/save/slot1.json`,
      scope: 'user',
    });

    const payload = bytes('binary-\u0000-data');
    await platform.fs.writeUserFile('save/slot2.bin', payload);
    expect(bridge.writeFileCalls[0]?.path).toBe(`${root}/save/slot2.bin`);
    expect(decodeBytes(fromBase64(bridge.writeFileCalls[0]?.base64 ?? ''))).toBe('binary-\u0000-data');
    const roundTrip = await platform.fs.readUserFile('save/slot2.bin');
    expect(decodeBytes(roundTrip)).toBe('binary-\u0000-data');
    expect(await platform.fs.exists('save/slot2.bin')).toBe(true);
    expect(await platform.fs.exists('save/missing.bin')).toBe(false);
    expect(await platform.fs.exists('assets/hello.txt', 'package')).toBe(true);
    expect(await platform.fs.exists('assets/missing.txt', 'package')).toBe(false);

    await platform.fs.removeUserFile('save/slot2.bin');
    expect(bridge.deleteFileCalls[0]).toBe(`${root}/save/slot2.bin`);
    expect(await platform.fs.exists('save/slot2.bin')).toBe(false);
    const missingDelete = await captureRejection(platform.fs.removeUserFile('save/slot2.bin'));
    expect(missingDelete.code).toBe('NOT_FOUND');

    const quota = await platform.fs.getQuota();
    expect(quota).toEqual({ total: 1000, used: 100 });
    expect(bridge.quotaCalls).toBe(1);
  });

  test('路径校验：拒绝穿越、绝对路径、协议、盘符、反斜杠与空段（不触发桥调用）', async () => {
    const { bridge, platform } = seedFiles();
    const badPackage = ['', '   ', 'a/../b', './a', '../a', '..', '.', 'http://x/a', 'a\\b'];
    for (const path of badPackage) {
      const err = await captureRejection(platform.fs.readPackageFile(path));
      expect(err.code).toBe('INVALID_ARGUMENT');
    }
    const badUser = [
      '',
      '/abs/path',
      '\\abs',
      '../x',
      'a/../b',
      './a',
      'a//b',
      'a/./b',
      '..',
      '.',
      'C:/x',
      'http://x/a',
      'a\\b',
    ];
    for (const path of badUser) {
      const err = await captureRejection(platform.fs.readUserFile(path));
      expect(err.code).toBe('INVALID_ARGUMENT');
      const writeErr = await captureRejection(platform.fs.writeUserFile(path, new ArrayBuffer(1)));
      expect(writeErr.code).toBe('INVALID_ARGUMENT');
    }
    expect(bridge.readFileCalls).toHaveLength(0);
    expect(bridge.writeFileCalls).toHaveLength(0);

    const badScope = await captureRejection(platform.fs.exists('a', 'other' as FileScope));
    expect(badScope.code).toBe('INVALID_ARGUMENT');

    const badData = await captureRejection(
      platform.fs.writeUserFile('a.bin', new Uint8Array(2) as unknown as ArrayBuffer),
    );
    expect(badData.code).toBe('INVALID_ARGUMENT');

    const badBase64 = bridge;
    badBase64.readFileOverride = '***not-base64***';
    const b64Err = await captureRejection(platform.fs.readPackageFile('assets/hello.txt'));
    expect(b64Err.code).toBe('INTERNAL');
    badBase64.readFileOverride = undefined;

    badBase64.readFileOverride = 12345;
    const typeErr = await captureRejection(platform.fs.readPackageFile('assets/hello.txt'));
    expect(typeErr.code).toBe('INTERNAL');
  });

  test('错误映射：NOT_FOUND / OUT_OF_MEMORY / INTERNAL 保留 cause 与 details', async () => {
    const { bridge, platform } = seedFiles();
    const missing = await captureRejection(platform.fs.readPackageFile('assets/none.bin'));
    expect(missing.code).toBe('NOT_FOUND');
    expect(missing.cause).toBeInstanceOf(Error);

    bridge.readFileError = new Error('no such file or directory');
    const messageNotFound = await captureRejection(platform.fs.readPackageFile('assets/hello.txt'));
    expect(messageNotFound.code).toBe('NOT_FOUND');
    bridge.readFileError = null;

    bridge.readFileError = Object.assign(new Error('quota'), { code: 'ENOSPC' });
    const oom = await captureRejection(platform.fs.readPackageFile('assets/hello.txt'));
    expect(oom.code).toBe('OUT_OF_MEMORY');
    bridge.readFileError = null;

    const boom = new Error('io boom');
    bridge.readFileError = boom;
    const internal = await captureRejection(platform.fs.readPackageFile('assets/hello.txt'));
    expect(internal.code).toBe('INTERNAL');
    expect(internal.cause).toBe(boom);
    expect(internal.details?.operation).toBe('readFile');
    bridge.readFileError = null;

    const writeBoom = new Error('write boom');
    bridge.writeFileError = writeBoom;
    const writeErr = await captureRejection(platform.fs.writeUserFile('a.bin', new ArrayBuffer(1)));
    expect(writeErr.code).toBe('INTERNAL');
    expect(writeErr.cause).toBe(writeBoom);
    expect(writeErr.details?.scope).toBe('user');
  });

  test('能力组合：packageFiles 只需 readFile；userFileSystem 需 getUserDataPath + read/write；子操作按方法缺失报错', async () => {
    const readOnly: AndroidWebViewRuntime = {
      bridge: {
        readFile: () => toBase64(bytes('pkg')),
      },
    };
    const readOnlyPlatform = createAndroidWebViewPlatform(readOnly);
    expect(readOnlyPlatform.capabilities.packageFiles).toBe(true);
    expect(readOnlyPlatform.capabilities.userFileSystem).toBe(false);
    expect(decodeBytes(await readOnlyPlatform.fs.readPackageFile('a.bin'))).toBe('pkg');
    expect((await captureRejection(readOnlyPlatform.fs.readUserFile('a.bin'))).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
    expect((await captureRejection(readOnlyPlatform.fs.writeUserFile('a.bin', new ArrayBuffer(1)))).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );

    const bridge = new FakeBridge();
    removeMethod(bridge, 'deleteFile');
    removeMethod(bridge, 'fileExists');
    removeMethod(bridge, 'stat');
    removeMethod(bridge, 'getQuota');
    const partial = createAndroidWebViewPlatform({ bridge });
    expect(partial.capabilities.userFileSystem).toBe(true);
    expect((await captureRejection(partial.fs.removeUserFile('a'))).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
    expect((await captureRejection(partial.fs.exists('a'))).code).toBe('CAPABILITY_UNAVAILABLE');
    expect((await captureRejection(partial.fs.getQuota())).code).toBe('CAPABILITY_UNAVAILABLE');
  });

  test('exists 可用 stat 回退；fileExists 非布尔 / stat 非法值映射 INTERNAL', async () => {
    const state = new Map<string, ArrayBuffer>();
    state.set('/root/a.txt', bytes('abc'));
    const bridge: AndroidWebViewBridgeLike = {
      getUserDataPath: () => '/root',
      readFile: () => toBase64(bytes('abc')),
      writeFile: () => {},
      stat: (path) => {
        if (path === '/root/a.txt') return { size: 3 };
        if (path === '/root/gone.txt') return null;
        if (path === '/root/denied.txt') throw Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
        throw new Error('stat boom');
      },
    };
    const platform = createAndroidWebViewPlatform({ bridge });
    expect(await platform.fs.exists('a.txt')).toBe(true);
    expect(await platform.fs.exists('gone.txt')).toBe(false);
    expect(await platform.fs.exists('denied.txt')).toBe(false);
    const statBoom = await captureRejection(platform.fs.exists('boom.txt'));
    expect(statBoom.code).toBe('INTERNAL');

    const statOverrideBridge = {
      ...bridge,
      stat: () => ({ exists: 'yes' }),
    } as unknown as AndroidWebViewBridgeLike;
    const invalidStat = createAndroidWebViewPlatform({ bridge: statOverrideBridge });
    const invalidErr = await captureRejection(invalidStat.fs.exists('a.txt'));
    expect(invalidErr.code).toBe('INTERNAL');

    const fake = new FakeBridge();
    fake.fileExistsOverride = 'yes';
    const invalidExists = createAndroidWebViewPlatform({ bridge: fake });
    const existsErr = await captureRejection(invalidExists.fs.exists('a.txt'));
    expect(existsErr.code).toBe('INTERNAL');

    fake.fileExistsOverride = undefined;
    fake.fileExistsError = Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
    expect(await invalidExists.fs.exists('a.txt')).toBe(false);

    fake.fileExistsError = null;
    removeMethod(fake, 'fileExists');
    fake.statOverride = 'bad';
    const badStatPlatform = createAndroidWebViewPlatform({ bridge: fake });
    const badStatErr = await captureRejection(badStatPlatform.fs.exists('a.txt'));
    expect(badStatErr.code).toBe('INTERNAL');
    expect(state.size).toBe(1);
  });

  test('getQuota 校验返回值与错误映射', async () => {
    const { bridge, platform } = seedFiles();
    bridge.quota = { total: 500, used: 0 };
    expect(await platform.fs.getQuota()).toEqual({ total: 500, used: 0 });

    for (const bad of [null, [], { total: 1 }, { total: -1, used: 1 }, { total: 1, used: 'x' }]) {
      bridge.quota = bad;
      const err = await captureRejection(platform.fs.getQuota());
      expect(err.code).toBe('INTERNAL');
    }
    bridge.quota = { total: 1, used: 0 };
    const boom = new Error('quota boom');
    bridge.quotaError = boom;
    const err = await captureRejection(platform.fs.getQuota());
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBe(boom);
  });

  test('getUserDataPath 失败不阻断构造：用户文件能力 false、调用如实抛 INTERNAL；包读取仍可用', async () => {
    const bridge = new FakeBridge();
    const boom = new Error('path boom');
    bridge.userDataPathError = boom;
    bridge.packageFiles.set('a.bin', bytes('pkg'));
    const platform = createAndroidWebViewPlatform({ bridge });
    expect(platform.capabilities.packageFiles).toBe(true);
    expect(platform.capabilities.userFileSystem).toBe(false);
    expect(platform.fs.userDataPath).toBe('');
    expect(decodeBytes(await platform.fs.readPackageFile('a.bin'))).toBe('pkg');
    const err = await captureRejection(platform.fs.readUserFile('a.bin'));
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBe(boom);

    const emptyBridge = new FakeBridge();
    emptyBridge.userDataPath = '';
    const emptyPlatform = createAndroidWebViewPlatform({ bridge: emptyBridge });
    expect(emptyPlatform.capabilities.userFileSystem).toBe(false);
    const emptyErr = await captureRejection(emptyPlatform.fs.readUserFile('a.bin'));
    expect(emptyErr.code).toBe('INTERNAL');

    const nonStringBridge = new FakeBridge();
    (nonStringBridge as unknown as { getUserDataPath: () => unknown }).getUserDataPath = () => 42;
    const nonStringPlatform = createAndroidWebViewPlatform({ bridge: nonStringBridge });
    expect(nonStringPlatform.capabilities.userFileSystem).toBe(false);
    const nonStringErr = await captureRejection(nonStringPlatform.fs.readUserFile('a.bin'));
    expect(nonStringErr.code).toBe('INTERNAL');
  });

  test('异步桥文件方法（Promise）与将引擎错误原样透传', async () => {
    const files = new Map<string, ArrayBuffer>();
    files.set('/data/u/a.bin', bytes('async-bytes'));
    const bridge: AndroidWebViewBridgeLike = {
      getUserDataPath: () => '/data/u',
      readFile: (path) => Promise.resolve(toBase64(files.get(path) ?? new ArrayBuffer(0))),
      writeFile: (path, data) => {
        files.set(path, fromBase64(data));
        return Promise.resolve();
      },
      deleteFile: () => Promise.reject(new EngineError('INVALID_ARGUMENT', 'custom engine error')),
    };
    const platform = createAndroidWebViewPlatform({ bridge });
    expect(decodeBytes(await platform.fs.readUserFile('a.bin'))).toBe('async-bytes');
    await platform.fs.writeUserFile('b.bin', bytes('written'));
    expect(decodeBytes(files.get('/data/u/b.bin') ?? new ArrayBuffer(0))).toBe('written');
    const passthrough = await captureRejection(platform.fs.removeUserFile('b.bin'));
    expect(passthrough.code).toBe('INVALID_ARGUMENT');
    expect(passthrough.message).toBe('custom engine error');
  });
});

// ──────────────────────────────────────────────────────────────────
// 网络
// ──────────────────────────────────────────────────────────────────

describe('AndroidWebViewNetworkPlatform', () => {
  function makeResponse(overrides: Partial<AndroidWebViewHttpResponseLike> = {}): AndroidWebViewHttpResponseLike {
    return {
      status: 200,
      headers: { 'X-Test': 'yes' },
      text: () => Promise.resolve('hello text'),
      arrayBuffer: () => Promise.resolve(bytes('hello bytes')),
      json: () => Promise.resolve({ ok: 1 }),
      ...overrides,
    };
  }

  test('page.httpRequest 优先：请求参数透传、响应头小写化、text / arrayBuffer / json', async () => {
    const { platform, page, bridge } = makeHarness();
    page.httpHandler = (_url, init) =>
      init.method === 'POST'
        ? makeResponse()
        : makeResponse({ text: () => 'get-ok', headers: { 'X-Get': '1' } });
    const response = await platform.net.request({
      url: 'https://example.test/api',
      method: 'POST',
      headers: { Authorization: 'Bearer x' },
      body: 'payload',
      timeoutMs: 2500,
    });
    expect(response.status).toBe(200);
    expect(response.ok).toBe(true);
    expect(response.headers).toEqual({ 'x-test': 'yes' });
    expect(await response.text()).toBe('hello text');
    expect(decodeBytes(await response.arrayBuffer())).toBe('hello bytes');
    expect(await response.json()).toEqual({ ok: 1 });
    expect(page.httpCalls).toHaveLength(1);
    expect(page.httpCalls[0]?.init).toEqual({
      method: 'POST',
      headers: { Authorization: 'Bearer x' },
      body: 'payload',
      timeoutMs: 2500,
    });
    expect(bridge.requestCalls).toHaveLength(0);

    const getResponse = await platform.net.request({ url: 'https://example.test' });
    expect(getResponse.status).toBe(200);
    expect(await getResponse.text()).toBe('get-ok');
    expect(page.httpCalls[1]?.init).toEqual({ method: 'GET', headers: {} });
  });

  test('回退 bridge.request；两者同时存在时优先 page.httpRequest', async () => {
    const bridge = new FakeBridge();
    bridge.requestHandler = () => makeResponse({ text: () => 'bridge' });
    const bridgeOnly = createAndroidWebViewPlatform({ bridge });
    expect(bridgeOnly.capabilities.network).toBe(true);
    const res = await bridgeOnly.net.request({ url: 'https://example.test/bridge' });
    expect(await res.text()).toBe('bridge');
    expect(bridge.requestCalls).toHaveLength(1);

    const { platform, page, bridge: bothBridge } = makeHarness();
    page.httpHandler = () => makeResponse({ text: () => 'page' });
    bothBridge.requestHandler = () => makeResponse({ text: () => 'bridge' });
    const both = await platform.net.request({ url: 'https://example.test/both' });
    expect(await both.text()).toBe('page');
    expect(bothBridge.requestCalls).toHaveLength(0);

    const none = createAndroidWebViewPlatform({});
    expect(none.capabilities.network).toBe(false);
    const err = await captureRejection(none.net.request({ url: 'https://example.test' }));
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
  });

  test('HTTP 非 2xx 仍 resolve ok:false；ok 字段优先；header 形态兼容', async () => {
    const { platform, page } = makeHarness();
    page.httpHandler = () => makeResponse({ status: 404, headers: { 'Content-Type': 'text/plain' } });
    const notFound = await platform.net.request({ url: 'https://example.test/404' });
    expect(notFound.status).toBe(404);
    expect(notFound.ok).toBe(false);

    page.httpHandler = () => makeResponse({ status: 200, ok: false });
    const explicitNotOk = await platform.net.request({ url: 'https://example.test/ok' });
    expect(explicitNotOk.ok).toBe(false);

    const headerMap = new Map<string, string>([['X-A', '1'], ['x-b', '2']]);
    page.httpHandler = () =>
      makeResponse({
        headers: { forEach: (cb) => headerMap.forEach((value, key) => cb(value, key)) },
      });
    const mapped = await platform.net.request({ url: 'https://example.test/headers' });
    expect(mapped.headers).toEqual({ 'x-a': '1', 'x-b': '2' });

    page.httpHandler = () =>
      makeResponse({
        headers: { entries: () => [['X-C', '3'] as [string, string]] },
      });
    const entries = await platform.net.request({ url: 'https://example.test/entries' });
    expect(entries.headers).toEqual({ 'x-c': '3' });
  });

  test('响应派生：仅 text / 仅 arrayBuffer / 仅 json 回退；缺失方法与非对象响应映射 INTERNAL', async () => {
    const { platform, page } = makeHarness();
    page.httpHandler = () => ({ status: 201, text: () => '{"solo":true}' });
    const onlyText = await platform.net.request({ url: 'https://example.test/t' });
    expect(onlyText.ok).toBe(true);
    expect(await onlyText.text()).toBe('{"solo":true}');
    expect(decodeBytes(await onlyText.arrayBuffer())).toBe('{"solo":true}');
    expect(await onlyText.json()).toEqual({ solo: true });

    page.httpHandler = () => ({ status: 200, arrayBuffer: () => bytes('solo-bytes') });
    const onlyBuffer = await platform.net.request({ url: 'https://example.test/b' });
    expect(await onlyBuffer.text()).toBe('solo-bytes');
    expect(decodeBytes(await onlyBuffer.arrayBuffer())).toBe('solo-bytes');

    page.httpHandler = () => ({ status: 200, text: () => '{"a":2}', json: () => ({ pre: true }) });
    const withJson = await platform.net.request({ url: 'https://example.test/j' });
    expect(await withJson.json()).toEqual({ pre: true });

    page.httpHandler = () => ({ status: 200 });
    const missingBoth = await captureRejection(platform.net.request({ url: 'https://example.test/none' }));
    expect(missingBoth.code).toBe('INTERNAL');

    page.httpHandler = () => 'not-an-object';
    const notObject = await captureRejection(platform.net.request({ url: 'https://example.test/bad' }));
    expect(notObject.code).toBe('INTERNAL');

    page.httpHandler = () => ({ status: 200, text: () => 123 });
    const badTextResponse = await platform.net.request({ url: 'https://example.test/badtext' });
    const badText = await captureRejection(badTextResponse.text());
    expect(badText.code).toBe('INTERNAL');

    page.httpHandler = () => ({ status: 200, arrayBuffer: () => new Uint8Array([1, 2, 3]) });
    const viewResponse = await platform.net.request({ url: 'https://example.test/view' });
    expect(decodeBytes(await viewResponse.arrayBuffer())).toBe('\u0001\u0002\u0003');

    page.httpHandler = () => ({
      status: 200,
      text: () => Promise.reject(new Error('body boom')),
    });
    const rejectedBody = await platform.net.request({ url: 'https://example.test/rej' });
    const bodyErr = await captureRejection(rejectedBody.text());
    expect(bodyErr.code).toBe('INTERNAL');
    expect(bodyErr.cause).toBeInstanceOf(Error);

    page.httpHandler = () => ({ status: 200, text: () => '{bad json' });
    const badJsonResponse = await platform.net.request({ url: 'https://example.test/json' });
    const jsonErr = await captureRejection(badJsonResponse.json());
    expect(jsonErr.code).toBe('INTERNAL');
  });

  test('传输失败 / 超时 / 中止映射 INTERNAL 并给出 reason；同步抛错与 Promise 拒绝一致', async () => {
    const { platform, page } = makeHarness();
    page.httpHandler = () => {
      throw new Error('connection reset');
    };
    const failed = await captureRejection(
      platform.net.request({ url: 'https://example.test/fail' }),
    );
    expect(failed.code).toBe('INTERNAL');
    expect(failed.details?.reason).toBe('request_failed');
    expect(failed.details?.source).toBe('page.httpRequest');
    expect(failed.cause).toBeInstanceOf(Error);

    page.httpHandler = () => Promise.reject(new Error('request timed out'));
    const timedOut = await captureRejection(
      platform.net.request({ url: 'https://example.test/timeout', timeoutMs: 300 }),
    );
    expect(timedOut.code).toBe('INTERNAL');
    expect(timedOut.details?.reason).toBe('timeout');
    expect(timedOut.details?.timeoutMs).toBe(300);

    page.httpHandler = () => Promise.reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
    const aborted = await captureRejection(
      platform.net.request({ url: 'https://example.test/abort' }),
    );
    expect(aborted.code).toBe('INTERNAL');
    expect(aborted.details?.reason).toBe('aborted');

    const engine = new EngineError('INVALID_ARGUMENT', 'engine passthrough');
    page.httpHandler = () => {
      throw engine;
    };
    const passthrough = await captureRejection(
      platform.net.request({ url: 'https://example.test/engine' }),
    );
    expect(passthrough).toBe(engine);
  });

  test('请求参数校验与不支持分包（可选方法保持未定义）', async () => {
    const { platform } = makeHarness();
    const cases: Array<RequestOptions> = [
      {} as RequestOptions,
      { url: '' },
      { url: 1 as unknown as string },
      { url: 'https://x', method: 'PATCH' as never },
      { url: 'https://x', headers: [] as never },
      { url: 'https://x', headers: { a: 1 as unknown as string } },
      { url: 'https://x', body: 1 as unknown as string },
      { url: 'https://x', body: new Uint8Array(1) as unknown as ArrayBuffer },
      { url: 'https://x', timeoutMs: 0 },
      { url: 'https://x', timeoutMs: Number.NaN },
    ];
    for (const options of cases) {
      const err = await captureRejection(platform.net.request(options));
      expect(err.code).toBe('INVALID_ARGUMENT');
    }
    expect('loadPackage' in platform.net).toBe(false);
    expect('preDownloadPackage' in platform.net).toBe(false);
    expect(platform.capabilities.subpackages).toBe(false);
  });
});

// ──────────────────────────────────────────────────────────────────
// 输入
// ──────────────────────────────────────────────────────────────────

describe('AndroidWebViewInputPlatform', () => {
  test('能力由事件源与触摸声明如实推导；无事件源 / inputTarget null 时能力全 false', () => {
    const { platform, page } = makeHarness();
    expect(platform.input.capabilities).toEqual({
      pointer: true,
      touch: true,
      keyboard: true,
      wheel: true,
      multiTouch: true,
    });
    expect(page.target.totalListeners()).toBe(0);

    const noTouchPage = new FakePage();
    noTouchPage.maxTouchPoints = 0;
    noTouchPage.supportsTouch = false;
    const noTouch = createAndroidWebViewPlatform({ page: noTouchPage });
    expect(noTouch.input.capabilities).toEqual({
      pointer: true,
      touch: false,
      keyboard: true,
      wheel: true,
      multiTouch: false,
    });

    const supportsTouchPage = new FakePage();
    removeMethod(supportsTouchPage, 'maxTouchPoints');
    supportsTouchPage.supportsTouch = true;
    const touchByFlag = createAndroidWebViewPlatform({ page: supportsTouchPage });
    expect(touchByFlag.input.capabilities.touch).toBe(true);

    const noSource: AndroidWebViewRuntime = { page: { audio: null } };
    const noInput = createAndroidWebViewPlatform(noSource);
    expect(noInput.input.capabilities).toEqual({
      pointer: false,
      touch: false,
      keyboard: false,
      wheel: false,
      multiTouch: false,
    });
    expect(captureError(() => noInput.input.onInput(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');

    const disabledTargetPage = new FakePage();
    disabledTargetPage.inputTarget = null;
    const disabled = createAndroidWebViewPlatform({ page: disabledTargetPage });
    expect(disabled.input.capabilities.pointer).toBe(false);
    expect(captureError(() => disabled.input.onInput(() => {})).code).toBe('CAPABILITY_UNAVAILABLE');
  });

  test('inputTarget 显式事件目标优先于 page 自身事件方法；惰性注册 / 注销', () => {
    const explicit = new FakeEventTarget();
    const page = new FakePage();
    page.inputTarget = explicit;
    const platform = createAndroidWebViewPlatform({ page });
    expect(platform.input.capabilities.pointer).toBe(true);

    const events: InputEvent[] = [];
    const unsub1 = platform.input.onInput((event) => events.push(event));
    const unsub2 = platform.input.onInput((event) => events.push(event));
    expect(explicit.listenerCount('pointerdown')).toBe(1);
    expect(explicit.listenerCount('pointermove')).toBe(1);
    expect(explicit.listenerCount('pointerup')).toBe(1);
    expect(explicit.listenerCount('pointercancel')).toBe(1);
    expect(explicit.listenerCount('keydown')).toBe(1);
    expect(explicit.listenerCount('keyup')).toBe(1);
    expect(explicit.listenerCount('wheel')).toBe(1);
    expect(page.target.totalListeners()).toBe(0);

    explicit.dispatch('pointerdown', {
      pointerId: 1,
      pointerType: 'touch',
      clientX: 5,
      clientY: 6,
      button: 0,
      buttons: 1,
      timeStamp: 10,
    });
    expect(events).toHaveLength(2);
    unsub1();
    expect(explicit.listenerCount('pointerdown')).toBe(1);
    explicit.dispatch('pointerdown', { pointerId: 2, clientX: 1, clientY: 1 });
    expect(events).toHaveLength(3);
    unsub2();
    expect(explicit.totalListeners()).toBe(0);
    explicit.dispatch('pointerdown', { pointerId: 3 });
    expect(events).toHaveLength(3);
  });

  test('指针事件归一化：阶段 / pointerId / 类型 / 按钮 / 压力 / 时间戳 / 多指指针流', () => {
    const { platform, page } = makeHarness();
    const events: InputEvent[] = [];
    platform.input.onInput((event) => events.push(event));

    page.target.dispatch('pointerdown', {
      pointerId: 7,
      pointerType: 'touch',
      clientX: 10,
      clientY: 20,
      button: 0,
      buttons: 0,
      pressure: 0.4,
      timeStamp: 100,
    });
    page.target.dispatch('pointermove', {
      pointerId: 7,
      pointerType: 'touch',
      clientX: 12,
      clientY: 22,
      buttons: 1,
      pressure: 2,
    });
    page.target.dispatch('pointerdown', {
      pointerId: 8,
      pointerType: 'pen',
      clientX: 30,
      clientY: 40,
      button: 2,
      buttons: 2,
      pressure: -1,
      timeStampMs: 9,
    });
    page.target.dispatch('pointerup', {
      pointerId: 7,
      pointerType: 'touch',
      clientX: 13,
      clientY: 23,
      button: 0,
      timeStamp: 101,
    });
    page.target.dispatch('pointercancel', {
      pointerId: 7,
      pointerType: 'mouse',
      clientX: 14,
      clientY: 24,
      buttons: 0,
      timeStamp: 102,
    });
    page.target.dispatch('pointermove', { pointerId: -5, pointerType: 'weird' });

    expect(events[0]).toEqual({
      kind: 'pointer',
      pointerId: 7,
      pointerType: 'touch',
      phase: 'down',
      x: 10,
      y: 20,
      button: 0,
      buttons: 1,
      pressure: 0.4,
      timestampMs: 100,
    });
    expect(events[1]).toMatchObject({
      phase: 'move',
      pointerId: 7,
      button: -1,
      buttons: 1,
      pressure: 1,
      timestampMs: 0,
    });
    expect(events[2]).toMatchObject({
      phase: 'down',
      pointerId: 8,
      pointerType: 'pen',
      button: 2,
      buttons: 2,
      pressure: 0,
      timestampMs: 9,
    });
    expect(events[3]).toMatchObject({ phase: 'up', pointerId: 7, button: 0, timestampMs: 101 });
    expect(events[4]).toMatchObject({
      phase: 'cancel',
      pointerId: 7,
      pointerType: 'mouse',
      button: -1,
      buttons: 0,
      timestampMs: 102,
    });
    expect(events[5]).toMatchObject({
      phase: 'move',
      pointerId: 0,
      pointerType: 'unknown',
      x: 0,
      y: 0,
      button: -1,
      buttons: 0,
      pressure: 0,
    });
  });

  test('坐标换算：画布布局矩形 → 后备像素；无合法矩形时按屏幕逻辑尺寸与 DPR 换算；无画布保留 client', () => {
    const { platform, page, bridge } = makeHarness();
    const events: InputEvent[] = [];
    platform.input.onInput((event) => events.push(event));

    // 尚未取得上屏 Canvas：保留 client 坐标。
    page.target.dispatch('pointerdown', { pointerId: 1, clientX: 12, clientY: 34 });
    expect(events[0]).toMatchObject({ x: 12, y: 34 });

    const canvas = platform.graphics.getScreenCanvas() as FakeCanvas;
    canvas.width = 300;
    canvas.height = 150;
    canvas.rect = { left: 10, top: 20, width: 150, height: 75 };
    page.target.dispatch('pointermove', { pointerId: 1, clientX: 60, clientY: 50 });
    expect(events[1]).toMatchObject({ x: 100, y: 60 });

    // 布局矩形非法（宽为 0）→ 回退屏幕逻辑尺寸换算：300/390、150/844。
    canvas.rect = { left: 0, top: 0, width: 0, height: 0 };
    page.target.dispatch('pointermove', { pointerId: 1, clientX: 78, clientY: 422 });
    const screenFallbackEvent = events[2] as PointerInputEvent | undefined;
    expect(screenFallbackEvent?.x).toBeCloseTo((78 * 300) / 390, 6);
    expect(screenFallbackEvent?.y).toBeCloseTo((422 * 150) / 844, 6);
    expect(bridge.screenInfoCalls).toBeGreaterThan(0);

    // 滚轮与键盘同样使用画布坐标换算。
    canvas.rect = { left: 0, top: 0, width: 150, height: 75 };
    page.target.dispatch('wheel', { clientX: 30, clientY: 15, deltaX: 1.5, deltaY: -2, timeStamp: 42 });
    expect(events[3]).toEqual({
      kind: 'wheel',
      deltaX: 1.5,
      deltaY: -2,
      x: 60,
      y: 30,
      timestampMs: 42,
    });

    // 页面没有屏幕信息能力时回退 client 坐标。
    const pageNoScreen = new FakePage();
    const platformNoScreen = createAndroidWebViewPlatform({ page: pageNoScreen });
    const noScreenEvents: InputEvent[] = [];
    platformNoScreen.input.onInput((event) => noScreenEvents.push(event));
    platformNoScreen.graphics.getScreenCanvas();
    pageNoScreen.target.dispatch('pointerdown', { pointerId: 1, clientX: 9, clientY: 8 });
    const noScreenEvent = noScreenEvents[0];
    expect(noScreenEvent).toMatchObject({ x: 9, y: 8 });
  });

  test('键盘事件：code 优先、key 回退、缺失 code/key 丢弃；repeat 默认 false', () => {
    const { platform, page } = makeHarness();
    const events: InputEvent[] = [];
    platform.input.onInput((event) => events.push(event));

    page.target.dispatch('keydown', { code: 'KeyA', key: 'a', repeat: true, timeStamp: 5 });
    page.target.dispatch('keyup', { key: 'Escape', timeStamp: 6 });
    page.target.dispatch('keydown', { timeStamp: 7 });
    page.target.dispatch('keyup', { code: '', key: '' });
    page.target.dispatch('keydown', { code: 'Enter' });

    expect(events).toEqual([
      { kind: 'key', phase: 'down', code: 'KeyA', key: 'a', repeat: true, timestampMs: 5 },
      { kind: 'key', phase: 'up', code: 'Escape', key: 'Escape', repeat: false, timestampMs: 6 },
      { kind: 'key', phase: 'down', code: 'Enter', key: '', repeat: false, timestampMs: 0 },
    ]);
  });

  test('监听器异常直接传播；dispose 注销全部监听且幂等；之后 onInput INVALID_STATE', () => {
    const { platform, page } = makeHarness();
    const boom = new Error('input listener boom');
    const unsub = platform.input.onInput(() => {
      throw boom;
    });
    let caught: unknown = null;
    try {
      page.target.dispatch('keydown', { code: 'KeyA' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(boom);
    unsub();

    const received: InputEvent[] = [];
    platform.input.onInput((event) => received.push(event));
    expect(page.target.totalListeners()).toBe(7);
    platform.input.dispose();
    expect(platform.input.disposed).toBe(true);
    expect(page.target.totalListeners()).toBe(0);
    page.target.dispatch('pointerdown', { pointerId: 1 });
    expect(received).toHaveLength(0);
    platform.input.dispose();
    expect(captureError(() => platform.input.onInput(() => {})).code).toBe('INVALID_STATE');
    expect(captureError(() => platform.input.onInput('x' as never)).code).toBe('INVALID_STATE');
  });

  test('事件注册中途抛错会回滚已注册监听并清理订阅；注销抛错包装 INTERNAL', () => {
    const added: string[] = [];
    const removed: string[] = [];
    const target: AndroidWebViewEventTargetLike = {
      addEventListener: (type) => {
        if (type === 'pointermove') throw new Error('add boom');
        added.push(type);
      },
      removeEventListener: (type) => {
        removed.push(type);
      },
    };
    const runtime: AndroidWebViewRuntime = {
      page: { inputTarget: target, maxTouchPoints: 1 },
    };
    const platform = createAndroidWebViewPlatform(runtime);
    const err = captureError(() => platform.input.onInput(() => {}));
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBeInstanceOf(Error);
    expect(added).toEqual(['pointerdown']);
    expect(removed).toEqual(['pointerdown']);

    // 回滚后订阅已清理，下一次 onInput 会重新尝试注册。
    const target2: AndroidWebViewEventTargetLike = {
      addEventListener: () => {},
      removeEventListener: () => {
        throw new Error('remove boom');
      },
    };
    const platform2 = createAndroidWebViewPlatform({
      page: { inputTarget: target2, maxTouchPoints: 1 },
    });
    const unsub = platform2.input.onInput(() => {});
    const removeErr = captureError(() => unsub());
    expect(removeErr.code).toBe('INTERNAL');
    expect(removeErr.cause).toBeInstanceOf(Error);
  });
});

// ──────────────────────────────────────────────────────────────────
// 音频
// ──────────────────────────────────────────────────────────────────

describe('AndroidWebViewAudioPlatform', () => {
  const validBuffer: AudioBufferLike = {
    sampleRate: 44100,
    numberOfChannels: 2,
    duration: 0.5,
    length: 22050,
  };

  test('能力由 page.audio 工厂方法存在性如实推导；webAudio 由胶水显式声明', () => {
    const { platform, page } = makeHarness();
    expect(platform.audio.capabilities).toEqual({
      streamPlayback: true,
      bufferPlayback: true,
      decode: true,
      webAudio: true,
      maxConcurrentVoices: 16,
    });
    expect(platform.audio.maxConcurrentVoices).toBe(16);

    const audio = page.audio as FakePageAudio;
    audio.webAudio = undefined;
    const platform2 = createAndroidWebViewPlatform({ bridge: new FakeBridge(), page });
    expect(platform2.audio.capabilities.webAudio).toBe(false);

    page.audio = null;
    const noAudio = createAndroidWebViewPlatform({ bridge: new FakeBridge(), page });
    expect(noAudio.audio.capabilities).toEqual({
      streamPlayback: false,
      bufferPlayback: false,
      decode: false,
      webAudio: false,
      maxConcurrentVoices: 0,
    });
    expect(captureError(() => noAudio.audio.createStreamPlayer()).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => noAudio.audio.createBufferPlayer()).code).toBe('CAPABILITY_UNAVAILABLE');
  });

  test('流式播放器：play / pause / stop / setVolume / setLoop 映射与状态；参数校验', async () => {
    const { platform, page } = makeHarness();
    const audio = page.audio as FakePageAudio;
    const player = platform.audio.createStreamPlayer();
    const stream = audio.createdStreams[0] as FakeStream;
    expect(player.state).toBe('idle');
    expect(player.disposed).toBe(false);
    expect(player.lastError).toBeNull();

    player.setVolume(0.3);
    player.setLoop(true);
    expect(stream.volumeCalls).toEqual([0.3]);
    expect(stream.loopCalls).toEqual([true]);

    player.play('bgm.mp3');
    expect(stream.playCalls).toEqual(['bgm.mp3']);
    expect(player.state).toBe('playing');
    player.pause();
    expect(stream.pauseCalls).toBe(1);
    expect(player.state).toBe('paused');
    player.stop();
    expect(stream.stopCalls).toBe(1);
    expect(player.state).toBe('stopped');
    player.stop();
    expect(player.state).toBe('stopped');

    expect(captureError(() => player.play('')).code).toBe('INVALID_ARGUMENT');
    for (const volume of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(captureError(() => player.setVolume(volume)).code).toBe('INVALID_ARGUMENT');
    }
    expect(captureError(() => player.setLoop('yes' as never)).code).toBe('INVALID_ARGUMENT');

    const playErr = new Error('play sync boom');
    stream.playError = playErr;
    const err = captureError(() => player.play('x.mp3'));
    expect(err.code).toBe('INTERNAL');
    expect(err.cause).toBe(playErr);

    stream.playError = null;
    stream.pauseError = new Error('pause boom');
    const pauseErr = captureError(() => player.pause());
    expect(pauseErr.code).toBe('INTERNAL');
    stream.pauseError = null;
    stream.stopError = new Error('stop boom');
    const stopErr = captureError(() => player.stop());
    expect(stopErr.code).toBe('INTERNAL');
  });

  test('流式异步播放拒绝记录 lastError 并回退 idle；旧 play 拒绝不覆盖新 play；onError 事件同样记录', async () => {
    const { platform, page } = makeHarness();
    const audio = page.audio as FakePageAudio;
    const player = platform.audio.createStreamPlayer();
    const stream = audio.createdStreams[0] as FakeStream;

    let rejectFirst: (err: unknown) => void = () => {};
    stream.playResult = new Promise<void>((_, reject) => {
      rejectFirst = reject;
    });
    player.play('first.mp3');
    expect(player.state).toBe('playing');
    rejectFirst(new Error('blocked by policy'));
    await flushAsync();
    expect(player.state).toBe('idle');
    expect(player.lastError).not.toBeNull();
    expect(player.lastError?.code).toBe('INTERNAL');
    expect(player.lastError?.details?.src).toBe('first.mp3');
    expect(player.lastError?.cause).toBeInstanceOf(Error);

    stream.playResult = undefined;
    player.play('second.mp3');
    expect(player.lastError).toBeNull();
    expect(player.state).toBe('playing');

    stream.emitError({ errMsg: 'decode failure' });
    expect(player.state).toBe('idle');
    expect(player.lastError?.code).toBe('INTERNAL');
    expect(player.lastError?.details?.errMsg).toBe('decode failure');

    // 旧 play 的迟到拒绝不覆盖新 play。
    let rejectOld: (err: unknown) => void = () => {};
    stream.playResult = new Promise<void>((_, reject) => {
      rejectOld = reject;
    });
    player.play('old.mp3');
    stream.playResult = undefined;
    player.play('new.mp3');
    const tokenBefore = player.lastError;
    rejectOld(new Error('late old failure'));
    await flushAsync();
    expect(player.state).toBe('playing');
    expect(player.lastError).toBe(tokenBefore);
  });

  test('流式播放器 dispose 幂等释放；缺失 setVolume / setLoop / dispose 的句柄按能力缺失处理', () => {
    const { platform, page } = makeHarness();
    const audio = page.audio as FakePageAudio;
    const player = platform.audio.createStreamPlayer();
    const stream = audio.createdStreams[0] as FakeStream;
    player.play('bgm.mp3');
    player.dispose();
    expect(player.disposed).toBe(true);
    expect(player.state).toBe('disposed');
    expect(stream.offErrorCalls).toBe(1);
    expect(stream.disposeCalls).toBe(1);
    expect(player.lastError).toBeNull();
    player.dispose();
    expect(stream.disposeCalls).toBe(1);
    expect(captureError(() => player.play('x')).code).toBe('INVALID_STATE');
    expect(captureError(() => player.pause()).code).toBe('INVALID_STATE');
    expect(captureError(() => player.stop()).code).toBe('INVALID_STATE');
    expect(captureError(() => player.setVolume(0.5)).code).toBe('INVALID_STATE');
    expect(captureError(() => player.setLoop(false)).code).toBe('INVALID_STATE');

    const minimalStream = {
      play: () => undefined,
      pause: () => {},
      stop: () => {},
    };
    const minimalAudio = new FakePageAudio();
    minimalAudio.streamFactoryOverride = minimalStream;
    const page2 = new FakePage();
    page2.audio = minimalAudio;
    const platform2 = createAndroidWebViewPlatform({ page: page2 });
    const minimalPlayer = platform2.audio.createStreamPlayer();
    expect(captureError(() => minimalPlayer.setVolume(0.5)).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => minimalPlayer.setLoop(true)).code).toBe('CAPABILITY_UNAVAILABLE');
    minimalPlayer.dispose();
    expect(minimalPlayer.disposed).toBe(true);
  });

  test('流式工厂抛错 / 返回非法句柄 / onError 注册抛错明确映射', () => {
    const audio = new FakePageAudio();
    const page = new FakePage();
    page.audio = audio;
    const platform = createAndroidWebViewPlatform({ page });

    audio.streamError = new Error('factory boom');
    const factoryErr = captureError(() => platform.audio.createStreamPlayer());
    expect(factoryErr.code).toBe('INTERNAL');
    expect(factoryErr.cause).toBe(audio.streamError);
    audio.streamError = null;

    audio.streamFactoryOverride = { play: 1 };
    const invalid = captureError(() => platform.audio.createStreamPlayer());
    expect(invalid.code).toBe('CAPABILITY_UNAVAILABLE');
    audio.streamFactoryOverride = undefined;

    const registerBoom = new Error('onError boom');
    audio.streamFactoryOverride = {
      play: () => {},
      pause: () => {},
      stop: () => {},
      onError: () => {
        throw registerBoom;
      },
    };
    const registerErr = captureError(() => platform.audio.createStreamPlayer());
    expect(registerErr.code).toBe('INTERNAL');
    expect(registerErr.cause).toBe(registerBoom);
  });

  test('缓冲播放器：AudioBufferLike 校验、play / stop / setVolume / setLoop / dispose 语义', () => {
    const { platform, page } = makeHarness();
    const audio = page.audio as FakePageAudio;
    const player = platform.audio.createBufferPlayer();
    const raw = audio.createdBuffers[0] as FakeBufferPlayer;
    expect(player.state).toBe('idle');

    player.play(validBuffer);
    expect(raw.played).toEqual([validBuffer]);
    expect(player.state).toBe('playing');
    player.setVolume(0.25);
    player.setLoop(false);
    expect(raw.volumeCalls).toEqual([0.25]);
    expect(raw.loopCalls).toEqual([false]);
    player.stop();
    expect(raw.stopCalls).toBe(1);
    expect(player.state).toBe('stopped');

    const badBuffers: unknown[] = [
      null,
      {},
      { ...validBuffer, sampleRate: 0 },
      { ...validBuffer, numberOfChannels: 0 },
      { ...validBuffer, duration: -1 },
      { ...validBuffer, length: 0 },
      { ...validBuffer, length: 1.5 },
    ];
    for (const bad of badBuffers) {
      const err = captureError(() => player.play(bad as AudioBufferLike));
      expect(err.code).toBe('INVALID_ARGUMENT');
    }
    expect(raw.played).toHaveLength(1);

    expect(captureError(() => player.setVolume(2)).code).toBe('INVALID_ARGUMENT');
    expect(captureError(() => player.setLoop(1 as never)).code).toBe('INVALID_ARGUMENT');
    raw.playError = new Error('buffer play boom');
    const playErr = captureError(() => player.play(validBuffer));
    expect(playErr.code).toBe('INTERNAL');
    raw.playError = null;
    raw.stopError = new Error('buffer stop boom');
    const stopErr = captureError(() => player.stop());
    expect(stopErr.code).toBe('INTERNAL');
    raw.stopError = null;

    player.dispose();
    expect(player.disposed).toBe(true);
    expect(player.state).toBe('disposed');
    expect(raw.disposeCalls).toBe(1);
    player.dispose();
    expect(raw.disposeCalls).toBe(1);
    expect(captureError(() => player.play(validBuffer)).code).toBe('INVALID_STATE');
    expect(captureError(() => player.stop()).code).toBe('INVALID_STATE');
    expect(captureError(() => player.setVolume(0.5)).code).toBe('INVALID_STATE');
    expect(captureError(() => player.setLoop(true)).code).toBe('INVALID_STATE');

    // 缺 setVolume / setLoop / dispose 的缓冲句柄。
    const minimalRaw = { play: () => {}, stop: () => {} };
    const minimalAudio = new FakePageAudio();
    minimalAudio.bufferFactoryOverride = minimalRaw;
    const page2 = new FakePage();
    page2.audio = minimalAudio;
    const platform2 = createAndroidWebViewPlatform({ page: page2 });
    const minimal = platform2.audio.createBufferPlayer();
    expect(captureError(() => minimal.setVolume(0.5)).code).toBe('CAPABILITY_UNAVAILABLE');
    expect(captureError(() => minimal.setLoop(true)).code).toBe('CAPABILITY_UNAVAILABLE');
    minimal.dispose();

    const factoryAudio = new FakePageAudio();
    factoryAudio.bufferError = new Error('buffer factory boom');
    const page3 = new FakePage();
    page3.audio = factoryAudio;
    const platform3 = createAndroidWebViewPlatform({ page: page3 });
    const factoryErr = captureError(() => platform3.audio.createBufferPlayer());
    expect(factoryErr.code).toBe('INTERNAL');
    factoryAudio.bufferError = null;
    factoryAudio.bufferFactoryOverride = { play: 1 };
    const invalid = captureError(() => platform3.audio.createBufferPlayer());
    expect(invalid.code).toBe('CAPABILITY_UNAVAILABLE');
  });

  test('decodeAudioData：同步 / Promise 结果、输入校验、失败与非法缓冲映射', async () => {
    const { platform, page } = makeHarness();
    const audio = page.audio as FakePageAudio;
    const decoded = await platform.audio.decodeAudioData(new ArrayBuffer(8));
    expect(decoded).toEqual(validBuffer);
    expect(audio.decodeCalls).toHaveLength(1);

    audio.decodeMode = 'promise';
    await expect(platform.audio.decodeAudioData(new ArrayBuffer(4))).resolves.toEqual(validBuffer);

    const empty = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(0)));
    expect(empty.code).toBe('INVALID_ARGUMENT');
    const notBuffer = await captureRejection(
      platform.audio.decodeAudioData(new Uint8Array(2) as unknown as ArrayBuffer),
    );
    expect(notBuffer.code).toBe('INVALID_ARGUMENT');

    audio.decodeMode = 'throw';
    audio.decodeError = new Error('decode boom');
    const decodeErr = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(4)));
    expect(decodeErr.code).toBe('INTERNAL');
    expect(decodeErr.cause).toBe(audio.decodeError);
    expect(decodeErr.details?.byteLength).toBe(4);

    audio.decodeMode = 'promise';
    audio.decodeError = new Error('async decode boom');
    const asyncErr = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(4)));
    expect(asyncErr.code).toBe('INTERNAL');
    expect(asyncErr.cause).toBe(audio.decodeError);
    audio.decodeError = null;

    audio.decodeMode = 'sync';
    audio.decodeResult = { sampleRate: 0 };
    const invalid = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(4)));
    expect(invalid.code).toBe('INTERNAL');

    audio.decodeResult = validBuffer;
    const engine = new EngineError('INVALID_ARGUMENT', 'decode engine');
    audio.decodeMode = 'throw';
    audio.decodeError = engine;
    const passthrough = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(4)));
    expect(passthrough).toBe(engine);
  });

  test('音频平台 dispose 释放全部播放器并关闭共享上下文；幂等；之后工厂 INVALID_STATE', async () => {
    const { platform, page } = makeHarness();
    const audio = page.audio as FakePageAudio;
    const stream = platform.audio.createStreamPlayer();
    const buffer = platform.audio.createBufferPlayer();
    expect(audio.createdStreams).toHaveLength(1);
    expect(audio.createdBuffers).toHaveLength(1);
    expect(audio.closeCalls).toBe(0);

    platform.audio.dispose();
    expect(platform.audio.disposed).toBe(true);
    expect(stream.disposed).toBe(true);
    expect(buffer.disposed).toBe(true);
    expect(audio.createdStreams[0]?.disposeCalls).toBe(1);
    expect(audio.createdBuffers[0]?.disposeCalls).toBe(1);
    expect(audio.closeCalls).toBe(1);
    platform.audio.dispose();
    expect(audio.closeCalls).toBe(1);
    expect(captureError(() => platform.audio.createStreamPlayer()).code).toBe('INVALID_STATE');
    expect(captureError(() => platform.audio.createBufferPlayer()).code).toBe('INVALID_STATE');
    const decodeAfter = await captureRejection(platform.audio.decodeAudioData(new ArrayBuffer(4)));
    expect(decodeAfter.code).toBe('INVALID_STATE');

    // close 返回 rejected Promise 不产生未处理错误；同步抛错收集并在清理后抛出。
    const audio2 = new FakePageAudio();
    audio2.closeResult = Promise.reject(new Error('close rejected'));
    const page2 = new FakePage();
    page2.audio = audio2;
    const platform2 = createAndroidWebViewPlatform({ page: page2 });
    const stream2 = platform2.audio.createStreamPlayer();
    platform2.audio.dispose();
    await flushAsync();
    expect(stream2.disposed).toBe(true);
    expect(audio2.closeCalls).toBe(1);

    const audio3 = new FakePageAudio();
    audio3.closeError = new Error('close sync boom');
    const page3 = new FakePage();
    page3.audio = audio3;
    const platform3 = createAndroidWebViewPlatform({ page: page3 });
    const stream3 = platform3.audio.createStreamPlayer();
    const closeErr = captureError(() => platform3.audio.dispose());
    expect(closeErr.code).toBe('INTERNAL');
    expect(stream3.disposed).toBe(true);
  });
});

// ──────────────────────────────────────────────────────────────────
// 平台 dispose 与整体行为
// ──────────────────────────────────────────────────────────────────

describe('AndroidWebViewPlatform dispose', () => {
  test('幂等清理帧 / 生命周期 / 输入 / 音频，但不销毁上层图形上下文', () => {
    const { platform, bridge, page } = makeHarness();
    const canvas = platform.graphics.getScreenCanvas() as FakeCanvas;
    const gl = platform.graphics.createGraphicsContext(canvas, 'webgl2');
    expect(gl).not.toBeNull();

    const frameId = platform.frame.requestFrame(() => {});
    platform.lifecycle.onShow(() => {});
    platform.lifecycle.onHide(() => {});
    platform.input.onInput(() => {});
    const stream = platform.audio.createStreamPlayer();
    const buffer = platform.audio.createBufferPlayer();
    buffer.play(validBufferForDispose);
    expect(platform.disposed).toBe(false);

    platform.dispose();
    platform.dispose();
    expect(platform.disposed).toBe(true);
    expect(page.rafCancelled).toContain(frameId);
    expect(bridge.resumeListeners.size).toBe(0);
    expect(bridge.pauseListeners.size).toBe(0);
    expect(page.target.totalListeners()).toBe(0);
    expect(stream.disposed).toBe(true);
    expect(buffer.disposed).toBe(true);
    expect((page.audio as FakePageAudio).closeCalls).toBe(1);

    // 图形上下文归上层所有：平台 dispose 不销毁上下文 / 不重复创建。
    expect(canvas.contextCalls).toHaveLength(1);
    expect(platform.graphics.getScreenCanvas()).toBe(canvas);
    expect(platform.graphics.createGraphicsContext(canvas, 'webgl2')).toBe(gl);

    expect(captureError(() => platform.frame.requestFrame(() => {})).code).toBe('INVALID_STATE');
    expect(captureError(() => platform.lifecycle.onShow(() => {})).code).toBe('INVALID_STATE');
    expect(captureError(() => platform.input.onInput(() => {})).code).toBe('INVALID_STATE');
    expect(captureError(() => platform.audio.createStreamPlayer()).code).toBe('INVALID_STATE');
  });

  test('子清理出错仍继续清理其余子平台并抛出首个 ENGINE 错误', () => {
    const { platform, bridge, page } = makeHarness();
    (page.audio as FakePageAudio).closeError = new Error('audio close failed');
    const stream = platform.audio.createStreamPlayer();
    platform.frame.requestFrame(() => {});
    platform.lifecycle.onShow(() => {});
    platform.input.onInput(() => {});

    const err = captureError(() => platform.dispose());
    expect(err.code).toBe('INTERNAL');
    expect(err.message).toContain('audio close');
    expect(platform.disposed).toBe(true);
    expect(stream.disposed).toBe(true);
    expect(bridge.resumeListeners.size).toBe(0);
    expect(page.target.totalListeners()).toBe(0);
    expect(page.rafCancelled.length).toBeGreaterThan(0);
  });
});

const validBufferForDispose: AudioBufferLike = {
  sampleRate: 48000,
  numberOfChannels: 1,
  duration: 0.1,
  length: 4800,
};
