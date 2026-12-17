import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

import { EngineError } from '../packages/core/src/index';
import {
  BrowserPlatform,
  HeadlessPlatform,
  type BrowserDocumentLike,
  type BrowserFetchHeadersLike,
  type BrowserFetchInitLike,
  type BrowserFetchLike,
  type BrowserFetchResponseLike,
  type BrowserPlatformOptions,
  type BrowserStorageLike,
  type BrowserWindowLike,
  type CanvasLike,
  type ImageLike,
  type ScreenInfo,
} from '../packages/platform/src/index';

// ── 测试夹具（不依赖 DOM） ─────────────────────────────────────────

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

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

  dispatch(type: string, event: unknown = {}): void {
    const set = this.listeners.get(type);
    if (set === undefined) return;
    for (const listener of [...set]) listener(event);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

class FakeCanvas implements CanvasLike {
  width = 300;
  height = 150;
  readonly contextCalls: Array<{ contextId: string; options: unknown }> = [];
  private readonly contextResults = new Map<string, unknown | null>();

  getContext(contextId: string, options?: unknown): unknown | null {
    this.contextCalls.push({ contextId, options });
    return this.contextResults.get(contextId) ?? null;
  }

  setContextResult(contextId: string, result: unknown | null): void {
    this.contextResults.set(contextId, result);
  }
}

class FakeImage implements ImageLike {
  src = '';
}

class FakeBody {
  readonly appended: unknown[] = [];

  appendChild(node: unknown): unknown {
    this.appended.push(node);
    return node;
  }
}

class FakeDocument extends FakeEventTarget implements BrowserDocumentLike {
  visibilityState = 'visible';
  readonly elements = new Map<string, unknown>();
  readonly created: string[] = [];
  readonly body = new FakeBody();

  getElementById(id: string): unknown {
    return this.elements.get(id) ?? null;
  }

  createElement(tagName: string): unknown {
    this.created.push(tagName);
    if (tagName === 'canvas') return new FakeCanvas();
    if (tagName === 'img') return new FakeImage();
    return {};
  }
}

class FakeWindow extends FakeEventTarget implements BrowserWindowLike {
  innerWidth = 1280;
  innerHeight = 720;
  devicePixelRatio = 2;
  readonly rafCallbacks = new Map<number, (timeMs: number) => void>();
  readonly cancelled: number[] = [];
  private nextRafId = 1;

  requestAnimationFrame(callback: (timeMs: number) => void): number {
    const id = this.nextRafId;
    this.nextRafId += 1;
    this.rafCallbacks.set(id, callback);
    return id;
  }

  cancelAnimationFrame(id: number): void {
    this.cancelled.push(id);
    this.rafCallbacks.delete(id);
  }

  fireFrame(timeMs: number): void {
    const callbacks = [...this.rafCallbacks.values()];
    this.rafCallbacks.clear();
    for (const callback of callbacks) callback(timeMs);
  }
}

class FakeStorage implements BrowserStorageLike {
  private readonly data = new Map<string, string>();

  get length(): number {
    return this.data.size;
  }

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }

  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null;
  }
}

function makeResponse(
  options: {
    readonly status?: number;
    readonly ok?: boolean;
    readonly body?: string;
    readonly headers?: BrowserFetchResponseLike['headers'];
  } = {},
): BrowserFetchResponseLike {
  const status = options.status ?? 200;
  const body = options.body ?? '';
  return {
    status,
    ...(options.ok === undefined ? {} : { ok: options.ok }),
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    async arrayBuffer(): Promise<ArrayBuffer> {
      const encoded = new TextEncoder().encode(body);
      return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
    },
    async text(): Promise<string> {
      return body;
    },
    async json(): Promise<unknown> {
      return JSON.parse(body) as unknown;
    },
  };
}

interface TestEnv {
  readonly win: FakeWindow;
  readonly doc: FakeDocument;
  readonly storage: FakeStorage;
  readonly fetchCalls: Array<{ readonly url: string; readonly init: BrowserFetchInitLike }>;
  readonly options: BrowserPlatformOptions;
}

function createEnv(
  handler?: (url: string, init: BrowserFetchInitLike) => Promise<BrowserFetchResponseLike>,
): TestEnv {
  const win = new FakeWindow();
  const doc = new FakeDocument();
  const storage = new FakeStorage();
  const fetchCalls: Array<{ readonly url: string; readonly init: BrowserFetchInitLike }> = [];
  const fetch: BrowserFetchLike = (url, init) => {
    fetchCalls.push({ url, init });
    if (handler !== undefined) return handler(url, init);
    return Promise.resolve(makeResponse({ body: 'ok' }));
  };
  const options: BrowserPlatformOptions = {
    window: win,
    document: doc,
    navigator: {},
    location: { href: 'https://example.test/game' },
    localStorage: storage,
    fetch,
    Worker: null,
  };
  return { win, doc, storage, fetchCalls, options };
}

function captureError(fn: () => unknown): EngineError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(EngineError);
    return err as EngineError;
  }
  throw new Error('expected function to throw');
}

async function captureRejection(promise: Promise<unknown>): Promise<EngineError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(EngineError);
    return err as EngineError;
  }
  throw new Error('expected promise to reject');
}

// ── 测试 ──────────────────────────────────────────────────────────

describe('BrowserPlatform 基本属性与能力', () => {
  test('type / info / capabilities 如实反映注入环境', () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);

    expect(platform.type).toBe('browser');
    expect(platform.info).toEqual({ name: 'browser', headless: false });
    expect(platform.capabilities).toEqual({
      packageFiles: false,
      userFileSystem: false,
      persistentStorage: true,
      network: true,
      subpackages: false,
      worker: false,
      accurateProcessMemory: false,
      accurateGpuMemory: false,
    });
    expect(platform.location).toEqual({ href: 'https://example.test/game' });
    expect(platform.input.capabilities).toEqual({
      pointer: true,
      touch: false,
      keyboard: true,
      wheel: true,
      multiTouch: false,
    });
  });

  test('audio 能力如实：注入环境无音频构造器时全 false、voice 预算 0', () => {
    const platform = new BrowserPlatform(createEnv().options);
    expect(platform.audio.capabilities).toEqual({
      streamPlayback: false,
      bufferPlayback: false,
      decode: false,
      webAudio: false,
      maxConcurrentVoices: 0,
    });
    expect(platform.audio.maxConcurrentVoices).toBe(0);
  });

  test('worker capability 按 Worker 构造器是否存在', () => {
    const env = createEnv();
    const withWorker = new BrowserPlatform({ ...env.options, Worker: class FakeWorker {} });
    expect(withWorker.capabilities.worker).toBe(true);

    const withoutWorker = new BrowserPlatform({ ...env.options, Worker: null });
    expect(withoutWorker.capabilities.worker).toBe(false);
  });

  test('不注入环境时在无 DOM 的 Bun 中构造不抛错，缺失能力报 CAPABILITY_UNAVAILABLE', () => {
    const platform = new BrowserPlatform();
    expect(platform.type).toBe('browser');
    expect(platform.graphics.probeGPU()).toBeNull();
    // Bun 宿主可能提供全局 fetch / Worker：capabilities 按真实探测结果，不硬编码
    expect(typeof platform.capabilities.network).toBe('boolean');
    expect(typeof platform.capabilities.worker).toBe('boolean');

    const canvasErr = captureError(() => platform.graphics.getScreenCanvas());
    expect(canvasErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(canvasErr.hint).toBeDefined();

    const screenErr = captureError(() => platform.graphics.getScreenInfo());
    expect(screenErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(screenErr.hint).toBeDefined();
  });

  test('无 DOM / 无 localStorage / 无 fetch 环境：构造不抛错，capabilities 为 false，操作报 CAPABILITY_UNAVAILABLE', async () => {
    const platform = new BrowserPlatform({
      window: null,
      document: null,
      navigator: null,
      location: null,
      localStorage: null,
      fetch: null,
      Worker: null,
    });

    expect(platform.capabilities.persistentStorage).toBe(false);
    expect(platform.capabilities.network).toBe(false);
    expect(platform.capabilities.worker).toBe(false);
    expect(platform.capabilities.packageFiles).toBe(false);
    expect(platform.capabilities.userFileSystem).toBe(false);
    expect(platform.input.capabilities).toEqual({
      pointer: false,
      touch: false,
      keyboard: false,
      wheel: false,
      multiTouch: false,
    });

    const storageErr = await captureRejection(platform.storage.get('slot'));
    expect(storageErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(storageErr.hint).toContain('localStorage');
    await expect(platform.storage.set('slot', 1)).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    await expect(platform.storage.remove('slot')).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });
    await expect(platform.storage.keys()).rejects.toMatchObject({ code: 'CAPABILITY_UNAVAILABLE' });

    const netErr = await captureRejection(platform.net.request({ url: 'https://example.test' }));
    expect(netErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(netErr.hint).toContain('fetch');
    expect(platform.net.loadPackage).toBeUndefined();
    expect(platform.net.preDownloadPackage).toBeUndefined();

    const frameErr = captureError(() => platform.frame.requestFrame(() => {}));
    expect(frameErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(frameErr.hint).toContain('requestAnimationFrame');

    const cancelErr = captureError(() => platform.frame.cancelFrame(1));
    expect(cancelErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(cancelErr.hint).toContain('cancelAnimationFrame');
  });
});

describe('BrowserGraphicsPlatform：Canvas / Image', () => {
  test('getScreenCanvas 优先使用注入的 screenCanvas，并全局缓存', () => {
    const env = createEnv();
    const injected = new FakeCanvas();
    const platform = new BrowserPlatform({ ...env.options, screenCanvas: injected });

    const first = platform.graphics.getScreenCanvas();
    const second = platform.graphics.getScreenCanvas();
    expect(first).toBe(injected);
    expect(second).toBe(injected);
    expect(env.doc.created).toEqual([]);
  });

  test('getScreenCanvas 其次查找 id=game-canvas，并缓存', () => {
    const env = createEnv();
    const existing = new FakeCanvas();
    env.doc.elements.set('game-canvas', existing);
    const platform = new BrowserPlatform(env.options);

    expect(platform.graphics.getScreenCanvas()).toBe(existing);
    expect(platform.graphics.getScreenCanvas()).toBe(existing);
    expect(env.doc.created).toEqual([]);
  });

  test('getScreenCanvas 缺省 createElement("canvas")、挂载 body，且多次调用只创建一次', () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);

    const first = platform.graphics.getScreenCanvas();
    const second = platform.graphics.getScreenCanvas();
    expect(first).toBe(second);
    expect(env.doc.created).toEqual(['canvas']);
    expect(env.doc.body.appended).toEqual([first]);
  });

  test('getScreenCanvas 无 document 且无注入时抛 CAPABILITY_UNAVAILABLE', () => {
    const platform = new BrowserPlatform({ ...createEnv().options, document: null });
    const err = captureError(() => platform.graphics.getScreenCanvas());
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.hint).toBeDefined();
  });

  test('createCanvas 创建新 canvas 并设置尺寸；无 document 抛 CAPABILITY_UNAVAILABLE', () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);
    const canvas = platform.graphics.createCanvas(64, 32);
    expect(canvas.width).toBe(64);
    expect(canvas.height).toBe(32);
    expect(env.doc.created).toEqual(['canvas']);

    const invalid = captureError(() => platform.graphics.createCanvas(0, 32));
    expect(invalid.code).toBe('INVALID_ARGUMENT');

    const noDoc = new BrowserPlatform({ ...createEnv().options, document: null });
    const err = captureError(() => noDoc.graphics.createCanvas(16, 16));
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.hint).toBeDefined();
  });

  test('createImage 使用 createElement("img") 或注入工厂；无 document 抛 CAPABILITY_UNAVAILABLE', () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);
    const image = platform.graphics.createImage();
    expect(env.doc.created).toEqual(['img']);
    expect(image.src).toBe('');

    const custom = new FakeImage();
    custom.src = 'custom.png';
    const withFactory = new BrowserPlatform({ ...env.options, createImage: () => custom });
    expect(withFactory.graphics.createImage()).toBe(custom);

    const noDoc = new BrowserPlatform({ ...createEnv().options, document: null });
    const err = captureError(() => noDoc.graphics.createImage());
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.hint).toBeDefined();
  });
});

describe('BrowserGraphicsPlatform：GPU 探测与上下文', () => {
  test('probeGPU 有 / 无 navigator.gpu 时如实报告', () => {
    const env = createEnv();
    const gpu = { requestAdapter: () => Promise.resolve(null) };

    const withGpu = new BrowserPlatform({ ...env.options, navigator: { gpu } });
    expect(withGpu.graphics.probeGPU()).toEqual({ raw: gpu });

    const withoutGpu = new BrowserPlatform({ ...env.options, navigator: {} });
    expect(withoutGpu.graphics.probeGPU()).toBeNull();

    const noNavigator = new BrowserPlatform({ ...env.options, navigator: null });
    expect(noNavigator.graphics.probeGPU()).toBeNull();
  });

  test('createGraphicsContext("webgl2") 调用 canvas.getContext("webgl2", options) 并返回 { kind, raw }', () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);
    const canvas = new FakeCanvas();
    const rawGl = { marker: 'raw-webgl2-context' };
    canvas.setContextResult('webgl2', rawGl);

    const options = { alpha: false, antialias: true, powerPreference: 'high-performance' as const };
    const context = platform.graphics.createGraphicsContext(canvas, 'webgl2', options);
    expect(context).toEqual({ kind: 'webgl2', raw: rawGl });
    expect(canvas.contextCalls).toEqual([{ contextId: 'webgl2', options }]);

    const unavailable = new FakeCanvas();
    expect(platform.graphics.createGraphicsContext(unavailable, 'webgl2')).toBeNull();
    expect(unavailable.contextCalls).toEqual([{ contextId: 'webgl2', options: undefined }]);
  });

  test('createGraphicsContext("webgpu")：GPU 入口存在时返回真实 GPUCanvasContext raw；无 GPU 入口时不触碰 Canvas', () => {
    const env = createEnv();
    const gpu = { marker: 'navigator.gpu' };

    // 有 GPU 入口：调用 canvas.getContext('webgpu') 并返回 { kind, raw }。
    const withGpu = new BrowserPlatform({ ...env.options, navigator: { gpu } });
    const canvas = new FakeCanvas();
    const rawContext = { marker: 'webgpu-canvas-context' };
    canvas.setContextResult('webgpu', rawContext);
    expect(withGpu.graphics.probeGPU()).toEqual({ raw: gpu });
    expect(withGpu.graphics.createGraphicsContext(canvas, 'webgpu')).toEqual({
      kind: 'webgpu',
      raw: rawContext,
    });
    expect(canvas.contextCalls).toContainEqual({ contextId: 'webgpu', options: undefined });

    // GPU 入口不存在：返回 null，且不调用 getContext（不在不支持的平台伪造/触碰）。
    const noGpu = new BrowserPlatform(env.options);
    const canvas2 = new FakeCanvas();
    canvas2.setContextResult('webgpu', rawContext);
    expect(noGpu.graphics.createGraphicsContext(canvas2, 'webgpu')).toBeNull();
    expect(canvas2.contextCalls).toEqual([]);

    // GPU 入口存在但 getContext 返回 null：如实返回 null。
    const canvas3 = new FakeCanvas();
    canvas3.setContextResult('webgpu', null);
    expect(withGpu.graphics.createGraphicsContext(canvas3, 'webgpu')).toBeNull();
  });
});

describe('BrowserPlatform：ScreenInfo', () => {
  test('尺寸 / DPR / orientation / 默认 safeArea', () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);
    expect(platform.graphics.getScreenInfo()).toEqual({
      width: 1280,
      height: 720,
      dpr: 2,
      orientation: 'landscape',
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    });
  });

  test('竖屏、安全区、devicePixelRatio 覆盖与默认 DPR 1', () => {
    const env = createEnv();
    env.win.innerWidth = 390;
    env.win.innerHeight = 844;
    env.win.devicePixelRatio = 3;
    const safeArea = { top: 44, right: 0, bottom: 34, left: 0 };
    const platform = new BrowserPlatform({ ...env.options, safeArea, devicePixelRatio: 2 });

    expect(platform.graphics.getScreenInfo()).toEqual({
      width: 390,
      height: 844,
      dpr: 2,
      orientation: 'portrait',
      safeArea,
    });

    env.win.devicePixelRatio = 0;
    const fallback = new BrowserPlatform(env.options);
    expect(fallback.graphics.getScreenInfo().dpr).toBe(1);
  });

  test('无 window 时 getScreenInfo 抛 CAPABILITY_UNAVAILABLE', () => {
    const platform = new BrowserPlatform({ ...createEnv().options, window: null });
    const err = captureError(() => platform.graphics.getScreenInfo());
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.hint).toBeDefined();
  });
});

describe('BrowserFramePlatform', () => {
  test('requestFrame / cancelFrame 映射到 fake window rAF', () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);
    const times: number[] = [];

    const id = platform.frame.requestFrame((timeMs) => times.push(timeMs));
    expect(id).toBe(1);
    expect(env.win.rafCallbacks.size).toBe(1);

    env.win.fireFrame(16.5);
    expect(times).toEqual([16.5]);

    const id2 = platform.frame.requestFrame(() => {});
    platform.frame.cancelFrame(id2);
    expect(env.win.cancelled).toEqual([id2]);
    expect(env.win.rafCallbacks.size).toBe(0);
  });

  test('缺少 rAF 时抛 CAPABILITY_UNAVAILABLE 而不是 ReferenceError', () => {
    const env = createEnv();
    const platform = new BrowserPlatform({
      ...env.options,
      window: { innerWidth: 320, innerHeight: 240 },
    });
    const requestErr = captureError(() => platform.frame.requestFrame(() => {}));
    expect(requestErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(requestErr.hint).toContain('requestAnimationFrame');

    const cancelErr = captureError(() => platform.frame.cancelFrame(1));
    expect(cancelErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(cancelErr.hint).toContain('cancelAnimationFrame');
  });
});

describe('BrowserLifecyclePlatform', () => {
  test('visibilitychange 映射 onShow / onHide，取消订阅后移除监听', () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);
    const events: string[] = [];

    const offShow = platform.lifecycle.onShow(() => events.push('show'));
    const offHide = platform.lifecycle.onHide(() => events.push('hide'));
    expect(env.doc.listenerCount('visibilitychange')).toBe(1);
    expect(env.win.listenerCount('pagehide')).toBe(1);
    expect(env.win.listenerCount('pageshow')).toBe(1);

    env.doc.visibilityState = 'hidden';
    env.doc.dispatch('visibilitychange');
    env.doc.visibilityState = 'visible';
    env.doc.dispatch('visibilitychange');
    expect(events).toEqual(['hide', 'show']);

    offShow();
    offHide();
    expect(env.doc.listenerCount('visibilitychange')).toBe(0);
    expect(env.win.listenerCount('pagehide')).toBe(0);
    expect(env.win.listenerCount('pageshow')).toBe(0);

    env.doc.visibilityState = 'hidden';
    env.doc.dispatch('visibilitychange');
    expect(events).toEqual(['hide', 'show']);
  });

  test('pagehide / pageshow 补充映射 hide / show', () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);
    const events: string[] = [];
    const offShow = platform.lifecycle.onShow(() => events.push('show'));
    const offHide = platform.lifecycle.onHide(() => events.push('hide'));

    env.win.dispatch('pagehide');
    env.win.dispatch('pageshow');
    expect(events).toEqual(['hide', 'show']);

    offShow();
    offHide();
  });

  test('onResize 重新计算 ScreenInfo 并通知；取消订阅后移除 resize 监听', () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);
    const infos: ScreenInfo[] = [];
    const off = platform.lifecycle.onResize((info) => infos.push(info));
    expect(env.win.listenerCount('resize')).toBe(1);

    env.win.innerWidth = 390;
    env.win.innerHeight = 844;
    env.win.devicePixelRatio = 3;
    env.win.dispatch('resize');

    expect(infos).toHaveLength(1);
    expect(infos[0]).toEqual({
      width: 390,
      height: 844,
      dpr: 3,
      orientation: 'portrait',
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    });

    off();
    expect(env.win.listenerCount('resize')).toBe(0);
    env.win.dispatch('resize');
    expect(infos).toHaveLength(1);
  });

  test('无事件源时订阅抛 CAPABILITY_UNAVAILABLE', () => {
    const platform = new BrowserPlatform({
      ...createEnv().options,
      window: null,
      document: null,
    });

    expect(captureError(() => platform.lifecycle.onShow(() => {})).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
    expect(captureError(() => platform.lifecycle.onHide(() => {})).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
    expect(captureError(() => platform.lifecycle.onResize(() => {})).code).toBe(
      'CAPABILITY_UNAVAILABLE',
    );
  });
});

describe('BrowserStoragePlatform', () => {
  test('get / set / remove / keys 与 MemoryStorage 一致的 JSON 语义', async () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);

    expect(await platform.storage.get('missing')).toBeUndefined();

    await platform.storage.set('slot1', { gold: 10 });
    expect(env.storage.getItem('slot1')).toBe('{"gold":10}');
    expect(await platform.storage.get('slot1')).toEqual({ gold: 10 });

    await platform.storage.set('slot2', [1, 2, 3]);
    expect((await platform.storage.keys()).sort()).toEqual(['slot1', 'slot2']);

    await platform.storage.remove('slot1');
    expect(await platform.storage.keys()).toEqual(['slot2']);

    await platform.storage.set('slot2', undefined);
    expect(await platform.storage.get('slot2')).toBeUndefined();
    expect(await platform.storage.keys()).toEqual([]);
    expect(env.storage.getItem('slot2')).toBeNull();
  });

  test('写入 undefined（或不可 JSON 序列化值）等同删除', async () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);
    await platform.storage.set('fn', () => 1);
    expect(await platform.storage.get('fn')).toBeUndefined();
    expect(await platform.storage.keys()).toEqual([]);
  });

  test('缺少 localStorage 时所有操作报 CAPABILITY_UNAVAILABLE', async () => {
    const platform = new BrowserPlatform({ ...createEnv().options, localStorage: null });
    expect(platform.capabilities.persistentStorage).toBe(false);

    for (const operation of [
      platform.storage.get('k'),
      platform.storage.set('k', 1),
      platform.storage.remove('k'),
      platform.storage.keys(),
    ]) {
      const err = await captureRejection(operation);
      expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
      expect(err.hint).toBeDefined();
    }
  });
});

describe('BrowserFilePlatform', () => {
  test('如实声明无文件系统能力，所有方法报 CAPABILITY_UNAVAILABLE 且不伪造路径', async () => {
    const platform = new BrowserPlatform(createEnv().options);
    expect(platform.capabilities.packageFiles).toBe(false);
    expect(platform.capabilities.userFileSystem).toBe(false);
    expect(platform.fs.userDataPath).toBe('');

    const operations: Promise<unknown>[] = [
      platform.fs.readPackageFile('assets/a.bin'),
      platform.fs.readUserFile('save/slot.json'),
      platform.fs.writeUserFile('save/slot.json', new ArrayBuffer(4)),
      platform.fs.removeUserFile('save/slot.json'),
      platform.fs.exists('save/slot.json'),
      platform.fs.exists('assets/a.bin', 'package'),
      platform.fs.getQuota(),
    ];
    for (const operation of operations) {
      const err = await captureRejection(operation);
      expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
      expect(err.hint).toBeDefined();
    }
  });
});

describe('BrowserNetworkPlatform', () => {
  test('request 透传 method / headers / body / timeout，并归一化 ResponseLike', async () => {
    const headers: BrowserFetchHeadersLike = {
      forEach(callback) {
        callback('application/json', 'Content-Type');
        callback('trace-1', 'X-Trace');
      },
    };
    const payload = '{"ok":true}';
    const env = createEnv(async (url) =>
      makeResponse({
        status: 201,
        body: url.endsWith('/api') ? payload : 'unexpected',
        headers,
      }),
    );
    const platform = new BrowserPlatform(env.options);

    const response = await platform.net.request({
      url: 'https://example.test/api',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Custom': '1' },
      body: '{"a":1}',
      timeoutMs: 1000,
    });

    expect(env.fetchCalls).toHaveLength(1);
    const call = env.fetchCalls[0]!;
    expect(call.url).toBe('https://example.test/api');
    expect(call.init.method).toBe('POST');
    expect(call.init.headers).toEqual({ 'Content-Type': 'application/json', 'X-Custom': '1' });
    expect(call.init.body).toBe('{"a":1}');
    expect(call.init.signal).toBeDefined();

    expect(response.status).toBe(201);
    expect(response.ok).toBe(true);
    expect(response.headers).toEqual({ 'content-type': 'application/json', 'x-trace': 'trace-1' });
    expect(await response.text()).toBe(payload);
    expect(await response.json()).toEqual({ ok: true });
    expect(new TextDecoder().decode(await response.arrayBuffer())).toBe(payload);
  });

  test('默认 GET、无 body；ok 按 status 推导；普通对象 headers 归一化为小写', async () => {
    const env = createEnv(async () =>
      makeResponse({
        status: 404,
        body: 'not found',
        headers: { 'Content-Type': 'text/plain', 'X-Code': 'missing' },
      }),
    );
    const platform = new BrowserPlatform(env.options);
    const response = await platform.net.request({ url: 'https://example.test/missing' });

    const call = env.fetchCalls[0]!;
    expect(call.init.method).toBe('GET');
    expect(call.init.headers).toEqual({});
    expect(call.init.body).toBeUndefined();
    expect(response.status).toBe(404);
    expect(response.ok).toBe(false);
    expect(response.headers).toEqual({ 'content-type': 'text/plain', 'x-code': 'missing' });
  });

  test('支持显式 ok 字段与 fetch rejection 包装', async () => {
    const env = createEnv(async (url) => {
      if (url.endsWith('/checked')) {
        return makeResponse({ status: 500, ok: true, body: 'ok-override' });
      }
      throw new Error('offline');
    });
    const platform = new BrowserPlatform(env.options);

    const response = await platform.net.request({ url: 'https://example.test/checked' });
    expect(response.ok).toBe(true);
    expect(response.status).toBe(500);

    const err = await captureRejection(platform.net.request({ url: 'https://example.test/fail' }));
    expect(err.code).toBe('INTERNAL');
    expect(err.message).toContain('offline');
    expect(err.cause).toBeInstanceOf(Error);
    expect(err.hint).toBeDefined();
  });

  test('timeoutMs 到期拒绝请求并尝试 abort signal', async () => {
    let capturedSignal: unknown;
    const env = createEnv((_url, init) => {
      capturedSignal = init.signal;
      return new Promise<BrowserFetchResponseLike>(() => {});
    });
    const platform = new BrowserPlatform(env.options);

    const err = await captureRejection(
      platform.net.request({ url: 'https://example.test/slow', timeoutMs: 10 }),
    );
    expect(err.code).toBe('INTERNAL');
    expect(err.message).toContain('timed out after 10ms');
    expect(err.details).toMatchObject({
      url: 'https://example.test/slow',
      timeoutMs: 10,
      reason: 'timeout',
    });
    expect((capturedSignal as { aborted?: boolean } | undefined)?.aborted).toBe(true);
  });

  test('非法 url / timeoutMs 报 INVALID_ARGUMENT；缺少 fetch 报 CAPABILITY_UNAVAILABLE', async () => {
    const env = createEnv();
    const platform = new BrowserPlatform(env.options);

    const emptyUrl = await captureRejection(platform.net.request({ url: '' }));
    expect(emptyUrl.code).toBe('INVALID_ARGUMENT');

    const badTimeout = await captureRejection(
      platform.net.request({ url: 'https://example.test', timeoutMs: 0 }),
    );
    expect(badTimeout.code).toBe('INVALID_ARGUMENT');

    const noFetch = new BrowserPlatform({ ...env.options, fetch: null });
    expect(noFetch.capabilities.network).toBe(false);
    const err = await captureRejection(noFetch.net.request({ url: 'https://example.test' }));
    expect(err.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(err.hint).toContain('fetch');
  });
});

describe('HeadlessPlatform.graphics stub', () => {
  test('如实表达无 GPU / 无 Canvas：probe 与 context 为 null，创建抛 CAPABILITY_UNAVAILABLE', () => {
    const platform = new HeadlessPlatform();
    expect(platform.graphics.probeGPU()).toBeNull();
    const canvas = new FakeCanvas();
    expect(platform.graphics.createGraphicsContext(canvas, 'webgl2')).toBeNull();
    expect(platform.graphics.createGraphicsContext(canvas, 'webgpu')).toBeNull();

    const screenErr = captureError(() => platform.graphics.getScreenCanvas());
    expect(screenErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(screenErr.hint).toBeDefined();

    const canvasErr = captureError(() => platform.graphics.createCanvas(64, 64));
    expect(canvasErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(canvasErr.hint).toBeDefined();

    const imageErr = captureError(() => platform.graphics.createImage());
    expect(imageErr.code).toBe('CAPABILITY_UNAVAILABLE');
    expect(imageErr.hint).toBeDefined();
  });

  test('getScreenInfo 返回当前 HEADLESS 屏幕信息并随 resize 更新', () => {
    const platform = new HeadlessPlatform();
    expect(platform.graphics.getScreenInfo()).toEqual(platform.screen);
    expect(platform.graphics.getScreenInfo()).toEqual({
      width: 1280,
      height: 720,
      dpr: 1,
      orientation: 'landscape',
      safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    });

    platform.resize({ width: 390, height: 844, orientation: 'portrait' });
    expect(platform.graphics.getScreenInfo()).toEqual(platform.screen);
    expect(platform.graphics.getScreenInfo().width).toBe(390);
    expect(platform.graphics.getScreenInfo().orientation).toBe('portrait');

    // 原有 capabilities 语义不变
    expect(platform.capabilities.network).toBe(false);
    expect(platform.capabilities.persistentStorage).toBe(false);
    expect(platform.capabilities.userFileSystem).toBe(true);
  });
});

describe('Browser Platform 静态边界', () => {
  const repoRoot = resolve(import.meta.dir, '..');
  const browserPath = resolve(repoRoot, 'packages', 'platform', 'src', 'browser.ts');

  function parseBrowserSource(): { source: string; sourceFile: ts.SourceFile } {
    const source = readFileSync(browserPath, 'utf8');
    const sourceFile = ts.createSourceFile(
      browserPath,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    return { source, sourceFile };
  }

  test('不以裸标识符引用 document / window（属性名除外）', () => {
    const { sourceFile } = parseBrowserSource();
    const banned = new Set(['document', 'window']);
    const hits: string[] = [];

    const isPropertyName = (node: ts.Identifier): boolean => {
      const parent = node.parent;
      if (parent === undefined) return false;
      if (
        (ts.isPropertyAccessExpression(parent) ||
          ts.isPropertyAssignment(parent) ||
          ts.isPropertySignature(parent) ||
          ts.isPropertyDeclaration(parent) ||
          ts.isMethodSignature(parent) ||
          ts.isMethodDeclaration(parent) ||
          ts.isGetAccessorDeclaration(parent) ||
          ts.isSetAccessorDeclaration(parent)) &&
        parent.name === node
      ) {
        return true;
      }
      if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
      return false;
    };

    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && banned.has(node.text) && !isPropertyName(node)) {
        const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        hits.push(`browser.ts:${location.line + 1}:${location.character + 1}: ${node.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    expect(hits).toEqual([]);
  });

  test('经 globalThis 安全读取全局对象', () => {
    const { source } = parseBrowserSource();
    expect(source).toContain('globalThis');
    expect(source).toContain("readGlobal('window')");
    expect(source).toContain("readGlobal('document')");
  });

  test('不导入 @ventogame/graphics 或其他渲染包，仅依赖 core 与自身类型', () => {
    const { sourceFile } = parseBrowserSource();
    const specifiers: string[] = [];

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    expect(specifiers).toEqual(['@ventogame/core', './types']);
    expect(specifiers.some((specifier) => specifier.includes('graphics'))).toBe(false);

    const packageJson = JSON.parse(
      readFileSync(resolve(repoRoot, 'packages', 'platform', 'package.json'), 'utf8'),
    ) as { readonly dependencies?: Readonly<Record<string, string>> };
    expect(Object.keys(packageJson.dependencies ?? {})).toEqual(['@ventogame/core']);
  });
});
