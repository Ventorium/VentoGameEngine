/**
 * RenderTarget 抽象。
 *
 * 屏幕不是特例，屏幕只是 RenderTarget 的一个实现（ADR-0001）。
 * 本文件只定义与后端无关的接口、描述符与显存估算；
 * 具体实现由各后端提供（当前只有 Null）。
 */

import { assertArgument } from '@ventogame/core';

import type { TextureHandle } from './handles';

export type RenderTargetId = number;
export type PixelFormat = 'R8' | 'RG8' | 'RGBA8' | 'RGBA16F';
export type DepthFormat = 'Depth16' | 'Depth24' | 'Depth24Stencil8';
export type FilterMode = 'nearest' | 'linear';
export type WrapMode = 'clamp-to-edge' | 'repeat' | 'mirror-repeat';
export type SampleCount = 1 | 2 | 4;

export interface RenderTargetDescriptor {
  readonly label?: string;
  readonly width: number;
  readonly height: number;
  readonly colorFormat: PixelFormat;
  /** `null` 表示没有深度附件。缺省为 `null`。 */
  readonly depthFormat?: DepthFormat | null;
  readonly sampleCount?: SampleCount;
  readonly mipmaps?: boolean;
  readonly filter?: FilterMode;
  readonly wrap?: WrapMode;
  /** 仅调试 / 截图路径使用；不参与渲染分支。Screen 目标由设备创建。 */
  readonly isScreen?: boolean;
}

/** 补齐默认值后的 RenderTarget 描述符。 */
export interface ResolvedRenderTargetDescriptor {
  readonly label?: string;
  readonly width: number;
  readonly height: number;
  readonly colorFormat: PixelFormat;
  readonly depthFormat: DepthFormat | null;
  readonly sampleCount: SampleCount;
  readonly mipmaps: boolean;
  readonly filter: FilterMode;
  readonly wrap: WrapMode;
  readonly isScreen: boolean;
}

/** 渲染目标：一块可被渲染写入、且结果可被后续阶段采样的 GPU 资源。 */
export interface RenderTarget {
  /**
   * 稳定句柄，进程内全局唯一。命令流用它引用目标（ADR-0015）；
   * 实例本身只用于创建 / resize / destroy / 元数据查询。
   */
  readonly id: RenderTargetId;
  readonly width: number;
  readonly height: number;
  readonly colorFormat: PixelFormat;
  readonly depthFormat: DepthFormat | null;
  readonly sampleCount: SampleCount;
  readonly mipmaps: boolean;
  readonly filter: FilterMode;
  readonly wrap: WrapMode;
  /** 是否屏幕目标。仅用于调试与截图路径判断，不得据此写渲染分支。 */
  readonly isScreen: boolean;
  /** 估算的 GPU 内存占用（字节），纳入 Memory Budget 的 `textures` 分类。 */
  readonly estimatedBytes: number;
  /**
   * 是否已销毁（ADR-0017）。`destroy()` 幂等；销毁后恒为 `true`，
   * 且 `estimatedBytes === 0`、`resize()` 抛 `INVALID_STATE`。
   */
  readonly destroyed: boolean;
  /**
   * 目标自有颜色附件纹理句柄（ADR-0018）。
   *
   * - 离屏且 `sampleCount === 1`：返回稳定的 `TextureHandle`，内部 usage 视为
   *   同时包含 `'render-target'` 与 `'sampled'`，可在 BindGroup 中采样、可作为
   *   `writeTexture` 的上传目标；`resize()` 后句柄 id 不变，仅尺寸元数据更新；
   * - 屏幕目标：`null`（默认帧缓冲不是可采样纹理）；
   * - 多重采样目标：`null`（resolve 模型属 L1）。
   *
   * 该纹理归 RenderTarget 所有：不得对其调用 `device.destroy(handle)`
   * （报 `INVALID_ARGUMENT`）；`RenderTarget.destroy()` 后句柄失效
   * （`createBindGroup` / `writeTexture` 报 `NOT_FOUND`）。
   */
  readonly colorTexture: TextureHandle | null;
  resize(width: number, height: number): void;
  destroy(): void;
}

const PIXEL_FORMATS: readonly PixelFormat[] = ['R8', 'RG8', 'RGBA8', 'RGBA16F'];
const DEPTH_FORMATS: readonly DepthFormat[] = ['Depth16', 'Depth24', 'Depth24Stencil8'];
const FILTER_MODES: readonly FilterMode[] = ['nearest', 'linear'];
const WRAP_MODES: readonly WrapMode[] = ['clamp-to-edge', 'repeat', 'mirror-repeat'];
const SAMPLE_COUNTS: readonly SampleCount[] = [1, 2, 4];

const COLOR_BYTES_PER_PIXEL: Record<PixelFormat, number> = {
  R8: 1,
  RG8: 2,
  RGBA8: 4,
  RGBA16F: 8,
};

/**
 * 单像素字节数（按 `PixelFormat`）。
 *
 * 与 RenderTarget 显存估算共用同一张表，供纹理上传（`writeTexture`）等路径复用，
 * 避免多份字节表漂移。非法格式报 `INVALID_ARGUMENT`。
 */
export function formatBytesPerPixel(format: PixelFormat): number {
  assertArgument(
    PIXEL_FORMATS.includes(format),
    `不支持的 PixelFormat: ${String(format)}`,
    `可用格式：${PIXEL_FORMATS.join(' / ')}`,
  );
  return COLOR_BYTES_PER_PIXEL[format];
}

const DEPTH_BYTES_PER_PIXEL: Record<DepthFormat, number> = {
  Depth16: 2,
  Depth24: 4,
  Depth24Stencil8: 4,
};

function assertPositiveInteger(value: number, name: string): void {
  assertArgument(
    Number.isInteger(value) && value > 0,
    `${name} 必须是正整数，收到 ${value}`,
    `${name} 至少为 1，且不能是小数`,
  );
}

/** 校验并补齐 RenderTarget 描述符的默认值。 */
export function resolveRenderTargetDescriptor(
  desc: RenderTargetDescriptor,
): ResolvedRenderTargetDescriptor {
  assertPositiveInteger(desc.width, 'RenderTarget.width');
  assertPositiveInteger(desc.height, 'RenderTarget.height');
  assertArgument(
    PIXEL_FORMATS.includes(desc.colorFormat),
    `不支持的 RenderTarget colorFormat: ${String(desc.colorFormat)}`,
    `可用格式：${PIXEL_FORMATS.join(' / ')}`,
  );

  const depthFormat = desc.depthFormat ?? null;
  assertArgument(
    depthFormat === null || DEPTH_FORMATS.includes(depthFormat),
    `不支持的 RenderTarget depthFormat: ${String(depthFormat)}`,
    `可用格式：${DEPTH_FORMATS.join(' / ')} 或 null`,
  );

  const sampleCount = desc.sampleCount ?? 1;
  assertArgument(
    SAMPLE_COUNTS.includes(sampleCount),
    `不支持的 RenderTarget sampleCount: ${String(sampleCount)}`,
    `可用值：1 / 2 / 4`,
  );

  const filter = desc.filter ?? 'linear';
  assertArgument(
    FILTER_MODES.includes(filter),
    `不支持的 RenderTarget filter: ${String(filter)}`,
    `可用值：${FILTER_MODES.join(' / ')}`,
  );

  const wrap = desc.wrap ?? 'clamp-to-edge';
  assertArgument(
    WRAP_MODES.includes(wrap),
    `不支持的 RenderTarget wrap: ${String(wrap)}`,
    `可用值：${WRAP_MODES.join(' / ')}`,
  );

  return {
    ...(desc.label === undefined ? {} : { label: desc.label }),
    width: desc.width,
    height: desc.height,
    colorFormat: desc.colorFormat,
    depthFormat,
    sampleCount,
    mipmaps: desc.mipmaps ?? false,
    filter,
    wrap,
    isScreen: desc.isScreen ?? false,
  };
}

/**
 * 按统一规则估算 RenderTarget 的 GPU 内存占用（字节）。
 *
 * 规则：Color 按每个像素的格式字节数 × sampleCount × mipmap 系数（有 mipmaps 时 4/3）；
 * Depth 按每像素字节数 × sampleCount（不做 mipmap）。结果向上取整。
 * 这是预算估算，不是驱动实际分配值；跨后端统一使用本规则。
 */
export function estimateResolvedRenderTargetBytes(
  desc: ResolvedRenderTargetDescriptor,
): number {
  const pixels = desc.width * desc.height;
  const colorBytes = pixels * COLOR_BYTES_PER_PIXEL[desc.colorFormat] * desc.sampleCount;
  const mipFactor = desc.mipmaps ? 4 / 3 : 1;
  const depthBytes =
    desc.depthFormat === null
      ? 0
      : pixels * DEPTH_BYTES_PER_PIXEL[desc.depthFormat] * desc.sampleCount;
  return Math.ceil(colorBytes * mipFactor + depthBytes);
}

export function estimateRenderTargetBytes(desc: RenderTargetDescriptor): number {
  return estimateResolvedRenderTargetBytes(resolveRenderTargetDescriptor(desc));
}
