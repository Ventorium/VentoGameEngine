/**
 * WebGL2 L0 图形后端 — 资源与管线（G2b）。
 *
 * 职责（`docs/architecture/07-graphics-abstraction.md` §13）：
 * - 消费 Platform Adapter 注入的 DOM-free `WebGL2Context`，实现 `GraphicsDevice` 的
 *   资源与管线部分：buffer / texture / sampler / shader / pipeline / bind group /
 *   FBO RenderTarget（含 `colorTexture` / `resize` / `destroy`）；
 * - 设备元数据 `caps` / `limits` 必须是"平台探测事实 ∩ 已实现 profile"（G2a 契约），
 *   不得把 probe 结果直接当作设备能力；
 * - 管线创建时由 `buildWebGL2BindingPlan` 统一计算 UBO binding point 与纹理单元
 *   （G2b 前置契约），并把 UBO 绑定与 sampler uniform 写入链接后的 program；
 * - context loss 遵循 07 §13 的终态规则：一旦丢失，所有触达 GPU 的操作抛
 *   `INVALID_STATE`，`destroy(handle)` / `RenderTarget.destroy()` 仍可清理句柄表但不调用 GL。
 *
 * G2c 绘制路径：帧状态机（ADR-0017）与 PassEncoder / draw / 绑定解析（ADR-0019）
 * 由 `./pass-encoder` 实现；本类通过 `WebGL2DrawHost` 注入资源查找、目标 FBO 与
 * 全局 VAO / depthMask 状态。
 *
 * 证据等级：fake GL 单测只证明 GL 调用映射、参数校验与资源生命周期；真实编译 / 像素结果
 * 需真实浏览器或真机验证（`tools/spikes/webgl2-smoke`）。
 */

import { EngineError, EventBus, assertArgument } from '@ventogame/core';

import type {
  BindGroupDesc,
  BindGroupEntry,
  BindGroupLayoutDesc,
  BindGroupLayoutEntry,
  ShaderStage,
} from '../api/bindings';
import {
  deriveFeatureLevel,
  hasBaselineCapabilities,
} from '../api/capabilities';
import type {
  FeatureLevel,
  GraphicsBackendKind,
  GraphicsCapabilities,
  ShaderLanguage,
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
import { allocateRenderTargetId, allocateResourceHandle } from '../api/ids';
import type {
  BufferDesc,
  BufferUsage,
  PipelineDesc,
  SamplerDesc,
  ShaderBindingMeta,
  ShaderDesc,
  TextureDesc,
  TextureUsage,
  TextureWriteOptions,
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
import {
  BUFFER_USAGES,
  SHADER_STAGES,
  TEXTURE_USAGES,
  assertFloatRenderTargetCapability,
  assertNonNegativeInteger,
  assertPositiveInteger,
  assertSampleCountCapability,
  assertShaderBindingMeta,
  assertUploadData,
  assertUsageList,
  buildBindGroupLayoutEntries,
  cloneShaderBindingMeta,
  resolveBufferBindingRange,
  resolvePipelineOptions,
  resolvePipelineVertexBufferLayouts,
  resolveReadPixelsRegion,
  resolveSamplerDesc,
} from '../api/validation';
import type { PipelineVertexBufferLayout, ResolvedPipelineOptions } from '../api/validation';
import { byteLengthOfView, resolveTextureWriteLayout } from '../api/texture-write';
import {
  ARRAY_BUFFER,
  COLOR_ATTACHMENT0,
  ELEMENT_ARRAY_BUFFER,
  COMPILE_STATUS,
  FRAMEBUFFER,
  FRAMEBUFFER_COMPLETE,
  FRAGMENT_SHADER,
  INVALID_INDEX,
  LINK_STATUS,
  RENDERBUFFER,
  RGBA,
  STATIC_DRAW,
  TEXTURE_2D,
  TEXTURE_MAG_FILTER,
  TEXTURE_MAX_ANISOTROPY_EXT,
  TEXTURE_MIN_FILTER,
  TEXTURE_WRAP_S,
  TEXTURE_WRAP_T,
  UNIFORM_BLOCK_DATA_SIZE,
  UNIFORM_BUFFER,
  UNPACK_ALIGNMENT,
  UNPACK_ROW_LENGTH,
  UNSIGNED_BYTE,
  VERTEX_SHADER,
} from './constants';
import type {
  GLBuffer,
  GLFramebuffer,
  GLProgram,
  GLRenderbuffer,
  GLSampler,
  GLShader,
  GLTexture,
  GLVertexArray,
  WebGL2Context,
} from './context';
import {
  buildWebGL2BindingPlan,
  bindingPlanKey,
  assertWebGL2ShaderTextureKind,
  resolveWebGL2UniformBindingRange,
} from './binding-plan';
import type { WebGL2BindingPlan } from './binding-plan';
import {
  depthFormatToGLAttachment,
  depthFormatToGLInternalFormat,
  filterToGLMagFilter,
  filterToGLMinFilter,
  mipLevelCount,
  pixelFormatToGLFormat,
  pixelFormatToGLInternalFormat,
  pixelFormatToGLType,
  toUploadView,
  wrapToGL,
} from './formats';
import {
  probeWebGL2Capabilities,
  probeWebGL2Limits,
  resolveWebGL2DeviceCapabilities,
  resolveWebGL2DeviceLimits,
} from './capabilities';
import type { WebGL2ImplementedLimitsProfile, WebGL2LimitsOptions } from './capabilities';
import { WebGL2RenderTarget } from './render-target';
import { WebGL2FrameEncoder } from './pass-encoder';
import type { WebGL2DrawHost, WebGL2PassTarget } from './pass-encoder';

/** `WebGL2GraphicsDevice` 的构造选项。 */
export interface WebGL2GraphicsDeviceOptions {
  /** 覆盖引擎侧 `maxBufferSize`（默认 64 MiB）。 */
  readonly maxBufferSize?: number;
  /** 覆盖引擎 ABI 的 BindGroup 槽位数（默认 4）。 */
  readonly maxBindGroups?: number;
  /**
   * 覆盖"后端已实现能力" profile（默认 `WEBGL2_L0_IMPLEMENTED_CAPABILITIES`）。
   * 仅用于测试 L1+ 路径；生产不得把平台 probe 结果直接传进来冒充已实现。
   */
  readonly implementedCapabilities?: GraphicsCapabilities;
  /** 覆盖"后端已实现 limits" profile（默认 `WEBGL2_L0_IMPLEMENTED_LIMITS_PROFILE`）。 */
  readonly implementedLimits?: WebGL2ImplementedLimitsProfile;
}

type ResourceKind =
  | 'buffer'
  | 'texture'
  | 'sampler'
  | 'shader'
  | 'pipeline'
  | 'bind-group-layout'
  | 'bind-group';

export type WebGL2BufferBindingTarget = 'vertex' | 'index' | 'uniform';

const BUFFER_TARGET_ORDER: readonly WebGL2BufferBindingTarget[] = ['vertex', 'index', 'uniform'];

/**
 * WebGL 2 规范限制：一个 WebGLBuffer 只能绑定到一个目标（ARRAY_BUFFER /
 * ELEMENT_ARRAY_BUFFER / UNIFORM_BUFFER）一次，之后再绑定到其它目标会触发
 * INVALID_OPERATION（0x502）。因此引擎的 Buffer 句柄按 usage 背后的实际 GL
 * 绑定目标各自持有一份 GL buffer；写入时同步更新全部副本，绘制/绑定时使用
 * 对应目标的副本。usage 仅含 copy-* / storage 时按 ARRAY_BUFFER 兜底分配。
 */
export function resolveWebGL2BufferTargets(
  usage: readonly BufferUsage[],
): readonly WebGL2BufferBindingTarget[] {
  const targets = BUFFER_TARGET_ORDER.filter((target) => usage.includes(target));
  return targets.length > 0 ? targets : ['vertex'];
}

function bufferTargetToGL(target: WebGL2BufferBindingTarget): number {
  switch (target) {
    case 'vertex':
      return ARRAY_BUFFER;
    case 'index':
      return ELEMENT_ARRAY_BUFFER;
    case 'uniform':
      return UNIFORM_BUFFER;
  }
}

interface BufferResource {
  readonly kind: 'buffer';
  readonly glBuffers: Readonly<Partial<Record<WebGL2BufferBindingTarget, GLBuffer>>>;
  readonly size: number;
  readonly usage: readonly BufferUsage[];
}

interface TextureResource {
  readonly kind: 'texture';
  /** 目标颜色纹理在 resize 时会被替换为新的 GL 纹理对象（句柄不变，ADR-0018）。 */
  glTexture: GLTexture;
  width: number;
  height: number;
  readonly format: PixelFormat;
  readonly usage: readonly TextureUsage[];
  readonly mipmaps: boolean;
  readonly sampleCount: SampleCount;
}

interface SamplerResource {
  readonly kind: 'sampler';
  readonly glSampler: GLSampler;
}

interface ShaderResource {
  readonly kind: 'shader';
  readonly glShader: GLShader;
  readonly stage: ShaderStage;
  readonly language: ShaderLanguage;
  /** GLSL 变体可省略入口点（整段编译，不选入口）。 */
  readonly entryPoint: string | null;
  /** 构建期 binding meta（GLSL 必填）；只保存、不在运行时推断。 */
  readonly bindings: ShaderBindingMeta | null;
}

interface PipelineResource {
  readonly kind: 'pipeline';
  readonly glProgram: GLProgram;
  readonly bindGroupLayouts: readonly BindGroupLayoutHandle[];
  /** pipeline 作用域的 UBO / 纹理单元分配（G2b 前置契约）。 */
  readonly bindingPlan: WebGL2BindingPlan;
  readonly vertexBuffers: readonly PipelineVertexBufferLayout[];
  /** 校验通过后的固定功能状态 / 格式（G2c 绘制时使用）。 */
  readonly options: ResolvedPipelineOptions;
}

interface BindGroupLayoutResource {
  readonly kind: 'bind-group-layout';
  readonly entries: ReadonlyMap<number, BindGroupLayoutEntry>;
}

/** BindGroup 内规范化后的条目（引用资源句柄，draw 时再解析原生对象）。 */
type BindGroupEntryRecord =
  | {
      readonly kind: 'buffer';
      readonly entryKind: 'uniform-buffer' | 'storage-buffer';
      readonly handle: BufferHandle;
      readonly offsetBytes: number;
      readonly sizeBytes: number;
    }
  | {
      readonly kind: 'texture';
      readonly entryKind: 'texture' | 'storage-texture';
      readonly handle: TextureHandle;
    }
  | {
      readonly kind: 'sampler';
      readonly entryKind: 'sampler';
      readonly handle: SamplerHandle;
    };

interface BindGroupResource {
  readonly kind: 'bind-group';
  readonly layout: BindGroupLayoutHandle;
  readonly entries: ReadonlyMap<number, BindGroupEntryRecord>;
}

type ResourceRecord =
  | BufferResource
  | TextureResource
  | SamplerResource
  | ShaderResource
  | PipelineResource
  | BindGroupLayoutResource
  | BindGroupResource;

/** 一个离屏 RenderTarget 当前持有的原生 GL 对象（resize 时整体替换）。 */
interface OffscreenTargetState {
  framebuffer: GLFramebuffer;
  colorTexture: GLTexture;
  depthRenderbuffer: GLRenderbuffer | null;
}

/**
 * 设备按 target id 登记的目标 GL 状态（`beginPass` 绑定当前 FBO 用，ADR-0019 §2）。
 * 屏幕目标是默认帧缓冲（无原生对象）；离屏目标与 `createRenderTarget` 的 state 是同一对象，
 * resize 成功替换字段、失败保持旧值，因此记录始终反映最新 FBO。
 */
type TargetGLState = { readonly isScreen: true } | OffscreenTargetState;

interface FramebufferObjects {
  readonly framebuffer: GLFramebuffer;
  readonly colorTexture: GLTexture;
  readonly depthRenderbuffer: GLRenderbuffer | null;
}

/**
 * WebGL2 L0 图形设备（G2b：资源与管线）。
 *
 * 生命周期：`new WebGL2GraphicsDevice(gl, options?)`。构造时立即探测能力与限制并创建
 * 屏幕 RenderTarget；context 已丢失时构造直接抛 `INVALID_STATE`。
 */
export class WebGL2GraphicsDevice implements GraphicsDevice {
  readonly backend: GraphicsBackendKind = 'webgl2';
  readonly caps: GraphicsCapabilities;
  readonly featureLevel: FeatureLevel;
  readonly limits: GraphicsLimits;
  readonly events: EventBus<GraphicsEvents>;

  private readonly gl: WebGL2Context;
  private readonly resources = new Map<number, ResourceRecord>();
  /**
   * 归属于 RenderTarget 的颜色纹理（ADR-0018）。
   * 不进入显式 `resources` 表：不计入显式资源 destroy 语义，只能随所属目标释放。
   */
  private readonly targetTextures = new Map<number, TextureResource>();
  private readonly targets = new Map<number, WebGL2RenderTarget>();
  private readonly targetGLStates = new Map<number, TargetGLState>();
  private readonly screenTargetId: RenderTargetId;
  private readonly screenTarget: WebGL2RenderTarget;
  /** 终态标记：一旦观察到 context 丢失就永久为 true（不原地恢复，07 §13）。 */
  private contextLost = false;

  // ── G2c 帧 / 绘制状态 ──
  private readonly drawHost: WebGL2DrawHost;
  private pendingEncoder: WebGL2FrameEncoder | null = null;
  /** 是否存在已 submit 但尚未 present 的帧（ADR-0017）。 */
  private frameAwaitingPresent = false;
  /** 设备当前 depthMask 状态（用于 clearDepth 临时打开后恢复）。 */
  private depthMaskState = true;
  /** 全局动态 VAO（首次 draw 创建，之后复用；ADR-0019 §4）。 */
  private vertexArray: GLVertexArray | null = null;
  private enabledVertexAttributes = new Set<number>();

  constructor(gl: WebGL2Context, options: WebGL2GraphicsDeviceOptions = {}) {
    if (gl.isContextLost()) {
      throw new EngineError('INVALID_STATE', 'WebGL2 context 已丢失，无法创建 GraphicsDevice', {
        hint: 'context 丢失后需要由上层重建 context，再创建新的 WebGL2GraphicsDevice',
      });
    }
    this.gl = gl;
    this.events = new EventBus<GraphicsEvents>();

    const platformCaps = probeWebGL2Capabilities(gl);
    const caps = resolveWebGL2DeviceCapabilities(platformCaps, options.implementedCapabilities);
    assertArgument(
      hasBaselineCapabilities(caps),
      'GraphicsCapabilities 不满足 L0 基线（uniformBuffer / instancing / nonPowerOfTwoMipmap）',
      'L0 是交付底线；设备不具备基线能力时不能创建',
    );
    this.caps = Object.freeze(caps);
    this.featureLevel = deriveFeatureLevel(this.caps);

    const limitsOptions: WebGL2LimitsOptions = {
      ...(options.maxBufferSize === undefined ? {} : { maxBufferSize: options.maxBufferSize }),
      ...(options.maxBindGroups === undefined ? {} : { maxBindGroups: options.maxBindGroups }),
    };
    const platformLimits = probeWebGL2Limits(gl, limitsOptions);
    this.limits = resolveWebGL2DeviceLimits(platformLimits, options.implementedLimits);

    // ── 屏幕 RenderTarget（默认帧缓冲） ──
    const screenWidth = gl.drawingBufferWidth;
    const screenHeight = gl.drawingBufferHeight;
    assertArgument(
      Number.isInteger(screenWidth) &&
        screenWidth > 0 &&
        Number.isInteger(screenHeight) &&
        screenHeight > 0,
      `WebGL2 drawingBuffer 尺寸非法（${String(screenWidth)}×${String(screenHeight)}），无法创建 ScreenRenderTarget`,
      '确保宿主 canvas 已设置正整数尺寸后再创建 WebGL2 GraphicsDevice',
    );
    const screenResolved = resolveRenderTargetDescriptor({
      width: screenWidth,
      height: screenHeight,
      colorFormat: 'RGBA8',
      depthFormat: 'Depth24',
      sampleCount: 1,
      mipmaps: false,
      filter: 'linear',
      wrap: 'clamp-to-edge',
      isScreen: true,
    });
    this.assertTextureSize(screenResolved.width, screenResolved.height, 'ScreenRenderTarget');
    this.assertTargetSupported(screenResolved);

    const screenId = allocateRenderTargetId();
    this.screenTargetId = screenId;
    this.screenTarget = new WebGL2RenderTarget(screenId, screenResolved, null, {
      // 屏幕目标没有可采样颜色纹理（ADR-0018）；尺寸实时跟随 drawingBuffer。
      readScreenSize: () => ({
        width: this.gl.drawingBufferWidth,
        height: this.gl.drawingBufferHeight,
      }),
      release: () => {
        this.targets.delete(screenId);
        this.targetGLStates.delete(screenId);
      },
    });
    this.targets.set(screenId, this.screenTarget);
    this.targetGLStates.set(screenId, { isScreen: true });
    this.drawHost = this.createDrawHost();
  }

  // ── 资源 ─────────────────────────────────────────────

  createBuffer(desc: BufferDesc): BufferHandle {
    this.assertContextAlive();
    assertPositiveInteger(desc.size, 'Buffer.size');
    assertUsageList(desc.usage, BUFFER_USAGES, 'Buffer');
    assertArgument(
      desc.size <= this.limits.maxBufferSize,
      `Buffer 大小 ${desc.size} 超过上限 ${this.limits.maxBufferSize}`,
      '拆分 Buffer 或降低大小',
    );
    const targets = resolveWebGL2BufferTargets(desc.usage);
    const glBuffers: Partial<Record<WebGL2BufferBindingTarget, GLBuffer>> = {};
    const created: GLBuffer[] = [];
    try {
      for (const target of targets) {
        const glBuffer = this.requireGLObject(this.gl.createBuffer(), 'createBuffer');
        created.push(glBuffer);
        const glTarget = bufferTargetToGL(target);
        this.gl.bindBuffer(glTarget, glBuffer);
        // BufferDesc 的 usage 是引擎用途标记；GL 的 usage hint 对引擎语义无影响，统一 STATIC_DRAW。
        this.gl.bufferData(glTarget, desc.size, STATIC_DRAW);
        glBuffers[target] = glBuffer;
      }
    } catch (error) {
      for (const glBuffer of created) this.gl.deleteBuffer(glBuffer);
      throw error;
    }
    return this.allocate({
      kind: 'buffer',
      glBuffers,
      size: desc.size,
      usage: [...desc.usage],
    }) as BufferHandle;
  }

  createTexture(desc: TextureDesc): TextureHandle {
    this.assertContextAlive();
    const resolved = resolveRenderTargetDescriptor({
      width: desc.width,
      height: desc.height,
      colorFormat: desc.format,
      sampleCount: desc.sampleCount,
      mipmaps: desc.mipmaps,
    });
    this.assertTextureSize(resolved.width, resolved.height, 'Texture');
    this.assertSampleCountCapability(resolved.sampleCount, 'Texture');
    const usage: readonly TextureUsage[] = desc.usage ?? ['sampled'];
    assertUsageList(usage, TEXTURE_USAGES, 'Texture');
    if (usage.includes('render-target') && resolved.colorFormat === 'RGBA16F') {
      assertFloatRenderTargetCapability(this.caps, 'Texture render-target');
    }
    if (usage.includes('storage') && !this.caps.storageTexture) {
      throw new EngineError('CAPABILITY_UNAVAILABLE', '当前设备不支持 Storage Texture', {
        details: { required: 'storageTexture' },
        hint: '降级为普通采样纹理，或使用具备该能力的设备',
      });
    }
    // MSAA 纹理需要 texStorage2DMultisample；WebGL2Context 未暴露该方法，L1 之前如实拒绝。
    if (resolved.sampleCount !== 1) {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `WebGL2 后端尚未实现多重采样纹理（sampleCount=${resolved.sampleCount}）`,
        {
          details: { requested: resolved.sampleCount },
          hint: 'MSAA 属 L1；L0 使用 sampleCount: 1 的纹理',
        },
      );
    }

    const glTexture = this.requireGLObject(this.gl.createTexture(), 'createTexture');
    this.gl.bindTexture(TEXTURE_2D, glTexture);
    this.gl.texStorage2D(
      TEXTURE_2D,
      mipLevelCount(resolved.width, resolved.height, resolved.mipmaps),
      pixelFormatToGLInternalFormat(resolved.colorFormat),
      resolved.width,
      resolved.height,
    );
    // TextureDesc 不带 filter / wrap（采样状态由 Sampler 表达）；这里设引擎默认值
    // （linear / clamp-to-edge），仅在没有绑定 Sampler 时生效。
    this.gl.texParameteri(
      TEXTURE_2D,
      TEXTURE_MIN_FILTER,
      filterToGLMinFilter('linear', resolved.mipmaps),
    );
    this.gl.texParameteri(TEXTURE_2D, TEXTURE_MAG_FILTER, filterToGLMagFilter('linear'));
    this.gl.texParameteri(TEXTURE_2D, TEXTURE_WRAP_S, wrapToGL('clamp-to-edge'));
    this.gl.texParameteri(TEXTURE_2D, TEXTURE_WRAP_T, wrapToGL('clamp-to-edge'));
    this.gl.bindTexture(TEXTURE_2D, null);
    return this.allocate({
      kind: 'texture',
      glTexture,
      width: resolved.width,
      height: resolved.height,
      format: resolved.colorFormat,
      usage: [...usage],
      mipmaps: resolved.mipmaps,
      sampleCount: resolved.sampleCount,
    }) as TextureHandle;
  }

  createSampler(desc: SamplerDesc): SamplerHandle {
    this.assertContextAlive();
    const resolved = resolveSamplerDesc(desc, this.limits);
    const glSampler = this.requireGLObject(this.gl.createSampler(), 'createSampler');
    this.gl.samplerParameteri(
      glSampler,
      TEXTURE_MIN_FILTER,
      filterToGLMinFilter(resolved.filter, false),
    );
    this.gl.samplerParameteri(
      glSampler,
      TEXTURE_MAG_FILTER,
      filterToGLMagFilter(resolved.filter),
    );
    this.gl.samplerParameteri(glSampler, TEXTURE_WRAP_S, wrapToGL(resolved.wrap));
    this.gl.samplerParameteri(glSampler, TEXTURE_WRAP_T, wrapToGL(resolved.wrap));
    if (resolved.anisotropy > 1) {
      // limits.maxAnisotropy 由扩展探测 ∩ implemented profile 求交得出；>1 的请求到
      // 这里时扩展必然可用（probe 已 getExtension 启用），不会静默 clamp。
      this.gl.samplerParameterf(glSampler, TEXTURE_MAX_ANISOTROPY_EXT, resolved.anisotropy);
    }
    return this.allocate({ kind: 'sampler', glSampler }) as SamplerHandle;
  }

  createShader(desc: ShaderDesc): ShaderHandle {
    this.assertContextAlive();
    assertArgument(
      SHADER_STAGES.includes(desc.stage),
      `不支持的 Shader.stage: ${String(desc.stage)}`,
      `可用阶段：${SHADER_STAGES.join(' / ')}`,
    );
    if (desc.stage === 'compute') {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        'WebGL2（GLSL ES 3.00）不支持 compute shader',
        {
          details: { required: 'compute' },
          hint: 'compute 属 L2，WebGL2 不在范围内；使用 Null 后端验证逻辑或改用支持 compute 的后端',
        },
      );
    }
    if (!this.caps.shaderLanguage.includes(desc.language)) {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `当前设备不支持着色器语言 ${String(desc.language)}`,
        {
          details: { requested: desc.language, supported: [...this.caps.shaderLanguage] },
          hint: 'WebGL2 只执行构建期由 naga 生成的 glsl-es-300 变体（ADR-0008 / ADR-0016）',
        },
      );
    }
    assertArgument(
      typeof desc.code === 'string' && desc.code.trim().length > 0,
      'Shader.code 不能为空',
      '传入构建期生成的 GLSL ES 3.00 源码（ADR-0008）',
    );
    if (desc.entryPoint !== undefined) {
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
      // 设备层纹理 kind 门控（07 §13）：depth 属 L1、storage 属 L2、external 不在 L0 范围。
      for (const texture of desc.bindings.textures) {
        assertWebGL2ShaderTextureKind(texture.kind, this.caps);
      }
    } else if (desc.bindings !== undefined) {
      assertShaderBindingMeta(desc.bindings);
    }

    const glType = desc.stage === 'vertex' ? VERTEX_SHADER : FRAGMENT_SHADER;
    const glShader = this.requireGLObject(this.gl.createShader(glType), 'createShader');
    this.gl.shaderSource(glShader, desc.code);
    this.gl.compileShader(glShader);
    const compiled = this.gl.getShaderParameter(glShader, COMPILE_STATUS);
    if (!(compiled === true || compiled === 1)) {
      const infoLog = this.gl.getShaderInfoLog(glShader) ?? '';
      this.gl.deleteShader(glShader);
      throw new EngineError(
        'INVALID_ARGUMENT',
        `WebGL2 ${desc.stage} shader 编译失败${infoLog.trim().length > 0 ? `：${infoLog}` : '（无 info log）'}`,
        {
          details: { stage: desc.stage, infoLog },
          hint: '确认 GLSL ES 3.00 源码来自构建期 naga 生成并符合 WebGL2 规范（ADR-0008）',
        },
      );
    }
    return this.allocate({
      kind: 'shader',
      glShader,
      stage: desc.stage,
      language: desc.language,
      entryPoint: desc.entryPoint ?? null,
      bindings: desc.bindings === undefined ? null : cloneShaderBindingMeta(desc.bindings),
    }) as ShaderHandle;
  }

  createRenderPipeline(desc: PipelineDesc): PipelineHandle {
    this.assertContextAlive();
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
    assertArgument(
      vertexShader.language === fragmentShader.language,
      `RenderPipeline 两阶段语言不一致：vertexShader 为 ${vertexShader.language}，fragmentShader 为 ${fragmentShader.language}`,
      '同一管线的两个阶段必须使用同一语言的着色器变体（不得 WGSL 与 GLSL 混用）',
    );
    if (vertexShader.language !== 'glsl-es-300') {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `WebGL2 后端只支持 glsl-es-300 管线，收到 ${vertexShader.language}`,
        { hint: '使用构建期生成的 GLSL ES 3.00 变体创建 WebGL2 管线' },
      );
    }
    const vertexMeta = vertexShader.bindings;
    const fragmentMeta = fragmentShader.bindings;
    assertArgument(
      vertexMeta !== null && fragmentMeta !== null,
      'glsl-es-300 管线缺少构建期 binding meta',
      'ShaderHandle 创建时 glsl-es-300 必须提供 bindings；不得在运行时推断',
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
    const layoutDescs: BindGroupLayoutDesc[] = [];
    for (const layoutHandle of layoutHandles) {
      const layout = this.getResource(layoutHandle, 'bind-group-layout');
      layoutDescs.push({ entries: [...layout.entries.values()] });
    }
    const options = resolvePipelineOptions(desc, this.caps);

    const glProgram = this.requireGLObject(this.gl.createProgram(), 'createProgram');
    let transferred = false;
    try {
      this.gl.attachShader(glProgram, vertexShader.glShader);
      this.gl.attachShader(glProgram, fragmentShader.glShader);
      this.gl.linkProgram(glProgram);
      const linked = this.gl.getProgramParameter(glProgram, LINK_STATUS);
      if (!(linked === true || linked === 1)) {
        const infoLog = this.gl.getProgramInfoLog(glProgram) ?? '';
        throw new EngineError(
          'INVALID_ARGUMENT',
          `WebGL2 program 链接失败${infoLog.trim().length > 0 ? `：${infoLog}` : '（无 info log）'}`,
          {
            details: { infoLog },
            hint: '检查 vertex / fragment 的 GLSL 变体接口是否匹配（varying / 输出约定）',
          },
        );
      }

      // 查询 UNION(两阶段 meta 引用的 uniform block) 的 UNIFORM_BLOCK_DATA_SIZE，
      // 交给 BindingPlan 统一校验（缺失 / 非法 / 超限都在那里报错）。
      const uniformBlockSizes: Record<string, number> = {};
      const blockLocations = new Map<string, { index: number; glslName: string; stage: 'vertex' | 'fragment' }[]>();
      const stages: readonly { readonly stage: 'vertex' | 'fragment'; readonly meta: ShaderBindingMeta }[] = [
        { stage: 'vertex', meta: vertexMeta },
        { stage: 'fragment', meta: fragmentMeta },
      ];
      const blockQueryCache = new Map<string, { index: number; size: number }>();
      for (const { stage, meta } of stages) {
        for (const block of meta.uniformBlocks) {
          const key = bindingPlanKey(block.group, block.binding);
          // naga 对同一 WGSL uniform block 会按 stage 生成不同的 GLSL block 名，
          // 因此每个 stage 都要查询自己的 block index / size，并分别绑定到同一 binding point。
          // 同名 block 只查询一次（常见于手写 meta / 单阶段使用）。
          let queried = blockQueryCache.get(block.glslName);
          if (queried === undefined) {
            const blockIndex = this.gl.getUniformBlockIndex(glProgram, block.glslName);
            if (blockIndex === INVALID_INDEX) {
              throw new EngineError(
                'INVALID_ARGUMENT',
                `shader meta 声明的 uniform block "${block.glslName}"（group ${block.group}, binding ${block.binding}，stage ${stage}）在链接后的 program 中不存在`,
                {
                  details: { group: block.group, binding: block.binding, glslName: block.glslName, stage },
                  hint: '确认 ShaderDesc.bindings 来自当前 GLSL 变体的构建期 naga meta',
                },
              );
            }
            const queriedSize = this.gl.getActiveUniformBlockParameter(
              glProgram,
              blockIndex,
              UNIFORM_BLOCK_DATA_SIZE,
            );
            if (typeof queriedSize !== 'number' || !Number.isSafeInteger(queriedSize)) {
              throw new EngineError(
                'INVALID_ARGUMENT',
                `uniform block "${block.glslName}" 的 UNIFORM_BLOCK_DATA_SIZE 查询结果非法（收到 ${String(queriedSize)}）`,
                {
                  details: { glslName: block.glslName, dataSize: queriedSize, stage },
                  hint: '确认 program 链接成功且该 uniform block 被 shader 实际使用',
                },
              );
            }
            queried = { index: blockIndex, size: queriedSize };
            blockQueryCache.set(block.glslName, queried);
          }
          const size = queried.size;
          const existingSize = uniformBlockSizes[key];
          if (existingSize !== undefined && existingSize !== size) {
            throw new EngineError(
              'INVALID_ARGUMENT',
              `(group ${block.group}, binding ${block.binding}) 的 uniform block 在各阶段 UNIFORM_BLOCK_DATA_SIZE 不一致（${existingSize} 与 ${size}）`,
              {
                details: { group: block.group, binding: block.binding, stage, glslName: block.glslName, existingSize, size },
                hint: '同一 @group/@binding 的所有阶段必须声明同一个 WGSL uniform block 结构',
              },
            );
          }
          uniformBlockSizes[key] = size;
          let locations = blockLocations.get(key);
          if (locations === undefined) {
            locations = [];
            blockLocations.set(key, locations);
          }
          locations.push({ index: queried.index, glslName: block.glslName, stage });
        }
      }

      const bindingPlan = buildWebGL2BindingPlan({
        layouts: layoutDescs,
        vertex: vertexMeta,
        fragment: fragmentMeta,
        caps: this.caps,
        limits: this.limits,
        uniformBlockSizes,
      });

      // 应用 UBO binding point（pipeline 作用域分配）：同一 (group,binding) 的每个阶段
      // GLSL block index 都绑定到计划分配的同一个 binding point。
      for (const block of bindingPlan.uniformBlocks) {
        const locations = blockLocations.get(bindingPlanKey(block.group, block.binding));
        if (locations !== undefined) {
          const boundIndices = new Set<number>();
          for (const location of locations) {
            if (boundIndices.has(location.index)) continue;
            boundIndices.add(location.index);
            this.gl.uniformBlockBinding(glProgram, location.index, block.bindingPoint);
          }
        }
      }
      // 采样器 uniform 固定到计划分配的纹理单元（只在 program 上设置一次）。
      // 编译器可能把未使用的 sampler 优化掉（getUniformLocation 返回 null），跳过即可。
      this.gl.useProgram(glProgram);
      for (const texture of bindingPlan.textures) {
        // naga 按阶段生成不同后缀的 GLSL 名（如 `_vs` / `_fs`），逐阶段设置到同一 unit。
        const names = new Set<string>(Object.values(texture.glslNames));
        names.add(texture.glslName);
        for (const glslName of names) {
          const location = this.gl.getUniformLocation(glProgram, glslName);
          if (location !== null) {
            this.gl.uniform1i(location, texture.textureUnit);
          }
        }
      }
      this.gl.useProgram(null);

      const handle = this.allocate({
        kind: 'pipeline',
        glProgram,
        bindGroupLayouts: [...layoutHandles],
        bindingPlan,
        vertexBuffers,
        options,
      }) as PipelineHandle;
      transferred = true;
      return handle;
    } finally {
      if (!transferred) {
        // 链接 / 计划 / 绑定任一环节失败：释放已创建的 program，避免 GL 泄漏。
        this.gl.deleteProgram(glProgram);
      }
    }
  }

  createBindGroupLayout(desc: BindGroupLayoutDesc): BindGroupLayoutHandle {
    this.assertContextAlive();
    const entries = buildBindGroupLayoutEntries(desc, this.caps);
    return this.allocate({ kind: 'bind-group-layout', entries }) as BindGroupLayoutHandle;
  }

  createBindGroup(desc: BindGroupDesc): BindGroupHandle {
    this.assertContextAlive();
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

    const records = new Map<number, BindGroupEntryRecord>();
    for (const entry of byBinding.values()) {
      const layoutEntry = layout.entries.get(entry.binding);
      assertArgument(
        layoutEntry !== undefined,
        `BindGroup 的 binding ${entry.binding} 不在 layout 中`,
        'entries 必须与 layout 的 binding 一一对应',
      );
      records.set(entry.binding, this.validateBindGroupEntry(layoutEntry, entry));
    }

    return this.allocate({
      kind: 'bind-group',
      layout: desc.layout,
      entries: records,
    }) as BindGroupHandle;
  }

  writeBuffer(
    handle: BufferHandle,
    data: ArrayBuffer | ArrayBufferView,
    offsetBytes = 0,
  ): void {
    this.assertContextAlive();
    const buffer = this.getResource(handle, 'buffer');
    assertNonNegativeInteger(offsetBytes, 'writeBuffer.offsetBytes');
    const byteLength = assertUploadData(data, 'writeBuffer.data');
    assertArgument(
      offsetBytes + byteLength <= buffer.size,
      `writeBuffer 越界：offset ${offsetBytes} + ${byteLength} 字节超过 buffer.size ${buffer.size}`,
      '缩小写入范围或创建更大的 Buffer',
    );
    for (const target of BUFFER_TARGET_ORDER) {
      const glBuffer = buffer.glBuffers[target];
      if (glBuffer === undefined) continue;
      const glTarget = bufferTargetToGL(target);
      this.gl.bindBuffer(glTarget, glBuffer);
      this.gl.bufferSubData(glTarget, offsetBytes, data);
    }
  }

  writeTexture(
    handle: TextureHandle,
    data: ArrayBuffer | ArrayBufferView,
    options: TextureWriteOptions = {},
  ): void {
    this.assertContextAlive();
    const texture = this.getResource(handle, 'texture');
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
    const pixels = toUploadView(texture.format, data);

    this.gl.bindTexture(TEXTURE_2D, texture.glTexture);
    try {
      // 07 §13：UNPACK_ROW_LENGTH = bytesPerRow / bytesPerPixel；UNPACK_ALIGNMENT = 1。
      this.gl.pixelStorei(UNPACK_ALIGNMENT, 1);
      this.gl.pixelStorei(UNPACK_ROW_LENGTH, layout.rowLengthPixels);
      this.gl.texSubImage2D(
        TEXTURE_2D,
        layout.mipLevel,
        layout.originX,
        layout.originY,
        layout.width,
        layout.height,
        pixelFormatToGLFormat(texture.format),
        pixelFormatToGLType(texture.format),
        pixels,
      );
      // 完整上传 mip 0 后生成 mip 链（引擎不暴露独立 generateMipmap API）。
      const isFullMip0Upload =
        layout.mipLevel === 0 &&
        layout.originX === 0 &&
        layout.originY === 0 &&
        layout.width === layout.mipWidth &&
        layout.height === layout.mipHeight;
      if (texture.mipmaps && isFullMip0Upload) {
        this.gl.generateMipmap(TEXTURE_2D);
      }
    } finally {
      // 恢复默认像素存储状态，避免污染后续上传。
      this.gl.pixelStorei(UNPACK_ROW_LENGTH, 0);
      this.gl.pixelStorei(UNPACK_ALIGNMENT, 4);
      this.gl.bindTexture(TEXTURE_2D, null);
    }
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
    const resource = this.resources.get(id);
    if (resource === undefined) {
      throw new EngineError('NOT_FOUND', `GPU 资源句柄 ${id} 不存在或已释放`, {
        hint: '每个资源句柄只能 destroy 一次',
      });
    }
    this.resources.delete(id);
    // context 丢失终态：只清理句柄表，不对丢失的 context 发 GL delete（07 §13）。
    if (this.contextIsLost()) return;
    switch (resource.kind) {
      case 'buffer':
        for (const target of BUFFER_TARGET_ORDER) {
          const glBuffer = resource.glBuffers[target];
          if (glBuffer !== undefined) this.gl.deleteBuffer(glBuffer);
        }
        break;
      case 'texture':
        this.gl.deleteTexture(resource.glTexture);
        break;
      case 'sampler':
        this.gl.deleteSampler(resource.glSampler);
        break;
      case 'shader':
        this.gl.deleteShader(resource.glShader);
        break;
      case 'pipeline':
        this.gl.deleteProgram(resource.glProgram);
        break;
      case 'bind-group-layout':
      case 'bind-group':
        // 纯引擎侧描述结构，没有原生 GL 对象。
        break;
    }
  }

  // ── RenderTarget ─────────────────────────────────────

  createRenderTarget(desc: RenderTargetDescriptor): RenderTarget {
    this.assertContextAlive();
    assertArgument(
      desc.isScreen !== true,
      '屏幕 RenderTarget 全局唯一，不能通过 createRenderTarget 创建',
      '使用 getScreenRenderTarget() 获取唯一屏幕目标',
    );
    const resolved = resolveRenderTargetDescriptor(desc);
    this.assertTextureSize(resolved.width, resolved.height, 'RenderTarget');
    this.assertTargetSupported(resolved);
    if (resolved.sampleCount !== 1) {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `WebGL2 后端尚未实现 MSAA RenderTarget（sampleCount=${resolved.sampleCount}）`,
        {
          details: { requested: resolved.sampleCount },
          hint: 'MSAA / resolve 属 L1；L0 使用 sampleCount: 1 的 RenderTarget',
        },
      );
    }

    const id = allocateRenderTargetId();
    const colorTextureHandle = allocateResourceHandle() as TextureHandle;
    const objects = this.createFramebufferObjects(resolved);
    const state: OffscreenTargetState = {
      framebuffer: objects.framebuffer,
      colorTexture: objects.colorTexture,
      depthRenderbuffer: objects.depthRenderbuffer,
    };
    this.targetGLStates.set(id, state);
    this.targetTextures.set(colorTextureHandle as number, {
      kind: 'texture',
      glTexture: objects.colorTexture,
      width: resolved.width,
      height: resolved.height,
      format: resolved.colorFormat,
      usage: ['render-target', 'sampled'],
      mipmaps: resolved.mipmaps,
      sampleCount: 1,
    });

    const target = new WebGL2RenderTarget(id, resolved, colorTextureHandle, {
      rebuild: (width, height) => {
        // resize 必须重建 FBO 与附件并立即释放旧资源（01 §3.2 / ADR-0018）。
        this.assertContextAlive();
        this.assertTextureSize(width, height, 'RenderTarget');
        const nextResolved = resolveRenderTargetDescriptor({
          width,
          height,
          colorFormat: resolved.colorFormat,
          depthFormat: resolved.depthFormat,
          sampleCount: resolved.sampleCount,
          mipmaps: resolved.mipmaps,
          filter: resolved.filter,
          wrap: resolved.wrap,
          ...(resolved.label === undefined ? {} : { label: resolved.label }),
        });
        // 先完整建立新对象；失败时抛错且旧 FBO / 附件保持不变。
        const next = this.createFramebufferObjects(nextResolved);
        this.deleteFramebufferObjects(state.framebuffer, state.colorTexture, state.depthRenderbuffer);
        state.framebuffer = next.framebuffer;
        state.colorTexture = next.colorTexture;
        state.depthRenderbuffer = next.depthRenderbuffer;
        const textureRecord = this.targetTextures.get(colorTextureHandle as number);
        if (textureRecord !== undefined) {
          textureRecord.glTexture = next.colorTexture;
          textureRecord.width = width;
          textureRecord.height = height;
        }
      },
      release: () => {
        this.targets.delete(id);
        this.targetGLStates.delete(id);
        this.targetTextures.delete(colorTextureHandle as number);
        // context 丢失终态：只清理句柄 / 元数据表，不调用 GL（07 §13）。
        if (!this.contextIsLost()) {
          this.deleteFramebufferObjects(
            state.framebuffer,
            state.colorTexture,
            state.depthRenderbuffer,
          );
        }
      },
    });
    this.targets.set(id, target);
    return target;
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

  // ── 帧（ADR-0017 状态机；WebGL2 立即执行，submit/present 只推进状态） ──

  beginFrame(): FrameEncoder {
    this.assertContextAlive();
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
    const encoder = new WebGL2FrameEncoder(this.drawHost);
    this.pendingEncoder = encoder;
    return encoder;
  }

  submit(encoder: FrameEncoder): void {
    this.assertContextAlive();
    if (this.pendingEncoder === null || encoder !== this.pendingEncoder) {
      throw new EngineError('INVALID_STATE', 'submit 的 FrameEncoder 不属于当前进行中的帧', {
        hint: '只 submit 当前 beginFrame() 返回的 FrameEncoder',
      });
    }
    this.pendingEncoder.complete();
    this.pendingEncoder = null;
    this.frameAwaitingPresent = true;
  }

  present(): void {
    this.assertContextAlive();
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
  }

  abortFrame(encoder: FrameEncoder): void {
    this.assertContextAlive();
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
  }

  // ── 像素回读（ADR-0020 / ADR-0025） ──────────────────

  readPixels(targetId: RenderTargetId, options: ReadPixelsOptions = {}): ReadPixelsResult {
    this.assertContextAlive();
    if (this.pendingEncoder !== null) {
      throw new EngineError('INVALID_STATE', '帧打开期间不能 readPixels', {
        hint: '在 submit() / abortFrame() 之后或 present() 之后的帧边界调用 readPixels（ADR-0020）',
      });
    }
    const target = this.resolvePassTarget(targetId);
    const colorFormat = this.targets.get(targetId)?.colorFormat ?? 'RGBA8';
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
    const region = resolveReadPixelsRegion(target.width, target.height, options);
    const tmp = new Uint8Array(region.width * region.height * 4);
    this.gl.bindFramebuffer(FRAMEBUFFER, target.framebuffer);
    this.gl.readPixels(
      region.x,
      target.height - region.y - region.height,
      region.width,
      region.height,
      RGBA,
      UNSIGNED_BYTE,
      tmp,
    );
    // GL 第一行是读取区域的最底行；翻转后首行对应区域内最上一行（ADR-0020 §1）。
    const rowBytes = region.width * 4;
    const data = new Uint8Array(tmp.length);
    for (let row = 0; row < region.height; row += 1) {
      const sourceOffset = (region.height - 1 - row) * rowBytes;
      data.set(tmp.subarray(sourceOffset, sourceOffset + rowBytes), row * rowBytes);
    }
    return { width: region.width, height: region.height, data };
  }

  /**
   * 异步像素回读（ADR-0025 §1）：WebGL2 委托同步 `readPixels` 实现，结果字节、
   * 行序与全部校验规则与同步路径一致；`async` 保证任何同步错误（参数 / 目标 /
   * 格式 / 帧状态 / context lost）都以 rejected Promise 返回。调用不改变帧状态机。
   */
  async readPixelsAsync(
    targetId: RenderTargetId,
    options: ReadPixelsOptions = {},
  ): Promise<ReadPixelsResult> {
    return this.readPixels(targetId, options);
  }

  // ── 内部：context / 分配 ─────────────────────────────

  /** 返回 true 表示设备已进入 context 丢失终态（一旦观察到丢失就永久为 true）。 */
  private contextIsLost(): boolean {
    if (this.contextLost) return true;
    if (this.gl.isContextLost()) {
      this.contextLost = true;
      // 首次观察到丢失时发出一次诊断事件（ADR-0020 §3）；contextLost 已置位，
      // 事件处理函数中再次触达设备也不会递归发事件。
      this.events.emit('GRAPHICS_CONTEXT_LOST', { backend: this.backend });
      return true;
    }
    return false;
  }

  /** 触达 GPU 的操作入口守卫：context 丢失 → `INVALID_STATE`（终态，不原地恢复）。 */
  private assertContextAlive(): void {
    if (this.contextIsLost()) {
      throw new EngineError(
        'INVALID_STATE',
        'WebGL2 context 已丢失，设备进入终态，不能继续使用',
        {
          hint: '按 07 §13 的 context loss 规则重建 context + 新的 GraphicsDevice 与全部 GPU 资源（不原地恢复）',
        },
      );
    }
  }

  // ── 内部：G2c 绘制宿主（供 pass-encoder 调用） ───────

  private createDrawHost(): WebGL2DrawHost {
    return {
      gl: this.gl,
      limits: this.limits,
      caps: this.caps,
      assertContextAlive: () => this.assertContextAlive(),
      resolvePassTarget: (targetId) => this.resolvePassTarget(targetId),
      validateTargetCount: (count) => this.assertTargetCount(count),
      getPipeline: (handle) => this.getResource(handle, 'pipeline'),
      getBindGroup: (handle) => this.getResource(handle, 'bind-group'),
      getBuffer: (handle) => this.getResource(handle, 'buffer'),
      getTexture: (handle) => this.getResource(handle, 'texture'),
      getSampler: (handle) => this.getResource(handle, 'sampler'),
      acquireVertexArray: () => this.acquireVertexArray(),
      syncVertexAttributes: (usedLocations) => this.syncVertexAttributes(usedLocations),
      getDepthMask: () => this.depthMaskState,
      setDepthMask: (flag) => {
        this.depthMaskState = flag;
        this.gl.depthMask(flag);
      },
    };
  }

  /** 解析当前设备拥有的 Pass 目标；缺失 / 已销毁 / 外来目标一律 `NOT_FOUND`。 */
  private resolvePassTarget(targetId: RenderTargetId): WebGL2PassTarget {
    const target = this.targets.get(targetId);
    const glState = this.targetGLStates.get(targetId);
    if (target === undefined || glState === undefined || target.destroyed) {
      throw new EngineError(
        'NOT_FOUND',
        `RenderTarget #${targetId} 不存在、已销毁或不属于当前设备`,
        { hint: '传入由当前 GraphicsDevice 创建且未 destroy 的 RenderTargetId' },
      );
    }
    return {
      framebuffer: 'isScreen' in glState ? null : glState.framebuffer,
      width: target.width,
      height: target.height,
    };
  }

  /** Pass targets 数量校验（与 Null 一致：空 / limits / caps.mrt）。 */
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

  /** 取得并绑定全局动态 VAO；首次创建失败报 `OUT_OF_MEMORY`。 */
  private acquireVertexArray(): GLVertexArray {
    if (this.vertexArray === null) {
      const created = this.gl.createVertexArray();
      if (created === null) {
        throw new EngineError('OUT_OF_MEMORY', 'WebGL2 createVertexArray 返回 null', {
          hint: '顶点数组对象创建失败（资源耗尽或 context 状态异常）；释放无用资源后重试或重建 context',
        });
      }
      this.vertexArray = created;
    }
    this.gl.bindVertexArray(this.vertexArray);
    return this.vertexArray;
  }

  /** 关闭上一管线启用而当前管线未使用的顶点属性位置（ADR-0019 §4）。 */
  private syncVertexAttributes(usedLocations: ReadonlySet<number>): void {
    for (const location of this.enabledVertexAttributes) {
      if (!usedLocations.has(location)) {
        this.gl.disableVertexAttribArray(location);
      }
    }
    this.enabledVertexAttributes = new Set(usedLocations);
  }

  private allocate(record: ResourceRecord): number {
    const id = allocateResourceHandle();
    this.resources.set(id, record);
    return id;
  }

  private requireGLObject<T>(value: T | null, method: string): T {
    if (value === null) {
      throw new EngineError('OUT_OF_MEMORY', `WebGL2 ${method} 返回 null`, {
        hint: 'GL 对象创建失败（资源耗尽或 context 状态异常）；释放无用资源后重试或重建 context',
      });
    }
    return value;
  }

  // ── 内部：资源查找 ───────────────────────────────────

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

  private getTextureResource(handle: TextureHandle): TextureResource {
    return this.getResource(handle, 'texture');
  }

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

  /** 校验并规范化 BindGroup 的一个条目（类型匹配、usage、绑定范围、WebGL2 UBO 对齐）。 */
  private validateBindGroupEntry(
    layoutEntry: BindGroupLayoutEntry,
    entry: BindGroupEntry,
  ): BindGroupEntryRecord {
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
        const bufferHandle = raw.buffer as BufferHandle;
        const buffer = this.getResource(bufferHandle, 'buffer');
        assertArgument(
          buffer.usage.includes('uniform'),
          `binding ${entry.binding} 绑定的 Buffer 缺少 'uniform' 用途`,
          'uniform-buffer 绑定要求 Buffer 创建时 usage 含 uniform',
        );
        const range = resolveBufferBindingRange({
          bufferSize: buffer.size,
          offsetBytes: raw.offsetBytes,
          sizeBytes: raw.sizeBytes,
          binding: entry.binding,
        });
        // WebGL2 额外约束（07 §13）：UBO 绑定偏移必须满足 uniformBufferOffsetAlignment。
        const aligned = resolveWebGL2UniformBindingRange({
          offsetBytes: range.offsetBytes,
          sizeBytes: range.sizeBytes,
          bufferSize: buffer.size,
          alignment: this.limits.uniformBufferOffsetAlignment,
          binding: entry.binding,
        });
        return {
          kind: 'buffer',
          entryKind: 'uniform-buffer',
          handle: bufferHandle,
          offsetBytes: aligned.offsetBytes,
          sizeBytes: aligned.sizeBytes,
        };
      }
      case 'storage-buffer': {
        assertArgument(
          raw.buffer !== undefined,
          `binding ${entry.binding} 在 layout 中声明为 storage-buffer，但 entry 没有提供 buffer`,
          '资源类型必须与 layout 声明的 kind 匹配',
        );
        const bufferHandle = raw.buffer as BufferHandle;
        const buffer = this.getResource(bufferHandle, 'buffer');
        assertArgument(
          buffer.usage.includes('storage'),
          `binding ${entry.binding} 绑定的 Buffer 缺少 'storage' 用途`,
          'storage-buffer 绑定要求 Buffer 创建时 usage 含 storage',
        );
        const range = resolveBufferBindingRange({
          bufferSize: buffer.size,
          offsetBytes: raw.offsetBytes,
          sizeBytes: raw.sizeBytes,
          binding: entry.binding,
        });
        return {
          kind: 'buffer',
          entryKind: 'storage-buffer',
          handle: bufferHandle,
          offsetBytes: range.offsetBytes,
          sizeBytes: range.sizeBytes,
        };
      }
      case 'texture': {
        assertArgument(
          raw.texture !== undefined,
          `binding ${entry.binding} 在 layout 中声明为 texture，但 entry 没有提供 texture`,
          '资源类型必须与 layout 声明的 kind 匹配',
        );
        const textureHandle = raw.texture as TextureHandle;
        const texture = this.getTextureResource(textureHandle);
        assertArgument(
          texture.usage.includes('sampled'),
          `binding ${entry.binding} 绑定的 Texture 缺少 'sampled' 用途`,
          'texture 绑定要求 Texture 创建时 usage 含 sampled',
        );
        return { kind: 'texture', entryKind: 'texture', handle: textureHandle };
      }
      case 'storage-texture': {
        assertArgument(
          raw.texture !== undefined,
          `binding ${entry.binding} 在 layout 中声明为 storage-texture，但 entry 没有提供 texture`,
          '资源类型必须与 layout 声明的 kind 匹配',
        );
        const textureHandle = raw.texture as TextureHandle;
        const texture = this.getTextureResource(textureHandle);
        assertArgument(
          texture.usage.includes('storage'),
          `binding ${entry.binding} 绑定的 Texture 缺少 'storage' 用途`,
          'storage-texture 绑定要求 Texture 创建时 usage 含 storage',
        );
        return { kind: 'texture', entryKind: 'storage-texture', handle: textureHandle };
      }
      case 'sampler': {
        assertArgument(
          raw.sampler !== undefined,
          `binding ${entry.binding} 在 layout 中声明为 sampler，但 entry 没有提供 sampler`,
          '资源类型必须与 layout 声明的 kind 匹配',
        );
        const samplerHandle = raw.sampler as SamplerHandle;
        this.getResource(samplerHandle, 'sampler');
        return { kind: 'sampler', entryKind: 'sampler', handle: samplerHandle };
      }
    }
  }

  // ── 内部：尺寸 / 能力校验 ────────────────────────────

  private assertTextureSize(width: number, height: number, context: string): void {
    assertArgument(
      width <= this.limits.maxTextureDimension2D && height <= this.limits.maxTextureDimension2D,
      `${context} 尺寸 ${width}×${height} 超过 maxTextureDimension2D=${this.limits.maxTextureDimension2D}`,
      '缩小尺寸或拆分纹理',
    );
  }

  private assertSampleCountCapability(sampleCount: number, context: string): void {
    assertSampleCountCapability(this.caps, sampleCount, context);
  }

  private assertTargetSupported(desc: ResolvedRenderTargetDescriptor): void {
    if (desc.colorFormat === 'RGBA16F') {
      assertFloatRenderTargetCapability(this.caps, 'RenderTarget');
    }
    this.assertSampleCountCapability(desc.sampleCount, 'RenderTarget');
  }

  // ── 内部：FBO 创建 / 释放（RenderTarget） ─────────────

  /**
   * 为离屏 RenderTarget 创建一套完整 GL 对象：颜色纹理（texStorage2D）+ 可选深度
   * renderbuffer + FBO 并校验完整性。任一步失败都会清理已创建对象再抛错，避免泄漏。
   */
  private createFramebufferObjects(descriptor: ResolvedRenderTargetDescriptor): FramebufferObjects {
    let colorTexture: GLTexture | null = null;
    let depthRenderbuffer: GLRenderbuffer | null = null;
    let framebuffer: GLFramebuffer | null = null;
    const cleanup = (): void => {
      if (framebuffer !== null) this.gl.deleteFramebuffer(framebuffer);
      if (depthRenderbuffer !== null) this.gl.deleteRenderbuffer(depthRenderbuffer);
      if (colorTexture !== null) this.gl.deleteTexture(colorTexture);
    };
    try {
      colorTexture = this.requireGLObject(this.gl.createTexture(), 'RenderTarget color createTexture');
      this.gl.bindTexture(TEXTURE_2D, colorTexture);
      this.gl.texStorage2D(
        TEXTURE_2D,
        mipLevelCount(descriptor.width, descriptor.height, descriptor.mipmaps),
        pixelFormatToGLInternalFormat(descriptor.colorFormat),
        descriptor.width,
        descriptor.height,
      );
      this.gl.texParameteri(
        TEXTURE_2D,
        TEXTURE_MIN_FILTER,
        filterToGLMinFilter(descriptor.filter, descriptor.mipmaps),
      );
      this.gl.texParameteri(
        TEXTURE_2D,
        TEXTURE_MAG_FILTER,
        filterToGLMagFilter(descriptor.filter),
      );
      this.gl.texParameteri(TEXTURE_2D, TEXTURE_WRAP_S, wrapToGL(descriptor.wrap));
      this.gl.texParameteri(TEXTURE_2D, TEXTURE_WRAP_T, wrapToGL(descriptor.wrap));
      this.gl.bindTexture(TEXTURE_2D, null);

      if (descriptor.depthFormat !== null) {
        depthRenderbuffer = this.requireGLObject(
          this.gl.createRenderbuffer(),
          'RenderTarget depth createRenderbuffer',
        );
        this.gl.bindRenderbuffer(RENDERBUFFER, depthRenderbuffer);
        this.gl.renderbufferStorage(
          RENDERBUFFER,
          depthFormatToGLInternalFormat(descriptor.depthFormat),
          descriptor.width,
          descriptor.height,
        );
        this.gl.bindRenderbuffer(RENDERBUFFER, null);
      }

      framebuffer = this.requireGLObject(this.gl.createFramebuffer(), 'RenderTarget createFramebuffer');
      this.gl.bindFramebuffer(FRAMEBUFFER, framebuffer);
      this.gl.framebufferTexture2D(
        FRAMEBUFFER,
        COLOR_ATTACHMENT0,
        TEXTURE_2D,
        colorTexture,
        0,
      );
      if (depthRenderbuffer !== null && descriptor.depthFormat !== null) {
        this.gl.framebufferRenderbuffer(
          FRAMEBUFFER,
          depthFormatToGLAttachment(descriptor.depthFormat),
          RENDERBUFFER,
          depthRenderbuffer,
        );
      }
      const status = this.gl.checkFramebufferStatus(FRAMEBUFFER);
      this.gl.bindFramebuffer(FRAMEBUFFER, null);
      if (status !== FRAMEBUFFER_COMPLETE) {
        throw new EngineError(
          'INTERNAL',
          `RenderTarget Framebuffer 不完整（checkFramebufferStatus = 0x${status.toString(16)}）`,
          {
            details: { status },
            hint: '检查颜色 / 深度格式组合是否受当前 WebGL2 实现支持（L1 格式需对应扩展）',
          },
        );
      }
      return { framebuffer, colorTexture, depthRenderbuffer };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  private deleteFramebufferObjects(
    framebuffer: GLFramebuffer,
    colorTexture: GLTexture,
    depthRenderbuffer: GLRenderbuffer | null,
  ): void {
    this.gl.deleteFramebuffer(framebuffer);
    this.gl.deleteTexture(colorTexture);
    if (depthRenderbuffer !== null) this.gl.deleteRenderbuffer(depthRenderbuffer);
  }
}
