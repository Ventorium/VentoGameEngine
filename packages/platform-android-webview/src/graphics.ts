/**
 * Android WebView 图形平台实现（GraphicsPlatform）。
 *
 * 职责边界：
 * - 只通过注入的 `AndroidWebViewRuntime.page` 获取上屏 Canvas / 离屏 Canvas /
 *   图像 / GPU 入口 / 屏幕信息；
 * - `getScreenCanvas()` 首次调用 `page.getScreenCanvas()` 并缓存唯一上屏 Canvas；
 * - `createGraphicsContext()` 只返回 `{ kind, raw }`（原生上下文），不构造
 *   `WebGL2Context` 或 WebGPU 设备，不调用设备 `configure`，不自动降级；
 * - 同一 Canvas 只允许一种上下文 kind（WebGPU / WebGL2 互斥），同 kind 复用缓存；
 * - `probeGPU()` 只如实报告注入页面的 GPU 入口是否存在，不假装可用。
 */

import { EngineError } from '@ventogame/core';

import type {
  CanvasLike,
  GPUEntryLike,
  GraphicsContextKind,
  GraphicsContextLike,
  GraphicsContextOptions,
  GraphicsPlatform,
  ImageLike,
  ScreenInfo,
} from '@ventogame/platform';

import {
  capabilityUnavailable,
  clamp,
  describeValue,
  invalidArgument,
  isRecord,
  readNonNegativeNumber,
  readPositiveNumber,
  wrapRuntimeError,
} from './internal';

import type {
  AndroidWebViewCanvasLike,
  AndroidWebViewRuntime,
  AndroidWebViewScreenInfoLike,
} from './runtime';

/** 将原生桥 / 页面屏幕信息映射为平台 `ScreenInfo`（导出仅供测试）。 */
export function mapAndroidWebViewScreenInfo(info: AndroidWebViewScreenInfoLike): ScreenInfo {
  const width = readPositiveNumber(info.width) ?? 0;
  const height = readPositiveNumber(info.height) ?? 0;
  const dpr = readPositiveNumber(info.dpr) ?? 1;

  let orientation: 'portrait' | 'landscape';
  const rawOrientation = info.orientation;
  if (typeof rawOrientation === 'string' && rawOrientation.startsWith('landscape')) {
    orientation = 'landscape';
  } else if (typeof rawOrientation === 'string' && rawOrientation.startsWith('portrait')) {
    orientation = 'portrait';
  } else {
    orientation = width > height ? 'landscape' : 'portrait';
  }

  // safeArea 与 insets 均为内边距（逻辑像素）；safeArea 优先，缺失时回退 insets。
  const rawInsets = isRecord(info.safeArea)
    ? info.safeArea
    : isRecord(info.insets)
      ? info.insets
      : null;
  const readSide = (value: unknown, max: number): number => {
    const candidate = readNonNegativeNumber(value) ?? 0;
    return clamp(candidate, 0, max);
  };
  const safeArea = {
    top: readSide(rawInsets?.top, height),
    right: readSide(rawInsets?.right, width),
    bottom: readSide(rawInsets?.bottom, height),
    left: readSide(rawInsets?.left, width),
  };

  return { width, height, dpr, orientation, safeArea };
}

interface ScreenInfoCandidate {
  readonly name: string;
  readonly read: () => unknown;
}

/**
 * 读取屏幕信息：优先 `bridge.getScreenInfo`，回退 `page.getScreenInfo`。
 *
 * - 无任何提供者：`CAPABILITY_UNAVAILABLE`；
 * - 提供者抛错：若另一提供者可用则继续，否则包装为 `INTERNAL`（保留 cause）；
 * - 返回对象但缺少正尺寸：按 0 尺寸 / dpr 1 如实映射，不编造；
 * - 返回非对象：`INTERNAL`。
 */
export function resolveAndroidWebViewScreenInfo(runtime: AndroidWebViewRuntime): ScreenInfo {
  const candidates: ScreenInfoCandidate[] = [];
  const bridge = runtime.bridge;
  if (bridge !== undefined && bridge !== null && typeof bridge.getScreenInfo === 'function') {
    const fn = bridge.getScreenInfo;
    candidates.push({ name: 'bridge.getScreenInfo', read: () => fn.call(bridge) });
  }
  const page = runtime.page;
  if (page !== undefined && page !== null && typeof page.getScreenInfo === 'function') {
    const fn = page.getScreenInfo;
    candidates.push({ name: 'page.getScreenInfo', read: () => fn.call(page) });
  }
  if (candidates.length === 0) {
    throw capabilityUnavailable(
      'graphics.screenInfo',
      'android webview runtime does not provide getScreenInfo on bridge or page',
      '注入提供 bridge.getScreenInfo（推荐，映射原生 Activity 屏幕信息）或 page.getScreenInfo 的 runtime',
    );
  }

  let fallback: AndroidWebViewScreenInfoLike | null = null;
  let lastError: { readonly name: string; readonly err: unknown } | null = null;
  let invalidName: string | null = null;

  for (const candidate of candidates) {
    let raw: unknown;
    try {
      raw = candidate.read();
    } catch (err) {
      lastError = { name: candidate.name, err };
      continue;
    }
    if (!isRecord(raw)) {
      invalidName = candidate.name;
      lastError = null;
      continue;
    }
    const record = raw as AndroidWebViewScreenInfoLike;
    if (readPositiveNumber(record.width) !== null && readPositiveNumber(record.height) !== null) {
      return mapAndroidWebViewScreenInfo(record);
    }
    if (fallback === null) fallback = record;
  }

  if (fallback !== null) return mapAndroidWebViewScreenInfo(fallback);
  if (lastError !== null) {
    throw wrapRuntimeError(
      lastError.name,
      lastError.err,
      undefined,
      '检查原生桥 / 页面屏幕信息读取实现；屏幕信息用于 safeArea、DPR 与输入坐标换算',
    );
  }
  if (invalidName !== null) {
    throw new EngineError('INTERNAL', `android webview runtime ${invalidName}() did not return an object`, {
      hint: 'getScreenInfo 应返回包含 width / height / dpr / safeArea 等字段的对象',
    });
  }
  throw capabilityUnavailable(
    'graphics.screenInfo',
    'android webview runtime does not provide usable screen info',
    '注入提供 getScreenInfo 的 runtime',
  );
}

function isCanvasLike(value: unknown): value is AndroidWebViewCanvasLike {
  return (
    isRecord(value) &&
    typeof value.width === 'number' &&
    Number.isFinite(value.width) &&
    typeof value.height === 'number' &&
    Number.isFinite(value.height) &&
    typeof value.getContext === 'function'
  );
}

function isImageLike(value: unknown): value is ImageLike {
  return isRecord(value) && typeof value.src === 'string';
}

function isContextRaw(value: unknown): boolean {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

interface CachedContext {
  readonly kind: GraphicsContextKind;
  readonly context: GraphicsContextLike;
}

interface AndroidWebViewGraphicsPlatformDeps {
  readonly runtime: AndroidWebViewRuntime;
  readonly getScreenInfo: () => ScreenInfo;
}

export class AndroidWebViewGraphicsPlatform implements GraphicsPlatform {
  private cachedScreenCanvas: AndroidWebViewCanvasLike | null = null;
  private readonly contexts = new WeakMap<object, CachedContext>();
  private readonly page: AndroidWebViewRuntime['page'];

  constructor(private readonly deps: AndroidWebViewGraphicsPlatformDeps) {
    this.page = deps.runtime.page;
  }

  /** 查看已缓存上屏 Canvas（不触发创建）。供输入坐标换算使用。 */
  peekScreenCanvas(): AndroidWebViewCanvasLike | null {
    return this.cachedScreenCanvas;
  }

  getScreenCanvas(): CanvasLike {
    if (this.cachedScreenCanvas !== null) return this.cachedScreenCanvas;

    const page = this.page;
    const getScreenCanvas = page?.getScreenCanvas;
    if (page === undefined || page === null || typeof getScreenCanvas !== 'function') {
      throw capabilityUnavailable(
        'graphics',
        'android webview runtime.page does not provide getScreenCanvas',
        '注入提供 page.getScreenCanvas 的 AndroidWebViewRuntime（真实接入映射页面中的上屏 Canvas）',
      );
    }

    let raw: unknown;
    try {
      raw = getScreenCanvas.call(page);
    } catch (err) {
      throw wrapRuntimeError('page.getScreenCanvas', err, undefined, '检查页面初始化状态与上屏 Canvas 是否存在');
    }
    if (!isCanvasLike(raw)) {
      throw new EngineError(
        'INTERNAL',
        'android webview runtime.page.getScreenCanvas() did not return a canvas-like object',
        { hint: 'getScreenCanvas 必须返回带数值 width/height 与 getContext 方法的画布对象' },
      );
    }
    this.cachedScreenCanvas = raw;
    return raw;
  }

  createCanvas(width: number, height: number): CanvasLike {
    if (
      typeof width !== 'number' ||
      typeof height !== 'number' ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width <= 0 ||
      height <= 0
    ) {
      throw new EngineError('INVALID_ARGUMENT', 'canvas width and height must be positive finite numbers', {
        details: { width, height },
        hint: '传入正有限数宽高（逻辑或物理像素由调用方决定）',
      });
    }

    const page = this.page;
    const createCanvas = page?.createCanvas;
    if (page === undefined || page === null || typeof createCanvas !== 'function') {
      throw capabilityUnavailable(
        'graphics',
        'android webview runtime.page does not provide createCanvas',
        '注入提供 page.createCanvas 的 AndroidWebViewRuntime（真实接入映射页面创建的离屏 Canvas）',
        { width, height },
      );
    }

    let raw: unknown;
    try {
      raw = createCanvas.call(page, width, height);
    } catch (err) {
      throw wrapRuntimeError('page.createCanvas', err, { width, height });
    }
    if (!isCanvasLike(raw)) {
      throw new EngineError(
        'INTERNAL',
        'android webview runtime.page.createCanvas() did not return a canvas-like object',
        { details: { width, height }, hint: 'createCanvas 必须返回带数值 width/height 与 getContext 方法的画布对象' },
      );
    }
    try {
      raw.width = width;
      raw.height = height;
    } catch (err) {
      throw wrapRuntimeError('set canvas size', err, { width, height });
    }
    return raw;
  }

  createImage(): ImageLike {
    const page = this.page;
    const createImage = page?.createImage;
    if (page === undefined || page === null || typeof createImage !== 'function') {
      throw capabilityUnavailable(
        'graphics',
        'android webview runtime.page does not provide createImage',
        '注入提供 page.createImage 的 AndroidWebViewRuntime（真实接入映射页面的图像工厂）',
      );
    }
    let raw: unknown;
    try {
      raw = createImage.call(page);
    } catch (err) {
      throw wrapRuntimeError('page.createImage', err);
    }
    if (!isImageLike(raw)) {
      throw new EngineError('INTERNAL', 'android webview runtime.page.createImage() did not return an image-like object', {
        hint: 'createImage 必须返回带 src 字段的图片对象',
      });
    }
    return raw as unknown as ImageLike;
  }

  probeGPU(): GPUEntryLike | null {
    const page = this.page;
    const getGPU = page?.getGPU;
    if (page === undefined || page === null || typeof getGPU !== 'function') return null;
    let raw: unknown;
    try {
      raw = getGPU.call(page);
    } catch (err) {
      throw wrapRuntimeError(
        'page.getGPU',
        err,
        undefined,
        '检查 WebView 版本与设备是否提供 WebGPU 入口；不支持时应返回 null/undefined 而非抛错',
      );
    }
    if (raw === undefined || raw === null) return null;
    if (!isRecord(raw) && typeof raw !== 'function') return null;
    return { raw };
  }

  createGraphicsContext(
    canvas: CanvasLike,
    preferred: GraphicsContextKind,
    options?: GraphicsContextOptions,
  ): GraphicsContextLike | null {
    if (!isRecord(canvas) || typeof canvas.getContext !== 'function') {
      throw invalidArgument(
        'graphics canvas must be a canvas-like object with getContext()',
        { path: 'canvas', received: describeValue(canvas) },
        '传入 platform.graphics.getScreenCanvas() / createCanvas() 返回的 CanvasLike',
      );
    }
    if (options !== undefined && !isRecord(options)) {
      throw invalidArgument('graphics context options must be an object when provided', {
        path: 'options',
        received: describeValue(options),
      });
    }

    const cacheKey = canvas as unknown as object;
    const existing = this.contexts.get(cacheKey);
    if (existing !== undefined) {
      // 同一 Canvas 不能同时拥有 webgpu / webgl2 上下文；同 kind 复用缓存。
      if (existing.kind !== preferred) return null;
      return existing.context;
    }

    if (preferred === 'webgl2') {
      let raw: unknown;
      try {
        raw = canvas.getContext('webgl2', options);
      } catch (err) {
        throw wrapRuntimeError('canvas.getContext(webgl2)', err, { contextType: 'webgl2' });
      }
      if (raw === null || raw === undefined) return null;
      if (!isContextRaw(raw)) {
        throw new EngineError('INTERNAL', 'canvas.getContext("webgl2") did not return a context object', {
          details: { received: describeValue(raw) },
        });
      }
      const context: GraphicsContextLike = { kind: 'webgl2', raw };
      this.contexts.set(cacheKey, { kind: 'webgl2', context });
      return context;
    }

    if (preferred === 'webgpu') {
      // 必须先确认置入页面的 GPU 入口存在；否则不触碰 Canvas。
      if (this.probeGPU() === null) return null;

      let raw: unknown;
      try {
        raw = canvas.getContext('webgpu');
      } catch (err) {
        throw wrapRuntimeError('canvas.getContext(webgpu)', err, { contextType: 'webgpu' });
      }
      if (raw === null || raw === undefined) return null;
      if (!isContextRaw(raw)) {
        throw new EngineError('INTERNAL', 'canvas.getContext("webgpu") did not return a context object', {
          details: { received: describeValue(raw) },
        });
      }
      // 适配器不调用 configure，也不创建设备；由上层渲染后端负责。
      const context: GraphicsContextLike = { kind: 'webgpu', raw };
      this.contexts.set(cacheKey, { kind: 'webgpu', context });
      return context;
    }

    return null;
  }

  getScreenInfo(): ScreenInfo {
    return this.deps.getScreenInfo();
  }
}
