/**
 * WeChat 图形平台实现（GraphicsPlatform）。
 *
 * 职责边界：
 * - 只通过注入的 `WeChatRuntime` 获取 Canvas / Image / GPU 入口 / 屏幕信息；
 * - `getScreenCanvas()` 首次调用 `runtime.createCanvas()` 并缓存唯一上屏 Canvas
 *   （镜像核实：`createCanvas()` 首次返回上屏画布，之后都是离屏画布）；
 *   `createCanvas(w,h)` 申请离屏画布前先确保上屏已缓存，避免调用顺序反转时抢占上屏画布；
 * - 上屏 / 离屏 Canvas 以薄包装对象满足 `CanvasLike`，不修改原生 Canvas 对象；
 *   原生对象经 `unwrapWeChatCanvas()` 可取回；
 * - `createGraphicsContext()` 只返回 `{ kind, raw }`（原生上下文），不伪造
 *   `WebGL2Context` / WebGPU 设备；默认 WebGL2，WebGPU 仅在显式实验开关开启时尝试；
 * - 同一 Canvas 只允许一种上下文 kind（WebGPU 与 WebGL 不能共存，镜像核实）；
 *   冲突或失败返回 null，由上层决定是否重建 Canvas / 降级，不自动降级。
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
  invalidArgument,
  isRecord,
  readFiniteNumber,
  readPositiveNumber,
  wrapRuntimeError,
} from './internal';

import type {
  WeChatCanvasLike,
  WeChatImageLike,
  WeChatRuntime,
  WeChatWindowInfoLike,
} from './runtime';

/** CanvasLike 包装对象 → 原生微信 Canvas。不修改原生对象。 */
const rawCanvasByWrapper = new WeakMap<object, WeChatCanvasLike>();

/** 取回包装 Canvas 背后的原生微信 Canvas；非本适配器包装时原样返回。 */
export function unwrapWeChatCanvas(canvas: CanvasLike): unknown {
  return rawCanvasByWrapper.get(canvas) ?? canvas;
}

class WeChatCanvasWrapper implements CanvasLike {
  constructor(private readonly rawCanvas: WeChatCanvasLike) {
    rawCanvasByWrapper.set(this, rawCanvas);
  }

  get width(): number {
    return this.rawCanvas.width;
  }

  set width(value: number) {
    this.rawCanvas.width = value;
  }

  get height(): number {
    return this.rawCanvas.height;
  }

  set height(value: number) {
    this.rawCanvas.height = value;
  }

  getContext(contextId: string, options?: unknown): unknown | null {
    return this.rawCanvas.getContext(contextId, options);
  }
}

function isWeChatCanvasLike(value: unknown): value is WeChatCanvasLike {
  return (
    isRecord(value) &&
    typeof value.width === 'number' &&
    Number.isFinite(value.width) &&
    typeof value.height === 'number' &&
    Number.isFinite(value.height) &&
    typeof value.getContext === 'function'
  );
}

function isWeChatImageLike(value: unknown): value is WeChatImageLike {
  return isRecord(value) && typeof value.src === 'string';
}

interface WeChatGraphicsPlatformDeps {
  readonly runtime: WeChatRuntime;
  readonly enableExperimentalWebGPU: boolean;
}

interface CachedContext {
  readonly kind: GraphicsContextKind;
  readonly context: GraphicsContextLike;
}

/** 根据 getWindowInfo / getSystemInfoSync 计算 ScreenInfo 的映射规则（导出仅供测试）。 */
export function mapWeChatScreenInfo(info: WeChatWindowInfoLike): ScreenInfo {
  const width = readPositiveNumber(info.screenWidth) ?? readPositiveNumber(info.windowWidth) ?? 0;
  const height = readPositiveNumber(info.screenHeight) ?? readPositiveNumber(info.windowHeight) ?? 0;
  const dpr = readPositiveNumber(info.pixelRatio) ?? 1;
  const rawOrientation = info.deviceOrientation;
  let orientation: 'portrait' | 'landscape';
  if (typeof rawOrientation === 'string' && rawOrientation.startsWith('landscape')) {
    orientation = 'landscape';
  } else if (typeof rawOrientation === 'string' && rawOrientation.startsWith('portrait')) {
    orientation = 'portrait';
  } else {
    orientation = width > height ? 'landscape' : 'portrait';
  }

  // 微信 safeArea 是屏幕坐标（逻辑像素：left/top 为左上角、right/bottom 为右下角）。
  // Platform ScreenInfo 要求内边距（top/right/bottom/left，逻辑像素）。
  // 公式：top = safe.top；left = safe.left；right = width - safe.right；bottom = height - safe.bottom。
  // 缺失 / 非法字段按 0 回退；DPI 不参与换算（screenWidth/Height 与 safeArea 均为逻辑像素）。
  const safe = isRecord(info.safeArea) ? info.safeArea : null;
  const safeTop = safe === null ? null : readFiniteNumber(safe.top);
  const safeLeft = safe === null ? null : readFiniteNumber(safe.left);
  const safeRight = safe === null ? null : readFiniteNumber(safe.right);
  const safeBottom = safe === null ? null : readFiniteNumber(safe.bottom);

  const safeArea = {
    top: safeTop === null ? 0 : clamp(safeTop, 0, height),
    right:
      safeRight === null || width <= 0 ? 0 : clamp(width - safeRight, 0, width),
    bottom:
      safeBottom === null || height <= 0 ? 0 : clamp(height - safeBottom, 0, height),
    left: safeLeft === null ? 0 : clamp(safeLeft, 0, width),
  };

  return { width, height, dpr, orientation, safeArea };
}

export class WeChatGraphicsPlatform implements GraphicsPlatform {
  private cachedScreenCanvas: WeChatCanvasWrapper | null = null;
  private readonly contexts = new WeakMap<object, CachedContext>();
  private readonly runtime: WeChatRuntime;
  private readonly enableExperimentalWebGPUFlag: boolean;

  constructor(deps: WeChatGraphicsPlatformDeps) {
    this.runtime = deps.runtime;
    this.enableExperimentalWebGPUFlag = deps.enableExperimentalWebGPU;
  }

  /** WebGPU 实验开关是否开启（默认 false；仅影响 probeGPU / createGraphicsContext('webgpu')）。 */
  get experimentalWebGPUEnabled(): boolean {
    return this.enableExperimentalWebGPUFlag;
  }

  /**
   * 查看已缓存上屏 Canvas（不触发创建）。供输入坐标换算使用。
   */
  peekScreenCanvas(): CanvasLike | null {
    return this.cachedScreenCanvas;
  }

  /** 查看已缓存上屏 Canvas 的原生对象（不触发创建）。 */
  peekRawScreenCanvas(): WeChatCanvasLike | null {
    return this.cachedScreenCanvas === null
      ? null
      : (rawCanvasByWrapper.get(this.cachedScreenCanvas) ?? null);
  }

  getScreenCanvas(): CanvasLike {
    if (this.cachedScreenCanvas !== null) return this.cachedScreenCanvas;

    const createCanvas = this.runtime.createCanvas;
    if (typeof createCanvas !== 'function') {
      throw capabilityUnavailable(
        'graphics',
        'wechat runtime does not provide createCanvas',
        '注入提供 createCanvas 的 WeChatRuntime（真实接入映射 createCanvas），或使用 Headless 平台做逻辑测试',
      );
    }

    let raw: unknown;
    try {
      raw = createCanvas.call(this.runtime);
    } catch (err) {
      throw wrapRuntimeError('createCanvas', err, undefined, '检查微信运行时初始化状态与 Canvas 数量');
    }
    if (!isWeChatCanvasLike(raw)) {
      throw new EngineError(
        'INTERNAL',
        'wechat runtime.createCanvas() did not return a canvas-like object',
        {
          hint: 'createCanvas 必须返回带数值 width/height 与 getContext 方法的对象',
        },
      );
    }

    const wrapper = new WeChatCanvasWrapper(raw);
    this.cachedScreenCanvas = wrapper;
    return wrapper;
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

    const createCanvas = this.runtime.createCanvas;
    if (typeof createCanvas !== 'function') {
      throw capabilityUnavailable(
        'graphics',
        'wechat runtime does not provide createCanvas',
        '注入提供 createCanvas 的 WeChatRuntime（真实接入映射 createCanvas）',
        { width, height },
      );
    }

    // 微信 createCanvas() 首次调用返回唯一上屏画布：申请离屏画布前必须先锁定上屏，
    // 否则调用方先 createCanvas() 再 getScreenCanvas() 会把离屏画布误缓存为上屏。
    this.getScreenCanvas();

    let raw: unknown;
    try {
      raw = createCanvas.call(this.runtime);
    } catch (err) {
      throw wrapRuntimeError('createCanvas', err, { width, height });
    }
    if (!isWeChatCanvasLike(raw)) {
      throw new EngineError(
        'INTERNAL',
        'wechat runtime.createCanvas() did not return a canvas-like object',
        { details: { width, height }, hint: 'createCanvas 必须返回带数值 width/height 与 getContext 方法的对象' },
      );
    }
    try {
      raw.width = width;
      raw.height = height;
    } catch (err) {
      throw wrapRuntimeError('set canvas size', err, { width, height });
    }
    return new WeChatCanvasWrapper(raw);
  }

  createImage(): ImageLike {
    const createImage = this.runtime.createImage;
    if (typeof createImage === 'function') {
      let raw: unknown;
      try {
        raw = createImage.call(this.runtime);
      } catch (err) {
        throw wrapRuntimeError('createImage', err);
      }
      if (!isWeChatImageLike(raw)) {
        throw new EngineError('INTERNAL', 'wechat runtime.createImage() did not return an image-like object', {
          hint: 'createImage 必须返回带 src 字段的图片对象（可映射 createImage()）',
        });
      }
      return raw as unknown as ImageLike;
    }

    // 回退：已缓存上屏 Canvas 的 Canvas.createImage（不强制创建上屏 Canvas）；
    // 若尚未取过上屏 Canvas，则不产生副作用，直接如实报能力不可用。
    const rawCanvas = this.peekRawScreenCanvas();
    if (rawCanvas !== null && typeof rawCanvas.createImage === 'function') {
      let raw: unknown;
      try {
        raw = rawCanvas.createImage();
      } catch (err) {
        throw wrapRuntimeError('canvas.createImage', err);
      }
      if (!isWeChatImageLike(raw)) {
        throw new EngineError('INTERNAL', 'wechat canvas.createImage() did not return an image-like object', {
          hint: 'createImage 必须返回带 src 字段的图片对象',
        });
      }
      return raw as unknown as ImageLike;
    }

    throw capabilityUnavailable(
      'graphics',
      'wechat runtime does not provide createImage',
      '注入提供 createImage 的 WeChatRuntime（真实接入映射 createImage），或在已获取上屏 Canvas 后使用 Canvas.createImage',
    );
  }

  probeGPU(): GPUEntryLike | null {
    return this.readGPUEntry();
  }

  createGraphicsContext(
    canvas: CanvasLike,
    preferred: GraphicsContextKind,
    options?: GraphicsContextOptions,
  ): GraphicsContextLike | null {
    if (!isRecord(canvas) || typeof canvas.getContext !== 'function') {
      throw invalidArgument(
        'graphics canvas must be a canvas-like object with getContext()',
        { path: 'canvas', received: typeof canvas },
        '传入 platform.graphics.getScreenCanvas() / createCanvas() 返回的 CanvasLike',
      );
    }
    if (options !== undefined && !isRecord(options)) {
      throw invalidArgument('graphics context options must be an object when provided', {
        path: 'options',
        received: typeof options,
      });
    }

    const rawCanvas = rawCanvasByWrapper.get(canvas) ?? (canvas as unknown as WeChatCanvasLike);
    const cacheKey = rawCanvas as unknown as object;

    const existing = this.contexts.get(cacheKey);
    if (existing !== undefined) {
      // 同一 Canvas 不能同时拥有 webgpu / webgl 上下文；同 kind 复用缓存。
      if (existing.kind !== preferred) return null;
      return existing.context;
    }

    if (preferred === 'webgl2') {
      let raw: unknown;
      try {
        raw = rawCanvas.getContext('webgl2', options);
      } catch (err) {
        throw wrapRuntimeError('canvas.getContext(webgl2)', err, { contextType: 'webgl2' });
      }
      if (raw === null || raw === undefined) return null;
      const context: GraphicsContextLike = { kind: 'webgl2', raw };
      this.contexts.set(cacheKey, { kind: 'webgl2', context });
      return context;
    }

    if (preferred === 'webgpu') {
      if (!this.enableExperimentalWebGPUFlag) return null;
      // 必须先确认 GPU 入口存在；否则不触碰 Canvas（避免不可用平台上创建 webgpu 上下文）。
      if (this.readGPUEntry() === null) return null;

      let raw: unknown;
      try {
        raw = rawCanvas.getContext('webgpu');
      } catch (err) {
        throw wrapRuntimeError('canvas.getContext(webgpu)', err, { contextType: 'webgpu' });
      }
      if (raw === null || raw === undefined) return null;
      const context: GraphicsContextLike = { kind: 'webgpu', raw };
      this.contexts.set(cacheKey, { kind: 'webgpu', context });
      return context;
    }

    return null;
  }

  getScreenInfo(): ScreenInfo {
    const runtime = this.runtime;
    const hasDimensions = (candidate: WeChatWindowInfoLike): boolean =>
      readPositiveNumber(candidate.screenWidth) !== null ||
      readPositiveNumber(candidate.windowWidth) !== null;

    let info: WeChatWindowInfoLike | null = null;
    let fallbackInfo: WeChatWindowInfoLike | null = null;
    let windowError: unknown = null;
    let windowReturnedInvalid = false;

    if (typeof runtime.getWindowInfo === 'function') {
      try {
        const result = runtime.getWindowInfo();
        if (isRecord(result)) {
          const candidate = result as WeChatWindowInfoLike;
          if (hasDimensions(candidate)) info = candidate;
          else fallbackInfo = candidate;
        } else {
          windowReturnedInvalid = true;
        }
      } catch (err) {
        windowError = err;
      }
    }

    if (info === null && typeof runtime.getSystemInfoSync === 'function') {
      try {
        const result = runtime.getSystemInfoSync();
        if (isRecord(result)) {
          const candidate = result as WeChatWindowInfoLike;
          if (hasDimensions(candidate)) info = candidate;
          else if (fallbackInfo === null) fallbackInfo = candidate;
        } else {
          throw new EngineError(
            'INTERNAL',
            'wechat runtime.getSystemInfoSync() did not return an object',
            { hint: 'getSystemInfoSync 应返回包含 screenWidth / screenHeight / pixelRatio 等字段的对象' },
          );
        }
      } catch (err) {
        if (err instanceof EngineError) throw err;
        if (fallbackInfo === null) throw wrapRuntimeError('getSystemInfoSync', err);
      }
    }

    if (info === null) {
      // 提供了对象但缺少尺寸字段时，如实返回 0 尺寸而非编造；空的平台对象（如异常时的 {}）优先回退到另一来源。
      if (fallbackInfo !== null) return mapWeChatScreenInfo(fallbackInfo);
      if (windowError !== null) {
        throw wrapRuntimeError(
          'getWindowInfo',
          windowError,
          undefined,
          '检查微信运行时初始化状态；可回退提供 getSystemInfoSync',
        );
      }
      if (windowReturnedInvalid) {
        throw new EngineError('INTERNAL', 'wechat runtime.getWindowInfo() did not return an object', {
          hint: 'getWindowInfo 应返回包含 screenWidth / screenHeight / pixelRatio 等字段的对象',
        });
      }
      throw capabilityUnavailable(
        'graphics.screenInfo',
        'wechat runtime does not provide getWindowInfo or getSystemInfoSync',
        '注入提供 getWindowInfo（推荐）或 getSystemInfoSync 的 WeChatRuntime（真实接入映射 getWindowInfo / getSystemInfoSync）',
      );
    }

    return mapWeChatScreenInfo(info);
  }

  private readGPUEntry(): GPUEntryLike | null {
    if (!this.enableExperimentalWebGPUFlag) return null;
    const getGPU = this.runtime.getGPU;
    if (typeof getGPU !== 'function') return null;
    let raw: unknown;
    try {
      raw = getGPU.call(this.runtime);
    } catch (err) {
      throw wrapRuntimeError('getGPU', err, undefined, '检查微信版本 / 平台是否支持 WebGPU（仅 Android，基础库 ≥ 3.17.3）');
    }
    if (raw === undefined || raw === null) return null;
    if (!isRecord(raw) && typeof raw !== 'function') return null;
    return { raw };
  }
}
