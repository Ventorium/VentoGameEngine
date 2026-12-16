/**
 * WebGL2 后端使用的格式 / 枚举映射（G2b）。
 *
 * 只做纯映射，不调用 GL；GL 常量来自 `./constants`（数值与 WebGL2 / GLES 3.0 规范一致）。
 * 引擎的 PixelFormat / DepthFormat / FilterMode / WrapMode 是后端无关枚举，映射集中在这里，
 * 避免在设备与 RenderTarget 实现里散落魔数。
 */

import { EngineError } from '@ventogame/core';

import {
  CLAMP_TO_EDGE,
  DEPTH24_STENCIL8,
  DEPTH_ATTACHMENT,
  DEPTH_COMPONENT16,
  DEPTH_COMPONENT24,
  DEPTH_STENCIL_ATTACHMENT,
  HALF_FLOAT,
  LINEAR,
  LINEAR_MIPMAP_LINEAR,
  MIRRORED_REPEAT,
  NEAREST,
  NEAREST_MIPMAP_NEAREST,
  RED,
  RG,
  RG8,
  R8,
  RGBA,
  RGBA16F,
  RGBA8,
  REPEAT,
  UNSIGNED_BYTE,
} from './constants';
import type { DepthFormat, FilterMode, PixelFormat, WrapMode } from '../api/render-target';
import { asByteView } from '../api/texture-write';

/** 像素格式 → GL sized internal format（`texStorage2D` / `texImage2D` 的 internalFormat）。 */
export function pixelFormatToGLInternalFormat(format: PixelFormat): number {
  switch (format) {
    case 'R8':
      return R8;
    case 'RG8':
      return RG8;
    case 'RGBA8':
      return RGBA8;
    case 'RGBA16F':
      return RGBA16F;
  }
}

/** 像素格式 → `texSubImage2D` 的 format 参数。 */
export function pixelFormatToGLFormat(format: PixelFormat): number {
  switch (format) {
    case 'R8':
      return RED;
    case 'RG8':
      return RG;
    case 'RGBA8':
    case 'RGBA16F':
      return RGBA;
  }
}

/** 像素格式 → `texSubImage2D` 的 type 参数（RGBA16F 按半浮点上传，见 07 §13）。 */
export function pixelFormatToGLType(format: PixelFormat): number {
  return format === 'RGBA16F' ? HALF_FLOAT : UNSIGNED_BYTE;
}

/**
 * 把上传数据适配为 GL `texSubImage2D` 可接受的 TypedArray 视图（不复制字节）。
 *
 * WebGL2 要求 type 与 TypedArray 类型匹配：`UNSIGNED_BYTE` 接受 Uint8Array，
 * `HALF_FLOAT` 接受 Uint16Array。调用方可能传 ArrayBuffer 或其它视图，这里统一
 * 在同一段字节上建立正确类型的视图。RGBA16F 要求字节偏移偶数对齐（否则 Uint16Array
 * 视图无法建立，报 `INVALID_ARGUMENT`）。
 */
export function toUploadView(
  format: PixelFormat,
  data: ArrayBuffer | ArrayBufferView,
): Uint8Array | Uint16Array {
  const view = asByteView(data);
  if (format === 'RGBA16F') {
    if (view.byteOffset % 2 !== 0) {
      throw new EngineError(
        'INVALID_ARGUMENT',
        `RGBA16F writeTexture 数据的 byteOffset ${view.byteOffset} 不是 2 字节对齐`,
        { hint: 'RGBA16F 上传按半浮点（Uint16Array）解释，数据起始地址必须 2 字节对齐' },
      );
    }
    return new Uint16Array(view.buffer as ArrayBuffer, view.byteOffset, view.byteLength / 2);
  }
  return new Uint8Array(view.buffer as ArrayBuffer, view.byteOffset, view.byteLength);
}

/**
 * 深度格式 → GL sized internal format（renderbufferStorage 用）。
 * Depth24Stencil8 必须是 DEPTH24_STENCIL8（不能在 WebGL2 里拆开用）。
 */
export function depthFormatToGLInternalFormat(format: DepthFormat): number {
  switch (format) {
    case 'Depth16':
      return DEPTH_COMPONENT16;
    case 'Depth24':
      return DEPTH_COMPONENT24;
    case 'Depth24Stencil8':
      return DEPTH24_STENCIL8;
  }
}

/** 深度格式 → FBO 附件点（Depth24Stencil8 用 DEPTH_STENCIL_ATTACHMENT）。 */
export function depthFormatToGLAttachment(format: DepthFormat): number {
  return format === 'Depth24Stencil8' ? DEPTH_STENCIL_ATTACHMENT : DEPTH_ATTACHMENT;
}

/**
 * 纹理过滤模式 → GL 纹理 / sampler 参数。
 *
 * - MAG_FILTER：linear → LINEAR，nearest → NEAREST；
 * - MIN_FILTER：无 mipmaps 时同 MAG；有 mipmaps 时用 mip 线性 / 最近过滤。
 */
export function filterToGLMinFilter(filter: FilterMode, mipmaps: boolean): number {
  if (!mipmaps) return filter === 'linear' ? LINEAR : NEAREST;
  return filter === 'linear' ? LINEAR_MIPMAP_LINEAR : NEAREST_MIPMAP_NEAREST;
}

/** MAG_FILTER（与 mipmaps 无关）。 */
export function filterToGLMagFilter(filter: FilterMode): number {
  return filter === 'linear' ? LINEAR : NEAREST;
}

/** 环绕模式 → GL TEXTURE_WRAP_S/T 参数。 */
export function wrapToGL(wrap: WrapMode): number {
  switch (wrap) {
    case 'clamp-to-edge':
      return CLAMP_TO_EDGE;
    case 'repeat':
      return REPEAT;
    case 'mirror-repeat':
      return MIRRORED_REPEAT;
  }
}

/**
 * 纹理分配的 mip 层数（含 mip 0）。
 * 缺省关闭 mipmaps 时只有 1 层；开启时按 2D 完整链计算。
 */
export function mipLevelCount(width: number, height: number, mipmaps: boolean): number {
  if (!mipmaps) return 1;
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}
