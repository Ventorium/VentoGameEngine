/**
 * WebGPU 后端使用的格式 / 枚举映射（G4b-1）。
 *
 * 只做纯映射，不接触设备；输出字符串/结构均与 WebGPU 规范同名结构语义一致。
 * 引擎的 PixelFormat / DepthFormat / FilterMode / WrapMode / VertexFormat 等是后端无关
 * 枚举，映射集中在这里，避免在资源层散落字符串字面量。
 *
 * 格式核验（2026-12-16，WebGPU 规范纹理格式表）：
 * - R8 → `r8unorm`；RG8 → `rg8unorm`；RGBA8 → `rgba8unorm`；RGBA16F → `rgba16float`；
 * - Depth16 → `depth16unorm`；Depth24 → `depth24plus`；Depth24Stencil8 →
 *   `depth24plus-stencil8`（以上均为 WebGPU 核心格式）；
 * - 引擎 `VertexFormat` 的 7 个取值与 WebGPU `GPUVertexFormat` 同名；
 * - 混合公式与 ADR-0019 §3 / WebGL2 映射一致：`alpha` = color (src-alpha,
 *   one-minus-src-alpha) + alpha (one, one-minus-src-alpha)；`additive` = color
 *   (src-alpha, one) + alpha (one, one)；操作均为 `add`；`none` 省略 `blend`（等价于
 *   未开启混合的替换写入）。
 */

import { EngineError } from '@ventogame/core';

import type {
  BlendMode,
  CullMode,
  PrimitiveTopology,
  VertexFormat,
} from '../api/resources';
import type { DepthFormat, FilterMode, PixelFormat, WrapMode } from '../api/render-target';
import type {
  WebGPUAddressMode,
  WebGPUBlendState,
  WebGPUCullMode,
  WebGPUFilterMode,
  WebGPUPrimitiveTopology,
} from './context';

function unreachableMapping(kind: string, value: never): never {
  throw new EngineError('INTERNAL', `WebGPU 映射遇到未知 ${kind}: ${String(value)}`, {
    hint: '引擎枚举与 WebGPU 映射表不一致；请检查调用方是否传入了已校验的引擎枚举值',
  });
}

/** 引擎 `PixelFormat` → WebGPU 颜色纹理格式字符串。 */
export function pixelFormatToWebGPUFormat(format: PixelFormat): string {
  switch (format) {
    case 'R8':
      return 'r8unorm';
    case 'RG8':
      return 'rg8unorm';
    case 'RGBA8':
      return 'rgba8unorm';
    case 'RGBA16F':
      return 'rgba16float';
    default:
      return unreachableMapping('PixelFormat', format);
  }
}

/** 引擎 `DepthFormat` → WebGPU 深度/模板格式字符串。 */
export function depthFormatToWebGPUFormat(format: DepthFormat): string {
  switch (format) {
    case 'Depth16':
      return 'depth16unorm';
    case 'Depth24':
      return 'depth24plus';
    case 'Depth24Stencil8':
      return 'depth24plus-stencil8';
    default:
      return unreachableMapping('DepthFormat', format);
  }
}

/** 引擎 `VertexFormat` → WebGPU `GPUVertexFormat` 字符串。 */
export function vertexFormatToWebGPUFormat(format: VertexFormat): string {
  switch (format) {
    case 'float32':
      return 'float32';
    case 'float32x2':
      return 'float32x2';
    case 'float32x3':
      return 'float32x3';
    case 'float32x4':
      return 'float32x4';
    case 'uint8x4':
      return 'uint8x4';
    case 'uint16x2':
      return 'uint16x2';
    case 'uint16x4':
      return 'uint16x4';
    default:
      return unreachableMapping('VertexFormat', format);
  }
}

/** 引擎 `PrimitiveTopology` → WebGPU `GPUPrimitiveTopology`（4 个取值同名）。 */
export function primitiveTopologyToWebGPU(topology: PrimitiveTopology): WebGPUPrimitiveTopology {
  switch (topology) {
    case 'triangle-list':
      return 'triangle-list';
    case 'triangle-strip':
      return 'triangle-strip';
    case 'line-list':
      return 'line-list';
    case 'point-list':
      return 'point-list';
    default:
      return unreachableMapping('PrimitiveTopology', topology);
  }
}

/** 引擎 `CullMode` → WebGPU `GPUCullMode`（同名；正面绕序由管线固定为 `ccw`）。 */
export function cullModeToWebGPU(mode: CullMode): WebGPUCullMode {
  switch (mode) {
    case 'none':
      return 'none';
    case 'front':
      return 'front';
    case 'back':
      return 'back';
    default:
      return unreachableMapping('CullMode', mode);
  }
}

/**
 * 引擎 `BlendMode` → WebGPU `GPUBlendState`（ADR-0019 §3）。
 *
 * `none` 返回 `undefined` 表示不设置 `blend`（WebGPU 关闭混合）；`alpha` / `additive`
 * 返回显式 color / alpha 组件，操作均为 `add`，与 WebGL2 `blendFuncSeparate` 一致。
 */
export function blendModeToWebGPU(mode: BlendMode): WebGPUBlendState | undefined {
  switch (mode) {
    case 'none':
      return undefined;
    case 'alpha':
      return {
        color: {
          operation: 'add',
          srcFactor: 'src-alpha',
          dstFactor: 'one-minus-src-alpha',
        },
        alpha: {
          operation: 'add',
          srcFactor: 'one',
          dstFactor: 'one-minus-src-alpha',
        },
      };
    case 'additive':
      return {
        color: {
          operation: 'add',
          srcFactor: 'src-alpha',
          dstFactor: 'one',
        },
        alpha: {
          operation: 'add',
          srcFactor: 'one',
          dstFactor: 'one',
        },
      };
    default:
      return unreachableMapping('BlendMode', mode);
  }
}

/** 引擎 `FilterMode` → WebGPU `GPUFilterMode`（同名）。 */
export function filterModeToWebGPU(filter: FilterMode): WebGPUFilterMode {
  switch (filter) {
    case 'nearest':
      return 'nearest';
    case 'linear':
      return 'linear';
    default:
      return unreachableMapping('FilterMode', filter);
  }
}

/** 引擎 `WrapMode` → WebGPU `GPUAddressMode`（同名）。 */
export function wrapModeToWebGPU(wrap: WrapMode): WebGPUAddressMode {
  switch (wrap) {
    case 'clamp-to-edge':
      return 'clamp-to-edge';
    case 'repeat':
      return 'repeat';
    case 'mirror-repeat':
      return 'mirror-repeat';
    default:
      return unreachableMapping('WrapMode', wrap);
  }
}

/** 2D 纹理 mip 层数（含 mip 0）；与 WebGL2 使用同一公式。 */
export function webgpuMipLevelCount(width: number, height: number, mipmaps: boolean): number {
  if (!mipmaps) return 1;
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}
