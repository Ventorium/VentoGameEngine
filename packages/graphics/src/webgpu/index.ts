/**
 * WebGPU 边界层（G4a，ADR-0024）：DOM-free 结构化设备边界、Capability / Limits 探测、
 * L0 已实现 profile 与求交。
 *
 * WebGPU `GraphicsDevice` 后端、资源 / 管线 / 命令编码与真实浏览器 / 真机验证属 G4b+。
 */

export * from './context';
export {
  probeWebGPUPlatformCapabilities,
  probeWebGPUPlatformLimits,
  resolveWebGPUDeviceCapabilities,
  resolveWebGPUDeviceLimits,
  WEBGPU_DEFAULT_MAX_BIND_GROUPS,
  WEBGPU_DEFAULT_MAX_BUFFER_SIZE,
  WEBGPU_L0_IMPLEMENTED_CAPABILITIES,
  WEBGPU_L0_IMPLEMENTED_LIMITS_PROFILE,
  WEBGPU_MAX_ANISOTROPY,
  WEBGPU_SPEC_LIMIT_DEFAULTS,
} from './capabilities';
export type { WebGPUImplementedLimitsProfile } from './capabilities';
