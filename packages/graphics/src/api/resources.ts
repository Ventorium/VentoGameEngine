/**
 * GPU 资源描述符。全部是可序列化的纯数据，不携带平台对象。
 */

import type { ShaderLanguage } from './capabilities';
import type { ShaderStage } from './bindings';
import type { BindGroupLayoutHandle, ShaderHandle } from './handles';
import type {
  DepthFormat,
  FilterMode,
  PixelFormat,
  SampleCount,
  WrapMode,
} from './render-target';

export type BufferUsage = 'vertex' | 'index' | 'uniform' | 'storage' | 'copy-src' | 'copy-dst';
export type TextureUsage = 'sampled' | 'render-target' | 'storage' | 'copy-src' | 'copy-dst';
export type IndexFormat = 'uint16' | 'uint32';

export interface BufferDesc {
  readonly label?: string;
  /** 字节数。 */
  readonly size: number;
  readonly usage: readonly BufferUsage[];
}

export interface TextureDesc {
  readonly label?: string;
  readonly width: number;
  readonly height: number;
  readonly format: PixelFormat;
  readonly usage?: readonly TextureUsage[];
  readonly mipmaps?: boolean;
  readonly sampleCount?: SampleCount;
}

export interface SamplerDesc {
  readonly label?: string;
  readonly filter?: FilterMode;
  readonly wrap?: WrapMode;
  /** 各向异性过滤倍数，>= 1。缺省为 1。 */
  readonly anisotropy?: number;
}

export interface ShaderDesc {
  readonly label?: string;
  /**
   * WebGPU 用 `wgsl`；WebGL2 使用构建期由 naga 生成的 `glsl-es-300` 变体。
   * 禁止运行时转译（ADR-0008）。
   */
  readonly language: ShaderLanguage;
  readonly code: string;
  /**
   * 本句柄对应的着色器阶段（ADR-0016）。
   * 一个 `ShaderHandle` 只代表一个 stage 的变体；WGSL 双入口模块需按阶段各建一个句柄。
   */
  readonly stage: ShaderStage;
  /**
   * 入口点（ADR-0016：入口点唯一来源）。
   * `wgsl` 必须显式提供非空字符串（避免多入口歧义）；`glsl-es-300` 可省略。
   */
  readonly entryPoint?: string;
  /**
   * 构建期 naga 生成的绑定映射。
   * `glsl-es-300` 变体必须提供（无绑定时传 `{ uniformBlocks: [], textures: [] }`）；
   * `wgsl` 可省略或提供，运行时不得从 WGSL / GLSL 推断（ADR-0016）。
   * 纯数据、可序列化。
   */
  readonly bindings?: ShaderBindingMeta;
}

/**
 * 绑定位置：与 WGSL `@group` / `@binding` 对齐。
 * `name` 是 WGSL 源码中的资源名（可选，仅用于诊断）。
 */
export interface ShaderBindingLocation {
  readonly group: number;
  readonly binding: number;
  readonly name?: string;
}

/** WGSL uniform buffer → GLSL uniform block 的映射。 */
export interface ShaderUniformBlockBinding extends ShaderBindingLocation {
  /** WebGL2 中 `glGetUniformBlockIndex` 使用的 uniform block 名。 */
  readonly glslName: string;
}

/**
 * 纹理绑定类型，与 naga 31.0.1 的 `ImageClass` 输出对齐（见 `tools/shader-compiler/src/lib.rs`）：
 * naga meta 可以产出 `sampled-texture` / `storage-texture` / `depth-texture` /
 * `external-texture` 四种 kind。
 *
 * loader 只负责格式加载，四种 kind 都接受；**设备 / pipeline 必须按 Capability 门控**：
 * - `depth-texture` 采样属于 L1（`caps.depthTextureSampling`）；
 * - `storage-texture` 属于 L2（`caps.storageTexture`），WebGL2 L0 不可用；
 * - `external-texture` 不在 L0 范围内。
 * 不得在 loader 里按后端或当前 L0 profile 直接拒绝某种 kind。
 */
export type ShaderTextureBindingKind =
  | 'sampled-texture'
  | 'storage-texture'
  | 'depth-texture'
  | 'external-texture';

/** WGSL 纹理 / 采样器 → GLSL sampler uniform 的映射。 */
export interface ShaderTextureBinding {
  readonly kind: ShaderTextureBindingKind;
  /** naga 生成的 GLSL sampler uniform 名。 */
  readonly glslName: string;
  readonly texture: ShaderBindingLocation;
  readonly sampler?: ShaderBindingLocation;
}

/** 单个 shader stage 的绑定映射（由构建期 naga meta 拆分而来，ADR-0016）。 */
export interface ShaderBindingMeta {
  readonly uniformBlocks: readonly ShaderUniformBlockBinding[];
  readonly textures: readonly ShaderTextureBinding[];
}

export type PrimitiveTopology = 'triangle-list' | 'triangle-strip' | 'line-list' | 'point-list';
export type BlendMode = 'none' | 'alpha' | 'additive';
export type CullMode = 'none' | 'front' | 'back';

/** 顶点属性格式（L0 子集）。 */
export type VertexFormat =
  | 'float32'
  | 'float32x2'
  | 'float32x3'
  | 'float32x4'
  | 'uint8x4'
  | 'uint16x2'
  | 'uint16x4';

/** 一个顶点属性：shader location、相对步进的字节偏移与格式。 */
export interface VertexAttribute {
  /** 顶点输入 `@location`；0..`limits.maxVertexAttributes - 1`，管线内唯一。 */
  readonly shaderLocation: number;
  /** 相对顶点 / 实例起点的字节偏移；必须是 4 的倍数。 */
  readonly offset: number;
  readonly format: VertexFormat;
}

/** 单个顶点缓冲槽位的输入布局。 */
export interface VertexBufferLayout {
  /** 顶点缓冲槽位；非负整数且 < `limits.maxVertexBuffers`，同一管线内唯一。 */
  readonly slot: number;
  /**
   * 相邻顶点 / 实例的字节步进；非负整数、4 字节对齐且
   * `<= limits.maxVertexBufferArrayStride`，有 attributes 时必须 > 0。
   */
  readonly arrayStride: number;
  /** 缺省 `'vertex'`。 */
  readonly stepMode?: 'vertex' | 'instance';
  readonly attributes: readonly VertexAttribute[];
}

export interface PipelineDesc {
  readonly label?: string;
  /** 渲染管线必须提供 vertex / fragment 两个阶段的着色器句柄（ADR-0016）。 */
  readonly vertexShader: ShaderHandle;
  readonly fragmentShader: ShaderHandle;
  /** 按 group index 顺序声明的绑定组布局（`@group(0)` 对应下标 0）。 */
  readonly bindGroupLayouts?: readonly BindGroupLayoutHandle[];
  /** 顶点输入布局；未声明时 draw 不要求任何 vertex buffer 槽位。 */
  readonly vertexBuffers?: readonly VertexBufferLayout[];
  readonly primitive?: PrimitiveTopology;
  readonly colorFormat?: PixelFormat;
  readonly depthFormat?: DepthFormat | null;
  readonly sampleCount?: SampleCount;
  /** 预定义混合模式，避免在每个管线里重复声明完整 BlendState。 */
  readonly blend?: BlendMode;
  readonly cullMode?: CullMode;
  readonly depthTest?: boolean;
  readonly depthWrite?: boolean;
}

/** `writeTexture` 的写入范围；缺省为整张纹理（mip 0）的完整范围。 */
export interface TextureWriteOptions {
  readonly mipLevel?: number;
  readonly originX?: number;
  readonly originY?: number;
  readonly width?: number;
  readonly height?: number;
  /**
   * 每行字节数；缺省 `width * bytesPerPixel`。
   * 必须 `>= width * bytesPerPixel` 且是 `bytesPerPixel` 的整数倍（整像素行步进，
   * 对应 WebGL2 `UNPACK_ROW_LENGTH = bytesPerRow / bytesPerPixel`；见 07 §13）。
   */
  readonly bytesPerRow?: number;
}
