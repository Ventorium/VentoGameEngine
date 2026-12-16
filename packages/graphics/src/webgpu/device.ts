/**
 * WebGPU L0 图形设备（G4b-2a，ADR-0024 / ADR-0017 / ADR-0018 / ADR-0019 / ADR-0020）。
 *
 * 职责：
 * - 消费 DOM-free `WebGPUDeviceLike` 与 `WebGPUScreenProvider`，实现 `GraphicsDevice`；
 * - 资源 / 管线 / BindGroup / 上传全部委托 `WebGPUResources`（共享校验与错误包装保持单份）；
 * - 离屏 RenderTarget：颜色纹理（+ 可选深度 / 模板纹理）、`colorTexture` 句柄稳定、
 *   resize 先建新后换旧（失败回滚）、destroy 幂等并清理原生纹理与资源记录；
 * - 屏幕 RenderTarget：由 provider 提供当前帧交换链纹理；每帧按需获取一次并在
 *   submit / present / abortFrame 后清空缓存；可选屏幕深度纹理延迟创建并随尺寸同步；
 * - 帧状态机（ADR-0017）：beginFrame / submit / present / abortFrame；submit 时
 *   finish + queue.submit；abort 不提交；
 * - 帧内 Buffer / Texture 写时复制（ADR-0026）：`beginFrame` 开启资源层跟踪，`submit` /
 *   `abortFrame` 结束并释放被替换的旧原生 Buffer / Texture，使 `writeBuffer` /
 *   `writeTexture` 在 WebGL2 命令流语义下保持一致（WebGPU 队列上传是队列时间线操作，
 *   不能用它在本帧内按 draw 顺序区分多次写入）；RenderPass 附件获取颜色纹理视图时
 *   标记该颜色纹理在本帧已使用，RenderTarget 自有颜色纹理帧内使用后再次 `writeTexture`
 *   显式报 `INVALID_STATE`（GPU 渲染内容无法由 CPU 影子还原）；
 * - 像素回读（ADR-0020 / ADR-0025）：同步 `readPixels` 固定 `CAPABILITY_UNAVAILABLE`
 *   （WebGPU 没有合法的同步等待路径，hint 指向 `readPixelsAsync` / `captureScreenshotAsync`）；
 *   异步 `readPixelsAsync` 走 `copyTextureToBuffer` + staging Buffer（`MAP_READ | COPY_DST`）
 *   + `mapAsync(WebGPUMapMode.READ)` + `getMappedRange` + 256 字节行去填充，离屏目标回读
 *   当前颜色纹理、屏幕目标向 `WebGPUScreenProvider.getCurrentTexture()` 取当前纹理；
 *   错误一律以 rejected Promise 返回，失败 / 成功路径都 unmap + destroy staging Buffer。
 *
 * 本切片不实现（明示遗留）：
 * - MRT（当前 WebGPU pipeline 仅单 color target；多目标在 `validateTargetCount` 明确拒绝）；
 * - MSAA resolve（caps.msaa 默认 1；注入更高 caps 时仅能作为渲染附件，colorTexture 为 null；
 *   `readPixelsAsync` 对 sampleCount > 1 目标报 `CAPABILITY_UNAVAILABLE`）；
 * - mipmap 链生成在资源层 `WebGPUResources.writeTexture` 中完成（完整 mip0 上传后内部
 *   blit WGSL 逐级生成）；本设备层不额外暴露 generateMipmap API；
 * - storage texture / buffer 的绘制绑定校验（L0 不涉及；由资源层能力门控）；
 * - compute pass、device lost 事件 / 恢复、真实浏览器 / 真机 WebGPU 适配器验证。
 *
 * 证据等级：fake WebGPU 单测只证明调用映射、参数校验与生命周期（等级 1）；
 * 真实 GPU 驱动校验、管线编译、交换链行为与像素结果需后续真实 WebGPU 验证。
 */

import { EngineError, EventBus, assertArgument } from '@ventogame/core';

import type {
  BindGroupDesc,
  BindGroupLayoutDesc,
} from '../api/bindings';
import { deriveFeatureLevel } from '../api/capabilities';
import type {
  FeatureLevel,
  GraphicsBackendKind,
  GraphicsCapabilities,
} from '../api/capabilities';
import type {
  FrameEncoder,
  GraphicsDevice,
  GraphicsLimits,
  ReadPixelsOptions,
  ReadPixelsResult,
} from '../api/device';
import type { GraphicsEvents } from '../api/events';
import type {
  BindGroupHandle,
  BindGroupLayoutHandle,
  BufferHandle,
  PipelineHandle,
  ResourceHandle,
  SamplerHandle,
  ShaderHandle,
  TextureHandle,
} from '../api/handles';
import { allocateRenderTargetId } from '../api/ids';
import type {
  BufferDesc,
  PipelineDesc,
  SamplerDesc,
  ShaderDesc,
  TextureDesc,
  TextureWriteOptions,
} from '../api/resources';
import type {
  DepthFormat,
  PixelFormat,
  RenderTarget,
  RenderTargetDescriptor,
  RenderTargetId,
  ResolvedRenderTargetDescriptor,
} from '../api/render-target';
import { resolveRenderTargetDescriptor } from '../api/render-target';
import {
  assertFloatRenderTargetCapability,
  assertSampleCountCapability,
  resolveReadPixelsRegion,
} from '../api/validation';
import { WebGPUBufferUsage, WebGPUMapMode } from './constants';
import type {
  WebGPUCommandEncoder,
  WebGPUDeviceLike,
  WebGPUExtent3D,
  WebGPURenderPassColorAttachment,
  WebGPURenderPassDepthStencilAttachment,
  WebGPURenderPassDescriptor,
  WebGPUBuffer,
  WebGPUTexelCopyBufferInfo,
  WebGPUTexelCopyTextureInfo,
  WebGPUTexture,
  WebGPUTextureView,
} from './context';
import {
  WebGPUFrameEncoder,
  type WebGPUFrameHost,
  type WebGPUPassClearValues,
  type WebGPUPassTargetInfo,
} from './pass-encoder';
import { WebGPURenderTarget } from './render-target';
import { WebGPUResources } from './resources';
import type {
  WebGPUBindGroupInfo,
  WebGPUBufferInfo,
  WebGPUPipelineInfo,
} from './resources';

/**
 * DOM-free 屏幕纹理提供者（由 Platform Adapter / 宿主胶水层实现）。
 *
 * - `width` / `height` 可以是 getter；设备在构造与每个使用屏幕目标的 Pass 开始时重新读取
 *   并校验（正安全整数）。尺寸变化由 provider 负责（例如重建交换链）。
 * - `format` 缺省 `'RGBA8'`；`depthFormat` 缺省 `null`（WebGPU 交换链通常无深度）。
 *   若提供 `depthFormat`，设备为屏幕目标延迟维护对应尺寸的深度 / 模板纹理。
 * - `getCurrentTexture()` 返回当前帧交换链纹理（同帧重复调用返回同一纹理的理想情况由
 *   设备缓存避免：每帧最多调用一次，下个帧 / submit / abort 后清空缓存）。
 * - 屏幕纹理归 provider 所有，`RenderTarget.destroy()` 不会销毁 provider 的纹理。
 */
export interface WebGPUScreenProvider {
  readonly width: number;
  readonly height: number;
  /** 缺省 `'RGBA8'`。 */
  readonly format?: PixelFormat;
  /** 缺省 `null`（无深度附件）。 */
  readonly depthFormat?: DepthFormat | null;
  getCurrentTexture(): WebGPUTexture;
}

/** `WebGPUDevice` 构造选项。 */
export interface WebGPUDeviceOptions {
  /** 屏幕目标提供者（必需；`getScreenRenderTarget()` 依赖它）。 */
  readonly screen: WebGPUScreenProvider;
  /** 覆盖设备 caps（与默认 `probe ∩ L0 profile` 浅合并；仅测试 / 后续切片）。 */
  readonly caps?: Partial<GraphicsCapabilities>;
  /** 覆盖设备 limits（与默认 `probe ∩ L0 profile` 浅合并；仅测试 / 后续切片）。 */
  readonly limits?: Partial<GraphicsLimits>;
  /** 诊断标签（写入资源 / Pass 描述符 label）。 */
  readonly label?: string;
}

interface OffscreenTargetState {
  readonly kind: 'offscreen';
  colorTexture: TextureHandle | null;
  colorNative: WebGPUTexture;
  colorView: WebGPUTextureView;
  depthNative: WebGPUTexture | null;
  depthView: WebGPUTextureView | null;
}

interface ScreenDepthState {
  readonly width: number;
  readonly height: number;
  readonly native: WebGPUTexture;
  readonly view: WebGPUTextureView;
}

interface ScreenTargetState {
  readonly kind: 'screen';
  depth: ScreenDepthState | null;
}

type TargetState = OffscreenTargetState | ScreenTargetState;

interface ScreenFrameTexture {
  readonly texture: WebGPUTexture;
  readonly view: WebGPUTextureView;
  readonly width: number;
  readonly height: number;
}

interface OffscreenAttachmentResources {
  readonly colorNative: WebGPUTexture;
  readonly colorView: WebGPUTextureView;
  readonly depthNative: WebGPUTexture | null;
  readonly depthView: WebGPUTextureView | null;
}

function assertPositiveSafeInteger(value: unknown, name: string): asserts value is number {
  assertArgument(
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
    `${name} 必须是正安全整数，收到 ${String(value)}`,
    `${name} 至少为 1，且不能是小数 / NaN / Infinity`,
  );
}

/** WebGPU `copyTextureToBuffer` 的行步进对齐（规范要求 `bytesPerRow` 为 256 的倍数）。 */
const READBACK_BYTES_PER_ROW_ALIGNMENT = 256;

/**
 * 异步回读中的原生 WebGPU 调用错误包装（ADR-0025）：
 * 保留 `EngineError`，其它异常包装为 `EngineError('INTERNAL', { cause, details: { operation: 'readPixelsAsync', stage }, hint })`。
 */
function invokeReadPixelsNative<T>(stage: string, action: () => T, hint: string): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof EngineError) throw error;
    throw new EngineError('INTERNAL', `WebGPU readPixelsAsync ${stage} 调用失败`, {
      cause: error,
      details: { operation: 'readPixelsAsync', stage },
      hint,
    });
  }
}

function resolvedDescriptorFields(
  descriptor: ResolvedRenderTargetDescriptor,
): Omit<ResolvedRenderTargetDescriptor, 'width' | 'height'> {
  return {
    ...(descriptor.label === undefined ? {} : { label: descriptor.label }),
    colorFormat: descriptor.colorFormat,
    depthFormat: descriptor.depthFormat,
    sampleCount: descriptor.sampleCount,
    mipmaps: descriptor.mipmaps,
    filter: descriptor.filter,
    wrap: descriptor.wrap,
    isScreen: descriptor.isScreen,
  };
}

/**
 * WebGPU L0 图形设备。
 *
 * 构造只探测 caps / limits 与校验屏幕 provider，不创建任何 GPU 资源（命令编码器 /
 * 离屏目标纹理 / 屏幕深度纹理均按需延迟创建）。
 */
export class WebGPUDevice implements GraphicsDevice {
  readonly backend: GraphicsBackendKind = 'webgpu';
  readonly caps: GraphicsCapabilities;
  readonly featureLevel: FeatureLevel;
  readonly limits: GraphicsLimits;
  readonly events: EventBus<GraphicsEvents>;

  private readonly deviceLike: WebGPUDeviceLike;
  private readonly resources: WebGPUResources;
  private readonly screenProvider: WebGPUScreenProvider;
  private readonly label: string | undefined;
  private readonly screenDepthFormat: DepthFormat | null;
  private readonly screenTargetId: RenderTargetId;
  private readonly screenTarget: WebGPURenderTarget;
  private readonly targets = new Map<RenderTargetId, WebGPURenderTarget>();
  private readonly targetStates = new Map<RenderTargetId, TargetState>();
  /** RenderTarget 自有的颜色纹理句柄（ADR-0018：不能通过 device.destroy 单独销毁）。 */
  private readonly ownedColorTextures = new Set<TextureHandle>();
  private readonly frameHost: WebGPUFrameHost;

  /** 屏幕目标当前帧纹理缓存（每帧至多向 provider 请求一次；submit/present/abort 后清空）。 */
  private screenFrameTexture: ScreenFrameTexture | null = null;
  private pendingEncoder: WebGPUFrameEncoder | null = null;
  /** 是否存在已 submit 但尚未 present 的帧（ADR-0017）。 */
  private frameAwaitingPresent = false;

  constructor(deviceLike: WebGPUDeviceLike, options: WebGPUDeviceOptions) {
    assertArgument(
      deviceLike !== null && typeof deviceLike === 'object',
      'WebGPUDeviceLike 必须是有效的设备边界对象',
      '传入实现 WebGPUDeviceLike 的 DOM-free WebGPU 适配器',
    );
    assertArgument(
      options !== null && typeof options === 'object',
      'WebGPUDeviceOptions 必须是对象',
      '传入 { screen: WebGPUScreenProvider, caps?, limits?, label? }',
    );
    this.events = new EventBus<GraphicsEvents>();
    const candidateScreen = options.screen as unknown;
    assertArgument(
      candidateScreen !== null && typeof candidateScreen === 'object',
      'WebGPUDeviceOptions.screen 必须提供 WebGPUScreenProvider（屏幕纹理来源）',
      '传入包含 width / height / getCurrentTexture() 的 DOM-free 屏幕 provider',
    );
    const screen = candidateScreen as WebGPUScreenProvider;
    assertArgument(
      typeof screen.getCurrentTexture === 'function',
      'WebGPUScreenProvider.getCurrentTexture 必须是函数',
      '屏幕 provider 必须提供 getCurrentTexture(): WebGPUTexture',
    );
    this.screenProvider = screen;

    const initialSize = this.readProviderSize();
    const resolvedScreen = resolveRenderTargetDescriptor({
      ...(options.label === undefined ? {} : { label: options.label }),
      width: initialSize.width,
      height: initialSize.height,
      colorFormat: screen.format ?? 'RGBA8',
      depthFormat: screen.depthFormat ?? null,
      sampleCount: 1,
      mipmaps: false,
      filter: 'linear',
      wrap: 'clamp-to-edge',
      isScreen: true,
    });
    this.label = options.label;
    this.screenDepthFormat = resolvedScreen.depthFormat;
    this.deviceLike = deviceLike;

    this.resources = new WebGPUResources(deviceLike, {
      ...(options.caps === undefined ? {} : { caps: options.caps }),
      ...(options.limits === undefined ? {} : { limits: options.limits }),
    });
    this.caps = this.resources.caps;
    this.limits = this.resources.limits;
    this.featureLevel = deriveFeatureLevel(this.caps);

    this.assertTextureSize(
      resolvedScreen.width,
      resolvedScreen.height,
      'ScreenRenderTarget',
    );
    this.assertTargetSupported(resolvedScreen);

    const screenId = allocateRenderTargetId();
    this.screenTargetId = screenId;
    this.screenTarget = new WebGPURenderTarget(screenId, resolvedScreen, null, {
      readScreenSize: () => this.readProviderSize(),
      release: () => this.releaseScreenTarget(screenId),
    });
    this.targets.set(screenId, this.screenTarget);
    this.targetStates.set(screenId, { kind: 'screen', depth: null });
    this.frameHost = this.createFrameHost();
  }

  // ── 资源（委托 WebGPUResources） ─────────────────────

  createBuffer(desc: BufferDesc): BufferHandle {
    return this.resources.createBuffer(desc);
  }

  createTexture(desc: TextureDesc): TextureHandle {
    return this.resources.createTexture(desc);
  }

  createSampler(desc: SamplerDesc): SamplerHandle {
    return this.resources.createSampler(desc);
  }

  createShader(desc: ShaderDesc): ShaderHandle {
    return this.resources.createShader(desc);
  }

  createRenderPipeline(desc: PipelineDesc): PipelineHandle {
    return this.resources.createRenderPipeline(desc);
  }

  createBindGroupLayout(desc: BindGroupLayoutDesc): BindGroupLayoutHandle {
    return this.resources.createBindGroupLayout(desc);
  }

  createBindGroup(desc: BindGroupDesc): BindGroupHandle {
    return this.resources.createBindGroup(desc);
  }

  writeBuffer(
    handle: BufferHandle,
    data: ArrayBuffer | ArrayBufferView,
    offsetBytes = 0,
  ): void {
    this.resources.writeBuffer(handle, data, offsetBytes);
  }

  writeTexture(
    handle: TextureHandle,
    data: ArrayBuffer | ArrayBufferView,
    options: TextureWriteOptions = {},
  ): void {
    this.resources.writeTexture(handle, data, options);
  }

  destroy(handle: ResourceHandle): void {
    const id = handle as number;
    if (this.ownedColorTextures.has(handle as TextureHandle)) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `句柄 ${id} 是 RenderTarget 自有的颜色纹理附件，不能单独 destroy`,
        {
          hint: '该纹理归其 RenderTarget 所有；请调用所属 RenderTarget.destroy()（ADR-0018）',
        },
      );
    }
    this.resources.destroy(handle);
  }

  // ── RenderTarget ─────────────────────────────────────

  createRenderTarget(desc: RenderTargetDescriptor): RenderTarget {
    assertArgument(
      desc !== null && typeof desc === 'object',
      'RenderTargetDescriptor 必须是对象',
      '传入 { width, height, colorFormat, ... }（可参考 resolveRenderTargetDescriptor）',
    );
    assertArgument(
      desc.isScreen !== true,
      '屏幕 RenderTarget 全局唯一，不能通过 createRenderTarget 创建',
      '使用 getScreenRenderTarget() 获取唯一屏幕目标',
    );
    const resolved = resolveRenderTargetDescriptor(desc);
    this.assertTextureSize(resolved.width, resolved.height, 'RenderTarget');
    this.assertTargetSupported(resolved);

    const id = allocateRenderTargetId();
    const objects = this.createOffscreenAttachmentResources(resolved);
    let colorTexture: TextureHandle | null = null;
    try {
      if (resolved.sampleCount === 1) {
        colorTexture = this.resources.registerTargetColorTexture(
          {
            ...(resolved.label === undefined ? {} : { label: resolved.label }),
            width: resolved.width,
            height: resolved.height,
            format: resolved.colorFormat,
            mipmaps: resolved.mipmaps,
            sampleCount: resolved.sampleCount,
          },
          objects.colorNative,
          objects.colorView,
        );
        this.ownedColorTextures.add(colorTexture);
      }
      const state: OffscreenTargetState = {
        kind: 'offscreen',
        colorTexture,
        colorNative: objects.colorNative,
        colorView: objects.colorView,
        depthNative: objects.depthNative,
        depthView: objects.depthView,
      };
      const captured = resolved;
      const target = new WebGPURenderTarget(id, resolved, colorTexture, {
        rebuild: (width, height) => {
          // resize 先完整创建新附件与视图；失败时旧目标 / 尺寸 / 视图保持不变。
          const nextResolved = resolveRenderTargetDescriptor({
            ...resolvedDescriptorFields(captured),
            width,
            height,
          });
          this.assertTextureSize(nextResolved.width, nextResolved.height, 'RenderTarget');
          this.assertTargetSupported(nextResolved);
          this.rebuildOffscreenTarget(state, nextResolved);
        },
        release: () => this.releaseOffscreenTarget(id, state),
      });
      this.targets.set(id, target);
      this.targetStates.set(id, state);
      return target;
    } catch (error) {
      if (colorTexture !== null) {
        this.ownedColorTextures.delete(colorTexture);
        try {
          this.resources.destroy(colorTexture);
        } catch {
          // 保留原始创建错误；目标记录的 native destroy 已在 resources 中尝试。
        }
      } else {
        this.destroyNativeTextureQuietly(objects.colorNative);
      }
      if (objects.depthNative !== null) {
        this.destroyNativeTextureQuietly(objects.depthNative);
      }
      throw error;
    }
  }

  getScreenRenderTarget(): RenderTarget {
    if (this.targets.get(this.screenTargetId) !== this.screenTarget) {
      throw new EngineError('INVALID_STATE', 'ScreenRenderTarget 已销毁', {
        hint: '屏幕 RenderTarget 只应在设备生命周期结束时销毁',
      });
    }
    return this.screenTarget;
  }

  ownsRenderTarget(target: RenderTarget): boolean {
    if (target === null || typeof target !== 'object') return false;
    return this.targets.get(target.id) === target && !target.destroyed;
  }

  // ── 帧（ADR-0017 状态机；WebGPU 延迟提交） ───────────

  beginFrame(): FrameEncoder {
    if (this.pendingEncoder !== null) {
      throw new EngineError('INVALID_STATE', '上一帧尚未 submit，不能 beginFrame', {
        hint: '先 submit 或 abortFrame 当前 FrameEncoder，再开始下一帧',
      });
    }
    if (this.frameAwaitingPresent) {
      throw new EngineError('INVALID_STATE', '上一帧已 submit 但尚未 present，不能 beginFrame', {
        hint: '先 present() 已提交的帧，再开始下一帧（ADR-0017）',
      });
    }
    const encoder = new WebGPUFrameEncoder(this.frameHost);
    this.pendingEncoder = encoder;
    this.resources.beginWriteTracking();
    return encoder;
  }

  submit(encoder: FrameEncoder): void {
    if (this.pendingEncoder === null || encoder !== this.pendingEncoder) {
      throw new EngineError('INVALID_STATE', 'submit 的 FrameEncoder 不属于当前进行中的帧', {
        hint: '只 submit 当前 beginFrame() 返回的 FrameEncoder',
      });
    }
    // complete() 失败（未关闭 Pass / finish / queue.submit 抛错）时保留 pending，允许 abortFrame。
    this.pendingEncoder.complete();
    this.pendingEncoder = null;
    this.frameAwaitingPresent = true;
    // 命令已提交：结束帧内 Buffer 写时复制跟踪并释放被替换的旧原生 Buffer。
    this.resources.endWriteTracking();
    // 命令已提交，交换链当前纹理缓存失效；下一帧重新向 provider 获取。
    this.screenFrameTexture = null;
  }

  present(): void {
    if (this.pendingEncoder !== null) {
      throw new EngineError('INVALID_STATE', '当前帧尚未 submit，不能 present', {
        hint: '先 submit 再 present',
      });
    }
    if (!this.frameAwaitingPresent) {
      throw new EngineError('INVALID_STATE', '没有已提交且尚未 present 的帧', {
        hint: '每帧 submit 后只能 present 一次；下一帧请先 beginFrame()',
      });
    }
    // WebGPU 交换链在 submit 后隐式 present；这里只推进引擎帧状态并清空帧纹理缓存。
    this.frameAwaitingPresent = false;
    this.screenFrameTexture = null;
  }

  abortFrame(encoder: FrameEncoder): void {
    if (this.pendingEncoder === null) {
      throw new EngineError('INVALID_STATE', '没有打开中的帧，不能 abortFrame', {
        hint: this.frameAwaitingPresent
          ? '当前帧已 submit，只能 present()；abortFrame 只丢弃尚未提交的打开帧'
          : '先 beginFrame() 再 abortFrame()',
      });
    }
    if (encoder !== this.pendingEncoder) {
      throw new EngineError('INVALID_STATE', 'abortFrame 的 FrameEncoder 不属于当前进行中的帧', {
        hint: '只 abortFrame 当前 beginFrame() 返回的 FrameEncoder',
      });
    }
    this.pendingEncoder.discard();
    this.pendingEncoder = null;
    this.resources.endWriteTracking();
    this.screenFrameTexture = null;
  }

  // ── 像素回读（ADR-0020 / ADR-0025；G4b-2b 异步实现） ─────

  readPixels(_target: RenderTargetId, _options: ReadPixelsOptions = {}): ReadPixelsResult {
    throw new EngineError(
      'CAPABILITY_UNAVAILABLE',
      'WebGPU 后端不支持同步 readPixels（WebGPU 像素回读必须异步）',
      {
        details: { operation: 'readPixels' },
        hint: '使用 readPixelsAsync(...) 或 captureScreenshotAsync()；WebGPU 无法在不阻塞主线程的前提下同步等待 GPU 读回',
      },
    );
  }

  /**
   * WebGPU 真实异步像素回读（ADR-0025 §1；G4b-2b）。
   *
   * 校验顺序与 WebGL2 同步 `readPixels` 对齐：打开帧（INVALID_STATE）→ 目标归属 / 存活
   * （NOT_FOUND）→ 格式 / 采样数（CAPABILITY_UNAVAILABLE）→ 区域（INVALID_ARGUMENT）。
   * 流程：staging Buffer（`MAP_READ | COPY_DST`）→ `copyTextureToBuffer` → `finish` →
   * `queue.submit` → `mapAsync(WebGPUMapMode.READ)` → `getMappedRange` → 按 256 字节对齐的
   * `bytesPerRow` 逐行剔除 padding → `unmap` + `destroy`。
   *
   * 所有错误（包括校验错误）都以 rejected Promise 返回，不改变帧状态机。
   */
  async readPixelsAsync(
    targetId: RenderTargetId,
    options: ReadPixelsOptions = {},
  ): Promise<ReadPixelsResult> {
    if (this.pendingEncoder !== null) {
      throw new EngineError('INVALID_STATE', '帧打开期间不能 readPixels', {
        hint: '在 submit() / abortFrame() 之后或 present() 之后的帧边界调用 readPixels / readPixelsAsync（ADR-0020 / ADR-0025）',
      });
    }
    const target = this.targets.get(targetId);
    const state = this.targetStates.get(targetId);
    if (target === undefined || state === undefined || target.destroyed) {
      throw new EngineError(
        'NOT_FOUND',
        `RenderTarget #${targetId} 不存在、已销毁或不属于当前设备`,
        { hint: '传入由当前 GraphicsDevice 创建且未 destroy 的 RenderTargetId' },
      );
    }

    const colorFormat =
      state.kind === 'screen' ? (this.screenProvider.format ?? 'RGBA8') : target.colorFormat;
    if (colorFormat !== 'RGBA8') {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `L0 readPixels 仅支持 RGBA8 目标，RenderTarget #${targetId} 的颜色格式为 ${colorFormat}`,
        {
          details: { format: colorFormat, target: targetId },
          hint: 'L0 仅支持 RGBA8 回读；使用 RGBA8 RenderTarget，或等待后续格式支持切片',
        },
      );
    }
    if (target.sampleCount !== 1) {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `WebGPU readPixelsAsync 仅支持 sampleCount = 1 的目标，RenderTarget #${targetId} 的 sampleCount 为 ${target.sampleCount}`,
        {
          details: { sampleCount: target.sampleCount, target: targetId },
          hint: 'WebGPU copyTextureToBuffer 不能直接读取多重采样纹理；先 resolve 到单采样目标，或使用 sampleCount: 1 的目标',
        },
      );
    }

    const region = resolveReadPixelsRegion(target.width, target.height, options);
    const rowBytes = region.width * 4;
    const bytesPerRow =
      Math.ceil(rowBytes / READBACK_BYTES_PER_ROW_ALIGNMENT) * READBACK_BYTES_PER_ROW_ALIGNMENT;
    const stagingSize = bytesPerRow * region.height;
    if (!Number.isSafeInteger(bytesPerRow) || !Number.isSafeInteger(stagingSize) || stagingSize <= 0) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `readPixelsAsync 回读区域 ${region.width}×${region.height} 的 staging 大小超出安全整数范围`,
        {
          details: { operation: 'readPixelsAsync', width: region.width, height: region.height },
          hint: '缩小回读区域（width / height）',
        },
      );
    }
    if (stagingSize > this.limits.maxBufferSize) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `readPixelsAsync 回读区域 ${region.width}×${region.height} 需要 staging buffer ${stagingSize} 字节，超过 maxBufferSize=${this.limits.maxBufferSize}`,
        {
          details: {
            operation: 'readPixelsAsync',
            requiredBytes: stagingSize,
            maxBufferSize: this.limits.maxBufferSize,
          },
          hint: '缩小回读区域（width / height）或使用具备更大 maxBufferSize 的设备',
        },
      );
    }

    // 离屏目标使用当前原生颜色纹理（resize 后记录已指向新纹理）；屏幕目标按 provider
    // 当前纹理缓存策略获取（缓存有效时复用，submit / present / abortFrame 后重新获取）。
    const texture: WebGPUTexture =
      state.kind === 'screen' ? this.ensureScreenFrameTexture().texture : state.colorNative;

    let staging: WebGPUBuffer | null = null;
    let mapped = false;
    try {
      const labelBase = this.label === undefined ? 'WebGPU' : this.label;
      const created = invokeReadPixelsNative(
        'createBuffer',
        () =>
          this.deviceLike.createBuffer({
            label: `${labelBase}:readPixelsAsync:${targetId}`,
            size: stagingSize,
            usage: WebGPUBufferUsage.MAP_READ | WebGPUBufferUsage.COPY_DST,
          }),
        '检查 WebGPU 设备是否已丢失、size 是否为安全正整数，或由适配器桥接 createBuffer',
      );
      if (created === null || created === undefined || typeof created !== 'object') {
        throw new EngineError('INTERNAL', 'WebGPU createBuffer 返回空句柄（readPixelsAsync staging buffer）', {
          details: { operation: 'readPixelsAsync', stage: 'createBuffer' },
          hint: 'WebGPU 设备 createBuffer 必须返回有效 Buffer 句柄；检查适配器实现或设备是否已丢失',
        });
      }
      const stagingBuffer: WebGPUBuffer = created;
      staging = stagingBuffer;

      const mapAsync = stagingBuffer.mapAsync;
      const getMappedRange = stagingBuffer.getMappedRange;
      const unmap = stagingBuffer.unmap;
      if (
        typeof mapAsync !== 'function' ||
        typeof getMappedRange !== 'function' ||
        typeof unmap !== 'function'
      ) {
        const missing: string[] = [];
        if (typeof mapAsync !== 'function') missing.push('mapAsync');
        if (typeof getMappedRange !== 'function') missing.push('getMappedRange');
        if (typeof unmap !== 'function') missing.push('unmap');
        throw new EngineError(
          'CAPABILITY_UNAVAILABLE',
          `WebGPU staging Buffer 缺少异步映射方法: ${missing.join(' / ')}`,
          {
            details: { operation: 'readPixelsAsync', missing },
            hint: '适配器必须把真实 GPUBuffer 的 mapAsync / getMappedRange / unmap 桥接到 WebGPUBuffer 句柄上',
          },
        );
      }

      const encoder = invokeReadPixelsNative(
        'createCommandEncoder',
        () => this.deviceLike.createCommandEncoder(),
        '确认 WebGPU 设备状态 / 适配器实现，或由适配器转换为 EngineError',
      );
      if (encoder === null || encoder === undefined || typeof encoder !== 'object') {
        throw new EngineError('INTERNAL', 'WebGPU createCommandEncoder 返回空句柄', {
          details: { operation: 'readPixelsAsync', stage: 'createCommandEncoder' },
          hint: 'WebGPU 设备 createCommandEncoder 必须返回有效编码器句柄',
        });
      }
      const copyTextureToBuffer = encoder.copyTextureToBuffer;
      if (typeof copyTextureToBuffer !== 'function') {
        throw new EngineError(
          'CAPABILITY_UNAVAILABLE',
          'WebGPU CommandEncoder 缺少 copyTextureToBuffer 方法，无法执行异步像素回读',
          {
            details: { operation: 'readPixelsAsync', missing: 'copyTextureToBuffer' },
            hint: '适配器必须把真实 GPUCommandEncoder.copyTextureToBuffer 桥接到 WebGPU CommandEncoder 句柄',
          },
        );
      }

      // WebGPU 纹理坐标本身左上原点、返回行自上而下；不额外翻转 Y。
      const source: WebGPUTexelCopyTextureInfo = {
        texture,
        mipLevel: 0,
        origin: { x: region.x, y: region.y, z: 0 },
      };
      const destination: WebGPUTexelCopyBufferInfo = {
        buffer: stagingBuffer,
        offset: 0,
        bytesPerRow,
        rowsPerImage: region.height,
      };
      const copySize: WebGPUExtent3D = {
        width: region.width,
        height: region.height,
        depthOrArrayLayers: 1,
      };
      invokeReadPixelsNative(
        'copyTextureToBuffer',
        () => copyTextureToBuffer.call(encoder, source, destination, copySize),
        '确认目标纹理带 COPY_SRC 用途、staging Buffer 带 COPY_DST、bytesPerRow 为 256 的倍数；检查适配器 copyTextureToBuffer 实现',
      );

      const commandBuffer = invokeReadPixelsNative(
        'CommandEncoder.finish',
        () => encoder.finish(),
        'WebGPU CommandEncoder.finish 不应抛错；确认设备未丢失与编码器状态',
      );
      if (
        commandBuffer === null ||
        commandBuffer === undefined ||
        typeof commandBuffer !== 'object'
      ) {
        throw new EngineError('INTERNAL', 'WebGPU CommandEncoder.finish 返回空 CommandBuffer', {
          details: { operation: 'readPixelsAsync', stage: 'CommandEncoder.finish' },
          hint: 'WebGPU CommandEncoder.finish 必须返回有效 CommandBuffer 句柄',
        });
      }
      invokeReadPixelsNative(
        'Queue.submit',
        () => {
          this.deviceLike.queue.submit([commandBuffer]);
        },
        '确认 WebGPU 设备 / 队列状态，以及适配器 queue.submit 实现',
      );

      let mapPromise: Promise<void> | undefined;
      try {
        mapPromise = mapAsync.call(stagingBuffer, WebGPUMapMode.READ, 0, stagingSize);
      } catch (error) {
        if (error instanceof EngineError) throw error;
        throw new EngineError('INTERNAL', 'WebGPU readPixelsAsync mapAsync 调用失败', {
          cause: error,
          details: { operation: 'readPixelsAsync', stage: 'mapAsync' },
          hint: '确认 WebGPU 设备未丢失、staging buffer 使用 MAP_READ | COPY_DST 且范围合法；检查适配器 mapAsync 实现',
        });
      }
      if (
        mapPromise === null ||
        mapPromise === undefined ||
        typeof (mapPromise as { readonly then?: unknown }).then !== 'function'
      ) {
        throw new EngineError('INTERNAL', 'WebGPU mapAsync 未返回 Promise', {
          details: { operation: 'readPixelsAsync', stage: 'mapAsync' },
          hint: 'GPUBuffer.mapAsync 必须返回 Promise；检查适配器桥接实现',
        });
      }
      try {
        await mapPromise;
      } catch (error) {
        if (error instanceof EngineError) throw error;
        throw new EngineError('INTERNAL', 'WebGPU readPixelsAsync mapAsync 失败', {
          cause: error,
          details: { operation: 'readPixelsAsync', stage: 'mapAsync' },
          hint: '确认 WebGPU 设备未丢失、staging buffer 使用 MAP_READ | COPY_DST 且 map 范围合法；检查适配器 mapAsync 实现',
        });
      }
      mapped = true;

      const mappedBuffer = invokeReadPixelsNative(
        'getMappedRange',
        () => getMappedRange.call(stagingBuffer, 0, stagingSize),
        '确认 mapAsync 已成功完成且 getMappedRange 范围与映射大小一致；检查适配器 getMappedRange 实现',
      );
      if (
        mappedBuffer === null ||
        mappedBuffer === undefined ||
        typeof mappedBuffer !== 'object' ||
        Object.prototype.toString.call(mappedBuffer) !== '[object ArrayBuffer]'
      ) {
        throw new EngineError('INTERNAL', 'WebGPU getMappedRange 未返回 ArrayBuffer', {
          details: { operation: 'readPixelsAsync', stage: 'getMappedRange' },
          hint: 'GPUBuffer.getMappedRange 必须返回 ArrayBuffer；检查适配器桥接实现',
        });
      }
      const mappedByteLength: unknown = (mappedBuffer as { readonly byteLength?: unknown }).byteLength;
      if (typeof mappedByteLength !== 'number' || mappedByteLength < stagingSize) {
        throw new EngineError(
          'INTERNAL',
          `WebGPU getMappedRange 返回的 ArrayBuffer 长度 ${String(mappedByteLength)} 小于所需 ${stagingSize} 字节`,
          {
            details: {
              operation: 'readPixelsAsync',
              stage: 'getMappedRange',
              requiredBytes: stagingSize,
              actualBytes: typeof mappedByteLength === 'number' ? mappedByteLength : null,
            },
            hint: 'GPUBuffer.getMappedRange 返回范围必须覆盖 mapAsync 映射的整个 staging buffer',
          },
        );
      }

      const data = invokeReadPixelsNative(
        'readMappedRange',
        () => {
          const mappedView = new Uint8Array(mappedBuffer, 0, stagingSize);
          const output = new Uint8Array(rowBytes * region.height);
          for (let row = 0; row < region.height; row += 1) {
            const sourceOffset = row * bytesPerRow;
            output.set(mappedView.subarray(sourceOffset, sourceOffset + rowBytes), row * rowBytes);
          }
          return output;
        },
        '确认 getMappedRange 返回的 ArrayBuffer 未 detached 且长度足够；检查适配器实现',
      );
      return { width: region.width, height: region.height, data };
    } finally {
      if (staging !== null) {
        const stagingBuffer = staging;
        if (mapped) {
          try {
            stagingBuffer.unmap?.();
          } catch {
            // 清理路径的 unmap 失败不覆盖读取结果 / 原始错误；destroy 仍会执行。
          }
        }
        try {
          stagingBuffer.destroy?.();
        } catch {
          // 清理路径的 destroy 失败不覆盖原始错误；映射已 unmap，缓冲区可由宿主回收。
        }
      }
    }
  }

  // ── 内部：屏幕 provider / 尺寸 ───────────────────────

  private readProviderSize(): { readonly width: number; readonly height: number } {
    let width: unknown;
    let height: unknown;
    try {
      width = this.screenProvider.width;
      height = this.screenProvider.height;
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('INTERNAL', 'WebGPUScreenProvider 尺寸读取失败', {
        cause: error,
        details: { operation: 'ScreenProvider.width/height' },
        hint: '屏幕 provider 的 width / height getter 不应抛错；检查宿主适配器实现',
      });
    }
    assertPositiveSafeInteger(width, 'WebGPUScreenProvider.width');
    assertPositiveSafeInteger(height, 'WebGPUScreenProvider.height');
    return { width, height };
  }

  private ensureScreenFrameTexture(): ScreenFrameTexture {
    if (this.screenFrameTexture !== null) {
      return this.screenFrameTexture;
    }
    const size = this.readProviderSize();
    let texture: WebGPUTexture;
    try {
      texture = this.screenProvider.getCurrentTexture();
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('INTERNAL', 'WebGPUScreenProvider.getCurrentTexture 调用失败', {
        cause: error,
        details: { operation: 'ScreenProvider.getCurrentTexture' },
        hint: '屏幕 provider 必须返回当前帧交换链纹理；检查宿主适配器 / 交换链状态',
      });
    }
    if (texture === null || texture === undefined || typeof texture !== 'object') {
      throw new EngineError('INTERNAL', 'WebGPUScreenProvider.getCurrentTexture 返回空纹理', {
        details: { operation: 'ScreenProvider.getCurrentTexture' },
        hint: '屏幕 provider 必须返回有效的 WebGPUTexture 句柄',
      });
    }
    const view = this.resources.createTargetTextureView(texture);
    const frame: ScreenFrameTexture = {
      texture,
      view,
      width: size.width,
      height: size.height,
    };
    this.screenFrameTexture = frame;
    return frame;
  }

  private ensureScreenDepthTexture(
    width: number,
    height: number,
  ): WebGPUTextureView {
    const state = this.targetStates.get(this.screenTargetId);
    if (state === undefined || state.kind !== 'screen') {
      throw new EngineError('NOT_FOUND', `RenderTarget #${this.screenTargetId} 不存在或已销毁`, {
        hint: '屏幕目标已销毁，不能继续用于 Pass',
      });
    }
    if (this.screenDepthFormat === null) {
      // 调用方（buildRenderPassDescriptor）只在 depthFormat !== null 时进入。
      throw new EngineError('INTERNAL', '屏幕目标没有深度格式，无法创建深度附件视图', {
        hint: '检查 screen provider 的 depthFormat 与目标元数据是否一致',
      });
    }
    if (state.depth !== null && state.depth.width === width && state.depth.height === height) {
      return state.depth.view;
    }
    let native: WebGPUTexture | null = null;
    try {
      native = this.resources.createTargetDepthTextureNative({
        ...(this.label === undefined ? {} : { label: this.label }),
        width,
        height,
        format: this.screenDepthFormat,
        sampleCount: 1,
      });
      const view = this.resources.createTargetTextureView(native);
      const previous = state.depth;
      state.depth = { width, height, native, view };
      if (previous !== null) {
        this.destroyNativeTextureQuietly(previous.native);
      }
      return view;
    } catch (error) {
      if (native !== null) {
        this.destroyNativeTextureQuietly(native);
      }
      throw error;
    }
  }

  private releaseScreenTarget(id: RenderTargetId): void {
    const state = this.targetStates.get(id);
    this.targets.delete(id);
    this.targetStates.delete(id);
    if (state !== undefined && state.kind === 'screen' && state.depth !== null) {
      this.destroyNativeTextureQuietly(state.depth.native);
    }
    this.screenFrameTexture = null;
  }

  // ── 内部：RenderTarget 附件创建 / 重建 / 释放 ───────

  private createOffscreenAttachmentResources(
    descriptor: ResolvedRenderTargetDescriptor,
  ): OffscreenAttachmentResources {
    let colorNative: WebGPUTexture | null = null;
    let depthNative: WebGPUTexture | null = null;
    try {
      colorNative = this.resources.createTargetColorTextureNative({
        ...(descriptor.label === undefined ? {} : { label: descriptor.label }),
        width: descriptor.width,
        height: descriptor.height,
        format: descriptor.colorFormat,
        mipmaps: descriptor.mipmaps,
        sampleCount: descriptor.sampleCount,
      });
      const colorView = this.resources.createTargetTextureView(colorNative);
      let depthView: WebGPUTextureView | null = null;
      if (descriptor.depthFormat !== null) {
        depthNative = this.resources.createTargetDepthTextureNative({
          ...(descriptor.label === undefined ? {} : { label: descriptor.label }),
          width: descriptor.width,
          height: descriptor.height,
          format: descriptor.depthFormat,
          sampleCount: descriptor.sampleCount,
        });
        depthView = this.resources.createTargetTextureView(depthNative);
      }
      return { colorNative, colorView, depthNative, depthView };
    } catch (error) {
      if (depthNative !== null) this.destroyNativeTextureQuietly(depthNative);
      if (colorNative !== null) this.destroyNativeTextureQuietly(colorNative);
      throw error;
    }
  }

  private rebuildOffscreenTarget(
    state: OffscreenTargetState,
    descriptor: ResolvedRenderTargetDescriptor,
  ): void {
    // 先完整创建新颜色 / 深度纹理与视图；失败时抛错且 state 保持旧资源。
    const next = this.createOffscreenAttachmentResources(descriptor);
    let oldColorNative: WebGPUTexture;
    if (state.colorTexture !== null) {
      oldColorNative = this.resources.replaceTargetColorTexture(
        state.colorTexture,
        {
          ...(descriptor.label === undefined ? {} : { label: descriptor.label }),
          width: descriptor.width,
          height: descriptor.height,
          format: descriptor.colorFormat,
          mipmaps: descriptor.mipmaps,
          sampleCount: descriptor.sampleCount,
        },
        next.colorNative,
        next.colorView,
      );
    } else {
      oldColorNative = state.colorNative;
    }
    const oldDepthNative = state.depthNative;
    state.colorNative = next.colorNative;
    state.colorView = next.colorView;
    state.depthNative = next.depthNative;
    state.depthView = next.depthView;
    // 旧原生纹理在提交新状态后释放（WebGPU 无 view.destroy；原生纹理 destroy 幂等）。
    this.destroyNativeTextureQuietly(oldColorNative);
    if (oldDepthNative !== null) {
      this.destroyNativeTextureQuietly(oldDepthNative);
    }
  }

  private releaseOffscreenTarget(id: RenderTargetId, state: OffscreenTargetState): void {
    this.targets.delete(id);
    this.targetStates.delete(id);
    if (state.colorTexture !== null) {
      this.ownedColorTextures.delete(state.colorTexture);
      try {
        // 移除资源记录并销毁当前原生颜色纹理（resize 后记录已指向最新原生纹理）。
        this.resources.destroy(state.colorTexture);
      } finally {
        if (state.depthNative !== null) {
          this.destroyNativeTextureQuietly(state.depthNative);
        }
      }
    } else {
      this.destroyNativeTextureQuietly(state.colorNative);
      if (state.depthNative !== null) {
        this.destroyNativeTextureQuietly(state.depthNative);
      }
    }
  }

  private destroyNativeTextureQuietly(native: WebGPUTexture): void {
    try {
      this.resources.destroyNativeTexture(native);
    } catch {
      // 清理路径不覆盖原始错误 / 不破坏已提交状态；底层 destroy 失败由宿主资源管理兜底。
    }
  }

  // ── 内部：校验 ───────────────────────────────────────

  private assertTextureSize(width: number, height: number, context: string): void {
    assertArgument(
      width <= this.limits.maxTextureDimension2D && height <= this.limits.maxTextureDimension2D,
      `${context} 尺寸 ${width}×${height} 超过 maxTextureDimension2D=${this.limits.maxTextureDimension2D}`,
      '缩小尺寸或拆分纹理',
    );
  }

  private assertTargetSupported(descriptor: ResolvedRenderTargetDescriptor): void {
    if (descriptor.colorFormat === 'RGBA16F') {
      assertFloatRenderTargetCapability(this.caps, 'RenderTarget');
    }
    assertSampleCountCapability(this.caps, descriptor.sampleCount, 'RenderTarget');
    if (descriptor.sampleCount !== 1) {
      if (descriptor.sampleCount !== 4) {
        throw new EngineError(
          'CAPABILITY_UNAVAILABLE',
          `WebGPU RenderTarget 仅支持 sampleCount 1 或 4，收到 ${descriptor.sampleCount}`,
          {
            details: { requested: descriptor.sampleCount },
            hint: 'WebGPU 规范合法采样数只有 1 与 4；使用 sampleCount: 1 或 4',
          },
        );
      }
      assertArgument(
        !descriptor.mipmaps,
        'WebGPU 多重采样 RenderTarget 要求 mipmaps: false',
        '多重采样目标不生成 mip 链；关闭 mipmaps 或改用 sampleCount: 1',
      );
    }
  }

  // ── 内部：帧宿主（供 FrameEncoder / PassEncoder 调用） ──

  private createFrameHost(): WebGPUFrameHost {
    return {
      device: this.deviceLike,
      limits: this.limits,
      caps: this.caps,
      resolveTargetMetadata: (targetId): WebGPUPassTargetInfo => {
        const target = this.targets.get(targetId);
        const state = this.targetStates.get(targetId);
        if (target === undefined || state === undefined || target.destroyed) {
          throw new EngineError(
            'NOT_FOUND',
            `RenderTarget #${targetId} 不存在、已销毁或不属于当前设备`,
            { hint: '传入由当前 GraphicsDevice 创建且未 destroy 的 RenderTargetId' },
          );
        }
        if (state.kind === 'screen') {
          const size = this.readProviderSize();
          return {
            targetId,
            isScreen: true,
            width: size.width,
            height: size.height,
            colorFormat: target.colorFormat,
            depthFormat: target.depthFormat,
          };
        }
        return {
          targetId,
          isScreen: false,
          width: target.width,
          height: target.height,
          colorFormat: target.colorFormat,
          depthFormat: target.depthFormat,
        };
      },
      validateTargetCount: (count) => this.assertTargetCount(count),
      buildRenderPassDescriptor: (targetInfos, clear, label) =>
        this.buildRenderPassDescriptor(targetInfos, clear, label),
      createCommandEncoder: () => this.createCommandEncoder(),
      assertTargetAlive: (targetId) => {
        const target = this.targets.get(targetId);
        const state = this.targetStates.get(targetId);
        if (target === undefined || state === undefined || target.destroyed) {
          throw new EngineError(
            'NOT_FOUND',
            `RenderTarget #${targetId} 不存在、已销毁或不属于当前设备`,
            { hint: '传入由当前 GraphicsDevice 创建且未 destroy 的 RenderTargetId' },
          );
        }
      },
      getPipelineInfo: (handle): WebGPUPipelineInfo => this.resources.getPipelineInfo(handle),
      getBindGroupInfo: (handle): WebGPUBindGroupInfo =>
        this.resources.getBindGroupInfo(handle),
      resolveBindGroupForDraw: (handle) => this.resources.resolveBindGroupForDraw(handle),
      getBufferInfo: (handle): WebGPUBufferInfo => this.resources.getBufferInfo(handle),
    };
  }

  private assertTargetCount(count: number): void {
    assertArgument(
      count >= 1,
      'Pass 至少需要一个 RenderTarget',
      'PassDesc.targets 不能为空',
    );
    assertArgument(
      count <= this.limits.maxColorAttachments,
      `Pass 写入 ${count} 个目标，超过 maxColorAttachments=${this.limits.maxColorAttachments}`,
      '减少 MRT 附件或拆成多个 Pass',
    );
    if (count > this.caps.mrt) {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `当前设备最多支持 ${this.caps.mrt} 个 Color Attachment，请求 ${count} 个`,
        {
          details: { requested: count, available: this.caps.mrt },
          hint: '降级为多个 Pass 或减少 MRT 附件',
        },
      );
    }
    if (count > 1) {
      // 即使测试 / 后续 profile 注入更高 caps.mrt，本切片的 WebGPU 管线仍只有单 color target。
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `WebGPU L0 绘制路径仅支持单 Color Attachment，请求 ${count} 个目标`,
        {
          details: { requested: count, available: 1 },
          hint: 'WebGPU MRT 尚未实现（管线仅单 color target）；拆成多个 Pass 或使用支持 MRT 的后端',
        },
      );
    }
  }

  private createCommandEncoder(): WebGPUCommandEncoder {
    let encoder: WebGPUCommandEncoder;
    try {
      encoder = this.deviceLike.createCommandEncoder();
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('INTERNAL', 'WebGPU createCommandEncoder 调用失败', {
        cause: error,
        details: { operation: 'createCommandEncoder' },
        hint: '确认 WebGPU 设备状态 / 适配器实现，或由适配器转换为 EngineError',
      });
    }
    if (encoder === null || encoder === undefined) {
      throw new EngineError('INTERNAL', 'WebGPU createCommandEncoder 返回空句柄', {
        details: { operation: 'createCommandEncoder' },
        hint: 'WebGPU 设备 createCommandEncoder 必须返回有效编码器句柄',
      });
    }
    return encoder;
  }

  private buildRenderPassDescriptor(
    targets: readonly WebGPUPassTargetInfo[],
    clear: WebGPUPassClearValues,
    label?: string,
  ): WebGPURenderPassDescriptor {
    const colorAttachments: WebGPURenderPassColorAttachment[] = [];
    for (const info of targets) {
      const state = this.targetStates.get(info.targetId);
      if (state === undefined) {
        throw new EngineError(
          'NOT_FOUND',
          `RenderTarget #${info.targetId} 不存在、已销毁或不属于当前设备`,
          { hint: '传入由当前 GraphicsDevice 创建且未 destroy 的 RenderTargetId' },
        );
      }
      let view: WebGPUTextureView;
      if (state.kind === 'screen') {
        view = this.ensureScreenFrameTexture().view;
      } else if (state.colorTexture !== null) {
        // 通过资源记录取当前视图（同时把颜色纹理标记为本帧已作为附件使用；若其被
        // writeTexture 帧内 COW 替换会显式拒绝，保证附件 / 采样视图与原生纹理同步）。
        view = this.resources.getTextureView(state.colorTexture);
      } else {
        view = state.colorView;
      }
      if (clear.clearColor !== undefined) {
        const [r, g, b, a] = clear.clearColor;
        colorAttachments.push({
          view,
          clearValue: { r, g, b, a },
          loadOp: 'clear',
          storeOp: 'store',
        });
      } else {
        colorAttachments.push({
          view,
          loadOp: 'load',
          storeOp: 'store',
        });
      }
    }

    let depthStencilAttachment: WebGPURenderPassDepthStencilAttachment | undefined;
    const primary = targets[0];
    if (primary !== undefined && primary.depthFormat !== null) {
      const state = this.targetStates.get(primary.targetId);
      let depthView: WebGPUTextureView | null;
      if (state !== undefined && state.kind === 'screen') {
        depthView = this.ensureScreenDepthTexture(primary.width, primary.height);
      } else if (state !== undefined) {
        depthView = state.depthView;
      } else {
        depthView = null;
      }
      if (depthView === null) {
        throw new EngineError(
          'INTERNAL',
          `RenderTarget #${primary.targetId} 声明 depthFormat=${primary.depthFormat}，但缺少深度附件视图`,
          { hint: 'RenderTarget 内部状态不一致；检查目标创建 / resize 流程' },
        );
      }
      const base: WebGPURenderPassDepthStencilAttachment = {
        view: depthView,
        depthLoadOp: clear.clearDepth !== undefined ? 'clear' : 'load',
        depthStoreOp: 'store',
        ...(clear.clearDepth === undefined ? {} : { depthClearValue: clear.clearDepth }),
      };
      if (primary.depthFormat === 'Depth24Stencil8') {
        depthStencilAttachment = {
          ...base,
          stencilLoadOp: clear.clearStencil !== undefined ? 'clear' : 'load',
          stencilStoreOp: 'store',
          ...(clear.clearStencil === undefined
            ? {}
            : { stencilClearValue: clear.clearStencil }),
        };
      } else {
        depthStencilAttachment = base;
      }
    }

    return {
      ...(label === undefined ? {} : { label }),
      colorAttachments,
      ...(depthStencilAttachment === undefined ? {} : { depthStencilAttachment }),
    };
  }
}
