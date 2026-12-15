/**
 * `writeTexture` 的公共布局解析与语义校验（后端无关）。
 *
 * G2b 前置决议（2026-12-16，见 `docs/architecture/07-graphics-abstraction.md` §13）：
 * - 数据从写入区域第一行第一像素开始，行步进 `bytesPerRow`；
 * - `bytesPerRow` 缺省为 `width * bytesPerPixel`；
 * - `bytesPerRow` 必须是 `bytesPerPixel` 的整数倍：WebGL2 的 `UNPACK_ROW_LENGTH` 以像素
 *   （texel）为单位，无法表达非整像素的行步进；把它提升为后端无关契约，避免各后端
 *   对同一输入给出不同结论（也避免隐式的 CPU 逐行拷贝）；
 * - 所需字节数 = `bytesPerRow * (height - 1) + width * bytesPerPixel`；
 * - `rowLengthPixels = bytesPerRow / bytesPerPixel` 供 WebGL2 设置 `UNPACK_ROW_LENGTH`。
 *
 * Null 与 WebGL2 后端共用同一份解析结果，保证布局校验只有一份实现。
 */

import { EngineError } from '@ventogame/core';

import type { PixelFormat, SampleCount } from './render-target';
import { formatBytesPerPixel } from './render-target';
import type { TextureWriteOptions } from './resources';

/** 上传目标所需的纹理元数据（与后端无关）。 */
export interface TextureWriteTarget {
  readonly width: number;
  readonly height: number;
  readonly format: PixelFormat;
  readonly mipmaps: boolean;
  readonly sampleCount: SampleCount;
}

/** `writeTexture` 解析后的写入布局。 */
export interface ResolvedTextureWriteLayout {
  readonly mipLevel: number;
  readonly mipWidth: number;
  readonly mipHeight: number;
  readonly originX: number;
  readonly originY: number;
  readonly width: number;
  readonly height: number;
  readonly bytesPerPixel: number;
  readonly bytesPerRow: number;
  /** `bytesPerRow / bytesPerPixel`；WebGL2 上传用 `UNPACK_ROW_LENGTH`。 */
  readonly rowLengthPixels: number;
  /** 是否设置了行填充（`rowLengthPixels > width`）。 */
  readonly hasRowPadding: boolean;
  /** 数据区所需的最小字节数。 */
  readonly requiredBytes: number;
}

function invalid(message: string, hint?: string): never {
  throw new EngineError('INVALID_ARGUMENT', message, hint === undefined ? {} : { hint });
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * 校验并计算 `writeTexture` 的写入布局。
 *
 * 只做布局与范围校验，不检查 data 的实际字节数（调用方用 `requiredBytes` 比对）；
 * 任一约束不满足抛 `EngineError('INVALID_ARGUMENT')`。
 */
export function resolveTextureWriteLayout(
  target: TextureWriteTarget,
  options: TextureWriteOptions,
): ResolvedTextureWriteLayout {
  if (target.sampleCount !== 1) {
    invalid(
      `writeTexture 不支持多重采样纹理（sampleCount=${target.sampleCount}）`,
      '多重采样纹理不能直接上传；请用 sampleCount: 1 的纹理作为上传目标',
    );
  }
  if (options === null || typeof options !== 'object') {
    invalid(
      'writeTexture.options 必须是对象',
      '传入 { mipLevel?, originX?, originY?, width?, height?, bytesPerRow? }',
    );
  }

  const mipLevel = options.mipLevel ?? 0;
  if (!isNonNegativeInteger(mipLevel)) {
    invalid(`writeTexture.mipLevel 必须是非负整数，收到 ${String(options.mipLevel)}`);
  }
  if (!target.mipmaps) {
    if (mipLevel !== 0) {
      invalid(
        `Texture.mipmaps 为 false，只允许写入 mipLevel 0，收到 ${mipLevel}`,
        '创建纹理时启用 mipmaps: true，或只写 mip 0',
      );
    }
  }
  const maxMipLevel = Math.floor(Math.log2(Math.max(target.width, target.height)));
  if (mipLevel > maxMipLevel) {
    invalid(
      `writeTexture.mipLevel ${mipLevel} 超过该纹理的最大 mip 级别 ${maxMipLevel}`,
      `mipLevel 取值范围 0..${maxMipLevel}（纹理 ${target.width}×${target.height}）`,
    );
  }

  const mipWidth = Math.max(1, target.width >> mipLevel);
  const mipHeight = Math.max(1, target.height >> mipLevel);
  const originX = options.originX ?? 0;
  const originY = options.originY ?? 0;
  if (!isNonNegativeInteger(originX)) {
    invalid(`writeTexture.originX 必须是非负整数，收到 ${String(options.originX)}`);
  }
  if (!isNonNegativeInteger(originY)) {
    invalid(`writeTexture.originY 必须是非负整数，收到 ${String(options.originY)}`);
  }
  const width = options.width ?? mipWidth - originX;
  const height = options.height ?? mipHeight - originY;
  if (!isPositiveInteger(width)) {
    invalid(`writeTexture.width 必须是正整数，收到 ${String(width)}`);
  }
  if (!isPositiveInteger(height)) {
    invalid(`writeTexture.height 必须是正整数，收到 ${String(height)}`);
  }
  if (originX + width > mipWidth || originY + height > mipHeight) {
    invalid(
      `writeTexture 区域越界：origin (${originX}, ${originY}) + size ${width}×${height} 超过 mip ${mipLevel} 尺寸 ${mipWidth}×${mipHeight}`,
      '缩小写入区域或使用更小的 origin',
    );
  }

  const bytesPerPixel = formatBytesPerPixel(target.format);
  const minBytesPerRow = width * bytesPerPixel;
  const bytesPerRow = options.bytesPerRow ?? minBytesPerRow;
  if (!isNonNegativeInteger(bytesPerRow)) {
    invalid(`writeTexture.bytesPerRow 必须是非负整数，收到 ${String(options.bytesPerRow)}`);
  }
  if (bytesPerRow < minBytesPerRow) {
    invalid(
      `writeTexture.bytesPerRow ${bytesPerRow} 小于 width * bytesPerPixel = ${minBytesPerRow}`,
      `bytesPerRow 至少为 ${minBytesPerRow}（width=${width}, bytesPerPixel=${bytesPerPixel}）`,
    );
  }
  if (bytesPerRow % bytesPerPixel !== 0) {
    invalid(
      `writeTexture.bytesPerRow ${bytesPerRow} 不是 bytesPerPixel ${bytesPerPixel} 的整数倍`,
      '行步进必须是整像素（WebGL2 UNPACK_ROW_LENGTH 以 texel 为单位）；补齐行步进或改为紧凑上传',
    );
  }

  const rowLengthPixels = bytesPerRow / bytesPerPixel;
  return Object.freeze({
    mipLevel,
    mipWidth,
    mipHeight,
    originX,
    originY,
    width,
    height,
    bytesPerPixel,
    bytesPerRow,
    rowLengthPixels,
    hasRowPadding: rowLengthPixels > width,
    requiredBytes: bytesPerRow * (height - 1) + minBytesPerRow,
  });
}

/** 取得 `writeTexture.data` 的字节视图（ArrayBuffer 转 Uint8Array；视图原样返回）。 */
export function asByteView(data: ArrayBuffer | ArrayBufferView): Uint8Array | ArrayBufferView {
  const value: unknown = data;
  const isArrayBuffer =
    value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]';
  if (isArrayBuffer) {
    return new Uint8Array(value as ArrayBuffer);
  }
  if (ArrayBuffer.isView(value)) {
    return value as ArrayBufferView;
  }
  return invalid(
    'writeTexture.data 必须是 ArrayBuffer 或 ArrayBufferView',
    '传入 TypedArray / DataView / ArrayBuffer',
  );
}

/** 返回 `writeTexture.data` 的字节长度；非法数据类型抛 `INVALID_ARGUMENT`。 */
export function byteLengthOfView(data: ArrayBuffer | ArrayBufferView): number {
  return asByteView(data).byteLength;
}
