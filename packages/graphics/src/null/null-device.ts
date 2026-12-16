/**
 * Null 图形后端（Headless）。
 *
 * ADR-0006：不创建任何 GL / GPU 上下文，绘制调用全部 no-op，
 * 但保留 RenderGraph 的 Pass 遍历、句柄校验与资源统计，用于无 GPU 环境的逻辑验证。
 */

import { assertArgument, EngineError, EventBus } from '@ventogame/core';

import {
  deriveFeatureLevel,
  hasBaselineCapabilities,
  L0_CAPABILITIES,
} from '../api/capabilities';
import type {
  FeatureLevel,
  GraphicsBackendKind,
  GraphicsCapabilities,
  ShaderLanguage,
} from '../api/capabilities';
import type {
  BindGroupDesc,
  BindGroupEntry,
  BindGroupLayoutDesc,
  BindGroupLayoutEntry,
  ShaderStage,
} from '../api/bindings';
import type {
  FrameEncoder,
  GraphicsDevice,
  GraphicsLimits,
  PassDesc,
  PassEncoder,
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
import { allocateRenderTargetId, allocateResourceHandle } from '../api/ids';
import type {
  BufferDesc,
  BufferUsage,
  IndexFormat,
  PipelineDesc,
  SamplerDesc,
  ShaderBindingMeta,
  ShaderDesc,
  TextureDesc,
  TextureWriteOptions,
  TextureUsage,
} from '../api/resources';
import type {
  PixelFormat,
  RenderTarget,
  RenderTargetDescriptor,
  RenderTargetId,
  ResolvedRenderTargetDescriptor,
  SampleCount,
} from '../api/render-target';
import { resolveRenderTargetDescriptor } from '../api/render-target';
import { byteLengthOfView, resolveTextureWriteLayout } from '../api/texture-write';
import {
  BUFFER_USAGES,
  INDEX_FORMATS,
  SHADER_STAGES,
  TEXTURE_USAGES,
  VERTEX_FORMAT_BYTE_SIZES,
  assertFloatRenderTargetCapability,
  assertClearColor,
  assertFiniteNumber,
  assertIndexBufferOffset,
  assertNonNegativeInteger,
  assertPositiveInteger,
  assertSampleCountCapability,
  assertShaderBindingMeta,
  assertUsageList,
  buildBindGroupLayoutEntries,
  cloneShaderBindingMeta,
  resolveBufferBindingRange,
  resolvePipelineOptions,
  resolvePipelineVertexBufferLayouts,
  resolveSamplerDesc,
} from '../api/validation';
import type { PipelineVertexBufferLayout } from '../api/validation';
import { NullRenderTarget } from './null-render-target';

export const NULL_GRAPHICS_LIMITS: GraphicsLimits = Object.freeze({
  maxTextureDimension2D: 8192,
  maxBufferSize: 64 * 1024 * 1024,
  maxVertexBuffers: 8,
  maxVertexAttributes: 16,
  maxVertexBufferArrayStride: 2048,
  maxColorAttachments: 4,
  maxBindGroups: 4,
  // 以下是 headless 夹具值，不是任何平台事实；Shadow/UBO 相关测试可按需用
  // NullGraphicsDeviceOptions.limits 覆盖。
  maxTextureImageUnits: 16,
  maxCombinedTextureImageUnits: 32,
  maxUniformBufferBindings: 24,
  maxUniformBlockSize: 65536,
  maxVertexUniformBlocks: 12,
  maxFragmentUniformBlocks: 12,
  uniformBufferOffsetAlignment: 256,
  maxAnisotropy: 16,
});

export interface NullGraphicsDeviceOptions {
  /** 覆盖 L0 基线能力，用于模拟不同 Capability 集合（例如 L1 / L2 场景）。 */
  readonly capabilities?: Partial<GraphicsCapabilities>;
  readonly limits?: Partial<GraphicsLimits>;
  readonly screenWidth?: number;
  readonly screenHeight?: number;
}

export interface NullGraphicsStats {
  readonly framesStarted: number;
  readonly framesSubmitted: number;
  readonly framesPresented: number;
  /** 被 `abortFrame` 丢弃的未提交帧数（ADR-0017）。 */
  readonly framesAborted: number;
  readonly passesExecuted: number;
  readonly drawCalls: number;
  readonly vertices: number;
  readonly instances: number;
  readonly resourcesCreated: number;
  readonly resourcesDestroyed: number;
  readonly resourcesLive: number;
  readonly renderTargetsLive: number;
  readonly renderTargetBytes: number;
}

type ResourceKind =
  | 'buffer'
  | 'texture'
  | 'sampler'
  | 'shader'
  | 'pipeline'
  | 'bind-group-layout'
  | 'bind-group';

interface BufferResource {
  readonly kind: 'buffer';
  readonly size: number;
  readonly usage: readonly BufferUsage[];
}

interface TextureResource {
  readonly kind: 'texture';
  readonly usage: readonly TextureUsage[];
  /** resize 时更新（仅 RenderTarget 自有的颜色纹理，ADR-0018）。 */
  width: number;
  height: number;
  readonly format: PixelFormat;
  readonly mipmaps: boolean;
  readonly sampleCount: SampleCount;
}

interface SamplerResource {
  readonly kind: 'sampler';
}

interface ShaderResource {
  readonly kind: 'shader';
  readonly stage: ShaderStage;
  readonly language: ShaderLanguage;
  /** 入口点；GLSL 变体可省略（存 null，由后端整段编译，不选入口）。 */
  readonly entryPoint: string | null;
  /** 构建期 binding meta（GLSL 必填，WGSL 可选）；只保存、不在运行时推断。 */
  readonly bindings: ShaderBindingMeta | null;
}

interface PipelineResource {
  readonly kind: 'pipeline';
  readonly bindGroupLayouts: readonly BindGroupLayoutHandle[];
  /** 管线声明的顶点缓冲布局；draw 前必须为每个 slot setVertexBuffer。 */
  readonly vertexBuffers: readonly PipelineVertexBufferLayout[];
}

interface BindGroupLayoutResource {
  readonly kind: 'bind-group-layout';
  readonly entries: ReadonlyMap<number, BindGroupLayoutEntry>;
}

interface BindGroupResource {
  readonly kind: 'bind-group';
  /** 创建该 BindGroup 时使用的布局句柄，用于与 pipeline 声明的布局做匹配。 */
  readonly layout: BindGroupLayoutHandle;
  readonly entries: ReadonlyMap<number, BindGroupEntry>;
}

type ResourceRecord =
  | BufferResource
  | TextureResource
  | SamplerResource
  | ShaderResource
  | PipelineResource
  | BindGroupLayoutResource
  | BindGroupResource;

interface NullEncoderHooks {
  validateTargetId(targetId: RenderTargetId): void;
  validateBufferUsage(handle: BufferHandle, required: BufferUsage, context: string): void;
  validateVertexSlot(slot: number): void;
  validateTargetCount(count: number): void;
  validateBindGroupIndex(index: number): void;
  getBindGroupLayout(handle: BindGroupHandle): BindGroupLayoutHandle;
  /** 校验 BindGroup 本身及其条目引用的资源仍存活（draw 时解析，ADR-0019 §7）。 */
  validateBindGroupResources(handle: BindGroupHandle): void;
  getPipelineLayouts(handle: PipelineHandle): readonly BindGroupLayoutHandle[];
  getPipelineVertexBufferLayouts(handle: PipelineHandle): readonly PipelineVertexBufferLayout[];
  /** 读取 buffer 当前大小（draw 容量校验用）；句柄失效时报 NOT_FOUND。 */
  getBufferSize(handle: BufferHandle): number;
}

interface NullFrameCounters {
  passes: number;
  drawCalls: number;
  vertices: number;
  instances: number;
}

export class NullGraphicsDevice implements GraphicsDevice {
  readonly backend: GraphicsBackendKind = 'null';
  readonly caps: GraphicsCapabilities;
  readonly featureLevel: FeatureLevel;
  readonly limits: GraphicsLimits;
  readonly events: EventBus<GraphicsEvents>;

  private readonly screenTarget: NullRenderTarget;
  private readonly targets = new Map<number, NullRenderTarget>();
  private readonly resources = new Map<number, ResourceRecord>();
  /**
   * 归属于 RenderTarget 的颜色附件纹理（ADR-0018）。
   * 不进入显式 `resources` 表：不计入 resourcesLive / resourcesCreated /
   * resourcesDestroyed，内存由所属目标的 estimatedBytes 体现。
   */
  private readonly targetTextures = new Map<number, TextureResource>();
  private readonly stats = {
    framesStarted: 0,
    framesSubmitted: 0,
    framesPresented: 0,
    framesAborted: 0,
    passesExecuted: 0,
    drawCalls: 0,
    vertices: 0,
    instances: 0,
    resourcesCreated: 0,
    resourcesDestroyed: 0,
  };

  private pendingEncoder: NullFrameEncoder | null = null;
  /** 是否存在已 submit 但尚未 present 的帧；present 之前禁止 beginFrame（ADR-0017）。 */
  private frameAwaitingPresent = false;

  constructor(options: NullGraphicsDeviceOptions = {}) {
    this.events = new EventBus<GraphicsEvents>();
    const caps: GraphicsCapabilities = { ...L0_CAPABILITIES, ...options.capabilities };
    assertArgument(
      hasBaselineCapabilities(caps),
      'GraphicsCapabilities 不满足 L0 基线（uniformBuffer / instancing / nonPowerOfTwoMipmap）',
      'L0 是交付底线；设备不具备基线能力时不能创建',
    );
    this.caps = Object.freeze(caps);
    this.featureLevel = deriveFeatureLevel(this.caps);
    this.limits = Object.freeze({ ...NULL_GRAPHICS_LIMITS, ...options.limits });

    const resolved = resolveRenderTargetDescriptor({
      width: options.screenWidth ?? 1280,
      height: options.screenHeight ?? 720,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
      sampleCount: 1,
      mipmaps: false,
      filter: 'linear',
      wrap: 'clamp-to-edge',
      isScreen: true,
    });
    this.assertTextureSize(resolved.width, resolved.height, 'ScreenRenderTarget');
    this.assertTargetSupported(resolved);

    const screenId = allocateRenderTargetId();
    this.screenTarget = new NullRenderTarget(screenId, resolved, {
      // 屏幕目标没有可采样颜色纹理（ADR-0018）。
      onDestroy: () => {
        this.targets.delete(screenId);
      },
    });
    this.targets.set(screenId, this.screenTarget);
  }

  // ── 资源 ─────────────────────────────────────────────

  createBuffer(desc: BufferDesc): BufferHandle {
    assertPositiveInteger(desc.size, 'Buffer.size');
    assertUsageList(desc.usage, BUFFER_USAGES, 'Buffer');
    assertArgument(
      desc.size <= this.limits.maxBufferSize,
      `Buffer 大小 ${desc.size} 超过上限 ${this.limits.maxBufferSize}`,
      '拆分 Buffer 或降低大小',
    );
    return this.allocate({
      kind: 'buffer',
      size: desc.size,
      usage: [...desc.usage],
    }) as BufferHandle;
  }

  createTexture(desc: TextureDesc): TextureHandle {
    const resolved = resolveRenderTargetDescriptor({
      width: desc.width,
      height: desc.height,
      colorFormat: desc.format,
      sampleCount: desc.sampleCount,
      mipmaps: desc.mipmaps,
    });
    this.assertTextureSize(resolved.width, resolved.height, 'Texture');
    this.assertSampleCountSupported(resolved.sampleCount, 'Texture');
    const usage: readonly TextureUsage[] = desc.usage ?? ['sampled'];
    assertUsageList(usage, TEXTURE_USAGES, 'Texture');
    if (usage.includes('render-target') && resolved.colorFormat === 'RGBA16F') {
      this.assertFloatRenderTargetSupported('Texture render-target');
    }
    if (usage.includes('storage') && !this.caps.storageTexture) {
      throw new EngineError('CAPABILITY_UNAVAILABLE', '当前设备不支持 Storage Texture', {
        details: { required: 'storageTexture' },
        hint: '降级为普通采样纹理，或使用具备该能力的设备',
      });
    }
    return this.allocate({
      kind: 'texture',
      usage: [...usage],
      width: resolved.width,
      height: resolved.height,
      format: resolved.colorFormat,
      mipmaps: resolved.mipmaps,
      sampleCount: resolved.sampleCount,
    }) as TextureHandle;
  }

  createSampler(desc: SamplerDesc): SamplerHandle {
    // 采样器描述校验与能力门控与 WebGL2 后端共用同一份实现（api/validation.ts）。
    resolveSamplerDesc(desc, this.limits);
    return this.allocate({ kind: 'sampler' }) as SamplerHandle;
  }

  createShader(desc: ShaderDesc): ShaderHandle {
    assertArgument(
      SHADER_STAGES.includes(desc.stage),
      `不支持的 Shader.stage: ${String(desc.stage)}`,
      `可用阶段：${SHADER_STAGES.join(' / ')}`,
    );
    // compute 属 L2：设备不具备该能力时如实拒绝，不伪造（AGENTS 红线 14）。
    if (desc.stage === 'compute') {
      this.assertCapabilitySupported(this.caps.compute, 'compute', 'Shader.stage = compute');
    }
    if (!this.caps.shaderLanguage.includes(desc.language)) {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `当前设备不支持着色器语言 ${String(desc.language)}`,
        {
          details: { requested: desc.language, supported: [...this.caps.shaderLanguage] },
          hint: '使用设备支持的着色器变体（WGSL 是唯一事实来源）',
        },
      );
    }
    assertArgument(
      typeof desc.code === 'string' && desc.code.trim().length > 0,
      'Shader.code 不能为空',
      '传入 WGSL 源码；GLSL ES 3.00 变体由构建期生成（ADR-0008）',
    );
    if (desc.language === 'wgsl') {
      // WGSL 模块可含多个入口点，必须显式声明 stage 的入口（ADR-0016）。
      assertArgument(
        typeof desc.entryPoint === 'string' && desc.entryPoint.trim().length > 0,
        'WGSL Shader.entryPoint 必须是非空字符串',
        '显式提供该 stage 的入口点名称（例如 "vs_main" / "fs_main"），避免多入口歧义',
      );
    } else if (desc.entryPoint !== undefined) {
      assertArgument(
        typeof desc.entryPoint === 'string' && desc.entryPoint.trim().length > 0,
        'Shader.entryPoint 不能为空字符串',
        '提供构建期生成的入口点名称，或省略（GLSL 变体整段编译）',
      );
    }
    if (desc.language === 'glsl-es-300') {
      // WebGL2 只能按构建期 meta 查表绑定资源，不能从 GLSL 反推（ADR-0016）。
      assertArgument(
        desc.bindings !== undefined,
        'glsl-es-300 变体必须提供 Shader.bindings（构建期 binding meta）',
        '没有绑定时传入 { uniformBlocks: [], textures: [] }；不得在运行时从 GLSL 推断',
      );
      assertShaderBindingMeta(desc.bindings);
    } else if (desc.bindings !== undefined) {
      assertShaderBindingMeta(desc.bindings);
    }
    return this.allocate({
      kind: 'shader',
      stage: desc.stage,
      language: desc.language,
      entryPoint: desc.language === 'wgsl' ? (desc.entryPoint as string) : (desc.entryPoint ?? null),
      bindings: desc.bindings === undefined ? null : cloneShaderBindingMeta(desc.bindings),
    }) as ShaderHandle;
  }

  createRenderPipeline(desc: PipelineDesc): PipelineHandle {
    const vertexShader = this.assertShaderForStage(
      desc.vertexShader,
      'vertex',
      'RenderPipeline.vertexShader',
    );
    const fragmentShader = this.assertShaderForStage(
      desc.fragmentShader,
      'fragment',
      'RenderPipeline.fragmentShader',
    );
    // 两阶段必须来自同一语言的变体：WGSL 管线用 WGSL，WebGL2 管线用 GLSL。
    assertArgument(
      vertexShader.language === fragmentShader.language,
      `RenderPipeline 两阶段语言不一致：vertexShader 为 ${vertexShader.language}，fragmentShader 为 ${fragmentShader.language}`,
      '同一管线的两个阶段必须使用同一语言的着色器变体（不得 WGSL 与 GLSL 混用）',
    );
    const vertexBuffers = resolvePipelineVertexBufferLayouts(desc.vertexBuffers, this.limits);
    const layoutHandles = desc.bindGroupLayouts ?? [];
    assertArgument(
      Array.isArray(layoutHandles),
      'RenderPipeline.bindGroupLayouts 必须是数组',
      '按 group index 顺序传入 BindGroupLayoutHandle',
    );
    assertArgument(
      layoutHandles.length <= this.limits.maxBindGroups,
      `RenderPipeline.bindGroupLayouts 数量 ${layoutHandles.length} 超过 maxBindGroups=${this.limits.maxBindGroups}`,
      '减少管线声明的绑定组布局，或使用具备更高限制的设备',
    );
    for (const layout of layoutHandles) {
      this.assertResourceKind(layout, 'bind-group-layout');
    }
    resolvePipelineOptions(desc, this.caps);
    return this.allocate({
      kind: 'pipeline',
      bindGroupLayouts: [...layoutHandles],
      vertexBuffers,
    }) as PipelineHandle;
  }

  createBindGroupLayout(desc: BindGroupLayoutDesc): BindGroupLayoutHandle {
    // 条目校验与 compute / storage 能力门控与 WebGL2 后端共用（api/validation.ts）。
    const entries = buildBindGroupLayoutEntries(desc, this.caps);
    return this.allocate({ kind: 'bind-group-layout', entries }) as BindGroupLayoutHandle;
  }

  createBindGroup(desc: BindGroupDesc): BindGroupHandle {
    const layout = this.getResource(desc.layout, 'bind-group-layout');
    assertArgument(
      Array.isArray(desc.entries),
      'BindGroup.entries 必须是数组',
      '按 layout 的 binding 逐个提供资源绑定',
    );

    const byBinding = new Map<number, BindGroupEntry>();
    for (const entry of desc.entries) {
      assertArgument(
        entry !== null && typeof entry === 'object',
        'BindGroup.entries 的每一项必须是对象',
        '每项形如 { binding, buffer | texture | sampler }',
      );
      assertArgument(
        Number.isInteger(entry.binding) && entry.binding >= 0,
        `BindGroup.entries 的 binding 必须是非负整数，收到 ${String(entry.binding)}`,
        'binding 必须与 layout 声明一致',
      );
      assertArgument(
        !byBinding.has(entry.binding),
        `BindGroup 的 binding ${entry.binding} 重复`,
        '每个 binding 只能提供一个资源',
      );
      byBinding.set(entry.binding, entry);
    }

    for (const binding of layout.entries.keys()) {
      assertArgument(
        byBinding.has(binding),
        `BindGroup 缺少 layout 声明的 binding ${binding}`,
        'entries 必须与 layout 的 binding 一一对应',
      );
    }
    for (const entry of byBinding.values()) {
      const layoutEntry = layout.entries.get(entry.binding);
      assertArgument(
        layoutEntry !== undefined,
        `BindGroup 的 binding ${entry.binding} 不在 layout 中`,
        'entries 必须与 layout 的 binding 一一对应',
      );
      this.validateBindGroupEntry(layoutEntry, entry);
    }

    return this.allocate({
      kind: 'bind-group',
      layout: desc.layout,
      entries: byBinding,
    }) as BindGroupHandle;
  }

  writeBuffer(
    handle: BufferHandle,
    data: ArrayBuffer | ArrayBufferView,
    offsetBytes = 0,
  ): void {
    const buffer = this.getResource(handle, 'buffer');
    assertNonNegativeInteger(offsetBytes, 'writeBuffer.offsetBytes');

    const value = data as unknown;
    const isArrayBuffer =
      value instanceof ArrayBuffer ||
      Object.prototype.toString.call(value) === '[object ArrayBuffer]';
    const isView = ArrayBuffer.isView(value);
    assertArgument(
      isArrayBuffer || isView,
      'writeBuffer.data 必须是 ArrayBuffer 或 ArrayBufferView',
      '传入 TypedArray / DataView / ArrayBuffer',
    );
    const byteLength = isArrayBuffer
      ? (value as ArrayBuffer).byteLength
      : (value as ArrayBufferView).byteLength;
    assertArgument(
      offsetBytes + byteLength <= buffer.size,
      `writeBuffer 越界：offset ${offsetBytes} + ${byteLength} 字节超过 buffer.size ${buffer.size}`,
      '缩小写入范围或创建更大的 Buffer',
    );
  }

  writeTexture(
    handle: TextureHandle,
    data: ArrayBuffer | ArrayBufferView,
    options: TextureWriteOptions = {},
  ): void {
    const texture = this.getResource(handle, 'texture');
    // 布局与范围校验与 WebGL2 后端共用同一份解析器（含 bytesPerRow 整像素约束）。
    const layout = resolveTextureWriteLayout(
      {
        width: texture.width,
        height: texture.height,
        format: texture.format,
        mipmaps: texture.mipmaps,
        sampleCount: texture.sampleCount,
      },
      options,
    );
    const byteLength = byteLengthOfView(data);
    assertArgument(
      byteLength >= layout.requiredBytes,
      `writeTexture.data 长度 ${byteLength} 不足，至少需要 ${layout.requiredBytes} 字节`,
      '按 bytesPerRow 与 height 计算数据大小，或减小写入区域',
    );
  }

  destroy(handle: ResourceHandle): void {
    const id = handle as number;
    if (this.targetTextures.has(id)) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `句柄 ${id} 是 RenderTarget 自有的颜色纹理附件，不能单独 destroy`,
        {
          hint: '该纹理归其 RenderTarget 所有；请调用所属 RenderTarget.destroy()（ADR-0018）',
        },
      );
    }
    if (!this.resources.has(id)) {
      throw new EngineError('NOT_FOUND', `GPU 资源句柄 ${id} 不存在或已释放`, {
        hint: '每个资源句柄只能 destroy 一次',
      });
    }
    this.resources.delete(id);
    this.stats.resourcesDestroyed += 1;
  }

  readPixels(_target: RenderTargetId, _options?: ReadPixelsOptions): ReadPixelsResult {
    // Headless 没有像素可读（07 §9 / ADR-0020 §1）：不验证区域、不返回空图。
    throw new EngineError('CAPABILITY_UNAVAILABLE', 'Null 图形后端（Headless）不支持像素回读 readPixels', {
      details: { backend: this.backend, operation: 'readPixels' },
      hint: '使用真实渲染设备（WebGL2 / WebGPU）执行 readPixels，或在 Headless 中对逻辑状态断言',
    });
  }

  /**
   * 异步像素回读（ADR-0025 §1）：Null 后端同样没有像素可读，
   * 一律 reject `CAPABILITY_UNAVAILABLE`（不验证区域、不返回空图）。
   */
  async readPixelsAsync(
    _target: RenderTargetId,
    _options?: ReadPixelsOptions,
  ): Promise<ReadPixelsResult> {
    throw new EngineError(
      'CAPABILITY_UNAVAILABLE',
      'Null 图形后端（Headless）不支持像素回读 readPixelsAsync',
      {
        details: { backend: this.backend, operation: 'readPixelsAsync' },
        hint: '使用真实渲染设备（WebGL2 / WebGPU）执行 readPixelsAsync，或在 Headless 中对逻辑状态断言',
      },
    );
  }

  // ── RenderTarget ─────────────────────────────────────

  createRenderTarget(desc: RenderTargetDescriptor): RenderTarget {
    assertArgument(
      desc.isScreen !== true,
      '屏幕 RenderTarget 全局唯一，不能通过 createRenderTarget 创建',
      '使用 getScreenRenderTarget() 获取唯一屏幕目标',
    );
    const resolved = resolveRenderTargetDescriptor(desc);
    this.assertTextureSize(resolved.width, resolved.height, 'RenderTarget');
    this.assertTargetSupported(resolved);

    const id = allocateRenderTargetId();
    // 离屏且 sampleCount === 1 时目标拥有一个可采样的颜色纹理（ADR-0018）；
    // 屏幕目标与 MSAA 目标没有可采样颜色纹理出口。
    let colorTexture: TextureHandle | null = null;
    if (!resolved.isScreen && resolved.sampleCount === 1) {
      const colorHandle = allocateResourceHandle();
      this.targetTextures.set(colorHandle, {
        kind: 'texture',
        usage: ['render-target', 'sampled'],
        width: resolved.width,
        height: resolved.height,
        format: resolved.colorFormat,
        mipmaps: resolved.mipmaps,
        sampleCount: 1,
      });
      colorTexture = colorHandle as TextureHandle;
    }
    const target = new NullRenderTarget(id, resolved, {
      colorTexture,
      onResize:
        colorTexture === null
          ? undefined
          : (width: number, height: number) => {
              const record = this.targetTextures.get(colorTexture as number);
              if (record !== undefined) {
                record.width = width;
                record.height = height;
              }
            },
      onDestroy: () => {
        this.targets.delete(id);
        // 句柄失效：之后 createBindGroup / writeTexture 报 NOT_FOUND（ADR-0018）。
        if (colorTexture !== null) this.targetTextures.delete(colorTexture as number);
      },
    });
    this.targets.set(id, target);
    return target;
  }

  getScreenRenderTarget(): RenderTarget {
    if (this.targets.get(this.screenTarget.id) !== this.screenTarget) {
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

  // ── 帧 ─────────────────────────────────────────────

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
    this.stats.framesStarted += 1;
    const encoder = new NullFrameEncoder({
      validateTargetId: (targetId) => this.assertLiveTarget(targetId),
      validateBufferUsage: (handle, required, context) =>
        this.assertBufferUsage(handle, required, context),
      validateVertexSlot: (slot) => this.assertVertexSlot(slot),
      validateTargetCount: (count) => this.assertTargetCount(count),
      validateBindGroupIndex: (index) => this.assertBindGroupIndex(index),
      getBindGroupLayout: (handle) => this.getResource(handle, 'bind-group').layout,
      validateBindGroupResources: (handle) => this.validateBindGroupResources(handle),
      getPipelineLayouts: (handle) => this.getResource(handle, 'pipeline').bindGroupLayouts,
      getPipelineVertexBufferLayouts: (handle) =>
        this.getResource(handle, 'pipeline').vertexBuffers,
      getBufferSize: (handle) => this.getResource(handle, 'buffer').size,
    });
    this.pendingEncoder = encoder;
    return encoder;
  }

  submit(encoder: FrameEncoder): void {
    if (this.pendingEncoder === null || encoder !== this.pendingEncoder) {
      throw new EngineError('INVALID_STATE', 'submit 的 FrameEncoder 不属于当前进行中的帧', {
        hint: '只 submit 当前 beginFrame() 返回的 FrameEncoder',
      });
    }
    const counters = this.pendingEncoder.complete();
    this.pendingEncoder = null;
    this.frameAwaitingPresent = true;
    this.stats.framesSubmitted += 1;
    this.stats.passesExecuted += counters.passes;
    this.stats.drawCalls += counters.drawCalls;
    this.stats.vertices += counters.vertices;
    this.stats.instances += counters.instances;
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
    this.frameAwaitingPresent = false;
    this.stats.framesPresented += 1;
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
    this.stats.framesAborted += 1;
  }

  getStats(): NullGraphicsStats {
    let renderTargetBytes = 0;
    for (const target of this.targets.values()) renderTargetBytes += target.estimatedBytes;
    return {
      ...this.stats,
      resourcesLive: this.resources.size,
      renderTargetsLive: this.targets.size,
      renderTargetBytes,
    };
  }

  // ── 内部校验 ─────────────────────────────────────────

  private allocate(record: ResourceRecord): number {
    const id = allocateResourceHandle();
    this.resources.set(id, record);
    this.stats.resourcesCreated += 1;
    return id;
  }

  /** 校验管线某个阶段引用的 shader 句柄：存在、类型为 shader、阶段匹配（ADR-0016）。 */
  private assertShaderForStage(
    handle: unknown,
    expected: ShaderStage,
    context: string,
  ): ShaderResource {
    assertArgument(
      typeof handle === 'number' && Number.isInteger(handle) && handle > 0,
      `${context} 必须是 shader 句柄，收到 ${String(handle)}`,
      '传入 createShader() 返回的 ShaderHandle',
    );
    const shader = this.getResource(handle, 'shader');
    assertArgument(
      shader.stage === expected,
      `${context} 的阶段是 ${shader.stage}，期望 ${expected}`,
      `为 ${expected} 阶段创建独立的 ShaderHandle（ADR-0016：一个句柄对应一个 stage）`,
    );
    return shader;
  }

  private getResource<K extends ResourceKind>(
    handle: number,
    kind: K,
  ): Extract<ResourceRecord, { kind: K }> {
    // 显式资源表 + RenderTarget 自有颜色纹理（ADR-0018）共同参与查找；
    // 目标颜色纹理只支持 texture 语义（createBindGroup / writeTexture），
    // 其它 kind 查询会按类型不匹配拒绝。
    const entry = this.resources.get(handle) ?? this.targetTextures.get(handle);
    if (entry === undefined) {
      throw new EngineError('NOT_FOUND', `GPU 资源句柄 ${handle} 不存在或已释放`, {
        hint: '检查是否已 destroy，或句柄来自其他 GraphicsDevice',
      });
    }
    if (entry.kind !== kind) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `句柄 ${handle} 类型为 ${entry.kind}，期望 ${kind}`,
        { hint: '渲染指令传入的句柄类型必须匹配' },
      );
    }
    return entry as Extract<ResourceRecord, { kind: K }>;
  }

  private assertResourceKind(handle: number, kind: ResourceKind): void {
    this.getResource(handle, kind);
  }

  /** draw 时校验 BindGroup 本身与条目资源存活（与 WebGL2 的 draw 时解析语义对齐）。 */
  private validateBindGroupResources(handle: BindGroupHandle): void {
    const group = this.getResource(handle, 'bind-group');
    for (const entry of group.entries.values()) {
      if ('buffer' in entry) {
        this.getResource(entry.buffer, 'buffer');
      } else if ('texture' in entry) {
        this.getResource(entry.texture, 'texture');
      } else {
        this.getResource(entry.sampler, 'sampler');
      }
    }
  }

  private assertBufferUsage(handle: BufferHandle, required: BufferUsage, context: string): void {
    const buffer = this.getResource(handle, 'buffer');
    assertArgument(
      buffer.usage.includes(required),
      `${context} 绑定的 Buffer 缺少 '${required}' 用途`,
      `${context} 要求 Buffer 创建时 usage 含 '${required}'`,
    );
  }

  private assertBindGroupIndex(index: number): void {
    assertArgument(
      Number.isInteger(index) && index >= 0 && index < this.limits.maxBindGroups,
      `BindGroup 索引 ${String(index)} 越界（maxBindGroups=${this.limits.maxBindGroups}）`,
      `index 必须是 0–${this.limits.maxBindGroups - 1} 的整数`,
    );
  }

  private assertCapabilitySupported(supported: boolean, required: string, context: string): void {
    if (supported) return;
    throw new EngineError('CAPABILITY_UNAVAILABLE', `${context}，但当前设备不支持 ${required}`, {
      details: { required },
      hint: '按 Capability 走降级路径或使用具备该能力的设备（不得伪造能力）',
    });
  }

  private validateBindGroupEntry(
    layoutEntry: BindGroupLayoutEntry,
    entry: BindGroupEntry,
  ): void {
    const raw = entry as unknown as {
      readonly buffer?: unknown;
      readonly texture?: unknown;
      readonly sampler?: unknown;
      readonly offsetBytes?: unknown;
      readonly sizeBytes?: unknown;
    };
    const present = [raw.buffer, raw.texture, raw.sampler].filter(
      (value) => value !== undefined,
    ).length;
    assertArgument(
      present === 1,
      `BindGroup 的 binding ${entry.binding} 必须且只能提供 buffer / texture / sampler 之一`,
      '每个 entry 只能绑定一个资源',
    );

    switch (layoutEntry.kind) {
      case 'uniform-buffer': {
        assertArgument(
          raw.buffer !== undefined,
          `binding ${entry.binding} 在 layout 中声明为 uniform-buffer，但 entry 没有提供 buffer`,
          '资源类型必须与 layout 声明的 kind 匹配',
        );
        const buffer = this.getResource(raw.buffer as BufferHandle, 'buffer');
        assertArgument(
          buffer.usage.includes('uniform'),
          `binding ${entry.binding} 绑定的 Buffer 缺少 'uniform' 用途`,
          'uniform-buffer 绑定要求 Buffer 创建时 usage 含 uniform',
        );
        this.validateBufferBindingRange(buffer, raw.offsetBytes, raw.sizeBytes, entry.binding);
        break;
      }
      case 'storage-buffer': {
        assertArgument(
          raw.buffer !== undefined,
          `binding ${entry.binding} 在 layout 中声明为 storage-buffer，但 entry 没有提供 buffer`,
          '资源类型必须与 layout 声明的 kind 匹配',
        );
        const buffer = this.getResource(raw.buffer as BufferHandle, 'buffer');
        assertArgument(
          buffer.usage.includes('storage'),
          `binding ${entry.binding} 绑定的 Buffer 缺少 'storage' 用途`,
          'storage-buffer 绑定要求 Buffer 创建时 usage 含 storage',
        );
        this.validateBufferBindingRange(buffer, raw.offsetBytes, raw.sizeBytes, entry.binding);
        break;
      }
      case 'texture': {
        assertArgument(
          raw.texture !== undefined,
          `binding ${entry.binding} 在 layout 中声明为 texture，但 entry 没有提供 texture`,
          '资源类型必须与 layout 声明的 kind 匹配',
        );
        const texture = this.getResource(raw.texture as TextureHandle, 'texture');
        assertArgument(
          texture.usage.includes('sampled'),
          `binding ${entry.binding} 绑定的 Texture 缺少 'sampled' 用途`,
          'texture 绑定要求 Texture 创建时 usage 含 sampled',
        );
        break;
      }
      case 'storage-texture': {
        assertArgument(
          raw.texture !== undefined,
          `binding ${entry.binding} 在 layout 中声明为 storage-texture，但 entry 没有提供 texture`,
          '资源类型必须与 layout 声明的 kind 匹配',
        );
        const texture = this.getResource(raw.texture as TextureHandle, 'texture');
        assertArgument(
          texture.usage.includes('storage'),
          `binding ${entry.binding} 绑定的 Texture 缺少 'storage' 用途`,
          'storage-texture 绑定要求 Texture 创建时 usage 含 storage',
        );
        break;
      }
      case 'sampler': {
        assertArgument(
          raw.sampler !== undefined,
          `binding ${entry.binding} 在 layout 中声明为 sampler，但 entry 没有提供 sampler`,
          '资源类型必须与 layout 声明的 kind 匹配',
        );
        this.getResource(raw.sampler as SamplerHandle, 'sampler');
        break;
      }
    }
  }

  private validateBufferBindingRange(
    buffer: BufferResource,
    offsetBytes: unknown,
    sizeBytes: unknown,
    binding: number,
  ): void {
    resolveBufferBindingRange({
      bufferSize: buffer.size,
      offsetBytes,
      sizeBytes,
      binding,
    });
  }

  private assertLiveTarget(targetId: RenderTargetId): void {
    if (!this.targets.has(targetId)) {
      throw new EngineError(
        'NOT_FOUND',
        `RenderTarget #${targetId} 不存在、已销毁或不属于当前设备`,
        { hint: '传入由当前 GraphicsDevice 创建且未 destroy 的 RenderTargetId' },
      );
    }
  }

  private assertVertexSlot(slot: number): void {
    assertArgument(
      Number.isInteger(slot) && slot >= 0 && slot < this.limits.maxVertexBuffers,
      `顶点缓冲槽位 ${String(slot)} 越界（maxVertexBuffers=${this.limits.maxVertexBuffers}）`,
      `slot 必须是 0–${this.limits.maxVertexBuffers - 1} 的整数`,
    );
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
  }

  private assertTextureSize(width: number, height: number, context: string): void {
    assertArgument(
      width <= this.limits.maxTextureDimension2D && height <= this.limits.maxTextureDimension2D,
      `${context} 尺寸 ${width}×${height} 超过 maxTextureDimension2D=${this.limits.maxTextureDimension2D}`,
      '缩小尺寸或拆分纹理',
    );
  }

  private assertSampleCountSupported(sampleCount: number, context: string): void {
    assertSampleCountCapability(this.caps, sampleCount, context);
  }

  private assertFloatRenderTargetSupported(context: string): void {
    assertFloatRenderTargetCapability(this.caps, context);
  }

  private assertTargetSupported(desc: ResolvedRenderTargetDescriptor): void {
    if (desc.colorFormat === 'RGBA16F') {
      this.assertFloatRenderTargetSupported('RenderTarget');
    }
    this.assertSampleCountSupported(desc.sampleCount, 'RenderTarget');
  }
}

class NullFrameEncoder implements FrameEncoder {
  readonly counters: NullFrameCounters = { passes: 0, drawCalls: 0, vertices: 0, instances: 0 };

  private activePass: NullPassEncoder | null = null;
  private submitted = false;
  private aborted = false;

  constructor(private readonly hooks: NullEncoderHooks) {}

  beginPass(desc: PassDesc): PassEncoder {
    if (this.submitted || this.aborted) {
      throw new EngineError(
        'INVALID_STATE',
        this.submitted ? '帧已提交，不能再 beginPass' : '帧已中止，不能再 beginPass',
        {
          hint: '下一帧请重新 beginFrame()',
        },
      );
    }
    if (this.activePass !== null) {
      throw new EngineError('INVALID_STATE', '上一个 Pass 尚未 endPass', {
        hint: '先调用 FrameEncoder.endPass()',
      });
    }
    assertArgument(
      Array.isArray(desc.targets),
      'PassDesc.targets 必须是数组',
      '至少传入一个 RenderTargetId',
    );

    const seen = new Set<RenderTargetId>();
    for (const targetId of desc.targets) {
      this.hooks.validateTargetId(targetId);
      assertArgument(
        !seen.has(targetId),
        `Pass 重复写入 RenderTarget #${targetId}`,
        '同一个 Pass 的 targets 不能出现重复目标',
      );
      seen.add(targetId);
    }
    this.hooks.validateTargetCount(desc.targets.length);
    if (desc.clearColor !== undefined) {
      assertClearColor(desc.clearColor);
    }
    if (desc.clearDepth !== undefined) {
      assertArgument(
        typeof desc.clearDepth === 'number' && Number.isFinite(desc.clearDepth),
        'clearDepth 必须是有限数字',
        '深度应在 [0, 1] 内（按后端约定）',
      );
    }
    if (desc.clearStencil !== undefined) {
      assertArgument(
        Number.isInteger(desc.clearStencil) && desc.clearStencil >= 0,
        'clearStencil 必须是非负整数',
        '传入模板清除值',
      );
    }

    this.counters.passes += 1;
    const pass = new NullPassEncoder(this.counters, this.hooks);
    this.activePass = pass;
    return pass;
  }

  endPass(): void {
    if (this.activePass === null) {
      throw new EngineError('INVALID_STATE', '没有进行中的 Pass，无法 endPass', {
        hint: 'endPass 必须与 beginPass 成对调用',
      });
    }
    this.activePass.close();
    this.activePass = null;
  }

  complete(): NullFrameCounters {
    if (this.activePass !== null) {
      throw new EngineError('INVALID_STATE', '帧内仍有 Pass 未 endPass，不能 submit', {
        hint: '先调用 FrameEncoder.endPass()',
      });
    }
    if (this.aborted) {
      throw new EngineError('INVALID_STATE', 'FrameEncoder 已经中止，不能 submit', {
        hint: '被 abortFrame 丢弃的帧不会再被提交；下一帧请重新 beginFrame()',
      });
    }
    if (this.submitted) {
      throw new EngineError('INVALID_STATE', 'FrameEncoder 已经提交', {
        hint: '每帧只能 submit 一次',
      });
    }
    this.submitted = true;
    return this.counters;
  }

  /** 丢弃未提交帧（ADR-0017）：不标记为已提交，之后该 encoder 不可再用。 */
  discard(): void {
    if (this.activePass !== null) {
      throw new EngineError('INVALID_STATE', '帧内仍有 Pass 未 endPass，不能 abortFrame', {
        hint: '先调用 FrameEncoder.endPass()，再 abortFrame()',
      });
    }
    if (this.submitted) {
      throw new EngineError('INVALID_STATE', 'FrameEncoder 已经提交，不能 abortFrame', {
        hint: '已提交的帧只能 present()；abortFrame 只丢弃尚未提交的帧',
      });
    }
    if (this.aborted) {
      throw new EngineError('INVALID_STATE', 'FrameEncoder 已经中止，不能重复 abortFrame', {
        hint: '每帧只能 abortFrame 一次',
      });
    }
    this.aborted = true;
  }
}

interface PassRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface VertexBufferBinding {
  readonly handle: BufferHandle;
  readonly offsetBytes: number;
}

interface IndexBufferBinding {
  readonly handle: BufferHandle;
  readonly format: IndexFormat;
  readonly offsetBytes: number;
}

class NullPassEncoder implements PassEncoder {
  private closed = false;
  private pipeline: PipelineHandle | null = null;
  private pipelineLayouts: readonly BindGroupLayoutHandle[] = [];
  private pipelineVertexBuffers: readonly PipelineVertexBufferLayout[] = [];
  private readonly boundBindGroups = new Map<
    number,
    { readonly handle: BindGroupHandle; readonly layout: BindGroupLayoutHandle }
  >();
  /**
   * 本 Pass 已设置的顶点缓冲（句柄 + offset）；跨 setPipeline 保留
   * （与 WebGL / WebGPU 状态一致）。draw 时据此校验容量。
   */
  private readonly vertexBuffers = new Map<number, VertexBufferBinding>();
  private indexBuffer: IndexBufferBinding | null = null;
  /** Null 记录的视口状态（不参与绘制统计）。 */
  viewport: PassRect | null = null;
  /** Null 记录的裁剪矩形状态（不参与绘制统计）。 */
  scissorRect: PassRect | null = null;

  constructor(
    private readonly counters: NullFrameCounters,
    private readonly hooks: NullEncoderHooks,
  ) {}

  setPipeline(pipeline: PipelineHandle): void {
    this.assertOpen();
    const layouts = this.hooks.getPipelineLayouts(pipeline);
    for (const [index, bound] of this.boundBindGroups) {
      const expected = layouts[index];
      if (expected === undefined) {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `已绑定的 bind group 槽位 ${index} 超出管线声明的布局数量 ${layouts.length}`,
          {
            details: { index, pipelineLayoutCount: layouts.length },
            hint: '切换到布局数量足够的新管线，或先按新管线重新绑定 BindGroup',
          },
        );
      }
      if (expected !== bound.layout) {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `bind group 槽位 ${index} 的 layout #${bound.layout} 与管线声明的 layout #${expected} 不匹配`,
          {
            details: { index, bindGroupLayout: bound.layout, pipelineLayout: expected },
            hint: '按 pipeline.bindGroupLayouts 的顺序绑定匹配的 BindGroup',
          },
        );
      }
    }
    const vertexBuffers = this.hooks.getPipelineVertexBufferLayouts(pipeline);
    this.pipeline = pipeline;
    this.pipelineLayouts = layouts;
    this.pipelineVertexBuffers = vertexBuffers;
  }

  setBindGroup(index: number, bindGroup: BindGroupHandle): void {
    this.assertOpen();
    this.hooks.validateBindGroupIndex(index);
    const layout = this.hooks.getBindGroupLayout(bindGroup);
    if (this.pipeline !== null) {
      const expected = this.pipelineLayouts[index];
      if (expected === undefined) {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `bind group 槽位 ${index} 未在管线中声明（管线共声明 ${this.pipelineLayouts.length} 个布局）`,
          {
            details: { index, pipelineLayoutCount: this.pipelineLayouts.length },
            hint: '只能绑定 pipeline.bindGroupLayouts 声明范围内的槽位',
          },
        );
      }
      if (expected !== layout) {
        throw new EngineError(
          'INVALID_ARGUMENT',
          `bind group 槽位 ${index} 的 layout #${layout} 与管线声明的 layout #${expected} 不匹配`,
          {
            details: { index, bindGroupLayout: layout, pipelineLayout: expected },
            hint: '传入与该管线 layout 声明一致的 BindGroup',
          },
        );
      }
    }
    this.boundBindGroups.set(index, { handle: bindGroup, layout });
  }

  setViewport(x: number, y: number, width: number, height: number): void {
    this.assertOpen();
    assertFiniteNumber(x, 'viewport.x');
    assertFiniteNumber(y, 'viewport.y');
    assertFiniteNumber(width, 'viewport.width');
    assertFiniteNumber(height, 'viewport.height');
    assertArgument(
      width > 0 && height > 0,
      `viewport 宽高必须 > 0，收到 ${width}×${height}`,
      'width / height 必须是正数',
    );
    this.viewport = { x, y, width, height };
  }

  setScissorRect(x: number, y: number, width: number, height: number): void {
    this.assertOpen();
    assertFiniteNumber(x, 'scissor.x');
    assertFiniteNumber(y, 'scissor.y');
    assertFiniteNumber(width, 'scissor.width');
    assertFiniteNumber(height, 'scissor.height');
    assertArgument(
      width >= 0 && height >= 0,
      `scissor 宽高必须 >= 0，收到 ${width}×${height}`,
      'width / height 不能为负数',
    );
    this.scissorRect = { x, y, width, height };
  }

  setVertexBuffer(slot: number, buffer: BufferHandle, offsetBytes = 0): void {
    this.assertOpen();
    this.hooks.validateVertexSlot(slot);
    this.hooks.validateBufferUsage(buffer, 'vertex', 'setVertexBuffer');
    assertNonNegativeInteger(offsetBytes, 'offsetBytes');
    assertArgument(
      offsetBytes % 4 === 0,
      `setVertexBuffer.offsetBytes ${offsetBytes} 未 4 字节对齐`,
      'offsetBytes 必须是 4 的倍数（WebGPU / WebGL2 共同子集）',
    );
    this.vertexBuffers.set(slot, { handle: buffer, offsetBytes });
  }

  setIndexBuffer(buffer: BufferHandle, format: IndexFormat, offsetBytes = 0): void {
    this.assertOpen();
    this.hooks.validateBufferUsage(buffer, 'index', 'setIndexBuffer');
    assertArgument(
      INDEX_FORMATS.includes(format),
      `不支持的索引格式: ${String(format)}`,
      `可用值：${INDEX_FORMATS.join(' / ')}`,
    );
    assertIndexBufferOffset(format, offsetBytes);
    this.indexBuffer = { handle: buffer, format, offsetBytes };
  }

  draw(
    vertexCount: number,
    instanceCount = 1,
    firstVertex = 0,
    firstInstance = 0,
  ): void {
    this.assertDrawReady();
    assertNonNegativeInteger(vertexCount, 'vertexCount');
    assertNonNegativeInteger(instanceCount, 'instanceCount');
    assertNonNegativeInteger(firstVertex, 'firstVertex');
    assertNonNegativeInteger(firstInstance, 'firstInstance');
    this.assertVertexBufferRanges((layout, binding, bufferSize) => {
      if (layout.stepMode === 'instance') {
        this.assertVertexBufferRange(
          'draw',
          layout,
          binding,
          bufferSize,
          firstInstance,
          instanceCount,
        );
      } else {
        this.assertVertexBufferRange(
          'draw',
          layout,
          binding,
          bufferSize,
          firstVertex,
          vertexCount,
        );
      }
    });
    // 与 ADR-0019 §5 / WebGL2 一致：零计数完成校验但不发绘制调用、不计绘制统计。
    if (vertexCount === 0 || instanceCount === 0) return;
    this.counters.drawCalls += 1;
    this.counters.instances += instanceCount;
    this.counters.vertices += vertexCount * instanceCount;
  }

  drawIndexed(
    indexCount: number,
    instanceCount = 1,
    firstIndex = 0,
    baseVertex = 0,
    firstInstance = 0,
  ): void {
    this.assertDrawReady();
    assertNonNegativeInteger(indexCount, 'indexCount');
    assertNonNegativeInteger(instanceCount, 'instanceCount');
    assertNonNegativeInteger(firstIndex, 'firstIndex');
    assertNonNegativeInteger(baseVertex, 'baseVertex');
    assertNonNegativeInteger(firstInstance, 'firstInstance');
    if (this.indexBuffer === null) {
      throw new EngineError('INVALID_STATE', 'drawIndexed 之前必须先 setIndexBuffer', {
        hint: '先调用 setIndexBuffer(buffer, format, offsetBytes)',
      });
    }
    const indexSize = this.indexBuffer.format === 'uint16' ? 2 : 4;
    const indexBufferSize = this.hooks.getBufferSize(this.indexBuffer.handle);
    const requiredIndexBytes =
      this.indexBuffer.offsetBytes + (firstIndex + indexCount) * indexSize;
    assertArgument(
      requiredIndexBytes <= indexBufferSize,
      `drawIndexed 索引缓冲越界：需要 ${requiredIndexBytes} 字节（offset ${this.indexBuffer.offsetBytes} + (firstIndex ${firstIndex} + indexCount ${indexCount}) × ${indexSize}），buffer.size ${indexBufferSize}`,
      '缩小索引绘制范围或创建更大的索引 Buffer',
    );
    this.assertVertexBufferRanges((layout, binding, bufferSize) => {
      if (layout.stepMode === 'instance') {
        this.assertVertexBufferRange(
          'drawIndexed',
          layout,
          binding,
          bufferSize,
          firstInstance,
          instanceCount,
        );
      } else {
        // 已知限制：命令流不读回索引值，无法验证最大索引引用的顶点。
        // 这里只能校验 indexCount > 0 时最小顶点（baseVertex）处的访问范围。
        this.assertVertexBufferRange(
          'drawIndexed',
          layout,
          binding,
          bufferSize,
          baseVertex,
          indexCount > 0 ? 1 : 0,
        );
      }
    });
    if (indexCount === 0 || instanceCount === 0) return;
    this.counters.drawCalls += 1;
    this.counters.instances += instanceCount;
    // 索引绘制无法在不解引用索引缓冲的情况下知道实际顶点数，这里按索引数估算。
    this.counters.vertices += indexCount * instanceCount;
  }

  close(): void {
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new EngineError('INVALID_STATE', 'PassEncoder 已结束，不能再发出指令', {
        hint: '在 endPass 之后再 setPipeline / setBindGroup / setViewport / draw 是无效的',
      });
    }
  }

  private assertDrawReady(): void {
    this.assertOpen();
    if (this.pipeline === null) {
      throw new EngineError('INVALID_STATE', 'draw 之前必须先 setPipeline', {
        hint: '先 setPipeline(pipelineHandle)',
      });
    }
    for (let index = 0; index < this.pipelineLayouts.length; index += 1) {
      if (this.boundBindGroups.has(index)) continue;
      throw new EngineError(
        'INVALID_STATE',
        `draw 前必须为管线声明的 bind group 槽位 ${index} 调用 setBindGroup`,
        {
          details: { index, pipelineLayoutCount: this.pipelineLayouts.length },
          hint: '管线的每个 bindGroupLayout 都必须先绑定对应的 BindGroup',
        },
      );
    }
    for (const layout of this.pipelineVertexBuffers) {
      if (this.vertexBuffers.has(layout.slot)) continue;
      throw new EngineError(
        'INVALID_STATE',
        `draw 前必须为管线声明的 vertex buffer 槽位 ${layout.slot} 调用 setVertexBuffer`,
        {
          details: {
            slot: layout.slot,
            declaredSlots: this.pipelineVertexBuffers.map((item) => item.slot),
          },
          hint: '管线的每个 vertexBuffers.slot 都必须先用 setVertexBuffer 设置',
        },
      );
    }
    // BindGroup 是纯描述（ADR-0019 §7）：draw 时校验其本身与引用资源仍存活。
    for (const bound of this.boundBindGroups.values()) {
      this.hooks.validateBindGroupResources(bound.handle);
    }
  }

  /**
   * 遍历管线声明的全部顶点布局，取对应已绑定缓冲与大小，交给回调做容量校验。
   * 槽位缺失已由 `assertDrawReady` 拦截；这里再防御一次并读取最新 buffer 大小。
   */
  private assertVertexBufferRanges(
    check: (
      layout: PipelineVertexBufferLayout,
      binding: VertexBufferBinding,
      bufferSize: number,
    ) => void,
  ): void {
    for (const layout of this.pipelineVertexBuffers) {
      const binding = this.vertexBuffers.get(layout.slot);
      if (binding === undefined) {
        throw new EngineError(
          'INVALID_STATE',
          `draw 前必须为管线声明的 vertex buffer 槽位 ${layout.slot} 调用 setVertexBuffer`,
          { hint: '管线的每个 vertexBuffers.slot 都必须先用 setVertexBuffer 设置' },
        );
      }
      const bufferSize = this.hooks.getBufferSize(binding.handle);
      check(layout, binding, bufferSize);
    }
  }

  /**
   * 校验某个顶点布局在一个 draw 调用中实际访问的字节范围。
   *
   * 访问顶点 / 实例索引区间为 `[firstElement, firstElement + elementCount)`，
   * 所需最大字节 = offsetBytes + (firstElement + elementCount - 1) * arrayStride
   * + max(attribute.offset + formatBytes)。无属性或计数为 0 时只校验 offset。
   */
  private assertVertexBufferRange(
    context: string,
    layout: PipelineVertexBufferLayout,
    binding: VertexBufferBinding,
    bufferSize: number,
    firstElement: number,
    elementCount: number,
  ): void {
    const base = binding.offsetBytes;
    assertArgument(
      base <= bufferSize,
      `${context} 的顶点缓冲 slot ${layout.slot} offsetBytes ${base} 超过 buffer.size ${bufferSize}`,
      '缩小 offsetBytes 或创建更大的顶点 Buffer',
    );
    if (layout.attributes.length === 0 || elementCount === 0) return;
    let maxAttributeEnd = 0;
    for (const attribute of layout.attributes) {
      maxAttributeEnd = Math.max(
        maxAttributeEnd,
        attribute.offset + VERTEX_FORMAT_BYTE_SIZES[attribute.format],
      );
    }
    const requiredBytes =
      base + (firstElement + elementCount - 1) * layout.arrayStride + maxAttributeEnd;
    assertArgument(
      requiredBytes <= bufferSize,
      `${context} 顶点缓冲越界：slot ${layout.slot} 需要 ${requiredBytes} 字节（offset ${base}，stepMode ${layout.stepMode}，stride ${layout.arrayStride}，元素 [${firstElement}, ${firstElement + elementCount})），buffer.size ${bufferSize}`,
      '缩小 first* / count、减小 offsetBytes，或创建更大的顶点 Buffer',
    );
  }
}
