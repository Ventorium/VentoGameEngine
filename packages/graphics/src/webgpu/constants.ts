/**
 * WebGPU 数值常量（DOM-free；G4b-1，ADR-0024）。
 *
 * 用途：`packages/graphics` 不引用 DOM lib 的 WebGPU 全局类型，但资源 / 管线描述符需要
 * 与 WebGPU 规范一致的位标志数值。本文件导出与 WebGPU 规范 `GPUFlagsConstant` 数值一致的
 * 常量对象；Platform Adapter 可直接把这些数值原样传给真实 WebGPU 对象。
 *
 * 数值核验（2026-12-16，WebGPU 规范 / `GPUBufferUsage` / `GPUTextureUsage` /
 * `GPUShaderStage` 常量表）：
 * - `GPUBufferUsage`：MAP_READ=0x0001、MAP_WRITE=0x0002、COPY_SRC=0x0004、
 *   COPY_DST=0x0008、INDEX=0x0010、VERTEX=0x0020、UNIFORM=0x0040、STORAGE=0x0080、
 *   INDIRECT=0x0100、QUERY_RESOLVE=0x0200；
 * - `GPUTextureUsage`：COPY_SRC=0x01、COPY_DST=0x02、TEXTURE_BINDING=0x04、
 *   STORAGE_BINDING=0x08、RENDER_ATTACHMENT=0x10（规范另有 TRANSIENT_ATTACHMENT=0x20，
 *   引擎未建模，不在本层使用）；
 * - `GPUShaderStage`：VERTEX=0x1、FRAGMENT=0x2、COMPUTE=0x4。
 *
 * 这些是平台版本事实，不是引擎能力；能力是否可用仍以 `GraphicsCapabilities` 为准。
 */

/** WebGPU Buffer usage 位标志（与 `GPUBufferUsage` 数值一致）。 */
export const WebGPUBufferUsage = Object.freeze({
  MAP_READ: 0x0001,
  MAP_WRITE: 0x0002,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  INDIRECT: 0x0100,
  QUERY_RESOLVE: 0x0200,
} as const);

/** WebGPU Texture usage 位标志（与 `GPUTextureUsage` 数值一致）。 */
export const WebGPUTextureUsage = Object.freeze({
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
} as const);

/** WebGPU Shader stage 位标志（与 `GPUShaderStage` 数值一致）。 */
export const WebGPUShaderStage = Object.freeze({
  VERTEX: 0x1,
  FRAGMENT: 0x2,
  COMPUTE: 0x4,
} as const);

/**
 * WebGPU Buffer 映射模式（与 `GPUMapMode` 数值一致）。
 *
 * 规范核验（2026-12-16，WebGPU 规范 `GPUMapMode` 常量表）：READ=0x0001、WRITE=0x0002。
 * `mapAsync(WebGPUMapMode.READ, ...)` 用于 `copyTextureToBuffer` 后 CPU 读回 staging buffer。
 */
export const WebGPUMapMode = Object.freeze({
  READ: 0x0001,
  WRITE: 0x0002,
} as const);
