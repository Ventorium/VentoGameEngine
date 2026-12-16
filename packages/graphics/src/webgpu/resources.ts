/**
 * WebGPU 资源 / 着色器 / 管线 / BindGroup 层（G4b-1，ADR-0024）。
 *
 * 职责：消费 DOM-free `WebGPUDeviceLike`，实现与 `NullGraphicsDevice` /
 * `WebGL2GraphicsDevice` 同一套资源层验证与调用映射：
 * - Buffer / Texture / Sampler / Shader / RenderPipeline / BindGroupLayout / BindGroup
 *   的创建、校验、底层 WebGPU 调用与显式 destroy；
 * - `writeBuffer` / `writeTexture` 的 host 上传映射；
 * - 资源句柄由 `allocateResourceHandle()` 分配，进程内唯一、不复用；外部 / 已销毁 /
 *   未知句柄统一 `NOT_FOUND`，句柄类型不匹配 `INVALID_ARGUMENT`；
 * - 共享校验来自 `api/validation.ts`（与 Null / WebGL2 单份实现），不在本层重复规则。
 *
 * 本切片只覆盖资源层：**不实现** `GraphicsDevice` 帧状态机 / RenderPassEncoder /
 * draw / RenderTarget / 屏幕目标 / readPixels（属 G4b-2）。异常处理约定：
 * - 引擎参数 / 能力 / 句柄错误抛 `EngineError`（`INVALID_ARGUMENT` /
 *   `CAPABILITY_UNAVAILABLE` / `NOT_FOUND`）；
 * - 设备 / 适配器抛出的非 `EngineError`（例如真实 WebGPU 的 `GPUValidationError` /
 *   `DOMException`）统一包装为 `EngineError('INTERNAL', ..., { cause })`；已是
 *   `EngineError` 的原样透传；设备创建方法返回 `null` / `undefined` 视为 `INTERNAL`。
 *
 * WebGPU 对齐与契约假设（核验日期 2026-12-16；详见报告与源码注释）：
 * - 引擎 `writeBuffer` / `writeTexture` 契约不要求 usage 含 `copy-dst`（07 §13）；
 *   WebGPU 队列上传要求原生对象带 `COPY_DST`，因此本层为创建的每个 Buffer / Texture
 *   自动附加 `COPY_DST` 位（不做静默截断或额外块拷贝）；
 * - WebGPU `createBuffer` 的普通 `size` 不要求 4 的倍数（仅 `mappedAtCreation: true`
 *   时要求）；本层按引擎 `desc.size` 原样分配，不向上取整；
 * - WebGPU `queue.writeBuffer` 要求 `bufferOffset` 与写入字节数为 4 的倍数；引擎允许
 *   任意字节，本层在调用前显式以 `INVALID_ARGUMENT` 拒绝不满足 4 字节对齐的请求
 *   （不静默裁剪 / 补齐）；
 * - WebGPU `queue.writeTexture` 没有 `bytesPerRow` 或 `offset` 的 256 字节对齐要求
 *   （规范明确注明与 `copyBufferToTexture` 不同）；本层直接映射共享
 *   `resolveTextureWriteLayout` 的结果；
 * - **帧内 `writeBuffer` 写时复制（ADR-0026）**：WebGPU `queue.writeBuffer` 是队列时间线
 *   操作，先于同帧 `queue.submit` 的命令缓冲执行；WebGL2 `bufferSubData` 则位于命令流
 *   顺序中。若同一 Buffer 在打开帧内被多次写入（例如 SpriteBatch 在同 Pass 多次写顶点 /
 *   UBO），直接 `queue.writeBuffer` 会让所有 draw 都看到最后一次写入。资源层在打开帧内
 *   跟踪已被 draw 引用的 Buffer：写一个已使用 Buffer 时改为分配新原生 Buffer、上传 CPU
 *   影子副本（旧内容 + 新数据）并替换记录，使先前编码的 draw 保留旧 Buffer 内容、后续
 *   draw 使用新 Buffer；旧原生 Buffer 在帧结束（submit / abort）后释放。未打开帧、或尚未
 *   被 draw 引用的 Buffer 写入仍直接 `queue.writeBuffer`（行为 / 调用与既有测试一致）。
 *   写时复制需维护 CPU 影子副本（不改变 layout / 校验 / 对齐语义）；
 * - **帧内 `writeTexture` 写时复制（ADR-0026，P1 收尾切片）**：与 `writeBuffer` 同属
 *   队列时间线问题。资源层在打开帧内跟踪已被 draw / BindGroup 视图解析 / RenderPass
 *   附件引用的 Texture；当同一纹理再次 `writeTexture` 时：分配同描述符新原生纹理，把
 *   最新 CPU 影子（mip0 完整逻辑行序内容 + 行序归一化上传）全量重放，并按需在新原生上
 *   重建 mip 链（含 mip 生成快照与显式 `mipLevel > 0` 写入的顺序重放），随后替换记录并
 *   清空视图缓存（后续 draw 的 BindGroup 按新视图重建）；旧原生纹理进入 retired，在帧
 *   结束（submit / abort）后销毁。未打开帧、或本帧尚未被引用的纹理写入仍直接
 *   `queue.writeTexture`。失败（创建 / 重放上传 / mip 生成）时销毁新原生并保留旧原生与
 *   影子（错误包装 `INTERNAL` 保留 cause / operation / stage），可重试。
 *   **代价与限制**：已写过 mip0 的纹理长期保留一份 CPU 影子（懒分配，宽 × 高 × bpp）；
 *   mipmaps:true 纹理在 mip 生成后又会部分写 mip0 时，额外保留一份生成时的 mip0 快照
 *   （初始化后首次部分写触发 copy-on-write）；显式 mipLevel>0 写入保留其规范化上传
 *   记录直到下一次完整 mip0 生成。RenderTarget 自有颜色纹理可能包含 GPU 渲染内容，
 *   CPU 影子无法还原，因此在本帧被附件 / 采样引用后再次 `writeTexture` 会显式抛
 *   `INVALID_STATE`（不静默错误）；帧内尚未使用的写入与帧外写入保持直接上传；
 * - **纹理行序 / V 方向归一化（ADR-0026）**：引擎 `writeTexture` 契约沿用 WebGL2
 *   语义——数据第 0 行对应纹理坐标 v=0（v 向上，数据第 H-1 行为 v 最高处）；WebGPU
 *   物理纹理第 0 行在顶部（v=0 顶部），若原样上传，WGSL 采样 v 的方向会与 WebGL2 相反。
 *   因此本层在 `queue.writeTexture` 前按写入区域（`mipHeight` / `originY` / `height`）
 *   翻转数据行序，并把目标 `origin.y` 映射为 `mipHeight - (originY + height)`；与
 *   `SpriteBatch` 的 WGSL 变体 UV 翻转（`v' = 1 - v`）及 clip.y 翻转配套后，上传纹理
 *   与 RenderTarget colorTexture 采样在两个后端一致。调用方无需自行翻转，也不改变
 *   引擎层 `writeTexture` 的布局校验 / 字节长度语义；
 * - **mipmap 生成（P1 切片）**：`mipmaps: true` 的纹理按完整链分配 `mipLevelCount`，
 *   原生 usage 在调用方可见 usage 之外自动附加内部所需的 `RENDER_ATTACHMENT` 与
 *   `TEXTURE_BINDING`（`getTextureInfo().usage` 仍返回调用方请求的引擎可见 usage，不声称
 *   render-target 能力）。`createTexture` 本身不生成 mip；在 `writeTexture` 完成**完整
 *   mip0 上传**（`mipLevel === 0 && originX === 0 && originY === 0 && width === mipWidth &&
 *   height === mipHeight`，与 WebGL2 `generateMipmap` 触发条件一致）后，对 mip 1..N-1
 *   逐级用内部 blit WGSL（`MIPMAP_BLIT_WGSL`，WGSL 唯一来源，不走引擎 Shader 句柄、不做
 *   运行时转译）全屏绘制：源 / 目标均为单层 2D view，linear + clamp-to-edge 采样器取
 *   2×2 平均。内部 shader module / bind group layout / pipeline layout / sampler 懒创建
 *   并按 `WebGPUResources` 生命周期缓存；渲染管线按 `PixelFormat` 缓存。所有 mip 级放在
 *   同一个独立 CommandEncoder 的多个 RenderPass 中，一次 `finish()` + 一次
 *   `queue.submit([commandBuffer])`；不触碰帧状态机 / pending encoder（帧内调用也不会
 *   打乱帧状态）。内部管线不占 `resourceCount`，也**不是**引擎资源句柄。失败语义：内部
 *   任一阶段（创建 shader / layout / pipeline / sampler / view / bind group / encoder /
 *   render pass / finish / submit）抛错或返回空句柄统一包装为
 *   `EngineError('INTERNAL', { cause, details: { operation: 'mipmap.generate', stage } })`
 *   （已是 `EngineError` 原样透传），尽量结束已打开的 Pass，不缓存失败对象；mip0 上传
 *   不回滚，错误抛给调用方（不假装 mip 链已生成）。子区域 / 非 mip0 上传 / `mipmaps:
 *   false` 不触发生成；`mipmaps: true` 但从未 `writeTexture` 不创建 blit 管线；
 *   1×1 纹理（只有 mip0）不触发生成。depth / stencil 等非引擎 `PixelFormat` 格式在
 *   `resolveRenderTargetDescriptor` 即被 `INVALID_ARGUMENT` 拒绝；`mipmaps: true` +
 *   MSAA 仍按 `INVALID_ARGUMENT` 拒绝；
 * - 深度状态：WebGL2 在 `depthTest: false` 时不进行深度测试且不写深度（无论
 *   `depthMask` 为何），因此 WebGPU 映射为 `depthCompare: 'always'` 且
 *   `depthWriteEnabled: depthTest && depthWrite`，保证跨后端行为一致（ADR-0019 §3）；
 * - 混合：`alpha` / `additive` 的 WebGPU factors 与 ADR-0019 / WebGL2 的
 *   `blendFuncSeparate` 完全对应；`none` 省略 `blend`；
 * - BindGroupLayout 默认映射（引擎 layout 描述符尚未携带这些细分字段，属 G4b-1 明示限制）：
 *   `uniform-buffer` → `{ buffer: { type: 'uniform' } }`；`storage-buffer` →
 *   `{ buffer: { type: 'storage' } }`（只读 storage 无引擎表达，默认读写）；
 *   `sampler` → `{ sampler: { type: 'filtering' } }`（引擎未区分 filtering / non-filtering /
 *   comparison；若绑定 nearest 采样器，真实 WebGPU 可能因 filtering layout 要求可过滤采样器
 *   而校验失败，G4b-2 扩展 layout 描述后修正）；`texture` → `{ texture: { sampleType:
 *   'float', viewDimension: '2d' } }`（深度纹理 sampleType 未建模）；
 *   `storage-texture` → `{ storageTexture: { access: 'write-only', format: 'rgba8unorm',
 *   viewDimension: '2d' } }`（格式 / 访问模式未建模，按写-only RGBA8 映射）；
 * - 渲染管线固定 `frontFace: 'ccw'`；不设置 `stripIndexFormat`（索引格式由绘制命令决定，
 *   G4b-2 编码 strip draw 时需按 indexFormat 补全）；`multisample.count` 始终显式给出；
 * - 渲染管线 `layout` 始终创建显式 `GPUPipelineLayout`（不使用 `'auto'`），保证资源层负责
 *   校验 group 顺序与上限；
 * - sampler 开启各向异性（`anisotropy > 1`）时要求 `filter === 'linear'`（引擎 desc 只有
 *   一个 filter，映射到 mag/min/mipmap 三个 filter），否则 `INVALID_ARGUMENT`。
 *
 * 证据等级：fake WebGPU 单测只证明调用映射、参数校验与资源生命周期（等级 1）；
 * 真实浏览器 / 真机 WebGPU 的管线编译、格式支持与像素结果仍需 G4b-2+ 验证。
 */

import { EngineError, assertArgument } from '@ventogame/core';

import type {
  BindGroupDesc,
  BindGroupEntry,
  BindGroupLayoutDesc,
  BindGroupLayoutEntry,
  ShaderStage,
} from '../api/bindings';
import { deriveFeatureLevel, hasBaselineCapabilities } from '../api/capabilities';
import type { FeatureLevel, GraphicsCapabilities } from '../api/capabilities';
import type { GraphicsLimits } from '../api/device';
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
import { allocateResourceHandle } from '../api/ids';
import type {
  BufferDesc,
  BufferUsage,
  PipelineDesc,
  SamplerDesc,
  ShaderBindingMeta,
  ShaderDesc,
  ShaderTextureBindingKind,
  TextureDesc,
  TextureUsage,
  TextureWriteOptions,
} from '../api/resources';
import type { DepthFormat, PixelFormat, SampleCount } from '../api/render-target';
import { formatBytesPerPixel, resolveRenderTargetDescriptor } from '../api/render-target';
import type { ResolvedTextureWriteLayout } from '../api/texture-write';
import { asByteView, byteLengthOfView, resolveTextureWriteLayout } from '../api/texture-write';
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
  resolveSamplerDesc,
} from '../api/validation';
import type { PipelineVertexBufferLayout, ResolvedPipelineOptions } from '../api/validation';
import {
  WEBGPU_SPEC_LIMIT_DEFAULTS,
  probeWebGPUPlatformCapabilities,
  probeWebGPUPlatformLimits,
  resolveWebGPUDeviceCapabilities,
  resolveWebGPUDeviceLimits,
} from './capabilities';
import { WebGPUBufferUsage, WebGPUShaderStage, WebGPUTextureUsage } from './constants';
import {
  blendModeToWebGPU,
  cullModeToWebGPU,
  depthFormatToWebGPUFormat,
  filterModeToWebGPU,
  pixelFormatToWebGPUFormat,
  primitiveTopologyToWebGPU,
  vertexFormatToWebGPUFormat,
  webgpuMipLevelCount,
  wrapModeToWebGPU,
} from './formats';
import {
  MIPMAP_BLIT_SHADER_LABEL,
  buildMipmapBlitBindGroupDescriptor,
  buildMipmapBlitBindGroupLayoutDescriptor,
  buildMipmapBlitPipelineLayoutDescriptor,
  buildMipmapBlitRenderPassDescriptor,
  buildMipmapBlitRenderPipelineDescriptor,
  buildMipmapBlitSamplerDescriptor,
  buildMipmapBlitShaderModuleDescriptor,
  buildMipmapBlitViewDescriptor,
} from './mipmap-blit';
import type {
  WebGPUBindGroup,
  WebGPUBindGroupDescriptor,
  WebGPUBindGroupEntry,
  WebGPUBindGroupLayout,
  WebGPUBindGroupLayoutDescriptor,
  WebGPUBindGroupLayoutEntry,
  WebGPUBindingResource,
  WebGPUBuffer,
  WebGPUBufferDescriptor,
  WebGPUBufferSource,
  WebGPUDepthStencilState,
  WebGPUDeviceLike,
  WebGPUExtent3D,
  WebGPUFragmentState,
  WebGPUImageDataLayout,
  WebGPUPipelineLayout,
  WebGPUPipelineLayoutDescriptor,
  WebGPURenderPassEncoder,
  WebGPURenderPipeline,
  WebGPURenderPipelineDescriptor,
  WebGPUSampler,
  WebGPUSamplerDescriptor,
  WebGPUShaderModule,
  WebGPUShaderModuleDescriptor,
  WebGPUTexture,
  WebGPUTextureCopyDestination,
  WebGPUTextureDescriptor,
  WebGPUTextureView,
  WebGPUVertexBufferLayout,
} from './context';

/** `WebGPUResources` 构造选项。 */
export interface WebGPUResourcesOptions {
  /**
   * 覆盖设备 caps（与默认 `probe ∩ L0 profile` 浅合并）。仅用于测试 L1/L2 门控或后续
   * 切片；生产不得用平台探测结果直接冒充已实现能力。
   */
  readonly caps?: Partial<GraphicsCapabilities>;
  /** 覆盖设备 limits（与默认 `probe ∩ L0 profile` 浅合并）。 */
  readonly limits?: Partial<GraphicsLimits>;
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
  /** 帧内写时复制（ADR-0026）可替换为新原生 Buffer；句柄保持不变。 */
  native: WebGPUBuffer;
  readonly size: number;
  readonly usage: readonly BufferUsage[];
  /** 4 字节对齐的实际上传 / 原生分配尺寸（>= size，仅尾部 padding 1–3 字节）。 */
  readonly uploadSize: number;
  /** 懒分配的 CPU 影子副本（首次成功 writeBuffer 后维护），供帧内写时复制上传完整内容。 */
  shadow: Uint8Array | null;
}

/** 帧内 COW 时按调用顺序重放的 mipLevel > 0 上传（规范化后的 payload / 目标）。 */
interface PendingMipTextureWrite {
  readonly mipLevel: number;
  readonly destinationOrigin: readonly [number, number, number];
  readonly payload: Uint8Array;
  readonly dataLayout: WebGPUImageDataLayout;
  readonly size: WebGPUExtent3D;
}

/** 规范化后的纹理上传（行序已按 ADR-0026 翻转并镜像 origin.y）。 */
interface NormalizedTextureUpload {
  readonly mipLevel: number;
  readonly destinationOrigin: readonly [number, number, number];
  readonly payload: Uint8Array;
  readonly dataLayout: WebGPUImageDataLayout;
  readonly size: WebGPUExtent3D;
}

interface TextureResource {
  readonly kind: 'texture';
  /** 帧内写时复制（ADR-0026）可替换为新原生纹理；句柄保持不变。 */
  native: WebGPUTexture;
  width: number;
  height: number;
  readonly format: PixelFormat;
  /** 引擎可见（调用方请求）的 usage；不含 mipmap 内部附加的原生 usage 位。 */
  readonly usage: readonly TextureUsage[];
  readonly mipmaps: boolean;
  readonly sampleCount: SampleCount;
  readonly label?: string;
  /** 懒创建并缓存的默认纹理视图（BindGroup 纹理条目复用）。COW / destroy / resize 时替换。 */
  view: WebGPUTextureView | null;
  /** 创建当前原生纹理的完整描述符（帧内 COW 以相同尺寸 / 格式 / usage / mip 层数重建）。 */
  nativeDescriptor: WebGPUTextureDescriptor | null;
  /** RenderTarget 自有颜色纹理（ADR-0018）：可能含 GPU 渲染内容，帧内 COW 显式拒绝。 */
  readonly renderTargetOwned: boolean;
  /**
   * mip0 完整逻辑内容（行序：第 0 行 = v=0）CPU 影子，懒分配；只在写过 mip0 后非 null。
   * 帧内 COW 以新原生纹理 + 全量重放影子还原最新内容。
   */
  shadow: Uint8Array | null;
  /**
   * 最近一次成功生成 mip 链时的 mip0 影子快照（可能与被后续部分写更新的 shadow 不同）。
   * COW 重放时先上传快照并生成 mip，再覆盖当前 mip0，精确复现 WebGL2 中 generateMipmap
   * 之后的部分写入不会自动刷新 mip 链的语义。
   */
  mipGenerationBase: Uint8Array | null;
  /** 最近一次 mip 生成之后显式写入 mipLevel > 0 的上传记录（按顺序重放；生成时清空）。 */
  mipWriteReplay: readonly PendingMipTextureWrite[];
}

/** 内部 mipmap blit 共享资源与按格式缓存的渲染管线（不占引擎资源句柄 / resourceCount）。 */
interface MipmapBlitCache {
  readonly shaderModule: WebGPUShaderModule;
  readonly bindGroupLayout: WebGPUBindGroupLayout;
  readonly pipelineLayout: WebGPUPipelineLayout;
  readonly sampler: WebGPUSampler;
  readonly pipelines: Map<PixelFormat, WebGPURenderPipeline>;
}

interface SamplerResource {
  readonly kind: 'sampler';
  readonly native: WebGPUSampler;
}

interface ShaderResource {
  readonly kind: 'shader';
  readonly native: WebGPUShaderModule;
  readonly stage: ShaderStage;
  readonly language: 'wgsl';
  /** WGSL 入口点（ADR-0016：createShader 时显式提供，非空）。 */
  readonly entryPoint: string;
  /** 构建期 binding meta（WGSL 可选）；只保存，不在运行时推断。 */
  readonly bindings: ShaderBindingMeta | null;
}

interface PipelineResource {
  readonly kind: 'pipeline';
  readonly native: WebGPURenderPipeline;
  readonly pipelineLayout: WebGPUPipelineLayout;
  readonly bindGroupLayouts: readonly BindGroupLayoutHandle[];
  readonly vertexBuffers: readonly PipelineVertexBufferLayout[];
  readonly options: ResolvedPipelineOptions;
}

interface BindGroupLayoutResource {
  readonly kind: 'bind-group-layout';
  readonly native: WebGPUBindGroupLayout;
  readonly entries: ReadonlyMap<number, BindGroupLayoutEntry>;
}

/** BindGroup 内规范化后的条目（保存引擎句柄与绑定范围，供 G4b-2 draw 时校验）。 */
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
  /** 目标 resize 后按当前纹理视图重建时替换（原生 BindGroup 无 destroy）。 */
  native: WebGPUBindGroup;
  /** 创建时使用的原生 layout（layout 句柄销毁后仍可供重建使用）。 */
  readonly nativeLayout: WebGPUBindGroupLayout;
  readonly layout: BindGroupLayoutHandle;
  readonly entries: ReadonlyMap<number, BindGroupEntryRecord>;
  /** 上次构建 native bind group 时各条目的原生引用（用于检测目标 resize 后的视图变化）。 */
  builtSignature: readonly unknown[];
  readonly label?: string;
}

type ResourceRecord =
  | BufferResource
  | TextureResource
  | SamplerResource
  | ShaderResource
  | PipelineResource
  | BindGroupLayoutResource
  | BindGroupResource;

function readPositiveLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function assertKnownUsage(kind: string, value: never): never {
  throw new EngineError('INTERNAL', `WebGPU 资源层遇到未知 ${kind}: ${String(value)}`, {
    hint: '共享校验与实际 usage / kind 不一致；检查 api/validation.ts 的可用值表',
  });
}

function bufferUsageFlags(usage: readonly BufferUsage[]): number {
  let flags = WebGPUBufferUsage.COPY_DST;
  for (const item of usage) {
    switch (item) {
      case 'vertex':
        flags |= WebGPUBufferUsage.VERTEX;
        break;
      case 'index':
        flags |= WebGPUBufferUsage.INDEX;
        break;
      case 'uniform':
        flags |= WebGPUBufferUsage.UNIFORM;
        break;
      case 'storage':
        flags |= WebGPUBufferUsage.STORAGE;
        break;
      case 'copy-src':
        flags |= WebGPUBufferUsage.COPY_SRC;
        break;
      case 'copy-dst':
        flags |= WebGPUBufferUsage.COPY_DST;
        break;
      default:
        assertKnownUsage('BufferUsage', item);
    }
  }
  return flags;
}

function textureUsageFlags(usage: readonly TextureUsage[]): number {
  let flags = WebGPUTextureUsage.COPY_DST;
  for (const item of usage) {
    switch (item) {
      case 'sampled':
        flags |= WebGPUTextureUsage.TEXTURE_BINDING;
        break;
      case 'render-target':
        flags |= WebGPUTextureUsage.RENDER_ATTACHMENT;
        break;
      case 'storage':
        flags |= WebGPUTextureUsage.STORAGE_BINDING;
        break;
      case 'copy-src':
        flags |= WebGPUTextureUsage.COPY_SRC;
        break;
      case 'copy-dst':
        flags |= WebGPUTextureUsage.COPY_DST;
        break;
      default:
        assertKnownUsage('TextureUsage', item);
    }
  }
  return flags;
}

function shaderStageFlags(stages: readonly ShaderStage[]): number {
  let flags = 0;
  for (const stage of stages) {
    switch (stage) {
      case 'vertex':
        flags |= WebGPUShaderStage.VERTEX;
        break;
      case 'fragment':
        flags |= WebGPUShaderStage.FRAGMENT;
        break;
      case 'compute':
        flags |= WebGPUShaderStage.COMPUTE;
        break;
      default:
        assertKnownUsage('ShaderStage', stage);
    }
  }
  return flags;
}

/**
 * 设备层着色器纹理 kind 门控（与 WebGL2 `assertWebGL2ShaderTextureKind` 同语义）。
 *
 * loader 只做格式加载；设备 / pipeline 按 Capability 拒绝不可用的 kind：
 * `depth-texture` → L1 `depthTextureSampling`；`storage-texture` → L2 `storageTexture`；
 * `external-texture` 不在 L0 范围内。
 */
function assertShaderTextureKindSupported(
  kind: ShaderTextureBindingKind,
  caps: GraphicsCapabilities,
): void {
  switch (kind) {
    case 'sampled-texture':
      return;
    case 'depth-texture':
      if (!caps.depthTextureSampling) {
        throw new EngineError('CAPABILITY_UNAVAILABLE', '当前设备不支持深度纹理采样（ShaderTextureBindingKind = depth-texture）', {
          details: { kind, required: 'depthTextureSampling' },
          hint: '深度纹理采样属于 L1（caps.depthTextureSampling）；降级为普通采样纹理，或使用支持该能力的设备',
        });
      }
      return;
    case 'storage-texture':
      if (!caps.storageTexture) {
        throw new EngineError('CAPABILITY_UNAVAILABLE', '当前设备不支持 Storage Texture（ShaderTextureBindingKind = storage-texture）', {
          details: { kind, required: 'storageTexture' },
          hint: 'storage-texture 属于 L2（caps.storageTexture）；降级为普通采样纹理，或使用具备该能力的设备',
        });
      }
      return;
    case 'external-texture':
      throw new EngineError('CAPABILITY_UNAVAILABLE', '当前设备不支持 External Texture（ShaderTextureBindingKind = external-texture）', {
        details: { kind, required: 'externalTexture' },
        hint: 'external-texture 不在 WebGPU L0 能力范围内；使用常规纹理上传路径',
      });
    default:
      throw new EngineError('INVALID_ARGUMENT', `未知的 ShaderTextureBindingKind: ${String(kind)}`, {
        hint: '检查 ShaderDesc.bindings 是否来自构建期 naga meta',
      });
  }
}

/** 管线元数据（PassEncoder 绘制路径受控读取；不暴露给上层引擎 API）。 */
export interface WebGPUPipelineInfo {
  readonly native: WebGPURenderPipeline;
  readonly bindGroupLayouts: readonly BindGroupLayoutHandle[];
  readonly vertexBuffers: readonly PipelineVertexBufferLayout[];
  readonly options: ResolvedPipelineOptions;
}

/** BindGroup 元数据（PassEncoder 布局校验 / 立即绑定使用）。 */
export interface WebGPUBindGroupInfo {
  readonly native: WebGPUBindGroup;
  readonly layout: BindGroupLayoutHandle;
}

/** Buffer 元数据（draw 容量校验 / 原生绑定使用）。 */
export interface WebGPUBufferInfo {
  readonly native: WebGPUBuffer;
  readonly size: number;
  readonly usage: readonly BufferUsage[];
}

/** Texture 元数据（RenderTarget / 绘制路径校验使用）。 */
export interface WebGPUTextureInfo {
  readonly native: WebGPUTexture;
  readonly width: number;
  readonly height: number;
  readonly format: PixelFormat;
  readonly usage: readonly TextureUsage[];
  readonly mipmaps: boolean;
  readonly sampleCount: SampleCount;
}

/** RenderTarget 颜色附件纹理描述（G4b-2a）。 */
export interface WebGPUTargetColorTextureDescriptor {
  readonly label?: string;
  readonly width: number;
  readonly height: number;
  readonly format: PixelFormat;
  readonly mipmaps: boolean;
  readonly sampleCount: SampleCount;
}

/** RenderTarget 深度附件纹理描述（G4b-2a）。 */
export interface WebGPUTargetDepthTextureDescriptor {
  readonly label?: string;
  readonly width: number;
  readonly height: number;
  readonly format: DepthFormat;
  readonly sampleCount: SampleCount;
}

/**
 * WebGPU 资源 / 着色器 / 管线 / BindGroup 层（DOM-free，fake 可测）。
 *
 * 不实现 `GraphicsDevice`（无 beginFrame / draw / readPixels / RenderTarget）；G4b-2 的
 * `WebGPUDevice` 将复用本层并实现帧状态机与 Pass 编码。
 */
/** 取得 writeTexture 数据的字节视图（保留 ArrayBufferView 的 byteOffset / byteLength）。 */
function bytesOfBufferSource(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  const view = asByteView(data);
  if (view instanceof Uint8Array) return view;
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

/**
 * 把一次 `writeTexture` 的调用方数据按 ADR-0026 归一化为 WebGPU 物理上传：
 * 按写入区域翻转行序、镜像 origin.y，保留 bytesPerRow 行间距（padding 置 0）。
 */
function normalizeTextureUpload(
  sourceBytes: Uint8Array,
  layout: ResolvedTextureWriteLayout,
): NormalizedTextureUpload {
  const rowBytes = layout.width * layout.bytesPerPixel;
  const payloadBytes = new Uint8Array(layout.bytesPerRow * layout.height);
  for (let row = 0; row < layout.height; row += 1) {
    const targetRow = layout.height - 1 - row;
    const sourceStart = row * layout.bytesPerRow;
    payloadBytes.set(
      sourceBytes.subarray(sourceStart, sourceStart + rowBytes),
      targetRow * layout.bytesPerRow,
    );
  }
  return {
    mipLevel: layout.mipLevel,
    destinationOrigin: [
      layout.originX,
      layout.mipHeight - (layout.originY + layout.height),
      0,
    ],
    payload: payloadBytes,
    dataLayout: {
      offset: 0,
      bytesPerRow: layout.bytesPerRow,
      rowsPerImage: layout.height,
    },
    size: {
      width: layout.width,
      height: layout.height,
      depthOrArrayLayers: 1,
    },
  };
}

/** 把完整 mip0 逻辑影子（row0 = v=0）转换为 WebGPU 物理上传（整层翻转行序）。 */
function buildFullShadowUpload(
  width: number,
  height: number,
  format: PixelFormat,
  logicalShadow: Uint8Array,
): NormalizedTextureUpload {
  const bytesPerRow = width * formatBytesPerPixel(format);
  const payloadBytes = new Uint8Array(bytesPerRow * height);
  for (let row = 0; row < height; row += 1) {
    const targetRow = height - 1 - row;
    const sourceStart = row * bytesPerRow;
    payloadBytes.set(
      logicalShadow.subarray(sourceStart, sourceStart + bytesPerRow),
      targetRow * bytesPerRow,
    );
  }
  return {
    mipLevel: 0,
    destinationOrigin: [0, 0, 0],
    payload: payloadBytes,
    dataLayout: {
      offset: 0,
      bytesPerRow,
      rowsPerImage: height,
    },
    size: {
      width,
      height,
      depthOrArrayLayers: 1,
    },
  };
}

/** 把一次 mip0 写入合并进完整逻辑影子（源行 padding 不写入影子）。 */
function applyBaseShadowWrite(
  shadow: Uint8Array,
  textureWidth: number,
  layout: ResolvedTextureWriteLayout,
  sourceBytes: Uint8Array,
): void {
  const rowBytes = layout.width * layout.bytesPerPixel;
  for (let row = 0; row < layout.height; row += 1) {
    const sourceStart = row * layout.bytesPerRow;
    const destinationStart =
      ((layout.originY + row) * textureWidth + layout.originX) * layout.bytesPerPixel;
    shadow.set(sourceBytes.subarray(sourceStart, sourceStart + rowBytes), destinationStart);
  }
}

function pendingMipWriteOf(upload: NormalizedTextureUpload): PendingMipTextureWrite {
  return {
    mipLevel: upload.mipLevel,
    destinationOrigin: upload.destinationOrigin,
    payload: upload.payload,
    dataLayout: upload.dataLayout,
    size: upload.size,
  };
}

/** RenderTarget 颜色附件原生纹理描述符（create / resize / COW 重建共用单份定义）。 */
function buildTargetColorTextureNativeDescriptor(
  descriptor: WebGPUTargetColorTextureDescriptor,
): WebGPUTextureDescriptor {
  return {
    ...(descriptor.label === undefined ? {} : { label: `${descriptor.label}:color` }),
    size: { width: descriptor.width, height: descriptor.height, depthOrArrayLayers: 1 },
    format: pixelFormatToWebGPUFormat(descriptor.format),
    // RENDER_ATTACHMENT 用于渲染写入；TEXTURE_BINDING 用于 ADR-0018 采样；
    // COPY_SRC 为后续回读（G4b-2b）预留；COPY_DST 用于 writeTexture 上传。
    usage:
      WebGPUTextureUsage.RENDER_ATTACHMENT |
      WebGPUTextureUsage.TEXTURE_BINDING |
      WebGPUTextureUsage.COPY_SRC |
      WebGPUTextureUsage.COPY_DST,
    mipLevelCount: webgpuMipLevelCount(descriptor.width, descriptor.height, descriptor.mipmaps),
    sampleCount: descriptor.sampleCount,
    dimension: '2d',
  };
}

export class WebGPUResources {
  readonly caps: GraphicsCapabilities;
  readonly limits: GraphicsLimits;
  readonly featureLevel: FeatureLevel;

  private readonly device: WebGPUDeviceLike;
  private readonly resources = new Map<number, ResourceRecord>();
  private readonly storageBufferOffsetAlignment: number;
  private readonly maxStorageBufferBindingSize: number;
  /** 打开帧跟踪：仅在 WebGPUDevice.beginFrame → submit / abortFrame 之间为 true。 */
  private frameOpen = false;
  /** 当前打开帧中已被 draw（顶点 / 索引 / bind group）引用的 Buffer 句柄。 */
  private readonly frameUsedBuffers = new Set<BufferHandle>();
  /** 当前打开帧中已被 draw / BindGroup 解析 / RenderPass 附件引用的 Texture 句柄。 */
  private readonly frameUsedTextures = new Set<TextureHandle>();
  /** 帧内写时复制替换下来的旧原生 Buffer，在帧结束（submit / abort）后释放。 */
  private readonly retiredBuffers: WebGPUBuffer[] = [];
  /** 帧内写时复制替换下来的旧原生 Texture（带句柄归属），在帧结束（submit / abort）后释放。 */
  private readonly retiredTextures: {
    readonly handle: TextureHandle;
    readonly native: WebGPUTexture;
  }[] = [];
  /**
   * 内部 mipmap blit 缓存（懒创建；随 WebGPUResources 生命周期存活，不计入 resourceCount）。
   * 创建失败时不记录部分 / 失败对象，后续重试可重新创建。
   */
  private mipmapBlit: MipmapBlitCache | null = null;

  constructor(device: WebGPUDeviceLike, options: WebGPUResourcesOptions = {}) {
    const platformCaps = probeWebGPUPlatformCapabilities(device);
    const defaultCaps = resolveWebGPUDeviceCapabilities(platformCaps);
    const caps: GraphicsCapabilities = {
      ...defaultCaps,
      ...(options.caps ?? {}),
    };
    assertArgument(
      hasBaselineCapabilities(caps),
      'GraphicsCapabilities 不满足 L0 基线（uniformBuffer / instancing / nonPowerOfTwoMipmap）',
      'L0 是交付底线；设备不具备基线能力时不能创建',
    );
    this.caps = Object.freeze(caps);
    this.featureLevel = deriveFeatureLevel(this.caps);

    const platformLimits = probeWebGPUPlatformLimits(device);
    const defaultLimits = resolveWebGPUDeviceLimits(platformLimits);
    this.limits = Object.freeze({
      ...defaultLimits,
      ...(options.limits ?? {}),
    });

    this.device = device;
    this.storageBufferOffsetAlignment = readPositiveLimit(
      device.limits.minStorageBufferOffsetAlignment,
      WEBGPU_SPEC_LIMIT_DEFAULTS.minStorageBufferOffsetAlignment,
    );
    this.maxStorageBufferBindingSize = readPositiveLimit(
      device.limits.maxStorageBufferBindingSize,
      WEBGPU_SPEC_LIMIT_DEFAULTS.maxStorageBufferBindingSize,
    );
  }

  /** 当前未销毁的资源记录数（调试 / 测试辅助）。 */
  get resourceCount(): number {
    return this.resources.size;
  }

  /** 句柄是否仍在本资源表中存活（不校验 kind）。 */
  hasResource(handle: ResourceHandle | number): boolean {
    return this.resources.has(handle as number);
  }

  // ── 帧内写时复制跟踪（WebGPUDevice beginFrame / submit / abortFrame 调用） ──

  /** 打开一帧：清空上一帧的引用集合（上一帧的旧原生已在 endWriteTracking 释放）。 */
  beginWriteTracking(): void {
    this.frameOpen = true;
    this.frameUsedBuffers.clear();
    this.frameUsedTextures.clear();
  }

  /** 结束一帧（submit 成功或 abortFrame）：清理引用集合并释放被替换的旧原生 Buffer / Texture。 */
  endWriteTracking(): void {
    this.frameOpen = false;
    this.frameUsedBuffers.clear();
    this.frameUsedTextures.clear();
    this.releaseRetiredBuffers();
    this.releaseRetiredTextures();
  }

  private markBufferUsed(handle: BufferHandle): void {
    if (this.frameOpen) this.frameUsedBuffers.add(handle);
  }

  private markTextureUsed(handle: TextureHandle): void {
    if (this.frameOpen) this.frameUsedTextures.add(handle);
  }

  private releaseRetiredBuffers(): void {
    const retired = this.retiredBuffers.splice(0, this.retiredBuffers.length);
    for (const native of retired) {
      const destroyNative = native.destroy;
      if (typeof destroyNative !== 'function') continue;
      try {
        destroyNative.call(native);
      } catch {
        // 旧原生 Buffer 仅用于当前 / 先前已编码的帧，释放失败不覆盖主流程。
      }
    }
  }

  private releaseRetiredTextures(): void {
    const retired = this.retiredTextures.splice(0, this.retiredTextures.length);
    for (const entry of retired) {
      this.destroyNativeTextureBestEffort(entry.native);
    }
  }

  private destroyNativeBufferBestEffort(native: WebGPUBuffer): void {
    const destroyNative = native.destroy;
    if (typeof destroyNative !== 'function') return;
    try {
      destroyNative.call(native);
    } catch {
      // 写时复制失败回滚时的 best-effort 清理。
    }
  }

  private destroyNativeTextureBestEffort(native: WebGPUTexture): void {
    const destroyNative = native.destroy;
    if (typeof destroyNative !== 'function') return;
    try {
      destroyNative.call(native);
    } catch {
      // 写时复制失败回滚 / retire 释放时的 best-effort 清理。
    }
  }

  // ── 资源创建 ─────────────────────────────────────────

  createBuffer(desc: BufferDesc): BufferHandle {
    assertPositiveInteger(desc.size, 'Buffer.size');
    assertUsageList(desc.usage, BUFFER_USAGES, 'Buffer');
    assertArgument(
      desc.size <= this.limits.maxBufferSize,
      `Buffer 大小 ${desc.size} 超过上限 ${this.limits.maxBufferSize}`,
      '拆分 Buffer 或降低大小',
    );
    const descriptor: WebGPUBufferDescriptor = {
      ...(desc.label === undefined ? {} : { label: desc.label }),
      size: desc.size,
      usage: bufferUsageFlags(desc.usage),
    };
    const native = this.invokeDevice('createBuffer', () => this.device.createBuffer(descriptor));
    return this.allocate({
      kind: 'buffer',
      native,
      size: desc.size,
      usage: [...desc.usage],
      uploadSize: Math.ceil(desc.size / 4) * 4,
      shadow: null,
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
    assertSampleCountCapability(this.caps, resolved.sampleCount, 'Texture');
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
    if (resolved.sampleCount !== 1) {
      // WebGPU 规范只允许 sampleCount 1 或 4；引擎的 2x 在 WebGPU 后端不可用。
      if (resolved.sampleCount !== 4) {
        throw new EngineError(
          'CAPABILITY_UNAVAILABLE',
          `WebGPU 纹理仅支持 sampleCount 1 或 4，收到 ${resolved.sampleCount}`,
          {
            details: { requested: resolved.sampleCount },
            hint: 'WebGPU 规范合法值只有 1 与 4；使用 sampleCount: 1 或 4',
          },
        );
      }
      assertArgument(
        !resolved.mipmaps,
        'WebGPU 多重采样纹理要求 mipLevelCount 为 1（mipmaps 必须为 false）',
        '多重采样纹理不生成 mip 链；关闭 mipmaps 或改用 sampleCount: 1',
      );
      assertArgument(
        !usage.includes('storage'),
        'WebGPU 多重采样纹理不能声明 storage 用途',
        'MSAA 与 storage 纹理不兼容；使用 sampleCount: 1 的 storage 纹理',
      );
      assertArgument(
        usage.includes('render-target'),
        'WebGPU 多重采样纹理的 usage 必须包含 render-target',
        'WebGPU 规范要求 sampleCount > 1 的纹理用作 RENDER_ATTACHMENT；在 usage 中加入 render-target',
      );
    }

    const descriptor: WebGPUTextureDescriptor = {
      ...(desc.label === undefined ? {} : { label: desc.label }),
      size: { width: resolved.width, height: resolved.height, depthOrArrayLayers: 1 },
      format: pixelFormatToWebGPUFormat(resolved.colorFormat),
      // mip 链生成需要把 mip 1..N-1 作为渲染附件写入，并把源 mip 作为采样纹理绑定；
      // 这两个内部 usage 位不改变引擎可见 usage / getTextureInfo().usage。
      usage:
        textureUsageFlags(usage) |
        (resolved.mipmaps
          ? WebGPUTextureUsage.RENDER_ATTACHMENT | WebGPUTextureUsage.TEXTURE_BINDING
          : 0),
      mipLevelCount: webgpuMipLevelCount(resolved.width, resolved.height, resolved.mipmaps),
      sampleCount: resolved.sampleCount,
      dimension: '2d',
    };
    const native = this.invokeDevice('createTexture', () => this.device.createTexture(descriptor));
    return this.allocate({
      kind: 'texture',
      native,
      width: resolved.width,
      height: resolved.height,
      format: resolved.colorFormat,
      usage: [...usage],
      mipmaps: resolved.mipmaps,
      sampleCount: resolved.sampleCount,
      ...(desc.label === undefined ? {} : { label: desc.label }),
      view: null,
      nativeDescriptor: descriptor,
      renderTargetOwned: false,
      shadow: null,
      mipGenerationBase: null,
      mipWriteReplay: [],
    }) as TextureHandle;
  }

  /**
   * 取得（或懒创建并缓存）纹理的默认 `WebGPUTextureView`。
   *
   * WebGPU BindGroup 的纹理资源必须是 texture view；默认 view 由
   * `GPUTexture.createView()` 创建（边界句柄上的可选方法）。多次绑定复用同一 view；
   * 纹理 destroy 后缓存清空且句柄失效（`NOT_FOUND`）。
   */
  getTextureView(handle: TextureHandle): WebGPUTextureView {
    const texture = this.getResource(handle, 'texture');
    if (texture.view !== null) {
      this.markTextureUsed(handle);
      return texture.view;
    }
    const native = texture.native;
    const createView = native.createView;
    if (typeof createView !== 'function') {
      throw new EngineError(
        'INTERNAL',
        `WebGPU Texture 句柄缺少 createView()，无法为纹理 ${handle} 创建默认视图`,
        {
          hint: '适配器必须把真实 GPUTexture.createView() 桥接到 WebGPU 句柄对象的 createView 方法上',
        },
      );
    }
    const view = this.invokeDevice('Texture.createView', () => createView.call(native));
    texture.view = view;
    this.markTextureUsed(handle);
    return view;
  }

  createSampler(desc: SamplerDesc): SamplerHandle {
    const resolved = resolveSamplerDesc(desc, this.limits);
    if (resolved.anisotropy > 1 && resolved.filter !== 'linear') {
      // WebGPU 规范：maxAnisotropy > 1 时 magFilter / minFilter / mipmapFilter 必须都为 linear。
      throw new EngineError(
        'INVALID_ARGUMENT',
        `WebGPU sampler 开启各向异性（anisotropy=${resolved.anisotropy}）时 filter 必须为 linear，收到 ${resolved.filter}`,
        {
          details: { filter: resolved.filter, anisotropy: resolved.anisotropy },
          hint: 'WebGPU 规范要求 maxAnisotropy > 1 时三个 filter 均为 linear；改用 filter: "linear" 或 anisotropy: 1',
        },
      );
    }
    const filter = filterModeToWebGPU(resolved.filter);
    const wrap = wrapModeToWebGPU(resolved.wrap);
    const descriptor: WebGPUSamplerDescriptor = {
      ...(desc.label === undefined ? {} : { label: desc.label }),
      addressModeU: wrap,
      addressModeV: wrap,
      addressModeW: wrap,
      magFilter: filter,
      minFilter: filter,
      mipmapFilter: filter,
      maxAnisotropy: resolved.anisotropy,
    };
    const native = this.invokeDevice('createSampler', () => this.device.createSampler(descriptor));
    return this.allocate({ kind: 'sampler', native }) as SamplerHandle;
  }

  createShader(desc: ShaderDesc): ShaderHandle {
    assertArgument(
      SHADER_STAGES.includes(desc.stage),
      `不支持的 Shader.stage: ${String(desc.stage)}`,
      `可用阶段：${SHADER_STAGES.join(' / ')}`,
    );
    if (desc.stage === 'compute' && !this.caps.compute) {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        'Shader.stage = compute，但当前设备不支持 compute',
        {
          details: { required: 'compute' },
          hint: 'compute 属于 L2（caps.compute）；降级为无 compute 路径或使用支持该能力的设备',
        },
      );
    }
    if (!this.caps.shaderLanguage.includes(desc.language)) {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `当前设备不支持着色器语言 ${String(desc.language)}`,
        {
          details: { requested: desc.language, supported: [...this.caps.shaderLanguage] },
          hint: 'WebGPU 只执行 WGSL（caps.shaderLanguage 仅含 wgsl）；使用 WGSL 源，禁止运行期转译',
        },
      );
    }
    if (desc.language !== 'wgsl') {
      // WebGPU 路径只接受 WGSL；绝不运行期把 GLSL 转译为 WGSL（ADR-0008）。
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `WebGPU 只接受 WGSL 着色器，收到 ${String(desc.language)}`,
        {
          details: { requested: desc.language },
          hint: 'WGSL 是唯一事实来源；GLSL ES 3.00 变体不携带进 WebGPU 路径，也不得运行期转译',
        },
      );
    }
    assertArgument(
      typeof desc.code === 'string' && desc.code.trim().length > 0,
      'Shader.code 不能为空',
      '传入 WGSL 源码（ADR-0008：WGSL 是唯一事实来源）',
    );
    assertArgument(
      typeof desc.entryPoint === 'string' && desc.entryPoint.trim().length > 0,
      'WGSL Shader.entryPoint 必须是非空字符串',
      '显式提供该 stage 的入口点名称（例如 "vs_main" / "fs_main"），避免多入口歧义',
    );
    let bindings: ShaderBindingMeta | null = null;
    if (desc.bindings !== undefined) {
      assertShaderBindingMeta(desc.bindings);
      for (const texture of desc.bindings.textures) {
        assertShaderTextureKindSupported(texture.kind, this.caps);
      }
      bindings = cloneShaderBindingMeta(desc.bindings);
    }
    const entryPoint = desc.entryPoint as string;
    const descriptor: WebGPUShaderModuleDescriptor = {
      ...(desc.label === undefined ? {} : { label: desc.label }),
      code: desc.code,
    };
    const native = this.invokeDevice('createShaderModule', () =>
      this.device.createShaderModule(descriptor),
    );
    return this.allocate({
      kind: 'shader',
      native,
      stage: desc.stage,
      language: 'wgsl',
      entryPoint,
      bindings,
    }) as ShaderHandle;
  }

  createBindGroupLayout(desc: BindGroupLayoutDesc): BindGroupLayoutHandle {
    // 条目校验与 compute / storage 能力门控与 Null / WebGL2 共用同一份实现。
    const entries = buildBindGroupLayoutEntries(desc, this.caps);
    const webgpuEntries: WebGPUBindGroupLayoutEntry[] = [];
    for (const entry of entries.values()) {
      const visibility = shaderStageFlags(entry.visibility);
      switch (entry.kind) {
        case 'uniform-buffer':
          webgpuEntries.push({
            binding: entry.binding,
            visibility,
            buffer: { type: 'uniform' },
          });
          break;
        case 'storage-buffer':
          // 引擎 BindGroupLayoutEntry 没有 readOnly 字段：默认 read-write storage。
          webgpuEntries.push({
            binding: entry.binding,
            visibility,
            buffer: { type: 'storage' },
          });
          break;
        case 'sampler':
          // 引擎未区分 filtering / non-filtering / comparison；默认按可过滤采样器声明。
          webgpuEntries.push({
            binding: entry.binding,
            visibility,
            sampler: { type: 'filtering' },
          });
          break;
        case 'texture':
          // 引擎未建模 sampleType（深度采样）与 viewDimension；默认 2D float 采样纹理。
          webgpuEntries.push({
            binding: entry.binding,
            visibility,
            texture: { sampleType: 'float', viewDimension: '2d' },
          });
          break;
        case 'storage-texture':
          // 引擎未建模 storage texture 格式与访问模式；默认写-only、RGBA8、2D。
          webgpuEntries.push({
            binding: entry.binding,
            visibility,
            storageTexture: {
              access: 'write-only',
              format: 'rgba8unorm',
              viewDimension: '2d',
            },
          });
          break;
        default:
          assertKnownUsage('BindGroupLayoutEntryKind', entry.kind);
      }
    }
    const descriptor: WebGPUBindGroupLayoutDescriptor = {
      ...(desc.label === undefined ? {} : { label: desc.label }),
      entries: webgpuEntries,
    };
    const native = this.invokeDevice('createBindGroupLayout', () =>
      this.device.createBindGroupLayout(descriptor),
    );
    return this.allocate({ kind: 'bind-group-layout', native, entries }) as BindGroupLayoutHandle;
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
    assertArgument(
      vertexShader.language === fragmentShader.language,
      `RenderPipeline 两阶段语言不一致：vertexShader 为 ${vertexShader.language}，fragmentShader 为 ${fragmentShader.language}`,
      '同一管线的两个阶段必须使用同一语言的着色器变体（不得 WGSL 与 GLSL 混用）',
    );
    if (vertexShader.language !== 'wgsl') {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `WebGPU 后端只支持 wgsl 管线，收到 ${vertexShader.language}`,
        { hint: 'WebGPU 只执行 WGSL（ADR-0008）；不得在运行期转译 GLSL 变体' },
      );
    }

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
    const nativeLayouts: WebGPUBindGroupLayout[] = [];
    for (const layoutHandle of layoutHandles) {
      const layout = this.getResource(layoutHandle, 'bind-group-layout');
      nativeLayouts.push(layout.native);
    }
    const options = resolvePipelineOptions(desc, this.caps);
    if (options.sampleCount !== 1 && options.sampleCount !== 4) {
      throw new EngineError(
        'CAPABILITY_UNAVAILABLE',
        `WebGPU 管线仅支持 sampleCount 1 或 4，收到 ${options.sampleCount}`,
        {
          details: { requested: options.sampleCount },
          hint: 'WebGPU 规范合法采样数只有 1 与 4；使用 sampleCount: 1 或 4',
        },
      );
    }

    const pipelineLayoutDescriptor: WebGPUPipelineLayoutDescriptor = {
      ...(desc.label === undefined ? {} : { label: `${desc.label}:layout` }),
      bindGroupLayouts: nativeLayouts,
    };
    const pipelineLayout = this.invokeDevice('createPipelineLayout', () =>
      this.device.createPipelineLayout(pipelineLayoutDescriptor),
    );

    // WebGPU vertex.buffers 的下标即槽位；引擎 slot 可稀疏，空缺用 null 占位
    // （规范 GPUVertexState.buffers 为 sequence<GPUVertexBufferLayout?>）。
    const buffers: (WebGPUVertexBufferLayout | null)[] = [];
    for (const layout of vertexBuffers) {
      while (buffers.length <= layout.slot) {
        buffers.push(null);
      }
      buffers[layout.slot] = {
        arrayStride: layout.arrayStride,
        stepMode: layout.stepMode,
        attributes: layout.attributes.map((attribute) => ({
          format: vertexFormatToWebGPUFormat(attribute.format),
          offset: attribute.offset,
          shaderLocation: attribute.shaderLocation,
        })),
      };
    }

    const blend = blendModeToWebGPU(options.blend);
    const colorTarget = {
      format: pixelFormatToWebGPUFormat(options.colorFormat),
      ...(blend === undefined ? {} : { blend }),
    };
    const fragment: WebGPUFragmentState = {
      module: fragmentShader.native,
      entryPoint: fragmentShader.entryPoint,
      targets: [colorTarget],
    };

    let depthStencil: WebGPUDepthStencilState | undefined;
    if (options.depthFormat !== null) {
      // ADR-0019 §3：WebGL2 depthTest=false 时关闭 DEPTH_TEST，不测试也不写深度；
      // WebGPU 没有独立的 depth test 开关，用 depthCompare='always' + 关闭写入对齐。
      depthStencil = {
        format: depthFormatToWebGPUFormat(options.depthFormat),
        depthWriteEnabled: options.depthTest && options.depthWrite,
        depthCompare: options.depthTest ? 'less' : 'always',
      };
    }

    const descriptor: WebGPURenderPipelineDescriptor = {
      ...(desc.label === undefined ? {} : { label: desc.label }),
      layout: pipelineLayout,
      vertex: {
        module: vertexShader.native,
        entryPoint: vertexShader.entryPoint,
        buffers,
      },
      primitive: {
        topology: primitiveTopologyToWebGPU(options.primitive),
        // ADR-0019 §3：正面绕序固定为 CCW。
        frontFace: 'ccw',
        cullMode: cullModeToWebGPU(options.cullMode),
      },
      ...(depthStencil === undefined ? {} : { depthStencil }),
      multisample: { count: options.sampleCount },
      fragment,
    };

    const native = this.invokeDevice('createRenderPipeline', () => {
      const created = this.device.createRenderPipeline(descriptor);
      const thenable = created as unknown as { readonly then?: unknown } | null | undefined;
      if (
        thenable !== null &&
        thenable !== undefined &&
        typeof thenable.then === 'function'
      ) {
        throw new EngineError(
          'CAPABILITY_UNAVAILABLE',
          'WebGPU 设备返回了异步管线 Promise，当前同步资源层无法使用',
          {
            hint: '适配器必须提供同步 createRenderPipeline；异步管线编译（caps.asyncPipelineCompile）留待后续切片',
          },
        );
      }
      return created;
    });

    return this.allocate({
      kind: 'pipeline',
      native,
      pipelineLayout,
      bindGroupLayouts: [...layoutHandles],
      vertexBuffers,
      options,
    }) as PipelineHandle;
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

    const records = new Map<number, BindGroupEntryRecord>();
    const webgpuEntries: WebGPUBindGroupEntry[] = [];
    const builtSignature: unknown[] = [];
    for (const entry of byBinding.values()) {
      const layoutEntry = layout.entries.get(entry.binding);
      assertArgument(
        layoutEntry !== undefined,
        `BindGroup 的 binding ${entry.binding} 不在 layout 中`,
        'entries 必须与 layout 的 binding 一一对应',
      );
      const resolved = this.resolveBindGroupEntry(layoutEntry, entry);
      records.set(entry.binding, resolved.record);
      webgpuEntries.push({ binding: entry.binding, resource: resolved.resource });
      builtSignature.push(resolved.signature);
    }

    const descriptor: WebGPUBindGroupDescriptor = {
      ...(desc.label === undefined ? {} : { label: desc.label }),
      layout: layout.native,
      entries: webgpuEntries,
    };
    const native = this.invokeDevice('createBindGroup', () =>
      this.device.createBindGroup(descriptor),
    );
    return this.allocate({
      kind: 'bind-group',
      native,
      nativeLayout: layout.native,
      layout: desc.layout,
      entries: records,
      builtSignature,
      ...(desc.label === undefined ? {} : { label: desc.label }),
    }) as BindGroupHandle;
  }

  // ── 队列上传 ─────────────────────────────────────────

  writeBuffer(
    handle: BufferHandle,
    data: ArrayBuffer | ArrayBufferView,
    offsetBytes = 0,
  ): void {
    const buffer = this.getResource(handle, 'buffer');
    assertNonNegativeInteger(offsetBytes, 'writeBuffer.offsetBytes');
    const byteLength = assertUploadData(data, 'writeBuffer.data');
    assertArgument(
      offsetBytes + byteLength <= buffer.size,
      `writeBuffer 越界：offset ${offsetBytes} + ${byteLength} 字节超过 buffer.size ${buffer.size}`,
      '缩小写入范围或创建更大的 Buffer',
    );
    // WebGPU queue.writeBuffer 规范要求：bufferOffset 与 contentsSize 均为 4 的倍数。
    assertArgument(
      offsetBytes % 4 === 0,
      `writeBuffer.offsetBytes ${offsetBytes} 未按 WebGPU 4 字节对齐`,
      'WebGPU queue.writeBuffer 要求 bufferOffset 为 4 的倍数；按 4 字节边界写入',
    );
    assertArgument(
      byteLength % 4 === 0,
      `writeBuffer.data 字节数 ${byteLength} 不是 WebGPU 要求的 4 的倍数`,
      'WebGPU queue.writeBuffer 要求写入字节数为 4 的倍数；补齐数据或整块写入',
    );
    if (this.frameOpen && byteLength > 0 && this.frameUsedBuffers.has(handle)) {
      this.writeBufferWithCopyOnWrite(buffer, bytesOfBufferSource(data), offsetBytes);
      return;
    }
    const payload: WebGPUBufferSource = data;
    this.invokeDeviceVoid('queue.writeBuffer', () => {
      this.device.queue.writeBuffer(buffer.native, offsetBytes, payload);
    });
    if (byteLength > 0) this.applyShadowWrite(buffer, bytesOfBufferSource(data), offsetBytes);
  }

  /**
   * 帧内写时复制（ADR-0026）：为已被 draw 引用的 Buffer 分配同尺寸 / 同 usage 的新原生
   * Buffer，上传「旧影子 + 本次写入」的完整内容并替换记录；先前已编码的 draw 保留旧
   * 原生 Buffer，后续 draw 通过 resolveBindGroupForDraw / getBufferInfo 取到新原生。
   */
  private writeBufferWithCopyOnWrite(
    buffer: BufferResource,
    bytes: Uint8Array,
    offsetBytes: number,
  ): void {
    const nextShadow = new Uint8Array(buffer.uploadSize);
    if (buffer.shadow !== null) nextShadow.set(buffer.shadow);
    nextShadow.set(bytes, offsetBytes);
    const descriptor: WebGPUBufferDescriptor = {
      size: buffer.uploadSize,
      usage: bufferUsageFlags(buffer.usage),
    };
    const native = this.invokeDevice('createBuffer', () => this.device.createBuffer(descriptor));
    try {
      const payload: WebGPUBufferSource = nextShadow;
      this.invokeDeviceVoid('queue.writeBuffer', () => {
        this.device.queue.writeBuffer(native, 0, payload);
      });
    } catch (error) {
      this.destroyNativeBufferBestEffort(native);
      throw error;
    }
    const previous = buffer.native;
    buffer.native = native;
    buffer.shadow = nextShadow;
    this.retiredBuffers.push(previous);
  }

  private applyShadowWrite(buffer: BufferResource, bytes: Uint8Array, offsetBytes: number): void {
    if (buffer.shadow === null) buffer.shadow = new Uint8Array(buffer.uploadSize);
    buffer.shadow.set(bytes, offsetBytes);
  }

  writeTexture(
    handle: TextureHandle,
    data: ArrayBuffer | ArrayBufferView,
    options: TextureWriteOptions = {},
  ): void {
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
    // 与 WebGL2 generateMipmap 同一触发语义：只有完整 mip0 上传才生成 mip 链。
    const isFullMip0Upload =
      layout.mipLevel === 0 &&
      layout.originX === 0 &&
      layout.originY === 0 &&
      layout.width === layout.mipWidth &&
      layout.height === layout.mipHeight;
    const sourceBytes = bytesOfBufferSource(data);
    const textureUsedThisFrame = this.frameOpen && this.frameUsedTextures.has(handle);
    if (textureUsedThisFrame && texture.renderTargetOwned) {
      throw new EngineError(
        'INVALID_STATE',
        `RenderTarget 自有颜色纹理（句柄 ${handle}）在本帧已被使用后不能再次 writeTexture`,
        {
          details: { handle, operation: 'writeTexture.copyOnWrite' },
          hint: 'WebGPU 帧内写时复制无法从 CPU 影子还原 RenderTarget 的 GPU 渲染内容；请在 beginFrame 之前写入，或使用独立 createTexture 纹理上传 / 采样，避免在同一帧内对已作为附件或采样使用的 colorTexture 再写入',
        },
      );
    }
    // ADR-0026：引擎 writeTexture 数据第 0 行 = v=0（WebGL2 物理布局）；WebGPU 物理
    // 第 0 行在顶部，这里按写入区域翻转行序并镜像 origin.y，使引擎层数据→v 的映射与
    // WebGL2 一致（配合 SpriteBatch WGSL 变体的 v'=1-v 与 clip.y 翻转）。
    const upload = normalizeTextureUpload(sourceBytes, layout);

    if (textureUsedThisFrame) {
      this.writeTextureWithCopyOnWrite(
        handle,
        texture,
        layout,
        sourceBytes,
        upload,
        isFullMip0Upload,
      );
      return;
    }

    // 未打开帧、或本帧尚未被任何 BindGroup / draw / RenderPass 引用的纹理：直接写入当前
    // 原生纹理（+ 按需 mip 生成），与既有调用序列一致。
    const destination: WebGPUTextureCopyDestination = {
      texture: texture.native,
      mipLevel: upload.mipLevel,
      origin: upload.destinationOrigin,
    };
    // WebGPU writeTexture 无 bytesPerRow / offset 的 256 字节对齐要求（与
    // copyBufferToTexture 不同）；共享布局已保证整像素行步进与数据长度。
    const payload: WebGPUBufferSource = upload.payload;
    this.invokeDeviceVoid('queue.writeTexture', () => {
      this.device.queue.writeTexture(destination, payload, upload.dataLayout, upload.size);
    });

    if (texture.renderTargetOwned) {
      // RenderTarget 颜色纹理内容可能来自 GPU 渲染，不维护 CPU 影子，也不支持帧内 COW。
      if (texture.mipmaps && isFullMip0Upload) {
        this.generateMipmaps(texture);
      }
      return;
    }

    if (layout.mipLevel === 0) {
      if (texture.shadow !== null && texture.mipGenerationBase === texture.shadow) {
        // 保留 mip 生成时的 mip0 快照：之后的部分写入让 mip 链相对当前 mip0 变旧，
        // COW 重放需要旧快照来精确还原 mip 链（与 WebGL2 generateMipmap 语义一致）。
        texture.shadow = new Uint8Array(texture.shadow);
      }
      if (texture.shadow === null) {
        texture.shadow = new Uint8Array(texture.width * texture.height * layout.bytesPerPixel);
      }
      applyBaseShadowWrite(texture.shadow, texture.width, layout, sourceBytes);
    } else {
      texture.mipWriteReplay = [...texture.mipWriteReplay, pendingMipWriteOf(upload)];
    }

    if (texture.mipmaps && isFullMip0Upload) {
      this.generateMipmaps(texture);
      // 仅生成成功后提交 mip 状态：失败时保留旧的 generation 快照（mip 链可能不完整，
      // 与既有失败语义一致：mip0 已上传、错误抛给调用方）。
      texture.mipGenerationBase = texture.shadow;
      texture.mipWriteReplay = [];
    }
  }

  /**
   * 帧内写时复制（ADR-0026）：纹理在本帧已被引用后再次 writeTexture 时，创建同描述符
   * 的新原生纹理，按 CPU 影子重放完整内容（含 mip 链 / 显式 mip 写入）并替换记录；
   * 先前已编码的 draw 继续引用旧原生纹理，后续 draw / BindGroup 解析使用新原生。
   * 旧原生纹理在帧结束（submit / abortFrame）后销毁。
   */
  private writeTextureWithCopyOnWrite(
    handle: TextureHandle,
    texture: TextureResource,
    layout: ResolvedTextureWriteLayout,
    sourceBytes: Uint8Array,
    upload: NormalizedTextureUpload,
    isFullMip0Upload: boolean,
  ): void {
    const descriptor = texture.nativeDescriptor;
    if (descriptor === null) {
      throw new EngineError(
        'INTERNAL',
        'WebGPU Texture 缺少原生描述符，无法执行帧内写时复制',
        {
          details: { operation: 'writeTexture.copyOnWrite', stage: 'nativeDescriptor' },
          hint: '纹理记录必须保存创建时的原生描述符；检查资源层创建 / resize 流程',
        },
      );
    }
    const bytesPerPixel = layout.bytesPerPixel;
    let nextShadow = texture.shadow;
    if (layout.mipLevel === 0) {
      const byteSize = texture.width * texture.height * bytesPerPixel;
      const base =
        texture.shadow !== null && texture.shadow.length === byteSize
          ? texture.shadow
          : new Uint8Array(byteSize);
      nextShadow = new Uint8Array(base);
      applyBaseShadowWrite(nextShadow, texture.width, layout, sourceBytes);
    }
    const triggersGeneration = texture.mipmaps && isFullMip0Upload;
    const nextMipWriteReplay: readonly PendingMipTextureWrite[] = triggersGeneration
      ? []
      : layout.mipLevel > 0
        ? [...texture.mipWriteReplay, pendingMipWriteOf(upload)]
        : texture.mipWriteReplay;

    const newNative = this.invokeDevice('createTexture', () =>
      this.device.createTexture({ ...descriptor }),
    );
    try {
      this.replayTextureContentToNative(texture, newNative, {
        nextShadow,
        nextMipWriteReplay,
        triggersGeneration,
        baseChanged: layout.mipLevel === 0,
      });
    } catch (error) {
      // 创建 / 重放 / mip 生成任一阶段失败：销毁新原生纹理，旧原生与 shadow 保持不变。
      this.destroyNativeTextureBestEffort(newNative);
      throw error;
    }

    const previous = texture.native;
    texture.native = newNative;
    texture.view = null;
    texture.shadow = nextShadow;
    texture.mipWriteReplay = nextMipWriteReplay;
    if (triggersGeneration) {
      texture.mipGenerationBase = nextShadow;
    }
    this.retiredTextures.push({ handle, native: previous });
  }

  /** 把一个纹理的完整逻辑内容（含 mip 生成状态）重放到新原生纹理。 */
  private replayTextureContentToNative(
    texture: TextureResource,
    native: WebGPUTexture,
    state: {
      readonly nextShadow: Uint8Array | null;
      readonly nextMipWriteReplay: readonly PendingMipTextureWrite[];
      readonly triggersGeneration: boolean;
      readonly baseChanged: boolean;
    },
  ): void {
    const uploadFullMip0Shadow = (shadow: Uint8Array): void => {
      const upload = buildFullShadowUpload(texture.width, texture.height, texture.format, shadow);
      const destination: WebGPUTextureCopyDestination = {
        texture: native,
        mipLevel: upload.mipLevel,
        origin: upload.destinationOrigin,
      };
      const payload: WebGPUBufferSource = upload.payload;
      this.invokeDeviceVoid('queue.writeTexture', () => {
        this.device.queue.writeTexture(destination, payload, upload.dataLayout, upload.size);
      });
    };

    if (state.triggersGeneration) {
      if (state.nextShadow !== null) uploadFullMip0Shadow(state.nextShadow);
      this.generateMipmaps(texture, native);
    } else if (texture.mipGenerationBase !== null) {
      const generationBase = texture.mipGenerationBase;
      uploadFullMip0Shadow(generationBase);
      this.generateMipmaps(texture, native);
      // 若之后又发生过 mip0 部分写入（或当前 shadow 与生成快照不同），把当前 mip0
      // 覆盖回生成后的纹理：mip 链保持旧快照生成的结果，mip0 为最新内容。
      const shadowMatchesGeneration =
        !state.baseChanged && texture.shadow === generationBase;
      if (!shadowMatchesGeneration && state.nextShadow !== null) {
        uploadFullMip0Shadow(state.nextShadow);
      }
    } else if (state.nextShadow !== null) {
      uploadFullMip0Shadow(state.nextShadow);
    }

    for (const pending of state.nextMipWriteReplay) {
      const destination: WebGPUTextureCopyDestination = {
        texture: native,
        mipLevel: pending.mipLevel,
        origin: pending.destinationOrigin,
      };
      const payload: WebGPUBufferSource = pending.payload;
      this.invokeDeviceVoid('queue.writeTexture', () => {
        this.device.queue.writeTexture(destination, payload, pending.dataLayout, pending.size);
      });
    }
  }

  // ── 内部 mipmap 生成（P1 切片） ──────────────────────

  private ensureMipmapBlitCache(): MipmapBlitCache {
    if (this.mipmapBlit !== null) {
      return this.mipmapBlit;
    }
    // 共享对象全部成功后才写入缓存；失败时丢弃已创建的部分对象（原生对象无 destroy）。
    const shaderModule = this.invokeMipmapStageHandle('createShaderModule', () =>
      this.device.createShaderModule(buildMipmapBlitShaderModuleDescriptor()),
    );
    const bindGroupLayout = this.invokeMipmapStageHandle('createBindGroupLayout', () =>
      this.device.createBindGroupLayout(buildMipmapBlitBindGroupLayoutDescriptor()),
    );
    const pipelineLayout = this.invokeMipmapStageHandle('createPipelineLayout', () =>
      this.device.createPipelineLayout(buildMipmapBlitPipelineLayoutDescriptor(bindGroupLayout)),
    );
    const sampler = this.invokeMipmapStageHandle('createSampler', () =>
      this.device.createSampler(buildMipmapBlitSamplerDescriptor()),
    );
    const cache: MipmapBlitCache = {
      shaderModule,
      bindGroupLayout,
      pipelineLayout,
      sampler,
      pipelines: new Map<PixelFormat, WebGPURenderPipeline>(),
    };
    this.mipmapBlit = cache;
    return cache;
  }

  private ensureMipmapBlitPipeline(
    cache: MipmapBlitCache,
    format: PixelFormat,
  ): WebGPURenderPipeline {
    const existing = cache.pipelines.get(format);
    if (existing !== undefined) {
      return existing;
    }
    const created = this.invokeMipmapStageHandle('createRenderPipeline', () =>
      this.device.createRenderPipeline(
        buildMipmapBlitRenderPipelineDescriptor({
          module: cache.shaderModule,
          layout: cache.pipelineLayout,
          format,
          label: `${MIPMAP_BLIT_SHADER_LABEL}:${pixelFormatToWebGPUFormat(format)}`,
        }),
      ),
    );
    const thenable = created as unknown as { readonly then?: unknown };
    if (typeof thenable.then === 'function') {
      throw new EngineError(
        'INTERNAL',
        'WebGPU mipmap 生成 createRenderPipeline 返回了异步 Promise，当前同步路径无法使用',
        {
          details: { operation: 'mipmap.generate', stage: 'createRenderPipeline' },
          hint: '内部 blit 管线要求同步 createRenderPipeline；检查适配器是否把异步管线方法误接到 createRenderPipeline',
        },
      );
    }
    // 仅缓存成功的管线；失败对象不会被记录，重试会重新创建。
    cache.pipelines.set(format, created);
    return created;
  }

  /**
   * 把纹理 mip 0 逐级 blit 到 mip 1..N-1。
   *
   * mip0 已由 `queue.writeTexture` 入队；这里创建独立 CommandEncoder（不改动帧状态 /
   * pending encoder），所有 mip 级渲染通道放在同一 encoder 中，一次 finish + submit。
   * 帧内 COW 重放时传入新原生纹理，生成结果写入新原生（旧原生保持旧 mip 链）。
   */
  private generateMipmaps(
    texture: TextureResource,
    native: WebGPUTexture = texture.native,
  ): void {
    const levels = webgpuMipLevelCount(texture.width, texture.height, true);
    if (levels <= 1) {
      return;
    }
    const cache = this.ensureMipmapBlitCache();
    const pipeline = this.ensureMipmapBlitPipeline(cache, texture.format);
    const createView = native.createView;
    const baseLabel =
      texture.label === undefined
        ? MIPMAP_BLIT_SHADER_LABEL
        : `${texture.label}:mipmap-blit`;
    if (typeof createView !== 'function') {
      throw new EngineError(
        'INTERNAL',
        `WebGPU mipmap 生成 createView 失败：纹理缺少 createView()`,
        {
          details: { operation: 'mipmap.generate', stage: 'createView' },
          hint: '适配器必须把真实 GPUTexture.createView() 桥接到 WebGPU 纹理句柄的 createView 方法上',
        },
      );
    }
    const encoder = this.invokeMipmapStageHandle('createCommandEncoder', () =>
      this.device.createCommandEncoder({ label: `${baseLabel}:encoder` }),
    );
    let openPass: WebGPURenderPassEncoder | null = null;
    try {
      for (let level = 0; level < levels - 1; level += 1) {
        const sourceView = this.invokeMipmapStageHandle('createView', () =>
          createView.call(native, buildMipmapBlitViewDescriptor(level, `${baseLabel}:view:${level}`)),
        );
        const targetView = this.invokeMipmapStageHandle('createView', () =>
          createView.call(
            native,
            buildMipmapBlitViewDescriptor(level + 1, `${baseLabel}:view:${level + 1}`),
          ),
        );
        const bindGroup = this.invokeMipmapStageHandle('createBindGroup', () =>
          this.device.createBindGroup(
            buildMipmapBlitBindGroupDescriptor({
              label: `${baseLabel}:bind-group:${level}`,
              layout: cache.bindGroupLayout,
              sourceView,
              sampler: cache.sampler,
            }),
          ),
        );
        const pass = this.invokeMipmapStageHandle('beginRenderPass', () =>
          encoder.beginRenderPass(
            buildMipmapBlitRenderPassDescriptor({
              targetView,
              label: `${baseLabel}:${level}->${level + 1}`,
            }),
          ),
        );
        openPass = pass;
        this.invokeMipmapStage('setPipeline', () => pass.setPipeline(pipeline));
        this.invokeMipmapStage('setBindGroup', () => pass.setBindGroup(0, bindGroup));
        this.invokeMipmapStage('draw', () => pass.draw(3, 1, 0, 0));
        this.invokeMipmapStage('pass.end', () => pass.end());
        openPass = null;
      }
      const commandBuffer = this.invokeMipmapStageHandle('finish', () => encoder.finish());
      this.invokeMipmapStage('submit', () => this.device.queue.submit([commandBuffer]));
    } catch (error) {
      if (openPass !== null) {
        try {
          openPass.end();
        } catch {
          // 清理已打开的 Pass 失败不覆盖原始错误；encoder 随后丢弃，不 submit。
        }
      }
      throw error;
    }
  }

  /** 内部 mipmap 阶段调用：非 EngineError 包装 INTERNAL 并保留 cause / operation / stage。 */
  private invokeMipmapStage<T>(stage: string, action: () => T): T {
    try {
      return action();
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('INTERNAL', `WebGPU mipmap 生成 ${stage} 调用失败`, {
        cause: error,
        details: { operation: 'mipmap.generate', stage },
        hint: '确认 WebGPU 设备 / 队列状态与适配器实现；mip0 已上传，mip 链可能不完整',
      });
    }
  }

  /** 同 `invokeMipmapStage`，并拒绝 null / undefined 句柄返回值。 */
  private invokeMipmapStageHandle<T>(stage: string, action: () => T): T {
    const result = this.invokeMipmapStage(stage, action);
    if (result === null || result === undefined) {
      throw new EngineError('INTERNAL', `WebGPU mipmap 生成 ${stage} 返回空句柄`, {
        details: { operation: 'mipmap.generate', stage },
        hint: 'WebGPU 设备 / 纹理创建方法必须返回有效句柄；检查适配器实现或设备是否已丢失',
      });
    }
    return result;
  }

  // ── 销毁 ─────────────────────────────────────────────

  destroy(handle: ResourceHandle): void {
    const id = handle as number;
    const resource = this.resources.get(id);
    if (resource === undefined) {
      throw new EngineError('NOT_FOUND', `GPU 资源句柄 ${id} 不存在或已释放`, {
        hint: '每个资源句柄只能 destroy 一次',
      });
    }
    // 先移除记录，保证底层 destroy 抛错时句柄状态仍为已释放（与 WebGL2 一致）。
    this.resources.delete(id);
    switch (resource.kind) {
      case 'buffer': {
        const native = resource.native;
        const destroyNative = native.destroy;
        if (typeof destroyNative === 'function') {
          this.invokeDeviceVoid('Buffer.destroy', () => {
            destroyNative.call(native);
          });
        }
        break;
      }
      case 'texture': {
        resource.view = null;
        resource.shadow = null;
        resource.mipGenerationBase = null;
        resource.mipWriteReplay = [];
        const retiredForHandle: WebGPUTexture[] = [];
        for (let index = this.retiredTextures.length - 1; index >= 0; index -= 1) {
          const retired = this.retiredTextures[index];
          if (retired !== undefined && retired.handle === id) {
            retiredForHandle.push(retired.native);
            this.retiredTextures.splice(index, 1);
          }
        }
        const native = resource.native;
        const destroyNative = native.destroy;
        try {
          if (typeof destroyNative === 'function') {
            this.invokeDeviceVoid('Texture.destroy', () => {
              destroyNative.call(native);
            });
          }
        } finally {
          // 帧内被 COW 替换、尚未到帧结束的旧原生纹理随句柄销毁一起清理（best-effort，
          // 不覆盖当前原生 destroy 的错误语义）。
          for (const retiredNative of retiredForHandle) {
            this.destroyNativeTextureBestEffort(retiredNative);
          }
        }
        break;
      }
      case 'sampler':
      case 'shader':
      case 'pipeline':
      case 'bind-group-layout':
      case 'bind-group':
        // WebGPU 这些对象没有 destroy API；仅移除引擎记录。
        break;
    }
  }

  // ── 受控访问器 / RenderTarget 附件支持（G4b-2a，webgpu/** 内部使用） ──

  /** 读取管线元数据（PassEncoder 使用；句柄失效 `NOT_FOUND` / 类型不符 `INVALID_ARGUMENT`）。 */
  getPipelineInfo(handle: PipelineHandle): WebGPUPipelineInfo {
    const pipeline = this.getResource(handle, 'pipeline');
    return {
      native: pipeline.native,
      bindGroupLayouts: pipeline.bindGroupLayouts,
      vertexBuffers: pipeline.vertexBuffers,
      options: pipeline.options,
    };
  }

  /** 读取 BindGroup 的 layout 与当前缓存的 native 句柄（不做条目存活解析）。 */
  getBindGroupInfo(handle: BindGroupHandle): WebGPUBindGroupInfo {
    const group = this.getResource(handle, 'bind-group');
    return { native: group.native, layout: group.layout };
  }

  /** 读取 Buffer 元数据（draw 容量校验与原生绑定使用）。 */
  getBufferInfo(handle: BufferHandle): WebGPUBufferInfo {
    const buffer = this.getResource(handle, 'buffer');
    this.markBufferUsed(handle);
    return { native: buffer.native, size: buffer.size, usage: buffer.usage };
  }

  /** 读取 Texture 元数据（包含目标颜色纹理的当前尺寸 / 视图）。 */
  getTextureInfo(handle: TextureHandle): WebGPUTextureInfo {
    const texture = this.getResource(handle, 'texture');
    return {
      native: texture.native,
      width: texture.width,
      height: texture.height,
      format: texture.format,
      usage: texture.usage,
      mipmaps: texture.mipmaps,
      sampleCount: texture.sampleCount,
    };
  }

  /**
   * draw 时解析 BindGroup（ADR-0019 §7）：校验所有条目引用的资源仍存活，并在目标
   * resize 替换纹理视图后按相同 layout / 规范化条目重建 native BindGroup。
   */
  resolveBindGroupForDraw(handle: BindGroupHandle): WebGPUBindGroup {
    const group = this.getResource(handle, 'bind-group');
    const entries: WebGPUBindGroupEntry[] = [];
    const signature: unknown[] = [];
    for (const [binding, record] of group.entries) {
      switch (record.kind) {
        case 'buffer': {
          const buffer = this.getResource(record.handle, 'buffer');
          this.markBufferUsed(record.handle);
          entries.push({
            binding,
            resource: {
              buffer: buffer.native,
              offset: record.offsetBytes,
              size: record.sizeBytes,
            },
          });
          signature.push(buffer.native);
          break;
        }
        case 'texture': {
          const view = this.getTextureView(record.handle);
          entries.push({ binding, resource: view });
          signature.push(view);
          break;
        }
        case 'sampler': {
          const sampler = this.getResource(record.handle, 'sampler');
          entries.push({ binding, resource: sampler.native });
          signature.push(sampler.native);
          break;
        }
      }
    }
    let needsRebuild = signature.length !== group.builtSignature.length;
    if (!needsRebuild) {
      for (let index = 0; index < signature.length; index += 1) {
        if (!Object.is(signature[index], group.builtSignature[index])) {
          needsRebuild = true;
          break;
        }
      }
    }
    if (needsRebuild) {
      const descriptor: WebGPUBindGroupDescriptor = {
        ...(group.label === undefined ? {} : { label: group.label }),
        layout: group.nativeLayout,
        entries,
      };
      const native = this.invokeDevice('createBindGroup', () =>
        this.device.createBindGroup(descriptor),
      );
      group.native = native;
      group.builtSignature = signature;
    }
    return group.native;
  }

  /** 创建 RenderTarget 颜色附件的原生纹理（不登记资源记录；失败包装为 INTERNAL）。 */
  createTargetColorTextureNative(descriptor: WebGPUTargetColorTextureDescriptor): WebGPUTexture {
    const nativeDescriptor = buildTargetColorTextureNativeDescriptor(descriptor);
    return this.invokeDevice('createTexture', () => this.device.createTexture(nativeDescriptor));
  }

  /** 创建 RenderTarget 深度 / 模板附件的原生纹理（仅附件用途；不登记资源记录）。 */
  createTargetDepthTextureNative(descriptor: WebGPUTargetDepthTextureDescriptor): WebGPUTexture {
    const nativeDescriptor: WebGPUTextureDescriptor = {
      ...(descriptor.label === undefined
        ? {}
        : { label: `${descriptor.label}:depth` }),
      size: { width: descriptor.width, height: descriptor.height, depthOrArrayLayers: 1 },
      format: depthFormatToWebGPUFormat(descriptor.format),
      usage: WebGPUTextureUsage.RENDER_ATTACHMENT,
      mipLevelCount: 1,
      sampleCount: descriptor.sampleCount,
      dimension: '2d',
    };
    return this.invokeDevice('createTexture', () => this.device.createTexture(nativeDescriptor));
  }

  /** 为目标原生纹理创建默认 view（失败包装为 INTERNAL 并带 createView hint）。 */
  createTargetTextureView(native: WebGPUTexture): WebGPUTextureView {
    const createView = native.createView;
    if (typeof createView !== 'function') {
      throw new EngineError(
        'INTERNAL',
        'WebGPU RenderTarget 纹理缺少 createView()，无法创建附件视图',
        {
          hint: '适配器必须把真实纹理对象的 createView() 桥接到 WebGPU 句柄的 createView 方法上',
        },
      );
    }
    return this.invokeDevice('Texture.createView', () => createView.call(native));
  }

  /** 登记新的 RenderTarget 自有颜色纹理（返回稳定句柄；destroy 目标时释放）。 */
  registerTargetColorTexture(
    descriptor: WebGPUTargetColorTextureDescriptor,
    native: WebGPUTexture,
    view: WebGPUTextureView,
  ): TextureHandle {
    return this.allocate({
      kind: 'texture',
      native,
      width: descriptor.width,
      height: descriptor.height,
      format: descriptor.format,
      usage: ['render-target', 'sampled'],
      mipmaps: descriptor.mipmaps,
      sampleCount: descriptor.sampleCount,
      ...(descriptor.label === undefined ? {} : { label: descriptor.label }),
      view,
      nativeDescriptor: buildTargetColorTextureNativeDescriptor(descriptor),
      renderTargetOwned: true,
      shadow: null,
      mipGenerationBase: null,
      mipWriteReplay: [],
    }) as TextureHandle;
  }

  /**
   * 替换目标颜色纹理的原生存储（resize）：句柄 id 不变，视图缓存切换为新 view；
   * 返回旧原生纹理由设备销毁（ADR-0018）。新存储内容未定义，CPU 影子 / mip 状态重置。
   */
  replaceTargetColorTexture(
    handle: TextureHandle,
    descriptor: WebGPUTargetColorTextureDescriptor,
    native: WebGPUTexture,
    view: WebGPUTextureView,
  ): WebGPUTexture {
    const texture = this.getResource(handle, 'texture');
    const previous = texture.native;
    texture.native = native;
    texture.width = descriptor.width;
    texture.height = descriptor.height;
    texture.view = view;
    texture.nativeDescriptor = buildTargetColorTextureNativeDescriptor(descriptor);
    texture.shadow = null;
    texture.mipGenerationBase = null;
    texture.mipWriteReplay = [];
    return previous;
  }

  /** 销毁原生纹理（目标深度附件 / resize 旧纹理 / 目标释放使用；无 destroy 时 no-op）。 */
  destroyNativeTexture(native: WebGPUTexture): void {
    const destroyNative = native.destroy;
    if (typeof destroyNative === 'function') {
      this.invokeDeviceVoid('Texture.destroy', () => {
        destroyNative.call(native);
      });
    }
  }

  // ── 内部：分配 / 设备调用 ────────────────────────────

  private allocate(record: ResourceRecord): number {
    const id = allocateResourceHandle();
    this.resources.set(id, record);
    return id;
  }

  /**
   * 调用返回句柄 / 值的设备方法：保留 EngineError，其它异常包装为
   * `EngineError('INTERNAL', { cause })`；返回 null/undefined 视为 INTERNAL。
   */
  private invokeDevice<T>(operation: string, action: () => T): T {
    let result: T;
    try {
      result = action();
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('INTERNAL', `WebGPU ${operation} 调用失败`, {
        cause: error,
        details: { operation },
        hint: '平台适配器或 WebGPU 设备抛出了非 EngineError；确认设备状态 / 描述符，或由适配器转换为 EngineError',
      });
    }
    if (result === null || result === undefined) {
      throw new EngineError('INTERNAL', `WebGPU ${operation} 返回空句柄`, {
        details: { operation },
        hint: 'WebGPU 设备创建方法必须返回有效句柄；检查适配器实现或设备是否已丢失',
      });
    }
    return result;
  }

  /** 调用无返回值的设备方法：异常处理同 `invokeDevice`。 */
  private invokeDeviceVoid(operation: string, action: () => void): void {
    try {
      action();
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('INTERNAL', `WebGPU ${operation} 调用失败`, {
        cause: error,
        details: { operation },
        hint: '平台适配器或 WebGPU 设备抛出了非 EngineError；确认设备状态 / 描述符，或由适配器转换为 EngineError',
      });
    }
  }

  // ── 内部：资源查找 / 校验 ────────────────────────────

  private getResource<K extends ResourceKind>(
    handle: number,
    kind: K,
  ): Extract<ResourceRecord, { kind: K }> {
    const entry = this.resources.get(handle);
    if (entry === undefined) {
      throw new EngineError('NOT_FOUND', `GPU 资源句柄 ${handle} 不存在或已释放`, {
        hint: '检查是否已 destroy，或句柄来自其他 WebGPUResources / 设备',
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

  private assertTextureSize(width: number, height: number, context: string): void {
    assertArgument(
      width <= this.limits.maxTextureDimension2D && height <= this.limits.maxTextureDimension2D,
      `${context} 尺寸 ${width}×${height} 超过 maxTextureDimension2D=${this.limits.maxTextureDimension2D}`,
      '缩小尺寸或拆分纹理',
    );
  }

  private resolveBindGroupEntry(
    layoutEntry: BindGroupLayoutEntry,
    entry: BindGroupEntry,
  ): {
    readonly record: BindGroupEntryRecord;
    readonly resource: WebGPUBindingResource;
    readonly signature: unknown;
  } {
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
        const alignment = this.limits.uniformBufferOffsetAlignment;
        assertArgument(
          range.offsetBytes % alignment === 0,
          `binding ${entry.binding} 的 offsetBytes ${range.offsetBytes} 未按 uniformBufferOffsetAlignment=${alignment} 对齐`,
          'Uniform Buffer 偏移必须是 uniformBufferOffsetAlignment 的整数倍（WebGPU minUniformBufferOffsetAlignment）',
        );
        assertArgument(
          range.sizeBytes <= this.limits.maxUniformBlockSize,
          `binding ${entry.binding} 的绑定长度 ${range.sizeBytes} 超过 maxUniformBlockSize=${this.limits.maxUniformBlockSize}`,
          '指定更小的 sizeBytes（<= limits.maxUniformBlockSize / maxUniformBufferBindingSize），或使用更大限制的设备',
        );
        return {
          record: {
            kind: 'buffer',
            entryKind: 'uniform-buffer',
            handle: bufferHandle,
            offsetBytes: range.offsetBytes,
            sizeBytes: range.sizeBytes,
          },
          resource: {
            buffer: buffer.native,
            offset: range.offsetBytes,
            size: range.sizeBytes,
          },
          signature: buffer.native,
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
        assertArgument(
          range.offsetBytes % this.storageBufferOffsetAlignment === 0,
          `binding ${entry.binding} 的 offsetBytes ${range.offsetBytes} 未按 minStorageBufferOffsetAlignment=${this.storageBufferOffsetAlignment} 对齐`,
          'Storage Buffer 偏移必须是 minStorageBufferOffsetAlignment 的整数倍（WebGPU 规范）',
        );
        assertArgument(
          range.sizeBytes % 4 === 0,
          `binding ${entry.binding} 的绑定长度 ${range.sizeBytes} 不是 4 的倍数`,
          'WebGPU storage buffer 有效绑定大小必须是 4 的字节倍数',
        );
        assertArgument(
          range.sizeBytes <= this.maxStorageBufferBindingSize,
          `binding ${entry.binding} 的绑定长度 ${range.sizeBytes} 超过 maxStorageBufferBindingSize=${this.maxStorageBufferBindingSize}`,
          '指定更小的 sizeBytes，或使用具备更高 storage buffer 限制的设备',
        );
        return {
          record: {
            kind: 'buffer',
            entryKind: 'storage-buffer',
            handle: bufferHandle,
            offsetBytes: range.offsetBytes,
            sizeBytes: range.sizeBytes,
          },
          resource: {
            buffer: buffer.native,
            offset: range.offsetBytes,
            size: range.sizeBytes,
          },
          signature: buffer.native,
        };
      }
      case 'texture': {
        assertArgument(
          raw.texture !== undefined,
          `binding ${entry.binding} 在 layout 中声明为 texture，但 entry 没有提供 texture`,
          '资源类型必须与 layout 声明的 kind 匹配',
        );
        const textureHandle = raw.texture as TextureHandle;
        const texture = this.getResource(textureHandle, 'texture');
        assertArgument(
          texture.usage.includes('sampled'),
          `binding ${entry.binding} 绑定的 Texture 缺少 'sampled' 用途`,
          'texture 绑定要求 Texture 创建时 usage 含 sampled',
        );
        const view = this.getTextureView(textureHandle);
        return {
          record: { kind: 'texture', entryKind: 'texture', handle: textureHandle },
          resource: view,
          signature: view,
        };
      }
      case 'storage-texture': {
        assertArgument(
          raw.texture !== undefined,
          `binding ${entry.binding} 在 layout 中声明为 storage-texture，但 entry 没有提供 texture`,
          '资源类型必须与 layout 声明的 kind 匹配',
        );
        const textureHandle = raw.texture as TextureHandle;
        const texture = this.getResource(textureHandle, 'texture');
        assertArgument(
          texture.usage.includes('storage'),
          `binding ${entry.binding} 绑定的 Texture 缺少 'storage' 用途`,
          'storage-texture 绑定要求 Texture 创建时 usage 含 storage',
        );
        const view = this.getTextureView(textureHandle);
        return {
          record: { kind: 'texture', entryKind: 'storage-texture', handle: textureHandle },
          resource: view,
          signature: view,
        };
      }
      case 'sampler': {
        assertArgument(
          raw.sampler !== undefined,
          `binding ${entry.binding} 在 layout 中声明为 sampler，但 entry 没有提供 sampler`,
          '资源类型必须与 layout 声明的 kind 匹配',
        );
        const samplerHandle = raw.sampler as SamplerHandle;
        const sampler = this.getResource(samplerHandle, 'sampler');
        return {
          record: { kind: 'sampler', entryKind: 'sampler', handle: samplerHandle },
          resource: sampler.native,
          signature: sampler.native,
        };
      }
      default:
        return assertKnownUsage('BindGroupLayoutEntryKind', layoutEntry.kind);
    }
  }
}
